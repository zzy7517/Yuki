import { type JSX, context, View } from "nsh";
import type { IconName } from "./icons";
import { type Layout, type TextVariant, colors, row } from "./theme";

import { pickerTarget } from "./element-picker";

import { control, icon, sizes, space, weight } from "./tokens";
import { StatusDot } from "./status-dot";
import { BackButton } from "./button";
import { WindowChrome } from "./desktop-frame";
import { Label } from "./text";

/** Optional leading control injected by desktop Zen mode when the navigation sidebar is hidden. */
export const ZenHeaderLeading = context<() => JSX.Element | undefined>(
  () => undefined,
);

export function Header(props: {
  title: string;
  /** In the title's place: a control that names the page itself, such as the list's scope menu.
   * `title` still names the bar for a screen reader — the slot's own label says what the control
   * does, not which page it is on. */
  titleSlot?: JSX.Element;
  count?: number;
  /** The count's role (`small` by default); `body` draws it 6pt after the title. */
  countVariant?: TextVariant;
  subtitle?: string;
  subtitleTone?: "green" | "warning" | "muted";
  layout?: Layout;
  inset?: number;
  /** Right padding when the trailing control carries its own inset (a phone's 40pt button). */
  end?: number;
  /** A phone conversation's 44pt bar with a `body` title. */
  compact?: boolean;
  /** Drawn before the title, such as an avatar. */
  leading?: JSX.Element;
  dialog?: boolean;
  /** Bar fill; defaults to canvas on phones and dialogs, surface elsewhere. */
  background?: "canvas" | "surface" | "none";
  /** Bar height; defaults to 48 on phones (44 compact) and 40 elsewhere. */
  height?: number;
  /** The bottom border; on by default. */
  divider?: boolean;
  titleVariant?: TextVariant;
  titleWeight?: number;
  /** Gap between the bar's items; defaults to 4 on phones and 8 elsewhere. */
  gap?: number;
  backIcon?: IconName;
  backIconSize?: number;
  children?: JSX.Element;
  onBack?: () => void;
}): JSX.Element {
  const color = colors();
  const chrome = WindowChrome();
  const zenLeading = ZenHeaderLeading();
  const picker = pickerTarget("Header", "apps/client/src/ui/header.tsx");
  const phone = (): boolean => props.layout === "phone";
  const drag = (): boolean =>
    !phone() && props.dialog !== true && chrome().drag;
  const extraLeft = (): number =>
    !phone() && props.dialog !== true ? chrome().headerLeftInset : 0;
  const back = (): boolean => props.onBack !== undefined;
  // A phone top bar: 8pt insets around 40pt buttons, a `body` semibold title.
  const phoneBar = (): boolean =>
    phone() && props.compact !== true && props.dialog !== true;
  const fallbackInset = (): 16 | 8 | 24 =>
    phone() ? (back() ? space[8] : space[16]) : space[24];
  const paddingLeft = (): number => {
    if (phone() && back()) {
      return props.compact === true ? 0 : space[8];
    }
    const base = props.inset ?? fallbackInset();
    return extraLeft() > 0 ? Math.max(base, extraLeft()) : base;
  };
  const titleVariant = (): TextVariant => {
    if (props.titleVariant !== undefined) {
      return props.titleVariant;
    }
    if ((phone() && props.compact === true) || phoneBar()) {
      return "body";
    }
    return phone() || props.dialog === true ? "subtitle" : "body";
  };
  const resolveHeight = (): number => {
    if (phone()) {
      return props.compact === true ? control.touch : space[48];
    }
    return sizes.header;
  };
  const resolveBackgroundColor = (): string | undefined => {
    if (props.background === "none") {
      return undefined;
    }
    if (props.background === "canvas") {
      return color().canvas;
    }
    if (props.background === "surface") {
      return color().surface;
    }
    return phone() || props.dialog === true ? color().canvas : color().surface;
  };
  return (
    <View
      {...picker}
      web={{ element: "header" }}
      desktop={drag() ? { windowDrag: true } : undefined}
      style={{
        ...row,
        flexShrink: 0,
        height: props.height ?? resolveHeight(),
        paddingLeft: paddingLeft(),
        paddingRight: props.end ?? props.inset ?? fallbackInset(),
        borderBottomWidth: props.divider === false ? 0 : 1,
        borderColor: color().border,
        backgroundColor: resolveBackgroundColor(),
        gap: props.gap ?? (phoneBar() ? space[4] : space[8]),
        zIndex: 1,
      }}
    >
      <If when={back()}>
        <BackButton
          icon={props.backIcon}
          size={phone() ? control.touch : undefined}
          iconSize={
            props.backIconSize ??
            (phone() ? (props.compact === true ? icon.md : icon.lg) : undefined)
          }
          style={
            phone() && props.compact === true
              ? { marginRight: -space[8] }
              : undefined
          }
          onPress={() => props.onBack?.()}
        />
      </If>
      {props.leading ??
        (props.dialog !== true && props.layout === "desktop"
          ? zenLeading()
          : undefined)}
      <View
        accessibilityLabel={props.titleSlot ? props.title : undefined}
        style={{ minWidth: 0, flexShrink: 1 }}
      >
        <If
          when={props.titleSlot}
          else={
            <Label
              weight={
                props.titleWeight ??
                (props.dialog === true ? weight.regular : weight.strong)
              }
              variant={titleVariant()}
              lines={1}
            >
              {props.title}
            </Label>
          }
        >
          {props.titleSlot}
        </If>
        <If when={props.subtitle}>
          <View style={{ ...row, gap: space[4] }}>
            <If when={props.subtitleTone}>
              <StatusDot color={color()[props.subtitleTone ?? "muted"]} />
            </If>
            <Label variant="caption" tone="muted" lines={1}>
              {props.subtitle}
            </Label>
          </View>
        </If>
      </View>
      <If when={props.count !== undefined}>
        <Label
          variant={props.countVariant ?? "small"}
          tone="muted"
          style={
            props.countVariant
              ? { marginLeft: 6 - (props.gap ?? (phoneBar() ? 4 : 8)) }
              : undefined
          }
        >
          {props.count}
        </Label>
      </If>
      <If when={props.inset === undefined}>
        <View style={{ flex: 1 }} />
      </If>
      {props.children}
      <If when={phoneBar() && back() && props.children === undefined}>
        {/* Keeps the title's lane the same as a bar with a trailing button. */}
        <View style={{ width: space[40], flexShrink: 0 }} />
      </If>
    </View>
  );
}
