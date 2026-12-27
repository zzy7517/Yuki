import type { MessageView } from "@yuki/client-contracts";
import type { TaskRoleContext } from "../task-role";
import { chatText, LineRoom } from "../../../components/editor";
import type { MessagePlugins } from "./content";
import { type JSX, signal, View } from "nsh";
import { createInsertSender, SenderIdentity } from "./sender";
import { space, row, control, Label } from "../../../ui";
import { messageTime } from "../message-time";
import { uiText } from "../../../i18n";

/** A mid-run progress report posted by the task executor via `comment_task`, rendered in true event order. */
export function ProgressReport(props: {
  message: () => MessageView;
  phone: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const rowWidth = signal(0);
  const measured = (): boolean => rowWidth() > 0;
  const { senderName, senderRole, senderColor, accessibleSender } =
    createInsertSender(
      () => props.message(),
      () => props.taskContext,
      "progress",
    );
  return (
    <View
      testID="progress-report"
      onLayout={({ bounds }) => {
        rowWidth.set(bounds.size.width);
      }}
      style={{
        alignSelf: "stretch",
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        gap: space[4],
        paddingVertical: space[4],
      }}
    >
      <View
        testID="progress-report-meta"
        style={{ ...row, minHeight: control.md, gap: space[8] }}
      >
        <If when={props.message().agentId}>
          {(agentId) => (
            <SenderIdentity
              agentId={agentId()}
              name={senderName}
              role={senderRole}
              color={senderColor}
            />
          )}
        </If>
        <Label variant="caption" tone="muted" lines={1}>
          {messageTime(props.message().createdAt, props.phone)}
        </Label>
      </View>
      <View style={{ paddingHorizontal: space[2] }}>
        <LineRoom.Provider
          value={() => (measured() ? Math.max(0, rowWidth() - space[4]) : 0)}
        >
          <chatText.View
            text={props.textOf(props.message())}
            plugins={props.pluginsFor(props.message())}
            label={uiText("replyOf", { name: accessibleSender() })}
          />
        </LineRoom.Provider>
      </View>
    </View>
  );
}
