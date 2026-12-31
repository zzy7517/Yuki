import { popupSurface } from "./popup-surface";
import { type JSX, type ViewStyle, View } from "nsh";

import { Tooltip as BaseTooltip } from "nsh/base";
import { colors } from "./theme";
import { radius, space } from "./tokens";
import { Label } from "./text";

/** A hover hint drawn as a small dark label (a bare string tooltip draws nothing on the web). */
export function hint(
  text: string | undefined,
  c: ReturnType<typeof colors>,
): JSX.Element {
  return text !== undefined && text !== "" ? (
    <View
      style={{
        paddingHorizontal: space[8],
        paddingVertical: space[4],
        backgroundColor: c().ink,
        borderRadius: radius.md,
      }}
    >
      <Label variant="caption" tone="canvas">
        {text}
      </Label>
    </View>
  ) : undefined;
}

/**
 * Rich tooltip container wrapping `nsh/base` `Tooltip`: a canvas panel, the floating corner, the popover shadow.
 */
export function Tooltip(props: {
  delay?: number;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  offset?: number;
  margin?: number;
  style?: ViewStyle;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <BaseTooltip
      delay={props.delay ?? 300}
      placement={props.placement ?? "top"}
      align={props.align ?? "center"}
      offset={props.offset ?? space[4]}
      margin={props.margin ?? space[8]}
      style={{
        padding: space[8],
        ...popupSurface(c()),
        ...props.style,
      }}
    >
      {props.children}
    </BaseTooltip>
  );
}
