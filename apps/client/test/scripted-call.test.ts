import { expect, test } from "nsh/test";
import { fixtureCalls } from "./fixtures/scripted-call";

test("a scripted host routes known calls with their arguments and declared result", async () => {
  const sent: unknown[] = [];
  const call = fixtureCalls({
    agents: {
      runtimes: (input) => {
        sent.push(input);
        return { runtimes: [], ids: ["claude"] };
      },
    },
  });
  const input = { ids: true, machineId: "dev" };
  const result = await call("agents", "runtimes", input);
  expect(sent).toEqual([input]);
  expect(result.ids).toEqual(["claude"]);
  expect(result.runtimes).toEqual([]);
});

test("an unscripted host operation fails with its full name", async () => {
  const call = fixtureCalls({ agents: { runtimes: () => ({ runtimes: [] }) } });
  await expect(call("agents", "setDefault", { agentId: null })).rejects.toThrow(
    "Unexpected host call: agents.setDefault",
  );
});
