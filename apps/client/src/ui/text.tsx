import { type JSX, type TextStyle, Image, Text, View } from "nsh";
import { type IconName, iconPaths } from "./icons";
import {
  type light,
  type TextVariant,
  colors,
  densityDefaults,
  fontFamily,
  Fonts,
  monoFontFamily,
  textFaces,
  textSmoothing,
  type TextFace,
} from "./theme";

import { icon, opacity, space, tracking, weight } from "./tokens";

export function Label(props: {
  children?: JSX.Element | string | number;
  /** The text's role in the type scale; the density's (`body` in regular) by default. */
  variant?: TextVariant;
  tone?: keyof typeof light;
  weight?: number;
  /** Use the client's monospace font stack (codes, shortcuts, paths). */
  mono?: boolean;
  /** Letter spacing, in em of the role's size: `code` for pairing codes, `tight` for display text. */
  tracking?: keyof typeof tracking;
  lines?: number;
  style?: TextStyle;
}): JSX.Element {
  const color = colors();
  const fonts = Fonts();
  const type = textFaces();
  const density = densityDefaults();
  const face = (): TextFace => type(props.variant ?? density().text);
  const defaultTone = (): "strongInk" | "foreground" =>
    props.variant === "title" ||
    props.variant === "subtitle" ||
    props.variant === "display"
      ? "strongInk"
      : "foreground";
  return (
    <Text
      style={{
        fontFamily:
          props.mono === true
            ? monoFontFamily(fonts())
            : fontFamily(fonts().interface),
        fontSize: face().size,
        lineHeight: face().line,
        fontWeight: props.weight ?? weight.regular,
        fontSmoothing: textSmoothing(),
        color: color()[props.tone ?? defaultTone()],
        numberOfLines: props.lines,
        ...(props.tracking
          ? { letterSpacing: tracking[props.tracking] * face().size }
          : {}),
        ...props.style,
      }}
    >
      {props.children}
    </Text>
  );
}

export function Icon(props: {
  name: IconName;
  size?: number;
  tone?: keyof typeof light;
  /** When omitted, the icon is decorative and hidden from assistive technologies. */
  accessibilityLabel?: string;
  testID?: string;
}): JSX.Element {
  const color = colors();
  const density = densityDefaults();
  const size = (): number => props.size ?? density().icon;
  const src = (): string =>
    `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><path fill="${
        color()[props.tone ?? "ink"]
      }" d="${iconPaths[props.name]}"/></svg>`,
    )}`;
  return (
    <Image
      testID={props.testID}
      src={src()}
      fadeDuration={0}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityElementsHidden={
        props.accessibilityLabel === undefined ||
        props.accessibilityLabel === ""
      }
      style={{
        width: size(),
        height: size(),
        flexShrink: 0,
      }}
    />
  );
}

export function Caption(props: {
  text: string;
  tone?: keyof typeof light;
  style?: TextStyle;
}): JSX.Element {
  return (
    <Label
      variant="caption"
      tone={props.tone ?? "muted"}
      weight={weight.medium}
      style={props.style}
    >
      {props.text}
    </Label>
  );
}

/** The 14px foreground caret at 45% in a 16px slot that ends phone list rows. */
export function RowChevron(): JSX.Element {
  return (
    <View
      accessibilityElementsHidden
      style={{ width: space[16], alignItems: "center", flexShrink: 0 }}
    >
      <View style={{ opacity: opacity.disabled }}>
        <Icon name="right" size={icon.md} />
      </View>
    </View>
  );
}
