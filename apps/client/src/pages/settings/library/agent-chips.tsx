import {
  SmoothScroll,
  colors,
  focusRing,
  row,
  avatar,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
  Popover,
  Icon,
  Label,
} from "../../../ui";
import { type JSX, cleanup, signal, View } from "nsh";

import { runtimeLogo } from "../../../components/runtime-logos";
import { LetterBox } from "../section";
import { AgentFace } from "../../../components/agent-face";
import { canHover, touchScreen } from "../../../ui/pointer";

import { uiText } from "../../../i18n";

import { createPressable } from "../../../ui/behaviors";

export function TargetFace(props: { id: string; size?: number }): JSX.Element {
  const runtime = (): string => props.id.slice(8);
  const faceSize = (): number => props.size ?? avatar.sm;
  return (
    <If
      when={props.id.startsWith("runtime:")}
      else={<AgentFace id={props.id} size={faceSize()} />}
    >
      <LetterBox
        bare
        name={runtime()}
        size={faceSize()}
        logo={runtimeLogo(runtime(), runtime())}
      />
    </If>
  );
}

/** Preserve existing per-agent grants until the user explicitly changes that runtime. */
export function assignedTo(
  target: ChipAgent | undefined,
  ids: readonly string[],
): boolean {
  return (
    target !== undefined &&
    (ids.includes(target.id) ||
      target.legacy?.some((id) => ids.includes(id)) === true)
  );
}

export function withoutTarget(
  target: ChipAgent,
  ids: readonly string[],
): string[] {
  return ids.filter(
    (id) => id !== target.id && target.legacy?.includes(id) !== true,
  );
}

/** Preserve ticked ids that do not belong to any managed target (e.g. hidden uninstalled or blocked targets). */
export function preservedTargets(
  targets: readonly ChipAgent[],
  ids: readonly string[],
): string[] {
  return ids.filter(
    (id) => !targets.some((target) => assignedTo(target, [id])),
  );
}

export interface ChipAgent {
  legacy?: readonly string[];
  id: string;
  name: string;
  runtime?: string;
}

/** Per-target sharing metadata for runtime/agent sharing controls. */
export interface ShareTargetState {
  /** Lit because this runtime owns the original config/skill, shares `~/.agents/skills`, or Yuki synced it. */
  active: boolean;
  /** Cannot be turned off or overwritten from Yuki: clicking explains why. */
  locked?: "native" | "shared" | "diff" | undefined;
  /** Cannot be toggled at all (not installed, no skills folder, remote machine, etc.). */
  blocked?: string | undefined;
  /** Sync failed for this runtime (conflict, unreadable file, etc.). */
  error?: string | undefined;
}

/** Max active runtime icons rendered inline on a compact list row before collapsing to `+N`. */
const MAX_ROW_ICONS = 4;
/** Width and max scroll height of the on-demand Agent / Runtime share popover (on the 4px design grid). */
const sharePopupWidth = 224;
const sharePopupMaxHeight = 280;

/**
 * Pure static display of ONLY the runtimes/agents where an item is currently active.
 * Contains zero pressables, hover states, or animations so long lists stay fast.
 */
export function ActiveRuntimeIcons(props: {
  agents: readonly ChipAgent[];
}): JSX.Element {
  const shown = (): ChipAgent[] => props.agents.slice(0, MAX_ROW_ICONS);
  const extra = (): number => Math.max(0, props.agents.length - MAX_ROW_ICONS);
  return (
    <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
      <Each of={shown()} key={(agent) => agent.id}>
        {(agent) => <TargetFace id={agent().id} size={avatar.sm} />}
      </Each>
      <If when={extra() > 0}>
        <Label variant="caption" tone="muted" lines={1}>
          {uiText("libraryMoreCount", { count: extra() })}
        </Label>
      </If>
    </View>
  );
}

/**
 * Compact row-trailing runtime display + single on-demand share popover.
 * At rest (`open === false`), mounts zero `Popover` or menu nodes — only the active runtime icons
 * (or a compact `+` icon when shared with none). Opening mounts one anchored checklist popover so
 * users can toggle multiple runtimes directly from the list without paying `rows × 8` button cost.
 */
