/**
 * Wave 13-07 End-to-End SSH, Remote Deploy/Rollback, Remote PTY, Disconnect/Reattach,
 * and `session.queryDispatch` Passthrough Integration Suite.
 *
 * Uses isolated temporary directories and a loopback mock SSH harness only.
 * NEVER touches `~/.yuki` or live `~/.ssh`.
 */
import {
  encodeFrame,
  FrameDecoder,
  FrameType,
  parseJson,
  SentinelReader,
} from "@yuki/remote-protocol";
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { openDatabase } from "./host-database";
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

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(
  pred: () => boolean,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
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

interface LiveWireClient {
  readonly wire: Wire;
  readonly greeted: Promise<void>;
  state(): WireState;
  close(): void;
}

function connectRealWire(url: string): LiveWireClient {
  let state = initialWireState();
  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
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
    state: () => state,
    close: () => {
      wire.close();
    },
  };
}

async function connectAndWaitSettled(
  client: LiveWireClient,
  hostId: string,
  timeoutMs = 15_000,
): Promise<{ host: Record<string, unknown> }> {
  client.wire.subscribe("sshHosts");
  const findHost = (): Record<string, unknown> | undefined => {
    const list: unknown = client.state().targets.sshHosts?.sections.list;
    if (!Array.isArray(list)) {
      return undefined;
    }
    const row: unknown = list.find(
      (item: unknown) => isRecord(item) && item.id === hostId,
    );
    return isRecord(row) ? row : undefined;
  };
  await waitForCondition(
    () => findHost() !== undefined,
    `sshHosts target to include ${hostId}`,
    timeoutMs,
  );
  const beforeRev = client.state().targets.sshHosts?.revisions.list;
  const initial = await client.wire.call("sshHosts", "connect", { hostId });
  expect(initial).toMatchObject({
    host: { connection: { status: "connecting", stage: "connecting" } },
  });
  await waitForCondition(
    () => {
      const curRev = client.state().targets.sshHosts?.revisions.list;
      if (curRev === beforeRev) {
        return false;
      }
      const row = findHost();
      if (!row || !isRecord(row.connection)) {
        return false;
      }
      const st = row.connection.status;
      if (
        st === "disconnected" ||
        st === "connecting" ||
        st === "deploying" ||
        st === "reconnecting"
      ) {
        return false;
      }
      return typeof st === "string";
    },
    `sshHosts.connect(${hostId}) settlement`,
    timeoutMs,
  );
  const settledHost = findHost();
  if (settledHost === undefined) {
    throw new Error(`sshHosts.connect(${hostId}) did not settle`);
  }
  return { host: settledHost };
}

