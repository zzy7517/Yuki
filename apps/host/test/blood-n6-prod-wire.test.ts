/*
 * Wave 5 Track 5 (N6 Production Wiring): End-to-End Proofs for Real Host Machine
 * Library (MCP + Skills, T09) wired to compiled Blood `yuki-server library-serve`
 * with legacy TS library store hard-guarded against dual writes.
 */
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import {
  BLOOD_LIBRARY_MAX_LINE_BYTES,
  BloodLibraryClient,
  BloodLibrarySingleWriterError,
  assertTsLibraryWriteAllowed,
  createHostBloodLibrary,
  isBloodLibraryDbClaimed,
  type LegacyWritableLibraryStore,
} from "../src/mcp";
import { connect, section, until } from "./client";
import { registryOf } from "./world";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
}

function requirePresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function isProcessAliveOrZombie(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      return true;
    }
  }
  if (process.platform === "linux") {
    return existsSync(`/proc/${String(pid)}/stat`);
  }
  const res = spawnSync("ps", ["-o", "state=", "-p", String(pid)], {
    encoding: "utf8",
  });
  return res.status === 0 && res.stdout.trim().length > 0;
}

async function openPipeClient(
  port: number,
  token: string | undefined,
): Promise<ReturnType<typeof connect>> {
  const client = connect(
    `ws://127.0.0.1:${String(port)}/ws`,
    token === undefined ? {} : { authorization: `Bearer ${token}` },
  );
  await client.greeted;
  return client;
}

async function followTarget(
  client: ReturnType<typeof connect>,
  target: string,
): Promise<void> {
  client.wire.subscribe(target);
  await until(
    () => (client.state().targets[target]?.version ?? 0) > 0,
    `${target} to be followed`,
  );
}

