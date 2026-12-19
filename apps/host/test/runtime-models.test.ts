/*
 * One runtime's models on an SSH machine can arrive while another's listModels
 * is still being asked there. The page reads `info`; `infos` is every runtime.
 */
import type { Inventory } from "@yuki/remote/protocol";
import { describe, expect, it } from "vitest";
import type { RemoteProgram } from "../src/ssh/remote";
import { RemoteRuntimes } from "../src/ssh/runtimes";

function inventory(id: string): Inventory {
  return {
    id,
    brand: { name: id, icon: null },
    execution: "process",
    placement: { kind: "agent" },
    installation: {
      kind: "available",
      via: "executable",
      command: id,
    },
    has: {
      listModels: true,
      authStatus: false,
      install: false,
      login: false,
    },
  } as unknown as Inventory;
}

describe("an SSH machine's runtimes", () => {
  it("answers one runtime while another's listModels is still going", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const program = {
      hello: { runtimes: ["claude", "codex"] },
      on: () => () => undefined,
      onEnd: () => () => undefined,
      notify: () => undefined,
      request: async (method: string, params: { runtimeId?: string }) => {
        const id = params.runtimeId ?? "";
        if (method === "runtime.inventory") {
          return inventory(id);
        }
        if (method === "runtime.models") {
          if (id === "codex") {
            await gate;
          }
          return {
            kind: "ok",
            models: [
              {
                id: id === "claude" ? "opus" : "gpt",
                displayName: id === "claude" ? "Opus" : "GPT",
                default: true,
              },
            ],
          };
        }
        throw new Error(method);
      },
    } as unknown as RemoteProgram;
    const remote = new RemoteRuntimes("lab", { warn: () => undefined });
    remote.joinedBy(program);
    let infosDone = false;
    const all = remote.infos().then(() => {
      infosDone = true;
    });
    const fast = await remote.info("claude");
    expect(fast.models.map((model) => model.id)).toEqual(["opus"]);
    await Promise.resolve();
    expect(infosDone).toBe(false);
    release();
    await all;
    expect(infosDone).toBe(true);
    expect(
      (await remote.info("codex")).models.map((model) => model.id),
    ).toEqual(["gpt"]);
  });
});
