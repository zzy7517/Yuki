import type { MessagePart } from "./model";
import { type JSX, View } from "nsh";
import { bubbleLayout, bubbleWidth, bubbleBorderAndPadding } from "./bubble";
import {
  Bubble,
  BubbleContent,
  MessageActions,
  space,
  radius,
  opacity,
  row,
  control,
  Label,
  Button,
  icon,
} from "../../../ui";
import { uiText } from "../../../i18n";
import { chipMaxWidth, LineRoom, chatText } from "../../../components/editor";
import { InsertedRows } from "./inserts";
import { DeliveryLine } from "../composer-delivery";
import { hiddenUntilRevealed } from "../reveal";
import { InsertTrigger } from "./trigger";

export function UserMessage(input: MessagePart): JSX.Element {
  const model = input.model;
  const { item, props, c, stored, shown, pluginsFor, stamp, actionsShown } =
    model;
  const { rowWidth, share, measured, lineRoom, holdsChip } = bubbleLayout(
    () => props.phone,
    () => [item(), ...props.additions],
  );
  return (
    <If when={item().author === "user"}>
      <Bubble
        variant="secondary"
        align="end"
        // The row is as wide as the message, whatever the bubble holds: the line's room is
        // the bubble's share of it, less the bubble's border and padding (the bubble itself
        // fits its content, so it cannot be measured for this).
        onLayout={({ bounds }) => {
          rowWidth.set(bounds.size.width);
        }}
        style={{
          width: "100%",
          maxWidth: "100%",
          gap: props.delivery ? space[4] : 0,
        }}
      >
        <BubbleContent
          selectable={false}
          accessibilityLabel={
            props.delivery
              ? uiText(
                  props.delivery.failure !== undefined &&
                    props.delivery.failure !== ""
                    ? "sendFailedLabel"
                    : "sendingLabel",
                  { text: item().text },
                )
              : undefined
          }
          testID="user-bubble"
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
            borderColor:
              props.delivery?.failure !== undefined &&
              props.delivery.failure !== ""
                ? c().red
                : c().border,
            borderRadius: radius.xl,
            overflow: "hidden",
            backgroundColor: props.phone ? c().selected : c().surface,
            opacity:
              props.delivery &&
              (props.delivery.failure === undefined ||
                props.delivery.failure === "")
                ? opacity.muted
                : 1,
            paddingVertical: space[12],
            paddingHorizontal: space[16],
          }}
        >
          <LineRoom.Provider value={lineRoom}>
            <chatText.View
              text={stored(item())}
              plugins={shown}
              label={uiText("yourMessage")}
            />
            <InsertedRows
              additions={props.additions}
              leadingDivider={true}
              taskContext={props.taskContext}
              textOf={stored}
              pluginsFor={pluginsFor}
            />
          </LineRoom.Provider>
        </BubbleContent>
        <If when={props.delivery}>
          {(delivery) => (
            <DeliveryLine
              failure={delivery().failure}
              phone={props.phone}
              onRetry={delivery().onRetry}
              onEdit={delivery().onEdit}
              onDiscard={delivery().onDiscard}
            />
          )}
        </If>
        <If when={!props.delivery}>
          <View style={{ ...row, minHeight: control.sm, gap: space[8] }}>
            <Label variant="caption" tone="muted" lines={1}>
              {stamp()}
            </Label>
            <MessageActions
              align="end"
              testID="message-actions"
              style={{
                marginHorizontal: 0,
                gap: space[4],
                ...hiddenUntilRevealed(actionsShown()),
              }}
            >
              <If when={props.onEdit}>
                <Button
                  label={uiText("rewindEdit")}
                  icon="pencil"
                  tone="ghost"
                  size={control.sm}
                  iconSize={icon.sm}
                  labelVariant="caption"
                  labelTone="muted"
                  style={{ gap: space[4], paddingHorizontal: space[4] }}
                  onPress={() => props.onEdit?.()}
                />
              </If>
              <InsertTrigger
                canInsert={props.canInsert}
                inserting={props.inserting}
                align="end"
                onInsert={props.onInsert}
                onInsertClose={props.onInsertClose}
                insertPanel={props.insertPanel}
              />
            </MessageActions>
          </View>
        </If>
      </Bubble>
    </If>
  );
}
