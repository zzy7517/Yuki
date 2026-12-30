/*
 * Wave 10 (`w10-parity-mac-cutover`): Legacy-Disabled Production Verification Suite.
 *
 * Proves programmatically (headless temp dirs ONLY, NEVER touching `~/.yuki`) that:
 *  1. On Linux x64 default production `startHost()`, `resolveBrokerBackend()`,
 *     `resolveRuntimeAdapterMode()`, and all Blood subsystem resolvers run on Blood
 *     with ZERO silent fallback to legacy Node/TS engines when Blood is requested.
 *  2. Legacy OAR package has 0 imports, requires, manifest dependencies, lockfile
 *     entries, or patch references across the entire workspace.
 *  3. `YUKI_HOST_BACKEND=blood` fails closed on invalid binary / invalid SQLite lib /
 *     win32, replaces the CLI process before loading Node Host runtime modules, and
 *     boots pure standalone `yuki-server host`.
 *  4. Legacy `"oar"` driver protocol is rejected fail-closed with JSON-RPC `-32008`
 *     by the native Blood Broker (`yuki-server broker`).
 */
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  launchStandaloneBloodHost,
  resolveHostBackend,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { startHost } from "../src/host";
import {
  bloodBrokerAutoSupported,
  resolveBrokerBackend,
} from "../src/local-daemon";
import { connect, section, until } from "./client";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const migrationsDir = join(repoRoot, "apps/host/src/migrations");
const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);
const defaultBloodBin = join(
  repoRoot,
  "native",
  "server",
  "dist",
  process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
);
const bloodServerBin = process.env.YUKI_TEST_SERVER_BIN ?? defaultBloodBin;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const hasBloodBin = existsSync(bloodServerBin);
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const linuxX64BloodTest = it.skipIf(
  !bloodBrokerAutoSupported() || (!requireBloodBin && !hasBloodBin),
);
const posixBloodTest = it.skipIf(
  process.platform === "win32" || (!requireBloodBin && !hasBloodBin),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function forbidLegacyEngine(label: string): () => never {
  return () => {
    throw new Error(
      `LEGACY NODE/TS ENGINE INVOKED IN BLOOD-ONLY VERIFICATION: ${label}`,
    );
  };
}

const SCAN_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".yaml",
  ".yml",
  ".blood",
  ".patch",
]);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "target",
]);

function collectWorkspaceCodeFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectWorkspaceCodeFiles(fullPath, out);
      continue;
    }
    const dot = entry.name.lastIndexOf(".");
    const ext = dot !== -1 ? entry.name.slice(dot) : "";
    if (SCAN_EXTS.has(ext)) {
      out.push(fullPath);
    }
  }
}

