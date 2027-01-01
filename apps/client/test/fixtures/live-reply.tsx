import { bloubSeed } from "../../src/components/bloub/catalog";
import { Button, Label, Palette } from "../../src/ui";
import type {
  AgentMessage,
  MemberView,
  MessageView,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { colorScheme, mount, signal, UrlScheme, View, windowSize } from "nsh";
import { palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { Message } from "../../src/pages/chat/message";
import { createHost, Host } from "../../src/services/host";

/** How Ada's reply stands: at work, or over in one of the ways a run ends. */
type Ending = "working" | "done" | "plain" | "stopped" | "failed";

const at = Date.UTC(2026, 10, 21, 9, 30);
const thought = "Look at the provider config.";
const note = "I'll check config.json first.";
const answer = "The baseUrl is missing /v1.";
const plain = "Nothing to look up: the answer is 42.";
/** What the turn before the reply's said, and what the reply says once its own turn has begun. */
const earlier = "Here is what I found: baseUrl lacks /v1.";
const own = "The key is set in the environment.";

function row(seq: number, message: Record<string, unknown>): ViewMessageRow {
  return {
    entryId: `e${seq}`,
    seq,
    at: at + seq,
    message: { timestamp: at + seq, ...message } as unknown as AgentMessage,
  };
}

/** The run's opening: the briefing, a thought, words and a call. */
const opened = [
  row(1, { role: "user", content: "Why does the model return 401?" }),
  row(2, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: thought },
      { type: "text", text: note },
      {
        type: "toolCall",
        id: "t1",
        name: "read",
        arguments: { path: "config.json" },
      },
    ],
  }),
  row(3, {
    role: "toolResult",
    toolCallId: "t1",
    content: [{ type: "text", text: "baseUrl: https://example.invalid" }],
    isError: false,
  }),
];

/** The session at work, through to its answer, with nothing inserted. */
const working = [
  ...opened,
  row(4, { role: "assistant", content: [{ type: "text", text: answer }] }),
];

/**
 * The same run after an insert: the steps before it are one process, and what the run does
 * next — a thought, a call, then the answer — is another.
 */
const steered = [
  ...opened,
  row(4, { role: "user", content: "Also check the key." }),
  row(5, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Check the key next." },
      {
        type: "toolCall",
        id: "t2",
        name: "read",
        arguments: { path: ".env" },
      },
    ],
  }),
  row(6, {
    role: "toolResult",
    toolCallId: "t2",
    content: [{ type: "text", text: "KEY=present" }],
    isError: false,
  }),
  row(7, { role: "assistant", content: [{ type: "text", text: answer }] }),
];

/** An insert before the run has taken a step. */
const early = [
  row(1, { role: "user", content: "Why does the model return 401?" }),
  row(2, { role: "user", content: "Hold on." }),
];

/** Two inserts, each cutting the process where it arrived. */
const twice = [
  ...opened,
  row(4, { role: "user", content: "Also check the key." }),
  row(5, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Check the key next." },
      {
        type: "toolCall",
        id: "t2",
        name: "read",
        arguments: { path: ".env" },
      },
    ],
  }),
  row(6, {
    role: "toolResult",
    toolCallId: "t2",
    content: [{ type: "text", text: "KEY=present" }],
    isError: false,
  }),
  row(7, { role: "user", content: "And the timeout." }),
  row(8, {
    role: "assistant",
    content: [{ type: "thinking", thinking: "The timeout is 30s." }],
  }),
];

/**
 * The session between two runs: the turn before the reply's, whole, and nothing of the reply's.
 * The host says a reply is working before the runtime has taken its briefing, and says where the
 * run starts in the session only once it has, so this is what the page holds of a reply whose run
 * has not begun.
 */
const previousRun = [
  row(1, { role: "user", content: "Why does the model return 401?" }),
  row(2, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: thought },
      { type: "text", text: note },
      {
        type: "toolCall",
        id: "t1",
        name: "read",
        arguments: { path: "config.json" },
      },
    ],
  }),
  row(3, {
    role: "toolResult",
    toolCallId: "t1",
    content: [{ type: "text", text: "baseUrl: https://example.invalid" }],
    isError: false,
  }),
  row(4, { role: "assistant", content: [{ type: "text", text: earlier }] }),
];

