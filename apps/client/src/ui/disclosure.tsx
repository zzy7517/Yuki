import type { JSX, ViewRef, ViewStyle } from "nsh";
import { View } from "nsh";
import { colors, row, Screen } from "../components/theme";
import { classic, Skin } from "../components/window-style";
import { icon, space } from "../components/tokens";
import {
  createDisclosure,
  createPressable,
  definePrimitive,
} from "./behaviors";
import { Icon, Label } from "./text";

export function DisclosureMark(props: { open: boolean }): JSX.Element {
  const skin = Skin();
  const layout = Screen();
  const c = colors();
  return (
    <If
      when={layout() !== "phone" && classic(skin())}
      else={
        <Icon
          name={props.open ? "down" : "right"}
          size={icon.sm}
          tone={props.open ? "muted" : "faint"}
        />
      }
    >
      <View
        accessibilityElementsHidden
        style={{
          width: icon.sm,
          height: icon.sm,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1,
          borderColor: c().strong,
          backgroundColor: c().input,
        }}
      >
        <View
          style={{
            width: space[8],
            height: space[2],
            backgroundColor: c().ink,
          }}
        />
        <If when={!props.open}>
          <View
            style={{
              position: "absolute",
              width: space[2],
              height: space[8],
              backgroundColor: c().ink,
            }}
          />
        </If>
      </View>
    </If>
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
      controlRef?: (node: ViewRef) => void;
      style?: ViewStyle;
      children?: JSX.Element;
    }): JSX.Element => {
      const state = useState();
      const press = createPressable({
        label: () => props.accessibilityLabel ?? props.label,
        expanded: state.open,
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
            gap: space[4],
            cursor: "pointer",
            ...press.fade(),
            ...props.style,
          }}
        >
          <DisclosureMark open={state.open()} />
          <If
            when={props.children}
            else={
              <Label variant="small" tone="muted">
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
    Content: (props: {
      style?: ViewStyle;
      children?: JSX.Element;
    }): JSX.Element => {
      const state = useState();
      return (
        <If when={state.open()}>
          <View style={props.style}>{props.children}</View>
        </If>
      );
    },
  }),
});
