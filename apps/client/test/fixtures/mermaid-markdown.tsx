import { Button, Palette } from "../../src/ui";
import type { LogBlock, MessageView } from "@yuki/client-contracts";
import { colorScheme, mount, Scroll, signal, View } from "nsh";
import { palette } from "../../src/components";
import { chatText } from "../../src/components/editor";
import { Message } from "../../src/pages/chat/message";
import { TranscriptLine } from "../../src/pages/chat/run/transcript-line";
import { AttachmentFiles } from "../../src/services/attachment-files";
import { createHost, Host } from "../../src/services/host";
import {
  createPictureMode,
  PictureModes,
} from "../../src/services/picture-mode";
import {
  TASK_196_ORCA_MERMAID,
  TASK_196_REPORT_MARKDOWN,
} from "./mermaid-task-196-data";

const NEON = "agent-neon";

const base = {
  conversationId: "task-196",
  thinking: "",
  status: "done",
  revision: 1,
  rootMessageId: null,
  replyToId: null,
  createdAt: Date.UTC(2026, 11, 21, 12, 50),
  updatedAt: Date.UTC(2026, 11, 21, 12, 50),
} as const;

const taskReportMessage: MessageView = {
  ...base,
  id: "m-report",
  seq: 1,
  kind: "message",
  author: "agent",
  agentId: NEON,
  text: TASK_196_REPORT_MARKDOWN,
  mentions: [],
  data: {},
};

const orcaOnlyMessage: MessageView = {
  ...base,
  id: "m-orca",
  seq: 2,
  kind: "message",
  author: "agent",
  agentId: NEON,
  text: `### 2.1 Orca 完整流程\n\n\`\`\`mermaid\n${TASK_196_ORCA_MERMAID}\n\`\`\``,
  mentions: [],
  data: {},
};

const transcriptBlock: LogBlock = {
  id: "log-1",
  type: "text",
  text: `### Execution transcript\n\n\`\`\`mermaid\n${TASK_196_ORCA_MERMAID}\n\`\`\``,
};

const invalidSyntaxMarkdown = `\`\`\`mermaid
sequenceDiagram
    actor User as 用户
    alt 未闭合分支
        User->>Coord: 缺少 end
\`\`\``;

const unsupportedDiagramMarkdown = `\`\`\`mermaid
gantt
    title Release schedule
    section Build
    Ship :a1, 2026-12-21, 3d
\`\`\``;

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid", token: "secret" });
  host.state.update((state) => ({ ...state, status: "open" }));
  host.agent = ((id: string) =>
    id === NEON ? { id, name: "neon" } : undefined) as typeof host.agent;
  const pictures = createPictureMode();
  const files = {
    save: async () => undefined,
    busy: () => undefined,
    writer: () => null,
  } as never;
  const members = [{ agentId: NEON, status: "idle" }] as never[];

  const tab = signal<
    "message" | "single" | "transcript" | "streaming" | "fallbacks"
  >("message");
  const streamedMarkdown = signal(
    "正在生成流程图：\n\n```mermaid\nsequenceDiagram\n    User->>Coord: 1. 派发任务",
  );
  const isStreaming = signal(true);
  const activePalette = () => palette(colorScheme());
  return (
    <Palette.Provider value={activePalette}>
      <Host.Provider value={host}>
        <PictureModes.Provider value={pictures}>
          <AttachmentFiles.Provider value={files}>
            <View
              style={{
                flex: 1,
                backgroundColor: activePalette().canvas,
                padding: 12,
                gap: 12,
              }}
            >
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button
                  label="Tab Message"
                  onPress={() => {
                    tab.set("message");
                  }}
                />
                <Button
                  label="Tab Single"
                  onPress={() => {
                    tab.set("single");
                  }}
                />
                <Button
                  label="Tab Transcript"
                  onPress={() => {
                    tab.set("transcript");
                  }}
                />
                <Button
                  label="Tab Streaming"
                  onPress={() => {
                    tab.set("streaming");
                  }}
                />
                <Button
                  label="Tab Fallbacks"
                  onPress={() => {
                    tab.set("fallbacks");
                  }}
                />
                <Button
                  label="Finish Stream"
                  onPress={() => {
                    streamedMarkdown.set(
                      "正在生成流程图：\n\n```mermaid\nsequenceDiagram\n    User->>Coord: 1. 派发任务\n    Coord-->>User: 2. 返回结果\n```\n\n完成。",
                    );
                    isStreaming.set(false);
                  }}
                />
              </View>

              <Scroll style={{ flex: 1 }}>
                <If when={tab() === "message"}>
                  <View testID="message-pane" style={{ width: "100%" }}>
                    <Message
                      item={taskReportMessage}
                      additions={[]}
                      canInsert={false}
                      inserting={false}
                      members={members}
                      phone={false}
                      onInsert={() => {}}
                      onMember={() => {}}
                      onTask={() => {}}
                      onWidgetDraft={() => {}}
                      onReadDraft={() => {}}
                      registerAction={() => () => {}}
                    />
                  </View>
                </If>

                <If when={tab() === "single"}>
                  <View testID="single-pane" style={{ width: "100%" }}>
                    <Message
                      item={orcaOnlyMessage}
                      additions={[]}
                      canInsert={false}
                      inserting={false}
                      members={members}
                      phone={false}
                      onInsert={() => {}}
                      onMember={() => {}}
                      onTask={() => {}}
                      onWidgetDraft={() => {}}
                      onReadDraft={() => {}}
                      registerAction={() => () => {}}
                    />
                  </View>
                </If>

                <If when={tab() === "transcript"}>
                  <View testID="transcript-pane" style={{ width: "100%" }}>
                    <TranscriptLine
                      session="s-196"
                      block={transcriptBlock}
                      firstTool={false}
                      afterTool={false}
                      phone={false}
                      selected={false}
                      opened={false}
                      onToggle={() => {}}
                    />
                  </View>
                </If>

                <If when={tab() === "streaming"}>
                  <View testID="streaming-pane" style={{ width: "100%" }}>
                    <chatText.View
                      text={{ text: streamedMarkdown() }}
                      streaming={isStreaming()}
                      label="Streaming mermaid"
                    />
                  </View>
                </If>

                <If when={tab() === "fallbacks"}>
                  <View
                    testID="fallback-pane"
                    style={{ gap: 12, width: "100%" }}
                  >
                    <View testID="syntax-error-case">
                      <chatText.View
                        text={{ text: invalidSyntaxMarkdown }}
                        label="Syntax error mermaid"
                      />
                    </View>
                    <View testID="unsupported-case">
                      <chatText.View
                        text={{ text: unsupportedDiagramMarkdown }}
                        label="Unsupported mermaid"
                      />
                    </View>
                  </View>
                </If>
              </Scroll>
            </View>
          </AttachmentFiles.Provider>
        </PictureModes.Provider>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(Fixture);
