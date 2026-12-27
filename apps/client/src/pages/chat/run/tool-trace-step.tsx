import {
  Badge,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  DisclosureMark,
  ThinkingShimmer,
} from "../../../ui";
import type { ToolBlock } from "@yuki/client-contracts";
import { computed, type JSX, View } from "nsh";

import { ToolPayload, ToolResult, toolIcon } from "./tool-result";

import { canHover, touchScreen } from "../../../ui/pointer";
import { Spinner } from "../../../ui/spinner";

import { uiText } from "../../../i18n";

import { toolDescription } from "./run-timing";

/** Compact rows live inside the reasoning panel. The transcript also shows inputs and images. */
export function ToolCallCard(props: {
  tool: ToolBlock;
  durationMs?: number;
  expanded: boolean;
  onToggle: () => void;
  selected?: boolean;
  compact?: boolean;
  first?: boolean;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const hasPayload = (): boolean =>
    props.tool.input !== undefined ||
    props.tool.output !== undefined ||
    props.tool.details !== undefined;
  const expandable = (): boolean => props.compact !== true || hasPayload();
  return (
    <View
      style={
        props.compact === true
          ? undefined
          : {
              marginTop: props.first === true ? 0 : space[4],
              borderWidth: 1,
              borderColor: c().border,
              borderRadius: radius.lg,
              overflow: "hidden",
            }
      }
    >
      <ToolTraceStep
        tool={props.tool}
        durationMs={props.durationMs}
        expanded={props.expanded}
        selected={props.selected}
        compact={props.compact}
        onToggle={expandable() ? props.onToggle : undefined}
      />
      <If when={props.expanded && expandable()}>
        <View
          style={
            props.compact === true
              ? {
                  marginLeft: space[8],
                  paddingLeft: space[12],
                  paddingVertical: space[4],
                  gap: space[8],
                  borderLeftWidth: border.hair,
                  borderColor: c().border,
                }
              : {
                  paddingHorizontal: space[12],
                  paddingVertical: space[8],
                  gap: space[8],
                  backgroundColor: c().canvas,
                  borderTopWidth: 1,
                  borderColor: c().border,
                }
          }
        >
          <ToolResult
            tool={props.tool}
            output={props.tool.output}
            compact={props.compact}
          />
          {props.children}
          <If when={hasPayload()}>
            <ToolPayload tool={props.tool} />
          </If>
          <If
            when={
              !hasPayload() &&
              (props.tool.images?.length === undefined ||
                !Boolean(props.tool.images?.length))
            }
          >
            <Label variant="caption" tone="muted">
              {uiText("noRunDetails")}
            </Label>
          </If>
        </View>
      </If>
    </View>
  );
}

function ToolTraceStep(props: {
  tool: ToolBlock;
  durationMs?: number;
  expanded: boolean;
  onToggle?: () => void;
  selected?: boolean;
  compact?: boolean;
}): JSX.Element {
  const c = colors();
  const title = computed(() => toolTitle(props.tool));
  const duration = (): string => {
    const ms = props.durationMs;
    if (ms === undefined || !Number.isFinite(ms) || ms < 0) {
      return "";
    }
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
  };
  const label = (): string =>
    [title().name, title().detail].filter(Boolean).join(" · ");
  const running = (): boolean => props.tool.status === "running";
  const failed = (): boolean => props.tool.status === "failed";
  const status = (): string =>
    uiText(
      running()
        ? props.compact === true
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
          ? { backgroundColor: c().selectedSoft }
          : undefined
      }
      focusVisibleStyle={props.onToggle ? focusRing(c(), "inset") : undefined}
      style={{
        ...row,
        minHeight: touchScreen
          ? control.touch
          : props.compact === true
            ? control.md
            : space[40],
        paddingHorizontal: props.compact === true ? space[4] : space[12],
        gap: space[8],
        cursor: props.onToggle ? "pointer" : "default",
        backgroundColor:
          props.selected === true
            ? c().selected
            : props.compact === true
              ? undefined
              : c().surface,
      }}
    >
      <View style={{ width: icon.sm }}>
        <If when={props.onToggle !== undefined}>
          <DisclosureMark open={props.expanded} />
        </If>
      </View>
      <Icon
        name={toolIcon(props.tool, title().name)}
        size={icon.md}
        tone="muted"
      />
      <If
        when={props.compact}
        else={
          <>
            <Label
              variant="caption"
              mono
              weight={weight.strong}
              lines={1}
              style={{ flexShrink: 1 }}
            >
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
          </>
        }
      >
        <If
          when={running()}
          else={
            <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
              {label()}
            </Label>
          }
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <ThinkingShimmer text={label()} variant="small" lines={1} />
          </View>
        </If>
      </If>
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
      <If when={props.compact !== true}>
        <Badge
          size="caption"
          label={status()}
          textTone={failed() ? "red" : running() ? "blue" : "mutedInk"}
        />
        <If when={duration()}>
          {(value) => (
            <Label variant="caption" mono tone="muted">
              {value()}
            </Label>
          )}
        </If>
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
