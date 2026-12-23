import type { JSX } from "nsh";
import { cleanup, signal, View } from "nsh";
import { runtimeLogo } from "../../../components/runtime-logos";
import { LetterBox } from "../section";
import { AgentFace } from "../../../components/agent-face";
import { canHover, touchScreen } from "../../../components/menu";
import { colors, row } from "../../../components/theme";
import {
  avatar,
  border,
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
  runtime?: string;
}

/** Per-target sharing metadata for inline clickable runtime chips. */
export interface ShareTargetState {
  /** Lit because this runtime owns the original config/skill, shares `~/.agents/skills`, or Yuki synced it. */
  active: boolean;
  /** Cannot be turned off from Yuki (native owner or `~/.agents/skills` reader): clicking explains why. */
  locked?: "native" | "shared" | undefined;
  /** Cannot be toggled at all (not installed, no skills folder, remote machine, etc.). */
  blocked?: string | undefined;
  /** Sync failed for this runtime (conflict, unreadable file, etc.). */
  error?: string | undefined;
}

/**
 * Direct clickable runtime/agent sharing chips rendered underneath each unified list row.
 * Every chip is an active control: native/shared runtimes start lit with clear source semantics,
 * and clicking any other runtime toggles sharing immediately without any intermediate "Bring in" step.
 */
export function RuntimeShareChips(props: {
  agents: readonly ChipAgent[];
  stateOf: (agent: ChipAgent) => ShareTargetState;
  disabled?: boolean | undefined;
  testID?: ((id: string) => string) | undefined;
  onToggle: (agent: ChipAgent, next: boolean) => void;
  onLocked?:
    | ((agent: ChipAgent, kind: "native" | "shared") => void)
    | undefined;
}): JSX.Element {
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space[4],
      }}
    >
      <Each of={props.agents} key={(agent) => agent.id}>
        {(agent) => (
          <ShareChip
            agent={agent()}
            state={props.stateOf(agent())}
            disabled={props.disabled}
            testID={props.testID?.(agent().id)}
            onPress={() => {
              const st = props.stateOf(agent());
              if (st.blocked !== undefined || props.disabled) return;
              if (st.locked !== undefined) {
                props.onLocked?.(agent(), st.locked);
                return;
              }
              props.onToggle(agent(), !st.active);
            }}
          />
        )}
      </Each>
    </View>
  );
}

function ShareChip(props: {
  agent: ChipAgent;
  state: ShareTargetState;
  disabled?: boolean | undefined;
  testID?: string | undefined;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const blocked = () =>
    props.disabled === true || props.state.blocked !== undefined;
  const label = (): string => {
    const base = props.agent.name;
    if (props.state.blocked !== undefined) {
      return `${base}: ${props.state.blocked}`;
    }
    if (props.state.error !== undefined) {
      return `${base}: ${props.state.error}`;
    }
    if (props.state.locked === "native") {
      return uiText("libraryShareChipNative", { name: base });
    }
    if (props.state.locked === "shared") {
      return uiText("libraryShareChipShared", { name: base });
    }
    return base;
  };
  const press = createPressable({
    label,
    disabled: blocked,
    selected: () => props.state.active,
    hoverBackground: () => (props.state.active ? undefined : c().selected),
    onPress: props.onPress,
  });
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={label()}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      hitSlop={touchScreen ? (control.touch - space[24]) / 2 : undefined}
      style={{
        width: space[24],
        height: space[24],
        alignItems: "center",
        justifyContent: "center",
        borderWidth: border.hair,
        borderColor:
          props.state.error !== undefined
            ? c().red
            : props.state.active
              ? c().ink
              : c().strong,
        borderRadius: radius.sm,
        backgroundColor: props.state.active ? c().selected : c().surface,
        opacity: blocked() ? opacity.disabled : 1,
        cursor: blocked() ? "default" : "pointer",
        flexShrink: 0,
        ...(canHover ? press.fade() : {}),
      }}
    >
      <View
        style={{
          opacity: props.state.active ? 1 : opacity.disabled,
        }}
      >
        <TargetFace id={props.agent.id} size={avatar.sm} />
      </View>
    </View>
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
}) {
  const c = colors();
  const blocked = () => props.disabled === true || props.why !== undefined;
  const press = createPressable({
    label: () => (props.why ? `${props.label}: ${props.why}` : props.label),
    disabled: blocked,
    selected: () => props.selected,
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
  const collapse = () => {
    clearTimeout(timer);
    expanded.set(false);
  };
  cleanup(() => clearTimeout(timer));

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
