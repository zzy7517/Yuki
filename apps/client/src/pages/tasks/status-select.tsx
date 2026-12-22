import type { BoardTaskDetail } from "@yuki/client-contracts";
import type { TaskDetailState } from "./task-detail-state";
import { View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  Icon,
  inCompact,
  Label,
  row,
  Selectable,
} from "../../components";
import { control, icon, radius, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { StatusOptions, TaskMenu } from "./menu";
import { statusName, TaskGlyph, tones } from "./status";

/** The statuses whose trigger carries semantic emphasis: running, waiting for review, done. */
const statusEmphasis = new Set(["in_progress", "in_review", "done"]);

/**
 * Where a task's status is changed, on its page (the desktop rail, the tablet
 * header) and in the conversation panel: the status as a 28px trigger, with a
 * calm neutral surface and semantic glyph/label, that opens the
 * "Change status" popover, the seven with a hint under each (on a phone the
 * page's "Change status" sheet, the same seven). The keyboard
 * opens it from the focused trigger (Return, Space, Down), moves with the
 * arrows, chooses with Return and closes with Escape. While a change is on
 * its way the trigger is dimmed and takes no presses; a change that fails
 * says why under it.
 */
/** The select at its narrowest, and its menu (an error under it runs as wide). */
const selectWidth = 128;
const menuWidth = 220;

export function StatusSelect(props: {
  item: BoardTaskDetail;
  state: TaskDetailState;
  /** The trigger's edge the popover lines up with: `"end"` where it sits at the right. */
  align?: "start" | "end";
  /** The tablet header's: an untinted status is a plain 22px label. */
  compact?: boolean;
  /**
   * The rail's: no box at all, only the status's mark, its name in its colour and the chevron,
   * on the row of the property it is. A property is read among others; a box would say it is the
   * one thing to do here.
   */
  quiet?: boolean;
}) {
  const c = colors();
  const { change, changing, status, statusError } = props.state;
  const emphasized = () => statusEmphasis.has(props.item.status);
  const plain = () => !!props.compact && !emphasized();
  const ink = () => (emphasized() ? tones[props.item.status] : "ink");
  /** A change on its way: the trigger already shows it (`change`), only a second one waits. */
  const busy = () => changing() !== undefined;
  /** In the conversation panel: a 24px trigger with 12px glyphs. */
  const dense = inCompact();
  const open = () => {
    statusError.set("");
    status.set(true);
  };
  /** The status itself; on a phone it opens the page's "Change status" sheet (`TaskDetailDialogs`). */
  const Trigger = (trigger: { pressable?: boolean }) => {
    const pressable = trigger.pressable;
    return (
      <View
        role={pressable ? "button" : undefined}
        accessibilityLabel={uiText("changeStatus")}
        accessibilityValue={{ text: statusName(props.item.status) }}
        accessibilityState={{ busy: busy() }}
        disabled={busy()}
        onPress={pressable ? open : undefined}
        hoverStyle={
          props.quiet && !busy() ? { backgroundColor: c().selected } : undefined
        }
        focusVisibleStyle={
          pressable || props.quiet ? focusRing(c(), "inset") : undefined
        }
        style={{
          ...row,
          height: pressable
            ? control.touch
            : plain() || dense()
              ? control.sm
              : control.md,
          minWidth:
            pressable || plain() || props.quiet ? undefined : selectWidth,
          maxWidth: "100%",
          paddingHorizontal: space[8],
          marginLeft: props.quiet ? -space[8] : undefined,
          borderRadius: props.quiet ? radius.sm : radius.md,
          gap: space[4],
          borderWidth: props.quiet ? 0 : 1,
          borderColor: c().border,
          backgroundColor: props.quiet ? undefined : c().surface,
          cursor: busy() ? "default" : "pointer",
        }}
      >
        <If when={!plain()}>
          <TaskGlyph
            status={props.item.status}
            size={dense() ? icon.sm : icon.md}
          />
        </If>
        <Label
          variant={plain() ? "caption" : "small"}
          weight={plain() ? weight.strong : weight.regular}
          tone={ink()}
          lines={1}
          style={
            plain() || props.quiet || pressable
              ? undefined
              : { flex: 1, minWidth: 0 }
          }
        >
          {statusName(props.item.status)}
        </Label>
        <Icon
          name="down"
          size={plain() ? icon.sm : dense() ? icon.sm : icon.md}
          tone={ink()}
        />
      </View>
    );
  };
  return (
    <View
      style={{
        alignItems: props.align === "end" ? "flex-end" : "flex-start",
        gap: space[4],
        minWidth: 0,
        flexShrink: props.quiet ? 0 : 1,
      }}
    >
      <If when={!props.state.phone()} else={<Trigger pressable />}>
        <TaskMenu
          width={menuWidth}
          align={props.align}
          caption={uiText("changeStatus")}
          dense
          open={status()}
          onOpenChange={(next) => (next ? open() : status.set(false))}
          trigger={<Trigger />}
        >
          <StatusOptions
            current={props.item.status}
            waiting={props.item.dependents?.length ?? 0}
            dense
            onChange={change}
          />
        </TaskMenu>
      </If>
      <If when={!props.compact && statusError()}>
        {(message) => (
          <View style={{ ...row, gap: space[4], maxWidth: menuWidth }}>
            <Selectable style={{ flex: 1, minWidth: 0 }}>
              <Label variant="caption" tone="red">
                {message()}
              </Label>
            </Selectable>
            <Button
              label={uiText("retry")}
              tone="ghost"
              labelTone="red"
              size={control.sm}
              onPress={props.state.retryStatus}
            />
          </View>
        )}
      </If>
    </View>
  );
}
