import {
  type KeyEvent,
  type TextStyle,
  type ViewRef,
  type ViewStyle,
  View,
  type JSX,
} from "nsh";

import {
  InputClear,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "shadcn-nsh/input-group";
import { touchScreen } from "./pointer";
import { control, icon, space } from "./tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { Field } from "./input";
import { Icon } from "./text";

/**
 * Keep the search glyph and caret fixed when a clear action appears.
 */
export function SearchField(props: {
  testID?: string;
  label: string;
  placeholder?: string;
  value: string;
  compact?: boolean;
  clearable?: boolean;
  clearLabel?: string;
  autoFocus?: boolean;
  accessibilityActiveDescendant?: ViewRef | null;
  style?: ViewStyle;
  inputStyle?: TextStyle;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  onBlur?: () => void;
  onKeyDown?: (event: KeyEvent) => void;
  onCompositionChange?: (event: { composing: boolean }) => void;
}): JSX.Element {
  // InputGroup handles basic search and Escape. Comboboxes need the original input
  // events and active descendant, and compact/touch fields have different metrics.
  const simpleSearch = (): boolean =>
    !touchScreen &&
    props.compact !== true &&
    props.clearable !== false &&
    props.autoFocus !== true &&
    props.inputStyle === undefined &&
    props.accessibilityActiveDescendant === undefined &&
    props.onSubmit === undefined &&
    props.onBlur === undefined &&
    props.onKeyDown === undefined &&
    props.onCompositionChange === undefined;
  const showClear = (): boolean =>
    props.clearable !== false && props.value.length > 0;
  return (
    <View
      testID={props.testID}
      style={{ position: "relative", minWidth: 0, ...props.style }}
    >
      <If
        when={simpleSearch()}
        else={
          <>
            <Field
              label={props.label}
              autoFocus={props.autoFocus}
              placeholder={props.placeholder ?? props.label}
              value={props.value}
              compact={props.compact}
              accessibilityActiveDescendant={
                props.accessibilityActiveDescendant
              }
              onChange={props.onChange}
              onSubmit={props.onSubmit}
              onBlur={props.onBlur}
              onKeyDown={props.onKeyDown}
              onCompositionChange={props.onCompositionChange}
              style={{
                width: "100%",
                ...props.inputStyle,
                paddingLeft: space[32],
                paddingRight: props.clearable === false ? space[8] : space[32],
              }}
            />
            <View
              style={{
                position: "absolute",
                left: space[8],
                top: 0,
                bottom: 0,
                justifyContent: "center",
                pointerEvents: "none",
              }}
            >
              <Icon name="search" size={icon.md} tone="muted" />
            </View>
            <If when={showClear()}>
              <View
                style={{
                  position: "absolute",
                  right: space[2],
                  top: 0,
                  bottom: 0,
                  justifyContent: "center",
                }}
              >
                <Button
                  label={props.clearLabel ?? uiText("close")}
                  exit
                  focusable={false}
                  icon="close"
                  iconOnly
                  tone="ghost"
                  size={control.sm}
                  iconSize={icon.sm}
                  onPress={() => {
                    props.onChange("");
                  }}
                />
              </View>
            </If>
          </>
        }
      >
        <InputGroup size="sm" style={{ height: control.lg }}>
          <InputGroupAddon align="inline-start">
            <Icon name="search" size={icon.md} tone="muted" />
          </InputGroupAddon>
          <InputGroupInput
            accessibilityLabel={props.label}
            value={props.value}
            placeholder={props.placeholder ?? props.label}
            onValueChange={props.onChange}
          />
          <InputClear
            accessibilityLabel={props.clearLabel ?? uiText("close")}
          />
        </InputGroup>
      </If>
    </View>
  );
}
