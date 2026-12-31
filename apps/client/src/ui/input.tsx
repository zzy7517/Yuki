import {
  type InputRef,
  type JSX,
  type TextStyle,
  type ViewStyle,
  signal,
  split,
} from "nsh";

import { Input, type InputProps } from "shadcn-nsh/input";
import { PasswordInput } from "shadcn-nsh/password-input";
import {
  Field as ShadcnField,
  FieldLabel,
  FieldDescription,
  FieldError,
} from "shadcn-nsh/field";
import { pickerTarget } from "./element-picker";
import {
  colors,
  focusRing,
  fontFamily,
  Fonts,
  Screen,
  textFaces,
  textSmoothing,
  textStyle,
} from "./theme";
import { border, control, radius, shadow, space } from "./tokens";

type FieldInputProps = Pick<
  Parameters<typeof Input>[0],
  | "role"
  | "autoFocus"
  | "accessibilityState"
  | "accessibilityControls"
  | "accessibilityActiveDescendant"
  | "onKeyDown"
  | "onContentSizeChange"
  | "onSelectionChange"
  | "onFocus"
  | "onCompositionChange"
  | "pasteBehavior"
  | "onPaste"
>;

/** Keep validity live for the save button, but let people finish typing before
 * showing a problem. Once revealed the error follows edits without another blur. */
export function createFieldValidation(check: () => string | undefined) {
  const touched = signal(false);
  const error = (): string | undefined => (touched() ? check() : undefined);
  return {
    error,
    valid: (): boolean => (check() ?? "") === "",
    reveal: (): void => {
      touched.set(true);
    },
    reset: (): void => {
      touched.set(false);
    },
  };
}

function FieldControl(props: InputProps): JSX.Element {
  const [, shared] = split(props, ["masked", "focusStyle"]);
  return (
    <If when={props.masked === true} else={<Input {...props} />}>
      {/* Secrets include tokens and passphrases. Keep the field masked and
          suppress both the optional reveal button and credential autofill. */}
      <PasswordInput
        {...shared}
        focusWithinStyle={props.focusStyle}
        visible={false}
        autoComplete="off"
        children={false}
      />
    </If>
  );
}

export function Field(
  props: FieldInputProps & {
    readonly?: boolean;
    label: string;
    value: string;
    placeholder?: string;
    masked?: boolean;
    maxLength?: number;
    multiline?: boolean;
    /** Compact 28px single-line height with `small` text. */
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
  const fonts = Fonts();
  const picker = pickerTarget("Field", "apps/client/src/ui/input.tsx", false);
  const resolveSubmitBehavior = (): "submit" | "newline" | "blurAndSubmit" => {
    if (props.onSubmit) {
      return "submit";
    }
    return props.multiline === true ? "newline" : "blurAndSubmit";
  };
  return (
    <FieldControl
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
      readOnly={props.readonly}
      invalid={props.invalid}
      size={props.compact === true ? "sm" : "md"}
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
      submitBehavior={resolveSubmitBehavior()}
      onValueChange={props.onChange}
      onSubmit={() => {
        if (!composing) {
          props.onSubmit?.();
        }
      }}
      onBlur={() => {
        composing = false;
        props.onBlur?.();
      }}
      focusStyle={{
        ...(props.style?.borderWidth === 0 ? {} : focusRing(color())),
        borderColor: props.invalid === true ? color().red : color().ring,
        ...(props.invalid === true ? { outlineColor: color().red } : {}),
      }}
      style={{
        color: color().foreground,
        placeholderColor: color().muted,
        backgroundColor: color().input,
        fontFamily: fontFamily(fonts().interface),
        fontSmoothing: textSmoothing(),
        ...textStyle(type(props.compact === true ? "small" : "body")),
        minHeight: 0,
        height: props.compact === true ? control.md : control.lg,
        paddingHorizontal: props.compact === true ? space[8] : space[12],
        paddingVertical: props.compact === true ? 0 : space[4],
        borderWidth: border.hair,
        borderColor: color().strong,
        boxShadow:
          props.style?.borderWidth === 0 ? undefined : shadow().control,
        borderRadius: radius.md,
        ...(props.multiline === true ? { overflow: "hidden" as const } : {}),
        ...props.style,
        // Compact styles must not shrink phone input text or mask an error.
        ...(layout() === "phone"
          ? {
              fontSize: phoneSize(),
            }
          : {}),
        ...(props.invalid === true ? { borderColor: color().red } : {}),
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
    <ShadcnField
      role="group"
      accessibilityLabel={
        props.error !== undefined && props.error !== ""
          ? `${props.label}, ${props.error}`
          : props.label
      }
      invalid={Boolean(props.error)}
      style={{ gap: space[4], ...props.style }}
    >
      <FieldLabel>{props.label}</FieldLabel>
      {props.children}
      <If
        when={props.error}
        else={
          <If when={props.hint}>
            {(hint) => <FieldDescription>{hint()}</FieldDescription>}
          </If>
        }
      >
        {(message) => <FieldError>{message()}</FieldError>}
      </If>
    </ShadcnField>
  );
}
