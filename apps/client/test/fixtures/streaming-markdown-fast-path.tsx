import { Button, Palette } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type { MemberView, MessageView } from "@yuki/client-contracts";
import { colorScheme, mount, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { palette } from "../../src/components";
import { chatText } from "../../src/components/editor";
import { lookCacheSize } from "../../src/components/editor/text-system";
import { Message } from "../../src/pages/chat/message";
import { replyFiles } from "../../src/pages/chat/workspace-links";
import { createHost, Host } from "../../src/services/host";

const originalParse = TextView.parse.bind(TextView);
let parseCount = 0;
const parseCalls = signal(0);
TextView.parse = ((...args: Parameters<typeof TextView.parse>) => {
  parseCount += 1;
  queueMicrotask(() => {
    parseCalls.set(parseCount);
  });
  return originalParse(...args);
}) as typeof TextView.parse;

const chunks = [
  "First line mentions foo.ts\nSecond line in same paragraph",
  [
    "First line mentions foo.ts\nSecond line in same paragraph",
    "",
    "- Inspect `src/app.ts:42`",
    "- Verify `Dockerfile`",
    "",
    "```ts",
    "export const ok = true;",
    "```",
  ].join("\n"),
];

const at = Date.UTC(2026, 11, 24, 10, 0);

function makeMessage(
  id: string,
  author: "user" | "agent",
  text: string,
  status: MessageView["status"] = "done",
): MessageView {
  return {
    id,
    conversationId: "chat-1",
    seq: 1,
    kind: "message",
    author,
    agentId: author === "agent" ? "ada" : null,
    text,
    thinking: "",
    status,
    revision: 1,
    mentions: ["ada"],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: at,
    updatedAt: at,
  };
}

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
        sections: {
          list: [{ id: "ada", name: "Ada", runtime: "claude" }],
        },
      },
    },
  }));
  const members: MemberView[] = [
    { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
  ];

  const chunkIndex = signal(0);
  const streaming = signal(true);
  const openedFiles = signal<string[]>([]);
  const openedMembers = signal<string[]>([]);
  const streamingMessage = signal(true);
  const openInCenter = signal<string[]>([]);
  const batch = signal(0);
  const showMessages = signal(true);
  const cacheProbe = signal(0);

  const streamPlugins = [
    replyFiles(() => (file) => {
      openedFiles.update((list) => [
        ...list,
        `stream:${file.path}${file.line !== undefined && Boolean(file.line) ? `:${file.line}` : ""}`,
      ]);
    }),
  ];

  const currentColors = () => palette(colorScheme());

  return (
    <Palette.Provider value={currentColors}>
      <Host.Provider value={host}>
        <View style={{ gap: 8, padding: 8 }}>
          <Button
            label="Next chunk"
            onPress={() => {
              chunkIndex.set(Math.min(1, chunkIndex() + 1));
            }}
          />
          <Button
            label="Finish stream"
            onPress={() => {
              streaming.set(false);
            }}
          />
          <Button
            label="Finish message"
            onPress={() => {
              streamingMessage.set(false);
            }}
          />
          <Button
            label="Read cache"
            onPress={() => {
              cacheProbe.update((n) => n + 1);
            }}
          />
          <Button
            label="Cycle messages"
            onPress={() => {
              showMessages.set(false);
              batch.update((n) => n + 1);
              showMessages.set(true);
            }}
          />
          <Text testID="parse-count">{() => `parse:${parseCalls()}`}</Text>
          <Text testID="opened-files">
            {() => `files:${openedFiles().join(",")}`}
          </Text>
          <Text testID="opened-members">
            {() => `members:${openedMembers().join(",")}`}
          </Text>
          <Text testID="opened-center">
            {() => `center:${openInCenter().join(",")}`}
          </Text>

          <chatText.View
            text={{ text: expectPresent(chunks[chunkIndex()]) }}
            plugins={streamPlugins}
            streaming={streaming()}
            label="Streamed reply"
          />

          <View testID="streaming-message">
            <Message
              item={makeMessage(
                "msg-stream-1",
                "agent",
                "Inspect `src/live.ts` while streaming",
                streamingMessage() ? "working" : "done",
              )}
              additions={[]}
              canInsert={false}
              onInsert={() => {}}
              phone={false}
              members={members}
              onOpenFileInCenter={(file) => {
                openInCenter.update((list) => [...list, file.path]);
              }}
              onWidgetDraft={() => {}}
              onTask={() => {}}
              onReadDraft={() => {}}
              registerAction={() => () => {}}
            />
          </View>

          <If when={showMessages()}>
            <View testID="message-batch">
              <Each
                of={Array.from({ length: 4 }, (_, index) => ({
                  id: `msg-${batch()}-${index}`,
                  tag: `b${batch()}-m${index}`,
                  author: (index % 2 === 0 ? "agent" : "user") as
                    | "agent"
                    | "user",
                }))}
                key={(entry) => entry.id}
              >
                {(entry) => (
                  <Message
                    item={makeMessage(
                      entry().id,
                      entry().author,
                      entry().author === "agent"
                        ? `Check \`src/${entry().tag}.ts\` with @Ada`
                        : `Ping @Ada about ${entry().tag}`,
                    )}
                    additions={[]}
                    canInsert={false}
                    onInsert={() => {}}
                    phone={false}
                    members={members}
                    onMember={(agentId) => {
                      openedMembers.update((list) => [
                        ...list,
                        `${entry().tag}:${agentId}`,
                      ]);
                    }}
                    onOpenFile={(file) => {
                      openedFiles.update((list) => [
                        ...list,
                        `${entry().tag}:${file.path}`,
                      ]);
                    }}
                    onWidgetDraft={() => {}}
                    onTask={() => {}}
                    onReadDraft={() => {}}
                    registerAction={() => () => {}}
                  />
                )}
              </Each>
            </View>
          </If>
          <Text testID="cache-size">
            {() => {
              cacheProbe();
              batch();
              streaming();
              chunkIndex();
              return `cache:${lookCacheSize(currentColors())}`;
            }}
          </Text>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(Fixture);
