/*
 * Wave 7 Track 4 (w7-host-legacy-cleanup):
 * N7 Standalone Blood Host Launcher (`YUKI_HOST_BACKEND=blood|node`) tests.
 *
 * - Always runs unit & fail-closed validation tests (including clean checkouts
 *   without compiled `yuki-server`).
 * - Live E2E against compiled `yuki-server host` honors clean-checkout skip
 *   unless `YUKI_REQUIRE_BLOOD_BIN=1` or `YUKI_TEST_SERVER_BIN` is set.
 * - Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  launchStandaloneBloodHost,
  resolveHostBackend,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const mockAcpAgentPath = `${repoRoot}/apps/host/test/fixtures/mock-acp-agent.mjs`;
const pluginHostScriptPath = `${repoRoot}/apps/host/src/plugins/blood-plugin-host.ts`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const EXPECTED_HONEST_OPS: readonly string[] = [
  "auth.status",
  "devices.list",
  "devices.register",
  "devices.revoke",
  "agents.create",
  "agents.list",
  "projects.create",
  "projects.list",
  "conversations.create",
  "conversations.list",
  "conversations.history",
  "chat.send",
  "chat.approve",
  "chat.cancel",
  "sessions.list",
  "sessions.history",
  "tasks.create",
  "tasks.list",
  "tasks.run",
  "tasks.complete",
  "tasks.gate",
  "tasks.cleanupLock",
  "swarms.post",
  "swarms.stopAll",
  "schedules.create",
  "schedules.list",
  "schedules.pause",
  "schedules.delete",
  "schedules.trigger",
  "memory.sync",
  "memory.search",
  "memory.status",
  "library.mcp.upsert",
  "library.mcp.list",
  "library.skills.upsert",
  "library.skills.list",
  "terminal.open",
  "terminal.write",
  "terminal.resize",
  "terminal.close",
  "plugins.activate",
  "plugins.invoke",
  "plugins.disable",
  "plugins.status",
  "settings.get",
  "settings.set",
  "workspaces.status",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

const tempDirs: string[] = [];
const handles: StandaloneBloodHostHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle !== undefined) {
      await handle.stop().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("N7 Standalone Blood Host Launcher — resolveHostBackend", () => {
  it("defaults to node when YUKI_HOST_BACKEND is unset, blank, or node", () => {
    expect(resolveHostBackend({})).toEqual({ backend: "node" });
    expect(resolveHostBackend({ YUKI_HOST_BACKEND: "  " })).toEqual({
      backend: "node",
    });
    expect(resolveHostBackend({ YUKI_HOST_BACKEND: "node" })).toEqual({
      backend: "node",
    });
    expect(resolveHostBackend({ YUKI_HOST_BACKEND: " NODE " })).toEqual({
      backend: "node",
    });
  });

  it("fails closed on invalid YUKI_HOST_BACKEND values", () => {
    for (const bad of ["auto", "rust", "invalid", "true", "1"]) {
      expect(() => resolveHostBackend({ YUKI_HOST_BACKEND: bad })).toThrow(
        /Invalid YUKI_HOST_BACKEND/u,
      );
    }
  });

  it("fails closed when YUKI_HOST_BACKEND=blood and binary or SQLite lib is missing or win32", () => {
    const dir = makeTempDir("yuki-n7-resolve-");
    const missingBin = join(dir, "missing-yuki-server");
    expect(() =>
      resolveHostBackend(
        { YUKI_HOST_BACKEND: "blood" },
        { bloodServerBin: missingBin, platform: "linux" },
      ),
    ).toThrow(/binary not found/u);

    const fakeBin = join(dir, "yuki-server");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    expect(() =>
      resolveHostBackend(
        {
          YUKI_HOST_BACKEND: "blood",
          YUKI_SQLITE_LIB: join(dir, "missing-libsqlite3.so.0"),
        },
        { bloodServerBin: fakeBin, platform: "linux" },
      ),
    ).toThrow(/SQLite library not found/u);

    expect(() =>
      resolveHostBackend(
        { YUKI_HOST_BACKEND: "blood" },
        { bloodServerBin: fakeBin, platform: "win32" },
      ),
    ).toThrow(/not supported on win32/u);
  });

  it("resolves blood backend with explicit binary and SQLite library when present", () => {
    const dir = makeTempDir("yuki-n7-resolve-ok-");
    const fakeBin = join(dir, "yuki-server");
    const fakeSqlite = join(dir, "libsqlite3.so.0");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(fakeSqlite, "sqlite");

    expect(
      resolveHostBackend(
        { YUKI_HOST_BACKEND: "blood" },
        { bloodServerBin: fakeBin, platform: "linux" },
      ),
    ).toEqual({
      backend: "blood",
      binaryPath: fakeBin,
      sqliteLib: fakeSqlite,
    });
  });
});

describe("N7 Standalone Blood Host Launcher — failure surfacing", () => {
  it("rejects invalid launch arguments fail-closed before spawning", async () => {
    const dir = makeTempDir("yuki-n7-invalid-");
    await expect(
      launchStandaloneBloodHost({
        dataDir: "",
        migrationsDir,
      }),
    ).rejects.toThrow(/dataDir/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        port: 70_000,
      }),
    ).rejects.toThrow(/port/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        authToken: "   ",
      }),
    ).rejects.toThrow(/authToken/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir: join(dir, "no-such-migrations"),
      }),
    ).rejects.toThrow(/migrationsDir/u);
  });

  it("surfaces exact exit code and stderr immediately on early child exit", async () => {
    const dir = makeTempDir("yuki-n7-early-exit-");
    const fakeBin = join(dir, "failing-server.sh");
    writeFileSync(
      fakeBin,
      "#!/bin/sh\necho 'simulated boot error: bad schema' >&2\nexit 42\n",
    );
    chmodSync(fakeBin, 0o755);

    await expect(
      launchStandaloneBloodHost({
        dataDir: join(dir, "data"),
        migrationsDir,
        bloodServerBin: fakeBin,
        readyTimeoutMs: 5000,
      }),
    ).rejects.toThrow(
      /exited before becoming ready \(code=42, signal=null\): simulated boot error: bad schema/u,
    );
  });

  it("terminates a stuck binary on readiness timeout leaving 0 orphan processes", async () => {
    const dir = makeTempDir("yuki-n7-timeout-");
    const pidFile = join(dir, "stuck.pid");
    const fakeBin = join(dir, "stuck-server.sh");
    writeFileSync(
      fakeBin,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec tail -f /dev/null\n`,
    );
    chmodSync(fakeBin, 0o755);

    await expect(
      launchStandaloneBloodHost({
        dataDir: join(dir, "data"),
        migrationsDir,
        bloodServerBin: fakeBin,
        readyTimeoutMs: 250,
        shutdownTimeoutMs: 1000,
      }),
    ).rejects.toThrow(/Timed out after 250ms/u);

    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(isPidAlive(pid)).toBe(false);
    }
  });
});

const hasBloodBin = existsSync(bloodServerBin);
const liveDescribe = hasBloodBin || requireBloodBin ? describe : describe.skip;

liveDescribe(
  "N7 Standalone Blood Host Launcher — Live E2E (yuki-server host)",
  () => {
    it("boots standalone yuki-server host, serves /up + 47 honest WS hello.ops, and shuts down cleanly with 0 orphans", async () => {
      if (!hasBloodBin) {
        throw new Error(
          `YUKI_REQUIRE_BLOOD_BIN=1 but binary missing at ${bloodServerBin}`,
        );
      }
      const dataDir = makeTempDir("yuki-n7-launcher-e2e-");
      const authToken = "yuki-n7-launcher-secret-token";
      const beforeTerm = process.listenerCount("SIGTERM");
      const beforeInt = process.listenerCount("SIGINT");

      const host = await launchStandaloneBloodHost({
        dataDir,
        migrationsDir,
        port: 0,
        authToken,
        acpCmd: process.execPath,
        acpArgs: [mockAcpAgentPath],
        pluginCmd: process.execPath,
        pluginArgs: [pluginHostScriptPath, "--worker"],
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        forwardSignals: true,
      });
      handles.push(host);

      expect(host.pid).toBeGreaterThan(0);
      expect(host.port).toBeGreaterThan(0);
      expect(isPidAlive(host.pid)).toBe(true);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm + 1);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt + 1);

      // 1. `/up` responds 200 OK without auth.
      const upRes = await fetch(`${host.baseUrl}/up`);
      expect(upRes.status).toBe(200);

      // 2. Unauthenticated `/ws` fails closed (401).
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(host.wsUrl);
          ws.once("open", () => {
            ws.close();
            resolve();
          });
          ws.once("error", (err) => {
            reject(err);
          });
        }),
      ).rejects.toThrow(/401/u);

      // 3. Authenticated `/ws` `hello` advertises exact 47 honest ops.
      const helloFrame = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const ws = new WebSocket(host.wsUrl, {
            headers: { authorization: `Bearer ${authToken}` },
          });
          const timer = setTimeout(() => {
            ws.close();
            reject(new Error("timed out waiting for hello frame"));
          }, 5000);
          ws.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          ws.once("open", () => {
            ws.send(
              JSON.stringify({
                op: "hello",
                protocolVersion: PROTOCOL_VERSION,
              }),
            );
          });
          ws.on("message", (data) => {
            let buf: Buffer = Buffer.alloc(0);
            if (Buffer.isBuffer(data)) {
              buf = data;
            } else if (Array.isArray(data)) {
              buf = Buffer.concat(data);
            } else {
              buf = Buffer.from(data);
            }
            const parsed: unknown = JSON.parse(buf.toString("utf8"));
            if (isRecord(parsed) && parsed.type === "hello") {
              clearTimeout(timer);
              ws.close();
              resolve(parsed);
            }
          });
        },
      );

      expect(helloFrame.protocolVersion).toBe(PROTOCOL_VERSION);
      const ops = Array.isArray(helloFrame.ops) ? helloFrame.ops : [];
      const opNames = ops.map((entry) =>
        isRecord(entry) && typeof entry.name === "string" ? entry.name : "",
      );
      expect(opNames).toEqual(EXPECTED_HONEST_OPS);
      expect(opNames.length).toBe(47);

      // 4. Clean `SIGTERM` shutdown with 0 orphans & listener cleanup.
      const exit = await host.stop();
      expect(exit.code).toBe(0);
      expect(isPidAlive(host.pid)).toBe(false);
      expect(existsSync(host.readyFile)).toBe(false);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    }, 30_000);
  },
);
