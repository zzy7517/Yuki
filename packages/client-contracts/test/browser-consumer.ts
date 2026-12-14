import type {
  AgentMessage,
  HelloFrame,
  OperationCall,
  ServerFrame,
  SessionViewBtwThread,
  SessionViewSubagent,
} from "@eta/client-contracts";
import type { CallFrame } from "@eta/client-wire-proto";
import { OPERATION_ACTIONS, stateSection } from "@eta/client-contracts";
import { encodeFrame, stateDiff } from "@eta/client-wire-proto";

const create: OperationCall<"tasks"> = {
  op: "call",
  target: "tasks",
  action: "create",
  args: { tasks: [{ title: "port the wire", assignee: "claude" }] },
};
const transport: CallFrame = create;
JSON.stringify(transport);
const hello: HelloFrame = {
  type: "hello",
  ops: [],
  mounted: [
    {
      name: "git",
      source: "bundled",
      descriptor: { name: "git", title: "Git", slot: "panel" },
    },
  ],
  state: {},
};
const frame: ServerFrame = hello;
encodeFrame(frame);
hello.mounted[0]?.descriptor?.slot satisfies string | undefined;
OPERATION_ACTIONS.sessions satisfies readonly string[];
const state = {
  sections: { core: { session: "s1", running: false } },
  revisions: { core: "1" },
};
stateSection(state, "core")?.session satisfies string | undefined;
stateDiff(undefined, state);
const btw: SessionViewBtwThread = {
  id: "t",
  kind: "tangent",
  exchanges: [],
  saveState: "not-saved",
};
const subagent: SessionViewSubagent = { id: "a", status: "done", turns: 2 };
JSON.stringify([btw, subagent]);
const bad: OperationCall<"tasks"> = {
  op: "call",
  target: "tasks",
  action: "create",
  // @ts-expect-error A task of a batch is its title and its executor.
  args: { tasks: [{ assignee: "claude" }] },
};
const runtime: OperationCall<"tasks"> = {
  op: "call",
  target: "tasks",
  action: "create",
  // @ts-expect-error Runtime pools do not belong in client create requests.
  args: { tasks: [{ title: "t", assignee: "a", subagents: { dispose() {} } }] },
};
const message: AgentMessage = {
  role: "toolResult",
  toolCallId: "c",
  toolName: "x",
  content: [],
  isError: false,
  timestamp: 0,
  // @ts-expect-error Tool details must be data, not callbacks.
  details: { run() {} },
};
void [bad, runtime, message];

const provider: import("@eta/client-contracts").ProviderCall = {
  op: "call",
  target: "providers",
  action: "save",
  args: {
    revision: "r1",
    provider: {
      id: "local",
      baseUrl: "http://localhost",
      models: [{ id: "model" }],
    },
  },
};
JSON.stringify(provider);
