import { describe, expect, it } from "vitest";
import { leaderOptions } from "@yuki/runtimes";
import { machineOptions, selectMcpServers } from "../src/daemon/permissions";

describe("MCP credential routing", () => {
  const command = { name: "plain", command: "node", args: [] };
  const privateCommand = {
    ...command,
    name: "private",
    env: { KEY: "server" },
  };
  const hub = { name: "hub", type: "http" as const, url: "http://localhost" };
  const catalog = { ...command, name: "catalog" };
  const given = { cwd: "/tmp", mcpServers: [command, privateCommand, hub] };
  const loginOverlay = { PATH: "/bin", KEY: "login" };

  it("keeps caller credentials private on the host build and preserves server overrides", () => {
    const selected = selectMcpServers(given, [catalog, hub], {
      hostBuild: true,
      canBridgeLocalStdio: true,
      loginOverlay,
    });
    expect(selected.given.mcpServers).toEqual([command, hub]);
    expect(selected.local).toEqual([
      { ...privateCommand, env: { PATH: "/bin", KEY: "server" } },
      { ...catalog, env: loginOverlay },
      hub,
    ]);
    expect(selected.direct).toEqual([]);
  });

  it.each([true, false])(
    "on SSH only the machine catalog uses the private socket when available (%s)",
    (canBridgeLocalStdio) => {
      const selected = selectMcpServers(given, [catalog, hub], {
        hostBuild: false,
        canBridgeLocalStdio,
        loginOverlay,
      });
      const servers = [{ ...catalog, env: loginOverlay }, hub];
      expect(selected.given).toEqual(given);
      expect(selected.local).toEqual(canBridgeLocalStdio ? servers : []);
      expect(selected.direct).toEqual(canBridgeLocalStdio ? [] : servers);
    },
  );
});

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
    const selected = selectMcpServers(
      {
        ...antigravityLeader,
        mcpServers: [{ name: "forwarded", command: "node", env: { KEY: "x" } }],
      },
      [bridge],
      { hostBuild: true, canBridgeLocalStdio: true, loginOverlay: {} },
    );
    expect(selected.local).toEqual([]);
    expect(selected.direct).toEqual([]);
    expect(() => machineOptions(selected.given, [bridge])).toThrow(
      "Leader sessions only accept the Yuki host bridge",
    );
    expect(() =>
      machineOptions(antigravityLeader, [
        bridge,
        { name: "extra", command: "node", args: [] },
      ]),
    ).toThrow("Leader sessions only accept the Yuki host bridge");
  });
});
