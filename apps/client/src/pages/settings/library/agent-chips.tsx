import type { JSX } from "nsh";
import { cleanup, signal, View } from "nsh";
import { runtimeLogo } from "../../../components/runtime-logos";
import { LetterBox } from "../section";
import { AgentFace } from "../../../components/agent-face";
import { canHover, touchScreen } from "../../../components/menu";
import { colors, row } from "../../../components/theme";
import {
  avatar,
  control,
  opacity,
  radius,
  space,
  weight,
} from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { createPressable } from "../../../ui/behaviors";
import { Label } from "../../../ui/text";

export function TargetFace(props: { id: string; size?: number }) {
  const runtime = () => props.id.slice(8);
  const faceSize = () => props.size ?? avatar.sm;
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

/** Max agent icons drawn inline on a compact list row before collapsing the rest into +N. */
const MAX_INLINE_FACES = 5;

/**
 * Compact inline agent icons for a library list row: shows small logos/avatars of enabled
 * agents/runtimes, caps overflow with `+N`, or shows `emptyLabel` when none are enabled.
 */
export function AssignedAgentIcons(props: {
  agents: readonly ChipAgent[];
  ticked: readonly string[];
  emptyLabel: string;
  testID?: string;
}): JSX.Element {
  const enabled = () =>
    props.agents.filter((agent) => assignedTo(agent, props.ticked));
  const visible = () => enabled().slice(0, MAX_INLINE_FACES);
  const extra = () => Math.max(0, enabled().length - MAX_INLINE_FACES);
  return (
    <If
      when={enabled().length > 0}
      else={
        <Label variant="caption" tone="muted" lines={1}>
          {props.emptyLabel}
        </Label>
      }
    >
      <View
        testID={props.testID}
        role="text"
        accessible
        accessibilityLabel={enabled()
          .map((one) => one.name)
          .join(", ")}
        style={{
          ...row,
          gap: space[4],
          minWidth: 0,
          flexShrink: 1,
          overflow: "hidden",
        }}
      >
        <Each of={visible()} key={(agent) => agent.id}>
          {(agent) => (
            <View style={{ flexShrink: 0 }}>
              <TargetFace id={agent().id} size={avatar.sm} />
            </View>
          )}
        </Each>
        <If when={extra() > 0}>
          <Label variant="caption" tone="muted" lines={1}>
            {uiText("libraryMoreCount", { count: extra() })}
          </Label>
        </If>
      </View>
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
  return ids.filter((id) => id !== target.id && !target.legacy?.includes(id));
}
export interface ChipAgent {
  legacy?: readonly string[];
  id: string;
  name: string;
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
}) {
  const c = colors();
  const blocked = () => props.disabled === true || props.why !== undefined;
  const press = createPressable({
    label: () => (props.why ? `${props.label}: ${props.why}` : props.label),
    disabled: blocked,
    selected: () => props.selected,
    // It is already lit: a hover darkens nothing but its line.
    hoverBackground: () => (props.selected ? undefined : c().selected),
    onPress: props.onPress,
  });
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
      // A finger gets 44 though the chip is 24.
      hitSlop={touchScreen ? (control.touch - space[24]) / 2 : undefined}
      style={{
        ...row,
        height: space[24],
        width: props.compact ? space[24] : undefined,
        justifyContent: props.compact ? "center" : undefined,
        paddingLeft: props.compact ? 0 : space[4],
        paddingRight: props.compact ? 0 : space[8],
        gap: space[4],
        borderWidth: 1,
        borderColor: props.selected ? c().ink : c().strong,
        borderRadius: radius.sm,
        backgroundColor: props.selected
          ? c().selected
          : props.compact
            ? c().surface
            : undefined,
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
              opacity: props.compact && !props.selected ? opacity.disabled : 1,
            }}
          >
            <TargetFace id={props.face ?? ""} />
          </View>
        )}
      </If>
      <If when={!props.compact}>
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
 * The agents a thing is given to, one chip each, ticking in place: what a row's list and an
 * editor both show instead of a checkbox a dialog away. `all` puts a chip first that gives it to
 * every agent or takes it from all.
 */
export function AgentChips(props: {
  compact?: boolean;
  agents: readonly ChipAgent[];
  ticked: readonly string[];
  /** Why an agent cannot be ticked, where it cannot; undefined where it can. */
  blocked?: ((id: string) => string | undefined) | undefined;
  disabled?: boolean;
  all?: boolean;
  /** The id of each chip, for a test: the agent's, or `all`. */
  id?: ((agent: string) => string) | undefined;
  onChange: (ticked: string[]) => void;
}): JSX.Element {
  const expanded = signal(false);
  // Give a quick click time to land before spreading the icons under the pointer.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const collapse = () => {
    clearTimeout(timer);
    expanded.set(false);
  };
  cleanup(() => clearTimeout(timer));

  /** Those that can be ticked: "All" gives it to them, and to nobody who cannot. */
  const able = () =>
    props.agents.filter((agent) => props.blocked?.(agent.id) === undefined);
  const everyone = () =>
    able().length > 0 &&
    able().every((agent) => assignedTo(agent, props.ticked));
  const toggle = (target: ChipAgent) => {
    if (props.disabled) return;
    props.onChange(
      assignedTo(target, props.ticked)
        ? withoutTarget(target, props.ticked)
        : [...props.ticked, target.id],
    );
  };
  return (
    <View
      onMouseEnter={() => {
        if (props.compact && canHover)
          timer = setTimeout(() => expanded.set(true), 180);
      }}
      onMouseLeave={collapse}
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: props.compact ? 0 : space[4],
      }}
    >
      <If when={props.all && props.agents.length > 1}>
        <AgentChip
          testID={props.id?.("all")}
          label={uiText("libraryEveryAgent")}
          disabled={props.disabled || able().length === 0}
          selected={everyone()}
          onPress={() =>
            props.onChange(everyone() ? [] : able().map((agent) => agent.id))
          }
        />
      </If>
      <Each of={props.agents} key={(agent) => agent.id}>
        {(agent) => (
          <View
            style={{
              marginLeft:
                props.compact &&
                canHover &&
                !expanded() &&
                agent().id !== props.agents[0]?.id
                  ? -space[8]
                  : props.compact
                    ? space[4]
                    : 0,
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
              onPress={() => toggle(agent())}
            />
          </View>
        )}
      </Each>
    </View>
  );
}
