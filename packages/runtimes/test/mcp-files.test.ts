import { join } from "node:path";
import { AGENT_RUNTIMES } from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  NATIVE_MCP_SPECS,
  nativeMcpFiles,
  primaryMcpFile,
} from "../src/native-library";

/** Built-in runtimes without a user-level native MCP configuration file. */
const RUNTIMES_WITHOUT_NATIVE_MCP = new Set(["bottega", "dsh", "muse"]);

describe("nativeMcpFiles", () => {
  it("Explicitly classifies every built-in AGENT_RUNTIMES identifier in NATIVE_MCP_SPECS", () => {
    const covered = new Set(NATIVE_MCP_SPECS.map((spec) => spec.runtime));
    for (const runtime of AGENT_RUNTIMES) {
      const hasSpec = covered.has(runtime);
      const explicitlyExcluded = RUNTIMES_WITHOUT_NATIVE_MCP.has(runtime);
      expect(
        hasSpec !== explicitlyExcluded,
        `runtime "${runtime}" must appear in NATIVE_MCP_SPECS xor RUNTIMES_WITHOUT_NATIVE_MCP`,
      ).toBe(true);
    }
  });

  it("Resolves environment overrides and primary files deterministically", () => {
    const home = "/Users/alice";
    const files = nativeMcpFiles(home, {
      CLAUDE_CONFIG_DIR: "/custom/claude",
      CODEX_HOME: "/custom/codex",
      OPENCODE_CONFIG_DIR: "/custom/opencode",
      OAR_PI_AGENT_DIR: "/custom/pi",
      QWEN_HOME: "/custom/qwen",
      VIBE_HOME: "/custom/vibe",
    });

    expect(
      primaryMcpFile("claude", home, { CLAUDE_CONFIG_DIR: "/custom/claude" })
        ?.path,
    ).toBe(join("/custom/claude", ".claude.json"));
    expect(
      primaryMcpFile("codex", home, { CODEX_HOME: "/custom/codex" })?.path,
    ).toBe(join("/custom/codex", "config.toml"));
    expect(
      files
        .filter((f) => f.runtime === "opencode")
        .map((f) => ({ path: f.path, primary: f.primary })),
    ).toEqual([
      { path: join("/custom/opencode", "opencode.json"), primary: true },
      { path: join("/custom/opencode", "opencode.jsonc"), primary: false },
    ]);
  });
});
