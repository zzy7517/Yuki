import type { MessageView } from "@yuki/client-contracts";
import type { TaskRoleContext } from "../task-role";
import { chatText, LineRoom, chipMaxWidth } from "../../../components/editor";
import type { MessagePlugins } from "./content";
import { type JSX, View } from "nsh";
import { colors, space, row, control, Label, radius } from "../../../ui";
import { bubbleLayout, bubbleWidth, bubbleBorderAndPadding } from "./bubble";
import { createInsertSender, SenderIdentity } from "./sender";
import { uiText } from "../../../i18n";
import { messageTime } from "../message-time";

/** The words (and attachments) put into a reply while it was working, with who sent them and when. */
export function SteeredInsert(props: {
  message: () => MessageView;
  phone: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const c = colors();
  const { rowWidth, share, measured, lineRoom, holdsChip } = bubbleLayout(
    () => props.phone,
    () => [props.message()],
  );
  const { senderName, senderRole, senderColor, accessibleSender } =
    createInsertSender(
      () => props.message(),
      () => props.taskContext,
      "steered",
    );
  return (
    <If
      when={props.message().author === "user"}
      else={
        <View
          testID="steered-insert"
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
            testID="steered-insert-meta"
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
            <View
              testID="steered-insert-time"
              style={{ maxWidth: "100%", minWidth: 0 }}
            >
              <Label variant="caption" tone="muted" lines={1}>
                {uiText("inserted", {
                  clock: messageTime(props.message().createdAt, props.phone),
                })}
              </Label>
            </View>
          </View>
          <View style={{ paddingHorizontal: space[2] }}>
            <LineRoom.Provider
              value={() =>
                measured() ? Math.max(0, rowWidth() - space[4]) : 0
              }
            >
              <chatText.View
                text={props.textOf(props.message())}
                plugins={props.pluginsFor(props.message())}
                label={uiText("replyOf", { name: accessibleSender() })}
              />
            </LineRoom.Provider>
          </View>
        </View>
      }
    >
      <View
        testID="steered-insert"
        onLayout={({ bounds }) => {
          rowWidth.set(bounds.size.width);
        }}
        style={{
          alignSelf: "stretch",
          width: "100%",
          maxWidth: "100%",
          minWidth: 0,
          alignItems: "flex-end",
          gap: space[2],
        }}
      >
        <View
          style={{
            maxWidth: props.phone ? bubbleWidth.phone : bubbleWidth.desktop,
            minWidth:
              measured() && holdsChip()
                ? Math.min(
                    chipMaxWidth + space[2] + bubbleBorderAndPadding,
                    rowWidth() * share(),
                  )
                : undefined,
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: radius.xl,
            overflow: "hidden",
            backgroundColor: props.phone ? c().selected : c().surface,
            paddingVertical: space[8],
            paddingHorizontal: space[12],
          }}
        >
          <LineRoom.Provider value={lineRoom}>
            <chatText.View
              text={props.textOf(props.message())}
              plugins={props.pluginsFor(props.message())}
              label={uiText("insertedMessage")}
            />
          </LineRoom.Provider>
        </View>
        <View
          testID="steered-insert-time"
          style={{ maxWidth: "100%", minWidth: 0 }}
        >
          <Label variant="caption" tone="muted">
            {uiText("inserted", {
              clock: messageTime(props.message().createdAt, props.phone),
            })}
          </Label>
        </View>
      </View>
    </If>
  );
}
