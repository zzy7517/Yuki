import {
  ActionMenu,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  StatusDot,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import {
  type ImageAsset,
  type JSX,
  type ViewRef,
  type ViewStyle,
  Image,
  View,
} from "nsh";

import { canHover } from "../../ui/pointer";

import { logoSource } from "../../components/model-logos";

export { SectionHeader, WarningLine } from "../../ui";

/** A row's status column, wide enough for its dot and word. */
const statusLaneWidth = 100;

/** The box a row's leading avatar, logo or glyph sits in when it is not the default 24. */
export const leadingBoxWidth = 28;

/** An empty pane says so right under its header, in line with it: an `EmptyState`'s inset in
 * Settings. */
export const emptyStyle: ViewStyle = {
  paddingVertical: space[24],
  paddingHorizontal: space[16],
};

export interface EntityStatus {
  label: string;
  color: string;
  /** The state is under way: its dot breathes (DESIGN §9). */
  running?: boolean;
  /** The state failed or is blocked: its dot is a cross, not only red (DESIGN §9). */
  failed?: boolean;
}

/** The 100px status lane of an entity row: a 6px square and a short label. */
export function StatusLane(props: {
  status?: EntityStatus;
  width?: number;
}): JSX.Element {
  return (
    <View
      style={{
        ...row,
        width: props.width ?? statusLaneWidth,
        height: space[20],
        gap: space[4],
        flexShrink: 0,
      }}
    >
      <If when={props.status}>
        {(status) => (
          <>
            <StatusDot
              color={status().color}
              running={status().running}
              failed={status().failed}
            />
            <Label variant="small" tone="mutedInk" lines={1}>
              {status().label}
            </Label>
          </>
        )}
      </If>
    </View>
  );
}

/** The phone's status line under an entity's name: a 6px square and a short label. */
export function StatusLine(props: { status: EntityStatus }): JSX.Element {
  return (
    <View style={{ ...row, height: space[16], gap: space[4], flexShrink: 0 }}>
      <StatusDot
        color={props.status.color}
        running={props.status.running}
        failed={props.status.failed}
      />
      <Label variant="small" tone="mutedInk" lines={1}>
        {props.status.label}
      </Label>
    </View>
  );
}

/**
 * One thing in a settings list: a 24px leading slot, the name and its meta, the status lane, and a
 * 24px trailing slot holding the row's menu or a caret.
 */
export function EntityRow(props: {
  title: string;
  leading?: JSX.Element;
  /** The leading slot's side: 24, or 28 for the tablet's agent avatars. */
  leadingSize?: number;
  meta?: JSX.Element | string;
  /** Let phone metadata use the full width beneath the title and status. */
  wideMeta?: boolean;
  titleTone?: "ink" | "muted";
  strike?: boolean;
  lane?: boolean;
  laneWidth?: number;
  status?: EntityStatus;
  menuLabel?: string;
  menu?: JSX.Element;
  /** The menu opens nothing while one of its actions is under way. */
  menuDisabled?: boolean;
  caret?: boolean;
  /** Whether this row sits inside a `SettingGroup` card (so its bottom rule is omitted). */
  grouped?: boolean;
  /** The phone stacks the status under the name instead of a lane; its trailing slot is 28px tall
   * and only there for a caret. */
  stacked?: boolean;
  onPress?: () => void;
  /** The pressable part, e.g. to take focus back when a detail closes. */
  controlRef?: (node: ViewRef) => void;
  /** Read instead of the title, when the row says more than its name. */
  accessibilityLabel?: string;
}): JSX.Element {
  const c = colors();
  const hasMenu = (): boolean => Boolean(props.menu && props.stacked !== true);
  const trailingHeight = (): 24 | 28 => (props.stacked === true ? 28 : 24);
  const title = (): JSX.Element => (
    <Label
      weight={weight.regular}
      tone={props.titleTone ?? "ink"}
      style={{
        ...(props.wideMeta === true ? { flexShrink: 1 } : {}),
        ...(props.strike === true
          ? { textDecorationLine: "line-through" as const }
          : {}),
      }}
    >
      {props.title}
    </Label>
  );
  return (
    // The hover is the whole row's and the button fills it, padding inside, up to the rule;
    // the menu sits over the button's right padding, beside it rather than inside it.
    <View
      hoverStyle={
        props.onPress && canHover
          ? { backgroundColor: c().selectedSoft }
          : undefined
      }
      style={{
        flexShrink: 0,
        borderBottomWidth: props.grouped === true ? 0 : 1,
        borderColor: c().border,
        ...hoverFade(),
      }}
    >
      <View
        ref={(node) => props.controlRef?.(node)}
        role={props.onPress ? "button" : undefined}
        accessibilityLabel={
          props.onPress
            ? (props.accessibilityLabel ?? props.title)
            : props.accessibilityLabel
        }
        onPress={props.onPress}
        focusVisibleStyle={props.onPress ? focusRing(c(), "inset") : undefined}
        style={{
          ...row,
          alignItems: "flex-start",
          minWidth: 0,
          minHeight: hasMenu() ? space[8] + control.sm + space[8] : undefined,
          gap: space[8],
          paddingLeft: space[16],
          paddingRight: hasMenu()
            ? space[16] + control.sm + space[8]
            : space[16],
          paddingVertical: space[8],
          cursor: props.onPress ? "pointer" : undefined,
        }}
      >
        <If when={props.leading}>
          <View
            style={{
              width: props.leadingSize ?? space[24],
              height: props.leadingSize ?? space[24],
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {props.leading}
          </View>
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <If when={props.wideMeta} else={title()}>
            <View style={{ ...row, justifyContent: "space-between" }}>
              {title()}
              <If when={props.status}>
                {(status) => <StatusLine status={status()} />}
              </If>
            </View>
          </If>
          <If when={props.stacked === true ? props.status : undefined}>
            {(status) => <StatusLine status={status()} />}
          </If>
          <If when={typeof props.meta === "string"}>
            <Label variant="small" tone="muted">
              {props.meta as string}
            </Label>
          </If>
          <If when={props.meta !== undefined && typeof props.meta !== "string"}>
            {props.meta}
          </If>
        </View>
        <If
          when={
            props.lane !== false &&
            props.stacked !== true &&
            props.wideMeta !== true
          }
        >
          <StatusLane status={props.status} width={props.laneWidth} />
        </If>
        <If when={!hasMenu() && (props.stacked !== true || props.caret)}>
          <View
            style={{
              width: space[24],
              height: trailingHeight(),
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <If when={props.caret}>
              <Icon name="right" size={icon.md} tone="mutedInk" />
            </If>
          </View>
        </If>
      </View>
      <If when={hasMenu()}>
        <View style={{ position: "absolute", top: space[8], right: space[16] }}>
          <ActionMenu
            label={props.menuLabel ?? props.title}
            disabled={props.menuDisabled}
            triggerStyle={{
              minWidth: space[24],
              width: space[24],
              height: space[24],
              paddingHorizontal: 0,
            }}
            // The row under it is already highlighted: a step darker, so the menu reads as its own target.
            triggerHoverStyle={
              props.onPress ? { backgroundColor: c().border } : undefined
            }
          >
            {props.menu}
          </ActionMenu>
        </View>
      </If>
    </View>
  );
}

/** Small library rows and detail headers use a transport or skill symbol when no brand is available. */
export function LibraryGlyph(props: {
  kind: "terminal" | "globe" | "book";
  size?: "sm" | "md" | "lg";
}): JSX.Element {
  const c = colors();
  const box = (): 24 | 32 | 40 =>
    props.size === "lg"
      ? space[40]
      : props.size === "md"
        ? space[32]
        : space[24];
  const corner = (): 16 | 6 | 10 =>
    props.size === "lg"
      ? radius.lg
      : props.size === "md"
        ? radius.md
        : radius.sm;
  const glyph = (): 16 | 20 => (props.size === "lg" ? icon.lg : icon.md);
  return (
    <View
      style={{
        width: box(),
        height: box(),
        alignItems: "center",
        justifyContent: "center",
        borderRadius: corner(),
        borderWidth: props.size ? 1 : 0,
        borderColor: c().border,
        backgroundColor: c().selected,
        flexShrink: 0,
      }}
    >
      <Icon name={props.kind} size={glyph()} tone="mutedInk" />
    </View>
  );
}

/** A logo at 60% of the box size, or the name's first letter. */
export function LetterBox(props: {
  bare?: boolean;
  name: string;
  size?: number;
  logo?: string | ImageAsset | undefined;
}): JSX.Element {
  const c = colors();
  const size = (): number => props.size ?? 24;
  return (
    <View
      style={{
        width: size(),
        height: size(),
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: props.bare === true ? 0 : border.hair,
        borderColor: c().border,
        borderRadius: props.bare === true ? undefined : radius.sm,
        backgroundColor: props.bare === true ? undefined : c().surface,
      }}
    >
      <If
        when={props.logo}
        else={
          <Label variant="small" weight={weight.strong}>
            {props.name.slice(0, 1).toUpperCase()}
          </Label>
        }
      >
        {(logo) => (
          <Image
            src={logoSource(logo(), c().ink)}
            fadeDuration={0}
            style={{
              width: props.bare === true ? size() : Math.round(size() * 0.6),
              height: props.bare === true ? size() : Math.round(size() * 0.6),
            }}
          />
        )}
      </If>
    </View>
  );
}
