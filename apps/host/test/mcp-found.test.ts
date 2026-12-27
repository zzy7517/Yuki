/*
 * Native MCP configuration reading, fault tolerance, cross-runtime native syncing, and ownership
 * protection (`mcp_applied`).
 */
import { expectPresent } from "../../../test/expect-present";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import type { McpRow } from "@yuki/machine-library/mcp/catalog";
import { foundServers, toml } from "@yuki/machine-library/mcp/found";
import {
  McpAppliedStore,
  removeServerNative,
  syncServerNative,
} from "@yuki/machine-library/mcp/native-sync";
import { Store } from "@yuki/host-core/store";

const migrations = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeStore(): Store {
  const db = openDatabase(":memory:");
  applyMigrations(db, loadMigrations(migrations));
  return new Store(db);
}

function rowOf(overrides: Partial<McpRow>): McpRow {
  return {
    id: "srv-1",
    name: "github",
    enabled: true,
    direct: false,
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: { GITHUB_TOKEN: "ghp_secret_value_1234" },
    url: null,
    headers: {},
    agents: [],
    disabledTools: [],
    authRequired: false,
    auth: null,
    about: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

it("a TOML file cut off inside a list ends the reading there, at once, keeping what came before", () => {
  const problems: string[] = [];
  const started = Date.now();
  const doc = toml(
    [
      "[mcp_servers.whole]",
      'command = "uvx"',
      "",
      "[mcp_servers.cut]",
      'command = "npx"',
      'args = ["-y", "@scope/cut"',
    ].join("\n"),
    (message) => {
      problems.push(message);
    },
  );
  expect(doc).toEqual({
    mcp_servers: {
      whole: { command: "uvx" },
      cut: { command: "npx" },
    },
  });
  expect(problems).toEqual(["the file ends where a value was expected"]);
  expect(Date.now() - started).toBeLessThan(5000);
});

it("a file that is there and cannot be read to the end is said, and what was read of it before that is listed", () => {
  const home = mkdtempSync(join(tmpdir(), "yuki-mcp-home-"));
  dirs.push(home);
  const codex = join(home, ".codex", "config.toml");
  mkdirSync(join(home, ".codex"));
  writeFileSync(
    codex,
    [
      "[mcp_servers.whole]",
      'command = "uvx"',
      'args = ["mcp-server-whole"]',
      "",
      "[mcp_servers.cut]",
      'command = "npx"',
      'args = ["unterminated',
    ].join("\n"),
  );
  const gemini = join(home, ".gemini", "settings.json");
  mkdirSync(join(home, ".gemini"));
  writeFileSync(gemini, '{"mcpServers": {"linear": {"command": "npx"');
  const cursor = join(home, ".cursor", "mcp.json");
  mkdirSync(cursor, { recursive: true });
  const vibe = join(home, ".vibe", "config.toml");
  mkdirSync(join(home, ".vibe"));
  writeFileSync(
    vibe,
    '[[mcp_servers]]\nname = "notes"\ncommand = "notes-mcp"\n',
  );
  const { servers, unread } = foundServers(home, {});
  expect(servers.map((one) => one.name)).toEqual(["whole", "notes"]);
  expect(unread).toEqual([
    { runtime: "codex", file: codex },
    { runtime: "cursor", file: cursor },
    { runtime: "antigravity", file: gemini },
  ]);
  writeFileSync(
    vibe,
    [
      "[[mcp_servers]]",
      'name = "notes"',
      'command = "notes-mcp"',
      "",
      "[[mcp_servers]]",
      'name = "half"',
      "command = ",
    ].join("\n"),
  );
  const again = foundServers(home, {});
  expect(again.servers.map((one) => one.name)).toEqual(["whole", "notes"]);
  expect(again.unread.map((one) => one.runtime)).toEqual([
    "codex",
    "cursor",
    "antigravity",
    "vibe",
  ]);
});

it("syncs MCP servers in each runtime's native format, preserves unrelated config, and unchecking deletes only Yuki-written entries", () => {
  const home = mkdtempSync(join(tmpdir(), "yuki-mcp-sync-"));
  dirs.push(home);
  const store = makeStore();
  const applied = new McpAppliedStore(store);

  // Pre-existing user config in Claude (unrelated top-level keys + another unmanaged server + user-owned `github`).
  const claudeFile = join(home, ".claude.json");
  const claudeOriginal = {
    numStartups: 42,
    mcpServers: {
      github: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: "ghp_secret_value_1234" },
        customUserFlag: true,
      },
      personal: {
        type: "stdio",
        command: "my-personal-mcp",
        args: [],
      },
    },
  };
  writeFileSync(claudeFile, `${JSON.stringify(claudeOriginal, null, 2)}\n`);

  // Pre-existing Codex TOML with user comments and another unmanaged server.
  const codexDir = join(home, ".codex");
  mkdirSync(codexDir, { recursive: true });
  const codexFile = join(codexDir, "config.toml");
  writeFileSync(
    codexFile,
    [
      "# User's own Codex configuration",
      'model = "gpt-5"',
      "",
      "[mcp_servers.existing_codex]",
      'command = "existing-cmd"',
      "",
    ].join("\n"),
  );

  // Pre-existing OpenCode JSON with another setting.
  const opencodeDir = join(home, ".config", "opencode");
  mkdirSync(opencodeDir, { recursive: true });
  const opencodeFile = join(opencodeDir, "opencode.json");
  writeFileSync(
    opencodeFile,
    JSON.stringify(
      { theme: "dark", mcp: { own: { type: "local", command: ["own-bin"] } } },
      null,
      2,
    ),
  );

  const server = rowOf({ name: "github" });
  const first = syncServerNative({
    row: server,
    wantedRuntimes: new Set([
      "claude",
      "codex",
      "opencode",
      "antigravity",
      "qwen",
    ]),
    nativeOwnedRuntimes: new Set(["claude"]),
    home,
    env: {},
    applied,
  });
  expect(first.errors).toEqual({});

  // Claude already owned `github`: untouched and NOT recorded in `mcp_applied`.
  expect(applied.ownership("claude", "github")).toBeUndefined();
  expect(JSON.parse(readFileSync(claudeFile, "utf8"))).toEqual(claudeOriginal);

  // Codex got a TOML `[mcp_servers.github]` section while preserving comments & existing server.
  const codexAfter = readFileSync(codexFile, "utf8");
  expect(codexAfter).toContain("# User's own Codex configuration");
  expect(codexAfter).toContain("[mcp_servers.existing_codex]");
  expect(codexAfter).toContain("[mcp_servers.github]");
  expect(codexAfter).toContain('command = "npx"');
  expect(applied.ownership("codex", "github")).toBeDefined();

  // OpenCode got `mcp.github` in OpenCode's native format while keeping `theme` and `mcp.own`.
  const opencodeAfter = JSON.parse(readFileSync(opencodeFile, "utf8"));
  expect(opencodeAfter.theme).toBe("dark");
  expect(opencodeAfter.mcp.own).toEqual({
    type: "local",
    command: ["own-bin"],
  });
  expect(opencodeAfter.mcp.github).toMatchObject({
    type: "local",
    command: ["npx", "-y", "@modelcontextprotocol/server-github"],
    environment: { GITHUB_TOKEN: "ghp_secret_value_1234" },
    enabled: true,
  });

  // Antigravity & Qwen got their native JSON configs.
  const agyFile = join(home, ".gemini", "config", "mcp_config.json");
  expect(
    JSON.parse(readFileSync(agyFile, "utf8")).mcpServers.github,
  ).toMatchObject({
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  });
  const qwenFile = join(home, ".qwen", "settings.json");
  expect(
    JSON.parse(readFileSync(qwenFile, "utf8")).mcpServers.github,
  ).toMatchObject({
    command: "npx",
  });

  // Now uncheck codex and opencode (and even omit claude from wanted):
  // Codex & OpenCode entries written by Yuki are removed cleanly; user's Claude original & other entries stay intact!
  const second = syncServerNative({
    row: server,
    wantedRuntimes: new Set(["antigravity"]),
    nativeOwnedRuntimes: new Set(["claude"]),
    home,
    env: {},
    applied,
  });
  expect(second.errors).toEqual({});
  expect(applied.ownership("codex", "github")).toBeUndefined();
  expect(applied.ownership("opencode", "github")).toBeUndefined();
  expect(applied.ownership("qwen", "github")).toBeUndefined();
  expect(applied.ownership("antigravity", "github")).toBeDefined();

  const codexCleaned = readFileSync(codexFile, "utf8");
  expect(codexCleaned).toContain("# User's own Codex configuration");
  expect(codexCleaned).toContain("[mcp_servers.existing_codex]");
  expect(codexCleaned).not.toContain("[mcp_servers.github]");

  const opencodeCleaned = JSON.parse(readFileSync(opencodeFile, "utf8"));
  expect(opencodeCleaned.theme).toBe("dark");
  expect(opencodeCleaned.mcp.own).toEqual({
    type: "local",
    command: ["own-bin"],
  });
  expect(opencodeCleaned.mcp.github).toBeUndefined();

  // Claude original is STILL completely untouched.
  expect(JSON.parse(readFileSync(claudeFile, "utf8"))).toEqual(claudeOriginal);

  // Removing the server removes remaining Yuki-applied antigravity entry, leaving Claude untouched.
  const removed = removeServerNative({
    serverId: server.id,
    home,
    env: {},
    applied,
  });
  expect(removed.errors).toEqual({});
  expect(
    JSON.parse(readFileSync(agyFile, "utf8")).mcpServers.github,
  ).toBeUndefined();
  expect(JSON.parse(readFileSync(claudeFile, "utf8"))).toEqual(claudeOriginal);
});

