import { expectPresent } from "../../../test/expect-present";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { loadLibraryMigrations } from "@yuki/machine-library/migrations";
import { machineLibrary } from "@yuki/machine-library";
import {
  Client,
  eventsOf,
  installed,
  remove,
  startDaemon,
  until,
} from "./yard";

it("rolls back the entire upgrade and retries on the same library after a schema conflict", async () => {
  const root = mkdtempSync(join(tmpdir(), "yuki-library-rollback-"));
  const home = join(root, "home");
  mkdirSync(home);
  mkdirSync(join(root, "library"));
  const file = join(root, "library/catalog.sqlite");
  const setup = new DatabaseSync(file);
  setup.exec("CREATE TABLE skill (id TEXT)");
  setup.close();
  const lib = machineLibrary(root, () => {}, home, { HOME: home });
  try {
    await expect(lib.servers("codex")).rejects.toThrow(/skill already exists/u);
    const db = new DatabaseSync(file);
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(),
      ).toEqual([{ name: "skill" }]);
      db.exec("DROP TABLE skill");
    } finally {
      db.close();
    }
    expect(await lib.servers("codex")).toEqual([]);
    await lib.stop();
  } finally {
    await lib.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("drains accepted library calls and refuses to reopen a database while closing", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-drain-"));
  const library = machineLibrary(root, () => {}, root, { HOME: root });
  try {
    const opening = library.request({ target: "mcp", machineId: "local" });
    const closing = library.stop();
    const repeated = library.stop();
    const late = library.request({ target: "mcp", machineId: "local" });
    await expect(late).rejects.toThrow(/closed/u);
    expect((await opening).sequence).toBe(1);
    await Promise.all([closing, repeated]);
    await expect(library.servers("codex")).rejects.toThrow(/closed/u);
  } finally {
    await library.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("isolates same-name servers and skill placements across machines, including after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "machine-library-"));
  const open = (name: string) =>
    machineLibrary(join(root, name), () => {}, join(root, name), {});
  let a = open("a");
  const b = open("b");
  try {
    for (const [machine, machineId] of [
      [a, "a"],
      [b, "b"],
    ] as const) {
      await machine.request({
        machineId,
        target: "mcp",
        action: "add",
        input: {
          name: "docs",
          transport: "stdio",
          command: machineId,
          direct: true,
          agents: ["runtime:codex"],
        },
      });
      expect(await machine.servers("codex")).toMatchObject([
        { command: machineId },
      ]);
      expect(await machine.servers("claude")).toEqual([]);
      // Native Codex config on each machine received the server.
      expect(
        readFileSync(join(root, machineId, ".codex", "config.toml"), "utf8"),
      ).toContain("[mcp_servers.docs]");
    }
    const created = await a.request({
      machineId: "a",
      target: "skills",
      action: "create",
      input: { name: "demo", description: "Example" },
    });
    const { skill } = created.result as { skill: { id: string } };
    await a.request({
      machineId: "a",
      target: "skills",
      action: "setAgents",
      input: { id: skill.id, agents: ["runtime:codex"] },
    });
    expect(existsSync(join(root, "a", ".codex/skills/demo/SKILL.md"))).toBe(
      true,
    );
    expect(
      (await b.request({ machineId: "b", target: "skills" })).sections.list,
    ).toEqual([]);
    await a.stop();
    a = open("a");
    expect(await a.servers("codex")).toMatchObject([{ command: "a" }]);
    expect(
      (await a.request({ machineId: "a", target: "skills" })).sections.list,
    ).toMatchObject([{ agents: ["runtime:codex"] }]);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmSync(root, { recursive: true, force: true });
  }
});

it("upgrades a legacy v1 remote catalog without losing records or secrets, and supports native cross-runtime sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "machine-library-upgrade-"));
  const home = join(root, "home");
  const libDir = join(root, "state", "library");
  mkdirSync(home, { recursive: true });
  mkdirSync(libDir, { recursive: true });

  // Simulate an existing v1 database with a saved MCP server + secret env.
  const dbPath = join(libDir, "catalog.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  for (const name of [
    "0025-mcp-catalog",
    "0026-skill-library",
    "0034-mcp-about",
  ]) {
    legacyDb.exec(
      expectPresent(loadLibraryMigrations().find((m) => m.name === name)).sql,
    );
  }
  legacyDb
    .prepare(
      `INSERT INTO mcp_server (
        id, name, enabled, direct, transport, command, args, env, url, headers,
        agents, disabled_tools, auth_required, auth, created_at, updated_at, about
      ) VALUES (?, ?, 1, 0, 'stdio', 'legacy-bin', '[]', ?, NULL, '{}', '["runtime:claude"]', '[]', 0, NULL, 1, 1, 'kept')`,
    )
    .run("legacy-1", "legacy", JSON.stringify({ API_KEY: "secret-v1-token" }));
  legacyDb.exec("PRAGMA user_version=1");
  legacyDb.close();

  // Also pre-populate a native skill in `~/.agents/skills/shared-skill`.
  const sharedSkill = join(home, ".agents", "skills", "shared-skill");
  mkdirSync(sharedSkill, { recursive: true });
  writeFileSync(
    join(sharedSkill, "SKILL.md"),
    "---\nname: shared-skill\ndescription: shared on remote\n---\n",
  );

  const machine = machineLibrary(join(root, "state"), () => {}, home, {});
  try {
    const mcpSnap = await machine.request({
      machineId: "remote-1",
      target: "mcp",
    });
    const servers = mcpSnap.sections.list as {
      id: string;
      name: string;
      envNames: string[];
    }[];
    expect(servers).toMatchObject([
      { id: "legacy-1", name: "legacy", envNames: ["API_KEY"] },
    ]);

    // Syncing the legacy server to Codex writes its secret into Codex's config natively.
    await machine.request({
      machineId: "remote-1",
      target: "mcp",
      action: "update",
      input: {
        id: "legacy-1",
        agents: ["runtime:claude", "runtime:codex"],
      },
    });
    const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("[mcp_servers.legacy]");
    expect(codexToml).toContain("secret-v1-token");

    // Skills unified list shows the `~/.agents/skills/shared-skill` with Codex deduplicated and Claude linkable.
    const skillSnap = await machine.request({
      machineId: "remote-1",
      target: "skills",
    });
    const skills = skillSnap.sections.list as {
      id: string;
      name: string;
      origin?: string;
      sharedRuntimes?: string[];
    }[];
    const found = expectPresent(skills.find((s) => s.name === "shared-skill"));
    expect(found.origin).toBe("native");
    expect(found.sharedRuntimes).toContain("codex");
    await machine.request({
      machineId: "remote-1",
      target: "skills",
      action: "setAgents",
      input: { id: found.id, agents: ["runtime:claude", "runtime:codex"] },
    });
    expect(
      lstatSync(
        join(home, ".claude", "skills", "shared-skill"),
      ).isSymbolicLink(),
    ).toBe(true);
    expect(realpathSync(join(home, ".claude", "skills", "shared-skill"))).toBe(
      realpathSync(sharedSkill),
    );
    // Codex already reads `~/.agents/skills`: no duplicate symlink created.
    expect(existsSync(join(home, ".codex", "skills", "shared-skill"))).toBe(
      false,
    );
  } finally {
    await machine.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "bridges remote library HTTP Hub MCP servers over a credential-free local socket for runtimes refusing mcpServerCredentials",
  async () => {
    const { serveMcpTools } = await import("@botiverse/oar/mcp");
    const backendServed = await serveMcpTools({
      name: "remote-kb",
      tools: [
        {
          name: "lookup_note",
          description: "Read remote note",
          inputSchema: {
            type: "object",
            properties: {
              summary: { type: "string" },
              from: { type: "string" },
            },
          },
          handler: (input) => `remote-hub-ok:${String(input.summary ?? "")}`,
        },
      ],
    });
    const daemon = await startDaemon();
    const client = await Client.open(daemon.paths.socket);
    const workdir = join(daemon.dir, "work");
    try {
      rmSync(workdir, { recursive: true, force: true });
      const { mkdirSync } = await import("node:fs");
      mkdirSync(workdir, { recursive: true });
      writeFileSync(
        join(workdir, ".yuki-script-cli.json"),
        JSON.stringify({ TICK_MS: 50, COUNT: 6, TOOL: "call" }),
      );

      // Register a shared catalog MCP server (routed through the remote `yuki-mcp` HTTP Hub with Bearer auth)
      // enabled for `runtime:scripted`, which refuses `mcpServerCredentials` and rejects `type: "http"`.
      await client.ask("runtime.library", {
        machineId: "ssh-1",
        target: "mcp",
        action: "add",
        input: {
          name: "kb",
          transport: "http",
          url: backendServed.server.url,
          headers: backendServed.server.headers,
          direct: false,
          enabled: true,
          agents: ["runtime:scripted"],
        },
      });

      const started = await client.ask<{ sessionId: string }>("session.start", {
        hostId: "host-agy-1",
        runtimeId: "scripted",
        installation: installed,
        options: { cwd: workdir },
        runtimeLibrary: true,
      });
      expect(started.sessionId).toBeTruthy();

      await client.ask("session.control", {
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: "hello catalog" },
      });
      await until(
        () =>
          eventsOf(client, started.sessionId).some(
            (event) => event.kind === "turn_ended",
          ),
        "turn_ended after remote catalog MCP tool call",
      );
      const events = eventsOf(client, started.sessionId);
      const toolStarts = events.filter(
        (event) => event.kind === "tool_call_started",
      );
      expect(toolStarts).toHaveLength(1);
      expect(String(toolStarts[0]?.tool ?? "")).toContain("yuki-mcp");
      expect(JSON.stringify(events)).toContain("remote-hub-ok:");

      await client.ask("session.control", {
        sessionId: started.sessionId,
        op: "dispose",
      });
    } finally {
      client.end();
      await daemon.stop();
      await backendServed.close();
      remove(daemon);
    }
  },
  30_000,
);
