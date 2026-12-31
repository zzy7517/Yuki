/**
 * P0 Real-Machine Bug #2 End-to-End Wire Tests:
 * Remote SSH / Devbox Subscription Quota & Remote Magpie Chain
 * (`@yuki/client-transport` real Wire <-> compiled `yuki-server host` <->
 *  mock SSH <-> real compiled `yuki-server remote-daemon` & direct-SSH fallback).
 *
 * Uses isolated temporary directories and loopback TCP/UDS only.
 * NEVER touches `~/.yuki` or `~/.ssh`.
 */
import {
  validateOperationResult,
  validateStateSnapshot,
} from "../../../packages/client-contracts/test/runtime-schema-validator";
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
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
const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));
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

interface RealWireClient {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  close(): void;
}

function connectRealWire(url: string): RealWireClient {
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
  let resolveHello: (() => void) | undefined = undefined;
  let rejectHello: ((err: Error) => void) | undefined = undefined;
  const greeted = new Promise<void>((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });

  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        resolveHello?.();
      },
      incompatible: () => {
        rejectHello?.(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        rejectHello?.(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (data) => {
        const text = decodeWsPayload(data);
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
    state: () => state,
    greeted,
    close: () => {
      wire.close();
    },
  };
}

async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
      }, 25);
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForSshHostConnected(
  client: RealWireClient,
  hostId: string,
): Promise<void> {
  await waitUntil(() => {
    const list: unknown = client.state().targets.sshHosts?.sections.list;
    if (!Array.isArray(list)) {
      return false;
    }
    const row: unknown = list.find(
      (item: unknown) => isRecord(item) && item.id === hostId,
    );
    return (
      isRecord(row) &&
      isRecord(row.connection) &&
      row.connection.status === "connected"
    );
  }, `ssh host ${hostId} connected`);
}

