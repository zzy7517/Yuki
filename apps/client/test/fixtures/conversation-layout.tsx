import { scriptedCall } from "./scripted-call";
import { type Layout, Button } from "../../src/ui";
import type {
  ConversationSummary,
  MessageView,
  SshHostView,
  TimelineSection,
} from "@yuki/client-contracts";

import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import {
  ChatColumn,
  defaultChatWidth,
} from "../../src/pages/tasks/reading-column";
import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Website redesign",
  archived: false,
  stewardId: "Ada",
  participants: [
    { agentId: "Ada", sessionId: null, lastSeq: 0, status: "idle" },
  ],
  lastSeq: 2,
  readSeq: 2,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const message = (
  seq: number,
  author: MessageView["author"],
  text: string,
): MessageView => ({
  id: `m${seq}`,
  conversationId: "group",
  seq,
  kind: "message",
  author,
  status: "done",
  revision: 1,
  agentId: author === "agent" ? "Ada" : null,
  text,
  thinking: "",
  rootMessageId: null,
  replyToId: null,
  mentions: [],
  createdAt: 0,
  updatedAt: 0,
  data: {},
});

/** Ada answering "ping", "Queued words" waiting for her, and its reply row. */
function heldTimeline(delivered: boolean): TimelineSection {
  const waiting: MessageView = {
    ...message(3, "user", "Queued words"),
    data: delivered ? { woke: ["Ada"] } : { held: true, woke: ["Ada"] },
  };
  const reply: MessageView = {
    ...message(4, "agent", ""),
    status: "queued",
    rootMessageId: waiting.id,
    replyToId: waiting.id,
  };
  const working: MessageView = {
    ...message(2, "agent", ""),
    status: delivered ? "done" : "working",
    text: delivered ? "Pong." : "",
    rootMessageId: "m1",
    replyToId: "m1",
  };
  return delivered
    ? {
        messages: [message(1, "user", "ping"), working, waiting, reply],
        hasMore: false,
        held: [],
      }
    : {
        messages: [message(1, "user", "ping"), working, reply],
        hasMore: false,
        held: [waiting],
      };
}

const captainSummary: ConversationSummary = {
  ...summary,
  id: "captain",
  kind: "captain",
  name: "Captain",
  stewardId: null,
  participants: [
    {
      agentId: "Captain",
      sessionId: null,
      lastSeq: 0,
      status: "working",
      activeReplyId: "r2",
    },
  ],
};

function captainReviewTimeline(): TimelineSection {
  const review: MessageView = {
    ...message(
      1,
      "system",
      '<captain-review>\n1. [task_stalled] Task #7 stalled\n{"taskNumber":7}\n</captain-review>',
    ),
    id: "r1",
    conversationId: "captain",
    data: { captainReview: { reviewIds: ["rev-1"] } },
  };
  const reply: MessageView = {
    ...message(2, "agent", ""),
    id: "r2",
    conversationId: "captain",
    agentId: "Captain",
    status: "working",
    replyToId: "r1",
    rootMessageId: "r1",
  };
  return { messages: [review, reply], hasMore: false, held: [] };
}

/**
 * The conversation page in one of its states, picked by the opening URL:
 * yuki://fixture/loading (no timeline yet), /empty, /short, /offline (a phone
 * that lost the host before any message arrived), /held (Ada busy, one message
 * waiting for her, with the reply the host queued for it; "Deliver" hands it
 * to her lane as the host does), /captain-review (Captain replying to a
 * Supervisor review card, ready for inline Insert).
 */
