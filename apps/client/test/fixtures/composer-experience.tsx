import { type Layout, Button, Palette, Screen } from "../../src/ui";
import type {
  AgentView,
  InteractionView,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { palette } from "../../src/components";

import { Question } from "../../src/pages/chat/approvals";
import { CardKeys, type CardRef } from "../../src/pages/chat/card-keys";
import { Composer } from "../../src/pages/chat/composer";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

function makeAgent(id: string, name: string): AgentView {
  return {
    id,
    name,
    instructions: "",
    persona: "",
    runtime: "dsh",
    model: "codex:gpt-5.2",
    thinkingLevel: null,
    machineId: null,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/workspace/setsuna",
    homeProjectId: "proj-1",
    status: "working",
    createdAt: now - 1000,
    updatedAt: now - 1000,
  };
}

function Fixture() {
  const url = UrlScheme.url() ?? "";
  const widthOverride = Number(/width=(\d+)/u.exec(url)?.[1] ?? 0) || undefined;
  const inPlace = url.includes("inPlace=1");
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });

  const held = signal<MessageView[]>([]);
  const question = signal<InteractionView | undefined>(undefined);
  const log = signal<string[]>([]);
  const record = (entry: string) => {
    log.update((prev) => [...prev, entry]);
  };

  const members: MemberView[] = [
    {
      agentId: "ada",
      sessionId: "sess-ada",
      lastSeq: 1,
      status: "working",
      activeReplyId: "reply-1",
    },
    {
      agentId: "bo",
      sessionId: "sess-bo",
      lastSeq: 1,
      status: "idle",
    },
  ];

  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "conversations.send",
      "conversations.stop",
      "conversations.attach",
      "conversations.recall",
      ...(inPlace
        ? [
            "conversations.editQueuedLock",
            "conversations.editQueuedUnlock",
            "conversations.editQueuedSave",
          ]
        : []),
      "conversations.dictation",
      "conversations.commands",
      "inbox.answer",
    ],
    targets: {
      ...state.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [makeAgent("ada", "Ada"), makeAgent("bo", "Bo")] },
      },
      "conversations.conv-exp": {
        version: 1,
        revisions: {},
        sections: {
          usage: {
            conversationId: "conv-exp",
            requests: 4,
            input: 20_000,
            output: 4000,
            cacheRead: 40_000,
            cacheWrite: 0,
            reasoning: 0,
            total: 64_000,
            cost: 0.12,
            unpriced: 0,
            unpricedTokens: 0,
            cacheReportedPrompt: 60_000,
            cacheReportedRead: 40_000,
            cacheSavings: 0.08,
          },
        },
      },
      "sessions.sess-ada": {
        version: 1,
        revisions: {},
        sections: {
          context: {
            session: "sess-ada",
            source: "oar",
            model: "codex:gpt-5.2",
            used: 64_000,
            window: 200_000,
            observedAt: now,
            compactedAt: null,
            reason: null,
            runId: "run-1",
            observation: "live",
          },
        },
      },
    },
  }));

  host.call = (async (
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ) => {
    record(`${target}.${action} ${JSON.stringify(args ?? {})}`);
    if (target === "conversations" && action === "recall") {
      const id = String(args?.messageId ?? "");
      held.update((list) => list.filter((item) => item.id !== id));
      return { recalled: true };
    }
    if (target === "conversations" && action === "editQueuedLock") {
      const id = String(args?.messageId ?? "");
      const exists = held().some((item) => item.id === id);
      if (!exists) {
        return { conversationId: "conv-exp", locked: false };
      }
      held.update((list) =>
        list.map((item) =>
          item.id === id
            ? { ...item, data: { ...item.data, editing: true } }
            : item,
        ),
      );
      return {
        conversationId: "conv-exp",
        locked: true,
        expiresAt: Date.now() + 300_000,
      };
    }
    if (target === "conversations" && action === "editQueuedUnlock") {
      const id = String(args?.messageId ?? "");
      held.update((list) =>
        list.map((item) =>
          item.id === id
            ? { ...item, data: { ...item.data, editing: false } }
            : item,
        ),
      );
      return { conversationId: "conv-exp", unlocked: true };
    }
    if (target === "conversations" && action === "editQueuedSave") {
      const id = String(args?.messageId ?? "");
      const text = String(args?.text ?? "");
      let savedMessage: MessageView | undefined;
      held.update((list) =>
        list.map((item) => {
          if (item.id !== id) {
            return item;
          }
          savedMessage = {
            ...item,
            text,
            data: { ...item.data, editing: false },
          };
          return savedMessage;
        }),
      );
      return savedMessage
        ? { conversationId: "conv-exp", saved: true, message: savedMessage }
        : { conversationId: "conv-exp", saved: false };
    }
    if (target === "conversations" && action === "send") {
      return {
        message: {
          id: String(args?.clientId ?? "sent-1"),
          data: {},
          conversationId: "conv-exp",
        },
      };
    }
    if (target === "conversations" && action === "stop") {
      return { stopped: true };
    }
    if (target === "inbox" && action === "answer") {
      question.set(undefined);
      return { answered: true };
    }
    if (target === "projects" && action === "files") {
      return { files: ["README.md"] };
    }
    return {};
  }) as typeof host.call;

  function addHeldMessages() {
    held.set([
      {
        id: "held-1",
        conversationId: "conv-exp",
        seq: 10,
        kind: "message",
        author: "user",
        agentId: null,
        text: "first queued task",
        thinking: "",
        status: "done",
        revision: 1,
        mentions: ["ada"],
        rootMessageId: null,
        replyToId: null,
        data: { woke: ["ada"] },
        createdAt: now - 2000,
        updatedAt: now - 2000,
      },
      {
        id: "held-2",
        conversationId: "conv-exp",
        seq: 11,
        kind: "message",
        author: "user",
        agentId: null,
        text: "second queued task",
        thinking: "",
        status: "done",
        revision: 1,
        mentions: ["ada"],
        rootMessageId: null,
        replyToId: null,
        data: { woke: ["ada"] },
        createdAt: now - 1000,
        updatedAt: now - 1000,
      },
    ]);
  }

  function arriveQuestion() {
    question.set({
      id: "q-live",
      conversationId: "conv-exp",
      agentId: "ada",
      replyId: null,
      prompt: "Approve running migrations?",
      context: "",
      options: ["Approve now", "Defer"],
      multi: false,
      status: "pending",
      createdAt: now,
    } as InteractionView);
  }

  const layout = (): Layout => {
    const w = widthOverride ?? windowSize().width;
    return w < 600 ? "phone" : w < 1000 ? "tablet" : "desktop";
  };
  const keysTaker = (card: CardRef) =>
    card.kind === "question" && card.id === question()?.id;
  const activePalette = () => palette("light");

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={activePalette}>
        <Screen.Provider value={layout}>
          <CardKeys.Provider value={keysTaker}>
            <View
              style={{
                flex: 1,
                width: widthOverride ?? "100%",
                backgroundColor: activePalette().canvas,
              }}
            >
              <View style={{ flexDirection: "row", gap: 4, padding: 4 }}>
                <Button label="Queue two" onPress={addHeldMessages} />
                <Button
                  label="Deliver first held"
                  onPress={() => {
                    held.update((list) =>
                      list.filter((item) => item.id !== "held-1"),
                    );
                  }}
                />
                <Button label="Arrive question" onPress={arriveQuestion} />
                <Button
                  label="Clear question"
                  onPress={() => {
                    question.set(undefined);
                  }}
                />
              </View>
              <View style={{ flex: 1 }} />
              <If when={question()}>
                {(entry) => <Question item={entry()} />}
              </If>
              <Composer
                id="conv-exp"
                name="Ada"
                members={members}
                leader="ada"
                group
                commandsEnabled
                agentPicker={{ kind: "chat" }}
                layout={layout()}
                writing
                focus={{ autoFocus: true, deferFocus: Boolean(question()) }}
                held={held()}
                projectId="proj-1"
              />
              <Text testID="event-log">{log().join("\n")}</Text>
            </View>
          </CardKeys.Provider>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