it.each(["update", "uncheck", "remove"])(
  "protects same-named user MCP entries after a configuration directory change during %s",
  (action) => {
    const home = mkdtempSync(join(tmpdir(), "yuki-mcp-moved-"));
    dirs.push(home);
    const applied = new McpAppliedStore(makeStore());
    const row = rowOf({});
    const original = join(home, ".claude.json");
    const next = join(home, "another-account");
    const nextFile = join(next, ".claude.json");
    const userConfig = JSON.stringify({
      mcpServers: { github: { command: "user-owned" } },
    });
    const input = {
      row,
      applied,
      home,
      wantedRuntimes: new Set(["claude"]),
      nativeOwnedRuntimes: new Set<string>(),
    };
    expect(syncServerNative({ ...input, env: {} }).errors).toEqual({});
    const before = readFileSync(original, "utf8");
    mkdirSync(next);
    writeFileSync(nextFile, userConfig);
    const env = { CLAUDE_CONFIG_DIR: next };
    const result =
      action === "remove"
        ? removeServerNative({ serverId: row.id, applied, home, env })
        : syncServerNative({
            ...input,
            env,
            wantedRuntimes:
              action === "uncheck" ? new Set() : input.wantedRuntimes,
          });
    expect.soft(result.errors.claude).toBeDefined();
    expect(readFileSync(nextFile, "utf8")).toBe(userConfig);
    expect(readFileSync(original, "utf8")).toBe(before);
    expect(applied.forServer(row.id)).toMatchObject([{ filePath: original }]);
  },
);

