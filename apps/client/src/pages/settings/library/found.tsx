import type { JSX, ViewStyle } from "nsh";
import { effect, signal, untracked, View } from "nsh";
import { AgentFace } from "../../../components/agent-face";
import { hoverFade } from "../../../components/motion";
import {
  canHover,
  inSheet,
  MenuFrame,
  MenuRule,
  MenuRow,
  touchRow,
  touchSlop,
  touchScreen,
} from "../../../components/menu";
import { colors, focusRing, grow, row } from "../../../components/theme";
import {
  avatar,
  border,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../../components/tokens";
import { corner, Skin } from "../../../components/window-style";
import { uiText, useText } from "../../../i18n";
import {
  ActionItem,
  ActionMenu,
  Button,
  CheckControl,
  Icon,
  Label,
} from "../../../ui";
import type { ChipAgent } from "./agent-chips";

/**
 * What the two libraries (docs/DESIGN.md §17) do with what the agents already have of their own,
 * under "In your agents": say on a row who already has it, choose who gets it as it is brought
 * in, pick several to bring in together, and show one agent's rows.
 */

/** The picker's width as a popup: a face, a name and a line under it. */
const pickerWidth = 264;
/** A phone's picker sheet keeps the share of the screen a menu's sheet does. */
const sheetMinHeight = "50%";
/** The agent filter's popup: a name, and how many rows are the agent's. */
const filterWidth = 208;
/** The agent filter's trigger, so a long name does not push the search away. */
const filterMaxWidth = 176;

/** An agent's face in the box of a row's chip, without the name: lit, or faded. */
function FaceBox(props: {
  lit: boolean;
  testID?: string | undefined;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: space[24],
        height: space[24],
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: border.hair,
        borderColor: props.lit ? c().ink : c().strong,
        borderRadius: corner(skin(), "sm"),
        backgroundColor: props.lit ? c().selected : undefined,
        opacity: props.lit ? 1 : opacity.disabled,
      }}
    >
      {props.children}
    </View>
  );
}

/**
 * Who already has a skill or a server the agents have of their own: one face an agent, in the
 * box of a row's chip, lit for those that have it and faded for the rest. It is to be read: who
 * gets it is chosen where it is brought in.
 */
export function AgentFaces(props: {
  agents: readonly ChipAgent[];
  has: readonly string[];
  testID?: ((id: string) => string) | undefined;
}): JSX.Element {
  const mine = (): Set<string> => new Set(props.has);
  const names = (): string[] =>
    props.agents.flatMap((one) => (mine().has(one.id) ? [one.name] : []));
  return (
    <View
      role="text"
      accessible
      accessibilityLabel={
        names().length === 0
          ? undefined
          : uiText("libraryHasAgents", { agents: names().join(", ") })
      }
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space[4],
      }}
    >
      <Each of={props.agents} key={(one) => one.id}>
        {(one) => (
          <FaceBox testID={props.testID?.(one().id)} lit={mine().has(one().id)}>
            <AgentFace id={one().id} size={avatar.sm} />
          </FaceBox>
        )}
      </Each>
    </View>
  );
}

/** A row of the picker: a sheet's, as a menu's rows are, or a popup's. */
function pickerRow(): ViewStyle {
  const c = colors();
  return inSheet()
    ? {
        ...row,
        minHeight: touchRow,
        paddingHorizontal: space[16],
        paddingVertical: space[4],
        gap: space[12],
        borderTopWidth: border.hair,
        borderColor: c().border,
      }
    : {
        ...row,
        minHeight: touchScreen ? touchRow : space[32],
        paddingHorizontal: space[8],
        paddingVertical: space[4],
        gap: space[8],
      };
}

/** A rule between the picker's parts. */
function PickerRule(): JSX.Element {
  const c = colors();
  return (
    <MenuRule
      style={{
        height: border.hair,
        marginVertical: space[4],
        backgroundColor: c().border,
      }}
    />
  );
}

/** The picker's title where it has no header of its own: the first thing in a popup. A sheet's
 * is under its grabber. */
function Heading(props: { text: string }): JSX.Element {
  return (
    <If when={!inSheet()}>
      <View
        style={{
          paddingHorizontal: space[12],
          paddingTop: space[4],
          paddingBottom: space[8],
        }}
      >
        <Label variant="small" tone="muted" lines={1}>
          {props.text}
        </Label>
      </View>
    </If>
  );
}

