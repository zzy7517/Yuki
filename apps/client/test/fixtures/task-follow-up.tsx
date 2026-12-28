import { Button, Palette, Screen } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type { MessageView } from "@yuki/client-contracts";
import {
  colorScheme,
  mount,
  signal,
  Storage,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components";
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
    createdAt: seq * 60_000,
    updatedAt: seq * 60_000,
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
  const unread = url.endsWith("/reopen-unread");
  const layout = () => (windowSize().width < 600 ? "phone" : "desktop");
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const cache = createChatCache(expectPresent(host.address()));
  const deferred = url.includes("deferred");
  const runtime =
    ["pi", "grok", "claude", "codex", "vibe"].find((id) =>
      url.includes(`${id}-notes`),
    ) ?? "claude";
  const notes = url.includes("-notes");
  const prompts = url.includes("grok-answer");
  const markdown =
    "## Shared constraints\n\n```text\nKeep existing records.\n```\n\nCheck the result.";
  if (prompts) {
    expectPresent(rows[1]).text = "Prepared the prompts.";
    expectPresent(rows[1]).data = {
      taskRunId: "run2",
      taskReport: true,
      taskRole: "executor",
      runFrom: 0,
      activity: [
        {
          id: "post",
          name: "mcp__yuki__finish_task",
          input: { summary: expectPresent(rows[1]).text },
          status: "completed",
        },
      ],
      process: [
        { type: "text", text: "Checking references." },
        { type: "tool", id: "post" },
        { type: "text", text: markdown },
      ],
    };
  }
  if (url.includes("pi-no-answer")) {
    expectPresent(rows[1]).status = "failed";
    expectPresent(rows[1]).text = "Pi returned no answer after one follow-up.";
    expectPresent(rows[1]).data = {
      taskRunId: "run2",
      code: "pi_no_answer",
      taskRole: "executor",
    };
  }
  if (notes) {
    expectPresent(rows[1]).data.process = [
      { type: "text", text: "Checking the configuration." },
      { type: "tool", id: "call" },
      { type: "text", text: "The check ran." },
      { type: "thinking", text: "Private task detail." },
    ];
  }
  const requests = signal(0);
  const review = url.includes("plugin-review");
  const calls = signal<string[]>([]);
  const offline = url.includes("offline");
  const saved = signal(false);
  async function save() {
    await cache.flush();
    saved.set(true);
  }
  const open = signal(!offline);
  if (offline) {
    void cache.load().then(() => {
      cache.identify("fixture");
      open.set(true);
    });
  } else {
    cache.identify("fixture");
  }
  host.chatCache = () => cache;

  // Model both old pages that shrink on settlement and new pages with a folded process.
  function publish(end: number, working = false, stream?: string) {
    const first = url.includes("reopen")
      ? 6
      : !deferred && end >= 4 && !working
        ? 2
        : 0;
    const messages = rows.slice(first, end);
    if (deferred) {
      messages[1] = {
        ...expectPresent(rows[1]),
        data: {
          ...expectPresent(rows[1]).data,
          processDeferred: true,
          process: notes
            ? [
                { type: "text", text: "Checking the configuration." },
                { type: "tool", id: "call" },
                { type: "text", text: "The check ran." },
                { type: "thinking", text: "" },
              ]
            : expectPresent(rows[1]).data.process,
        },
      };
    }
    if (stream !== undefined) {
      messages[1] = {
        ...expectPresent(rows[1]),
        revision: 2,
        status: "working",
        data: {
          taskRunId: "run2",
          taskReport: true,
          runFrom: 0,
          taskRole: "executor",
        },
      };
    }
    if (working) {
      messages[messages.length - 1] = {
        ...expectPresent(rows[3]),
        status: "working",
        revision: 2,
        text: "",
        data: { taskRunId: "run4" },
      };
    }
    host.state.update((s) => ({
      ...s,
      status: "open",
      ...(review
        ? {
            ops: [
              "conversations.send",
              "plugins.invokeAction",
              "plugins.runSlash",
            ],
          }
        : {}),
      targets: {
        ...(review
          ? {
              plugins: {
                version: 1,
                revisions: {},
                sections: {
                  actions: [
                    {
                      id: "yuki.code-review:run",
                      pluginId: "yuki.code-review",
                      label: "Review",
                      slots: ["diff.toolbar"],
                      slash: "review",
                      scopes: ["task", "workspace", "diff"],
                    },
                  ],
                },
              },
            }
          : {}),
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              { id: "ada", name: "Ada", runtime: prompts ? "grok" : runtime },
            ],
          },
        },
        ...(stream !== undefined
          ? {
              "sessions.session": {
                version: 1,
                revisions: {},
                sections: {
                  transcript: {
                    messages: [
                      {
                        seq: 1,
                        entryId: "brief",
                        message: {
                          role: "user",
                          content: "Internal briefing.",
                        },
                      },
                      {
                        seq: 2,
                        entryId: "opening",
                        message: {
                          role: "assistant",
                          timestamp: 2,
                          content: [
                            { type: "text", text: "Checking references." },
                            {
                              type: "toolCall",
                              name: "mcp__yuki__finish_task",
                              id: "post",
                              arguments: {
                                summary: expectPresent(rows[1]).text,
                              },
                            },
                          ],
                        },
                      },
                      {
                        seq: 3,
                        entryId: "result",
                        message: {
                          role: "toolResult",
                          toolCallId: "post",
                          content: [
                            { type: "text", text: "Private tool result." },
                          ],
                        },
                      },
                    ],
                  },
                  core: {
                    running: true,
                    streaming: {
                      role: "assistant",
                      timestamp: 4,
                      content: [{ type: "text", text: stream }],
                    },
                  },
                },
              },
            }
          : {}),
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
            info: {
              id: chat,
              kind: "group",
              name: "Task",
              readSeq: unread ? 0 : end,
            },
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
  Object.assign(host, {
    async call(...args: Parameters<typeof reply>): Promise<unknown> {
      if (args[1] === "read") {
        await Storage.setItem("read", JSON.stringify(args[2]));
      }
      await Promise.resolve();
      return reply(...args);
    },
  });
  function reply(target: string, op: string, args?: unknown): unknown {
    if (review && (op === "send" || op === "runSlash")) {
      calls.update((log) => [
        ...log,
        `${target}.${op} ${JSON.stringify(args)}`,
      ]);
    }
    if (review && op === "runSlash") {
      return { ok: true, kind: "notice" };
    }
    if (target === "conversations" && op === "history") {
      const { beforeSeq, aroundMessageId, limit, includeProcess } = args as {
        beforeSeq: number;
        aroundMessageId?: string;
        limit?: number;
        includeProcess?: boolean;
      };
      if (includeProcess === true && aroundMessageId === "m2" && limit === 1) {
        requests.set(requests() + 1);
        const full = expectPresent(rows[1]);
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
        };
      }
      return {
        conversationId: chat,
        messages: rows.slice(beforeSeq - 3, beforeSeq - 1),
        hasMore: beforeSeq > 3,
      };
    }
    return undefined;
  }
  if (url.includes("reopen")) {
    // Four individually valid pages can exceed the disk preview budget together.
    for (const message of rows) {
      if (message.author !== "agent") {
        continue;
      }
      const activity = Array.from({ length: 64 }, (_, i) => ({
        id: String(i),
        name: "inspect",
        status: "completed",
        output: "x".repeat(4000),
      }));
      message.data.activity = activity;
      message.data.process = [
        ...activity.map(({ id }) => ({ type: "tool", id })),
        ...(message.data.taskReport
          ? [{ type: "text", text: "Closing." }]
          : []),
      ];
    }
  }
  if (prompts) {
    publish(2, false, "");
  } else if (unread) {
    publish(7); // Only the user's follow-up fits in the live page.
  } else if (!offline) {
    publish(url.includes("reopen") ? 8 : 2);
  }
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={() => palette(colorScheme())}>
        <Screen.Provider value={layout}>
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              <If when={prompts}>
                <Button
                  label="Stream"
                  onPress={() => {
                    publish(2, false, markdown);
                  }}
                />
                <Button
                  label="Settle"
                  onPress={() => {
                    publish(2);
                  }}
                />
              </If>
              <Button
                label="Ask"
                onPress={() => {
                  publish(4, true);
                }}
              />
              <Button
                label="Finish"
                onPress={() => {
                  publish(4);
                }}
              />
              <Button
                label="Next"
                onPress={() => {
                  publish(6);
                }}
              />
              <Button
                label="Report"
                onPress={() => {
                  publish(8);
                }}
              />
              <Button
                label={saved() ? "Saved" : "Save"}
                onPress={() => void save()}
              />
              <Button
                label="Switch"
                onPress={() => {
                  open.set(!open());
                }}
              />
            </View>
            <If when={review}>
              <Text>{calls().join("\n")}</Text>
            </If>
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