/** The reply's run has begun: its briefing and its first words follow the turn before. */
const startedRun = [
  ...previousRun,
  row(5, { role: "user", content: "And the key?" }),
  row(6, { role: "assistant", content: [{ type: "text", text: own }] }),
];

/** The reply's run has begun and its briefing is in the session; its words are still streaming. */
const begunRun = [
  ...previousRun,
  row(5, { role: "user", content: "And the key?" }),
];

/** The message the view's stream holds: newer than every row committed. */
const streamOf = (text: string): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: at + 10,
  }) as AgentMessage;

/** A session with a tool still running (no toolResult yet). */
const runningTool = [
  row(1, { role: "user", content: "Check config.json" }),
  row(2, {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "t-run",
        name: "read",
        arguments: { path: "config.json" },
      },
    ],
  }),
];

/** A session with a plan tool, 3 reads, and 2 commands (1 failed). */
const planAndTools = [
  row(1, { role: "user", content: "Audit and verify" }),
  row(2, {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "p1",
        name: "TodoWrite",
        arguments: {
          todos: [
            { content: "Inspect config", status: "completed" },
            { content: "Run test suite", status: "in_progress" },
          ],
        },
      },
      { type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts" } },
      { type: "toolCall", id: "r2", name: "read", arguments: { path: "b.ts" } },
      { type: "toolCall", id: "r3", name: "read", arguments: { path: "c.ts" } },
      {
        type: "toolCall",
        id: "c1",
        name: "bash",
        arguments: { command: "pnpm lint" },
      },
      {
        type: "toolCall",
        id: "c2",
        name: "bash",
        arguments: { command: "pnpm test" },
      },
    ],
  }),
  row(3, {
    role: "toolResult",
    toolCallId: "p1",
    content: [{ type: "text", text: "ok" }],
    isError: false,
  }),
  row(4, {
    role: "toolResult",
    toolCallId: "r1",
    content: [{ type: "text", text: "a" }],
    isError: false,
  }),
  row(5, {
    role: "toolResult",
    toolCallId: "r2",
    content: [{ type: "text", text: "b" }],
    isError: false,
  }),
  row(6, {
    role: "toolResult",
    toolCallId: "r3",
    content: [{ type: "text", text: "c" }],
    isError: false,
  }),
  row(7, {
    role: "toolResult",
    toolCallId: "c1",
    content: [{ type: "text", text: "ok" }],
    isError: false,
  }),
  row(8, {
    role: "toolResult",
    toolCallId: "c2",
    content: [{ type: "text", text: "boom" }],
    isError: true,
  }),
  row(9, { role: "assistant", content: [{ type: "text", text: answer }] }),
];

/** A reply that calls nothing: its words alone. */
const plainRun = [
  row(1, { role: "user", content: "What is six times seven?" }),
  row(2, { role: "assistant", content: [{ type: "text", text: plain }] }),
];

/** A reply that just started: no steps and no words yet. */
const waitingRun = [
  row(1, { role: "user", content: "Why does the model return 401?" }),
];

/** The first step has landed, with the answer streaming beneath it. */
const firstStepRun = [
  row(1, { role: "user", content: "Why does the model return 401?" }),
  row(2, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: thought },
      { type: "text", text: plain },
    ],
  }),
];

const activity = [
  {
    id: "t1",
    name: "read",
    input: { path: "config.json" },
    output: "baseUrl",
    status: "completed",
  },
];

/** What the host keeps on the row once the run is over, per ending: it is saved after the run's last row. */
function saved(ending: Ending): Partial<MessageView> {
  return { updatedAt: at + 100, ...kept(ending) };
}

function kept(ending: Ending): Partial<MessageView> {
  const process = [
    { type: "thinking", text: thought },
    { type: "text", text: note },
    { type: "tool", id: "t1" },
  ];
  if (ending === "plain") {
    return {
      status: "done",
      text: plain,
      data: { process: [{ type: "text", text: plain }] },
    };
  }
  if (ending === "stopped") {
    return { status: "stopped", text: "", data: { activity, process } };
  }
  if (ending === "failed") {
    return {
      status: "failed",
      text: "Provider said 500.",
      data: { activity, process, code: "run_failed" },
    };
  }
  return {
    status: "done",
    text: answer,
    data: {
      activity,
      process: [...process, { type: "steer" }, { type: "text", text: answer }],
    },
  };
}

