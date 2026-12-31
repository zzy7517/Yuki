import { type JSX, type ViewRef, type ViewStyle, View } from "nsh";

import { row } from "./theme";
import { icon, radius, space, weight } from "./tokens";
import {
  createDisclosure,
  createPressable,
  definePrimitive,
} from "./behaviors";
import { Icon, Label } from "./text";

export function DisclosureMark(props: { open: boolean }): JSX.Element {
  return (
    <Icon name={props.open ? "down" : "right"} size={icon.sm} tone="muted" />
  );
}

/**
 * Headless + styled Disclosure primitive built with `definePrimitive` + `createDisclosure` +
 * `createPressable` (keyboard focus ring, hover, `expanded` ARIA state, optional `foldNext`).
 */
export const Disclosure = definePrimitive({
  name: "Disclosure",
  setup: (options: {
    open?: () => boolean;
    defaultOpen?: boolean;
    animated?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) =>
    createDisclosure({
      open: options.open,
      defaultOpen: options.defaultOpen,
      animated: options.animated,
      onOpenChange: options.onOpenChange,
    }),
  parts: (useState) => ({
    Trigger: (props: {
      label: string;
      accessibilityLabel?: string;
      trailing?: JSX.Element;
      hoverBackground?: () => string;
      controlRef?: (node: ViewRef) => void;
      style?: ViewStyle;
      children?: JSX.Element;
    }) => {
      const state = useState();
      const press = createPressable({
        label: () => props.accessibilityLabel ?? props.label,
        expanded: state.open,
        hoverBackground: props.hoverBackground,
        focusRingKind: "inset",
        onPress: state.toggle,
      });
      return (
        <View
          ref={props.controlRef}
          role="button"
          accessibilityLabel={props.accessibilityLabel ?? props.label}
          accessibilityState={press.accessibilityState()}
          onMouseEnter={press.onMouseEnter}
          onMouseLeave={press.onMouseLeave}
          onPress={press.press}
          hoverStyle={press.hoverStyle()}
          focusVisibleStyle={press.focusVisibleStyle()}
          style={{
            ...row,
            gap: space[8],
            borderRadius: radius.sm,
            cursor: "pointer",
            ...press.fade(),
            ...props.style,
          }}
        >
          <DisclosureMark open={state.open()} />
          <If
            when={props.children}
            else={
              <Label variant="small" weight={weight.medium}>
                {props.label}
              </Label>
            }
          >
            {props.children}
          </If>
          {props.trailing}
        </View>
      );
    },
    Content: (props: { style?: ViewStyle; children?: JSX.Element }) => {
      const state = useState();
      return (
        <If when={state.open()}>
          <View style={props.style}>{props.children}</View>
        </If>
      );
    },
  }),
});