export function RowShareControl(props: {
  agents: readonly ChipAgent[];
  activeAgents: readonly ChipAgent[];
  open: boolean;
  disabled?: boolean | undefined;
  triggerTestID?: string | undefined;
  optionTestID?: ((id: string) => string) | undefined;
  stateOf: (agent: ChipAgent) => ShareTargetState;
  onOpenChange: (open: boolean) => void;
  onToggle: (agent: ChipAgent, next: boolean) => void;
  onLocked?:
    | ((agent: ChipAgent, kind: "native" | "shared" | "diff") => void)
    | undefined;
}): JSX.Element {
  const c = colors();
  const isRuntimeMode = (): boolean =>
    props.agents.some((agent) => agent.id.startsWith("runtime:"));

  const triggerLabel = (): string => {
    if (props.activeAgents.length === 0) {
      return uiText("libraryShareAgents");
    }
    return props.activeAgents.map((agent) => agent.name).join(", ");
  };

  // `nsh/base` `Popover` already toggles its trigger on press via `onOpenChange`; only attach
  // our own `onPress` in the closed fallback branch so clicking the open trigger never double-fires.
  const trigger = (closedFallback: boolean): JSX.Element => (
    <View
      testID={props.triggerTestID}
      role="button"
      accessibilityLabel={triggerLabel()}
      accessibilityState={{
        expanded: props.open,
        disabled: props.disabled === true,
      }}
      onPress={
        closedFallback
          ? (): void => {
              if (props.disabled === true) {
                return;
              }
              props.onOpenChange(true);
            }
          : undefined
      }
      hoverStyle={
        canHover && props.disabled !== true
          ? { backgroundColor: c().selectedSoft }
          : undefined
      }
      focusVisibleStyle={focusRing(c())}
      hitSlop={touchScreen ? space[8] : undefined}
      style={{
        ...row,
        minHeight: space[24],
        minWidth: space[24],
        paddingHorizontal: space[4],
        borderRadius: radius.sm,
        justifyContent: "center",
        alignItems: "center",
        backgroundColor: props.open ? c().selected : undefined,
        opacity: props.disabled === true ? opacity.disabled : 1,
        cursor: props.disabled === true ? "default" : "pointer",
        flexShrink: 0,
      }}
    >
      <If
        when={props.activeAgents.length > 0}
        else={<Icon name="plus" size={icon.sm} tone="faint" />}
      >
        <ActiveRuntimeIcons agents={props.activeAgents} />
      </If>
    </View>
  );

  const hintOf = (state: ShareTargetState): string | undefined => {
    if (state.locked === "native") {
      return uiText("mcpNativeSource");
    }
    if (state.locked === "shared") {
      return uiText("librarySharedDir");
    }
    if (state.locked === "diff") {
      return uiText("mcpDiffTag");
    }
    if (state.blocked !== undefined) {
      return state.blocked;
    }
    if (state.error !== undefined) {
      return uiText("mcpSyncFailed");
    }
    return undefined;
  };

  return (
    <If when={props.open} else={trigger(true)}>
      <Popover
        open={props.open}
        placement="bottom"
        align="end"
        elevation="popover"
        popupStyle={{
          width: sharePopupWidth,
          paddingVertical: space[4],
        }}
        onOpenChange={props.onOpenChange}
        trigger={trigger(false)}
      >
        <View
          style={{ paddingHorizontal: space[12], paddingVertical: space[4] }}
        >
          <Label variant="caption" tone="muted" lines={1}>
            {uiText(
              isRuntimeMode()
                ? "librarySharePopoverTitle"
                : "librarySharePopoverTitleAgents",
            )}
          </Label>
        </View>
        <SmoothScroll style={{ maxHeight: sharePopupMaxHeight }}>
          <Each of={props.agents} key={(agent) => agent.id}>
            {(agent) => {
              const state = (): ShareTargetState => props.stateOf(agent());
              const blocked = (): boolean =>
                props.disabled === true || state().blocked !== undefined;
              const hint = (): string | undefined => hintOf(state());
              const rowLabel = (): string => {
                const base = agent().name;
                const extra = hint();
                return extra === undefined ? base : `${base}: ${extra}`;
              };
              return (
                <View
                  testID={props.optionTestID?.(agent().id)}
                  role="checkbox"
                  accessibilityLabel={rowLabel()}
                  accessibilityState={{
                    checked: state().active,
                    disabled: blocked(),
                  }}
                  onPress={() => {
                    const st = state();
                    if (props.disabled === true || st.blocked !== undefined) {
                      return;
                    }
                    if (st.locked !== undefined) {
                      props.onLocked?.(agent(), st.locked);
                      return;
                    }
                    props.onToggle(agent(), !st.active);
                  }}
                  hoverStyle={
                    canHover && !blocked()
                      ? { backgroundColor: c().selectedSoft }
                      : undefined
                  }
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    minHeight: touchScreen ? control.touch : control.lg,
                    paddingHorizontal: space[12],
                    gap: space[8],
                    opacity: blocked() ? opacity.disabled : 1,
                    cursor: blocked() ? "default" : "pointer",
                  }}
                >
                  <View
                    style={{
                      width: icon.md,
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    <If when={state().active}>
                      <Icon name="check" size={icon.sm} tone="ink" />
                    </If>
                    <If when={!state().active && state().locked === "diff"}>
                      <Icon name="warning" size={icon.sm} tone="warningInk" />
                    </If>
                  </View>
                  <TargetFace id={agent().id} size={avatar.sm} />
                  <Label
                    variant="small"
                    weight={state().active ? weight.medium : weight.regular}
                    tone={blocked() ? "muted" : "ink"}
                    lines={1}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {agent().name}
                  </Label>
                  <If when={hint() !== undefined}>
                    <Label
                      variant="caption"
                      tone={
                        state().locked === "diff"
                          ? "warningInk"
                          : state().error !== undefined
                            ? "red"
                            : "muted"
                      }
                      lines={1}
                    >
                      {hint() ?? ""}
                    </Label>
                  </If>
                </View>
              );
            }}
          </Each>
        </SmoothScroll>
      </Popover>
    </If>
  );
}