/** One agent of the picker: its face, its name, and whether it is ticked. */
function AgentRow(props: {
  agent: ChipAgent;
  ticked: boolean;
  /** Said under the name: how the agent already has it, or why it cannot be given it. */
  note?: string | undefined;
  /** It takes no press: it already has it, or it cannot be given it. */
  fixed?: boolean;
  testID?: string | undefined;
  onToggle: () => void;
}): JSX.Element {
  return (
    <MenuRow
      label={props.agent.name}
      description={props.note}
      checked={props.ticked}
      disabled={props.fixed}
      closeOnSelect={false}
      style={pickerRow()}
      onSelect={props.onToggle}
    >
      <FaceBox testID={props.testID} lit={props.ticked}>
        <AgentFace id={props.agent.id} size={avatar.sm} />
      </FaceBox>
      <View style={{ flex: 1, minWidth: 0, gap: space[1] }}>
        <Label
          variant="small"
          weight={props.ticked ? weight.strong : weight.regular}
          tone={props.fixed && !props.ticked ? "muted" : "ink"}
          lines={1}
        >
          {props.agent.name}
        </Label>
        <If when={props.note}>
          {(note) => (
            <Label variant="small" tone="muted" lines={2}>
              {note()}
            </Label>
          )}
        </If>
      </View>
      <If when={props.ticked}>
        <Icon name="check" size={icon.sm} />
      </If>
    </MenuRow>
  );
}

/**
 * "Bring in" on a skill or a server the agents already have of their own: a menu of the agents
 * first, then the bringing in. Those that already have it stand first, ticked, said how they
 * have it, and take no press. The rest start as the host would have them unasked (the page's
 * `ticked`), and a press ticks or unticks one. The last row brings it in for the agents ticked,
 * and a press anywhere else brings nothing in. With no agent to give it to, it is the button
 * alone, and the host does as it would unasked.
 */
