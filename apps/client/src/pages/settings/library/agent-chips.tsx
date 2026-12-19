import type { JSX } from "nsh";
import { View } from "nsh";
import { AgentFace } from "../../../components/agent-face";
import { canHover, touchScreen } from "../../../components/menu";
import { colors, row } from "../../../components/theme";
import {
  avatar,
  control,
  opacity,
  space,
  weight,
} from "../../../components/tokens";
import { corner, Skin } from "../../../components/window-style";
import { uiText } from "../../../i18n";
import { createPressable } from "../../../ui/behaviors";
import { Label } from "../../../ui/text";

/** Who can be given a skill or a server, as a row's list of chips shows it. */
export interface ChipAgent {
  id: string;
  name: string;
}

/**
 * One chip of the row: an agent's face and name, lit while it is ticked; a press ticks or
 * unticks it. Built on `createPressable`, as `ui/chip.tsx` is, with room for the face.
 */
export function AgentChip(props: {
  face?: string | null | undefined;
  label: string;
  selected: boolean;
  /** It takes no press: read as its name and why it takes none. */
  why?: string | undefined;
  testID?: string | undefined;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  const blocked = (): boolean => props.why !== undefined;
  const press = createPressable({
    label: () => (blocked() ? `${props.label}: ${props.why}` : props.label),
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
        paddingLeft: space[4],
        paddingRight: space[8],
        gap: space[4],
        borderWidth: 1,
        borderColor: props.selected ? c().ink : c().strong,
        borderRadius: corner(skin(), "sm"),
        backgroundColor: props.selected ? c().selected : undefined,
        opacity: blocked() ? opacity.disabled : 1,
        cursor: blocked() ? "default" : "pointer",
        flexShrink: 0,
        ...(canHover ? press.fade() : {}),
      }}
    >
      <If when={props.face !== undefined && props.face !== null}>
        {() => <AgentFace id={props.face ?? undefined} size={avatar.sm} />}
      </If>
      <Label
        variant="small"
        weight={props.selected ? weight.strong : weight.regular}
        lines={1}
      >
        {props.label}
      </Label>
    </View>
  );
}

/**
 * The agents a thing is given to, one chip each, ticking in place: what a row's list and an
 * editor both show instead of a checkbox a dialog away. `all` puts a chip first that gives it to
 * every agent or takes it from all.
 */
export function AgentChips(props: {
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
  const ticked = (): Set<string> => new Set(props.ticked);
  /** Those that can be ticked: "All" gives it to them, and to nobody who cannot. */
  const able = (): ChipAgent[] =>
    props.agents.filter((agent) => props.blocked?.(agent.id) === undefined);
  const everyone = (): boolean =>
    able().length > 0 && able().every((agent) => ticked().has(agent.id));
  const toggle = (id: string): void => {
    if (props.disabled) {
      return;
    }
    const now = ticked();
    if (now.has(id)) {
      now.delete(id);
    } else {
      now.add(id);
    }
    props.onChange([...now]);
  };
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space[4],
      }}
    >
      <If when={props.all && props.agents.length > 1}>
        <AgentChip
          testID={props.id?.("all")}
          label={uiText("libraryEveryAgent")}
          selected={everyone()}
          onPress={() =>
            props.onChange(everyone() ? [] : able().map((agent) => agent.id))
          }
        />
      </If>
      <Each of={props.agents} key={(agent) => agent.id}>
        {(agent) => (
          <AgentChip
            testID={props.id?.(agent().id)}
            face={agent().id}
            label={agent().name}
            selected={ticked().has(agent().id)}
            why={props.blocked?.(agent().id)}
            onPress={() => toggle(agent().id)}
          />
        )}
      </Each>
    </View>
  );
}
