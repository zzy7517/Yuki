import type { OperationResults } from "@yuki/client-contracts";
import type { createHost } from "../../src/services/host";

type Call = ReturnType<typeof createHost>["call"];
type Script = (...args: Parameters<Call>) => Promise<unknown>;

/** Fixture replies cross the same untyped boundary as a wire reply. The caller may also name a plugin's result. */
export function scriptedCall(script: Script): Call;
export function scriptedCall(script: Script): Script {
  return script;
}

type Handlers = {
  [Target in keyof OperationResults]?: {
    [Action in keyof OperationResults[Target]]?: (
      input: unknown,
    ) =>
      | OperationResults[Target][Action]
      | Promise<OperationResults[Target][Action]>;
  };
};

/** For fixtures with a fixed operation list, check each reply and reject any unexpected call. */
export function fixtureCalls(handlers: Handlers): Call {
  const routes = new Map<string, (input: unknown) => unknown>();
  for (const [target, actions] of Object.entries(handlers)) {
    for (const [action, answer] of Object.entries(actions)) {
      routes.set(`${target}.${action}`, answer);
    }
  }
  return scriptedCall(async (target, action, args) => {
    const key = `${target}.${action}`;
    const answer = routes.get(key);
    if (!answer) {
      throw new Error(`Unexpected host call: ${key}`);
    }
    return answer(args);
  });
}
