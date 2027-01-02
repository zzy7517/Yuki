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
import { pluginWorkerArgs } from "./fixtures/blood-plugin-args";
import { spawnSync } from "node:child_process";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  defaultPluginWorkerArgs,
  extractForwardedPluginPreloadArgs,
  launchStandaloneBloodHost,
  resolveHostBackend,
  resolvePackagedHostEnv,
  type ResolveHostBackendOptions,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { openDatabase } from "./host-database";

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
  it("defaults to blood when YUKI_HOST_BACKEND is unset, blank, or blood", () => {
    const dir = makeTempDir("yuki-n7-default-");
    const fakeBin = join(dir, "yuki-server");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    for (const env of [
      {},
      { YUKI_HOST_BACKEND: "  " },
      { YUKI_HOST_BACKEND: "blood" },
      { YUKI_HOST_BACKEND: " BLOOD " },
    ]) {
      expect(
        resolveHostBackend(env, { bloodServerBin: fakeBin, platform: "linux" }),
      ).toEqual({
        backend: "blood",
        binaryPath: fakeBin,
        sqliteLib: undefined,
      });
    }
  });

  it("fails closed on retired node or invalid YUKI_HOST_BACKEND values", () => {
    for (const bad of [
      "node",
      " NODE ",
      "auto",
      "rust",
      "invalid",
      "true",
      "1",
    ]) {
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

  it("lets dyld resolve the macOS system SQLite install name", () => {
    const sqliteLib = "/usr/lib/libsqlite3.dylib";
    const options = {
      bloodServerBin: process.execPath,
      platform: "darwin",
    } satisfies ResolveHostBackendOptions;
    expect(
      resolveHostBackend(
        { YUKI_HOST_BACKEND: "blood", YUKI_SQLITE_LIB: sqliteLib },
        options,
      ),
    ).toMatchObject({ backend: "blood", sqliteLib });
    expect(() =>
      resolveHostBackend(
        {
          YUKI_HOST_BACKEND: "blood",
          YUKI_SQLITE_LIB: "/usr/lib/missing-sqlite.dylib",
        },
        options,
      ),
    ).toThrow(/SQLite library not found/u);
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

  it("resolves packaged host/assets and host/adapters env defaults without overwriting explicit overrides", () => {
    const dir = makeTempDir("yuki-n7-packaged-env-");
    const resources = join(dir, "Yuki.app", "Contents", "Resources");
    const hostDir = join(resources, "host");
    const binPath = join(hostDir, "bin", "yuki-server");
    const libsDir = join(hostDir, "assets", "artifacts-libs");
    const templatesDir = join(hostDir, "assets", "artifacts-templates");
    const pricesPath = join(hostDir, "assets", "bundled-prices.json.gz");
    const adaptersDir = join(hostDir, "adapters");
    const nodeDir = join(hostDir, "node");
    mkdirSync(join(hostDir, "bin"), { recursive: true });
    mkdirSync(libsDir, { recursive: true });
    mkdirSync(templatesDir, { recursive: true });
    mkdirSync(adaptersDir, { recursive: true });
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
    writeFileSync(pricesPath, "gz");

    expect(resolvePackagedHostEnv(binPath, {})).toEqual({
      YUKI_ARTIFACTS_LIBS_DIR: libsDir,
      YUKI_ARTIFACTS_TEMPLATES_DIR: templatesDir,
      YUKI_BUNDLED_PRICES_PATH: pricesPath,
      YUKI_DESKTOP_RESOURCES_DIR: resources,
    });

    // Explicit env values are preserved and never overwritten.
    expect(
      resolvePackagedHostEnv(binPath, {
        YUKI_ARTIFACTS_LIBS_DIR: "/custom/libs",
        YUKI_BUNDLED_PRICES_PATH: "/custom/prices.json.gz",
      }),
    ).toEqual({
      YUKI_ARTIFACTS_TEMPLATES_DIR: templatesDir,
      YUKI_DESKTOP_RESOURCES_DIR: resources,
    });
  });
});

describe("N7 Standalone Blood Host Launcher — failure surfacing", () => {
  it("builds default plugin worker args with --use-env-proxy and non-tsx --import preloads (#62 P0-1)", () => {
    const withProxy = defaultPluginWorkerArgs(
      { HTTPS_PROXY: "http://127.0.0.1:7890" },
      [
        "--import",
        "tsx",
        "--import",
        "/custom/preload.mjs",
        "--import=tsx/esm",
        "--import=/other/hook.mjs",
      ],
    );
    expect(withProxy[0]).toBe("--use-env-proxy");
    expect(withProxy).toContain("/custom/preload.mjs");
    expect(withProxy).toContain("/other/hook.mjs");
    expect(withProxy.join(" ")).not.toContain("tsx");
    expect(withProxy.at(-1)).toBe("--worker");

    const disabledProxy = defaultPluginWorkerArgs(
      { HTTPS_PROXY: "http://127.0.0.1:7890", NODE_USE_ENV_PROXY: "0" },
      [],
    );
    expect(disabledProxy).not.toContain("--use-env-proxy");

    const noProxy = defaultPluginWorkerArgs({}, []);
    expect(noProxy).not.toContain("--use-env-proxy");
    expect(
      extractForwardedPluginPreloadArgs([
        "--import",
        "tsx",
        "--import",
        "/ok.mjs",
      ]),
    ).toEqual(["--import", "/ok.mjs"]);
  });

  it("validates options before resolving a binary or touching caller files", async () => {
    const dir = makeTempDir("yuki-n7-owned-");
    const dataDir = join(dir, "new");
    const readyFile = join(dir, "baseline.json");
    writeFileSync(readyFile, "baseline");
    const options = { dataDir, readyFile, bloodServerBin: process.execPath };
    await expect(
      launchStandaloneBloodHost({
        ...options,
        readyFile: "  ",
        bloodServerBin: join(dir, "missing"),
      }),
    ).rejects.toThrow(/readyFile/u);
    await expect(
      launchStandaloneBloodHost({ ...options, httpTimeoutMs: 0 }),
    ).rejects.toThrow(/httpTimeoutMs/u);
    expect(readFileSync(readyFile, "utf8")).toBe("baseline");
    await expect(launchStandaloneBloodHost(options)).rejects.toThrow(
      /readyFile/u,
    );
    expect(readFileSync(readyFile, "utf8")).toBe("baseline");
    expect(existsSync(dataDir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "selects the native host at the CLI before loading Node runtimes",
    () => {
      const dir = makeTempDir("yuki-n7-cli-");
      const bin = join(dir, "server");
      writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 42\n', {
        mode: 0o700,
      });
      const guard = join(dir, "guard.mjs");
      writeFileSync(
        guard,
        `import { registerHooks } from "node:module";
      registerHooks({resolve(name, context, next) {
        if (name.startsWith("@yuki/runtimes") || name === "./host") throw Error("loaded Node runtimes");
        return next(name, context);
      }});`,
      );
      const run = (...args: string[]): ReturnType<typeof spawnSync> =>
        spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "--import",
            guard,
            "src/main.ts",
            "--data-dir",
            dir,
            "--port",
            "0",
            ...args,
          ],
          {
            cwd: join(repoRoot, "apps/host"),
            timeout: 5000,
            env: {
              HOME: dir,
              YUKI_HOST_BACKEND: "blood",
              YUKI_BLOOD_SERVER_BIN: bin,
            },
          },
        );
      const launched = run("--host", "127.0.0.1");
      expect(launched.status, launched.stderr.toString()).toBe(42);
      const clientDistRoot = resolvePath(repoRoot, "apps/client/dist");
      let detectedWebDir: string | undefined = undefined;
      if (existsSync(clientDistRoot)) {
        const found: { name: string; dir: string }[] = [];
        for (const name of [".", ...readdirSync(clientDistRoot)]) {
          const candidate = resolvePath(clientDistRoot, name);
          if (existsSync(resolvePath(candidate, "index.html"))) {
            found.push({ name, dir: candidate });
          }
        }
        detectedWebDir = (found.find((one) => one.name === "Yuki") ?? found[0])
          ?.dir;
      }
      const [pluginCmdFlag, pluginCmdVal, ...restPluginArgs] = pluginWorkerArgs;
      expect(launched.stdout.toString().trim().split("\n")).toEqual([
        "host",
        "--data-dir",
        dir,
        "--port",
        "0",
        ...(detectedWebDir === undefined ? [] : ["--web-dir", detectedWebDir]),
        "--checkout",
        repoRoot,
        pluginCmdFlag,
        pluginCmdVal,
        "--plugin-arg",
        "--import",
        "--plugin-arg",
        guard,
        ...restPluginArgs,
      ]);
      const packaged = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          guard,
          "src/main.ts",
          "--data-dir",
          dir,
          "--port",
          "0",
        ],
        {
          cwd: join(repoRoot, "apps/host"),
          timeout: 5000,
          env: {
            HOME: dir,
            YUKI_HOST_BACKEND: "blood",
            YUKI_BLOOD_SERVER_BIN: bin,
            YUKI_PACKAGED: "1",
          },
        },
      );
      expect(packaged.status, packaged.stderr.toString()).toBe(42);
      expect(packaged.stdout.toString().trim().split("\n")).not.toContain(
        "--checkout",
      );
      const withDevbox = run("--devbox");
      expect(withDevbox.status, withDevbox.stderr.toString()).toBe(42);
      expect(withDevbox.stdout.toString().trim().split("\n")).toContain(
        "--devbox",
      );
      const withCheckout = run("--checkout", dir, "--dev");
      expect(withCheckout.status, withCheckout.stderr.toString()).toBe(42);
      const checkoutArgs = withCheckout.stdout.toString().trim().split("\n");
      expect(checkoutArgs).toContain("--checkout");
      expect(checkoutArgs).toContain(dir);
      expect(checkoutArgs).toContain("--dev");
    },
  );

  it.skipIf(process.platform === "win32")(
    "surfaces full stderr on fast child crashes by settling on close",
    async () => {
      const dir = makeTempDir("yuki-n7-fast-stderr-");
      const bin = join(dir, "fast-fail-server");
      const tailMarker = "FAST_CRASH_TAIL_SENTINEL_9981";
      writeFileSync(
        bin,
        `#!/bin/sh\nawk 'BEGIN { for (i = 0; i < 400; i++) printf("line-%04d-padding-padding-padding-padding\\n", i); printf("${tailMarker}\\n"); }' >&2\nexit 17\n`,
        { mode: 0o700 },
      );
      await expect(
        launchStandaloneBloodHost({
          dataDir: join(dir, "data"),
          port: 0,
          bloodServerBin: bin,
        }),
      ).rejects.toThrow(new RegExp(tailMarker, "u"));
    },
  );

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
        migrationsDir,
        host: "   ",
      }),
    ).rejects.toThrow(/host/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        webDir: join(dir, "no-such-web-dir"),
      }),
    ).rejects.toThrow(/webDir/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        tokenFile: "   ",
      }),
    ).rejects.toThrow(/tokenFile/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        worktreesDir: "   ",
      }),
    ).rejects.toThrow(/worktreesDir/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        allowOrigins: ["https://ok.example\r\nX-Injected: 1"],
      }),
    ).rejects.toThrow(/allowOrigins/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir: join(dir, "no-such-migrations"),
      }),
    ).rejects.toThrow(/migrationsDir/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        readyFile: "   ",
      }),
    ).rejects.toThrow(/readyFile/u);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        readyFile: dir,
      }),
    ).rejects.toThrow(/directory or symlink/u);
    const readyLink = join(dir, "ready-link.json");
    symlinkSync(join(dir, "nonexistent-target.json"), readyLink);
    await expect(
      launchStandaloneBloodHost({
        dataDir: dir,
        migrationsDir,
        readyFile: readyLink,
      }),
    ).rejects.toThrow(/directory or symlink/u);
  });

  it("ignores symlinked readyFile and mismatched/missing pid payloads", async () => {
    const dir = makeTempDir("yuki-n7-symlink-ready-");
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const addr = server.address();
      const decoyPort =
        addr !== null && typeof addr === "object" ? addr.port : 0;
      const decoyReady = join(dir, "decoy-ready.json");
      writeFileSync(
        decoyReady,
        JSON.stringify({ port: decoyPort, pid: process.pid }),
      );
      const readyPath = join(dir, "host-ready.json");
      const fakeBin = join(dir, "symlink-spoofer.sh");
      writeFileSync(
        fakeBin,
        `#!/bin/sh\nln -sf ${JSON.stringify(decoyReady)} ${JSON.stringify(readyPath)}\nexec tail -f /dev/null\n`,
      );
      chmodSync(fakeBin, 0o755);

      await expect(
        launchStandaloneBloodHost({
          dataDir: join(dir, "data"),
          migrationsDir,
          readyFile: readyPath,
          bloodServerBin: fakeBin,
          readyTimeoutMs: 300,
          shutdownTimeoutMs: 1000,
        }),
      ).rejects.toThrow(/Timed out after 300ms/u);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it("clears shutdown timeout timer on clean exit so stop() does not hold the event loop", async () => {
    const dir = makeTempDir("yuki-n7-timer-unref-");
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const addr = server.address();
      const port = addr !== null && typeof addr === "object" ? addr.port : 0;
      const readyPath = join(dir, "ready.json");
      const fakeBin = join(dir, "clean-exit.sh");
      writeFileSync(
        fakeBin,
        `#!/bin/sh\ntrap 'exit 0' TERM\nprintf '{"port":%d,"pid":%d}\\n' ${String(port)} $$ > ${JSON.stringify(readyPath)}\nwhile true; do sleep 0.05; done\n`,
      );
      chmodSync(fakeBin, 0o755);

      const timeoutsBefore = process
        .getActiveResourcesInfo()
        .filter((r) => r === "Timeout").length;
      const handle = await launchStandaloneBloodHost({
        dataDir: join(dir, "fresh-data"),
        migrationsDir,
        readyFile: readyPath,
        bloodServerBin: fakeBin,
        shutdownTimeoutMs: 30_000,
      });
      handles.push(handle);
      expect(statSync(join(dir, "fresh-data")).mode & 0o777).toBe(0o700);
      const start = Date.now();
      const exit = await handle.stop();
      expect(exit.code).toBe(0);
      expect(Date.now() - start).toBeLessThan(5000);
      const timeoutsAfter = process
        .getActiveResourcesInfo()
        .filter((r) => r === "Timeout").length;
      expect(timeoutsAfter).toBeLessThanOrEqual(timeoutsBefore);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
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
    it("only accepts browser origins matching the loopback listener without a token", async () => {
      const host = await launchStandaloneBloodHost({
        dataDir: makeTempDir("yuki-n7-origin-"),
        migrationsDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(host);
      const health = async (
        origin: string,
      ): Promise<{ status: number; allowOrigin: string | null }> => {
        const response = await fetch(`${host.baseUrl}/health`, {
          headers: { origin },
        });
        await response.text();
        return {
          status: response.status,
          allowOrigin: response.headers.get("access-control-allow-origin"),
        };
      };
      expect(await health(host.baseUrl)).toEqual({
        status: 200,
        allowOrigin: host.baseUrl,
      });
      // M-016: plain HTTP routes allow foreign origins without CORS headers; WS upgrades reject with 403.
      expect(await health("https://example.invalid")).toEqual({
        status: 200,
        allowOrigin: null,
      });
      expect(await health("null")).toEqual({
        status: 200,
        allowOrigin: null,
      });
      for (const badOrigin of ["https://example.invalid", "null"]) {
        const status = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(host.wsUrl, {
            headers: { origin: badOrigin },
          });
          ws.once("unexpected-response", (_req, res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          ws.once("open", () => {
            ws.close();
            resolve(101);
          });
          ws.once("error", reject);
        });
        expect(status).toBe(403);
      }
    });

    it("boots standalone yuki-server host, serves /up + 292 canonical WS hello.ops, and shuts down cleanly with 0 orphans", async () => {
      if (!hasBloodBin) {
        throw new Error(
          `YUKI_REQUIRE_BLOOD_BIN=1 but binary missing at ${bloodServerBin}`,
        );
      }
      const dataDir = join(
        makeTempDir("yuki-n7-launcher-e2e-"),
        "nested-fresh-host-data",
      );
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
      expect(statSync(dataDir).mode & 0o777).toBe(0o700);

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

      // 3. Authenticated `/ws` `hello` advertises exact 292 canonical ops.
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
      expect(opNames.length).toBe(332);
      expect(new Set(opNames).size).toBe(332);
      expect(opNames).toContain("agents.resolveRuntime");
      expect(opNames).toContain("conversations.ensureGlobalLeader");
      expect(opNames).toContain("sshHosts.add");
      expect(opNames).toContain("channels.add");
      expect(opNames).toContain("collaboration.list");
      expect(opNames).toContain("subscription.refresh");
      expect(opNames).toContain("upgrade.status");
      expect(opNames).toContain("taskWorkspace.browserOpen");
      expect(opNames).toContain("browserHost.register");
      expect(opNames).toContain("plugins.list");
      expect(opNames).toContain("relay.status");
      expect(opNames).not.toContain("auth.status");
      expect(opNames).not.toContain("pairing.createInvite");

      // 4. Clean `SIGTERM` shutdown with 0 orphans & listener cleanup.
      const exit = await host.stop();
      expect(exit.code).toBe(0);
      expect(isPidAlive(host.pid)).toBe(false);
      expect(existsSync(host.readyFile)).toBe(false);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    }, 30_000);

    it("Wave 11A kernel: boots standalone WITHOUT --migrations-dir, advances host.writer_epoch + clean_handoff, supports ?defer=, state snapshot, target:missing (no at), and scoped hello.ops", async () => {
      const dataDir = makeTempDir("yuki-w11a-embedded-");
      const sqliteLib = resolveTestSqliteLib();
      const masterToken = "w11a-master-token-for-kernel-regression-test-01234";

      // 1. Boot cleanly WITHOUT `--migrations-dir` (using compile-time embedded 85 migrations!).
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        authToken: masterToken,
        bloodServerBin,
        sqliteLib,
      });
      handles.push(host);

      // 2. Connect with `?defer=tasks` -> `hello.state` omits `tasks`, retains `agents`,
      //    `subscribe("tasks")` returns v1 state snapshot, `subscribe("personas")` returns
      //    `target:missing` (strictly NO `at` field) while retaining the subscription.
      const frames: Record<string, unknown>[] = [];
      const ws = new WebSocket(`${host.wsUrl}?defer=tasks`, {
        headers: { authorization: `Bearer ${masterToken}` },
      });
      const waitFrame = async (
        pred: (f: Record<string, unknown>) => boolean,
        label: string,
        fromIdx = 0,
      ): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          for (let i = fromIdx; i < frames.length; i += 1) {
            const f = frames[i];
            if (f !== undefined && pred(f)) {
              return f;
            }
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 15);
          });
        }
        throw new Error(`timed out waiting for ${label}`);
      };

      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => {
            resolve();
          });
          ws.once("error", reject);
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
          if (isRecord(parsed)) {
            frames.push(parsed);
          }
        });

        ws.send(
          JSON.stringify({ op: "hello", protocolVersion: PROTOCOL_VERSION }),
        );
        const hello = await waitFrame((f) => f.type === "hello", "hello frame");
        const state = isRecord(hello.state) ? hello.state : {};
        expect(Object.hasOwn(state, "agents")).toBe(true);
        expect(Object.hasOwn(state, "tasks")).toBe(false);

        const markSnap = frames.length;
        ws.send(JSON.stringify({ op: "subscribe", target: "tasks" }));
        const taskSnap = await waitFrame(
          (f) => f.type === "state" && f.target === "tasks",
          "tasks v1 snapshot",
          markSnap,
        );
        expect(taskSnap.version).toBe(1);
        expect(isRecord(taskSnap.snapshot)).toBe(true);

        const markMiss = frames.length;
        ws.send(JSON.stringify({ op: "subscribe", target: "personas" }));
        const missingEv = await waitFrame(
          (f) =>
            f.type === "event" &&
            f.target === "personas" &&
            f.name === "target:missing",
          "personas target:missing",
          markMiss,
        );
        expect(missingEv).toEqual({
          type: "event",
          target: "personas",
          name: "target:missing",
          data: null,
        });
        expect("at" in missingEv).toBe(false);

        // 3. Mint a scoped read-only device token via HTTP `/api/v1/pairing/*` and verify `hello.ops` is filtered via CallerContext.
        const invHttp = await fetch(`${host.baseUrl}/api/v1/pairing/invites`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${masterToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            label: "W11A Reader",
            ttlMs: 60_000,
            maxUses: 1,
            scopes: ["read"],
          }),
        });
        expect(invHttp.status).toBe(200);
        const invRep: unknown = await invHttp.json();
        const inviteToken =
          isRecord(invRep) && typeof invRep.inviteToken === "string"
            ? invRep.inviteToken
            : "";
        expect(inviteToken).not.toBe("");

        const redHttp = await fetch(`${host.baseUrl}/api/v1/pairing/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            inviteToken,
            deviceId: "dev-w11a-reader",
            deviceName: "W11A Reader",
            pubKey: "ed25519:w11a-reader",
          }),
        });
        expect(redHttp.status).toBe(200);
        const redRep: unknown = await redHttp.json();
        const deviceToken =
          isRecord(redRep) && typeof redRep.deviceToken === "string"
            ? redRep.deviceToken
            : "";
        expect(deviceToken).not.toBe("");

        const scopedHello = await new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            const sws = new WebSocket(host.wsUrl, {
              headers: { authorization: `Bearer ${deviceToken}` },
            });
            const timer = setTimeout(() => {
              sws.close();
              reject(new Error("timed out waiting for scoped hello"));
            }, 5000);
            sws.once("error", (err) => {
              clearTimeout(timer);
              reject(err);
            });
            sws.once("open", () => {
              sws.send(
                JSON.stringify({
                  op: "hello",
                  protocolVersion: PROTOCOL_VERSION,
                }),
              );
            });
            sws.on("message", (data) => {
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
                sws.close();
                resolve(parsed);
              }
            });
          },
        );
        const scopedOps = Array.isArray(scopedHello.ops)
          ? scopedHello.ops.map((e) =>
              isRecord(e) && typeof e.name === "string" ? e.name : "",
            )
          : [];
        expect(scopedOps).toContain("artifacts.list");
        expect(scopedOps).not.toContain("agents.create");
        expect(scopedOps).not.toContain("plugins.status");
        expect(scopedOps).not.toContain("pairing.createInvite");
      } finally {
        ws.close();
      }

      // 4. Clean SIGTERM shutdown -> verify `host.writer_epoch == "1"`,
      //    `host.clean_handoff_epoch == "1"`, and `yuki-server db-check` WITHOUT `--migrations-dir`!
      const exit = await host.stop();
      expect(exit.code).toBe(0);

      const dbPath = join(dataDir, "yuki.sqlite");
      const db = openDatabase(dbPath);
      try {
        const readSetting = (key: string): string | undefined => {
          const row = db
            .prepare("SELECT value FROM setting WHERE key = ?;")
            .get(key);
          return isRecord(row) && typeof row.value === "string"
            ? row.value
            : undefined;
        };
        expect(readSetting("host.writer_epoch")).toBe("1");
        expect(readSetting("host.clean_handoff_epoch")).toBe("1");
      } finally {
        db.close();
      }

      const dbCheck = spawnSync(bloodServerBin, ["db-check", "--db", dbPath], {
        cwd: dataDir,
        env: {
          ...process.env,
          ...(sqliteLib === undefined ? {} : { YUKI_SQLITE_LIB: sqliteLib }),
        },
        encoding: "utf8",
      });
      expect(dbCheck.status, dbCheck.stderr).toBe(0);
      const dbCheckJson: unknown = JSON.parse(dbCheck.stdout.trim());
      expect(dbCheckJson).toMatchObject({
        ok: true,
        integrityOk: true,
        foreignKeysOk: true,
        migrationsValid: true,
        migrations: 85,
      });
    }, 30_000);
  },
);