const tool2 = {
  id: "t2",
  name: "read",
  input: { path: ".env" },
  output: "KEY=present",
  status: "completed" as const,
};

/** What the row keeps once a steered run ends: the insert stays where it cut. */
function steeredKept(): Partial<MessageView> {
  return {
    status: "done",
    text: answer,
    data: {
      activity: [...activity, tool2],
      process: [
        { type: "thinking", text: thought },
        { type: "text", text: note },
        { type: "tool", id: "t1" },
        { type: "steer" },
        { type: "thinking", text: "Check the key next." },
        { type: "tool", id: "t2" },
      ],
    },
  };
}

function twiceKept(): Partial<MessageView> {
  return {
    status: "done",
    text: answer,
    data: {
      activity: [...activity, tool2],
      process: [
        { type: "thinking", text: thought },
        { type: "text", text: note },
        { type: "tool", id: "t1" },
        { type: "steer" },
        { type: "thinking", text: "Check the key next." },
        { type: "tool", id: "t2" },
        { type: "steer" },
        { type: "thinking", text: "The timeout is 30s." },
      ],
    },
  };
}

function earlyKept(): Partial<MessageView> {
  return {
    status: "done",
    text: answer,
    data: {
      process: [{ type: "steer" }, { type: "thinking", text: thought }],
    },
  };
}

function planAndToolsKept(): Partial<MessageView> {
  return {
    status: "done",
    text: answer,
    data: {
      activity: [
        {
          id: "p1",
          name: "TodoWrite",
          input: {
            todos: [
              { content: "Inspect config", status: "completed" },
              { content: "Run test suite", status: "in_progress" },
            ],
          },
          output: "ok",
          status: "completed",
        },
        {
          id: "r1",
          name: "read",
          input: { path: "a.ts" },
          output: "a",
          status: "completed",
        },
        {
          id: "r2",
          name: "read",
          input: { path: "b.ts" },
          output: "b",
          status: "completed",
        },
        {
          id: "r3",
          name: "read",
          input: { path: "c.ts" },
          output: "c",
          status: "completed",
        },
        {
          id: "c1",
          name: "bash",
          input: { command: "pnpm lint" },
          output: "ok",
          status: "completed",
        },
        {
          id: "c2",
          name: "bash",
          input: { command: "pnpm test" },
          output: "boom",
          status: "failed",
        },
      ],
      process: [
        { type: "tool", id: "p1" },
        { type: "tool", id: "r1" },
        { type: "tool", id: "r2" },
        { type: "tool", id: "r3" },
        { type: "tool", id: "c1" },
        { type: "tool", id: "c2" },
      ],
    },
  };
}

const sentAt = Date.UTC(2026, 10, 21, 9, 41);

function insertMessage(id: string, text: string, seq: number): MessageView {
  return {
    id,
    conversationId: "group",
    seq,
    kind: "message",
    author: "user",
    agentId: null,
    text,
    thinking: "",
    status: "done",
    revision: 1,
    mentions: ["ada"],
    rootMessageId: "user-1",
    replyToId: null,
    data: { into: "user-1", joined: ["ada"], woke: [] },
    createdAt: sentAt + seq,
    updatedAt: sentAt + seq,
  };
}

