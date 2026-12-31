import { Item, ItemContent } from "shadcn-nsh/item";
import { type JSX, type ViewRef, type ViewStyle, View } from "nsh";

import { colors, row } from "./theme";
import { border, control, icon, opacity, space, weight } from "./tokens";
import { createPressable } from "./behaviors";
import { Icon, Label } from "./text";

const listRowHeight = 56;

/**
 * Unified list / settings row backed by `createPressable` (keyboard focus ring, hover feedback,
 * pointer cursor, leading slot, title/detail stack, trailing slot or chevron).
 */
export function ListRow(props: {
  title: string;
  detail?: string;
  detailLines?: number;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  chevron?: boolean;
  selected?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  controlRef?: (node: ViewRef) => void;
  style?: ViewStyle;
  onPress?: () => void;
}): JSX.Element {
  const c = colors();
  const press = createPressable({
    label: () => props.accessibilityLabel ?? props.title,
    disabled: () => Boolean(props.disabled),
    selected: () => props.selected,
    focusRingKind: "inset",
    hoverBackground: () =>
      props.selected === true ? c().selected : c().selectedSoft,
    onPress: props.onPress,
  });
  const baseStyle = (): ViewStyle => ({
    ...row,
    minHeight: listRowHeight,
    flexWrap: "nowrap",
    borderRadius: 0,
    borderWidth: 0,
    gap: space[12],
    paddingHorizontal: space[16],
    paddingVertical: space[8],
    borderBottomWidth: border.hair,
    borderColor: c().border,
    backgroundColor: props.selected === true ? c().selected : undefined,
    cursor: props.onPress && props.disabled !== true ? "pointer" : undefined,
    opacity: props.disabled === true ? opacity.disabled : undefined,
    ...press.fade(),
    ...props.style,
  });
  const inner = (): JSX.Element => (
    <>
      {props.leading}
      <ItemContent style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label weight={weight.medium}>{props.title}</Label>
        <If when={props.detail}>
          <Label variant="small" tone="muted" lines={props.detailLines ?? 2}>
            {props.detail}
          </Label>
        </If>
      </ItemContent>
      {props.trailing}
      <If when={props.chevron ?? (props.onPress && !props.trailing)}>
        <Icon name="right" size={icon.sm} tone="muted" />
      </If>
    </>
  );
  if (!props.onPress) {
    return (
      <Item selectable={false} ref={props.controlRef} style={baseStyle()}>
        {inner()}
      </Item>
    );
  }
  return (
    <Item
      selectable={false}
      ref={props.controlRef}
      role="button"
      accessibilityLabel={props.accessibilityLabel ?? props.title}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={baseStyle()}
    >
      {inner()}
    </Item>
  );
}

/** The header that opens a pane or section: title, count, actions, description. */
export function SectionHeader(props: {
  title: string;
  count?: string | number;
  description?: string;
  muted?: boolean;
  /** The phone's header row is 28px, fitting its 28px buttons. */
  phone?: boolean;
  /** The header row's height when it differs, e.g. 20 for a bare title in a sheet. */
  rowHeight?: number;
  leading?: JSX.Element;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        flexShrink: 0,
        gap: space[2],
        paddingHorizontal: space[16],
        paddingVertical: space[8],
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View
        style={{
          ...row,
          height:
            props.rowHeight ?? (props.phone === true ? control.md : space[24]),
          gap: space[8],
        }}
      >
        {props.leading}
        <View
          style={{
            ...row,
            alignItems: "baseline",
            flex: 1,
            minWidth: 0,
            gap: space[8],
          }}
        >
          <Label
            weight={weight.strong}
            lines={1}
            tone={props.muted === true ? "muted" : "foreground"}
          >
            {props.title}
          </Label>
          <If when={props.count !== undefined}>
            <Label variant="small" tone="muted">
              {props.count}
            </Label>
          </If>
        </View>
        <If when={props.children}>
          <View style={{ ...row, gap: space[8] }}>{props.children}</View>
        </If>
      </View>
      <If when={props.description}>
        <Label variant="small" tone="muted">
          {props.description}
        </Label>
      </If>
    </View>
  );
}