describe("N7 Legacy-Disabled Production Verification", () => {
  const tempDirs: string[] = [];
  const cleanups: (() => Promise<void> | void)[] = [];
  const standaloneHandles: StandaloneBloodHostHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tempBaseDir, prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (standaloneHandles.length > 0) {
      const handle = standaloneHandles.pop();
      if (handle !== undefined) {
        await handle.stop().catch(() => undefined);
      }
    }
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  describe("1. Zero silent fallback on Blood broker, adapter routing, and subsystem resolvers", () => {
    it("selects Blood Broker by default on Linux x64 and fails closed on missing binary or win32", () => {
      const dir = makeTempDir("yuki-n7-legacy-broker-");
      const fakeBin = join(dir, "yuki-server");
      const missingBin = join(dir, "missing-yuki-server");
      writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      expect(bloodBrokerAutoSupported("linux", "x64")).toBe(true);
      expect(
        resolveBrokerBackend(
          {},
          {
            platform: "linux",
            arch: "x64",
            env: { YUKI_BLOOD_SERVER_BIN: fakeBin },
          },
        ),
      ).toEqual({ kind: "blood", bin: fakeBin });

      // Explicit YUKI_BROKER_BACKEND=blood MUST fail closed, never fall back to Node.
      expect(() =>
        resolveBrokerBackend(
          {},
          {
            platform: "linux",
            arch: "x64",
            env: {
              YUKI_BROKER_BACKEND: "blood",
              YUKI_BLOOD_SERVER_BIN: missingBin,
            },
          },
        ),
      ).toThrow(/Blood local broker binary not found/u);

      expect(() =>
        resolveBrokerBackend(
          {},
          {
            platform: "linux",
            arch: "x64",
            env: {
              YUKI_BROKER_BACKEND: "blood",
              YUKI_BLOOD_SERVER_BIN: dir,
            },
          },
        ),
      ).toThrow(/Blood local broker binary not found/u);

      expect(() =>
        resolveBrokerBackend(
          {},
          {
            platform: "win32",
            arch: "x64",
            env: {
              YUKI_BROKER_BACKEND: "blood",
              YUKI_BLOOD_SERVER_BIN: fakeBin,
            },
          },
        ),
      ).toThrow(/not supported on Windows/u);
    });

    it("enforces fail-closed runtime adapter routing with zero OAR fallback", async () => {
      const {
        AdapterDependencyError,
        resolveHostBloodAdapterLaunch,
        resolveRuntimeAdapterMode,
      } = await import("../src/runtime-adapters");
      expect(resolveRuntimeAdapterMode(undefined, {})).toBe("auto");
      expect(
        resolveRuntimeAdapterMode(undefined, { YUKI_RUNTIME_ADAPTERS: "acp" }),
      ).toBe("acp");
      expect(() =>
        resolveRuntimeAdapterMode(undefined, {
          YUKI_RUNTIME_ADAPTERS: "invalid-mode",
        }),
      ).toThrow(AdapterDependencyError);

      const emptyBinDir = makeTempDir("yuki-n7-empty-path-");
      vi.stubEnv("PATH", emptyBinDir);
      let caught: unknown = null;
      try {
        await resolveHostBloodAdapterLaunch("codex", {
          config: { mode: "acp" },
        });
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AdapterDependencyError);
      if (caught instanceof AdapterDependencyError) {
        expect(caught.fallbackToOar).toBe(false);
      }
    });

    it("fails closed across tasks, workspace, library, memory, and PTY resolvers when Blood is explicitly requested without binary", async () => {
      const [
        { resolveBloodTasksBackend },
        { resolveBloodWorkspaceBackend },
        { resolveBloodLibraryBackend },
        { resolveBloodMemoryBackend },
        { activePtyBackend },
      ] = await Promise.all([
        import("../src/tasks/blood-tasks-client"),
        import("../src/workspaces/blood-workspace-client"),
        import("../src/mcp"),
        import("../src/plugins/memory-log"),
        import("../src/terminal/pty"),
      ]);
      const dir = makeTempDir("yuki-n7-subsystems-");
      const missingBin = join(dir, "missing-yuki-server");
      const hostDb = join(dir, "yuki.sqlite");
      writeFileSync(hostDb, "");

      vi.stubEnv("YUKI_BLOOD_SERVER_BIN", missingBin);
      vi.stubEnv("YUKI_TEST_SERVER_BIN", missingBin);

      expect(() =>
        resolveBloodTasksBackend({ backend: "blood", binPath: missingBin }),
      ).toThrow(/Blood tasks-serve binary not found/u);

      expect(() =>
        resolveBloodWorkspaceBackend({ backend: "blood", binPath: missingBin }),
      ).toThrow(/Blood workspace-serve binary not found/u);

      expect(() =>
        resolveBloodLibraryBackend(dir, {
          backend: "blood",
          binPath: missingBin,
        }),
      ).toThrow(/Blood library server binary not found/u);

      expect(() =>
        resolveBloodMemoryBackend(dir, {
          backend: "blood",
          binPath: missingBin,
          hostDbPath: hostDb,
        }),
      ).toThrow(/Blood memory server binary not found/u);

      vi.stubEnv("YUKI_PTY_BACKEND", "blood");
      expect(activePtyBackend()).toBe("none");
    });

    linuxX64BloodTest(
      "runs default Linux x64 startHost() 100% on Blood Broker with legacy TS Fold/Live/Store/open poisoned",
      async () => {
        const [
          { BLOOD_COMMIT_BATCH_CAPABILITY, BLOOD_ENGINE_CAPABILITY, Live },
          { Fold },
          { SessionStore },
        ] = await Promise.all([
          import("../src/sessions"),
          import("../src/sessions/fold"),
          import("../src/sessions/store"),
        ]);
        expect(existsSync(bloodServerBin)).toBe(true);
        vi.stubEnv("YUKI_BROKER_BACKEND", "");
        vi.stubEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);

        const dir = makeTempDir("yuki-n7-live-blood-host-");
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });

        vi.spyOn(Fold.prototype, "see").mockImplementation(
          forbidLegacyEngine("Fold.see"),
        );
        vi.spyOn(Fold.prototype, "user").mockImplementation(
          forbidLegacyEngine("Fold.user"),
        );
        vi.spyOn(Fold.prototype, "end").mockImplementation(
          forbidLegacyEngine("Fold.end"),
        );
        vi.spyOn(Live.prototype, "prompt").mockImplementation(
          forbidLegacyEngine("Live.prompt"),
        );
        vi.spyOn(SessionStore.prototype, "append").mockImplementation(
          forbidLegacyEngine("SessionStore.append"),
        );

        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--unique-session"],
            root: join(dir, "brokers"),
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        });
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacyEngine("sessions.open"),
        );

        expect(host.localDaemon?.backendKind).toBe("blood");
        const program = await host.localDaemon?.ensureConnected();
        expect(program?.hello.name).toBe("yuki-broker-blood");
        expect(program?.hello.capabilities).toContain(BLOOD_ENGINE_CAPABILITY);
        expect(program?.hello.capabilities).toContain(
          BLOOD_COMMIT_BATCH_CAPABILITY,
        );

        const client = connect(
          `ws://127.0.0.1:${String(host.port)}/ws`,
          host.token === undefined
            ? {}
            : { authorization: `Bearer ${host.token}` },
        );
        cleanups.push(() => {
          client.close();
        });
        await client.greeted;

        const { project } = await client.call<{
          readonly project: { readonly id: string };
        }>("projects", "add", {
          path: projectDir,
          name: "LegacyDisabledProject",
        });
        const { agent } = await client.call<{
          readonly agent: { readonly id: string };
        }>("agents", "create", {
          name: "LegacyDisabledAcp",
          runtime: "acp",
        });
        const { conversation: chat } = await client.call<{
          readonly conversation: { readonly id: string };
        }>("conversations", "create", {
          projectId: project.id,
          name: "LegacyDisabledChat",
          agentIds: [agent.id],
        });
        client.wire.subscribe(`conversations.${chat.id}`);
        await until(
          () =>
            (client.state().targets[`conversations.${chat.id}`]?.version ?? 0) >
            0,
          "conversation followed",
        );

        const sent = await client.call<{
          readonly replies: readonly { readonly id: string }[];
        }>("conversations", "send", {
          conversationId: chat.id,
          text: "verify blood-only turn",
        });
        const replyId = sent.replies[0]?.id;
        expect(replyId).toBeTruthy();
        await until(
          () =>
            (
              section<{
                readonly messages: readonly {
                  readonly id: string;
                  readonly status: string;
                }[];
              }>(client, `conversations.${chat.id}`, "timeline")?.messages ?? []
            ).some((m) => m.id === replyId && m.status === "done"),
          "blood-only reply completed",
          15_000,
        );
      },
      30_000,
    );
  });

  describe("2. Zero legacy OAR package workspace regression guard", () => {
    it("contains 0 references to the retired OAR package across code, manifests, lockfiles, scripts, native sources, and patches", () => {
      // Construct dynamically so this guard itself never matches its own file.
      const forbiddenPackage = ["@botiverse", "oar"].join("/");
      const forbiddenPatchSlug = ["@botiverse__oar"].join("");

      const rootManifests = [
        "package.json",
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
      ]
        .map((name) => join(repoRoot, name))
        .filter((filePath) => existsSync(filePath));

      const scanRoots = ["apps", "packages", "scripts", "native", "patches"];
      const files: string[] = [...rootManifests];
      for (const dirName of scanRoots) {
        collectWorkspaceCodeFiles(join(repoRoot, dirName), files);
      }

      const selfPath = resolvePath(import.meta.filename);
      const offenders: string[] = [];
      for (const filePath of files) {
        if (resolvePath(filePath) === selfPath) {
          continue;
        }
        const rel = relative(repoRoot, filePath);
        if (rel.includes(forbiddenPatchSlug)) {
          offenders.push(`${rel} (forbidden patch filename)`);
          continue;
        }
        const text = readFileSync(filePath, "utf8");
        if (text.includes(forbiddenPackage)) {
          offenders.push(rel);
        }
      }
      expect(offenders).toEqual([]);
    });
  });

  describe("3. YUKI_HOST_BACKEND=blood fail-closed & pure standalone launch", () => {
    it("fails closed on missing binary, invalid SQLite path, win32, and invalid backend strings", () => {
      const dir = makeTempDir("yuki-n7-standalone-fc-");
      const fakeBin = join(dir, "yuki-server");
      writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      expect(() =>
        resolveHostBackend({ YUKI_HOST_BACKEND: "blood-legacy" }),
      ).toThrow(/Invalid YUKI_HOST_BACKEND/u);

      expect(() =>
        resolveHostBackend(
          { YUKI_HOST_BACKEND: "blood" },
          {
            bloodServerBin: join(dir, "no-such-bin"),
            platform: "linux",
          },
        ),
      ).toThrow(/binary not found/u);

      expect(() =>
        resolveHostBackend(
          {
            YUKI_HOST_BACKEND: "blood",
            YUKI_SQLITE_LIB: join(dir, "no-such-sqlite.so"),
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

    it.skipIf(process.platform === "win32")(
      "execs standalone yuki-server host from main.ts without importing Node Host runtime modules",
      () => {
        const dir = makeTempDir("yuki-n7-no-node-import-");
        const fakeBin = join(dir, "fake-yuki-server");
        writeFileSync(fakeBin, '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 37\n', {
          mode: 0o700,
        });
        const guardPath = join(dir, "forbid-node-host.mjs");
        writeFileSync(
          guardPath,
          `import { registerHooks } from "node:module";
const forbidden = new Set(["./host", "./product", "./local-daemon", "./local-daemon/index"]);
registerHooks({
  resolve(specifier, context, next) {
    if (
      forbidden.has(specifier) ||
      specifier.startsWith("@yuki/runtimes") ||
      specifier.startsWith("@yuki/machine-library")
    ) {
      throw new Error("FORBIDDEN_NODE_HOST_IMPORT:" + specifier);
    }
    return next(specifier, context);
  },
});`,
        );

        const res = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "--import",
            guardPath,
            "src/main.ts",
            "--data-dir",
            dir,
            "--port",
            "0",
          ],
          {
            cwd: join(repoRoot, "apps/host"),
            timeout: 10_000,
            env: {
              HOME: dir,
              PATH: process.env.PATH ?? "",
              YUKI_HOST_BACKEND: "blood",
              YUKI_BLOOD_SERVER_BIN: fakeBin,
            },
          },
        );
        expect(res.status, res.stderr.toString()).toBe(37);
        expect(res.stderr.toString()).not.toContain(
          "FORBIDDEN_NODE_HOST_IMPORT",
        );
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
          detectedWebDir = (
            found.find((one) => one.name === "Yuki") ?? found[0]
          )?.dir;
        }
        expect(res.stdout.toString().trim().split("\n")).toEqual([
          "host",
          "--data-dir",
          dir,
          "--port",
          "0",
          ...(detectedWebDir === undefined
            ? []
            : ["--web-dir", detectedWebDir]),
          "--plugin-cmd",
          process.execPath,
          "--plugin-arg",
          "--experimental-strip-types",
          "--plugin-arg",
          join(repoRoot, "apps/host/src/plugins/blood-plugin-host.ts"),
          "--plugin-arg",
          "--worker",
        ]);
      },
    );

    posixBloodTest(
      "launches real standalone yuki-server host and serves /up, /version (engine=blood), and WS relay.status",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = makeTempDir("yuki-n7-standalone-live-");
        const authToken = "legacy-disabled-standalone-token";
        const host = await launchStandaloneBloodHost({
          dataDir: join(dir, "data"),
          migrationsDir,
          port: 0,
          authToken,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
        });
        standaloneHandles.push(host);

        const upRes = await fetch(`${host.baseUrl}/up`);
        expect(upRes.status).toBe(200);

        const versionRes = await fetch(`${host.baseUrl}/version`, {
          headers: { authorization: `Bearer ${authToken}` },
        });
        expect(versionRes.status).toBe(200);
        const versionJson: unknown = await versionRes.json();
        expect(isRecord(versionJson)).toBe(true);
        if (isRecord(versionJson)) {
          expect(versionJson.engine).toBe("blood");
          expect(versionJson.name).toBe("yuki");
        }

        const authReply = await new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            const ws = new WebSocket(host.wsUrl, {
              headers: { authorization: `Bearer ${authToken}` },
            });
            const timer = setTimeout(() => {
              ws.close();
              reject(new Error("timed out waiting for auth.status"));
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
              if (!isRecord(parsed)) {
                return;
              }
              if (parsed.type === "hello") {
                ws.send(
                  JSON.stringify({
                    op: "call",
                    target: "relay",
                    action: "status",
                    requestId: "legacy-disabled-relay-1",
                    args: {},
                  }),
                );
              } else if (
                parsed.type === "reply" &&
                parsed.requestId === "legacy-disabled-relay-1"
              ) {
                clearTimeout(timer);
                ws.close();
                resolve(parsed);
              }
            });
          },
        );
        expect(authReply.ok).toBe(true);

        const exit = await host.stop();
        expect(exit.code).toBe(0);
      },
      30_000,
    );
  });

  describe('4. Legacy "oar" driver protocol fail-closed rejection (-32008)', () => {
    posixBloodTest(
      'rejects session.start with driverProtocol="oar" fail-closed with JSON-RPC code -32008',
      async () => {
        const { RemoteRefusal } = await import("../src/ssh/remote");
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = makeTempDir("yuki-n7-oar-proto-reject-");
        const dataDir = join(dir, "data");
        const workDir = join(dir, "work");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            root: join(dir, "brokers"),
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        });

        const program = await host.localDaemon?.ensureConnected();
        expect(program?.hello.name).toBe("yuki-broker-blood");

        let rejected: unknown = null;
        try {
          await program?.request("session.start", {
            hostId: "sess-legacy-oar-fail-closed",
            runtimeId: "codex",
            installation: null,
            options: { cwd: workDir },
            blood: { driverProtocol: "oar" },
          });
        } catch (error: unknown) {
          rejected = error;
        }
        expect(rejected).toBeInstanceOf(RemoteRefusal);
        if (rejected instanceof RemoteRefusal) {
          expect(rejected.remoteCode).toBe(-32_008);
          expect(rejected.message).toMatch(
            /legacy OAR driver removed; use Blood ACP or external Lody adapter/u,
          );
        }
      },
      30_000,
    );
  });
});
