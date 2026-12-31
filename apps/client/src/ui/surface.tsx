import { Separator as Divider } from "shadcn-nsh/separator";
import { Card as ShadcnCard } from "shadcn-nsh/card";
import { border, radius, shadow } from "./tokens";
import { type JSX, type ViewRef, type ViewStyle, View } from "nsh";

import { mix } from "./colors";
import { colors } from "./theme";
import { createPressable } from "./behaviors";

export function Separator(props: {
  orientation?: "horizontal" | "vertical";
  tone?: "border" | "strong";
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const vertical = (): boolean => props.orientation === "vertical";
  return (
    <Divider
      orientation={vertical() ? "vertical" : "horizontal"}
      accessibilityElementsHidden
      style={{
        flexShrink: 0,
        ...(props.tone === "strong" ? { backgroundColor: c().strong } : {}),
        ...props.style,
      }}
    />
  );
}

export function Card(props: {
  surface?: "canvas" | "surface" | "selected" | "outline";
  padding?: number;
  gap?: number;
  selected?: boolean;
  onPress?: () => void;
  accessibilityLabel?: string;
  controlRef?: (node: ViewRef) => void;
  testID?: string;
  style?: ViewStyle;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const chosenFill = (): string => mix(c().ink, c().canvas, 0.04);
  const fill = (): string | undefined => {
    if (props.selected === true) {
      return chosenFill();
    }
    return props.surface === "outline"
      ? undefined
      : c()[props.surface ?? "canvas"];
  };
  const press = createPressable({
    label: () => props.accessibilityLabel,
    selected: () => props.selected,
    hoverBackground: () =>
      props.selected === true ? c().selected : chosenFill(),
    onPress: props.onPress,
  });
  const baseStyle = (): ViewStyle => ({
    borderWidth: border.hair,
    borderColor: props.selected === true ? c().ink : c().border,
    borderRadius: radius.xl,
    backgroundColor: fill(),
    boxShadow:
      props.selected === true || (props.surface ?? "canvas") !== "canvas"
        ? undefined
        : shadow().card,
    padding: props.padding ?? 0,
    gap: props.gap ?? 0,
    cursor: props.onPress ? "pointer" : undefined,
    ...press.fade(),
    ...props.style,
  });
  if (!props.onPress) {
    // The library card always paints its surface, even with an undefined fill.
    if (props.surface === "outline") {
      return (
        <View ref={props.controlRef} testID={props.testID} style={baseStyle()}>
          {props.children}
        </View>
      );
    }
    return (
      <ShadcnCard
        ref={props.controlRef}
        testID={props.testID}
        style={{
          width: "auto",
          paddingVertical: props.padding ?? 0,
          ...baseStyle(),
        }}
      >
        {props.children}
      </ShadcnCard>
    );
  }
  return (
    <View
      ref={props.controlRef}
      testID={props.testID}
      role="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={baseStyle()}
    >
      {props.children}
    </View>
  );
}
