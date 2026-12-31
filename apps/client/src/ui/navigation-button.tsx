import type { JSX, ViewStyle } from "nsh";
import { useText } from "../i18n";
import { Button } from "./button";
import { glassControl, nativeGlass } from "./glass";
import type { IconName } from "./icons";
import { radius } from "./tokens";

interface NavigationButtonProps {
  onPress: () => void;
  disabled?: boolean;
  size?: number;
  iconSize?: number;
  /** Replaces the default glyph, such as an arrow on desktop task pages. */
  icon?: IconName;
  style?: ViewStyle;
}

export function BackButton(props: NavigationButtonProps): JSX.Element {
  const text = useText();
  return (
    <Button
      label={text("back")}
      icon={props.icon ?? "back"}
      iconOnly
      tone="ghost"
      exit
      onPress={props.onPress}
      disabled={props.disabled}
      size={props.size}
      iconSize={props.iconSize}
      style={
        nativeGlass
          ? {
              ...props.style,
              borderRadius: radius.pill,
              ...glassControl(props.disabled === true),
            }
          : props.style
      }
    />
  );
}

export function CloseButton(props: NavigationButtonProps): JSX.Element {
  const text = useText();
  return (
    <Button
      label={text("close")}
      icon={props.icon ?? "close"}
      iconOnly
      tone="ghost"
      exit
      onPress={props.onPress}
      disabled={props.disabled}
      size={props.size}
      iconSize={props.iconSize}
      style={props.style}
    />
  );
}
