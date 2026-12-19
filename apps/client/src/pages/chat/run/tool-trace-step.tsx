import type { ToolBlock } from "@eta/client-contracts";
import { computed, View } from "nsh";
import {
  Caption,
  colors,
  focusRing,
  Icon,
  Label,
  row,
} from "../../../components";
import { canHover, touchScreen } from "../../../components/menu";
import { Spinner } from "../../../components/spinner";
import { control, icon, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { DisclosureMark } from "../../../ui/disclosure";
import { toolDescription } from "./run-timing";

/** A live step can lack output. Transcript rows can also open their input and images. */
export function ToolTraceStep(props: {
  tool: ToolBlock;
  expanded: boolean;
  onToggle?: () => void;
  selected?: boolean;
  compact?: boolean;
}) {
  const c = colors();
  const title = computed(() => toolTitle(props.tool));
  const label = (): string =>
    [title().name, title().detail].filter(Boolean).join(" · ");
  const running = (): boolean => props.tool.status === "running";
  const failed = (): boolean => props.tool.status === "failed";
  const status = (): string =>
    uiText(
      running()
        ? props.compact
          ? "inProgress"
          : "running"
        : failed()
          ? "failed"
          : "done",
    );
  return (
    <View
      role={props.onToggle ? "button" : undefined}
      accessibilityLabel={label()}
      accessibilityDescription={status()}
      accessibilityState={
        props.onToggle
          ? { expanded: props.expanded, selected: props.selected }
          : undefined
      }
      onPress={props.onToggle}
      hoverStyle={
        props.onToggle && canHover
          ? { backgroundColor: c().selected }
          : undefined
      }
      focusVisibleStyle={props.onToggle ? focusRing(c(), "inset") : undefined}
      style={{
        ...row,
        minHeight: touchScreen ? control.touch : control.lg,
        paddingHorizontal: space[12],
        gap: space[4],
        cursor: props.onToggle ? "pointer" : "default",
        borderBottomWidth: props.compact ? 1 : 0,
        borderColor: c().border,
        backgroundColor: props.selected ? c().selected : undefined,
      }}
    >
      <If when={props.onToggle !== undefined}>
        <DisclosureMark open={props.expanded} />
      </If>
      <If
        when={props.compact}
        else={
          <>
            <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
              {title().name}
            </Label>
            <Label
              variant="small"
              tone="muted"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {title().detail ? `· ${title().detail}` : ""}
            </Label>
            <Caption text={status()} tone={failed() ? "red" : "muted"} />
          </>
        }
      >
        <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
          {label()}
        </Label>
        <View
          testID={
            running() ? "step-spinner" : failed() ? "step-failed" : "step-check"
          }
          accessibilityElementsHidden
        >
          <If
            when={running()}
            else={
              <Icon
                name={failed() ? "warning" : "check"}
                size={icon.md}
                tone={failed() ? "red" : "green"}
              />
            }
          >
            <Spinner size={icon.md} tone="ink" />
          </If>
        </View>
      </If>
    </View>
  );
}

function toolTitle(tool: ToolBlock): { name: string; detail: string } {
  if (
    tool.name === "esmrun" &&
    tool.details &&
    typeof tool.details === "object" &&
    "effects" in tool.details &&
    Array.isArray(tool.details.effects)
  ) {
    const actions = tool.details.effects.filter(
      (effect) =>
        effect &&
        typeof effect.name === "string" &&
        ["view", "search", "edit"].includes(effect.name) &&
        typeof effect.detail === "string",
    );
    if (actions.length === 1) {
      const action = actions[0]!;
      return {
        name: String(action.name),
        detail: toolDescription(action.detail),
      };
    }
  }
  return { name: tool.name, detail: toolDescription(tool.input) };
}
