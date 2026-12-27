import {
  type AgentMessage,
  type HelloFrame,
  type OperationCall,
  type ServerFrame,
  type SessionViewSubagent,
  OPERATION_ACTIONS,
} from "@yuki/client-contracts";
import {
  type CallFrame,
  PROTOCOL_VERSION,
  encodeFrame,
  stateDiff,
} from "@yuki/client-wire-proto";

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
  protocolVersion: PROTOCOL_VERSION,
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
state.sections.core.session satisfies string;
stateDiff(undefined, state);
const subagent: SessionViewSubagent = { id: "a", status: "done", turns: 2 };
JSON.stringify([subagent]);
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

// Removed operations cannot be sent by a same-protocol client.
type Target = import("@yuki/client-contracts").OperationTarget;
export const noProviderTarget: Extract<"providers", Target> extends never
  ? true
  : false = true;