export function BringInMenu(props: {
  label: string;
  agents: readonly ChipAgent[];
  /** Those that already have it: said so, and not to be changed. */
  has: readonly string[];
  /** Ticked when the menu opens, among those that do not already have it. */
  ticked: readonly string[];
  /** Why an agent cannot be given it, where it cannot; undefined where it can. */
  blocked?: ((id: string) => string | undefined) | undefined;
  /** Said of an agent that already has it: how. */
  how: (agent: ChipAgent) => string;
  size?: number | undefined;
  disabled?: boolean;
  /** The id of each agent's row, for a test. */
  testID?: ((agent: string) => string) | undefined;
  /**
   * Brought in, for the agents ticked among those that do not already have it; with no agent
   * to choose from, `undefined`: the host does as it would unasked.
   */
  onBring: (agents: string[] | undefined) => void;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  const text = useText();
  const open = signal(false);
  const ticked = signal(new Set<string>());
  // Each time it opens, it starts from what the page says.
  effect(() => {
    if (!open()) {
      return;
    }
    untracked(() => ticked.set(new Set(props.ticked)));
  });
  const mine = (): Set<string> => new Set(props.has);
  const havers = (): ChipAgent[] =>
    props.agents.filter((one): boolean => mine().has(one.id));
  const others = (): ChipAgent[] =>
    props.agents.filter((one): boolean => !mine().has(one.id));
  const toggle = (id: string): void =>
    ticked.update((now) => {
      const next = new Set(now);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  const bring = (): void => props.onBring([...ticked()]);
  const size = (): number => props.size ?? control.sm;
  const title = uiText("libraryBringFor");
  if (props.agents.length === 0) {
    return (
      <Button
        label={props.label}
        size={size()}
        disabled={props.disabled}
        onPress={() => props.onBring(undefined)}
      />
    );
  }
  return (
    <MenuFrame
      align="end"
      scroll
      open={open()}
      onOpenChange={(next) => open.set(next)}
      popupStyle={{
        width: pickerWidth,
        paddingVertical: space[4],
        borderWidth: border.hair,
        borderColor: c().strong,
        backgroundColor: c().canvas,
      }}
      sheetStyle={{ minHeight: sheetMinHeight }}
      sheetHeader={
        <View
          style={{
            ...row,
            height: control.touch,
            paddingLeft: space[16],
            paddingRight: space[8],
          }}
        >
          <Label weight={weight.strong} lines={1} style={grow}>
            {title}
          </Label>
          <Button
            label={text("close")}
            icon="close"
            iconOnly
            iconSize={icon.md}
            tone="ghost"
            size={control.lg}
            onPress={() => open.set(false)}
          />
        </View>
      }
      // The frame opens and closes it, so the trigger itself presses nothing.
      trigger={
        <View
          role="button"
          accessibilityLabel={props.label}
          accessibilityState={{ expanded: open(), disabled: props.disabled }}
          hitSlop={touchSlop(size())}
          hoverStyle={
            canHover && !props.disabled
              ? { backgroundColor: c().selected }
              : undefined
          }
          focusVisibleStyle={focusRing(c())}
          style={{
            ...row,
            flexShrink: 0,
            height: size(),
            paddingHorizontal: space[8],
            gap: space[4],
            borderWidth: border.hair,
            borderColor: c().strong,
            borderRadius: corner(skin(), "md"),
            opacity: props.disabled ? opacity.disabled : undefined,
            cursor: props.disabled ? "default" : "pointer",
            ...hoverFade(),
          }}
        >
          <Label variant="small">{props.label}</Label>
          <Icon name="down" size={icon.sm} />
        </View>
      }
    >
      <Heading text={title} />
      <Each of={havers()} key={(one) => one.id}>
        {(one) => (
          <AgentRow
            agent={one()}
            ticked
            fixed
            note={props.how(one())}
            onToggle={() => undefined}
          />
        )}
      </Each>
      <If when={havers().length > 0 && others().length > 0}>
        <PickerRule />
      </If>
      <Each of={others()} key={(one) => one.id}>
        {(one) => (
          <AgentRow
            agent={one()}
            ticked={ticked().has(one().id)}
            note={props.blocked?.(one().id)}
            fixed={props.blocked?.(one().id) !== undefined}
            testID={props.testID?.(one().id)}
            onToggle={() => toggle(one().id)}
          />
        )}
      </Each>
      <PickerRule />
      <MenuRow label={props.label} style={pickerRow()} onSelect={bring}>
        <Icon name="plus" size={icon.md} />
        <Label weight={weight.strong} style={{ flex: 1 }}>
          {props.label}
        </Label>
      </MenuRow>
    </MenuFrame>
  );
}

/**
 * The bar over the rows picked under "In your agents": how many are picked, every one of them
 * at a press, and what is done with them.
 */
export function PickBar(props: {
  picked: number;
  shown: number;
  label: string;
  busy?: boolean;
  disabled?: boolean;
  onAll: (on: boolean) => void;
  onBring: () => void;
}): JSX.Element {
  const c = colors();
  const every = (): boolean => props.picked > 0 && props.picked >= props.shown;
  const all = uiText("libraryPickAll");
  return (
    <View
      style={{
        ...row,
        minHeight: touchScreen ? control.touch : space[32],
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[4],
        borderBottomWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
      }}
    >
      <CheckControl
        label={all}
        checked={every()}
        size={control.md}
        onChange={props.onAll}
      />
      <Label variant="small" weight={every() ? weight.strong : weight.regular}>
        {all}
      </Label>
      <Label variant="small" tone="muted" style={grow} lines={1}>
        {uiText("libraryPicked", { count: props.picked })}
      </Label>
      <Button
        label={props.label}
        tone="primary"
        size={control.sm}
        busy={props.busy}
        disabled={props.disabled || props.picked === 0}
        onPress={props.onBring}
      />
    </View>
  );
}

/**
 * Which agent's rows a library page shows: every agent's, or one agent's. Each choice says how
 * many rows are the agent's.
 */
export function AgentFilter(props: {
  agents: readonly ChipAgent[];
  /** How many rows the page has for an agent, or for every agent (`undefined`). */
  count: (id: string | undefined) => number;
  value: () => string | undefined;
  onChange: (id: string | undefined) => void;
}): JSX.Element {
  const chosen = (): ChipAgent | undefined =>
    props.agents.find((one): boolean => one.id === props.value());
  const every = uiText("libraryAgentFilter");
  return (
    <ActionMenu
      label={uiText("libraryAgentFilterMenu")}
      value={chosen() === undefined ? every : chosen()!.name}
      leading={
        chosen() === undefined ? undefined : (
          <AgentFace id={chosen()!.id} size={avatar.sm} />
        )
      }
      valueTone="ink"
      truncateValue
      popupWidth={filterWidth}
      triggerStyle={{
        height: control.md,
        maxWidth: filterMaxWidth,
        paddingHorizontal: space[8],
        gap: space[4],
      }}
    >
      <ActionItem
        label={every}
        detail={String(props.count(undefined))}
        checked={chosen() === undefined}
        onSelect={() => props.onChange(undefined)}
      />
      <Each of={props.agents} key={(one) => one.id}>
        {(one) => (
          <ActionItem
            label={one().name}
            detail={String(props.count(one().id))}
            checked={chosen()?.id === one().id}
            onSelect={() => props.onChange(one().id)}
          />
        )}
      </Each>
    </ActionMenu>
  );
}
