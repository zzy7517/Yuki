/**
 * P0 SSH Connect Real-Time Progress Push Integration Suite.
 *
 * Proves that Blood Host's `sshHosts.connect` returns immediately in `connecting`
 * without blocking the WebSocket event loop, and pushes live intermediate `sshHosts`
 * and `machines` state updates (`connecting` -> `deploying` (`uploading` -> `starting`
 * -> `connecting` / `updating`) -> `connected` / `auth-failed` / `error`) to subscribed
 * Wire clients in real time.
 *
 * Uses isolated temp dirs & a gated mock SSH harness only; NEVER touches `~/.yuki` or `~/.ssh`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "./host-database";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.filter((part): part is Buffer => Buffer.isBuffer(part)),
    ).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return undefined;
}

interface ObservedTransition {
  readonly status: string;
  readonly stage: string | null;
}

interface LiveWireClient {
  readonly wire: Wire;
  readonly greeted: Promise<void>;
  readonly transitions: ObservedTransition[];
  readonly machineStatuses: string[];
  state(): WireState;
  hostStatus(hostId: string): ObservedTransition | undefined;
  machineStatus(machineId: string): string | undefined;
  close(): void;
}

function extractSshHosts(state: WireState): Record<string, unknown>[] {
  const target = state.targets.sshHosts;
  const list = target?.sections.list;
  return Array.isArray(list)
    ? list.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];
}

function extractMachines(state: WireState): Record<string, unknown>[] {
  const target = state.targets.machines;
  const list = target?.sections.list;
  return Array.isArray(list)
    ? list.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];
}

function connectProgressWire(
  url: string,
  watchHostId: () => string | undefined,
  watchMachineId: () => string | undefined,
): LiveWireClient {
  let state = initialWireState();
  const transitions: ObservedTransition[] = [];
  const machineStatuses: string[] = [];

  const recordLatest = (): void => {
    const hid = watchHostId();
    if (hid !== undefined) {
      const host = extractSshHosts(state).find((row) => row.id === hid);
      const conn = host && isRecord(host.connection) ? host.connection : null;
      if (conn !== null && typeof conn.status === "string") {
        const next: ObservedTransition = {
          status: conn.status,
          stage: typeof conn.stage === "string" ? conn.stage : null,
        };
        const prev = transitions.at(-1);
        if (
          prev === undefined ||
          prev.status !== next.status ||
          prev.stage !== next.stage
        ) {
          transitions.push(next);
        }
      }
    }
    const mid = watchMachineId();
    if (mid !== undefined) {
      const mach = extractMachines(state).find((row) => row.id === mid);
      if (
        mach !== undefined &&
        typeof mach.status === "string" &&
        machineStatuses.at(-1) !== mach.status
      ) {
        machineStatuses.push(mach.status);
      }
    }
  };

  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
      recordLatest();
    },
  };

  const helloDef = Promise.withResolvers<void>();
  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        helloDef.resolve();
      },
      incompatible: () => {
        helloDef.reject(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        helloDef.reject(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (raw: unknown) => {
        const text = decodeWsPayload(raw);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.once("close", () => {
        events.close();
      });
      ws.on("error", () => {
        ws.close();
      });
      return {
        send: (text: string): void => {
          ws.send(text);
        },
        close: (): void => {
          ws.close();
        },
      };
    },
  });
  wire.connect();
  return {
    wire,
    greeted: helloDef.promise,
    transitions,
    machineStatuses,
    state: () => state,
    hostStatus: (hostId: string) => {
      const host = extractSshHosts(state).find((row) => row.id === hostId);
      const conn = host && isRecord(host.connection) ? host.connection : null;
      if (conn === null || typeof conn.status !== "string") {
        return undefined;
      }
      return {
        status: conn.status,
        stage: typeof conn.stage === "string" ? conn.stage : null,
      };
    },
    machineStatus: (machineId: string) => {
      const mach = extractMachines(state).find((row) => row.id === machineId);
      return mach && typeof mach.status === "string" ? mach.status : undefined;
    },
    close: () => {
      wire.close();
    },
  };
}

async function waitFor(
  pred: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * Installs a gated mock `ssh` script in `binDir` so tests can deterministically pause
 * each phase (`handshake`, `deploy`, `start`) and assert that live intermediate WS state
 * frames arrive BEFORE later phases even begin.
 */
