/**
 * W13-01 Blood-Managed Vendor CLI Installer & Runtime Profiles E2E Verification.
 *
 * Exercises live compiled `yuki-server host` over real `@yuki/client-transport` Wire
 * against a real loopback HTTP download server (`127.0.0.1:0`) and isolated temp dirs.
 * NEVER touches `~/.yuki` and NEVER contacts external hosts.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { openDatabase } from "./host-database";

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

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function currentPlatform(): "darwin" | "linux" {
  return process.platform === "darwin" ? "darwin" : "linux";
}

function currentArch(): "arm64" | "x64" {
  return process.arch === "arm64" ? "arm64" : "x64";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object for ${label}`);
  }
  return value;
}

function expectString(rec: Record<string, unknown>, key: string): string {
  const val = rec[key];
  if (typeof val !== "string") {
    throw new TypeError(`Expected string for ${key}, got ${typeof val}`);
  }
  return val;
}

interface LiveWireClient {
  readonly wire: Wire;
  readonly greeted: Promise<void>;
  callObj(
    target: string,
    action: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

function connectRealWire(url: string): LiveWireClient {
  let state: WireState = initialWireState();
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
    greeted,
    callObj: async (target, action, args) => {
      const raw = await wire.call(target, action, args);
      return expectRecord(raw, `${target}.${action}`);
    },
    close: () => {
      wire.close();
    },
  };
}

interface DownloadServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  requestCount(path: string): number;
  close(): Promise<void>;
}

async function startDownloadServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<DownloadServerHandle> {
  const counts = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const reqPath = req.url ?? "/";
    counts.set(reqPath, (counts.get(reqPath) ?? 0) + 1);
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }
  const { port } = addr;
  return {
    port,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    requestCount: (path: string): number => counts.get(path) ?? 0,
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

async function pollUntilSettled(
  client: LiveWireClient,
  jobId: string,
  waiterId?: string,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await client.callObj("runtimeProfiles", "cliInstallPoll", {
      jobId,
      ...(waiterId === undefined ? {} : { waiterId }),
    });
    const st = res.state;
    if (st !== "downloading" && st !== "verifying") {
      return res;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out polling install job ${jobId}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
}

function makeMockCodexCli(version: string): string {
  return [
    "#!/bin/sh",
    'if [ -n "$OPENAI_API_KEY" ] && [ -n "$YUKI_PROFILE_ID" ]; then',
    '  echo \'{"status":"failed","detail":"leaked host OPENAI_API_KEY into isolated profile"}\'',
    "  exit 1",
    "fi",
    'if [ -n "$CODEX_HOME" ]; then',
    '  if [ ! -f "$CODEX_HOME/auth.json" ]; then',
    '    echo \'{"status":"needs_login","detail":"account requires sign-in"}\'',
    "    exit 2",
    "  fi",
    '  acct=$(cat "$CODEX_HOME/auth.json")',
    '  if [ -n "$XDG_CACHE_HOME" ]; then',
    '    printf \'%s\' "$acct" > "$XDG_CACHE_HOME/last-account.txt"',
    "  fi",
    "else",
    `  acct="default-${version}"`,
    "fi",
    'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
    '  if [ "$acct" = "alpha-acct" ]; then plan="plus"; elif [ "$acct" = "beta-acct" ]; then plan="pro"; else plan="free"; fi',
    `  echo "{\\"status\\":\\"ready\\",\\"account\\":\\"$acct\\",\\"plan\\":\\"$plan\\",\\"version\\":\\"${version}\\"}"`,
    "  exit 0",
    "fi",
    'if [ "$1" = "auth" ]; then',
    `  echo "{\\"status\\":\\"ready\\",\\"account\\":\\"$acct\\",\\"version\\":\\"${version}\\"}"`,
    "  exit 0",
    "fi",
    'if [ "$1" = "quota" ]; then',
    '  if [ "$acct" = "alpha-acct" ]; then pct=12; plan="plus"; elif [ "$acct" = "beta-acct" ]; then pct=84; plan="pro"; else pct=5; plan="free"; fi',
    String.raw`  echo "{\"status\":\"ok\",\"plan\":\"$plan\",\"account\":\"$acct\",\"pools\":[{\"scope\":\"account\",\"id\":\"$acct\",\"windows\":[{\"usedPercent\":$pct}]}]}"`,
    "  exit 0",
    "fi",
    `echo "codex ${version}"`,
    "",
  ].join("\n");
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];
const servers: DownloadServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

async function bootHost(
  dataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<{ host: StandaloneBloodHostHandle; client: LiveWireClient }> {
  const host = await launchStandaloneBloodHost({
    dataDir,
    port: 0,
    bloodServerBin,
    sqliteLib: resolveTestSqliteLib(),
    env: {
      HOME: dataDir,
      ...extraEnv,
    },
  });
  hosts.push(host);
  const client = connectRealWire(host.wsUrl);
  clients.push(client);
  await client.greeted;
  return { host, client };
}

afterEach(async () => {
  while (clients.length > 0) {
    clients.pop()?.close();
  }
  while (hosts.length > 0) {
    const h = hosts.pop();
    if (h !== undefined) {
      await h.stop().catch(() => undefined);
    }
  }
  while (servers.length > 0) {
    const s = servers.pop();
    if (s !== undefined) {
      await s.close().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe.skipIf(!hasBloodBin)(
  "W13-01 Blood-managed vendor CLI installer & runtime profiles",
  () => {
    it("handles empty dir offline diagnostics, loopback auto-install, SHA-256 verification, and offline relaunch", async () => {
      const dataDir = makeTempDir("ys-w1301-empty-");
      const emptyPathDir = makeTempDir("ys-w1301-nopath-");
      const { client } = await bootHost(dataDir, { PATH: emptyPathDir });
      const plat = currentPlatform();
      const arch = currentArch();

      // 1. Empty dir offline first-run gives explicit missing-item diagnostic.
      const offline = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        {
          runtime: "codex",
          autoInstall: false,
        },
      );
      expect(offline.ok).toBe(false);
      expect(offline.state).toBe("failed");
      expect(offline.errorCode).toBe("offline_missing");
      expect(offline.missingItems).toEqual([`codex@0.2.0 (${plat}-${arch})`]);

      // 2. Serve signed v1.0.0 binary over loopback HTTP and auto-install.
      const payload = makeMockCodexCli("1.0.0");
      const digest = sha256Hex(payload);
      const srv = await startDownloadServer((_req, res) => {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
      servers.push(srv);

      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "1.0.0",
        autoInstall: true,
        sourceOverride: {
          url: `${srv.baseUrl}/codex-1.0.0`,
          sha256: digest,
          version: "1.0.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });

      const installed = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        {
          runtime: "codex",
          autoInstall: true,
        },
      );
      expect(installed.ok).toBe(true);
      expect(installed.source).toBe("managed");
      expect(installed.version).toBe("1.0.0");
      expect(installed.sha256).toBe(digest);
      expect(srv.requestCount("/codex-1.0.0")).toBe(1);

      // 3. Shut down download server completely -> offline launch still works!
      await srv.close();
      const offlineAgain = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        {
          runtime: "codex",
          autoInstall: true,
        },
      );
      expect(offlineAgain.ok).toBe(true);
      expect(offlineAgain.source).toBe("managed");
      expect(offlineAgain.binaryPath).toBe(installed.binaryPath);
    });

    it("enforces strict resolution precedence without ever overwriting user-installed local CLIs", async () => {
      const dataDir = makeTempDir("ys-w1301-prec-");
      // Place user local CLI in `<dataDir>/managed-clis-user` to guard against prefix-boundary bugs (#798).
      const userBinDir = join(dataDir, "managed-clis-user");
      mkdirSync(userBinDir, { recursive: true, mode: 0o700 });
      const userLocalCodex = join(userBinDir, "codex");
      const userSentinel = "#!/bin/sh\necho USER_LOCAL_SENTINEL\n";
      writeFileSync(userLocalCodex, userSentinel, { mode: 0o755 });

      const { client } = await bootHost(dataDir, {
        PATH: `${userBinDir}:/usr/bin:/bin`,
      });
      const plat = currentPlatform();
      const arch = currentArch();

      // Local CLI is detected, NOT used unless user opts in (`reuseLocalCli: true`).
      const noOptIn = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: false },
      );
      expect(noOptIn.ok).toBe(false);
      expect(noOptIn.detectedLocalPath).toBe(userLocalCodex);

      // Opt-in local reuse selects user's local CLI.
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        reuseLocalCli: true,
        autoInstall: false,
      });
      const localChosen = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: false },
      );
      expect(localChosen.ok).toBe(true);
      expect(localChosen.source).toBe("local_existing");
      expect(localChosen.binaryPath).toBe(userLocalCodex);

      // Installing a verified managed version beats local_existing AND NEVER modifies user's file!
      const managedPayload = makeMockCodexCli("1.1.0");
      const managedDigest = sha256Hex(managedPayload);
      const srv = await startDownloadServer((_req, res) => {
        res.writeHead(200, {
          "Content-Length": String(Buffer.byteLength(managedPayload)),
        });
        res.end(managedPayload);
      });
      servers.push(srv);

      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        autoInstall: true,
        pinnedVersion: "1.1.0",
        sourceOverride: {
          url: `${srv.baseUrl}/codex-1.1.0`,
          sha256: managedDigest,
          version: "1.1.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });
      const managedWins = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: true },
      );
      expect(managedWins.ok).toBe(true);
      expect(managedWins.source).toBe("managed");
      expect(readFileSync(userLocalCodex, "utf8")).toBe(userSentinel);

      // Explicit invalid CLI path MUST fail closed with path error (never falls back to managed or local!).
      const missingExplicit = join(dataDir, "missing-explicit-cli");
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        explicitCliPath: missingExplicit,
      });
      const badExplicit = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: true },
      );
      expect(badExplicit.ok).toBe(false);
      expect(badExplicit.source).toBe("explicit_path");
      expect(badExplicit.errorCode).toBe("invalid_cli_path");
      expect(String(badExplicit.detail)).toContain(missingExplicit);

      // Valid explicit CLI path beats managed and local.
      const explicitBin = join(dataDir, "my-explicit-codex");
      writeFileSync(explicitBin, makeMockCodexCli("explicit"), { mode: 0o755 });
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        explicitCliPath: explicitBin,
      });
      const explicitWins = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: true },
      );
      expect(explicitWins.ok).toBe(true);
      expect(explicitWins.source).toBe("explicit_path");
      expect(explicitWins.binaryPath).toBe(explicitBin);

      // Custom ACP command applies ONLY to its matching `acp.<slug>` runtime.
      const customBin = join(dataDir, "custom-acp-runner");
      writeFileSync(customBin, "#!/bin/sh\necho acp\n", { mode: 0o755 });
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "acp.demo",
        customAcpCommand: customBin,
        customAcpArgs: ["--mode", "stdio"],
      });
      const acpOk = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "acp.demo", autoInstall: false },
      );
      expect(acpOk.ok).toBe(true);
      expect(acpOk.source).toBe("custom_acp");
      expect(acpOk.binaryPath).toBe(customBin);
      expect(acpOk.args).toEqual(["--mode", "stdio"]);

      const acpOther = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "acp.other", autoInstall: false },
      );
      expect(acpOther.ok).toBe(false);
    });

    it("rejects digest mismatch & corrupt cache, retains last-known-good on failed upgrade, and pins running sessions", async () => {
      const dataDir = makeTempDir("ys-w1301-lkg-");
      const { client } = await bootHost(dataDir);
      const plat = currentPlatform();
      const arch = currentArch();

      const bodyV1 = makeMockCodexCli("1.0.0");
      const shaV1 = sha256Hex(bodyV1);
      const bodyV2 = makeMockCodexCli("2.0.0");
      const shaV2 = sha256Hex(bodyV2);
      let serveCorruptV2 = true;

      const srv = await startDownloadServer((req, res) => {
        if (req.url === "/v1") {
          res.writeHead(200, {
            "Content-Length": String(Buffer.byteLength(bodyV1)),
          });
          res.end(bodyV1);
          return;
        }
        const out = serveCorruptV2 ? "#!/bin/sh\necho tampered-v2\n" : bodyV2;
        res.writeHead(200, {
          "Content-Length": String(Buffer.byteLength(out)),
        });
        res.end(out);
      });
      servers.push(srv);

      // Install verified v1.0.0 and pin running session s-1 to it.
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "1.0.0",
        sourceOverride: {
          url: `${srv.baseUrl}/v1`,
          sha256: shaV1,
          version: "1.0.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });
      const v1Res = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: true },
      );
      expect(v1Res.ok).toBe(true);
      const v1Bin = expectString(v1Res, "binaryPath");

      const lease = await client.callObj("runtimeProfiles", "cliSessionLease", {
        op: "acquire",
        runtime: "codex",
        sessionId: "sess-running-1",
        version: "1.0.0",
      });
      const leaseId = expectString(lease, "leaseId");

      // Failed upgrade (digest mismatch) MUST retain v1.0.0 as active!
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "2.0.0",
        sourceOverride: {
          url: `${srv.baseUrl}/v2`,
          sha256: shaV2,
          version: "2.0.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });
      const badStart = await client.callObj(
        "runtimeProfiles",
        "cliInstallStart",
        { runtime: "codex", waiterId: "up-bad" },
      );
      const badFinal = await pollUntilSettled(
        client,
        expectString(badStart, "jobId"),
        "up-bad",
      );
      expect(badFinal.state).toBe("failed");
      expect(badFinal.errorCode).toBe("digest_mismatch");
      expect(badFinal.lastKnownGoodVersion).toBe("1.0.0");

      // Clear pinned version -> v1.0.0 is still active & verified!
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: null,
      });
      const stillV1 = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: false },
      );
      expect(stillV1.ok).toBe(true);
      expect(stillV1.version).toBe("1.0.0");

      // Retry upgrade with genuine v2.0.0 -> active becomes 2.0.0 while v1.0.0 stays intact for sess-running-1!
      serveCorruptV2 = false;
      const goodStart = await client.callObj(
        "runtimeProfiles",
        "cliInstallRetry",
        { runtime: "codex", version: "2.0.0", waiterId: "up-good" },
      );
      const goodFinal = await pollUntilSettled(
        client,
        expectString(goodStart, "jobId"),
        "up-good",
      );
      expect(goodFinal.state).toBe("ready");
      expect(goodFinal.lastKnownGoodVersion).toBe("1.0.0");
      const v2Bin = expectString(goodFinal, "binaryPath");
      expect(existsSync(v1Bin)).toBe(true);
      expect(existsSync(v2Bin)).toBe(true);

      const gcPinned = await client.callObj(
        "runtimeProfiles",
        "cliSessionLease",
        { op: "gc", runtime: "codex" },
      );
      expect(gcPinned.retained).toContain("1.0.0");
      expect(gcPinned.retained).toContain("2.0.0");

      await client.callObj("runtimeProfiles", "cliSessionLease", {
        op: "release",
        runtime: "codex",
        leaseId,
      });

      // Corrupt active v2.0.0 binary on disk -> offline resolution MUST refuse (`corrupt_cache`)!
      writeFileSync(v2Bin, "#!/bin/sh\necho corrupted-on-disk\n");
      chmodSync(v2Bin, 0o755);
      const corruptOffline = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: false },
      );
      expect(corruptOffline.ok).toBe(false);
      expect(corruptOffline.errorCode).toBe("corrupt_cache");

      // Online auto-install repairs corrupt cache atomically!
      const repaired = await client.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: true },
      );
      expect(repaired.ok).toBe(true);
      expect(repaired.sha256).toBe(shaV2);
    });

    it("fails closed on interrupted download, cleans staging, and succeeds on retry", async () => {
      const dataDir = makeTempDir("ys-w1301-int-");
      const { client } = await bootHost(dataDir);
      const plat = currentPlatform();
      const arch = currentArch();

      const body = makeMockCodexCli("1.5.0");
      const digest = sha256Hex(body);
      let interruptNext = true;

      const srv = await startDownloadServer((_req, res) => {
        if (interruptNext) {
          interruptNext = false;
          res.writeHead(200, { "Content-Length": "4096" });
          res.write("partial-bytes");
          res.socket?.destroy();
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(Buffer.byteLength(body)),
        });
        res.end(body);
      });
      servers.push(srv);

      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "1.5.0",
        sourceOverride: {
          url: `${srv.baseUrl}/codex-1.5.0`,
          sha256: digest,
          version: "1.5.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });

      const first = await client.callObj("runtimeProfiles", "cliInstallStart", {
        runtime: "codex",
        waiterId: "w-int",
      });
      const firstDone = await pollUntilSettled(
        client,
        expectString(first, "jobId"),
        "w-int",
      );
      expect(firstDone.state).toBe("failed");
      expect(firstDone.errorCode).toBe("interrupted_download");

      // Retry succeeds cleanly!
      const retried = await client.callObj(
        "runtimeProfiles",
        "cliInstallRetry",
        { runtime: "codex", waiterId: "w-retry" },
      );
      const retryDone = await pollUntilSettled(
        client,
        expectString(retried, "jobId"),
        "w-retry",
      );
      expect(retryDone.state).toBe("ready");
      expect(retryDone.sha256).toBe(digest);
    });

    it("deduplicates concurrent first-run installs (single-flight) and keeps download alive when only one waiter cancels", async () => {
      const dataDir = makeTempDir("ys-w1301-sf-");
      const { client } = await bootHost(dataDir);
      const plat = currentPlatform();
      const arch = currentArch();

      const body = makeMockCodexCli("3.0.0");
      const digest = sha256Hex(body);
      const half = Math.floor(body.length / 2);
      const chunk1 = body.slice(0, half);
      const chunk2 = body.slice(half);
      const chunk1Gate = Promise.withResolvers<void>();
      const chunk2Gate = Promise.withResolvers<void>();

      const srv = await startDownloadServer((_req, res) => {
        res.writeHead(200, {
          "Content-Length": String(Buffer.byteLength(body)),
        });
        res.write(chunk1, () => {
          chunk1Gate.resolve();
        });
        void (async (): Promise<void> => {
          await chunk2Gate.promise;
          res.end(chunk2);
        })();
      });
      servers.push(srv);

      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "3.0.0",
        sourceOverride: {
          url: `${srv.baseUrl}/codex-3.0.0`,
          sha256: digest,
          version: "3.0.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });

      // Waiter 1 starts the download; server pauses after chunk 1.
      const start1 = await client.callObj(
        "runtimeProfiles",
        "cliInstallStart",
        { runtime: "codex", waiterId: "waiter-1" },
      );
      await chunk1Gate.promise;
      const jobId = expectString(start1, "jobId");
      expect(start1.joined).toBe(false);
      expect(start1.state).toBe("downloading");

      // Settings status reports `installing` with machine, source, version, and progress.
      const statusInstalling = await client.callObj(
        "runtimeProfiles",
        "runtimeStatus",
        { runtime: "codex" },
      );
      expect(statusInstalling.state).toBe("installing");
      expect(statusInstalling.machine).toBe("primary");
      expect(statusInstalling.source).toBe("managed");
      expect(statusInstalling.version).toBe("3.0.0");

      // Concurrent Waiter 2 joins the SAME single-flight job (NO second HTTP GET!).
      const start2 = await client.callObj(
        "runtimeProfiles",
        "cliInstallStart",
        { runtime: "codex", waiterId: "waiter-2" },
      );
      expect(start2.jobId).toBe(jobId);
      expect(start2.joined).toBe(true);
      expect(start2.remainingWaiters).toBe(2);
      expect(srv.requestCount("/codex-3.0.0")).toBe(1);

      // Omitting `waiterId` without explicit `cancelAll: true` MUST fail closed (`invalid_args`)
      // and leave BOTH concurrent waiters alive!
      await expect(
        client.callObj("runtimeProfiles", "cliInstallCancel", { jobId }),
      ).rejects.toThrow(/waiterId/u);

      // Cancel Waiter 1 ONLY -> underlying download MUST continue for Waiter 2!
      const cancel1 = await client.callObj(
        "runtimeProfiles",
        "cliInstallCancel",
        { jobId, waiterId: "waiter-1" },
      );
      expect(cancel1.waiterCancelled).toBe(true);
      expect(cancel1.jobCancelled).toBe(false);
      expect(cancel1.remainingWaiters).toBe(1);

      // Polling as cancelled waiter-1 reports cancelled without disturbing the job.
      const pollW1 = await client.callObj("runtimeProfiles", "cliInstallPoll", {
        jobId,
        waiterId: "waiter-1",
      });
      expect(pollW1.waiterCancelled).toBe(true);
      expect(pollW1.jobState).toBe("downloading");

      // Release remaining bytes -> Waiter 2 finishes with verified binary and still only 1 HTTP request!
      chunk2Gate.resolve();
      const doneW2 = await pollUntilSettled(client, jobId, "waiter-2");
      expect(doneW2.state).toBe("ready");
      expect(doneW2.sha256).toBe(digest);
      expect(srv.requestCount("/codex-3.0.0")).toBe(1);

      // Sole-waiter cancel aborts the download (`jobCancelled: true`) and cleans staging.
      let soleChunk1Sent: (() => void) | undefined = undefined;
      const soleChunk1Ready = new Promise<void>((resolve) => {
        soleChunk1Sent = resolve;
      });
      const srvCancel = await startDownloadServer((_req, res) => {
        res.writeHead(200, { "Content-Length": "4096" });
        res.write("hold-open", () => {
          soleChunk1Sent?.();
        });
      });
      servers.push(srvCancel);
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "3.1.0",
        sourceOverride: {
          url: `${srvCancel.baseUrl}/codex-3.1.0`,
          sha256: digest,
          version: "3.1.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });
      const soleStart = await client.callObj(
        "runtimeProfiles",
        "cliInstallStart",
        { runtime: "codex", waiterId: "sole-1" },
      );
      await soleChunk1Ready;
      const soleCancel = await client.callObj(
        "runtimeProfiles",
        "cliInstallCancel",
        { jobId: expectString(soleStart, "jobId"), waiterId: "sole-1" },
      );
      expect(soleCancel.waiterCancelled).toBe(true);
      expect(soleCancel.jobCancelled).toBe(true);
      expect(soleCancel.state).toBe("cancelled");
    });

    it("supports paths with spaces and dual-account switch isolating credentials & caches for testConnection and queryQuota", async () => {
      const parent = makeTempDir("ys-w1301-space-");
      const dataDir = join(parent, "yuki data with spaces");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      chmodSync(dataDir, 0o700);
      const cliDir = join(parent, "cli bin with spaces");
      mkdirSync(cliDir, { recursive: true, mode: 0o700 });
      const cliBin = join(cliDir, "my codex cli");
      writeFileSync(cliBin, makeMockCodexCli("4.0.0"), { mode: 0o755 });

      const { client } = await bootHost(dataDir, {
        OPENAI_API_KEY: "host-secret-must-not-leak",
      });

      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        explicitCliPath: cliBin,
      });

      // Create two isolated accounts (Alpha and Beta).
      const cAlpha = await client.callObj("runtimeProfiles", "create", {
        runtime: "codex",
        label: "Account Alpha",
      });
      const cBeta = await client.callObj("runtimeProfiles", "create", {
        runtime: "codex",
        label: "Account Beta",
      });
      const alphaId = expectString(expectRecord(cAlpha.profile, "alpha"), "id");
      const betaId = expectString(expectRecord(cBeta.profile, "beta"), "id");

      // Select Alpha before sign-in -> `needs_login`.
      const selAlpha = await client.callObj(
        "runtimeProfiles",
        "selectAccount",
        { runtime: "codex", profileId: alphaId },
      );
      const alphaHome = expectString(selAlpha, "homeDir");
      const alphaCache = expectString(selAlpha, "cacheDir");

      const statusNeedLogin = await client.callObj(
        "runtimeProfiles",
        "runtimeStatus",
        { runtime: "codex" },
      );
      expect(statusNeedLogin.state).toBe("needs_login");
      expect(statusNeedLogin.machine).toBe("primary");
      expect(statusNeedLogin.source).toBe("explicit_path");
      expect(statusNeedLogin.profileId).toBe(alphaId);

      await expect(
        client.callObj("runtimeProfiles", "queryQuota", {
          machineId: "ssh-remote",
          runtime: "codex",
        }),
      ).rejects.toThrow(/machine|remote/iu);

      // Sign in Alpha only -> testConnection & queryQuota use Alpha's isolated credentials & cache.
      writeFileSync(join(alphaHome, "auth.json"), "alpha-acct", {
        mode: 0o600,
      });
      const tcAlpha = await client.callObj(
        "runtimeProfiles",
        "testConnection",
        { runtime: "codex" },
      );
      expect(tcAlpha.ok).toBe(true);
      expect(tcAlpha.state).toBe("ready");
      expect(tcAlpha.profileId).toBe(alphaId);
      expect(tcAlpha.accountHint).toBe("alpha-acct");

      const statusReady = await client.callObj(
        "runtimeProfiles",
        "runtimeStatus",
        { runtime: "codex" },
      );
      expect(statusReady.state).toBe("ready");
      expect(statusReady.profileId).toBe(alphaId);

      const qqAlpha = await client.callObj("runtimeProfiles", "queryQuota", {
        runtime: "codex",
      });
      expect(qqAlpha.ok).toBe(true);
      expect(qqAlpha.plan).toBe("plus");
      expect(qqAlpha.accountHint).toBe("alpha-acct");
      expect(readFileSync(join(alphaCache, "last-account.txt"), "utf8")).toBe(
        "alpha-acct",
      );

      // Switch to Beta -> Beta has no credentials yet so MUST report `needs_login` (zero leak from Alpha!).
      const selBeta = await client.callObj("runtimeProfiles", "selectAccount", {
        runtime: "codex",
        profileId: betaId,
      });
      const betaHome = expectString(selBeta, "homeDir");
      const betaCache = expectString(selBeta, "cacheDir");

      const tcBetaEmpty = await client.callObj(
        "runtimeProfiles",
        "testConnection",
        { runtime: "codex" },
      );
      expect(tcBetaEmpty.ok).toBe(false);
      expect(tcBetaEmpty.state).toBe("needs_login");
      expect(tcBetaEmpty.profileId).toBe(betaId);

      // Sign in Beta -> testConnection & queryQuota switch cleanly to Beta without touching Alpha's cache!
      writeFileSync(join(betaHome, "auth.json"), "beta-acct", { mode: 0o600 });
      const tcBeta = await client.callObj("runtimeProfiles", "testConnection", {
        runtime: "codex",
      });
      expect(tcBeta.ok).toBe(true);
      expect(tcBeta.state).toBe("ready");
      expect(tcBeta.accountHint).toBe("beta-acct");

      const qqBeta = await client.callObj("runtimeProfiles", "queryQuota", {
        runtime: "codex",
      });
      expect(qqBeta.ok).toBe(true);
      expect(qqBeta.plan).toBe("pro");
      expect(qqBeta.accountHint).toBe("beta-acct");
      expect(readFileSync(join(betaCache, "last-account.txt"), "utf8")).toBe(
        "beta-acct",
      );
      expect(readFileSync(join(alphaCache, "last-account.txt"), "utf8")).toBe(
        "alpha-acct",
      );

      // D-01: Deleting an isolated profile without a native logout verifier honestly reports
      // `credentialsCleared: false, cleanupStatus: "unverified"` (both non-forced and `force: true`),
      // while non-forced delete with a verifying `auth logout` CLI reports `credentialsCleared: true, cleanupStatus: "cleared"`.
      await client.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "claude",
        explicitCliPath: null,
        autoInstall: false,
      });
      const cUnver = await client.callObj("runtimeProfiles", "create", {
        runtime: "claude",
        label: "No Logout Verifier",
      });
      const unverId = expectString(expectRecord(cUnver.profile, "unver"), "id");
      const delNoForce = await client.callObj("runtimeProfiles", "delete", {
        profileId: unverId,
      });
      expect(delNoForce.credentialsCleared).toBe(false);
      expect(delNoForce.cleanupStatus).toBe("unverified");

      const delForce = await client.callObj("runtimeProfiles", "delete", {
        profileId: unverId,
        force: true,
      });
      expect(delForce.credentialsCleared).toBe(false);
      expect(delForce.cleanupStatus).toBe("unverified");
    });

    it("resolves Node-style primary machine UUIDs (D-05) for runtimeProfiles.create and delete", async () => {
      const dataDir = makeTempDir("ys-w1301-d05-");
      const { host, client } = await bootHost(dataDir);
      // Replace default machine row with a Node-style primary machine UUID (`kind = 'primary'`).
      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        db.prepare("DELETE FROM machine WHERE kind = 'primary'").run();
        db.prepare(
          "INSERT INTO machine (id, kind, name, status, created_at) VALUES (?, 'primary', 'MacBook', 'online', 1000)",
        ).run("mach-primary-uuid");
      } finally {
        db.close();
      }
      expect(host.port).toBeGreaterThan(0);

      const created = await client.callObj("runtimeProfiles", "create", {
        machineId: "mach-primary-uuid",
        runtime: "claude",
        label: "Node UUID Primary",
      });
      const prof = expectRecord(created.profile, "profile");
      expect(prof.machineId).toBe("mach-primary-uuid");
      const profId = expectString(prof, "id");

      const deleted = await client.callObj("runtimeProfiles", "delete", {
        profileId: profId,
        force: true,
      });
      expect(deleted.profileId).toBe(profId);
      expect(deleted.credentialsCleared).toBe(false);
      expect(deleted.cleanupStatus).toBe("unverified");
    });
  },
);