/**
 * One chip of the row: an agent's face and name, lit while it is ticked; a press ticks or
 * unticks it. Built on `createPressable`, as `ui/chip.tsx` is, with room for the face.
 */
export function AgentChip(props: {
  compact?: boolean | undefined;
  disabled?: boolean | undefined;
  face?: string | null | undefined;
  label: string;
  selected: boolean;
  /** It takes no press: read as its name and why it takes none. */
  why?: string | undefined;
  testID?: string | undefined;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const blocked = (): boolean =>
    props.disabled === true || props.why !== undefined;
  const press = createPressable({
    label: () =>
      props.why !== undefined && props.why !== ""
        ? `${props.label}: ${props.why}`
        : props.label,
    disabled: blocked,
    selected: () => props.selected,
    hoverBackground: () => (props.selected ? undefined : c().selected),
    onPress: props.onPress,
  });
  const resolveBackgroundColor = (): string | undefined => {
    if (props.selected) {
      return c().selected;
    }
    return props.compact === true ? c().surface : undefined;
  };
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      hitSlop={touchScreen ? (control.touch - space[24]) / 2 : undefined}
      style={{
        ...row,
        height: space[24],
        width: props.compact === true ? space[24] : undefined,
        justifyContent: props.compact === true ? "center" : undefined,
        paddingLeft: props.compact === true ? 0 : space[4],
        paddingRight: props.compact === true ? 0 : space[8],
        gap: space[4],
        borderWidth: 1,
        borderColor: props.selected ? c().ink : c().strong,
        borderRadius: radius.sm,
        backgroundColor: resolveBackgroundColor(),
        opacity: blocked() ? opacity.disabled : 1,
        cursor: blocked() ? "default" : "pointer",
        flexShrink: 0,
        ...(canHover ? press.fade() : {}),
      }}
    >
      <If when={props.face !== undefined && props.face !== null}>
        {() => (
          <View
            style={{
              opacity:
                props.compact === true && !props.selected
                  ? opacity.disabled
                  : 1,
            }}
          >
            <TargetFace id={props.face ?? ""} />
          </View>
        )}
      </If>
      <If when={props.compact !== true}>
        <Label
          variant="small"
          weight={props.selected ? weight.strong : weight.regular}
          lines={1}
        >
          {props.label}
        </Label>
      </If>
    </View>
  );
}

/**
 * The agents a thing is given to, one chip each, ticking in place: used inside the server editor
 * dialog and similar forms.
 */
export function AgentChips(props: {
  compact?: boolean;
  agents: readonly ChipAgent[];
  ticked: readonly string[];
  blocked?: ((id: string) => string | undefined) | undefined;
  disabled?: boolean;
  all?: boolean;
  id?: ((agent: string) => string) | undefined;
  onChange: (ticked: string[]) => void;
}): JSX.Element {
  const expanded = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const collapse = (): void => {
    clearTimeout(timer);
    expanded.set(false);
  };
  cleanup(() => {
    clearTimeout(timer);
  });

  const chipMargin = (id: string): number => {
    if (props.compact !== true) {
      return 0;
    }
    return canHover && !expanded() && id !== props.agents.at(0)?.id
      ? -space[8]
      : space[4];
  };
  const able = (): ChipAgent[] =>
    props.agents.filter((agent) => props.blocked?.(agent.id) === undefined);
  const everyone = (): boolean =>
    able().length > 0 &&
    able().every((agent) => assignedTo(agent, props.ticked));
  const toggle = (target: ChipAgent): void => {
    if (props.disabled === true) {
      return;
    }
    props.onChange(
      assignedTo(target, props.ticked)
        ? withoutTarget(target, props.ticked)
        : [...props.ticked, target.id],
    );
  };
  return (
    <View
      onMouseEnter={() => {
        if (props.compact === true && canHover) {
          timer = setTimeout(() => {
            expanded.set(true);
          }, 180);
        }
      }}
      onMouseLeave={collapse}
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: props.compact === true ? 0 : space[4],
      }}
    >
      <If when={props.all && props.agents.length > 1}>
        <AgentChip
          testID={props.id?.("all")}
          label={uiText("libraryEveryAgent")}
          disabled={(props.disabled ?? false) || able().length === 0}
          selected={everyone()}
          onPress={() => {
            const managed = able();
            const preserved = preservedTargets(managed, props.ticked);
            props.onChange(
              everyone()
                ? preserved
                : [...preserved, ...managed.map((agent) => agent.id)],
            );
          }}
        />
      </If>
      <Each of={props.agents} key={(agent) => agent.id}>
        {(agent) => (
          <View
            style={{
              marginLeft: chipMargin(agent().id),
            }}
          >
            <AgentChip
              testID={props.id?.(agent().id)}
              disabled={props.disabled}
              compact={props.compact}
              face={agent().id}
              label={agent().name}
              selected={assignedTo(agent(), props.ticked)}
              why={props.blocked?.(agent().id)}
              onPress={() => {
                toggle(agent());
              }}
            />
          </View>
        )}
      </Each>
    </View>
  );
}
