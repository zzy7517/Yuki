import { describe, expect, it } from "vitest";
import { leaderOptions } from "@yuki/runtimes";
import { machineOptions } from "../src/daemon/permissions";

describe("remote Leader machineOptions", () => {
  it("enforces the single yuki bridge on Antigravity Leader launches", () => {
    const antigravityLeader = {
      cwd: "/tmp/home",
      ...leaderOptions(
        "antigravity",
        {
          disallowedTools: "no deny channel",
          userConfiguration: "no exclusion",
          mcpServerCredentials: "no headers",
        },
        false,
      ),
    };
    const bridge = {
      name: "yuki",
      command: process.execPath,
      args: ["remote.cjs", "mcp", "--bridge", "b-1"],
    };
    expect(machineOptions(antigravityLeader, [bridge]).mcpServers).toEqual([
      bridge,
    ]);
    expect(() =>
      machineOptions(antigravityLeader, [
        bridge,
        { name: "extra", command: "node", args: [] },
      ]),
    ).toThrow("Leader sessions only accept the Yuki host bridge");
    expect(() =>
      machineOptions(
        {
          ...antigravityLeader,
          mcpServers: [{ name: "forwarded", command: "node", args: [] }],
        },
        [bridge],
      ),
    ).toThrow("Leader sessions only accept the Yuki host bridge");
  });
});