function writeGatedMockSsh(
  binDir: string,
  controlDir: string,
  remoteHome: string,
): void {
  const script = `#!/bin/sh
set -eu
CTRL="${controlDir}"
MODE="ok"
if [ -r "$CTRL/mode" ]; then
  MODE=$(cat "$CTRL/mode")
fi
HOST=""
CMD=""
SEEN_DD="0"
for arg in "$@"; do
  if [ "$SEEN_DD" = "1" ]; then
    if [ -z "$HOST" ]; then
      HOST="$arg"
    elif [ -z "$CMD" ]; then
      CMD="$arg"
    else
      CMD="$CMD $arg"
    fi
    continue
  fi
  if [ "$arg" = "--" ]; then
    SEEN_DD="1"
    continue
  fi
done
if [ "$MODE" = "auth" ]; then
  if [ -f "$CTRL/gate-error" ]; then
    : > "$CTRL/error.started"
    while [ ! -f "$CTRL/error.go" ]; do sleep 0.01; done
  fi
  printf 'Permission denied (publickey).\\n' >&2
  exit 255
fi
if [ "$MODE" = "refused" ]; then
  if [ -f "$CTRL/gate-error" ]; then
    : > "$CTRL/error.started"
    while [ ! -f "$CTRL/error.go" ]; do sleep 0.01; done
  fi
  printf 'ssh: connect to host %s port 22: Connection refused\\n' "$HOST" >&2
  exit 255
fi
if printf '%s' "$CMD" | grep -q 'YUKI_HANDSHAKE'; then
  : > "$CTRL/handshake.started"
  while [ ! -f "$CTRL/handshake.go" ]; do sleep 0.01; done
elif printf '%s' "$CMD" | grep -q 'YUKI_DEPLOY_OK'; then
  : > "$CTRL/deploy.started"
  while [ ! -f "$CTRL/deploy.go" ]; do sleep 0.01; done
elif printf '%s' "$CMD" | grep -q 'YUKI_START_OK'; then
  : > "$CTRL/start.started"
  while [ ! -f "$CTRL/start.go" ]; do sleep 0.01; done
fi
export HOME="${remoteHome}"
export SHELL="/bin/sh"
exec /bin/sh -c "$CMD"
`;
  writeFileSync(join(binDir, "ssh"), script, { mode: 0o700 });
}

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe("P0 Blood SSH connect live progress pushes", () => {
  const tempDirs: string[] = [];
  const hosts: StandaloneBloodHostHandle[] = [];
  const clients: LiveWireClient[] = [];
  const extraPids = new Set<number>();

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tempBaseDir, prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      c.close();
    }
    for (const h of hosts.splice(0)) {
      await h.stop().catch(() => {});
    }
    for (const pid of extraPids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    extraPids.clear();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasBloodBin)(
    "discards a legacy SSH connection and publishes both views online after a fresh handshake",
    async () => {
      const root = makeTempDir("ys-ssh-legacy-");
      const db = openDatabase(join(root, "yuki.sqlite"));
      try {
        const migrations = loadMigrations(
          join(repoRoot, "apps/host/src/migrations"),
        );
        applyMigrations(
          db,
          migrations.filter(({ id }) => id < "0085"),
        );
        db.exec(`
          INSERT INTO machine (id, kind, name, status, fingerprint, created_at)
          VALUES ('m', 'ssh', 'dev', 'offline', '', 1);
          INSERT INTO ssh_host (id, machine_id, host, source, created_at, updated_at)
          VALUES ('h', 'm', 'dev', 'manual', 1, 1);
          INSERT INTO ssh_connection (host_id, status, at) VALUES ('h', 'connected', 1);
        `);
      } finally {
        db.close();
      }
      writeGatedMockSsh(root, root, root);
      writeFileSync(join(root, "handshake.go"), "1");
      writeFileSync(join(root, "identity"), "dev-fingerprint\n");
      const host = await launchStandaloneBloodHost({
        dataDir: root,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: root,
          PATH: `${root}:/usr/bin:/bin`,
          YUKI_SSH_CONFIG_DIR: root,
          YUKI_SSH_IDENTITY_FILE: join(root, "identity"),
          YUKI_SSH_BLOOD_BIN: "",
        },
      });
      hosts.push(host);
      const client = connectProgressWire(
        host.wsUrl,
        () => "h",
        () => "m",
      );
      clients.push(client);
      await client.greeted;
      client.wire.subscribe("sshHosts");
      client.wire.subscribe("machines");
      await expect
        .poll(() => client.hostStatus("h")?.status)
        .toBe("disconnected");
      await expect.poll(() => client.machineStatus("m")).toBe("offline");
      await client.wire.call("sshHosts", "connect", { hostId: "h" });
      await expect
        .poll(() => client.hostStatus("h")?.status, { timeout: 10_000 })
        .toBe("connected");
      await expect.poll(() => client.machineStatus("m")).toBe("online");
    },
  );

  it.skipIf(!hasBloodBin)(
    "returns connecting immediately without blocking WS and pushes live connecting -> deploying -> connected frames",
    async () => {
      const rootDir = makeTempDir("ys-ssh-prog-live-");
      const dataDir = join(rootDir, "data");
      const binDir = join(rootDir, "bin");
      const sshCfgDir = join(rootDir, "ssh-cfg");
      const ctrlDir = join(rootDir, "ctrl");
      const remoteHome = join(rootDir, "remote-home");
      const remoteRoot = join(rootDir, "remote-yuki");
      for (const dir of [
        dataDir,
        binDir,
        sshCfgDir,
        ctrlDir,
        remoteHome,
        remoteRoot,
      ]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const identityFile = join(remoteRoot, "machine-id");
      writeFileSync(identityFile, "progress-fp-001\n");
      writeFileSync(
        join(sshCfgDir, "known_hosts"),
        "progress.lab ssh-ed25519 AAAA\n",
      );
      writeGatedMockSsh(binDir, ctrlDir, remoteHome);

      const host = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: rootDir,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          YUKI_SSH_CONFIG_DIR: sshCfgDir,
          YUKI_SSH_REMOTE_ROOT: remoteRoot,
          YUKI_SSH_IDENTITY_FILE: identityFile,
          YUKI_SSH_BLOOD_BIN: bloodServerBin,
        },
      });
      hosts.push(host);

      const watched: { hostId?: string; machineId?: string } = {};
      const client = connectProgressWire(
        host.wsUrl,
        () => watched.hostId,
        () => watched.machineId,
      );
      clients.push(client);
      await client.greeted;
      client.wire.subscribe("sshHosts");
      client.wire.subscribe("machines");

      const added = await client.wire.call("sshHosts", "add", {
        name: "Progress Devbox",
        host: "dev@progress.lab",
      });
      if (!isRecord(added) || !isRecord(added.host)) {
        throw new Error("missing added host");
      }
      const hostId = String(added.host.id);
      const machineId = String(added.host.machineId);
      watched.hostId = hostId;
      watched.machineId = machineId;

      // 1. Trigger connect while handshake gate is BLOCKED:
      //    RPC must return immediately in `connecting` AND push live `connecting` state!
      const startedAt = Date.now();
      const connectReply = await client.wire.call("sshHosts", "connect", {
        hostId,
      });
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(connectReply).toMatchObject({
        host: {
          connection: { status: "connecting", stage: "connecting" },
        },
      });

      await waitFor(
        () => existsSync(join(ctrlDir, "handshake.started")),
        "mock ssh handshake start",
      );
      await waitFor(
        () =>
          client.hostStatus(hostId)?.status === "connecting" &&
          client.hostStatus(hostId)?.stage === "connecting",
        "live connecting state frame",
      );

      // Event loop MUST remain responsive while SSH handshake is blocked!
      const detWhileConnecting = await client.wire.call("sshHosts", "details", {
        hostId,
      });
      expect(detWhileConnecting).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });

      // 2. Release handshake gate (deploy gate still blocked) -> live `deploying`/`uploading` frame!
      writeFileSync(join(ctrlDir, "handshake.go"), "1");
      await waitFor(
        () => existsSync(join(ctrlDir, "deploy.started")),
        "mock ssh deploy start",
      );
      await waitFor(
        () =>
          client.hostStatus(hostId)?.status === "deploying" &&
          client.hostStatus(hostId)?.stage === "uploading",
        "live deploying/uploading state frame",
      );

      // 3. Release deploy gate (start gate still blocked) -> live `deploying`/`starting` frame!
      writeFileSync(join(ctrlDir, "deploy.go"), "1");
      await waitFor(
        () => existsSync(join(ctrlDir, "start.started")),
        "mock ssh daemon start",
      );
      await waitFor(
        () =>
          client.hostStatus(hostId)?.status === "deploying" &&
          client.hostStatus(hostId)?.stage === "starting",
        "live deploying/starting state frame",
      );

      // 4. Release start gate -> remote-daemon starts, framed hello succeeds, machine flips online!
      writeFileSync(join(ctrlDir, "start.go"), "1");
      await waitFor(
        () =>
          client.hostStatus(hostId)?.status === "connected" &&
          client.hostStatus(hostId)?.stage === null,
        "live connected state frame",
      );
      await waitFor(
        () => client.machineStatus(machineId) === "online",
        "machines target online update",
      );

      // Verify exact real-time ordered progression observed by the subscribed WS client.
      const seq = client.transitions.map(
        (t) => `${t.status}:${t.stage ?? "null"}`,
      );
      const idxConnecting = seq.indexOf("connecting:connecting");
      const idxUploading = seq.indexOf("deploying:uploading");
      const idxStarting = seq.indexOf("deploying:starting");
      const idxConnected = seq.indexOf("connected:null");
      expect(idxConnecting).toBeGreaterThanOrEqual(0);
      expect(idxUploading).toBeGreaterThan(idxConnecting);
      expect(idxStarting).toBeGreaterThan(idxUploading);
      expect(idxConnected).toBeGreaterThan(idxStarting);

      // Clean disconnect shuts down cleanly without touching daemon; record PID for test teardown.
      const finalDet = await client.wire.call("sshHosts", "details", {
        hostId,
      });
      if (isRecord(finalDet) && typeof finalDet.log === "string") {
        const match = /remotePid=(\d+)/u.exec(finalDet.log);
        if (match !== null) {
          const pid = Number(match[1]);
          if (Number.isInteger(pid) && pid > 0) {
            extraPids.add(pid);
          }
        }
      }
      await client.wire.call("sshHosts", "disconnect", {
        hostId,
      });
    },
    30_000,
  );

  it.skipIf(!hasBloodBin)(
    "pushes live connecting -> auth-failed / error transitions and supports mid-connect cancel via disconnect",
    async () => {
      const rootDir = makeTempDir("ys-ssh-prog-err-live-");
      const dataDir = join(rootDir, "data");
      const binDir = join(rootDir, "bin");
      const sshCfgDir = join(rootDir, "ssh-cfg");
      const ctrlDir = join(rootDir, "ctrl");
      const remoteHome = join(rootDir, "remote-home");
      for (const dir of [dataDir, binDir, sshCfgDir, ctrlDir, remoteHome]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      writeGatedMockSsh(binDir, ctrlDir, remoteHome);

      const host = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: rootDir,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          YUKI_SSH_CONFIG_DIR: sshCfgDir,
          YUKI_SSH_BLOOD_BIN: "",
        },
      });
      hosts.push(host);

      const watched: { hostId?: string; machineId?: string } = {};
      const client = connectProgressWire(
        host.wsUrl,
        () => watched.hostId,
        () => watched.machineId,
      );
      clients.push(client);
      await client.greeted;
      client.wire.subscribe("sshHosts");
      client.wire.subscribe("machines");

      const added = await client.wire.call("sshHosts", "add", {
        name: "Failure Box",
        host: "dev@fail.lab",
      });
      if (!isRecord(added) || !isRecord(added.host)) {
        throw new Error("missing added host");
      }
      const hostId = String(added.host.id);
      watched.hostId = hostId;
      watched.machineId = String(added.host.machineId);

      // 1. Auth failure: live connecting -> auth-failed.
      writeFileSync(join(ctrlDir, "mode"), "auth");
      writeFileSync(join(ctrlDir, "gate-error"), "1");
      const authReply = await client.wire.call("sshHosts", "connect", {
        hostId,
      });
      expect(authReply).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });
      await waitFor(
        () =>
          client.hostStatus(hostId)?.status === "connecting" &&
          existsSync(join(ctrlDir, "error.started")),
        "live connecting before auth-failed",
      );
      writeFileSync(join(ctrlDir, "error.go"), "1");
      await waitFor(
        () => client.hostStatus(hostId)?.status === "auth-failed",
        "live auth-failed settlement",
      );

      // 2. Connection refused: live connecting -> error (never stuck in reconnecting).
      rmSync(join(ctrlDir, "error.started"), { force: true });
      rmSync(join(ctrlDir, "error.go"), { force: true });
      writeFileSync(join(ctrlDir, "mode"), "refused");
      const refReply = await client.wire.call("sshHosts", "connect", {
        hostId,
      });
      expect(refReply).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });
      await waitFor(
        () =>
          client.hostStatus(hostId)?.status === "connecting" &&
          existsSync(join(ctrlDir, "error.started")),
        "live connecting before refused error",
      );
      writeFileSync(join(ctrlDir, "error.go"), "1");
      await waitFor(
        () => client.hostStatus(hostId)?.status === "error",
        "live refused error settlement",
      );

      // 3. Mid-connect disconnect cancels in-flight handshake and stays disconnected!
      writeFileSync(join(ctrlDir, "mode"), "ok");
      const cancelReply = await client.wire.call("sshHosts", "connect", {
        hostId,
      });
      expect(cancelReply).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });
      await waitFor(
        () => existsSync(join(ctrlDir, "handshake.started")),
        "handshake started before cancel",
      );
      await client.wire.call("sshHosts", "disconnect", {
        hostId,
      });
      writeFileSync(join(ctrlDir, "handshake.go"), "1");
      await waitFor(
        () => client.hostStatus(hostId)?.status === "disconnected",
        "disconnected after mid-connect cancel",
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
      expect(client.hostStatus(hostId)).toEqual({
        status: "disconnected",
        stage: null,
      });
    },
    30_000,
  );
});
