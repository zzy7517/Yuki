/*
 * What may be a Leader: one judgement for the host's refusal at open and for the rows and agents
 * a page picks a Leader from. It reads what a runtime declares; what an installed CLI adds to
 * that is the host's to say when the session opens.
 */
import { describe, expect, it } from "vitest";
import {
  filterLeaderMcpServers,
  isLeaderAllowedMcpServer,
  isLeaderLaunch,
  leaderOptions,
  leaderRefusal,
  YUKI_BROWSER_MCP_NAME,
  YUKI_COMPUTER_MCP_NAME,
  YUKI_MCP_BRIDGE_NAME,
} from "../src/leader";

/** What blocks a Leader session, per runtime: the option `leaderOptions` cannot do without. */
const blocking = [
  ["claude", "launchArgs"],
  ["claude", "disallowedTools"],
  ["claude", "mcpServers"],
  ["claude", "userConfiguration"],
  ["codex", "launchArgs"],
  ["codex", "disallowedTools"],
  ["codex", "mcpServers"],
  ["codex", "env"],
  ["antigravity", "mcpServers"],
  ["antigravity", "env"],
] as const;

describe("what may be a Leader", () => {
  it("opens Claude Code, Codex, and Antigravity as a Leader, and no other runtime", () => {
    expect(leaderRefusal("claude", undefined)).toBeUndefined();
    expect(leaderRefusal("claude", {})).toBeUndefined();
    expect(leaderRefusal("codex", {})).toBeUndefined();
    expect(leaderRefusal("antigravity", undefined)).toBeUndefined();
    expect(
      leaderRefusal("antigravity", {
        disallowedTools: "agy CLI ACP exposes no verified tool-denial channel",
        userConfiguration:
          "antigravity has no verified separation of user configuration from its native login",
        mcpServerCredentials:
          "antigravity stores MCP headers in plain text in its conversation database",
      }),
    ).toBeUndefined();
    // Mistral Vibe: vibe-acp takes no launch argument, so nothing confines it to the host's tools.
    expect(
      leaderRefusal("vibe", {
        launchArgs: "vibe-acp takes no launch arguments",
      }),
    ).toBe(
      "Leader restrictions unavailable on vibe: vibe-acp takes no launch arguments",
    );
    // One that declares nothing still cannot: only Claude Code, Codex, and Antigravity open as one.
    expect(leaderRefusal("pi", {})).toBe(
      "Leader restrictions unavailable on pi. Choose Claude Code, Codex, or Antigravity.",
    );
    expect(leaderRefusal("acp.mine", undefined)).toBe(
      "Leader restrictions unavailable on acp.mine. Choose Claude Code, Codex, or Antigravity.",
    );
  });

  it.each(blocking)(
    "does not open %s as a Leader without %s",
    (runtime, key) => {
      const refusal = leaderRefusal(runtime, { [key]: "this one is refused" });
      expect(refusal).toBe(
        `Leader restrictions unavailable on ${runtime}: this one is refused`,
      );
    },
  );

  it.each([
    ["codex", "userConfiguration"],
    ["claude", "env"],
    ["antigravity", "disallowedTools"],
    ["antigravity", "userConfiguration"],
    ["antigravity", "launchArgs"],
    ["antigravity", "mcpServerCredentials"],
  ] as const)("is not kept from %s by a refusal of %s", (runtime, key) => {
    // Codex keeps its configuration (its own switches close it); Claude Code needs no env;
    // Antigravity opens with soft prompt guidance and a credential-free stdio bridge.
    expect(
      leaderRefusal(runtime, { [key]: "this one is refused" }),
    ).toBeUndefined();
  });

  it("marks Antigravity Leader launches via env without Claude or Codex flags", () => {
    const options = leaderOptions(
      "antigravity",
      {
        disallowedTools: "no deny channel",
        userConfiguration: "no exclusion",
        mcpServerCredentials: "no headers",
      },
      false,
    );
    expect(options).toEqual({ env: { YUKI_LEADER: "1" } });
    expect(isLeaderLaunch({ cwd: "/tmp", ...options })).toBe(true);
    expect(isLeaderLaunch({ cwd: "/tmp" })).toBe(false);
  });

  it("names the first of what is lacking in a fixed order", () => {
    expect(
      leaderRefusal("claude", {
        userConfiguration: "the third",
        mcpServers: "the second",
        launchArgs: "the first",
        disallowedTools: "between",
      }),
    ).toBe("Leader restrictions unavailable on claude: the first");
    expect(
      leaderRefusal("codex", {
        env: "the later",
        disallowedTools: "the earlier",
      }),
    ).toBe("Leader restrictions unavailable on codex: the earlier");
  });

  // The row a page draws and the host's refusal at open are one judgement: whichever one a
  // person meets first says the same of the runtime.
  it("is what the host refuses a Leader session with", () => {
    const cases: readonly (readonly [
      string,
      Record<string, string> | undefined,
    ])[] = [
      ["claude", undefined],
      ["codex", {}],
      ["antigravity", { disallowedTools: "no deny channel" }],
      ["vibe", { launchArgs: "vibe-acp takes no launch arguments" }],
      ["pi", {}],
      ...blocking.map(
        ([runtime, key]) => [runtime, { [key]: "refused" }] as const,
      ),
    ];
    for (const [runtime, refused] of cases) {
      const refusal = leaderRefusal(runtime, refused);
      if (refusal === undefined) {
        expect(() =>
          leaderOptions(runtime, refused ?? {}, false),
        ).not.toThrow();
        continue;
      }
      expect(() => leaderOptions(runtime, refused ?? {}, false)).toThrow(
        refusal,
      );
    }
  });

  it("forbids yuki-browser, yuki-computer and all non-yuki MCP servers on Leader sessions", () => {
    expect(YUKI_MCP_BRIDGE_NAME).toBe("yuki");
    expect(YUKI_BROWSER_MCP_NAME).toBe("yuki-browser");
    expect(YUKI_COMPUTER_MCP_NAME).toBe("yuki-computer");
    expect(isLeaderAllowedMcpServer(YUKI_MCP_BRIDGE_NAME)).toBe(true);
    expect(isLeaderAllowedMcpServer(YUKI_BROWSER_MCP_NAME)).toBe(false);
    expect(isLeaderAllowedMcpServer(YUKI_COMPUTER_MCP_NAME)).toBe(false);
    expect(isLeaderAllowedMcpServer("yuki-mcp")).toBe(false);

    const filtered = filterLeaderMcpServers([
      { name: YUKI_MCP_BRIDGE_NAME },
      { name: YUKI_BROWSER_MCP_NAME },
      { name: YUKI_COMPUTER_MCP_NAME },
      { name: "yuki-mcp" },
      { name: "custom-server" },
    ]);
    expect(filtered).toEqual([{ name: YUKI_MCP_BRIDGE_NAME }]);

    const claudeLeader = leaderOptions("claude", {}, false);
    expect(claudeLeader.disallowedTools).toContain(
      `mcp__${YUKI_BROWSER_MCP_NAME}`,
    );
    expect(claudeLeader.disallowedTools).toContain(
      `mcp__${YUKI_COMPUTER_MCP_NAME}`,
    );
    expect(claudeLeader.launchArgs).toEqual(
      expect.arrayContaining([
        "--allowedTools",
        `mcp__${YUKI_MCP_BRIDGE_NAME}`,
      ]),
    );
  });
});