interface RpcResponse {
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

/** Framed JSON-RPC client driving `yuki-server remote-daemon --stdio-bridge <sock>`. */
class BridgeClient {
  readonly proc: ChildProcess;
  readonly #decoder = new FrameDecoder();
  readonly #sentinel = new SentinelReader();
  readonly #pending = new Map<
    number,
    {
      resolve: (res: RpcResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  readonly #readyPromise: Promise<void>;
  #ready = false;
  #nextId = 1;
  #frameId = 1;
  #ack = 0;

  constructor(bin: string, socketPath: string) {
    this.proc = spawn(bin, ["remote-daemon", "--stdio-bridge", socketPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const readyDef = Promise.withResolvers<void>();
    this.#readyPromise = readyDef.promise;

    this.proc.stdout?.on("data", (chunk: Buffer) => {
      let body: Buffer | null = chunk;
      if (!this.#ready) {
        const res = this.#sentinel.feed(chunk);
        if (res.kind === "waiting") {
          return;
        }
        if (res.kind === "refused") {
          readyDef.reject(new Error(`bridge refused: ${res.line}`));
          return;
        }
        this.#ready = true;
        readyDef.resolve();
        body = res.rest.length > 0 ? res.rest : null;
      }
      if (body === null) {
        return;
      }
      for (const frame of this.#decoder.feed(body)) {
        if (frame.type === FrameType.KeepAlive) {
          continue;
        }
        const msg: unknown = parseJson(frame.payload);
        if (!isRecord(msg)) {
          continue;
        }
        if (typeof msg.id === "number") {
          const pending = this.#pending.get(msg.id);
          if (pending !== undefined) {
            this.#pending.delete(msg.id);
            const errRaw = msg.error;
            pending.resolve({
              id: msg.id,
              ...(isRecord(msg.result) ? { result: msg.result } : {}),
              ...(isRecord(errRaw) &&
              typeof errRaw.code === "number" &&
              typeof errRaw.message === "string"
                ? {
                    error: {
                      code: errRaw.code,
                      message: errRaw.message,
                      ...(errRaw.data !== undefined
                        ? { data: errRaw.data }
                        : {}),
                    },
                  }
                : {}),
            });
          }
        } else if (msg.method === "session.record") {
          this.#ack += 1;
        }
      }
    });

    this.proc.on("close", (code, signal) => {
      readyDef.reject(
        new Error(
          `bridge closed before ready (code=${String(code)}, signal=${String(signal)})`,
        ),
      );
      for (const [id, pending] of this.#pending) {
        this.#pending.delete(id);
        pending.reject(new Error(`bridge closed while awaiting id=${id}`));
      }
    });
  }

  async waitReady(timeoutMs = 5000): Promise<void> {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      timeout.reject(new Error("Timed out waiting for bridge ready"));
    }, timeoutMs);
    try {
      await Promise.race([this.#readyPromise, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8000,
  ): Promise<RpcResponse> {
    const id = this.#nextId++;
    const payload = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      "utf8",
    );
    const frame = encodeFrame(
      FrameType.Regular,
      this.#frameId++,
      this.#ack,
      payload,
    );
    const def = Promise.withResolvers<RpcResponse>();
    this.#pending.set(id, { resolve: def.resolve, reject: def.reject });
    this.proc.stdin?.write(frame);
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      this.#pending.delete(id);
      timeout.reject(new Error(`RPC ${method} timed out`));
    }, timeoutMs);
    try {
      return await Promise.race([def.promise, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.proc.stdin?.end();
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGTERM");
    }
  }
}

/**
 * Installs a deterministic mock `ssh` executable inside `binDir` that:
 * - Parses `-- <host> <remoteCmd>` and validates strict host-key & auth fault modes
 *   controlled by a state file in `controlDir/mode` (`ok`, `host-key`, `auth`).
 * - Executes `<remoteCmd>` in `remoteHome` with `/bin/sh -c` so real Blood deploy scripts,
 *   real `yuki-server remote-daemon`, real `--stdio-bridge`, and real `ssh -tt` PTYs run
 *   end-to-end without touching live `~/.ssh` or the network.
 */
function writeMockSshHarness(
  binDir: string,
  controlDir: string,
  remoteHome: string,
): void {
  const script = `#!/bin/sh
set -eu
MODE="ok"
if [ -r "${controlDir}/mode" ]; then
  MODE=$(cat "${controlDir}/mode")
fi
SAW_STRICT=""
SAW_TTY="0"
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
  if [ "$arg" = "-tt" ]; then
    SAW_TTY="1"
  fi
  case "$arg" in
    StrictHostKeyChecking=*) SAW_STRICT="$arg" ;;
  esac
done
printf '%s\\t%s\\t%s\\n' "$HOST" "$SAW_STRICT" "$SAW_TTY" >> "${controlDir}/invocations.log"
if [ "$MODE" = "host-key" ]; then
  printf '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\n' >&2
  printf '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\\n' >&2
  printf 'Host key verification failed.\\n' >&2
  exit 255
fi
if [ "$MODE" = "auth" ]; then
  printf 'Permission denied (publickey).\\n' >&2
  exit 255
fi
if [ "$MODE" = "truncated" ]; then
  printf 'banner\\000/places\\000dpartial\\000'
  exit 0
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

describe("Wave 13-07 SSH real handshake, deploy/rollback, remote PTY, reattach & queryDispatch", () => {
  const tempDirs: string[] = [];
  const hosts: StandaloneBloodHostHandle[] = [];
  const clients: LiveWireClient[] = [];
  const bridges: BridgeClient[] = [];
  const daemons: ChildProcess[] = [];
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
    for (const b of bridges.splice(0)) {
      b.close();
    }
    for (const h of hosts.splice(0)) {
      await h.stop().catch(() => {});
    }
    for (const d of daemons.splice(0)) {
      if (d.exitCode === null && d.signalCode === null) {
        d.kill("SIGTERM");
      }
    }
    for (const pid of extraPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Process already exited
        }
      }
    }
    extraPids.clear();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function connectedSsh() {
    const root = realpathSync(makeTempDir("ys-places-"));
    const remoteHome = join(root, "remote");
    mkdirSync(remoteHome);
    writeFileSync(join(root, "identity"), "dev-machine\n");
    writeMockSshHarness(root, root, remoteHome);
    const host = await launchStandaloneBloodHost({
      dataDir: join(root, "data"),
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
    const client = connectRealWire(host.wsUrl);
    clients.push(client);
    await client.greeted;
    const added = await client.wire.call("sshHosts", "add", { host: "dev" });
    if (!isRecord(added) || !isRecord(added.host)) {
      throw new Error("missing host");
    }
    const hostId = String(added.host.id);
    const machineId = String(added.host.machineId);
    expect(await connectAndWaitSettled(client, hostId)).toMatchObject({
      host: { connection: { status: "connected" } },
    });
    return { root, client, hostId, machineId, remoteHome };
  }

  it.skipIf(!hasBloodBin)(
    "browses only the connected SSH machine without a remote daemon",
    async () => {
      const { root, client, hostId, machineId, remoteHome } =
        await connectedSsh();
      const name = "-a'b\n$(echo hi)";
      const repo = join(remoteHome, name);
      mkdirSync(join(repo, ".git", "objects"), { recursive: true });
      mkdirSync(join(repo, ".git", "refs"), { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      symlinkSync(repo, join(remoteHome, "link"));
      writeFileSync(join(remoteHome, ".file"), "");
      const { wire } = client;
      expect(
        await wire.call("places", "capabilities", { machineId }),
      ).toMatchObject({ home: remoteHome });
      expect(
        await wire.call("places", "list", { machineId, files: true }),
      ).toMatchObject({
        path: remoteHome,
        entries: [
          { name, git: true },
          { name: "link", git: true },
          { name: ".file", kind: "file" },
        ],
        truncated: false,
      });
      expect(
        await wire.call("places", "list", { machineId, path: repo }),
      ).toMatchObject({
        path: repo,
        entries: [{ name: ".git", hidden: true }],
      });
      expect(
        await wire.call("places", "resolve", { machineId, path: "~/link" }),
      ).toMatchObject({
        directory: true,
        realPath: repo,
      });
      await wire.call("places", "remember", { machineId, path: repo });
      expect(readFileSync(join(root, "invocations.log"), "utf8")).toContain(
        "dev\tStrictHostKeyChecking=yes\t0",
      );
      await expect(
        wire.call("places", "list", { machineId, path: "~/.file" }),
      ).rejects.toMatchObject({
        problem: { code: "not_directory" },
      });
      writeFileSync(join(root, "identity"), "another-machine\n");
      await expect(
        wire.call("places", "list", { machineId }),
      ).rejects.toMatchObject({
        problem: { code: "offline" },
      });
      await wire.call("sshHosts", "disconnect", { hostId });
      writeFileSync(join(root, "identity"), "dev-machine\n");
      await expect(
        wire.call("places", "list", { machineId }),
      ).rejects.toMatchObject({
        problem: { code: "offline" },
      });
    },
  );

  it.skipIf(!hasBloodBin)(
    "bounds large SSH listings and refuses an incomplete response",
    async () => {
      const { root, client, machineId, remoteHome } = await connectedSsh();
      for (let i = 0; i < 1001; i++) {
        mkdirSync(join(remoteHome, String(i)));
      }
      const listing = await client.wire.call("places", "list", { machineId });
      expect(listing).toMatchObject({ truncated: true });
      expect(listing).toHaveProperty("entries.length", 1000);
      writeFileSync(join(root, "mode"), "truncated");
      await expect(
        client.wire.call("places", "list", { machineId }),
      ).rejects.toMatchObject({
        problem: { code: "other" },
      });
    },
  );

  it.skipIf(!hasBloodBin)(
    "preserves a manual SSH alias's configured port and settles failed connections",
    async () => {
      const root = makeTempDir("ys-ssh-alias-");
      const config = join(root, "config");
      const args = join(root, "args");
      writeFileSync(config, "Host dev\n  HostName host.invalid\n  Port 2244\n");
      writeFileSync(
        join(root, "ssh"),
        `#!/bin/sh
printf '%s\\n' "$@" > "${args}"
echo 'ssh: connect to host host.invalid port 2244: Connection refused' >&2
exit 255
`,
        { mode: 0o700 },
      );
      const host = await launchStandaloneBloodHost({
        dataDir: join(root, "data"),
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: { HOME: root, PATH: root, YUKI_SSH_CONFIG_DIR: root },
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;
      const added = await client.wire.call("sshHosts", "add", { host: "dev" });
      if (!isRecord(added) || !isRecord(added.host)) {
        throw new Error("missing host");
      }
      const hostId = String(added.host.id);
      const response = await connectAndWaitSettled(client, hostId);
      const argv = readFileSync(args, "utf8").split("\n");
      expect(argv).toEqual(expect.arrayContaining(["-F", config, "--", "dev"]));
      expect.soft(argv).not.toContain("-p");
      expect.soft(response).toMatchObject({
        host: { connection: { status: "error", failure: { kind: "refused" } } },
      });
      await client.wire.call("sshHosts", "update", { hostId, port: 2201 });
      await client.wire.call("sshHosts", "test", { hostId });
      expect(readFileSync(args, "utf8")).toContain("-p\n2201\n");
    },
  );

  it.skipIf(!hasBloodBin)(
    "connects via real handshake, pins identity, deploys/starts remote-daemon, survives disconnect, reattaches, and rolls back failed deploys",
    async () => {
      const rootDir = makeTempDir("ys-w13-07-e2e-");
      const dataDir = join(rootDir, "host-data");
      const binDir = join(rootDir, "bin");
      const sshCfgDir = join(rootDir, "ssh-cfg");
      const controlDir = join(rootDir, "control");
      const remoteHome = join(rootDir, "remote-home");
      const remoteRoot = join(rootDir, "remote-yuki");
      const remoteWorkspace = join(remoteHome, "my remote project");
      for (const d of [
        dataDir,
        binDir,
        sshCfgDir,
        controlDir,
        remoteHome,
        remoteRoot,
        remoteWorkspace,
      ]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      const identityFile = join(remoteRoot, "machine-id");
      writeFileSync(identityFile, "devbox-fp-alpha-001\n");
      writeFileSync(
        join(sshCfgDir, "known_hosts"),
        "devbox.lab ssh-ed25519 AAAA\n",
      );
      writeFileSync(join(controlDir, "mode"), "ok");
      writeMockSshHarness(binDir, controlDir, remoteHome);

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
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      // 1. Register & connect SSH host -> real handshake, deploy, daemon start, framed hello!
      const added = await client.wire.call("sshHosts", "add", {
        name: "Devbox Lab",
        host: "dev@devbox.lab:2222",
      });
      expect(isRecord(added) && isRecord(added.host)).toBe(true);
      if (!isRecord(added) || !isRecord(added.host)) {
        throw new Error("missing host");
      }
      const hostId = String(added.host.id);
      const machineId = String(added.host.machineId);

      const connected = await connectAndWaitSettled(client, hostId);
      if (!isRecord(connected) || !isRecord(connected.host)) {
        throw new Error("missing connected host");
      }
      const connObj = connected.host.connection;
      expect(isRecord(connObj)).toBe(true);
      if (!isRecord(connObj)) {
        throw new Error("missing connection");
      }
      expect(connObj.status).toBe("connected");
      expect(isRecord(connObj.remote)).toBe(true);
      if (isRecord(connObj.remote)) {
        expect(connObj.remote.platform).toBe("linux");
        expect(connObj.remote.arch).toBe("x64");
        expect(connObj.remote.nodeVersion).toBe("blood-0.0.28");
      }

      // Verify atomic symlink + deployed binary + running remote-daemon socket + pinned fingerprint.
      const currentLink = join(remoteRoot, "versions", "current");
      expect(existsSync(currentLink)).toBe(true);
      const goodVersionDir = readlinkSync(currentLink);
      expect(existsSync(join(goodVersionDir, "yuki-server"))).toBe(true);
      const remoteSocket = join(remoteRoot, "blood", "agent.sock");
      expect(existsSync(remoteSocket)).toBe(true);

      const dbCheck = openDatabase(join(dataDir, "yuki.sqlite"));
      let daemonPid = 0;
      try {
        const machRow = dbCheck
          .prepare("SELECT status, fingerprint FROM machine WHERE id = ?")
          .get(machineId);
        expect(isRecord(machRow)).toBe(true);
        if (isRecord(machRow)) {
          expect(machRow.status).toBe("online");
          expect(machRow.fingerprint).toBe("devbox-fp-alpha-001");
        }
        const metaRow = dbCheck
          .prepare(
            "SELECT remote_meta_json AS value FROM ssh_host_runtime WHERE host_id = ?",
          )
          .get(hostId);
        expect(isRecord(metaRow) && typeof metaRow.value === "string").toBe(
          true,
        );
        if (isRecord(metaRow) && typeof metaRow.value === "string") {
          const parsed: unknown = JSON.parse(metaRow.value);
          expect(isRecord(parsed)).toBe(true);
          if (isRecord(parsed)) {
            daemonPid = Number(parsed.daemonPid ?? 0);
            expect(daemonPid).toBeGreaterThan(0);
            expect(isPidAlive(daemonPid)).toBe(true);
            extraPids.add(daemonPid);
            expect(Array.isArray(parsed.capabilities)).toBe(true);
            expect(parsed.capabilities).toContain("session.queryDispatch");
          }
        }
      } finally {
        dbCheck.close();
      }

      // 2. Spawn a live remote PTY on the deployed daemon, then disconnect SSH host -> daemon & PTY survive!
      const bridge1 = new BridgeClient(bloodServerBin, remoteSocket);
      bridges.push(bridge1);
      await bridge1.waitReady();
      const h1 = await bridge1.call("hello", {});
      expect(h1.error).toBeUndefined();
      const ptySpawn = await bridge1.call("pty.spawn", {
        file: "/bin/sh",
        args: [
          "-c",
          String.raw`printf 'SURVIVED_DISC\n'; while IFS= read -r l; do printf 'ECHO:%s\n' "$l"; done`,
        ],
        cwd: remoteWorkspace,
        cols: 80,
        rows: 24,
      });
      expect(ptySpawn.error).toBeUndefined();
      const ptyId = asStr(ptySpawn.result?.ptyId);
      const ptyPid = Number(ptySpawn.result?.pid ?? 0);
      expect(ptyId).not.toBe("");
      expect(isPidAlive(ptyPid)).toBe(true);
      extraPids.add(ptyPid);

      const disc = await client.wire.call("sshHosts", "disconnect", { hostId });
      expect(isRecord(disc) && isRecord(disc.host)).toBe(true);
      if (
        isRecord(disc) &&
        isRecord(disc.host) &&
        isRecord(disc.host.connection)
      ) {
        expect(disc.host.connection.status).toBe("disconnected");
      }
      // Disconnect MUST leave remote daemon & remote PTY alive!
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(ptyPid)).toBe(true);

      // 3. Remote workspace terminal MUST be refused when SSH host is disconnected (never falls back to local shell!).
      const dbSeed = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const now = Date.now();
        dbSeed
          .prepare(
            "INSERT INTO project (id, project_mode, machine_id, name, kind, archived, description, created_at, updated_at) VALUES ('p-rem', 'local', ?, 'RemoteProj', 'project', 0, '', ?, ?)",
          )
          .run(machineId, now, now);
        dbSeed
          .prepare(
            "INSERT INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES ('d-rem', ?, ?, 0, ?, ?)",
          )
          .run(machineId, remoteWorkspace, now, now);
        dbSeed
          .prepare(
            "INSERT INTO project_directory (project_id, directory_id, position) VALUES ('p-rem', 'd-rem', 0)",
          )
          .run();
        dbSeed
          .prepare(
            "INSERT INTO task (id, project_id, machine_id, title, description, status, workspace_mode, created_at, updated_at) VALUES ('t-rem', 'p-rem', ?, 'Remote Term Task', '', 'in_progress', 'local', ?, ?), ('t-other', 'p-rem', ?, 'Other Task', '', 'in_progress', 'local', ?, ?)",
          )
          .run(machineId, now, now, machineId, now, now);
      } finally {
        dbSeed.close();
      }
      await expect(
        client.wire.call("taskWorkspace", "terminalOpen", { taskId: "t-rem" }),
      ).rejects.toThrow();

      // 4. Reattach via `sshHosts.connect` -> same remote daemon PID survives, monotonic connGen increases!
      const reattached = await connectAndWaitSettled(client, hostId);
      expect(isRecord(reattached) && isRecord(reattached.host)).toBe(true);
      if (
        isRecord(reattached) &&
        isRecord(reattached.host) &&
        isRecord(reattached.host.connection)
      ) {
        expect(reattached.host.connection.status).toBe("connected");
      }
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(isPidAlive(ptyPid)).toBe(true);

      // New bridge attaches (taking over per-PTY ownership per M-003), verifies replayed output,
      // and fences out the stale bridge1 (`stale_owner`) before resizing and closing!
      const bridge2 = new BridgeClient(bloodServerBin, remoteSocket);
      bridges.push(bridge2);
      await bridge2.waitReady();
      const h2 = await bridge2.call("hello", {});
      expect(Number(h2.result?.connGen ?? 0)).toBeGreaterThan(
        Number(h1.result?.connGen ?? 0),
      );
      const att = await bridge2.call("pty.attach", { ptyId, afterSeq: -1 });
      expect(att.error).toBeUndefined();
      expect(Number(att.result?.starttime ?? 0)).toBeGreaterThan(0);

      // PM 083 + M-003: bridge1 is now stale after bridge2's `pty.attach` -> pty.close from bridge1 MUST be rejected (`stale_owner`)!
      const staleClose = await bridge1.call("pty.close", { ptyId });
      expect(staleClose.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });
      expect(isPidAlive(ptyPid)).toBe(true);

      const rsz = await bridge2.call("pty.resize", {
        ptyId,
        cols: 112,
        rows: 37,
      });
      expect(rsz.result).toMatchObject({ ok: true, cols: 112, rows: 37 });
      const closedPty = await bridge2.call("pty.close", { ptyId });
      expect(closedPty.result).toMatchObject({ ok: true, reaped: true });

      // 5. Open real remote SSH workspace PTY over `ssh -tt` via `taskWorkspace.terminal*`!
      const tOpen = await client.wire.call("taskWorkspace", "terminalOpen", {
        taskId: "t-rem",
        cols: 90,
        rows: 28,
      });
      expect(isRecord(tOpen) && typeof tOpen.terminalId === "string").toBe(
        true,
      );
      const termId = isRecord(tOpen) ? String(tOpen.terminalId) : "";
      const tResize = await client.wire.call(
        "taskWorkspace",
        "terminalResize",
        {
          taskId: "t-rem",
          terminalId: termId,
          cols: 118,
          rows: 34,
        },
      );
      expect(tResize).toEqual({ ok: true });
      await client.wire.call("taskWorkspace", "terminalInput", {
        taskId: "t-rem",
        terminalId: termId,
        data: "pwd && stty size && echo W13_REMOTE_PTY_OK\n",
      });
      let replayText = "";
      for (let i = 0; i < 40; i += 1) {
        const snap = await client.wire.call("taskWorkspace", "terminalAttach", {
          taskId: "t-rem",
          terminalId: termId,
        });
        if (isRecord(snap) && typeof snap.text === "string") {
          replayText = snap.text;
          if (
            replayText.includes("W13_REMOTE_PTY_OK") &&
            replayText.includes("34 118")
          ) {
            break;
          }
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 60);
        });
      }
      expect(replayText).toContain("my remote project");
      expect(replayText).toContain("34 118");
      expect(replayText).toContain("W13_REMOTE_PTY_OK");
      // Cross-workspace terminal ownership check: `t-other` MUST NOT access `t-rem`'s SSH terminal!
      await expect(
        client.wire.call("taskWorkspace", "terminalInput", {
          taskId: "t-other",
          terminalId: termId,
          data: "echo SHOULD_NOT_RUN\n",
        }),
      ).rejects.toThrow();
      const tClose = await client.wire.call("taskWorkspace", "terminalClose", {
        taskId: "t-rem",
        terminalId: termId,
      });
      expect(tClose).toEqual({ closed: true });

      // 6. Identity mismatch & Auth failure MUST fail closed and NEVER fall back to public Relay!
      // Disconnect first because `sshHosts.connect` is idempotent while already connected (M-024).
      await client.wire.call("sshHosts", "disconnect", { hostId });
      writeFileSync(identityFile, "rogue-devbox-fp-999\n");
      const mismatchRes = await connectAndWaitSettled(client, hostId);
      if (
        isRecord(mismatchRes) &&
        isRecord(mismatchRes.host) &&
        isRecord(mismatchRes.host.connection)
      ) {
        expect(mismatchRes.host.connection.status).toBe("error");
        expect(mismatchRes.host.connection.failure).toMatchObject({
          kind: "host-key",
        });
      }
      const mismatchDet = await client.wire.call("sshHosts", "details", {
        hostId,
      });
      expect(isRecord(mismatchDet) ? String(mismatchDet.log) : "").toContain(
        "public relay fallback forbidden",
      );

      writeFileSync(identityFile, "devbox-fp-alpha-001\n");
      writeFileSync(join(controlDir, "mode"), "host-key");
      const hkRes = await connectAndWaitSettled(client, hostId);
      if (
        isRecord(hkRes) &&
        isRecord(hkRes.host) &&
        isRecord(hkRes.host.connection)
      ) {
        expect(hkRes.host.connection.status).toBe("error");
        expect(hkRes.host.connection.failure).toMatchObject({
          kind: "host-key",
        });
      }

      writeFileSync(join(controlDir, "mode"), "auth");
      const authRes = await connectAndWaitSettled(client, hostId);
      if (
        isRecord(authRes) &&
        isRecord(authRes.host) &&
        isRecord(authRes.host.connection)
      ) {
        expect(authRes.host.connection.status).toBe("auth-failed");
        expect(authRes.host.connection.failure).toMatchObject({ kind: "auth" });
      }
      const authDet = await client.wire.call("sshHosts", "details", { hostId });
      expect(isRecord(authDet) ? String(authDet.log) : "").toContain(
        "public relay fallback forbidden",
      );

      // Verify pinned fingerprint was NEVER overwritten during mismatch/auth attacks!
      const dbPin = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const row = dbPin
          .prepare("SELECT status, fingerprint FROM machine WHERE id = ?")
          .get(machineId);
        expect(row).toMatchObject({
          status: "offline",
          fingerprint: "devbox-fp-alpha-001",
        });
      } finally {
        dbPin.close();
      }

      // 7. Deploy failure atomic rollback preserves previous good binary!
      client.close();
      await host.stop();
      writeFileSync(join(controlDir, "mode"), "ok");
      const brokenBin = join(rootDir, "broken-yuki-server");
      writeFileSync(brokenBin, "#!/bin/sh\necho broken\nexit 1\n", {
        mode: 0o755,
      });

      const host2 = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: rootDir,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          YUKI_SSH_CONFIG_DIR: sshCfgDir,
          YUKI_SSH_REMOTE_ROOT: remoteRoot,
          YUKI_SSH_IDENTITY_FILE: identityFile,
          YUKI_SSH_BLOOD_BIN: brokenBin,
        },
      });
      hosts.push(host2);
      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      await connectAndWaitSettled(client2, hostId);
      // `versions/current` MUST still point to the exact previous good binary, with 0 leftover staging dirs!
      expect(readlinkSync(currentLink)).toBe(goodVersionDir);
      const leftoverStaging = readdirSync(remoteRoot).filter((name) =>
        name.startsWith("staging."),
      );
      expect(leftoverStaging).toEqual([]);
      const rollbackDet = await client2.wire.call("sshHosts", "details", {
        hostId,
      });
      expect(isRecord(rollbackDet) ? String(rollbackDet.log) : "").toContain(
        "atomic rollback preserved previous binary",
      );

      // 8. Also verify SHA-256 mismatch triggers atomic rollback preserving `goodVersionDir`!
      client2.close();
      await host2.stop();
      const host3 = await launchStandaloneBloodHost({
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
          YUKI_SSH_EXPECT_SHA256: "0".repeat(64),
        },
      });
      hosts.push(host3);
      const client3 = connectRealWire(host3.wsUrl);
      clients.push(client3);
      await client3.greeted;
      await connectAndWaitSettled(client3, hostId);
      expect(readlinkSync(currentLink)).toBe(goodVersionDir);
      expect(
        readdirSync(remoteRoot).filter((name) => name.startsWith("staging.")),
      ).toEqual([]);
      const shaRollbackDet = await client3.wire.call("sshHosts", "details", {
        hostId,
      });
      expect(
        isRecord(shaRollbackDet) ? String(shaRollbackDet.log) : "",
      ).toContain("sha256_mismatch");

      // A second deploy wins while the first candidate fails its framed hello.
      client3.close();
      await host3.stop();
      const winner = join(rootDir, "concurrent-version");
      mkdirSync(winner);
      const versionOnlyStub = join(rootDir, "version-only-stub");
      writeFileSync(
        versionOnlyStub,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "yuki-server 0.0.0-stub"; exit 0; fi',
          `ln -sfn "${winner}" "${currentLink}"`,
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const host4 = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: rootDir,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          YUKI_SSH_CONFIG_DIR: sshCfgDir,
          YUKI_SSH_REMOTE_ROOT: remoteRoot,
          YUKI_SSH_IDENTITY_FILE: identityFile,
          YUKI_SSH_BLOOD_BIN: versionOnlyStub,
        },
      });
      hosts.push(host4);
      const client4 = connectRealWire(host4.wsUrl);
      clients.push(client4);
      await client4.greeted;
      await connectAndWaitSettled(client4, hostId);
      expect(readlinkSync(currentLink)).toBe(winner);
      const postRollbackDet = await client4.wire.call("sshHosts", "details", {
        hostId,
      });
      expect(
        isRecord(postRollbackDet) ? String(postRollbackDet.log) : "",
      ).toContain("candidate hello failed; retained previous binary");

      // Verify clean shutdown of the deployed remote daemon.
      const bridgeStop = new BridgeClient(bloodServerBin, remoteSocket);
      bridges.push(bridgeStop);
      await bridgeStop.waitReady();
      await bridgeStop.call("hello", {});
      const stopRes = await bridgeStop.call("shutdown", { force: true });
      expect(stopRes.result).toMatchObject({ stopping: true });
      await waitForCondition(() => !isPidAlive(daemonPid), "daemon exit");

      // 10. Fail-closed first-time deploy: when NO previous `versions/current` exists and a
      //     `--version`-only stub fails remote-daemon start / framed `hello`, `sshHosts.connect`
      //     MUST fail closed (`status: "error"`, `machine.status: "offline"`) and clean up the
      //     broken `versions/current` symlink rather than fabricating `connected`/`online`.
      client4.close();
      await host4.stop();
      const freshRemoteRoot = join(rootDir, "remote-fresh-fail");
      const freshDataDir = join(rootDir, "host-data-fresh-fail");
      mkdirSync(freshDataDir, { recursive: true, mode: 0o700 });
      const host5 = await launchStandaloneBloodHost({
        dataDir: freshDataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: rootDir,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          YUKI_SSH_CONFIG_DIR: sshCfgDir,
          YUKI_SSH_REMOTE_ROOT: freshRemoteRoot,
          YUKI_SSH_IDENTITY_FILE: identityFile,
          YUKI_SSH_BLOOD_BIN: versionOnlyStub,
        },
      });
      hosts.push(host5);
      const client5 = connectRealWire(host5.wsUrl);
      clients.push(client5);
      await client5.greeted;
      const freshAdd = await client5.wire.call("sshHosts", "add", {
        label: "fresh-fail-box",
        host: "fresh-fail.invalid",
        user: "dev",
        port: 22,
      });
      const freshHostId =
        isRecord(freshAdd) && isRecord(freshAdd.host)
          ? asStr(freshAdd.host.id)
          : "";
      expect(freshHostId).not.toBe("");
      const freshConn = await connectAndWaitSettled(client5, freshHostId);
      const freshHostObj =
        isRecord(freshConn) && isRecord(freshConn.host) ? freshConn.host : null;
      expect(freshHostObj).not.toBeNull();
      expect(
        freshHostObj && isRecord(freshHostObj.connection)
          ? freshHostObj.connection.status
          : null,
      ).toBe("error");
      const freshMachineId = freshHostObj ? asStr(freshHostObj.machineId) : "";
      const freshDb = openDatabase(join(freshDataDir, "yuki.sqlite"));
      try {
        const machRow = freshDb
          .prepare("SELECT status FROM machine WHERE id = ?")
          .get(freshMachineId);
        expect(isRecord(machRow) ? machRow.status : null).toBe("offline");
      } finally {
        freshDb.close();
      }
      expect(existsSync(join(freshRemoteRoot, "versions", "current"))).toBe(
        false,
      );
      const freshDet = await client5.wire.call("sshHosts", "details", {
        hostId: freshHostId,
      });
      expect(isRecord(freshDet) ? String(freshDet.log) : "").toContain(
        "fail-closed",
      );

      expect(
        readFileSync(join(controlDir, "invocations.log"), "utf8"),
      ).toContain("StrictHostKeyChecking=yes");
    },
    60_000,
  );

  it.skipIf(!hasBloodBin)(
    "remote-daemon enforces session.queryDispatch passthrough, ownership verification, token sealing, and older-remote Unknown fallback",
    async () => {
      const workDir = makeTempDir("ys-w13-07-qdisp-");
      const sockPath = join(workDir, "remote.sock");
      const daemon = spawn(
        bloodServerBin,
        ["remote-daemon", "--socket", sockPath, "--idle-ms", "60000"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      daemons.push(daemon);
      await waitForCondition(() => existsSync(sockPath), "remote socket");

      const bridge1 = new BridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge1);
      await bridge1.waitReady();

      const h1 = await bridge1.call("hello", {});
      expect(h1.error).toBeUndefined();
      expect(h1.result?.connGen).toBe(1);
      expect(h1.result?.capabilities).toContain("session.queryDispatch");

      // 1. Older remote lacking `session.queryDispatch` capability -> MUST return unknown, NEVER not_accepted!
      const olderRes = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-old-remote",
        runToken: "rt-old-1",
        hostOwner: "mac-primary",
        remoteCapabilities: ["hello", "session.start", "session.attach"],
      });
      expect(olderRes.error).toBeUndefined();
      expect(olderRes.result).toMatchObject({
        status: "unknown",
        reason: "remote_lacks_query_dispatch_capability",
        sealed: false,
        verified: false,
      });

      // 2. Missing hostOwner -> unknown (ownership unverified), NEVER not_accepted!
      const missingOwner = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-no-owner",
        runToken: "rt-no-owner",
      });
      expect(missingOwner.result).toMatchObject({
        status: "unknown",
        reason: "missing_host_owner",
        sealed: false,
        verified: false,
      });

      // A new daemon cannot rule out delivery by its predecessor.
      const missing = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-absent",
        runToken: "rt-seal-99",
        hostOwner: "mac-primary",
      });
      expect(missing.result).toMatchObject({
        status: "unknown",
        verified: false,
      });
      const lateStart = await bridge1.call("session.start", {
        hostId: "host-sealed-1",
        runtimeId: "blood-echo",
        dispatchKey: "dk-absent",
        runToken: "rt-seal-99",
        hostOwner: "mac-primary",
      });
      expect(lateStart.error?.message).toContain("sealed_run_token");

      // Sealed `runToken` MUST also be rejected even without `dispatchKey` or with a different `dispatchKey`!
      const lateStartNoKey = await bridge1.call("session.start", {
        hostId: "host-sealed-2",
        runtimeId: "blood-echo",
        runToken: "rt-seal-99",
        hostOwner: "mac-primary",
      });
      expect(lateStartNoKey.error?.message).toContain("sealed_run_token");
      const lateStartDiffKey = await bridge1.call("session.start", {
        hostId: "host-sealed-3",
        runtimeId: "blood-echo",
        dispatchKey: "dk-different",
        runToken: "rt-seal-99",
        hostOwner: "mac-primary",
      });
      expect(lateStartDiffKey.error?.message).toContain("sealed_run_token");

      // 4. Open-only session (no input delivered) MUST NOT report running!
      const openOnly = await bridge1.call("session.start", {
        hostId: "host-open-only",
        runtimeId: "blood-echo",
        dispatchKey: "dk-open-only",
        runToken: "rt-open-1",
        hostOwner: "mac-primary",
      });
      expect(openOnly.error).toBeUndefined();
      const sessionId = asStr(openOnly.result?.sessionId);
      expect(sessionId).not.toBe("");

      const qOpenOnly = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-open-only",
        runToken: "rt-open-1",
        hostOwner: "mac-primary",
      });
      expect(qOpenOnly.result).toMatchObject({
        status: "not_accepted",
        sealedToken: "rt-open-1",
        sealed: true,
        verified: true,
      });

      // 5. Deliver real prompt -> matching hostOwner gets verified running/finished; wrong hostOwner gets unknown!
      const promptRes = await bridge1.call("session.control", {
        sessionId,
        op: "prompt",
        dispatchKey: "dk-delivered",
        runToken: "rt-delivered-1",
        hostOwner: "mac-primary",
        args: { input: "hello W13-07" },
      });
      expect(promptRes.error).toBeUndefined();

      const wrongOwner = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-delivered",
        runToken: "rt-delivered-1",
        hostOwner: "other-host",
      });
      expect(wrongOwner.result).toMatchObject({
        status: "unknown",
        reason: "ownership_mismatch",
        sealed: false,
        verified: false,
      });

      const goodOwner = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-delivered",
        runToken: "rt-delivered-1",
        hostOwner: "mac-primary",
      });
      expect(goodOwner.error).toBeUndefined();
      expect(["running", "finished"]).toContain(goodOwner.result?.status);
      expect(goodOwner.result).toMatchObject({
        sessionId,
        verified: true,
        sealed: false,
      });

      // 5b. Ambiguous prompt delivery (control call on live session that does not advance seq/running)
      //     MUST record `delivery_uncertain` -> `queryDispatch` returns `unknown`, NEVER `not_accepted`!
      const ambigRes = await bridge1.call("session.control", {
        sessionId,
        op: "prompt",
        dispatchKey: "dk-ambig",
        runToken: "rt-ambig-1",
        hostOwner: "mac-primary",
        args: {},
      });
      expect(ambigRes.error).toBeDefined();
      const qAmbig = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-ambig",
        runToken: "rt-ambig-1",
        hostOwner: "mac-primary",
      });
      expect(qAmbig.error).toBeUndefined();
      expect(qAmbig.result).toMatchObject({
        status: "unknown",
        reason: "delivery_uncertain",
        sealed: false,
        verified: false,
      });

      // 5c. In-flight turn (`stayRunning: true`) -> `running`; then `abort` -> `finished` with
      //     `runStatus: "aborted"` (NEVER hardcoded `"completed"`), and starting Turn 2 on the same
      //     session MUST keep Turn 1 `finished`/`aborted` (NEVER falsely flipping Turn 1 to `running`).
      const abortSess = await bridge1.call("session.start", {
        hostId: "host-abort-1",
        runtimeId: "blood-echo",
        hostOwner: "mac-primary",
      });
      expect(abortSess.error).toBeUndefined();
      const abortSid = asStr(abortSess.result?.sessionId);
      const abortPrompt = await bridge1.call("session.control", {
        sessionId: abortSid,
        op: "prompt",
        dispatchKey: "dk-abort-1",
        runToken: "rt-abort-1",
        hostOwner: "mac-primary",
        args: { input: "abort me", options: { stayRunning: true } },
      });
      expect(abortPrompt.error).toBeUndefined();
      const qBeforeAbort = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-abort-1",
        runToken: "rt-abort-1",
        hostOwner: "mac-primary",
      });
      expect(qBeforeAbort.result).toMatchObject({
        status: "running",
        sessionId: abortSid,
        nativeId: abortSid,
        verified: true,
        sealed: false,
      });
      const abortCtrl = await bridge1.call("session.control", {
        sessionId: abortSid,
        op: "abort",
      });
      expect(abortCtrl.error).toBeUndefined();
      const qAbort = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-abort-1",
        runToken: "rt-abort-1",
        hostOwner: "mac-primary",
      });
      expect(qAbort.error).toBeUndefined();
      expect(qAbort.result).toMatchObject({
        status: "finished",
        runStatus: "aborted",
        verified: true,
        sealed: false,
      });
      const turn2Prompt = await bridge1.call("session.control", {
        sessionId: abortSid,
        op: "prompt",
        dispatchKey: "dk-turn2-1",
        runToken: "rt-turn2-1",
        hostOwner: "mac-primary",
        args: { input: "second turn", options: { stayRunning: true } },
      });
      expect(turn2Prompt.error).toBeUndefined();
      const qAbortAfterTurn2 = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-abort-1",
        runToken: "rt-abort-1",
        hostOwner: "mac-primary",
      });
      expect(qAbortAfterTurn2.result).toMatchObject({
        status: "finished",
        runStatus: "aborted",
        verified: true,
        sealed: false,
      });
      const qTurn2 = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-turn2-1",
        runToken: "rt-turn2-1",
        hostOwner: "mac-primary",
      });
      expect(qTurn2.result).toMatchObject({
        status: "running",
        verified: true,
        sealed: false,
      });

      // 6. Newer bridge handshakes (`connGen=2`) -> stale bridge1 queryDispatch rejected as `stale_owner`!
      const bridge2 = new BridgeClient(bloodServerBin, sockPath);
      bridges.push(bridge2);
      await bridge2.waitReady();
      const h2 = await bridge2.call("hello", {});
      expect(h2.result?.connGen).toBe(2);

      const staleQuery = await bridge1.call("session.queryDispatch", {
        dispatchKey: "dk-delivered",
        runToken: "rt-delivered-1",
        hostOwner: "mac-primary",
      });
      expect(staleQuery.result).toMatchObject({
        kind: "rejected",
        code: "stale_owner",
      });

      const stop = await bridge2.call("shutdown", { force: true });
      expect(stop.result).toMatchObject({ stopping: true });
    },
    30_000,
  );

  it.skipIf(!hasBloodBin)(
    "opens an SSH folder as a project without scanning the local filesystem",
    async () => {
      const { root, client, machineId, remoteHome } = await connectedSsh();
      const { wire } = client;
      const repo = join(remoteHome, "team repo");
      mkdirSync(join(repo, ".git", "objects"), { recursive: true });
      mkdirSync(join(repo, ".git", "refs"), { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      mkdirSync(join(repo, "src"));
      const folder = { machineId, path: join(repo, "src") };
      // M-048: remote `projects.scanNested` delegates to SSH daemon (`repos.scan`), failing closed when offline.
      await expect(
        wire.call("projects", "scanNested", folder),
      ).rejects.toMatchObject({
        problem: { code: "machine_offline" },
      });
      const added = await wire.call("projects", "add", folder);
      expect(added).toMatchObject({
        existed: false,
        project: { machineId, path: repo, display: "~/team repo", git: true },
      });
      if (!isRecord(added) || !isRecord(added.project)) {
        throw new Error("missing SSH project");
      }
      const projectId = asStr(added.project.id);
      expect(
        await wire.call("projects", "add", { machineId, path: "~/team repo" }),
      ).toMatchObject({
        existed: true,
        project: { id: projectId },
      });
      const extra = join(remoteHome, "extra");
      mkdirSync(extra);
      expect(
        await wire.call("projects", "addDirectory", {
          projectId,
          path: "~/extra",
        }),
      ).toMatchObject({
        directory: { machineId, path: extra, display: "~/extra" },
      });
      expect(await wire.call("projects", "add", { path: repo })).toMatchObject({
        existed: false,
        project: { machineId: "primary", path: repo },
      });
      const missing = join(remoteHome, "missing");
      // M-048: `projects.create` is primary-only (`unknown_machine`); `projects.add` validates remote paths (`not_found`).
      await expect(
        wire.call("projects", "create", { machineId, path: missing }),
      ).rejects.toMatchObject({
        problem: { code: "unknown_machine" },
      });
      await expect(
        wire.call("projects", "add", { machineId, path: missing }),
      ).rejects.toMatchObject({
        problem: { code: "not_found" },
      });
      expect(existsSync(missing)).toBe(false);
      // Even an existing project with an accessible local namesake must pass the remote identity check.
      writeFileSync(join(root, "identity"), "another-machine\n");
      await expect(wire.call("projects", "add", folder)).rejects.toMatchObject({
        problem: { code: "offline" },
      });
    },
  );
});
