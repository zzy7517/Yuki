import {
  corner,
  inputFace,
  inputFocus,
  Skin,
} from "../components/window-style";
import type { InputRef, JSX, TextStyle, ViewStyle } from "nsh";
import { effect, reduceMotion, signal, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { pickerTarget } from "../components/element-picker";
import { curve, motion, passing } from "../components/motion";
import {
  colors,
  fontFamily,
  Fonts,
  Screen,
  textFaces,
  textSmoothing,
  textStyle,
} from "../components/theme";
import { control, space, weight } from "../components/tokens";
import { Label } from "./text";

/**
 * What an error does to a field (`Field`'s `invalid`): its ground fades from the canvas to
 * `redFill` over `motion.error` as the words under it come in, and back as it is fixed — a wash,
 * not a line drawn round it (the line is red at once, the way a focused field's is). With less
 * motion asked for the ground is the one it is at once.
 */
function errorWash(): ViewStyle {
  if (reduceMotion()) {
    return {};
  }
  return {
    transitionProperty: "background-color",
    transitionDuration: motion.error,
    transitionTimingFunction: curve(motion.open),
  };
}

/**
 * A line of a form field coming in where it was not (the error under a field): its words fade in
 * over `motion.error`, so it is read as arriving rather than appearing. Only while that plays does
 * it carry an opacity of its own; with less motion asked for it is simply there.
 */
function FieldLine(props: { children: JSX.Element }): JSX.Element {
  const entering = passing();
  effect(() => {
    if (untracked(() => reduceMotion())) {
      return;
    }
    void entering.play(
      {
        keyframes: { opacity: [0, 1] },
        duration: motion.error,
        easing: motion.open,
      },
      true,
    );
  });
  return (
    <View role="alert" style={entering.style()}>
      {props.children}
    </View>
  );
}

type FieldInputProps = Pick<
  Parameters<typeof Input>[0],
  | "role"
  | "autoFocus"
  | "accessibilityState"
  | "accessibilityControls"
  | "accessibilityActiveDescendant"
  | "onKeyDown"
  | "readonly"
  | "onContentSizeChange"
  | "onSelectionChange"
  | "onFocus"
  | "onCompositionChange"
  | "pasteBehavior"
  | "onPaste"
>;

/** Keep validity live for the save button, but let people finish typing before
 * showing a problem. Once revealed the error follows edits without another blur. */
export function createFieldValidation(check: () => string | undefined): {
  error: () => string | undefined;
  valid: () => boolean;
  reveal: () => void;
} {
  const touched = signal(false);
  const error = (): string | undefined => (touched() ? check() : undefined);
  return {
    error,
    valid: (): boolean => !check(),
    reveal: (): void => touched.set(true),
  };
}

export function Field(
  props: FieldInputProps & {
    label: string;
    value: string;
    placeholder?: string;
    masked?: boolean;
    maxLength?: number;
    multiline?: boolean;
    /** Compact 28px single-line height with `small` text and strong resting border. */
    compact?: boolean;
    /** Highlights the border in red when validation failed. */
    invalid?: boolean;
    style?: TextStyle;
    inputRef?: (ref: InputRef) => void;
    onChange: (value: string) => void;
    onSubmit?: () => void;
    onBlur?: () => void;
  },
): JSX.Element {
  const color = colors();
  const layout = Screen();
  const type = textFaces();
  let composing = false;
  const phoneSize = (): number => {
    const size = props.style?.fontSize;
    return Math.max(type("subtitle").size, typeof size === "number" ? size : 0);
  };
  const skin = Skin();
  const fonts = Fonts();
  const picker = pickerTarget("Field", "apps/client/src/ui/input.tsx", false);
  return (
    <Input
      ref={(ref) => {
        picker.ref(ref);
        props.inputRef?.(ref);
      }}
      role={props.role}
      autoFocus={props.autoFocus}
      accessibilityState={props.accessibilityState}
      accessibilityControls={props.accessibilityControls}
      accessibilityActiveDescendant={props.accessibilityActiveDescendant}
      onKeyDown={props.onKeyDown}
      readonly={props.readonly}
      onContentSizeChange={props.onContentSizeChange}
      onSelectionChange={props.onSelectionChange}
      onFocus={props.onFocus}
      onCompositionChange={(event) => {
        composing = event.composing;
        props.onCompositionChange?.(event);
      }}
      pasteBehavior={props.pasteBehavior}
      onPaste={props.onPaste}
      onMouseEnter={picker.onMouseEnter}
      onMouseLeave={picker.onMouseLeave}
      accessibilityLabel={props.label}
      value={props.value}
      placeholder={props.placeholder}
      masked={props.masked}
      maxLength={props.maxLength}
      multiline={props.multiline}
      submitBehavior={
        props.onSubmit
          ? "submit"
          : props.multiline
            ? "newline"
            : "blurAndSubmit"
      }
      onChange={({ value }) => props.onChange(value)}
      onSubmit={() => {
        if (!composing) {
          props.onSubmit?.();
        }
      }}
      onBlur={() => {
        composing = false;
        props.onBlur?.();
      }}
      focusStyle={
        props.invalid
          ? { borderColor: color().red }
          : inputFocus(skin(), color())
      }
      style={{
        color: color().ink,
        placeholderColor: props.compact ? color().faint : color().muted,
        backgroundColor: props.invalid ? color().redFill : color().input,
        fontFamily: fontFamily(fonts().interface),
        fontSmoothing: textSmoothing(),
        ...textStyle(type(props.compact ? "small" : "body")),
        height: props.compact ? control.md : space[32],
        paddingHorizontal: space[8],
        paddingVertical: props.compact ? 0 : space[4],
        borderWidth: 1,
        borderColor: props.compact ? color().strong : color().border,
        borderRadius: corner(skin(), "md"),
        ...(props.multiline ? { overflow: "hidden" as const } : {}),
        ...errorWash(),
        ...(!props.invalid ? inputFace(skin(), color()) : {}),
        ...props.style,
        // Compact styles must not shrink phone input text or mask an error.
        ...(layout() === "phone"
          ? {
              fontSize: phoneSize(),
            }
          : {}),
        ...(props.invalid ? { borderColor: color().red } : {}),
      }}
    />
  );
}

/**
 * Standard form field container: label, control slot, optional hint, and accessible error line.
 */
export function FormField(props: {
  label: string;
  hint?: string;
  error?: string;
  style?: ViewStyle;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <View style={{ gap: space[4], ...props.style }}>
      <Label variant="small" weight={weight.medium}>
        {props.label}
      </Label>
      {props.children}
      <If when={props.error}>
        <FieldLine>
          <Label variant="small" tone="red">
            {props.error}
          </Label>
        </FieldLine>
      </If>
      <If when={!props.error && props.hint}>
        <Label variant="small" tone="muted">
          {props.hint}
        </Label>
      </If>
    </View>
  );
}
