/*
 * What is read out of the runtimes' own configuration files where a file is not whole: one cut
 * off part-way, as a disk that filled or a process that died while saving it leaves it; one that
 * is not what its name says it is; one that cannot be read at all. What was read before the
 * trouble is listed, the file is said to be unread, and the reading ends there.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { foundServers, toml } from "../src/mcp/found";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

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
    (message) => problems.push(message),
  );
  expect(doc).toEqual({
    mcp_servers: {
      whole: { command: "uvx" },
      cut: { command: "npx" },
    },
  });
  expect(problems).toEqual(["the file ends where a value was expected"]);
  expect(Date.now() - started).toBeLessThan(5_000);
});

it("a file that is there and cannot be read to the end is said, and what was read of it before that is listed", () => {
  const home = mkdtempSync(join(tmpdir(), "yuki-mcp-home-"));
  dirs.push(home);
  // Codex's, cut off part-way: the server written before that is still listed.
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
  // Gemini's, not JSON any more.
  const gemini = join(home, ".gemini", "settings.json");
  mkdirSync(join(home, ".gemini"));
  writeFileSync(gemini, '{"mcpServers": {"linear": {"command": "npx"');
  // Cursor's, which cannot be read at all: a directory where the file should be.
  const cursor = join(home, ".cursor", "mcp.json");
  mkdirSync(cursor, { recursive: true });
  // Vibe's is as it should be: nothing is said of it. Nor of the files that are not there.
  const vibe = join(home, ".vibe", "config.toml");
  mkdirSync(join(home, ".vibe"));
  writeFileSync(
    vibe,
    '[[mcp_servers]]\nname = "notes"\ncommand = "notes-mcp"\n',
  );
  // `cut` had its command read and not its arguments, which is another server: it is not
  // listed. `whole`, written before the trouble, is.
  const { servers, unread } = foundServers(home, {});
  expect(servers.map((one) => one.name)).toEqual(["whole", "notes"]);
  expect(unread).toEqual([
    { runtime: "codex", file: codex },
    { runtime: "cursor", file: cursor },
    { runtime: "antigravity", file: gemini },
  ]);
  // Vibe's too, later: cut off in its second server, the first is still listed.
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
