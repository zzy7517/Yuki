import { expect, it } from "vitest";
import {
  bridgeLocalMcpServers,
  type LocalMcpServerConfig,
} from "../src/local-bridge";

const warn = (message: string): void => {
  throw new Error(message);
};

it("keeps a plain command's cwd and stdio tag only in the named map", async () => {
  const script: LocalMcpServerConfig = {
    type: "stdio",
    command: "tools",
    cwd: "project",
    args: ["serve"],
    env: {},
  };
  const http: LocalMcpServerConfig = {
    type: "http",
    url: "http://127.0.0.1",
    origin: "serveMcpTools",
    headers: {},
  };
  const list = await bridgeLocalMcpServers(
    [
      { name: "script", ...script },
      { name: "http", ...http },
    ],
    warn,
  );
  const map = await bridgeLocalMcpServers({ script, http }, warn);
  try {
    expect(list.servers).toEqual([
      { name: "script", command: "tools", args: ["serve"] },
      { name: "http", type: "http", url: http.url, origin: "serveMcpTools" },
    ]);
    expect(map.servers).toEqual({
      script: {
        type: "stdio",
        command: "tools",
        args: ["serve"],
        cwd: "project",
      },
      http: { type: "http", url: http.url, origin: "serveMcpTools" },
    });
  } finally {
    await Promise.all([list.close(), map.close()]);
  }
});