function Fixture() {
  const host = createHost();
  const lastSend = signal("");
  const scenario = UrlScheme.url()?.replace("yuki://fixture/", "") ?? "";
  const conversationId = scenario === "captain-review" ? "captain" : "group";
  const timeline: TimelineSection | undefined =
    scenario === "outline" || scenario === "no-outline"
      ? {
          messages: Array.from({ length: 80 }, (_, i) =>
            message(i + 1, i % 2 ? "agent" : "user", `Message ${i + 1}`),
          ),
          hasMore: false,
          held: [],
        }
      : scenario === "empty"
        ? { messages: [], hasMore: false, held: [] }
        : scenario === "short" || scenario === "machine-link"
          ? {
              messages: [
                message(1, "user", "ping"),
                message(2, "agent", "Pong."),
              ],
              hasMore: false,
              held: [],
            }
          : scenario === "held"
            ? heldTimeline(false)
            : scenario === "captain-review"
              ? captainReviewTimeline()
              : undefined;
  // "machine-link": the conversation's project is on an SSH host whose link is being brought
  // back after a drop, said over the transcript.
  const relay = {
    id: "s-relay",
    machineId: "m-relay",
    name: "relay",
    host: "relay",
    port: 22,
    username: "",
    identityFile: "",
    proxyCommand: "",
    jumpHost: "",
    configHost: null,
    source: "manual",
    home: null,
    os: null,
    lastTest: null,
    createdAt: 0,
    updatedAt: 0,
    connection: {
      status: "reconnecting",
      stage: null,
      failure: null,
      // It stood before it dropped: the host keeps what the machine said of itself.
      remote: {
        version: "340eace",
        nodeVersion: "v24.22.3",
        platform: "linux",
        arch: "x64",
        libc: "glibc",
      },
      attempts: 3,
      at: 0,
    },
  } as SshHostView;
  host.state.update((s) => ({
    ...s,
    status: scenario === "offline" ? "reconnecting" : "open",
    ops: [
      ...s.ops,
      "artifacts.list",
      ...(scenario === "machine-link" ? ["sshHosts.add"] : []),
    ],
    targets: {
      ...s.targets,
      artifacts: { sections: { list: [] }, revisions: {}, version: 0 },
      ...(scenario === "machine-link"
        ? {
            projects: {
              sections: {
                list: [
                  { id: "project", name: "Website", machineId: "m-relay" },
                ],
              },
              revisions: {},
              version: 0,
            },
            sshHosts: {
              sections: { list: [relay] },
              revisions: {},
              version: 0,
            },
          }
        : {}),
      inbox: {
        sections: {
          list:
            scenario === "pending"
              ? [
                  {
                    id: "q1",
                    sessionId: "s1",
                    questionId: "q1",
                    agentId: "Ada",
                    conversationId: "group",
                    replyId: null,
                    prompt: "Continue?",
                    options: [],
                    multi: false,
                    status: "pending",
                    answer: null,
                    revision: 1,
                    createdAt: 0,
                    updatedAt: 0,
                  },
                ]
              : [],
        },
        revisions: {},
        version: 0,
      },
      conversations: {
        sections: { list: [summary, captainSummary] },
        revisions: {},
        version: 0,
      },
      ...(timeline
        ? {
            [`conversations.${conversationId}`]: {
              sections: { timeline },
              revisions: {},
              version: 0,
            },
          }
        : {}),
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  // "loading-churn": the timeline never comes while an unrelated target keeps changing, the
  // way a busy host churns other state at a page that is waiting for its own.
  if (scenario === "loading-churn") {
    let tick = 0;
    setInterval(() => {
      tick += 1;
      host.state.update((s) => ({
        ...s,
        targets: {
          ...s.targets,
          noise: { sections: { n: tick }, revisions: {}, version: tick },
        },
      }));
    }, 1000);
  }
  const deliver = () => {
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        "conversations.group": {
          sections: { timeline: heldTimeline(true) },
          revisions: {},
          version: 0,
        },
      },
    }));
  };
  // Inline insert (`conversations.send` with `into`), answered as the host does:
  // writes the user row with `data.into` into the timeline so it renders under the anchor.
  async function replyToHost(
    _target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    if (action !== "send") {
      return undefined;
    }
    const payload = (args ?? {}) as {
      conversationId?: string;
      text?: string;
      into?: string;
      mode?: "queue" | "steer";
      mentions?: string[];
      clientId?: string;
    };
    const id = payload.conversationId ?? conversationId;
    const mentions = payload.mentions ?? [];
    lastSend.set(JSON.stringify({ into: payload.into, mode: payload.mode }));
    const steered: MessageView = {
      ...message(99, "user", payload.text ?? ""),
      id: payload.clientId ?? "sent-insert",
      conversationId: id,
      createdAt: Date.UTC(2026, 10, 24, 9, 5),
      updatedAt: Date.UTC(2026, 10, 24, 9, 5),
      data: {
        woke: [],
        joined: mentions,
        ...(payload.into === undefined ? {} : { into: payload.into }),
      },
    };
    host.state.update((s) => {
      const current = s.targets[`conversations.${id}`]?.sections?.timeline as
        | TimelineSection
        | undefined;
      if (!current) {
        return s;
      }
      return {
        ...s,
        targets: {
          ...s.targets,
          [`conversations.${id}`]: {
            sections: {
              timeline: {
                ...current,
                messages: [...current.messages, steered],
              },
            },
            revisions: {},
            version: 0,
          },
        },
      };
    });
    return {
      message: steered,
      replies: [],
      joined: mentions,
      nobody: false,
    };
  }
  host.call = scriptedCall(replyToHost);
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <If when={scenario === "held"}>
          <Button label="Deliver" onPress={deliver} />
        </If>
        <ChatColumn.Provider
          value={() => ({
            width: defaultChatWidth,
            rail: scenario === "short" || scenario === "outline",
          })}
        >
          <Conversation
            id={conversationId}
            captain={scenario === "captain-review"}
            layout={layout()}
            onTask={noop}
            onRelatedTask={noop}
            onAccessLost={noop}
            onCloseTask={noop}
          />
        </ChatColumn.Provider>
        <If when={lastSend()}>
          <Text>{lastSend()}</Text>
        </If>
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