it("refuses to overwrite conflicting user entries or corrupted config files", () => {
  const home = mkdtempSync(join(tmpdir(), "yuki-mcp-guard-"));
  dirs.push(home);
  const store = makeStore();
  const applied = new McpAppliedStore(store);

  // Cursor already has a DIFFERENT server named `docs` (not in `mcp_applied`).
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const cursorFile = join(home, ".cursor", "mcp.json");
  const cursorBefore = JSON.stringify(
    { mcpServers: { docs: { command: "user-docs-bin", args: [] } } },
    null,
    2,
  );
  writeFileSync(cursorFile, cursorBefore);

  // Codex has corrupted TOML: must never be overwritten.
  mkdirSync(join(home, ".codex"), { recursive: true });
  const codexFile = join(home, ".codex", "config.toml");
  const brokenToml = '[mcp_servers.broken]\nargs = ["unterminated\n';
  writeFileSync(codexFile, brokenToml);

  const server = rowOf({
    id: "srv-docs",
    name: "docs",
    transport: "http",
    command: null,
    args: [],
    env: {},
    url: "https://docs.example.com/mcp",
    headers: { Authorization: "Bearer tok-12345678" },
  });

  const outcome = syncServerNative({
    row: server,
    wantedRuntimes: new Set(["cursor", "codex", "antigravity", "qwen"]),
    nativeOwnedRuntimes: new Set(),
    home,
    env: {},
    applied,
  });

  // Conflict on Cursor & parse error on Codex reported clearly; neither file modified.
  expect(outcome.errors.cursor).toContain("already exists");
  expect(outcome.errors.codex).toBeDefined();
  expect(readFileSync(cursorFile, "utf8")).toBe(cursorBefore);
  expect(readFileSync(codexFile, "utf8")).toBe(brokenToml);
  expect(applied.ownership("cursor", "docs")).toBeUndefined();
  expect(applied.ownership("codex", "docs")).toBeUndefined();

  // Antigravity (`serverUrl`) and Qwen (`httpUrl`) still succeeded cleanly.
  expect(outcome.errors.antigravity).toBeUndefined();
  expect(outcome.errors.qwen).toBeUndefined();
  expect(
    JSON.parse(
      readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8"),
    ).mcpServers.docs,
  ).toMatchObject({
    serverUrl: "https://docs.example.com/mcp",
    headers: { Authorization: "Bearer tok-12345678" },
  });
  expect(
    JSON.parse(readFileSync(join(home, ".qwen", "settings.json"), "utf8"))
      .mcpServers.docs,
  ).toMatchObject({
    httpUrl: "https://docs.example.com/mcp",
    headers: { Authorization: "Bearer tok-12345678" },
  });
});

