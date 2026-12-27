import { scriptedCall } from "./scripted-call";
import { type Layout, Button, Screen } from "../../src/ui";
import type {
  OperationResults,
  ConversationSummary,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";

import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

const members: MemberView[] = [
  { agentId: "ada", sessionId: "s-1", lastSeq: 2, status: "idle" },
];

function row(
  seq: number,
  author: MessageView["author"],
  text: string,
  extra: Partial<MessageView> = {},
): MessageView {
  return {
    id: `m${seq}`,
    conversationId: "group",
    seq,
    kind: "message",
    author,
    status: "done",
    revision: 1,
    agentId: author === "agent" ? "ada" : null,
    text,
    thinking: "",
    rootMessageId: null,
    replyToId: null,
    mentions: [],
    createdAt: seq,
    updatedAt: seq,
    data: {},
    ...extra,
  };
}

function Fixture() {
  const host = createHost();
  const scenario = UrlScheme.url()?.replace("yuki://fixture/", "") ?? "idle";
  const initialMessages = (): MessageView[] => {
    if (scenario === "running") {
      return [
        row(1, "user", "First prompt"),
        row(2, "agent", "", {
          status: "working",
          replyToId: "m1",
          rootMessageId: "m1",
        }),
      ];
    }
    return [row(1, "user", "First prompt"), row(2, "agent", "First reply.")];
  };
  const messages = signal<MessageView[]>(initialMessages());
  const calls = signal<string[]>([]);
  let nextSeq = 3;

  const summary = (): ConversationSummary => ({
    id: "group",
    projectId: "project",
    kind: "group",
    name: "General Bot",
    archived: false,
    stewardId: "ada",
    participants: members,
    lastSeq: messages().at(-1)?.seq ?? 0,
    readSeq: messages().at(-1)?.seq ?? 0,
    unread: 0,
    preview: "",
    lastMessageAt: null,
    createdAt: 0,
    updatedAt: 0,
  });

  const publish = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "conversations.send",
        "conversations.stop",
        "conversations.resetContext",
        "conversations.commands",
        "conversations.retract",
        "conversations.update",
      ],
      targets: {
        ...state.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: { list: [{ id: "ada", name: "Ada" }] },
        },
        conversations: {
          version: (state.targets.conversations?.version ?? 0) + 1,
          revisions: {},
          sections: { list: [summary()] },
        },
        "conversations.group": {
          version: (state.targets["conversations.group"]?.version ?? 0) + 1,
          revisions: {},
          sections: {
            info: {
              id: "group",
              projectId: "project",
              kind: "group",
              name: "General Bot",
              stewardId: "ada",
              archived: false,
              createdAt: 0,
              updatedAt: 0,
            },
            members,
            timeline: {
              messages: messages(),
              hasMore: false,
              held: [],
            },
          },
        },
      },
    }));
  };

  publish();
  host.address.set({ origin: "http://example.invalid" });
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    calls.update((list) => [
      ...list,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    if (action === "commands") {
      return {
        commands: Array.from({ length: 7 }, (_, i) => ({
          name: "ship" + i,
          argumentHint: "<project>",
        })),
        status: "partial",
      };
    }
    if (target === "conversations" && action === "resetContext") {
      messages.update((list) => [
        ...list,
        row(nextSeq++, "system", "Context cleared. New session.", {
          kind: "system",
          data: { event: "context_cleared" },
        }),
      ]);
      publish();
      return {
        cleared: 1,
        conversations: ["group"],
      } satisfies OperationResults["conversations"]["resetContext"];
    }
    if (target === "conversations" && action === "retract") {
      const { messageId, keepMessage } = args as {
        messageId: string;
        keepMessage?: boolean;
      };
      const found = messages().find((entry) => entry.id === messageId);
      if (!found) {
        return {
          retracted: false,
        } satisfies OperationResults["conversations"]["retract"];
      }
      messages.update((list) =>
        list.filter((entry) =>
          keepMessage === true ? entry.seq <= found.seq : entry.seq < found.seq,
        ),
      );
      publish();
      return keepMessage === true
        ? { retracted: true }
        : { retracted: true, message: found };
    }
    if (target === "conversations" && action === "send") {
      const input = args as { clientId?: string; text: string };
      const msg = row(nextSeq++, "user", input.text, {
        id: input.clientId ?? `m${nextSeq}`,
      });
      messages.update((list) => [...list, msg]);
      publish();
      return { message: msg, replies: [], joined: [], nobody: false };
    }
    return {};
  }
  host.call = scriptedCall(replyToHost);

  function settleStopped(partialText: string) {
    messages.update((list) =>
      list.map((entry) =>
        entry.id === "m2"
          ? { ...entry, status: "stopped", text: partialText, revision: 2 }
          : entry,
      ),
    );
    publish();
  }

  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button
              label="Finish stop empty"
              onPress={() => {
                settleStopped("");
              }}
            />
            <Button
              label="Finish stop partial"
              onPress={() => {
                settleStopped("Some partial words");
              }}
            />
          </View>
          <Conversation
            id="group"
            layout={layout()}
            onTask={noop}
            onRelatedTask={noop}
            onAccessLost={noop}
            onCloseTask={noop}
          />
          <Text>{calls().join("\n")}</Text>
          <NotificationHost />
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
