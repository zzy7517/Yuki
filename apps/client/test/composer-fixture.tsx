import type { AddressableAgent } from "../src/pages/chat/composer-recipients";
import { Button } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import type { MemberView, MessageView } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import {
  computed,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";

import { NotificationHost } from "../src/components/notifications";
import { setChatOpener } from "../src/services/chat-opener";
import { Composer } from "../src/pages/chat/composer";
import {
  discardOutgoing,
  openComposerDraft,
  resumeComposerOutbox,
  retryOutgoing,
} from "../src/pages/chat/composer-draft";
import { Message } from "../src/pages/chat/message";
import { createReviewDraft } from "../src/pages/chat/workspace-review-draft";
import { deliveries, outgoingRow } from "../src/pages/chat/outbox";
import { createHost, Host, useHost } from "../src/services/host";

/**
 * Steer sends land in the transcript, not the queue above the box. A failure's Retry, Edit and
 * Discard live on that row (`DeliveryLine`), the same path `Conversation` uses.
 */
function SteerTranscript(props: {
  id: string;
  phone: boolean;
  members: MemberView[];
}) {
  const host = useHost();
  const origin = expectPresent(host.address()).origin;
  const store = openComposerDraft(origin, props.id);
  const rows = computed(() =>
    deliveries({
      outgoing: store.outgoing(),
      landed: store.landed(),
      shown: new Set<string>(),
    }).filter((entry) => !entry.waitsFor.length),
  );
  const actions = (id: string) => ({
    onRetry: () => {
      retryOutgoing(store, host, origin, props.id, id);
    },
    onEdit: () => {
      const message = store.outgoing().find((item) => item.id === id);
      if (message) {
        store.editing.set(message);
      }
    },
    onDiscard: () => {
      discardOutgoing(store, host, props.id, id);
    },
  });
  return (
    <View testID="conversation-messages">
      <Each of={rows()} key={(entry) => entry.message.id}>
        {(entry) => (
          <Message
            item={outgoingRow(props.id, entry().message)}
            additions={[]}
            canInsert={false}
            onInsert={() => {}}
            delivery={
              entry().landed
                ? undefined
                : {
                    failure: entry().failure,
                    ...actions(entry().message.id),
                  }
            }
            phone={props.phone}
            members={props.members}
            onWidgetDraft={() => {}}
            onTask={() => {}}
            onReadDraft={() => {}}
            registerAction={() => () => {}}
          />
        )}
      </Each>
    </View>
  );
}

const layout = () => {
  const width = windowSize().width;
  if (width < 600) {
    return "phone";
  }
  return width === 640 ? "tablet" : "desktop";
};

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.state.update((state) => ({ ...state, status: "open" }));
  const group = signal("alpha");
  const result = signal("");
  const held = signal<MessageView[]>([]);
  // The new version's composer ("?leader"): the chat is a project's, `@` names every agent of
  // the project's machine (`addressable`, Bo working in another topic just now), and the
  // project's configured agent is who a message that names nobody goes to. "?leader-busy": that
  // agent too is working in another topic. "?refuse-busy": the host refuses a send with
  // `agent_busy`. "?refuse-plain": any other failure. What a toast's "Open topic" opens is
  // written out.
  const url = UrlScheme.url() ?? "";
  const review = url.includes("review-draft");
  if (review) {
    host.state.update((state) => ({
      ...state,
      ops: url.includes("no-send") ? [] : ["conversations.send"],
    }));
  }
  const taskChat = url.includes("task-chat");
  const draft = createReviewDraft(
    host,
    () => {},
    taskChat
      ? (target) => (target.taskId === "t" ? "alpha" : undefined)
      : undefined,
  );
  const otherDraft = createReviewDraft(host, () => {});
  const reviewDraft = () =>
    draft.forTarget(
      taskChat
        ? { taskId: "t" }
        : { conversationId: url.includes("foreign") ? "beta" : "alpha" },
    );
  const leader = url.includes("leader");
  const opened = signal("");
  setChatOpener((id) => {
    opened.set(`opened ${id}`);
  });
  const removed = signal(false);
  const addressable: AddressableAgent[] = [
    {
      id: "Ada",
      name: "Ada",
      ...(url.includes("leader-busy") ? { busyIn: "Pricing page" } : {}),
    },
    {
      id: "Bo",
      name: "Bo",
      ...(url.includes("bo-busy") ? { busyIn: "Pricing page" } : {}),
    },
    { id: "Cyrus", name: "Cyrus" },
    { id: "sam-3f9a1c2e", name: "Sam" },
    { id: "sam-c0ffee12", name: "Sam" },
  ];
  function queueOne() {
    held.set([
      {
        id: "held",
        conversationId: group(),
        seq: 1,
        kind: "message",
        author: "user",
        agentId: null,
        text: "earlier",
        thinking: "",
        status: "done",
        revision: 1,
        mentions: ["Ada"],
        rootMessageId: null,
        replyToId: null,
        data: { woke: ["Ada"] },
        createdAt: 0,
        updatedAt: 0,
      },
    ]);
  }
  // A lane took the queued message before the user pressed anything.
  let handedOn = false;
  const failed = new Set<string>();
  let finishUpload: (() => void) | undefined;
  const uploadFailures = new Set<string>();
  const resultBlocks = signal("");
  const uploadNames = new Map<string, string>();
  const resultFiles = signal("");
  const quote = signal<{ conversationId: string; text: string }>();
  Object.assign(host, {
    agent: (id: string) => ({ id, name: id }),
    tasks: () => [
      {
        number: 1,
        title: "Review",
        status: "todo",
        conversationId: "alpha",
        updatedAt: 1,
      },
    ],
    async call(_target: string, action: string, args: Record<string, unknown>) {
      if (action === "files") {
        return { files: ["README.md"] };
      }
      if (action === "unattach") {
        result.set(
          `removed ${args.conversationId} ${uploadNames.get(String(args.attachmentId))}`,
        );
      }
      if (action === "attach") {
        if (args.name === "composer.test.tsx") {
          await new Promise<void>((resolve) => {
            finishUpload = resolve;
          });
        }
        if (
          args.name === "onboard.jpg" &&
          !uploadFailures.has(String(args.name))
        ) {
          uploadFailures.add(String(args.name));
          throw new Error("upload interrupted");
        }
        uploadNames.set(String(args.uploadId), String(args.name));
        return {
          attachment: {
            id: args.uploadId,
            name: args.name,
            size: 1,
            contentType: args.contentType,
          },
        };
      }
      if (action === "send") {
        if (args.text === "retry" && !failed.has(String(args.clientId))) {
          failed.add(String(args.clientId));
          result.set("delivery failed");
          throw new Error("delivery failed");
        }
        if (url.includes("refuse-busy")) {
          throw new WireError("server", "Ada is working in another chat", {
            code: "agent_busy",
            params: {
              agentId: "Ada",
              conversationId: "topic-ada",
              busy: "Ada",
            },
          });
        }
        if (url.includes("refuse-plain")) {
          throw new Error("the host went away");
        }
        resultBlocks.set(JSON.stringify(args.blocks));
        const sentFiles = (args.attachments as string[] | undefined) ?? [];
        resultFiles.set(
          sentFiles.length
            ? `attachments ${sentFiles.map((id) => uploadNames.get(id)).join(",")}`
            : "",
        );
        result.set(
          `sent ${JSON.stringify([
            // A main chat before its first message is addressed to its project, not a chat.
            args.conversationId ??
              `main of ${String(args.projectId)} ${String(args.main)}`,
            args.text,
            args.mode,
            args.attachments,
          ])}${leader ? ` mentions ${JSON.stringify(args.mentions)}` : ""}`,
        );
        // A taken send has `data`. Without it the client reads `data.held` and treats the
        // send as a failure, which is not what the host does.
        return {
          message: {
            id: args.clientId,
            data: {},
            conversationId: args.conversationId ?? "new-main",
          },
        };
      }
      if (action === "resetContext") {
        result.set(`reset ${JSON.stringify(args)}`);
      }
      if (action === "recall") {
        held.set([]);
        return { recalled: !handedOn };
      }
      if (action === "stop") {
        result.set(
          args.messageId
            ? `stopped ${args.conversationId}/${args.messageId}`
            : `stopped ${args.conversationId}`,
        );
      }
      return {};
    },
  });
  resumeComposerOutbox(host);
  const members: MemberView[] = [
    { agentId: "Ada", sessionId: null, lastSeq: 0, status: "working" },
  ];
  // "?two-members": other agents in the chat, so the composer's recipient bar is drawn at any
  // width. At 640 a tablet's row is drawn with four.
  const twoMembers = UrlScheme.url()?.includes("two-members") === true;
  if (windowSize().width === 640 || twoMembers) {
    for (const id of ["Bo", "Captain", "Cyrus", "Dana"])
      members.push({
        agentId: id,
        sessionId: null,
        lastSeq: 0,
        status: "idle",
      });
  }
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1, justifyContent: "center" }}>
        <Button
          label="Switch"
          onPress={() => {
            group.set(group() === "alpha" ? "beta" : "alpha");
          }}
        />
        <If when={url.includes("remove-bo")}>
          <Button
            label="Remove Bo"
            onPress={() => {
              removed.set(true);
            }}
          />
        </If>
        <Button label="Finish upload" onPress={() => finishUpload?.()} />
        <If when={review && reviewDraft()}>
          <Button
            label="Fix checks"
            onPress={() => {
              reviewDraft()?.("Please fix #383\nCheck suite");
            }}
          />
        </If>
        <Button label="Queue one" onPress={queueOne} />
        <Button
          label="Hand it on"
          onPress={() => {
            handedOn = true;
          }}
        />
        <Button
          label="Quote"
          onPress={() => {
            quote.set({
              conversationId: group(),
              text: " Line one\n\nLine two \n",
            });
          }}
        />
        <If when={url.includes("other-layout")}>
          <Composer
            id="alpha"
            name="Other"
            reviewDraft={otherDraft}
            members={members}
            group
            layout="desktop"
            writing
            held={[]}
          />
        </If>
        <Each of={[group()]}>
          {(id) => {
            const chatMembers = members.map((member) =>
              member.status === "working"
                ? { ...member, activeReplyId: `${id()}-${member.agentId}` }
                : member,
            );
            return (
              <View testID="main-layout" style={{ flex: 1 }}>
                <SteerTranscript
                  id={id()}
                  phone={windowSize().width < 600}
                  members={chatMembers}
                />
                <Composer
                  id={id()}
                  reviewDraft={review ? draft : undefined}
                  blocked={
                    url.includes("read-only")
                      ? { reason: "archived", resolve: () => {} }
                      : undefined
                  }
                  name={id()}
                  members={
                    // The agent working elsewhere is not answering here.
                    url.includes("leader-busy")
                      ? [
                          {
                            agentId: "Ada",
                            sessionId: null,
                            lastSeq: 0,
                            status: "idle",
                          },
                        ]
                      : chatMembers
                  }
                  leader={leader ? "Ada" : undefined}
                  addressable={
                    leader
                      ? removed()
                        ? addressable.filter((agent) => agent.id !== "Bo")
                        : addressable
                      : undefined
                  }
                  type={leader ? "project" : undefined}
                  busy={
                    url.includes("leader-busy")
                      ? { conversationId: "topic-ada", name: "Pricing page" }
                      : undefined
                  }
                  group
                  layout={layout()}
                  writing
                  projectId="project"
                  held={held()}
                  quote={quote()}
                />
              </View>
            );
          }}
        </Each>
        <Text>{result()}</Text>
        <Text>{resultBlocks()}</Text>
        <Text>{resultFiles()}</Text>
        <Text>{opened()}</Text>
        <NotificationHost />
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
