import type { HostTool } from "@yuki/runtimes";
import type { ServedMcpTools } from "./fixtures/oar-free-testing";
import { expect, it, vi } from "vitest";
import { SessionToolServers } from "../src/tasks/session-tools";

const draft: HostTool = {
  name: "draft_task",
  inputSchema: { type: "object", properties: {} },
  handler: () => "built-in",
};

it("catches a tier edit during MCP startup and unsubscribes before close settles", async () => {
  const opening = Promise.withResolvers<ServedMcpTools>();
  const closing = Promise.withResolvers<void>();
  let prompt = "first";
  const setTools = vi.fn<ServedMcpTools["setTools"]>();
  const servers = new SessionToolServers(
    () => ({ tiers: ["simple"], prompt }),
    () => opening.promise,
  );
  const pending = servers.serve({
    tools: [draft],
    extra: { tools: [{ ...draft, handler: () => "plugin" }] },
    roundBudget: undefined,
    worker: false,
    artifacts: false,
  });
  prompt = "second";
  servers.refresh();
  expect(setTools).not.toHaveBeenCalled();
  opening.resolve({
    server: { type: "http", name: "test", url: "http://127.0.0.1/" },
    setTools,
    close: () => closing.promise,
  });
  const server = await pending;
  expect(setTools).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({
      handler: draft.handler,
      inputSchema: expect.objectContaining({
        properties: expect.objectContaining({
          tier: expect.objectContaining({
            description: expect.stringContaining("second"),
          }),
        }),
      }),
    }),
  ]);
  servers.refresh();
  expect(setTools).toHaveBeenCalledTimes(2);
  const closed = server.close();
  servers.refresh();
  expect(setTools).toHaveBeenCalledTimes(2);
  closing.resolve();
  await closed;
});