describe("Wave 5 Track 5 (N6 Prod Wire): Blood Machine Library", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  bloodTest(
    "a failed catalog commit restores native configuration and keeps the previous published list",
    async () => {
      const dir = makeTempDir("n6-fault-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
      cleanups.push(() => {
        vi.unstubAllEnvs();
      });
      const config = join(dir, ".claude.json");
      const before = '{"mcpServers":{}, "user":"original"}';
      writeFileSync(config, before);
      const opts = {
        dataDir: dir,
        localDaemon: false,
        runtimes: registryOf(),
        timer: false,
        port: 0,
        library: { backend: "blood", binPath: bloodServerBin },
      } as const;
      const seed = await startHost(opts);
      await seed.stop();
      const dbPath = join(dir, "library", "blood-library.sqlite");
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TRIGGER refuse BEFORE INSERT ON lib_mcp_applied BEGIN SELECT RAISE(ABORT,'injected rollback'); END",
        );
      } finally {
        db.close();
      }
      const host = await startHost(opts);
      cleanups.push(async () => {
        await host.stop();
      });
      const client = await openPipeClient(host.port, host.token);
      cleanups.push(() => {
        client.close();
      });
      await followTarget(client, "mcp");
      await expect(
        client.call("mcp", "add", {
          name: "refused",
          transport: "stdio",
          command: "never-spawn",
          agents: ["runtime:claude"],
        }),
      ).rejects.toBeDefined();
      expect(readFileSync(config, "utf8")).toBe(before);
      expect(section(client, "mcp", "list")).not.toContainEqual(
        expect.objectContaining({ name: "refused" }),
      );
      client.close();
      await host.stop();
      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          inspect.prepare("SELECT name FROM lib_mcp_servers").all(),
        ).toEqual([]);
        expect(inspect.prepare("SELECT * FROM lib_mcp_applied").all()).toEqual(
          [],
        );
      } finally {
        inspect.close();
      }
    },
    20_000,
  );

  bloodTest(
    "library-serve excludes competing processes through symlink and hard link and recovers after death",
    async () => {
      const dir = makeTempDir("n6-lock-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      const dbPath = join(dir, "library.db");
      const library = createHostBloodLibrary({
        dataDir: dir,
        backend: "blood",
        binPath: bloodServerBin,
        dbPath,
      });
      cleanups.push(async () => {
        await library.stop();
      });
      const started = await library.start();
      const owner = requirePresent(started?.pid, "owner");
      await library.client.mcpUpsert({
        machineId: "m",
        serverId: "one",
        name: "same",
        command: "first",
      });
      const request = JSON.stringify({
        id: 1,
        method: "mcp.upsert",
        params: {
          machineId: "m",
          serverId: "one",
          name: "same",
          command: "second",
        },
      });
      const contender = (path: string): SpawnSyncReturns<string> =>
        spawnSync(
          bloodServerBin,
          ["library-serve", "--db", path, "--busy-timeout-ms", "50"],
          {
            input: `${request}\n`,
            encoding: "utf8",
            timeout: 5000,
          },
        );
      const alias = join(dir, "alias");
      const hard = join(dir, "hard");
      symlinkSync(dbPath, alias);
      linkSync(dbPath, hard);
      for (const path of [dbPath, alias, hard]) {
        const result = contender(path);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/locked/u);
        expect(result.stdout).not.toContain('"ok":true');
      }
      const list = await library.client.mcpList("m");
      expect(list.servers[0]?.def.command).toBe("first");
      process.kill(owner, "SIGKILL");
      await until(
        () => !isProcessAliveOrZombie(owner),
        "library process death",
      );
      expect(contender(alias).stdout).toContain('"ok":true');
      await library.stop();
    },
    20_000,
  );

  bloodTest(
    "startHost migrates and commits the MCP and Skills catalogs and reaps an isolated module",
    async () => {
      const dir = makeTempDir("n6-start-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      const dbPath = join(dir, "library", "blood-library.sqlite");
      const modulePath = join(dir, "external.mjs");
      writeFileSync(
        modulePath,
        "export function invoke(){return String(process.pid)}",
      );
      const base = {
        dataDir: dir,
        localDaemon: false,
        runtimes: registryOf(),
        timer: false,
        port: 0,
      } as const;
      const opts = {
        ...base,
        library: { backend: "blood", binPath: bloodServerBin },
        isolatedPlugins: [
          {
            pluginId: "ext.test",
            name: "Test",
            version: "1",
            behavior: "module",
            modulePath,
            stopWorkerWhenIdle: false,
            actions: [
              { id: "ext.test:pid", label: "PID", slots: ["tasks.toolbar"] },
            ],
          },
        ],
      } as const;
      const open = async (
        legacy = false,
      ): Promise<ReturnType<typeof connect>> => {
        const host = await startHost(legacy ? base : opts);
        cleanups.push(async () => {
          await host.stop();
        });
        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });
        return client;
      };
      const stop = async (): Promise<void> => {
        await cleanups.pop()?.();
        await cleanups.pop()?.();
      };
      const old = await open(true);
      await old.call("mcp", "add", {
        name: "legacy",
        transport: "stdio",
        command: "old",
        agents: [],
      });
      await stop();
      const client = await open();
      expect(isBloodLibraryDbClaimed(dbPath)).toBe(true);
      await client.call("mcp", "add", {
        name: "test",
        transport: "stdio",
        command: "fixture",
        env: { SECRET: "fake" },
        agents: [],
      });
      await client.call("skills", "create", {
        name: "offline",
        description: "persisted",
      });
      await client.call("plugins", "setEnabled", {
        pluginId: "ext.test",
        enabled: true,
      });
      const result = await client.call<{ summary: string }>(
        "plugins",
        "invokeAction",
        { actionId: "ext.test:pid" },
      );
      const workerPid = Number(result.summary);
      expect(workerPid).toBeGreaterThan(0);
      expect(workerPid).not.toBe(process.pid);
      expect(isProcessAliveOrZombie(workerPid)).toBe(true);
      await stop();
      expect(isProcessAliveOrZombie(workerPid)).toBe(false);
      expect(isBloodLibraryDbClaimed(dbPath)).toBe(false);
      const db = new DatabaseSync(join(dir, "yuki.sqlite"), { readOnly: true });
      try {
        expect(db.prepare("SELECT name FROM mcp_server").all()).toEqual([
          { name: "legacy" },
        ]);
        expect(db.prepare("SELECT name FROM skill").all()).toEqual([]);
      } finally {
        db.close();
      }
      const restarted = await open();
      for (const target of ["mcp", "skills"]) {
        await followTarget(restarted, target);
      }
      expect(section(restarted, "mcp", "list")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "legacy" }),
          expect.objectContaining({ name: "test", envNames: ["SECRET"] }),
        ]),
      );
      expect(section(restarted, "skills", "list")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "offline",
            description: "persisted",
          }),
        ]),
      );
      await stop();
      await expect(startHost(base)).rejects.toThrow(
        /requires its Blood backend/u,
      );
      const failed = startHost({
        ...opts,
        isolatedPlugins: [...opts.isolatedPlugins, ...opts.isolatedPlugins],
      });
      await expect(failed).rejects.toThrow(/already registered/u);
      expect(isBloodLibraryDbClaimed(dbPath)).toBe(false);
    },
    30_000,
  );

  bloodTest(
    "Machine Library backed by yuki-server library-serve enforces single-writer guard, Machine A/B isolation, PM 075 path switch & retry, truncated TOML refusal, PM 086 symlink block, PM 103 copy staging, and skill_id traversal block",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-w5-n6-lib-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const dbPath = join(dir, "library", "catalog.sqlite");
      mkdirSync(join(dir, "library"), { recursive: true });
      const legacyStore: LegacyWritableLibraryStore = {
        run: () => ({ changes: 1 }),
        transaction: () => null,
      };

      const library = createHostBloodLibrary({
        dataDir: dir,
        backend: "blood",
        binPath: bloodServerBin,
        dbPath,
        legacyStore,
      });
      cleanups.push(async () => {
        await library.stop();
      });

      expect(library.backend).toBe("blood");
      const status0 = requirePresent(await library.start(), "library status");
      expect(status0.ok).toBe(true);
      expect(status0.tablesSeparated).toBe(true);
      expect(status0.pid).not.toBeNull();
      expect(isBloodLibraryDbClaimed(dbPath)).toBe(true);

      // 1. Fail-closed single-writer guard: legacy TS writes MUST throw while Blood owns DB!
      expect(() => {
        assertTsLibraryWriteAllowed(dbPath);
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        library.assertLegacyTsAllowed();
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        legacyStore.run();
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        legacyStore.transaction();
      }).toThrow(BloodLibrarySingleWriterError);

      // Second BloodLibraryClient targeting the exact same DB MUST also fail closed!
      const rival = new BloodLibraryClient({
        kind: "blood",
        binPath: bloodServerBin,
        dbPath,
        timeoutMs: 5000,
        maxUnexpectedRespawns: 1,
        busyTimeoutMs: 5000,
      });
      await expect(rival.start()).rejects.toThrow(
        BloodLibrarySingleWriterError,
      );

      // Fail-fast request size check (> 4 MiB rejected before touching stdin).
      const hugePayload = "x".repeat(BLOOD_LIBRARY_MAX_LINE_BYTES + 1024);
      await expect(
        library.client.skillsUpsert({
          machineId: "machine-a",
          skillId: "too-big",
          description: hugePayload,
          sourcePath: join(dir, "unused"),
        }),
      ).rejects.toThrow(/exceeds .* byte line cap/u);

      // 2. Machine A vs Machine B isolation + PM 075 path switch + failed retract retry
      const maDir = join(dir, "machine-a");
      const mbDir = join(dir, "machine-b");
      mkdirSync(maDir, { recursive: true });
      mkdirSync(mbDir, { recursive: true });

      const maCfgV1 = join(maDir, "claude-v1.json");
      const maCfgV2 = join(maDir, "claude-v2.json");
      const mbCfg = join(mbDir, "claude-b.json");
      const userV2Content = `${JSON.stringify({ mcpServers: { shared: { command: "user-owned-bin", args: [] } } })}\n`;
      writeFileSync(maCfgV2, userV2Content);

      const upA = await library.client.mcpUpsert({
        machineId: "machine-a",
        serverId: "srv-1",
        name: "shared",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@scope/mcp-a"],
        targets: ["runtime:claude"],
        tools: ["read_a", "disabled_a", "write_a"],
        disabledTools: ["disabled_a"],
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: maCfgV1,
            format: "json",
            writable: true,
          },
        ],
      });
      expect(upA.sync?.writtenRuntimes).toEqual(["claude"]);

      const upB = await library.client.mcpUpsert({
        machineId: "machine-b",
        serverId: "srv-1",
        name: "shared",
        transport: "http",
        url: "https://machine-b.internal/mcp",
        headers: { "X-Machine": "B" },
        targets: ["runtime:claude"],
        tools: ["only_b"],
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: mbCfg,
            format: "json",
            writable: true,
          },
        ],
      });
      expect(upB.sync?.writtenRuntimes).toEqual(["claude"]);

      // Effective tools strictly isolated between Machine A and Machine B.
      const effA = await library.client.mcpEffectiveTools({
        machineId: "machine-a",
        runtime: "claude",
      });
      const effB = await library.client.mcpEffectiveTools({
        machineId: "machine-b",
        runtime: "claude",
      });
      expect(effA.tools).toEqual(["shared/read_a", "shared/write_a"]);
      expect(effB.tools).toEqual(["shared/only_b"]);

      // PM 075: switch Machine A to claude-v2.json -> sync MUST refuse claiming user entry,
      // and retract MUST retain failed retract record without touching user's claude-v2.json!
      const switchedSync = await library.client.mcpUpsert({
        machineId: "machine-a",
        serverId: "srv-1",
        name: "shared",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@scope/mcp-a-v2"],
        targets: ["runtime:claude"],
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: maCfgV2,
            format: "json",
            writable: true,
          },
        ],
      });
      expect(switchedSync.sync?.writtenRuntimes).toEqual([]);
      expect(switchedSync.sync?.errors).toEqual(["location_changed:claude"]);
      expect(readFileSync(maCfgV2, "utf8")).toBe(userV2Content);

      const failedRetract = await library.client.mcpRetract({
        machineId: "machine-a",
        serverId: "srv-1",
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: maCfgV2,
            format: "json",
            writable: true,
          },
        ],
      });
      expect(failedRetract.retainedFailedRetracts).toEqual(["claude"]);
      expect(failedRetract.remainingApplied).toHaveLength(1);
      expect(failedRetract.remainingApplied[0]?.filePath).toBe(maCfgV1);
      expect(readFileSync(maCfgV2, "utf8")).toBe(userV2Content);

      // Switch back to claude-v1.json -> retry retract succeeds cleanly; Machine B untouched!
      const retryRetract = await library.client.mcpRetract({
        machineId: "machine-a",
        serverId: "srv-1",
        runtimeTargets: [
          {
            runtime: "claude",
            filePath: maCfgV1,
            format: "json",
            writable: true,
          },
        ],
      });
      expect(retryRetract.retractedRuntimes).toEqual(["claude"]);
      expect(retryRetract.retainedFailedRetracts).toEqual([]);
      expect(retryRetract.remainingApplied).toEqual([]);
      const v1Parsed: unknown = JSON.parse(readFileSync(maCfgV1, "utf8"));
      expect(v1Parsed).toEqual({ mcpServers: {} });

      const listB = await library.client.mcpList("machine-b");
      expect(listB.servers).toHaveLength(1);
      expect(listB.applied).toHaveLength(1);

      // 3. Truncated TOML refusal: scan keeps complete prior server, marks unread+refuseOverwrite,
      //    and sync refuses to overwrite the corrupted TOML file!
      const truncToml = join(maDir, "codex-truncated.toml");
      const brokenTomlBody = [
        "[mcp_servers.whole]",
        'command = "uvx"',
        'args = ["whole-pkg"]',
        "",
        "[mcp_servers.cut]",
        'command = "npx"',
        'args = ["unterminated',
      ].join("\n");
      writeFileSync(truncToml, brokenTomlBody);

      const scanRes = await library.client.mcpScan({
        targets: [
          {
            runtime: "codex",
            filePath: truncToml,
            format: "toml",
            writable: true,
          },
        ],
      });
      expect(scanRes.clusters.map((c) => c.name)).toEqual(["whole"]);
      expect(scanRes.unread).toEqual([
        { runtime: "codex", filePath: truncToml, refuseOverwrite: true },
      ]);

      const refuseTomlWrite = await library.client.mcpUpsert({
        machineId: "machine-a",
        serverId: "srv-toml-guard",
        name: "new-server",
        transport: "stdio",
        command: "node",
        args: ["srv.js"],
        targets: ["runtime:codex"],
        runtimeTargets: [
          {
            runtime: "codex",
            filePath: truncToml,
            format: "toml",
            writable: true,
          },
        ],
      });
      expect(refuseTomlWrite.sync?.writtenRuntimes).toEqual([]);
      expect(refuseTomlWrite.sync?.errors).toEqual(["unreadable_config:codex"]);
      expect(readFileSync(truncToml, "utf8")).toBe(brokenTomlBody);

      // 4. Skills: skill_id & folderName traversal block, Machine A vs B isolation, PM 086 symlink block,
      //    and PM 103 copy-marker staging + backup-required + conflict protection
      for (const badId of [
        "../escape",
        "nested/id",
        String.raw`win\id`,
        ".",
        "..",
      ]) {
        await expect(
          library.client.skillsUpsert({
            machineId: "machine-a",
            skillId: badId,
            sourcePath: maDir,
          }),
        ).rejects.toThrow(/invalid_skill_id/u);
      }

      // P1 #5 regression: path-traversal folderName without skillMd MUST also be rejected (-32602)!
      for (const badFolder of ["../../escape", "a/b", String.raw`a\b`, ".."]) {
        await expect(
          library.client.skillsUpsert({
            machineId: "machine-a",
            skillId: "ok-id",
            folderName: badFolder,
            sourcePath: maDir,
          }),
        ).rejects.toThrow(/invalid_folder_name/u);
      }

      const skillSrcA = join(maDir, "skills-src", "docx");
      const skillSrcB = join(mbDir, "skills-src", "docx");
      const outsideSecret = join(dir, "outside-secret");
      mkdirSync(join(skillSrcA, "sub"), { recursive: true });
      mkdirSync(skillSrcB, { recursive: true });
      mkdirSync(outsideSecret, { recursive: true });
      writeFileSync(
        join(skillSrcA, "SKILL.md"),
        "---\nname: docx\ndescription: Machine A docx\n---\n# body A\n",
      );
      writeFileSync(
        join(skillSrcB, "SKILL.md"),
        "---\nname: docx\ndescription: Machine B docx\n---\n# body B\n",
      );
      writeFileSync(join(outsideSecret, "secret.txt"), "TOP_SECRET_VALUE");
      symlinkSync(outsideSecret, join(skillSrcA, "sub", "escape"), "dir");

      const skUpA = await library.client.skillsUpsert({
        machineId: "machine-a",
        skillId: "sk-docx",
        folderName: "docx",
        skillMd: readFileSync(join(skillSrcA, "SKILL.md"), "utf8"),
        sourcePath: skillSrcA,
      });
      const skUpB = await library.client.skillsUpsert({
        machineId: "machine-b",
        skillId: "sk-docx",
        folderName: "docx",
        skillMd: readFileSync(join(skillSrcB, "SKILL.md"), "utf8"),
        sourcePath: skillSrcB,
      });
      expect(skUpA.skillCount).toBe(1);
      expect(skUpB.skillCount).toBe(1);

      // PM 086: intermediate symlink dir blocked; real SKILL.md allowed!
      const blockedPreview = await library.client.skillsPreview({
        skillRoot: skillSrcA,
        relPath: "sub/escape/secret.txt",
      });
      expect(blockedPreview).toEqual({ ok: false, reason: "symlink_blocked" });
      const okPreview = await library.client.skillsPreview({
        skillRoot: skillSrcA,
        relPath: "SKILL.md",
      });
      expect(okPreview).toMatchObject({ ok: true });
      if (okPreview.ok) {
        expect(okPreview.content).toContain("Machine A docx");
      }

      // PM 103: copy-marker staging, rewrite requires backupDir, retract backs up own copy,
      // and user-owned directory without marker is NEVER deleted!
      const backupsA = join(maDir, "skill-backups");
      const copyTarget = join(maDir, "claude-skills", "docx");
      const copyPlace = await library.client.skillsPlace({
        machineId: "machine-a",
        skillId: "sk-docx",
        placementKey: "user:claude",
        runtime: "claude",
        libraryDir: skillSrcA,
        targetPath: copyTarget,
        backupDir: backupsA,
        strategy: "copy",
      });
      expect(copyPlace.standing).toBe("copied");
      expect(lstatSync(copyTarget).isSymbolicLink()).toBe(false);
      const markerText = readFileSync(
        join(copyTarget, ".yuki-skill.json"),
        "utf8",
      );
      expect(JSON.parse(markerText)).toEqual({ id: "sk-docx" });

      // Rewrite without backupDir MUST fail cleanly while preserving target!
      const noBackupRewrite = await library.client.skillsPlace({
        machineId: "machine-a",
        skillId: "sk-docx",
        placementKey: "user:claude",
        runtime: "claude",
        libraryDir: skillSrcA,
        targetPath: copyTarget,
        strategy: "copy",
        rewrite: true,
      });
      expect(noBackupRewrite.standing).toBe("error");
      expect(noBackupRewrite.detail).toBe("backup_required");
      expect(existsSync(join(copyTarget, "SKILL.md"))).toBe(true);

      // Retract own copy moves it to backupDir cleanly!
      const retractCopy = await library.client.skillsRetract({
        machineId: "machine-a",
        skillId: "sk-docx",
        placementKey: "user:claude",
        libraryDir: skillSrcA,
        targetPath: copyTarget,
        backupDir: backupsA,
      });
      expect(retractCopy.standing).toBe("absent");
      const backedUpDir = requirePresent(retractCopy.backedUpTo, "backup");
      expect(existsSync(copyTarget)).toBe(false);
      expect(existsSync(join(backedUpDir, "SKILL.md"))).toBe(true);

      // User-owned folder at target MUST return conflict_folder and survive retract untouched!
      const userDir = join(maDir, "user-owned-skill");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(join(userDir, "mine.txt"), "user-data-intact");
      const conflictPlace = await library.client.skillsPlace({
        machineId: "machine-a",
        skillId: "sk-docx",
        placementKey: "user:conflict",
        libraryDir: skillSrcA,
        targetPath: userDir,
        backupDir: backupsA,
        strategy: "copy",
      });
      expect(conflictPlace.standing).toBe("conflict_folder");
      const conflictRetract = await library.client.skillsRetract({
        machineId: "machine-a",
        skillId: "sk-docx",
        placementKey: "user:conflict",
        libraryDir: skillSrcA,
        targetPath: userDir,
        backupDir: backupsA,
      });
      expect(conflictRetract.standing).toBe("conflict_folder");
      expect(readFileSync(join(userDir, "mine.txt"), "utf8")).toBe(
        "user-data-intact",
      );

      // skills.scan deduplicates symlinks by realpath
      const sharedDir = join(maDir, "shared-skills");
      const scanClaudeDir = join(maDir, "scan-claude");
      mkdirSync(sharedDir, { recursive: true });
      mkdirSync(scanClaudeDir, { recursive: true });
      symlinkSync(skillSrcA, join(sharedDir, "docx"), "dir");
      symlinkSync(skillSrcA, join(scanClaudeDir, "docx"), "dir");
      const skillScan = await library.client.skillsScan({
        roots: [{ runtime: "claude", dir: scanClaudeDir, readsShared: false }],
        sharedDir,
      });
      expect(skillScan.groups).toHaveLength(1);
      expect(skillScan.groups[0]?.inShared).toBe(true);

      // Stop releases single-writer claim cleanly
      const pidBeforeStop = requirePresent(library.client.pid, "library pid");
      await library.stop();
      expect(isBloodLibraryDbClaimed(dbPath)).toBe(false);
      expect(isProcessAliveOrZombie(pidBeforeStop)).toBe(false);
    },
    30_000,
  );

  bloodTest(
    "BloodLibraryClient handles SIGKILL with 0 unhandled EPIPE, single-flight lazy respawn, no respawn after shutdown(), and clean SIGTERM exit 0",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-w5-n6-respawn-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const dbPath = join(dir, "library.sqlite");
      const client = new BloodLibraryClient({
        kind: "blood",
        binPath: bloodServerBin,
        dbPath,
        timeoutMs: 5000,
        maxUnexpectedRespawns: 3,
        busyTimeoutMs: 5000,
      });
      cleanups.push(async () => {
        await client.shutdown();
      });

      const st1 = await client.start();
      const pid1 = requirePresent(st1.pid, "initial library-serve pid");

      // SIGKILL the worker and wait briefly for exit event.
      process.kill(pid1, "SIGKILL");
      await until(() => !client.running, "library-serve to exit after SIGKILL");

      // Fire 4 concurrent RPCs -> MUST coalesce into ONE single-flight respawn (respawnCount === 1)!
      const results = await Promise.all([
        client.status(),
        client.status(),
        client.mcpList("machine-a"),
        client.status(),
      ]);
      expect(results[0].ok).toBe(true);
      expect(results[1].ok).toBe(true);
      expect(results[2].servers).toEqual([]);
      expect(results[3].ok).toBe(true);
      expect(client.respawnCount).toBe(1);
      const pid2 = requirePresent(client.pid, "respawned library-serve pid");
      expect(pid2).not.toBe(pid1);

      // Shutdown MUST permanently disable respawn (no new child spawned after shutdown()).
      await client.shutdown();
      expect(client.pid).toBeNull();
      expect(isProcessAliveOrZombie(pid2)).toBe(false);
      await expect(client.status()).rejects.toThrow(/shut down/u);
      expect(client.pid).toBeNull();
      expect(client.respawnCount).toBe(1);

      // Verify clean SIGTERM exit 0 on standalone `yuki-server library-serve`
      const termChild = spawn(
        bloodServerBin,
        ["library-serve", "--db", join(dir, "term-check.sqlite")],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let firstReply = "";
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("timed out waiting for status reply"));
        }, 5000);
        termChild.stdout.setEncoding("utf8");
        termChild.stdout.on("data", (chunk: string) => {
          firstReply += chunk;
          if (firstReply.includes("\n")) {
            clearTimeout(timer);
            resolve();
          }
        });
        termChild.stdin.write(
          '{"jsonrpc":"2.0","id":1,"method":"status","params":{}}\n',
        );
      });
      expect(firstReply).toContain('"tablesSeparated":true');
      const exitResult = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        termChild.once("exit", (code, signal) => {
          resolve({ code, signal });
        });
        termChild.kill("SIGTERM");
      });
      expect(exitResult.code).toBe(0);
      expect(exitResult.signal).toBeNull();
    },
    30_000,
  );
});