/** Writes an executable fake ACP adapter script returning distinct percentages per default/profile account. */
function writeAcpAdapter(
  path: string,
  opts: {
    defaultPct: number;
    defaultPlan: string;
    profilePct?: number;
    profilePlan?: string;
    expectedProfileSuffix?: string;
    resetsAtSec: number;
  },
): void {
  const script = `#!${process.execPath}
const readline = require("node:readline");
const codexHome = process.env.CODEX_HOME;
const isProfile = typeof codexHome === "string" && codexHome.length > 0;
if (isProfile) {
  if (${JSON.stringify(opts.expectedProfileSuffix ?? "")} && !codexHome.endsWith(${JSON.stringify(opts.expectedProfileSuffix ?? "")})) {
    process.stderr.write("wrong CODEX_HOME: " + codexHome + "\\n");
    process.exit(2);
  }
  if (process.env.OPENAI_API_KEY !== undefined) {
    process.stderr.write("ambient OPENAI_API_KEY leaked\\n");
    process.exit(3);
  }
}
const pct = isProfile ? ${String(opts.profilePct ?? opts.defaultPct)} : ${String(opts.defaultPct)};
const plan = isProfile ? ${JSON.stringify(opts.profilePlan ?? opts.defaultPlan)} : ${JSON.stringify(opts.defaultPlan)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { lody: { rateLimits: { version: 1, query: true } } } },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "_lody/rate_limits/get") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        fetchedAtEpochSeconds: 1797577200,
        rateLimited: false,
        rateLimits: [{
          scope: { providerId: "acp", accountId: "private-acct@invalid.test" },
          planName: plan,
          limitId: "account",
          windows: [{
            label: "5h",
            usedPercent: pct,
            windowDurationSeconds: 18000,
            resetsAtEpochSeconds: ${String(opts.resetsAtSec)},
          }],
        }],
      },
    }) + "\\n");
  }
});
`;
  writeFileSync(path, script, { mode: 0o700 });
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: RealWireClient[] = [];
const daemons: ChildProcess[] = [];
const servers: Server[] = [];
const restoreModes: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const p of restoreModes.splice(0)) {
    try {
      chmodSync(p, 0o700);
    } catch {
      /* best effort */
    }
  }
  for (const c of clients.splice(0)) {
    c.close();
  }
  for (const h of hosts.splice(0)) {
    await h.stop();
  }
  for (const d of daemons.splice(0)) {
    d.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        d.kill("SIGKILL");
        resolve();
      }, 2000);
      d.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  for (const s of servers.splice(0)) {
    s.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!hasBloodBin)(
  "Blood remote subscription quota & remote Magpie end-to-end",
  () => {
    it("reads remote Magpie gateway/cards, targeted refresh, opt-out, and isolated remote profiles via live remote-daemon", async () => {
      const root = makeTempDir("ys-rq-");
      const localData = join(root, "local-data");
      const localBin = join(root, "local-bin");
      const remoteHome = join(root, "remote-home");
      const remoteRoot = join(remoteHome, ".yuki-remote");
      const remoteBin = join(root, "remote-bin");
      const remoteSock = join(remoteRoot, "run", "agent-1.sock");
      mkdirSync(localData, { recursive: true, mode: 0o700 });
      chmodSync(localData, 0o700);
      mkdirSync(localBin, { recursive: true });
      mkdirSync(remoteBin, { recursive: true });
      mkdirSync(join(remoteHome, ".config", "magpie"), { recursive: true });

      // Local default codex adapter reports 11% (must NEVER be substituted for remote devbox!).
      writeAcpAdapter(join(localBin, "acp-extension-codex"), {
        defaultPct: 11,
        defaultPlan: "free",
        resetsAtSec: 1_797_580_000,
      });

      // Remote devbox codex adapter reports 64% for default, 28% for isolated profile `prof_dev_ok`.
      writeAcpAdapter(join(remoteBin, "acp-extension-codex"), {
        defaultPct: 64,
        defaultPlan: "team",
        profilePct: 28,
        profilePlan: "enterprise",
        expectedProfileSuffix: "/agent-profiles/codex/prof_dev_ok/home",
        resetsAtSec: 1_797_595_200,
      });

      // Remote devbox unified `cursor-agent`, `agy`, and Mistral `vibe` (`vibe-acp` + `~/.vibe/.env` + loopback budget API).
      writeFileSync(
        join(remoteBin, "cursor-agent"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]'; exit 0; fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  echo '{"status":"ok","plan":"Ultra","period":"monthly","usedPercent":33.5,"resetsAt":"2027-01-12T11:31:18Z"}'
  exit 0
fi
exit 1
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(remoteBin, "agy"),
        `#!/bin/sh
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.76,"reset_time":"2027-01-06T15:47:21Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.86,"reset_time":"2026-12-31T06:14:06Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.66,"reset_time":"2026-12-31T06:34:48Z"}]}]}}}'
  exit 0
fi
exit 1
`,
        { mode: 0o755 },
      );
      writeFileSync(join(remoteBin, "vibe-acp"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      mkdirSync(join(remoteHome, ".vibe"), { recursive: true });
      writeFileSync(
        join(remoteHome, ".vibe", "auth_mechanism.json"),
        JSON.stringify({ version: 1, mechanism: "api_key" }),
      );
      writeFileSync(
        join(remoteHome, ".vibe", ".env"),
        'MISTRAL_API_KEY="devbox-vibe-key"\n',
      );
      const vibeServer = createServer((req, res) => {
        if (req.headers.authorization !== "Bearer devbox-vibe-key") {
          res.writeHead(401).end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            vibe_budget: {
              usage_percentage: 85,
              initial_budget: 300,
              reset_at: "2027-01-01T00:00:00Z",
              payg_enabled: false,
            },
          }),
        );
      });
      servers.push(vibeServer);
      await new Promise<void>((resolve, reject) => {
        vibeServer.once("error", reject);
        vibeServer.listen(0, "127.0.0.1", resolve);
      });
      const vibeAddr = vibeServer.address();
      if (vibeAddr === null || typeof vibeAddr === "string") {
        throw new Error("missing vibe server port");
      }
      const remoteVibeUrl = `http://127.0.0.1:${String(vibeAddr.port)}/v1/billing/budget`;

      // Prepare isolated remote profiles under `<remoteRoot>/agent-profiles/codex/`:
      // 1) `prof_dev_ok` (valid 0700)
      // 2) `prof_dev_unreadable` (`chmod 000` -> explicit `unreadable`)
      // 3) `prof_dev_missing` (no directory -> explicit `credentials_missing`)
      const apBase = join(remoteRoot, "agent-profiles");
      const apCodex = join(apBase, "codex");
      const profOk = join(apCodex, "prof_dev_ok");
      const profOkHome = join(profOk, "home");
      const profUnread = join(apCodex, "prof_dev_unreadable");
      const profUnreadHome = join(profUnread, "home");
      for (const d of [
        remoteRoot,
        apBase,
        apCodex,
        profOk,
        profOkHome,
        profUnread,
        profUnreadHome,
      ]) {
        mkdirSync(d, { mode: 0o700, recursive: true });
        chmodSync(d, 0o700);
      }
      chmodSync(profUnreadHome, 0o000);
      restoreModes.push(profUnreadHome);

      // Start a loopback Magpie HTTP gateway belonging to the remote devbox only.
      const gatewayRequests: string[] = [];
      const secretUser = "devbox-secret@invalid.test";
      const resetCodex = new Date(Date.now() + 3 * 3_600_000).toISOString();
      const resetZhipu = new Date(Date.now() + 24 * 3_600_000).toISOString();
      const gateway = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        gatewayRequests.push(`${req.method ?? "GET"} ${url.pathname}`);
        const isPost = req.method === "POST";
        if (
          isPost &&
          (url.searchParams.get("provider") !== "zhipu" ||
            url.searchParams.get("user") !== secretUser)
        ) {
          res.writeHead(400).end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: [
              {
                provider: "codex",
                user: secretUser,
                asOf: new Date().toISOString(),
                windows: [{ name: "5 hours", used: 0, resetsAt: resetCodex }],
              },
              {
                provider: "zhipu",
                user: secretUser,
                asOf: new Date().toISOString(),
                windows: [
                  {
                    name: "Weekly",
                    used: isPost ? 58 : 37,
                    resetsAt: resetZhipu,
                  },
                ],
              },
            ],
          }),
        );
      });
      servers.push(gateway);
      await new Promise<void>((resolve, reject) => {
        gateway.once("error", reject);
        gateway.listen(0, "127.0.0.1", resolve);
      });
      const gwAddr = gateway.address();
      if (gwAddr === null || typeof gwAddr === "string") {
        throw new Error("missing gateway port");
      }
      writeFileSync(
        join(remoteHome, ".config", "magpie", "gateway.json"),
        JSON.stringify({ addr: `127.0.0.1:${String(gwAddr.port)}` }),
      );

      // Spawn the real Blood `yuki-server remote-daemon` in the isolated remote environment.
      const sqliteLib = resolveTestSqliteLib();
      const remoteDaemon = spawn(
        bloodServerBin,
        ["remote-daemon", "--root", remoteRoot, "--socket", remoteSock],
        {
          stdio: "ignore",
          env: {
            HOME: remoteHome,
            PATH: `${remoteBin}:/usr/bin:/bin`,
            YUKI_VIBE_USAGE_URL: remoteVibeUrl,
            ...(sqliteLib === undefined ? {} : { YUKI_SQLITE_LIB: sqliteLib }),
          },
        },
      );
      daemons.push(remoteDaemon);
      await waitUntil(
        () => existsSync(remoteSock),
        "remote-daemon socket ready",
      );

      // Write an isolated mock `ssh` executable routing `devbox.invalid` to our real remote-daemon.
      const sshScript = `#!${process.execPath}
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const dashIdx = args.indexOf("--");
const dest = dashIdx >= 0 ? args[dashIdx + 1] : "";
const remoteCmd = dashIdx >= 0 ? (args[dashIdx + 2] || "") : "";
if (dest !== "devbox.invalid") {
  process.exit(255);
}
if (remoteCmd.includes("YUKI_HANDSHAKE")) {
  process.stdout.write("YUKI_HANDSHAKE\\t" + ${JSON.stringify(remoteHome)} + "\\tLinux\\tx86_64\\tdevbox-fp-1\\tldd (GNU libc) 2.39\\n");
  process.exit(0);
}
if (remoteCmd.includes("YUKI_START_OK")) {
  process.stdout.write("YUKI_START_OK\\t" + ${JSON.stringify(bloodServerBin)} + "\\n");
  process.exit(0);
}
if (remoteCmd.includes("--stdio-bridge")) {
  const child = spawn(${JSON.stringify(bloodServerBin)}, ["remote-daemon", "--stdio-bridge", ${JSON.stringify(remoteSock)}], {
    stdio: "inherit",
    env: {
      HOME: ${JSON.stringify(remoteHome)},
      PATH: ${JSON.stringify(`${remoteBin}:/usr/bin:/bin`)},
      ...(process.env.YUKI_SQLITE_LIB ? { YUKI_SQLITE_LIB: process.env.YUKI_SQLITE_LIB } : {}),
    },
  });
  child.on("exit", (code) => process.exit(code ?? 1));
  return;
}
process.exit(1);
`;
      writeFileSync(join(localBin, "ssh"), sshScript, { mode: 0o700 });

      const host = await launchStandaloneBloodHost({
        dataDir: localData,
        bloodServerBin,
        sqliteLib,
        env: {
          HOME: localData,
          PATH: `${localBin}:/usr/bin:/bin`,
          OPENAI_API_KEY: "local-secret-must-never-leak",
          YUKI_SSH_BLOOD_BIN: "",
        },
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;
      client.wire.subscribe("subscription");

      // Register and connect the remote Devbox host (real framed `hello` -> `runtime.magpieCards` + `runtime.accountUsage`).
      const added = await client.wire.call("sshHosts", "add", {
        host: "devbox.invalid",
      });
      if (
        !isRecord(added) ||
        !isRecord(added.host) ||
        typeof added.host.id !== "string" ||
        typeof added.host.machineId !== "string"
      ) {
        throw new Error("missing added ssh host");
      }
      const hostId = added.host.id;
      const remoteMachineId = added.host.machineId;
      client.wire.subscribe("sshHosts");
      const connected = await client.wire.call("sshHosts", "connect", {
        hostId,
      });
      expect(connected).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });
      await waitForSshHostConnected(client, hostId);

      // Seed 3 remote isolated profiles in host SQLite (`ok`, `unreadable`, `missing`).
      const db = openDatabase(join(localData, "yuki.sqlite"));
      try {
        const now = Date.now();
        const ins = db.prepare(
          "INSERT INTO runtime_profile (id, machine_id, runtime, label, shared_host_assets, created_at, updated_at) VALUES (?, ?, 'codex', ?, 0, ?, ?)",
        );
        ins.run("prof_dev_ok", remoteMachineId, "Devbox Isolated", now, now);
        ins.run(
          "prof_dev_unreadable",
          remoteMachineId,
          "Devbox Unreadable",
          now,
          now,
        );
        ins.run(
          "prof_dev_missing",
          remoteMachineId,
          "Devbox Missing",
          now,
          now,
        );
      } finally {
        db.close();
      }

      // 1. Refresh remote Devbox -> populates remote Magpie gateway cards (including 0% used + reset times)
      //    AND isolated remote profile readings (never falling back to local 11% or remote default 64%!).
      const refreshed = await client.wire.call("subscription", "refresh", {
        machineId: remoteMachineId,
      });
      expect(
        validateOperationResult("subscription", "refresh", refreshed),
      ).toEqual([]);
      expect(JSON.stringify(refreshed)).not.toContain(secretUser);
      expect(JSON.stringify(refreshed)).not.toContain("private-acct");
      expect(refreshed).toMatchObject({
        machineId: remoteMachineId,
        magpieDetected: true,
        useMagpie: true,
      });
      if (
        !isRecord(refreshed) ||
        !Array.isArray(refreshed.readings) ||
        !Array.isArray(refreshed.profileReadings)
      ) {
        throw new Error("missing subscription arrays");
      }
      const codexViaMagpie: unknown = refreshed.readings.find(
        (r: unknown) => isRecord(r) && r.source === "codex",
      );
      expect(codexViaMagpie).toMatchObject({
        source: "codex",
        viaMagpie: true,
        status: "ok",
        pools: [
          {
            windows: [
              {
                usedRatio: 0,
                durationMs: 18_000_000,
                resetsAt: Date.parse(resetCodex),
              },
            ],
          },
        ],
      });
      const zhipuCard: unknown = refreshed.profileReadings.find(
        (r: unknown) =>
          isRecord(r) && r.source === "magpie" && r.profileLabel === "智谱 GLM",
      );
      expect(zhipuCard).toMatchObject({
        source: "magpie",
        viaMagpie: true,
        brandId: "Zhipu",
        status: "ok",
        pools: [
          {
            windows: [
              {
                usedRatio: 0.37,
                resetsAt: Date.parse(resetZhipu),
              },
            ],
          },
        ],
      });
      expect(
        refreshed.readings.find(
          (r: unknown) => isRecord(r) && r.source === "cursor",
        ),
      ).toMatchObject({
        source: "cursor",
        status: "ok",
        plan: "ultra",
        pools: [
          {
            scope: "account",
            windows: [
              {
                id: "plan",
                usedRatio: 0.335,
                resetsAt: Date.parse("2027-01-12T11:31:18Z"),
              },
            ],
          },
        ],
      });
      expect(
        refreshed.readings.find(
          (r: unknown) => isRecord(r) && r.source === "antigravity",
        ),
      ).toMatchObject({
        source: "antigravity",
        status: "ok",
        pools: [
          {
            scope: "models",
            name: "Gemini Models",
            windows: [
              { id: "gemini-5h", durationMs: 18_000_000 },
              { id: "gemini-weekly", durationMs: 604_800_000 },
            ],
          },
          {
            scope: "models",
            name: "Claude and GPT models",
            windows: [{ id: "3p-5h", durationMs: 18_000_000 }],
          },
        ],
      });
      expect(
        refreshed.readings.find(
          (r: unknown) => isRecord(r) && r.source === "vibe",
        ),
      ).toMatchObject({
        source: "vibe",
        status: "ok",
        pools: [
          {
            scope: "account",
            windows: [
              {
                id: "vibe-budget",
                label: "Vibe Code",
                usedRatio: 0.85,
                resetsAt: Date.parse("2027-01-01T00:00:00Z"),
              },
            ],
          },
        ],
      });
      // Isolated remote profiles: valid reads 28%, unreadable -> error/unreadable, missing -> unavailable/credentials_missing.
      expect(
        refreshed.profileReadings.find(
          (r: unknown) => isRecord(r) && r.profileId === "prof_dev_ok",
        ),
      ).toMatchObject({
        source: "codex",
        profileId: "prof_dev_ok",
        status: "ok",
        plan: "enterprise",
        pools: [
          {
            windows: [
              {
                usedRatio: 0.28,
                durationMs: 18_000_000,
                resetsAt: 1_797_595_200_000,
              },
            ],
          },
        ],
      });
      expect(
        refreshed.profileReadings.find(
          (r: unknown) => isRecord(r) && r.profileId === "prof_dev_unreadable",
        ),
      ).toMatchObject({
        source: "codex",
        profileId: "prof_dev_unreadable",
        status: "error",
        reason: "unreadable",
        pools: [],
      });
      expect(
        refreshed.profileReadings.find(
          (r: unknown) => isRecord(r) && r.profileId === "prof_dev_missing",
        ),
      ).toMatchObject({
        source: "codex",
        profileId: "prof_dev_missing",
        status: "unavailable",
        reason: "credentials_missing",
        pools: [],
      });

      // Verify reactive `subscription` state target received the live remote update and passes contract validation.
      await waitUntil(() => {
        const list = client.state().targets.subscription?.sections.list;
        return (
          Array.isArray(list) &&
          list.some(
            (m: unknown) =>
              isRecord(m) &&
              m.machineId === remoteMachineId &&
              m.magpieDetected === true &&
              m.useMagpie === true,
          )
        );
      }, "reactive subscription target update");
      const subTarget = client.state().targets.subscription;
      if (subTarget === undefined) {
        throw new Error("missing subscription target");
      }
      expect(validateStateSnapshot("subscription", subTarget.sections)).toEqual(
        [],
      );

      // 2. Targeted Magpie refresh on the remote Zhipu card triggers POST /refresh on the remote gateway.
      if (!isRecord(zhipuCard) || typeof zhipuCard.profileId !== "string") {
        throw new Error("missing zhipu card id");
      }
      const targeted = await client.wire.call("subscription", "refresh", {
        machineId: remoteMachineId,
        source: "magpie",
        profileId: zhipuCard.profileId,
        force: true,
      });
      expect(
        validateOperationResult("subscription", "refresh", targeted),
      ).toEqual([]);
      expect(gatewayRequests).toContain("POST /v1/magpie/quotas/refresh");
      if (!isRecord(targeted) || !Array.isArray(targeted.profileReadings)) {
        throw new Error("missing targeted profileReadings");
      }
      const updatedZhipu: unknown = targeted.profileReadings.find(
        (r: unknown) => isRecord(r) && r.profileId === zhipuCard.profileId,
      );
      expect(updatedZhipu).toMatchObject({
        profileId: zhipuCard.profileId,
        pools: [{ windows: [{ usedRatio: 0.58 }] }],
      });

      // 3. Disabling Magpie on the remote Devbox removes Magpie cards and falls back to remote native ACP (64%, NOT local 11%).
      const off = await client.wire.call("subscription", "setMagpie", {
        machineId: remoteMachineId,
        enabled: false,
      });
      expect(validateOperationResult("subscription", "setMagpie", off)).toEqual(
        [],
      );
      expect(off).toMatchObject({
        machineId: remoteMachineId,
        magpieDetected: true,
        useMagpie: false,
      });
      expect(JSON.stringify(off)).not.toContain("智谱 GLM");
      if (!isRecord(off) || !Array.isArray(off.readings)) {
        throw new Error("missing off readings");
      }
      expect(
        off.readings.find((r: unknown) => isRecord(r) && r.source === "codex"),
      ).toMatchObject({
        source: "codex",
        status: "ok",
        plan: "team",
        pools: [
          { windows: [{ usedRatio: 0.64, resetsAt: 1_797_595_200_000 }] },
        ],
      });

      // 4. Re-enabling Magpie restores remote Magpie cards cleanly.
      const backOn = await client.wire.call("subscription", "setMagpie", {
        machineId: remoteMachineId,
        enabled: true,
      });
      expect(
        validateOperationResult("subscription", "setMagpie", backOn),
      ).toEqual([]);
      expect(backOn).toMatchObject({
        machineId: remoteMachineId,
        magpieDetected: true,
        useMagpie: true,
      });
    }, 30_000);

    it("supports direct-SSH remote Magpie & isolated profile fallback and reports explicit offline errors", async () => {
      const root = makeTempDir("ys-rq-ssh-");
      const localData = join(root, "local-data");
      const localBin = join(root, "local-bin");
      const devboxHome = join(root, "devbox-home");
      const devboxBin = join(root, "devbox-bin");
      mkdirSync(localData, { recursive: true, mode: 0o700 });
      chmodSync(localData, 0o700);
      mkdirSync(localBin, { recursive: true });
      mkdirSync(devboxBin, { recursive: true });
      mkdirSync(join(devboxHome, ".config", "magpie"), { recursive: true });

      // Local default codex reports 12% (must never leak to remote devbox).
      writeAcpAdapter(join(localBin, "acp-extension-codex"), {
        defaultPct: 12,
        defaultPlan: "free",
        resetsAtSec: 1_797_580_000,
      });
      // Direct-SSH devbox adapter reports 41% for isolated profile `prof_ssh_1`.
      writeAcpAdapter(join(devboxBin, "acp-extension-codex"), {
        defaultPct: 88,
        defaultPlan: "pro",
        profilePct: 41,
        profilePlan: "max",
        expectedProfileSuffix: "/agent-profiles/codex/prof_ssh_1/home",
        resetsAtSec: 1_797_599_000,
      });
      const profHome = join(
        devboxHome,
        ".yuki-remote",
        "agent-profiles",
        "codex",
        "prof_ssh_1",
        "home",
      );
      mkdirSync(profHome, { mode: 0o700, recursive: true });

      // Remote devbox has fresh Magpie `quotas.json` (no gateway, no remote-daemon).
      const sampledAt = Date.now() - 2000;
      const resetAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
      writeFileSync(
        join(devboxHome, ".config", "magpie", "quotas.json"),
        JSON.stringify({
          codex: {
            at: new Date(sampledAt).toISOString(),
            quota: {
              provider: "codex",
              user: "direct-secret@invalid.test",
              windows: [{ name: "5 hours", used: 44, resetsAt: resetAt }],
            },
          },
          grok: {
            at: new Date(sampledAt).toISOString(),
            quota: {
              provider: "grok",
              user: "direct-secret@invalid.test",
              windows: [{ name: "Week", used: 15, resetsAt: resetAt }],
            },
          },
        }),
      );

      // Direct-SSH mock: rejects daemon start (forcing direct-SSH mode), executes remote sh commands in `devboxHome`.
      const sshScript = `#!${process.execPath}
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const dashIdx = args.indexOf("--");
const dest = dashIdx >= 0 ? args[dashIdx + 1] : "";
const remoteCmd = dashIdx >= 0 ? (args[dashIdx + 2] || "") : "";
if (dest !== "direct-devbox.invalid") {
  process.exit(255);
}
if (remoteCmd.includes("YUKI_HANDSHAKE")) {
  process.stdout.write("YUKI_HANDSHAKE\\t" + ${JSON.stringify(devboxHome)} + "\\tLinux\\tx86_64\\tdirect-fp-2\\tglibc 2.34\\n");
  process.exit(0);
}
if (remoteCmd.includes("YUKI_START_OK") || remoteCmd.includes("--stdio-bridge")) {
  process.exit(1);
}
const child = spawn("/bin/sh", ["-c", remoteCmd], {
  stdio: "inherit",
  env: {
    HOME: ${JSON.stringify(devboxHome)},
    PATH: ${JSON.stringify(`${devboxBin}:/usr/bin:/bin`)},
  },
});
child.on("exit", (code) => process.exit(code ?? 1));
`;
      writeFileSync(join(localBin, "ssh"), sshScript, { mode: 0o700 });

      const host = await launchStandaloneBloodHost({
        dataDir: localData,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: localData,
          PATH: `${localBin}:/usr/bin:/bin`,
          OPENAI_API_KEY: "local-key-isolated",
          YUKI_SSH_BLOOD_BIN: "",
        },
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;
      client.wire.subscribe("subscription");

      const added = await client.wire.call("sshHosts", "add", {
        host: "direct-devbox.invalid",
      });
      if (
        !isRecord(added) ||
        !isRecord(added.host) ||
        typeof added.host.id !== "string" ||
        typeof added.host.machineId !== "string"
      ) {
        throw new Error("missing direct ssh host");
      }
      const hostId = added.host.id;
      const machineId = added.host.machineId;
      client.wire.subscribe("sshHosts");
      expect(
        await client.wire.call("sshHosts", "connect", { hostId }),
      ).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });
      await waitForSshHostConnected(client, hostId);

      const db = openDatabase(join(localData, "yuki.sqlite"));
      try {
        const now = Date.now();
        db.prepare(
          "INSERT INTO runtime_profile (id, machine_id, runtime, label, shared_host_assets, created_at, updated_at) VALUES ('prof_ssh_1', ?, 'codex', 'SSH Profile', 0, ?, ?)",
        ).run(machineId, now, now);
      } finally {
        db.close();
      }

      // Direct-SSH refresh loads remote Magpie quotas.json, while isolated remote profile fails closed
      // as `usage_unsupported` when the remote lacks `runtime.profilePrepare` (never substituting local 12%!).
      const res = await client.wire.call("subscription", "refresh", {
        machineId,
      });
      expect(validateOperationResult("subscription", "refresh", res)).toEqual(
        [],
      );
      expect(JSON.stringify(res)).not.toContain("direct-secret");
      expect(res).toMatchObject({
        machineId,
        magpieDetected: true,
        useMagpie: true,
      });
      if (
        !isRecord(res) ||
        !Array.isArray(res.readings) ||
        !Array.isArray(res.profileReadings)
      ) {
        throw new Error("missing direct-ssh readings");
      }
      const sshCodex: unknown = res.readings.find(
        (r: unknown) => isRecord(r) && r.source === "codex",
      );
      expect(sshCodex).toMatchObject({
        source: "codex",
        viaMagpie: true,
        status: "ok",
        pools: [
          { windows: [{ usedRatio: 0.44, resetsAt: Date.parse(resetAt) }] },
        ],
      });
      const sshProf: unknown = res.profileReadings.find(
        (r: unknown) => isRecord(r) && r.profileId === "prof_ssh_1",
      );
      expect(sshProf).toMatchObject({
        source: "codex",
        profileId: "prof_ssh_1",
        status: "unavailable",
        reason: "usage_unsupported",
        pools: [],
      });
      const sshGrok: unknown = res.profileReadings.find(
        (r: unknown) =>
          isRecord(r) && r.source === "magpie" && r.profileLabel === "Grok",
      );
      expect(sshGrok).toMatchObject({
        source: "magpie",
        profileLabel: "Grok",
        viaMagpie: true,
        pools: [{ windows: [{ usedRatio: 0.15 }] }],
      });

      // Disconnect devbox -> refreshing an offline remote machine returns explicit `machine_offline`
      // without crashing and without substituting local quota!
      await client.wire.call("sshHosts", "disconnect", { hostId });
      const offlineAdded = await client.wire.call("sshHosts", "add", {
        host: "offline-devbox.invalid",
      });
      if (
        !isRecord(offlineAdded) ||
        !isRecord(offlineAdded.host) ||
        typeof offlineAdded.host.machineId !== "string"
      ) {
        throw new Error("missing offline host");
      }
      const offlineMid = offlineAdded.host.machineId;
      const offlineRes = await client.wire.call("subscription", "refresh", {
        machineId: offlineMid,
        source: "codex",
        force: true,
      });
      expect(
        validateOperationResult("subscription", "refresh", offlineRes),
      ).toEqual([]);
      expect(offlineRes).toMatchObject({
        machineId: offlineMid,
        magpieDetected: false,
        useMagpie: false,
      });
      if (!isRecord(offlineRes) || !Array.isArray(offlineRes.readings)) {
        throw new Error("missing offline readings");
      }
      const offlineCodex: unknown = offlineRes.readings.find(
        (r: unknown) => isRecord(r) && r.source === "codex",
      );
      expect(offlineCodex).toMatchObject({
        source: "codex",
        status: "error",
        reason: "machine_offline",
        pools: [],
      });
      await waitUntil(() => {
        const list = client.state().targets.subscription?.sections.list;
        return (
          Array.isArray(list) &&
          list.some(
            (m: unknown) =>
              isRecord(m) &&
              m.machineId === offlineMid &&
              Array.isArray(m.readings) &&
              m.readings.some(
                (r: unknown) =>
                  isRecord(r) &&
                  r.source === "codex" &&
                  r.reason === "machine_offline",
              ),
          )
        );
      }, "offline machine subscription state");
      const offlineSubTarget = client.state().targets.subscription;
      if (offlineSubTarget === undefined) {
        throw new Error("missing offline subscription target");
      }
      expect(
        validateStateSnapshot("subscription", offlineSubTarget.sections),
      ).toEqual([]);
    }, 30_000);
  },
);
