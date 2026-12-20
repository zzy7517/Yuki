/*
 * What may be a Leader: one judgement for the host's refusal at open and for the rows and agents
 * a page picks a Leader from. It reads what a runtime declares; what an installed CLI adds to
 * that is the host's to say when the session opens.
 */
import { describe, expect, it } from "vitest";
import { leaderOptions, leaderRefusal } from "../src/leader";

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
] as const;

describe("what may be a Leader", () => {
  it("opens Claude Code and Codex as a Leader, and no other runtime", () => {
    expect(leaderRefusal("claude", undefined)).toBeUndefined();
    expect(leaderRefusal("claude", {})).toBeUndefined();
    expect(leaderRefusal("codex", {})).toBeUndefined();
    // Mistral Vibe: vibe-acp takes no launch argument, so nothing confines it to the host's tools.
    expect(
      leaderRefusal("vibe", {
        launchArgs: "vibe-acp takes no launch arguments",
      }),
    ).toBe(
      "Leader restrictions unavailable on vibe: vibe-acp takes no launch arguments",
    );
    // One that declares nothing still cannot: only those two open with restrictions.
    expect(leaderRefusal("pi", {})).toBe(
      "Leader restrictions unavailable on pi. Choose Claude Code or Codex.",
    );
    expect(leaderRefusal("acp.mine", undefined)).toBe(
      "Leader restrictions unavailable on acp.mine. Choose Claude Code or Codex.",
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
  ] as const)("is not kept from %s by a refusal of %s", (runtime, key) => {
    // Codex keeps its configuration (its own switches close it); Claude Code needs no env.
    expect(
      leaderRefusal(runtime, { [key]: "this one is refused" }),
    ).toBeUndefined();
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
});
