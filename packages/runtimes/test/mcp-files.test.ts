import { join } from "node:path";
import { AGENT_RUNTIMES } from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  RUNTIME_MCP_CONFIG_SPECS,
  RUNTIME_MCP_SCAN_ORDER,
  runtimeMcpFiles,
} from "../src/mcp-files";

describe("runtime MCP configuration file registry", () => {
  it("explicitly declares MCP config paths (or []) for every runtime in AGENT_RUNTIMES without drift", () => {
    expect(Object.keys(RUNTIME_MCP_CONFIG_SPECS).sort()).toEqual(
      [...AGENT_RUNTIMES].sort(),
    );
    expect([...RUNTIME_MCP_SCAN_ORDER].sort()).toEqual(
      [...AGENT_RUNTIMES].sort(),
    );
    expect(new Set(RUNTIME_MCP_SCAN_ORDER).size).toBe(AGENT_RUNTIMES.length);
  });

  it("resolves default paths and respects environment overrides across POSIX and win32", () => {
    const home = "/tmp/fake-home";
    const defaults = runtimeMcpFiles(home, {}, "linux");
    expect(defaults).toEqual([
      {
        runtime: "claude",
        path: join(home, ".claude.json"),
        shape: "claude",
      },
      {
        runtime: "codex",
        path: join(home, ".codex", "config.toml"),
        shape: "codex",
      },
      {
        runtime: "cursor",
        path: join(home, ".cursor", "mcp.json"),
        shape: "claude",
      },
      {
        runtime: "pi",
        path: join(home, ".pi", "agent", "mcp.json"),
        shape: "claude",
      },
      {
        runtime: "opencode",
        path: join(home, ".config", "opencode", "opencode.json"),
        shape: "opencode",
      },
      {
        runtime: "opencode",
        path: join(home, ".config", "opencode", "opencode.jsonc"),
        shape: "opencode",
      },
      {
        runtime: "antigravity",
        path: join(home, ".gemini", "settings.json"),
        shape: "gemini",
      },
      {
        runtime: "antigravity",
        path: join(home, ".gemini", "config", "mcp_config.json"),
        shape: "claude",
      },
      {
        runtime: "qwen",
        path: join(home, ".qwen", "settings.json"),
        shape: "claude",
      },
      {
        runtime: "vibe",
        path: join(home, ".vibe", "config.toml"),
        shape: "vibe",
      },
    ]);

    // Case-insensitive env lookup on win32 vs case-sensitive on POSIX.
    const win32Files = runtimeMcpFiles(
      home,
      {
        claude_config_dir: "/custom/claude",
        codex_home: "/custom/codex",
        pi_coding_agent_dir: "/custom/pi",
        xdg_config_home: "/custom/xdg",
      },
      "win32",
    );
    expect(win32Files.find((f) => f.runtime === "claude")?.path).toBe(
      join("/custom/claude", ".claude.json"),
    );
    expect(win32Files.find((f) => f.runtime === "codex")?.path).toBe(
      join("/custom/codex", "config.toml"),
    );
    expect(win32Files.find((f) => f.runtime === "pi")?.path).toBe(
      join("/custom/pi", "mcp.json"),
    );
    expect(win32Files.find((f) => f.runtime === "opencode")?.path).toBe(
      join("/custom/xdg", "opencode", "opencode.json"),
    );

    const posixFiles = runtimeMcpFiles(
      home,
      { codex_home: "/custom/codex" },
      "linux",
    );
    expect(posixFiles.find((f) => f.runtime === "codex")?.path).toBe(
      join(home, ".codex", "config.toml"),
    );
  });
});
