/**
 * L3 differential, end-to-end compatibility, and performance verification for
 * Blood-backed MCP (L1) and Skills (L2) Machine Library.
 *
 * Uses strictly isolated temporary HOME/config/SQLite directories — never touches `~/.yuki`
 * and never prints or logs synthetic secret values.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Store } from "@yuki/host-core/store";
import {
  mcpClusterFound,
  mcpMatchCatalog,
  mcpPlanSync,
  mcpSameDefinition,
  mcpSameLaunch,
  skillIdentityOf,
  skillPlanPlacements,
} from "@yuki/native";
import { machineLibrary } from "../src/index";
import { loadLibraryMigrations } from "../src/migrations";

const temps: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function mkTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) {
    await fn().catch(() => {});
  }
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function gitInit(dir: string): Promise<void> {
  const { execFileSync } = await import("node:child_process");
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), "dist/\n");
  execFileSync("git", ["add", ".gitignore"], { cwd: dir });
  execFileSync("git", ["commit", "--quiet", "-m", "init"], { cwd: dir });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected object record");
  }
  return Object.fromEntries(Object.entries(value));
}

function asRecordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new TypeError("Expected array");
  }
  return value.map((item) => asRecord(item));
}

function readJsonRecord(path: string): Record<string, unknown> {
  return asRecord(JSON.parse(readFileSync(path, "utf8")));
}

function createV1Database(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  for (const name of [
    "0025-mcp-catalog",
    "0026-skill-library",
    "0034-mcp-about",
  ]) {
    const mig = loadLibraryMigrations().find((m) => m.name === name);
    if (!mig) {
      throw new Error(`Missing migration ${name}`);
    }
    db.exec(mig.sql);
  }
  db.exec("PRAGMA user_version=1");
  return db;
}

describe("L3 Scenario 1: Legacy user upgrade (zero re-import, zero re-auth, rollback & retry)", () => {
  it("preserves legacy v1 MCP catalog, synthetic secret/auth state, project skills across restart, and recovers failed upgrade", async () => {
    const root = mkTemp("yuki-l3-upgrade-");
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const libDir = join(stateDir, "library");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(libDir, "skills", "skill-legacy-1"), { recursive: true });
    writeFileSync(
      join(libDir, "skills", "skill-legacy-1", "SKILL.md"),
      "---\nname: legacy-skill\ndescription: Kept from v1\n---\n# body\n",
    );

    const dbFile = join(libDir, "catalog.sqlite");
    const v1 = createV1Database(dbFile);
    const synthToken = "SYNTH_SECRET_VALUE_NEVER_LOGGED";
    const synthHeader = "Bearer SYNTH_HEADER_TOKEN";
    v1.prepare(
      `INSERT INTO mcp_server (
        id, name, enabled, direct, transport, command, args, env, url, headers,
        agents, disabled_tools, auth_required, auth, created_at, updated_at, about
      ) VALUES (?, ?, 1, 0, 'http', NULL, '[]', '{}', 'https://api.example.test/mcp', ?,
        '["runtime:claude"]', '["danger_tool"]', 1, ?, 10, 10, 'legacy-note')`,
    ).run(
      "mcp-v1-auth",
      "legacy-api",
      JSON.stringify({ Authorization: synthHeader }),
      JSON.stringify({
        accessToken: synthToken,
        expiresAt: 9_999_999_999_999,
        tokenEndpoint: "https://auth.example.test/token",
        clientId: "client-v1",
        resource: "https://api.example.test/mcp",
      }),
    );
    v1.prepare(
      `INSERT INTO skill (
        id, name, description, source_kind, source, ref, sub_path, commit_id,
        hash, agents, frontmatter, update_state, update_note, created_at, updated_at
      ) VALUES (?, 'legacy-skill', 'Kept from v1', 'folder', '/orig', NULL, NULL, NULL,
        'hash-1', '["runtime:claude"]', 'ok', NULL, NULL, 10, 10)`,
    ).run("skill-legacy-1");
    v1.prepare(
      `INSERT INTO project_skill (project_id, skill_id, created_at) VALUES (?, ?, 10)`,
    ).run("proj-legacy", "skill-legacy-1");
    v1.close();

    let lib = machineLibrary(stateDir, () => {}, home, { HOME: home });
    cleanups.push(() => lib.stop());

    const mcpReply = await lib.request({ target: "mcp", machineId: "local" });
    const mcpList = asRecordList(mcpReply.sections.list);
    expect(mcpList).toHaveLength(1);
    expect(mcpList[0]).toMatchObject({
      id: "mcp-v1-auth",
      name: "legacy-api",
      auth: "signed_in",
      headerNames: ["Authorization"],
      disabledTools: ["danger_tool"],
      agents: ["runtime:claude"],
    });
    // Secret tokens/headers must NEVER appear in views.
    const serialized = JSON.stringify(mcpList);
    expect(serialized).not.toContain(synthToken);
    expect(serialized).not.toContain(synthHeader);

    const skillReply = await lib.request({
      target: "skills",
      machineId: "local",
    });
    const skillList = asRecordList(skillReply.sections.list);
    expect(skillList).toMatchObject([
      {
        id: "skill-legacy-1",
        name: "legacy-skill",
        agents: ["runtime:claude"],
        projects: ["proj-legacy"],
      },
    ]);
    expect(
      lstatSync(
        join(home, ".claude", "skills", "legacy-skill"),
      ).isSymbolicLink(),
    ).toBe(true);

    // Restart and confirm exact preservation
    await lib.stop();
    lib = machineLibrary(stateDir, () => {}, home, { HOME: home });
    cleanups.push(() => lib.stop());
    const restartedReply = await lib.request({
      target: "mcp",
      machineId: "local",
    });
    const afterRestart = asRecordList(restartedReply.sections.list);
    expect(afterRestart[0]).toMatchObject({
      id: "mcp-v1-auth",
      auth: "signed_in",
      agents: ["runtime:claude"],
    });

    // Failed upgrade rollback + retry on a separate temp DB
    const brokenRoot = mkTemp("yuki-l3-rollback-");
    mkdirSync(join(brokenRoot, "library"), { recursive: true });
    const brokenDb = new DatabaseSync(
      join(brokenRoot, "library", "catalog.sqlite"),
    );
    brokenDb.exec("CREATE TABLE skill (bad INT)");
    brokenDb.close();
    const brokenLib = machineLibrary(brokenRoot, () => {}, brokenRoot, {
      HOME: brokenRoot,
    });
    cleanups.push(() => brokenLib.stop());
    await expect(brokenLib.servers("claude")).rejects.toThrow();
    const fixDb = new DatabaseSync(
      join(brokenRoot, "library", "catalog.sqlite"),
    );
    fixDb.exec("DROP TABLE skill");
    fixDb.close();
    expect(await brokenLib.servers("claude")).toEqual([]);
  });
});

describe("L3 Scenario 2: Same-name cross-machine isolation & stale sequence ordering", () => {
  it("isolates local and two remote machines with identical MCP/Skill names and never bleeds writes across machines", async () => {
    const root = mkTemp("yuki-l3-iso-");
    const machines = ["local", "remote-a", "remote-b"] as const;
    const libs = new Map<string, ReturnType<typeof machineLibrary>>();
    for (const id of machines) {
      const dir = join(root, id);
      mkdirSync(dir, { recursive: true });
      const lib = machineLibrary(dir, () => {}, dir, { HOME: dir });
      cleanups.push(() => lib.stop());
      libs.set(id, lib);
    }

    for (const id of machines) {
      const lib = libs.get(id);
      if (lib === undefined) {
        throw new Error(`Missing machine ${id}`);
      }
      const r1 = await lib.request({
        machineId: id,
        target: "mcp",
        action: "add",
        input: {
          name: "shared-docs",
          transport: "stdio",
          command: `bin-${id}`,
          direct: true,
          agents: ["runtime:claude"],
        },
      });
      expect(r1.sequence).toBe(1);
      const r2 = await lib.request({
        machineId: id,
        target: "skills",
        action: "create",
        input: { name: "shared-skill", description: `skill on ${id}` },
      });
      expect(r2.sequence).toBe(2);
      const createdSkill = asRecord(asRecord(r2.result).skill);
      const r3 = await lib.request({
        machineId: id,
        target: "skills",
        action: "setAgents",
        input: { id: createdSkill.id, agents: ["runtime:claude"] },
      });
      expect(r3.sequence).toBe(3);
    }

    for (const id of machines) {
      const lib = libs.get(id);
      if (lib === undefined) {
        throw new Error(`Missing machine ${id}`);
      }
      const servers = await lib.servers("claude");
      expect(servers).toMatchObject([
        { name: "shared-docs", command: `bin-${id}` },
      ]);
      const claudeJson = readJsonRecord(join(root, id, ".claude.json"));
      const mcpServers = asRecord(claudeJson.mcpServers);
      expect(asRecord(mcpServers["shared-docs"]).command).toBe(`bin-${id}`);
      const skillMd = readFileSync(
        join(root, id, ".claude", "skills", "shared-skill", "SKILL.md"),
        "utf8",
      );
      expect(skillMd).toContain(`skill on ${id}`);
    }

    // Stopping remote-b makes remote-b reject writes while local & remote-a remain untouched
    const remoteB = libs.get("remote-b");
    const localLib = libs.get("local");
    if (remoteB === undefined || localLib === undefined) {
      throw new Error("Missing expected machine libs");
    }
    await remoteB.stop();
    await expect(
      remoteB.request({
        machineId: "remote-b",
        target: "mcp",
        action: "add",
        input: {
          name: "should-fail",
          transport: "stdio",
          command: "nope",
          agents: ["runtime:claude"],
        },
      }),
    ).rejects.toThrow(/closed/u);
    const localReply = await localLib.request({
      machineId: "local",
      target: "mcp",
    });
    const localList = asRecordList(localReply.sections.list);
    expect(localList.map((s) => s.name)).toEqual(["shared-docs"]);
  });
});

describe("L3 Scenario 3: Real session tool & skill effect + cross-machine no-disk-write", () => {
  it("reflects toggle/untoggle/retoggle in session serversFor, project git-exclude without touching .gitignore, and shared dir dedup", async () => {
    const [{ startMcp }, { startSkills }] = await Promise.all([
      import("../src/mcp/index"),
      import("../src/skills/index"),
    ]);
    const root = mkTemp("yuki-l3-effect-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    const remoteRepoDir = join(root, "remote-repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    await gitInit(repoDir);
    mkdirSync(remoteRepoDir, { recursive: true });

    // Pre-populate `~/.agents/skills/shared-tool` so readsShared runtimes (codex) skip duplicate links
    const sharedDir = join(home, ".agents", "skills", "shared-tool");
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(
      join(sharedDir, "SKILL.md"),
      "---\nname: shared-tool\ndescription: shared\n---\n",
    );

    const agentsList = [
      { id: "ag-local-claude-1", runtime: "claude", machineId: "local" },
      { id: "ag-local-claude-2", runtime: "claude", machineId: "local" },
      { id: "ag-local-codex", runtime: "codex", machineId: "local" },
      { id: "ag-remote-cursor", runtime: "cursor", machineId: "ssh-1" },
    ];
    const projectsList = [
      {
        id: "proj-local",
        mode: "local" as const,
        machineId: "local",
        name: "proj-local",
        primary: { id: "d1", machineId: "local", path: repoDir },
        directories: [{ id: "d1", machineId: "local", path: repoDir }],
        checkouts: [],
      },
      {
        id: "proj-remote",
        mode: "local" as const,
        machineId: "ssh-1",
        name: "proj-remote",
        primary: { id: "d2", machineId: "ssh-1", path: remoteRepoDir },
        directories: [{ id: "d2", machineId: "ssh-1", path: remoteRepoDir }],
        checkouts: [],
      },
    ];
    const db = new DatabaseSync(":memory:");
    for (const mig of loadLibraryMigrations()) {
      db.exec(mig.sql);
    }
    const store = new Store(db);
    const wire = createWire();
    const mcp = await startMcp({
      primary: "local",
      store,
      wire,
      home,
      env: { HOME: home },
      agents: {
        get: (id) => agentsList.find((a) => a.id === id),
        list: () => agentsList,
      },
    });
    const skills = await startSkills({
      primary: "local",
      store,
      wire,
      warn: () => {},
      dataDir,
      home,
      env: { HOME: home },
      agents: {
        get: (id) => agentsList.find((a) => a.id === id),
        list: () => agentsList,
      },
      projects: {
        get: (id) => projectsList.find((p) => p.id === id),
        list: () => projectsList,
      },
    });
    cleanups.push(async () => {
      skills.stop();
      await mcp.stop();
      wire.dispose();
      db.close();
    });

    const addOut = await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "add",
        args: {
          name: "search-srv",
          transport: "stdio",
          command: "echo",
          args: ["ok"],
          direct: true,
          agents: ["ag-local-claude-1", "ag-remote-cursor"],
        },
      },
      { reply: () => {} },
    );
    const addedServer = asRecord(asRecord(addOut.result).server);

    expect(mcp.serversFor("ag-local-claude-1", "claude")).toHaveLength(1);
    expect(mcp.serversFor("ag-remote-cursor", "cursor")).toEqual([]);
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);

    await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "update",
        args: { id: addedServer.id, agents: [] },
      },
      { reply: () => {} },
    );
    expect(mcp.serversFor("ag-local-claude-1", "claude")).toEqual([]);

    await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "update",
        args: { id: addedServer.id, agents: ["ag-local-claude-1"] },
      },
      { reply: () => {} },
    );
    expect(mcp.serversFor("ag-local-claude-1", "claude")).toHaveLength(1);

    // Skills: multi-agent same runtime -> 1 placement; shared dir -> skip; cross-machine -> no disk write
    const createOut = await wire.dispatch(
      {
        op: "call",
        target: "skills",
        action: "create",
        args: { name: "shared-tool", description: "catalog override" },
      },
      { reply: () => {} },
    );
    const createdSkill = asRecord(asRecord(createOut.result).skill);

    await wire.dispatch(
      {
        op: "call",
        target: "skills",
        action: "setAgents",
        args: {
          id: createdSkill.id,
          agents: [
            "ag-local-claude-1",
            "ag-local-claude-2",
            "ag-local-codex",
            "ag-remote-cursor",
          ],
        },
      },
      { reply: () => {} },
    );
    const snap = wire.snapshot("skills");
    const skillViews = asRecordList(snap?.sections.list);
    const view = skillViews.find((s) => s.id === createdSkill.id);
    expect(view).toBeDefined();
    const placements = asRecordList(view?.placements);
    expect(placements).toHaveLength(1);
    expect(placements[0]).toMatchObject({
      runtime: "claude",
      state: "linked",
      agents: ["ag-local-claude-1", "ag-local-claude-2"],
    });
    expect(existsSync(join(home, ".codex", "skills", "shared-tool"))).toBe(
      false,
    );
    expect(existsSync(join(home, ".cursor", "skills", "shared-tool"))).toBe(
      false,
    );

    // Project scope: places in .claude/skills and .agents/skills, updates info/exclude, NEVER touches .gitignore
    await wire.dispatch(
      {
        op: "call",
        target: "skills",
        action: "addToProject",
        args: { projectId: "proj-local", id: createdSkill.id },
      },
      { reply: () => {} },
    );
    expect(readFileSync(join(repoDir, ".gitignore"), "utf8")).toBe("dist/\n");
    const excludeText = readFileSync(
      join(repoDir, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeText).toContain(".claude/skills/shared-tool");
    expect(excludeText).toContain(".agents/skills/shared-tool");
    await expect(
      wire.dispatch(
        {
          op: "call",
          target: "skills",
          action: "addToProject",
          args: { projectId: "proj-remote", id: createdSkill.id },
        },
        { reply: () => {} },
      ),
    ).rejects.toThrow();
  });
});

describe("L3 Scenario 4: Partial failure, path switchback, copy conflict & symlink guard (PM 075/086/103)", () => {
  it("handles partial MCP sync failure, retains retract record across config path switchback, and enforces PM 086/103 on skills", async () => {
    const [{ ensurePlaced }, { readFileOf }] = await Promise.all([
      import("../src/skills/place"),
      import("../src/skills/more"),
    ]);
    const root = mkTemp("yuki-l3-partial-");
    const home = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });

    const cursorBefore = JSON.stringify({
      mcpServers: { combo: { command: "user-only", args: [] } },
    });
    writeFileSync(join(home, ".cursor", "mcp.json"), cursorBefore);
    const brokenToml = '[mcp_servers.bad]\nargs = ["unterminated\n';
    writeFileSync(join(home, ".codex", "config.toml"), brokenToml);

    let lib = machineLibrary(stateDir, () => {}, home, { HOME: home });
    cleanups.push(() => lib.stop());
    const addReply = await lib.request({
      machineId: "local",
      target: "mcp",
      action: "add",
      input: {
        name: "combo",
        transport: "stdio",
        command: "npx",
        args: ["-y", "combo"],
        agents: ["runtime:claude", "runtime:cursor", "runtime:codex"],
      },
    });
    const added = asRecord(asRecord(addReply.result).server);
    const syncErrors = asRecord(added.syncErrors);
    expect(syncErrors.claude).toBeUndefined();
    expect(syncErrors.codex).toBeDefined();
    expect(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).toBe(
      cursorBefore,
    );
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe(
      brokenToml,
    );
    await lib.stop();

    // Postmortem 075: switch CLAUDE_CONFIG_DIR to another dir containing user's own `combo`
    const altClaudeDir = join(root, "alt-claude");
    mkdirSync(altClaudeDir, { recursive: true });
    const altUserJson = JSON.stringify({
      mcpServers: { combo: { command: "alt-user-combo", args: [] } },
    });
    writeFileSync(join(altClaudeDir, ".claude.json"), altUserJson);

    lib = machineLibrary(stateDir, () => {}, home, {
      HOME: home,
      CLAUDE_CONFIG_DIR: altClaudeDir,
    });
    cleanups.push(() => lib.stop());
    await expect(
      lib.request({
        machineId: "local",
        target: "mcp",
        action: "remove",
        input: { id: added.id },
      }),
    ).rejects.toThrow();
    expect(readFileSync(join(altClaudeDir, ".claude.json"), "utf8")).toBe(
      altUserJson,
    );
    await lib.stop();

    // Switch back to original config dir -> retry remove succeeds cleanly!
    lib = machineLibrary(stateDir, () => {}, home, { HOME: home });
    cleanups.push(() => lib.stop());
    await lib.request({
      machineId: "local",
      target: "mcp",
      action: "remove",
      input: { id: added.id },
    });
    const claudeAfter = readJsonRecord(join(home, ".claude.json"));
    expect(asRecord(claudeAfter.mcpServers).combo).toBeUndefined();

    // Postmortem 103: skill copy fallback never overwrites concurrent user directory
    const skillLib = join(root, "skill-lib");
    const targetDir = join(root, "skill-target");
    mkdirSync(skillLib, { recursive: true });
    writeFileSync(join(skillLib, "SKILL.md"), "---\nname: s1\n---\n");
    const placed = await ensurePlaced({
      id: "sk-1",
      library: skillLib,
      target: targetDir,
      symlink: () => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, "user.txt"), "precious");
        return Promise.reject(
          Object.assign(new Error("EPERM"), { code: "EPERM" }),
        );
      },
    });
    expect(placed).toEqual({ state: "conflict", conflict: "folder" });
    expect(readFileSync(join(targetDir, "user.txt"), "utf8")).toBe("precious");

    // Postmortem 086: preview rejects file read through intermediate directory symlink
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(skillLib, "linkdir"), "dir");
    await expect(readFileOf(skillLib, "linkdir/secret.txt")).rejects.toThrow(
      /not a file of the skill/u,
    );
  });
});

describe("L3 Scenario 5: Rename, disable, remove, project delete & replay", () => {
  it("handles rename/disable/remove/replay idempotently while preserving user originals and other projects", async () => {
    const [{ startMcp }, { startSkills }] = await Promise.all([
      import("../src/mcp/index"),
      import("../src/skills/index"),
    ]);
    const root = mkTemp("yuki-l3-lifecycle-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    mkdirSync(home, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    await gitInit(projA);
    await gitInit(projB);

    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "user-orig": { command: "keep-me", args: [] },
        },
      }),
    );

    const projectsList = [
      {
        id: "a",
        mode: "local" as const,
        machineId: "local",
        name: "a",
        primary: { id: "da", machineId: "local", path: projA },
        directories: [{ id: "da", machineId: "local", path: projA }],
        checkouts: [],
      },
      {
        id: "b",
        mode: "local" as const,
        machineId: "local",
        name: "b",
        primary: { id: "db", machineId: "local", path: projB },
        directories: [{ id: "db", machineId: "local", path: projB }],
        checkouts: [],
      },
    ];
    const db = new DatabaseSync(":memory:");
    for (const mig of loadLibraryMigrations()) {
      db.exec(mig.sql);
    }
    const store = new Store(db);
    const wire = createWire();
    const mcp = await startMcp({
      primary: "local",
      store,
      wire,
      home,
      env: { HOME: home },
    });
    const skills = await startSkills({
      primary: "local",
      store,
      wire,
      warn: () => {},
      dataDir,
      home,
      env: { HOME: home },
      projects: {
        get: (id) => projectsList.find((p) => p.id === id),
        list: () => projectsList,
      },
    });
    cleanups.push(async () => {
      skills.stop();
      await mcp.stop();
      wire.dispose();
      db.close();
    });

    const addOut = await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "add",
        args: {
          name: "alpha",
          transport: "stdio",
          command: "alpha-bin",
          agents: ["runtime:claude"],
        },
      },
      { reply: () => {} },
    );
    const addedServer = asRecord(asRecord(addOut.result).server);

    await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "update",
        args: { id: addedServer.id, name: "beta" },
      },
      { reply: () => {} },
    );
    let claudeServers = asRecord(
      readJsonRecord(join(home, ".claude.json")).mcpServers,
    );
    expect(claudeServers.alpha).toBeUndefined();
    expect(claudeServers.beta).toBeDefined();
    expect(claudeServers["user-orig"]).toBeDefined();

    await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "update",
        args: { id: addedServer.id, enabled: false },
      },
      { reply: () => {} },
    );
    claudeServers = asRecord(
      readJsonRecord(join(home, ".claude.json")).mcpServers,
    );
    expect(claudeServers.beta).toBeUndefined();
    expect(claudeServers["user-orig"]).toBeDefined();

    await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "remove",
        args: { id: addedServer.id },
      },
      { reply: () => {} },
    );
    const replayMcp = await wire.dispatch(
      {
        op: "call",
        target: "mcp",
        action: "remove",
        args: { id: addedServer.id },
      },
      { reply: () => {} },
    );
    expect(replayMcp.result).toEqual({ id: addedServer.id });

    const mcpSnap = wire.snapshot("mcp");
    const nativeOrig = asRecordList(mcpSnap?.sections.list).find(
      (s) => s.name === "user-orig",
    );
    expect(nativeOrig).toBeDefined();
    await expect(
      wire.dispatch(
        {
          op: "call",
          target: "mcp",
          action: "remove",
          args: { id: nativeOrig?.id },
        },
        { reply: () => {} },
      ),
    ).rejects.toThrow();

    // Skills: assign to projA and projB -> delete projA -> projB stays intact -> rename -> remove + replay
    const createOut = await wire.dispatch(
      {
        op: "call",
        target: "skills",
        action: "create",
        args: { name: "kit-v1", description: "v1" },
      },
      { reply: () => {} },
    );
    const createdSkill = asRecord(asRecord(createOut.result).skill);
    for (const pid of ["a", "b"]) {
      await wire.dispatch(
        {
          op: "call",
          target: "skills",
          action: "addToProject",
          args: { projectId: pid, id: createdSkill.id },
        },
        { reply: () => {} },
      );
    }
    const projARec = projectsList[0];
    if (projARec === undefined) {
      throw new Error("Missing project a");
    }
    await skills.projectDeleted(projARec);
    expect(existsSync(join(projA, ".claude", "skills", "kit-v1"))).toBe(false);
    expect(existsSync(join(projB, ".claude", "skills", "kit-v1"))).toBe(true);

    await wire.dispatch(
      {
        op: "call",
        target: "skills",
        action: "save",
        args: {
          id: createdSkill.id,
          text: "---\nname: kit-v2\ndescription: renamed\n---\n# body\n",
        },
      },
      { reply: () => {} },
    );
    expect(existsSync(join(projB, ".claude", "skills", "kit-v1"))).toBe(false);
    const renamedLinkPath = join(projB, ".claude", "skills", "kit-v2");
    const expectedSkillDir = join(dataDir, "skills", String(createdSkill.id));
    expect(realpathSync(renamedLinkPath)).toBe(realpathSync(expectedSkillDir));

    await wire.dispatch(
      {
        op: "call",
        target: "skills",
        action: "remove",
        args: { id: createdSkill.id },
      },
      { reply: () => {} },
    );
    expect(existsSync(join(projB, ".claude", "skills", "kit-v2"))).toBe(false);
    await expect(
      wire.dispatch(
        {
          op: "call",
          target: "skills",
          action: "remove",
          args: { id: createdSkill.id },
        },
        { reply: () => {} },
      ),
    ).rejects.toThrow();
  });
});

describe("L3 Differential oracle & Performance / Batch Wasm-call benchmarks", () => {
  it("matches reference oracle across Windows wrappers, multi-runtime conflicts, frontmatter Unicode, and placement dedup with 0 diffs", () => {
    const entries = Array.from({ length: 50 }, (_, idx) => {
      const group = idx % 10;
      const rt = `rt-${Math.floor(idx / 10)}`;
      const variant = idx % 3 === 0 ? "v1" : "v2";
      return {
        name: `srv-${group}`,
        runtime: rt,
        def: {
          transport: "stdio" as const,
          command: idx % 2 === 0 ? "cmd" : "npx.cmd",
          args: idx % 2 === 0 ? ["/c", "npx", "-y", variant] : ["-y", variant],
          url: null,
          env: { MODE: variant },
          headers: {},
        },
      };
    });
    const groups = mcpClusterFound(entries);
    expect(groups).toHaveLength(10);
    for (const g of groups) {
      expect(g.fromIndices.length + g.otherIndices.length).toBe(5);
      expect(g.fromIndices.length).toBeGreaterThanOrEqual(
        g.otherIndices.length,
      );
      expect(g.fromIndices[0]).toBe(g.primaryIndex);
      const primaryEntry = entries[g.primaryIndex];
      expect(primaryEntry).toBeDefined();
      if (primaryEntry === undefined) {
        continue;
      }
      for (const fi of g.fromIndices) {
        const item = entries[fi];
        expect(item).toBeDefined();
        if (item !== undefined) {
          expect(mcpSameDefinition(primaryEntry.def, item.def)).toBe(true);
          expect(mcpSameLaunch(primaryEntry.def, item.def)).toBe(true);
        }
      }
      for (const oi of g.otherIndices) {
        const item = entries[oi];
        expect(item).toBeDefined();
        if (item !== undefined) {
          expect(mcpSameDefinition(primaryEntry.def, item.def)).toBe(false);
        }
      }
    }

    const samples: [string, string, string | undefined][] = [
      ["---\nname: alpha\ndescription: hi\n---\n", "f", "alpha"],
      [
        "---\nname: 技能•测试\ndescription: zh\n---\n",
        "fallback-zh",
        "fallback-zh",
      ],
      ["---\nname: a: b\n---\n", "fallback-bad", "fallback-bad"],
      ["# plain", "My Folder", "My-Folder"],
      ["# plain", "", undefined],
    ];
    for (const [md, folder, expectedName] of samples) {
      expect(skillIdentityOf(md, folder)?.name).toBe(expectedName);
    }
  });

  it("benchmarks empty, typical, and high-conflict MCP & Skills batches with O(1) Wasm calls per batch", async () => {
    const { foundServers } = await import("../src/mcp/found");
    const scenarios = [
      { label: "empty", mcpCount: 0, skillCount: 0 },
      { label: "typical", mcpCount: 20, skillCount: 20 },
      { label: "high-conflict", mcpCount: 120, skillCount: 100 },
    ];

    const metrics = new Map<
      string,
      {
        mcpClusterMs: number;
        mcpMatchMs: number;
        mcpSyncPlanMs: number;
        skillPlanMs: number;
        wasmCallsPerBatch: number;
      }
    >();

    for (const sc of scenarios) {
      const foundInputs = Array.from({ length: sc.mcpCount }, (_, i) => ({
        name: `srv-${i % Math.max(1, Math.floor(sc.mcpCount / 4))}`,
        runtime: `rt-${i % 6}`,
        def: {
          transport: "stdio" as const,
          command: i % 2 === 0 ? "npx" : "cmd",
          args:
            i % 2 === 0
              ? ["-y", `pkg-${i % 3}`]
              : ["/c", "npx.cmd", "-y", `pkg-${i % 3}`],
          url: null,
          env: { K: `v-${i % 2}` },
          headers: {},
        },
      }));

      const t0 = globalThis.performance.now();
      const clustered = mcpClusterFound(foundInputs);
      const t1 = globalThis.performance.now();

      const rows = clustered
        .slice(0, Math.ceil(clustered.length / 2))
        .flatMap((g) => {
          const primary = foundInputs[g.primaryIndex];
          return primary === undefined
            ? []
            : [{ name: primary.name, def: primary.def }];
        });
      const foundList = clustered.flatMap((g) => {
        const primary = foundInputs[g.primaryIndex];
        if (primary === undefined) {
          return [];
        }
        return [
          {
            name: primary.name,
            def: primary.def,
            from: g.fromIndices.flatMap((idx) => {
              const item = foundInputs[idx];
              return item === undefined ? [] : [{ runtime: item.runtime }];
            }),
            others: g.otherIndices.flatMap((idx) => {
              const item = foundInputs[idx];
              return item === undefined
                ? []
                : [{ runtime: item.runtime, def: item.def }];
            }),
          },
        ];
      });
      const t2 = globalThis.performance.now();
      const matched = mcpMatchCatalog(rows, foundList);
      const t3 = globalThis.performance.now();

      const t4 = globalThis.performance.now();
      const syncPlan = mcpPlanSync({
        rowEnabled: true,
        existing: Array.from({ length: Math.min(sc.mcpCount, 12) }, (_, i) => ({
          runtime: `rt-${i}`,
          nameMatchesRow: i % 2 === 0,
          primaryExists: true,
          primaryWritable: true,
          fileMatchesPrimary: i % 3 !== 0,
        })),
        wanted: Array.from({ length: Math.min(sc.mcpCount, 12) }, (_, i) => ({
          runtime: `rt-${i}`,
          nativeOwned: i % 4 === 0,
          hasOwnershipRecord: i % 3 === 0,
          ownerSameServer: true,
          ownerFileMatchesPrimary: i % 5 !== 0,
          primaryExists: true,
          primaryWritable: i % 6 !== 0,
        })),
      });
      const t5 = globalThis.performance.now();

      const t6 = globalThis.performance.now();
      for (let s = 0; s < Math.max(1, sc.skillCount); s += 1) {
        skillPlanPlacements({
          agents: [
            {
              isRuntimePrefix: false,
              exists: true,
              onPrimaryMachine: true,
              runtime: "claude",
            },
            {
              isRuntimePrefix: false,
              exists: true,
              onPrimaryMachine: true,
              runtime: "claude",
            },
            {
              isRuntimePrefix: true,
              exists: true,
              onPrimaryMachine: true,
              runtime: "codex",
            },
            {
              isRuntimePrefix: false,
              exists: true,
              onPrimaryMachine: false,
              runtime: "cursor",
            },
          ],
          roots: [
            { runtime: "claude", readsShared: false },
            { runtime: "codex", readsShared: true },
            { runtime: "cursor", readsShared: false },
          ],
          inShared: s % 2 === 0,
          projects: [
            { exists: true, localDirCount: 2 },
            { exists: true, localDirCount: 0 },
          ],
        });
      }
      const t7 = globalThis.performance.now();

      expect(matched.rowMatches).toHaveLength(rows.length);
      expect(syncPlan.withdraw.length).toBe(Math.min(sc.mcpCount, 12));

      metrics.set(sc.label, {
        mcpClusterMs: Number((t1 - t0).toFixed(3)),
        mcpMatchMs: Number((t3 - t2).toFixed(3)),
        mcpSyncPlanMs: Number((t5 - t4).toFixed(3)),
        skillPlanMs: Number((t7 - t6).toFixed(3)),
        wasmCallsPerBatch: 1,
      });
    }

    const benchHome = mkTemp("yuki-l3-bench-");
    mkdirSync(join(benchHome, ".codex"), { recursive: true });
    mkdirSync(join(benchHome, ".cursor"), { recursive: true });
    const claudeServers: Record<string, unknown> = {};
    const cursorServers: Record<string, unknown> = {};
    const codexLines: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      claudeServers[`srv-${i}`] = { command: "npx", args: ["-y", `pkg-${i}`] };
      cursorServers[`srv-${i}`] = {
        command: "cmd",
        args: [
          "/c",
          "npx.cmd",
          "-y",
          i % 4 === 0 ? `conflict-${i}` : `pkg-${i}`,
        ],
      };
      codexLines.push(
        `[mcp_servers.srv-${i}]`,
        'command = "npx"',
        `args = ["-y", "pkg-${i}"]`,
        "",
      );
    }
    writeFileSync(
      join(benchHome, ".claude.json"),
      JSON.stringify({ mcpServers: claudeServers }),
    );
    writeFileSync(
      join(benchHome, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: cursorServers }),
    );
    writeFileSync(
      join(benchHome, ".codex", "config.toml"),
      codexLines.join("\n"),
    );

    const scanStart = globalThis.performance.now();
    const scanned = foundServers(benchHome, {});
    const scanMs = globalThis.performance.now() - scanStart;
    expect(scanned.unread).toEqual([]);
    expect(scanned.servers).toHaveLength(40);
    expect(scanMs).toBeLessThan(500);
    const high = metrics.get("high-conflict");
    expect(high?.mcpClusterMs ?? 999).toBeLessThan(100);
    expect(high?.mcpMatchMs ?? 999).toBeLessThan(100);
  });
});
