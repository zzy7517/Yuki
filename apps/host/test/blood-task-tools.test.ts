import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { serveMcpTools } from "@botiverse/oar/mcp";
import { bridgeLocalTools, relayLocalTools } from "@yuki/mcp-bridge";
import { expect, it } from "vitest";

it("rebinding a task MCP shim fails unanswered calls without replaying them on the next Host", async () => {
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const calls: string[] = [];
  const close: (() => Promise<void>)[] = [];
  const bind = async (owner: string): Promise<string> => {
    const served = await serveMcpTools({
      name: "yuki",
      tools: [
        {
          name: "post",
          description: "Record a post",
          inputSchema: { type: "object", properties: {} },
          handler: async () => {
            calls.push(owner);
            if (owner === "first") {
              entered.resolve();
              await complete.promise;
            }
            return owner;
          },
        },
      ],
    });
    try {
      const bridge = await bridgeLocalTools(served, () => undefined);
      close.push(bridge.close);
      return bridge.endpoint;
    } catch (error) {
      await served.close();
      throw error;
    }
  };
  try {
    const first = await bind("first");
    const second = await bind("second");
    const relay = await relayLocalTools(first);
    close.push(relay.close);
    const socket = createConnection(relay.args[1] ?? "");
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const post = (id: number): void => {
      const message = {
        jsonrpc: "2.0",
        method: "tools/call",
        id,
        params: { name: "post", arguments: {} },
      };
      socket.write(`${JSON.stringify(message)}\n`);
    };
    try {
      post(1);
      await entered.promise;
      relay.rebind(second);
      complete.resolve();
      const rejection = await lines.next();
      const failed: unknown = JSON.parse(String(rejection.value));
      expect(failed).toMatchObject({ id: 1, error: { code: -32_000 } });
      post(2);
      const response = await lines.next();
      const reply: unknown = JSON.parse(String(response.value));
      expect(reply).toMatchObject({
        id: 2,
        result: { content: [{ text: "second" }] },
      });
      expect(calls).toEqual(["first", "second"]);
    } finally {
      socket.destroy();
    }
  } finally {
    complete.resolve();
    for (const finish of close.toReversed()) {
      await finish();
    }
  }
});
