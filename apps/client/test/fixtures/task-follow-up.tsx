import type { MessageView } from "@yuki/client-contracts";
import {
  colorScheme,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Button, Palette, palette, Screen } from "../../src/components";
import { Conversation } from "../../src/pages/chat/conversation";
import { createChatCache } from "../../src/services/chat-cache";
import { createHost, Host } from "../../src/services/host";

const chat = "execution";
function row(seq: number, text: string, report = false): MessageView {
  const agent = seq % 2 === 0;
  return {
    id: `m${seq}`,
    conversationId: chat,
    seq,
    kind: "message",
    author: agent ? "agent" : "user",
    agentId: agent ? "ada" : null,
    text,
    thinking: "",
    status: "done",
    revision: 3,
    mentions: [],
    rootMessageId: agent ? `m${seq - 1}` : null,
    replyToId: agent ? `m${seq - 1}` : null,
    createdAt: seq * 60000,
    updatedAt: seq * 60000,
    data: agent
      ? {
          taskRole: "executor",
          taskRunId: `run${seq}`,
          ...(report ? { taskReport: true } : {}),
          activity: [
            { id: "call", name: "inspect", input: {}, status: "completed" },
          ],
          process: [
            { type: "tool", id: "call" },
            ...(report ? [{ type: "text", text: "Closing." }] : []),
          ],
        }
      : { woke: ["ada"], joined: [] },
  };
}
const rows = [
  row(1, "Check the configuration."),
  row(2, "Ready. No configuration is needed.", true),
  row(3, "Did you test?"),
  row(4, "Yes."),
  row(5, "What changed?"),
  row(6, "Only tests."),
  row(7, "Report again."),
  row(8, "Updated.", true),
];

function Fixture() {
  const url = UrlScheme.url() ?? "";
  const layout = () => (windowSize().width < 600 ? "phone" : "desktop");
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const cache = createChatCache(host.address()!);
  const deferred = url.includes("deferred");
  const pi = url.includes("pi-notes");
  if (url.includes("pi-no-answer")) {
    rows[1]!.status = "failed";
    rows[1]!.text = "Pi returned no answer after one follow-up.";
    rows[1]!.data = {
      taskRunId: "run2",
      code: "pi_no_answer",
      taskRole: "executor",
    };
  }
  if (pi)
    rows[1]!.data.process = [
      { type: "text", text: "Checking the configuration." },
      { type: "tool", id: "call" },
      { type: "text", text: "The check ran." },
      { type: "thinking", text: "Private task detail." },
    ];
  const requests = signal(0);
  const offline = url.includes("offline");
  const saved = signal(false);
  const open = signal(!offline);
  if (offline) {
    void cache.load().then(() => {
      cache.identify("fixture");
      open.set(true);
    });
  } else cache.identify("fixture");
  host.chatCache = () => cache;

  // Model both old pages that shrink on settlement and new pages with a folded process.
  function publish(end: number, working = false) {
    const first = url.includes("reopen")
      ? 6
      : !deferred && end >= 4 && !working
        ? 2
        : 0;
    const messages = rows.slice(first, end);
    if (deferred)
      messages[1] = {
        ...rows[1]!,
        data: {
          ...rows[1]!.data,
          processDeferred: true,
          process: pi
            ? [
                { type: "text", text: "Checking the configuration." },
                { type: "tool", id: "call" },
                { type: "text", text: "The check ran." },
                { type: "thinking", text: "" },
              ]
            : [{ type: "tool", id: "call" }],
        },
      };
    if (working)
      messages[messages.length - 1] = {
        ...rows[3]!,
        status: "working",
        revision: 2,
        text: "",
        data: { taskRunId: "run4" },
      };
    host.state.update((s) => ({
      ...s,
      status: "open",
      targets: {
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [{ id: "ada", name: "Ada", runtime: pi ? "pi" : "claude" }],
          },
        },
        ...(url.includes("subagents")
          ? {
              "sessions.session": {
                version: 1,
                revisions: {},
                sections: {
                  nativeChildren: [
                    {
                      id: "child",
                      name: "Check references",
                      background: true,
                      model: "sonnet",
                      status: end === 2 ? "running" : "completed",
                      output: end === 2 ? "Checking" : "Reviewed 8 files",
                    },
                  ],
                },
              },
            }
          : {}),
        "conversations.execution": {
          version: 1,
          revisions: {},
          sections: {
            info: { id: chat, kind: "group", name: "Task", readSeq: end },
            members: [
              {
                agentId: "ada",
                sessionId: "session",
                status: working ? "working" : "idle",
              },
            ],
            timeline: { messages, hasMore: first > 0, held: [] },
          },
        },
      },
    }));
  }
  host.call = async <T,>(
    target: string,
    op: string,
    args?: unknown,
  ): Promise<T> => {
    if (target === "conversations" && op === "history") {
      const { beforeSeq, aroundMessageId, limit, includeProcess } = args as {
        beforeSeq: number;
        aroundMessageId?: string;
        limit?: number;
        includeProcess?: boolean;
      };
      if (includeProcess && aroundMessageId === "m2" && limit === 1) {
        requests.set(requests() + 1);
        const full = rows[1]!;
        return {
          conversationId: chat,
          hasMore: true,
          messages: [
            {
              ...full,
              revision:
                url.includes("stale") && requests() === 1 ? 2 : full.revision,
              data: {
                ...full.data,
                activity: [
                  {
                    id: "call",
                    name: "inspect",
                    input: {},
                    status: "completed",
                    output: "Configuration verified.",
                  },
                ],
              },
            },
          ],
        } as T;
      }
      return {
        conversationId: chat,
        messages: rows.slice(beforeSeq - 3, beforeSeq - 1),
        hasMore: beforeSeq > 3,
      } as T;
    }
    return undefined as T;
  };
  if (url.includes("reopen")) {
    // Four individually valid pages can exceed the disk preview budget together.
    for (const message of rows) {
      if (message.author !== "agent") continue;
      const activity = Array.from({ length: 64 }, (_, i) => ({
        id: String(i),
        name: "inspect",
        status: "completed",
        output: "x".repeat(4000),
      }));
      message.data.activity = activity;
      message.data.process = activity.map(({ id }) => ({ type: "tool", id }));
    }
  }
  if (!offline) publish(url.includes("reopen") ? 8 : 2);
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={() => palette(colorScheme())}>
        <Screen.Provider value={layout}>
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              <Button label="Ask" onPress={() => publish(4, true)} />
              <Button label="Finish" onPress={() => publish(4)} />
              <Button label="Next" onPress={() => publish(6)} />
              <Button label="Report" onPress={() => publish(8)} />
              <Button
                label={saved() ? "Saved" : "Save"}
                onPress={() => void cache.flush().then(() => saved.set(true))}
              />
              <Button label="Switch" onPress={() => open.set(!open())} />
            </View>
            <If when={deferred}>
              <Text>{`Process requests: ${requests()}`}</Text>
            </If>
            <If when={open()}>
              <Conversation
                id={chat}
                layout={layout()}
                access={{ kind: "task", writable: true }}
                onTask={() => {}}
                onRelatedTask={() => {}}
                onAccessLost={() => {}}
                onCloseTask={() => {}}
              />
            </If>
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}
mount(Fixture);
