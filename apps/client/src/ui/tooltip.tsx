import { tooltipBubble } from "shadcn-nsh/tooltip";
import { popupSurface } from "./popup-surface";
import { type JSX, type ViewStyle } from "nsh";

import { Tooltip as BaseTooltip } from "nsh/base";
import { colors } from "./theme";
import { space } from "./tokens";

/** A hover hint drawn as a small dark label (a bare string tooltip draws nothing on the web). */
export function hint(
  text: string | undefined,
  _colors: ReturnType<typeof colors>,
): JSX.Element {
  return text !== undefined && text !== "" ? tooltipBubble(text) : undefined;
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
