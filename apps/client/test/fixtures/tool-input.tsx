import { Button, Palette } from "../../src/ui";
import type {
  AgentMessage,
  MessageView,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { colorScheme, mount, signal, View, windowSize } from "nsh";
import { palette } from "../../src/components";
import { MemberRun } from "../../src/pages/chat/run/member-run";
import { RunPanel } from "../../src/pages/chat/run/run-panel";
import { createHost, Host } from "../../src/services/host";

const at = Date.UTC(2026, 10, 21, 9, 30);

function row(seq: number, message: Record<string, unknown>): ViewMessageRow {
  return {
    entryId: `e${seq}`,
    seq,
    at: at + seq * 1000,
    message: {
      timestamp: at + seq * 1000,
      ...message,
    } as unknown as AgentMessage,
  };
}

/** A run's session: a call with an object input, a shell call given its command line as a string. */
const rows = [
  row(1, { role: "user", content: "Publish the notes." }),
  row(2, {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "t1",
        name: "publish_artifact",
        arguments: { path: ".notes", title: "Notes", spa: false },
      },
    ],
  }),
  row(3, {
    role: "toolResult",
    toolCallId: "t1",
    content: [{ type: "text", text: "Published as artifact a1, version 2." }],
    isError: false,
  }),
  row(4, {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "t2",
        name: "bash",
        arguments: "ls -la | grep notes",
      },
    ],
  }),
  row(5, {
    role: "toolResult",
    toolCallId: "t2",
    details: { exitCode: 0 },
    content: [{ type: "text", text: "notes.md" }],
    isError: false,
  }),
  row(6, {
    role: "assistant",
    content: [{ type: "text", text: "Published." }],
  }),
];

const reply: MessageView = {
  id: "answer",
  conversationId: "task-chat",
  seq: 2,
  kind: "message",
  author: "agent",
  agentId: "bo",
  text: "Published.",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: "request",
  replyToId: "request",
  data: { runFrom: 0, taskRunId: "run-1" },
  createdAt: at,
  updatedAt: at + 6000,
};

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "bo", name: "Bo" }] },
      },
      "sessions.s-task": {
        version: 1,
        revisions: {},
        sections: {
          transcript: { messages: rows },
          core: { session: "s-task", running: false },
        },
      },
    },
  }));
  const open = signal(false);
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View>
          <Button
            label="View process"
            onPress={() => {
              open.set(true);
            }}
          />
          <If when={open()}>
            <RunPanel
              title="Bo"
              phone={layout() === "phone"}
              onClose={() => {
                open.set(false);
              }}
            >
              <MemberRun
                session="s-task"
                agentId="bo"
                reply={reply}
                phone={layout() === "phone"}
                onClose={() => {
                  open.set(false);
                }}
              />
            </RunPanel>
          </If>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}
mount(Fixture);