it("merges same-name servers across runtimes, folds equivalent cmd wrappers, and records differing configs in others without duplicate rows", () => {
  const home = mkdtempSync(join(tmpdir(), "yuki-mcp-merge-"));
  dirs.push(home);

  // Claude Code & Cursor CLI share the same `postgres-core` launch; Cursor uses Windows `cmd /c` wrapper (equivalent).
  // Codex defines `postgres-core` with a different command/args (substantive diff).
  // Even though Codex is scanned between Claude and Cursor in `NATIVE_MCP_SPECS`, the majority cluster (Claude + Cursor) wins.
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        "postgres-core": {
          command: "npx",
          args: [
            "-y",
            "@modelcontextprotocol/server-postgres",
            "postgresql://db/core",
          ],
        },
        shared: {
          command: "npx",
          args: ["-y", "@scope/tool"],
        },
      },
    }),
  );
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(
    join(home, ".codex", "config.toml"),
    [
      '[mcp_servers."postgres-core"]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-postgres", "postgresql://db/codex-other"]',
      'env = { PGPASSWORD = "codex-secret-value" }',
      "",
      "[mcp_servers.shared]",
      'command = "npx.cmd"',
      'args = ["-y", "@scope/tool"]',
      "",
    ].join("\n"),
  );
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(
    join(home, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "postgres-core": {
          command: "cmd",
          args: [
            "/c",
            "npx",
            "-y",
            "@modelcontextprotocol/server-postgres",
            "postgresql://db/core",
          ],
        },
      },
    }),
  );

  const { servers, unread } = foundServers(home, {});
  expect(unread).toEqual([]);
  // Exactly ONE row for `postgres-core` and ONE row for `shared`.
  expect(servers.map((one) => one.name)).toEqual(["postgres-core", "shared"]);

  const pg = expectPresent(servers.find((one) => one.name === "postgres-core"));
  expect(pg.from.map((place) => place.runtime)).toEqual(["claude", "cursor"]);
  expect(pg.others).toHaveLength(1);
  expect(pg.others[0]).toMatchObject({
    runtime: "codex",
    name: "postgres-core",
    command: "npx",
    args: [
      "-y",
      "@modelcontextprotocol/server-postgres",
      "postgresql://db/codex-other",
    ],
  });

  // `shared` merged Claude (`npx`) and Codex (`npx.cmd`) with no diff.
  const shared = expectPresent(servers.find((one) => one.name === "shared"));
  expect(shared.from.map((place) => place.runtime)).toEqual([
    "claude",
    "codex",
  ]);
  expect(shared.others).toEqual([]);
});