function Fixture() {
  const host = createHost();
  const snapshotRuntime = UrlScheme.url()?.split("/snapshot/")[1];
  const partial = signal("The baseUrl");
  const pi = UrlScheme.url()?.includes("pi-task");
  host.address.set({ origin: "http://example.invalid" });
  const stopCalls = signal<string[]>([]);
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    if (target === "conversations" && action === "stop") {
      stopCalls.update((log) => [
        ...log,
        `${target}.${action} ${JSON.stringify(args)}`,
      ]);
      return { stopped: [] } as T;
    }
    return undefined as T;
  };
  const ending = signal<Ending>("working");
  const sessionMode = signal<
    | "working"
    | "steered"
    | "early"
    | "twice"
    | "runningTool"
    | "planAndTools"
    | "plain"
    | "waiting"
    | "firstStep"
    | "previous"
    | "begun"
    | "started"
  >("working");
  /** Whether the reply waits for its turn instead of being at work. */
  const queued = signal(false);
  /** Where the row says its run starts in the session; nothing until the host has said. */
  const runFrom = signal<number | undefined>(
    snapshotRuntime === undefined ? 0 : undefined,
  );
  /** What the view's stream holds; nothing once the run's words are rows. */
  const stream = signal<AgentMessage | undefined>(undefined);
  const retried = signal(0);
  const inserts = signal<MessageView[]>([]);
  /** Rows the run wrote after the fixture's own. */
  const later = signal<ViewMessageRow[]>([]);
  const reloaded = signal(false);
  const baseRows = () => {
    switch (sessionMode()) {
      case "steered":
        return steered;
      case "early":
        return early;
      case "twice":
        return twice;
      case "runningTool":
        return UrlScheme.url()?.includes("running-note") === true
          ? opened.slice(0, 2)
          : runningTool;
      case "planAndTools":
        return planAndTools;
      case "plain":
        return plainRun;
      case "waiting":
        return waitingRun;
      case "firstStep":
        return firstStepRun;
      case "previous":
        return previousRun;
      case "begun":
        return begunRun;
      case "started":
        return startedRun;
      default:
        return working;
    }
  };
  const sessionTarget = () => ({
    version: 1,
    revisions: {},
    sections: {
      transcript: {
        messages: [...baseRows(), ...later()],
      },
      core: {
        session: "s-ada",
        running: true,
        ...(stream() === undefined ? {} : { streaming: stream() }),
      },
    },
  });
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            {
              id: "ada",
              name: "Ada",
              avatarSeed:
                UrlScheme.url()?.includes("bloub") === true
                  ? bloubSeed({
                      material: "plush",
                      shape: "cloud",
                      color: "blue",
                      expression: "natural",
                    })
                  : null,
              runtime: snapshotRuntime ?? (pi === true ? "pi" : "claude"),
            },
          ],
        },
      },
      "sessions.s-ada": sessionTarget(),
    },
  }));
  const atWork = () => ending() === "working";
  const item = (): MessageView => ({
    id: "ada-1",
    conversationId: "group",
    seq: 2,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: snapshotRuntime === undefined ? "" : partial(),
    thinking: "",
    status: queued() && atWork() ? "queued" : "working",
    revision: 1,
    mentions: [],
    rootMessageId: "user-1",
    replyToId: "user-1",
    data:
      runFrom() === undefined
        ? {}
        : {
            runFrom: runFrom(),
            ...(pi === true ? { taskRunId: "pi-run" } : {}),
          },
    createdAt: at,
    updatedAt: at,
    ...(atWork()
      ? {}
      : sessionMode() === "steered"
        ? steeredKept()
        : sessionMode() === "twice"
          ? twiceKept()
          : sessionMode() === "early"
            ? earlyKept()
            : sessionMode() === "planAndTools"
              ? planAndToolsKept()
              : saved(ending())),
  });
  const prompt = (): MessageView => ({
    id: "user-1",
    conversationId: "group",
    seq: 1,
    kind: "message",
    author: "user",
    agentId: null,
    text: "Why does the model return 401?",
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: at,
    updatedAt: at,
  });
  const members = (): MemberView[] => [
    {
      agentId: "ada",
      sessionId: reloaded() ? null : "s-ada",
      lastSeq: 1,
      status: !atWork() ? "idle" : queued() ? "queued" : "working",
      ...(atWork() ? { activeReplyId: "ada-1" } : {}),
    },
  ];
  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View>
          {/* The controls stay above the reply. A second process makes the reply taller than the
           * viewport these tests open, and a button below it would no longer be pressable. */}
          <If when={snapshotRuntime !== undefined}>
            <Button
              label="More text"
              onPress={() => {
                partial.set(answer);
              }}
            />
          </If>
          <Button
            label="Start waiting"
            onPress={() => {
              sessionMode.set("waiting");
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="First step"
            onPress={() => {
              sessionMode.set("firstStep");
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <View style={{ flexDirection: "row" }}>
            <Button
              label="Running tool"
              onPress={() => {
                sessionMode.set("runningTool");
                host.state.update((state) => ({
                  ...state,
                  targets: {
                    ...state.targets,
                    "sessions.s-ada": sessionTarget(),
                  },
                }));
              }}
            />
            <Button
              label="Plan and tools"
              onPress={() => {
                sessionMode.set("planAndTools");
                host.state.update((state) => ({
                  ...state,
                  targets: {
                    ...state.targets,
                    "sessions.s-ada": sessionTarget(),
                  },
                }));
              }}
            />
          </View>
          <Button
            label="Complete tool"
            onPress={() => {
              sessionMode.set("working");
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Write without tools"
            onPress={() => {
              sessionMode.set("plain");
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Insert arrived"
            onPress={() => {
              sessionMode.set("steered");
              inserts.set([insertMessage("ins-1", "Also check the key.", 3)]);
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Insert early"
            onPress={() => {
              sessionMode.set("early");
              inserts.set([insertMessage("ins-early", "Hold on.", 2)]);
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Insert again"
            onPress={() => {
              sessionMode.set("twice");
              inserts.set([
                insertMessage("ins-1", "Also check the key.", 3),
                insertMessage("ins-2", "And the timeout.", 4),
              ]);
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Write more"
            // The run writes on a moment later, while the reader has the panel open.
            onPress={() => {
              setTimeout(() => {
                later.set([
                  row(6, {
                    role: "assistant",
                    content: [{ type: "text", text: "Checking the key next." }],
                  }),
                ]);
                host.state.update((state) => ({
                  ...state,
                  targets: {
                    ...state.targets,
                    "sessions.s-ada": sessionTarget(),
                  },
                }));
              }, 500);
            }}
          />
          <Button
            label="Not started"
            // The host has said the reply is working, and nothing else: the runtime has not
            // taken the briefing, so the row does not say where the run starts.
            onPress={() => {
              sessionMode.set("previous");
              runFrom.set(undefined);
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Run begins"
            // The runtime has taken the briefing: the row says where the run starts, and the
            // session holds the run's first words.
            onPress={() => {
              sessionMode.set("started");
              runFrom.set(4);
              stream.set(undefined);
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Behind the view"
            // The row is ahead of the session's view: it says where the run starts, while the
            // view is still the turn before's, its last words streaming.
            onPress={() => {
              sessionMode.set("previous");
              runFrom.set(4);
              stream.set(streamOf(earlier));
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="View catches up"
            // The view is from after the run began: its briefing is in, and the stream is the
            // run's own.
            onPress={() => {
              sessionMode.set("begun");
              runFrom.set(4);
              stream.set(streamOf(own));
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  "sessions.s-ada": sessionTarget(),
                },
              }));
            }}
          />
          <Button
            label="Queue"
            onPress={() => {
              queued.set(true);
            }}
          />
          <Button
            label="Finish"
            onPress={() => {
              ending.set(sessionMode() === "plain" ? "plain" : "done");
            }}
          />
          <Button
            label="End stopped"
            onPress={() => {
              ending.set("stopped");
            }}
          />
          <Button
            label="End failed"
            onPress={() => {
              ending.set("failed");
            }}
          />
          <Button
            label="Reload"
            onPress={() => {
              // A page opened afresh: the row as saved, no session in view.
              reloaded.set(true);
              host.state.update((state) => {
                const targets = { ...state.targets };
                delete targets["sessions.s-ada"];
                return { ...state, targets };
              });
            }}
          />
          <Message
            item={prompt()}
            additions={[]}
            canInsert={false}
            onInsert={() => {}}
            phone={windowSize().width < 600}
            members={members()}
            onWidgetDraft={() => {}}
            onTask={() => {}}
            onReadDraft={() => {}}
            registerAction={() => () => {}}
          />
          <Message
            item={item()}
            additions={[]}
            inserts={inserts()}
            canInsert={false}
            onInsert={() => {}}
            phone={windowSize().width < 600}
            members={members()}
            onWidgetDraft={() => {}}
            onTask={() => {}}
            onRetry={() => {
              retried.update((n) => n + 1);
            }}
            onReadDraft={() => {}}
            registerAction={() => () => {}}
          />
          <View testID="below-message">
            <Label>{`Retried: ${retried()}`}</Label>
          </View>
          <If when={stopCalls().length}>
            <Label>{stopCalls().join("\n")}</Label>
          </If>
          <NotificationHost />
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}
mount(Fixture);
