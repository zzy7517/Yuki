import { Tab } from "ely/shadcn";
import { type ViewRef, type ViewStyle, View, type JSX } from "nsh";
import { colors, focusRing, row } from "./theme";

import { glassControl, nativeGlass } from "./glass";
import { chosenFade, hoverFade } from "./motion";
import { border, radius, space, weight } from "./tokens";
import { createRovingFocus } from "./behaviors";
import { hint } from "./tooltip";
import { canHover, touchSlop } from "./pointer";
import { Label } from "./text";

/** A tab with custom content. A closable tab shares its fallback fill with its sibling close button. */
export function TabItem(props: {
  label: string;
  description?: string;
  testID?: string;
  tooltip?: string;
  selected: boolean;
  disabled?: boolean;
  focusable: boolean;
  controlRef: (node: ViewRef) => void;
  variant: "line" | "toolbar" | "closable";
  style: ViewStyle;
  onPress: () => void;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View
      ref={props.controlRef}
      testID={props.testID}
      role="tab"
      focusable={props.focusable && props.disabled !== true}
      accessibilityLabel={props.label}
      accessibilityDescription={props.description}
      accessibilityState={{
        selected: props.selected,
        disabled: props.disabled,
      }}
      tooltip={hint(props.tooltip, c)}
      hitSlop={
        props.variant === "toolbar" ? touchSlop(props.style.height) : undefined
      }
      onPress={() => {
        if (props.disabled !== true) {
          props.onPress();
        }
      }}
      hoverStyle={
        canHover && !props.selected && props.disabled !== true
          ? { backgroundColor: c().selectedSoft }
          : undefined
      }
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        cursor: props.disabled === true ? "default" : "pointer",
        ...props.style,
        ...(props.variant === "toolbar"
          ? {
              backgroundColor: props.selected ? c().selected : "transparent",
              ...hoverFade(),
              ...chosenFade(props.selected),
            }
          : {}),
        ...(props.variant !== "line" && props.selected
          ? glassControl(props.disabled === true)
          : {}),
      }}
    >
      {props.children}
    </View>
  );
}

interface TabOption<T extends string = string> {
  value: T;
  label: string;
  count?: number;
  disabled?: boolean;
}

/**
 * Underline or vertical sidebar tablist backed by `createRovingFocus` (single tab-stop,
 * Arrow/Home/End keyboard navigation, focus-visible ring, `role="tablist"` + `role="tab"`).
 */
export function Tabs<T extends string>(props: {
  options: readonly TabOption<T>[];
  value: T;
  variant?: "underline" | "sidebar";
  /** Equal-width tabs stretched across the bar (phone underline layout). */
  stretch?: boolean;
  style?: ViewStyle;
  onChange: (value: T) => void;
}): JSX.Element {
  const c = colors();
  // Keep the label and the changing count independently readable on counted strips.
  const withCounts = (): boolean =>
    props.options.some((item) => item.count !== undefined);
  const sidebar = (): boolean => props.variant === "sidebar";
  const roving = createRovingFocus<T>({
    orientation: props.variant === "sidebar" ? "vertical" : "horizontal",
    activeId: () => props.value,
    items: () =>
      props.options.map((option) => ({
        id: option.value,
        disabled: option.disabled,
      })),
    onFocusChange: (id) => {
      props.onChange(id);
    },
  });
  return (
    <View
      role="tablist"
      captureKeys={roving.captureKeys}
      onKeyDown={roving.onKeyDown}
      style={
        sidebar()
          ? {
              flexDirection: "column",
              padding: space[8],
              gap: space[2],
              flexShrink: 0,
              borderRightWidth: 1,
              borderColor: c().border,
              ...props.style,
            }
          : {
              ...row,
              alignItems: "stretch",
              height: space[40],
              flexShrink: 0,
              gap: space[4],
              paddingHorizontal: props.stretch === true ? space[8] : space[12],
              borderBottomWidth: border.hair,
              borderColor: c().border,
              ...props.style,
            }
      }
    >
      <Each of={props.options} key={(option) => option.value}>
        {(option) => {
          const active = (): boolean => props.value === option().value;
          const register = (node: ViewRef): void => {
            roving.register(option().value, node);
          };
          const choose = (): void => {
            if (option().disabled !== true) {
              props.onChange(option().value);
            }
          };
          return (
            <If
              when={withCounts()}
              else={
                <Tab
                  ref={register}
                  label={option().label}
                  variant={sidebar() ? "default" : "line"}
                  selected={active()}
                  disabled={option().disabled}
                  focusable={roving.isTabStop(option().value)}
                  onPress={choose}
                  style={{
                    minWidth: 0,
                    paddingHorizontal:
                      (props.stretch === true ? space[4] : space[12]) +
                      (sidebar() && active() && nativeGlass ? border.hair : 0),
                    height: sidebar() ? space[32] : "100%",
                    flex: props.stretch === true && !sidebar() ? 1 : undefined,
                    ...(sidebar()
                      ? {
                          alignItems: "flex-start",
                          ...(active()
                            ? glassControl(option().disabled === true)
                            : {}),
                        }
                      : {}),
                  }}
                />
              }
            >
              <TabItem
                variant={sidebar() ? "toolbar" : "line"}
                controlRef={register}
                label={option().label}
                selected={active()}
                disabled={option().disabled}
                focusable={roving.isTabStop(option().value)}
                onPress={choose}
                style={{
                  minWidth: 0,
                  paddingHorizontal:
                    props.stretch === true ? space[4] : space[12],
                  gap: space[4],
                  ...(sidebar()
                    ? { height: space[32], borderRadius: radius.sm }
                    : {
                        borderBottomWidth: border.thick,
                        borderBottomColor: active() ? c().ink : "transparent",
                      }),
                  flex: props.stretch === true && !sidebar() ? 1 : undefined,
                  justifyContent:
                    props.stretch === true && !sidebar()
                      ? "center"
                      : "flex-start",
                }}
              >
                <Label
                  variant={props.stretch === true ? "small" : undefined}
                  weight={
                    active() && props.stretch === true
                      ? weight.strong
                      : weight.medium
                  }
                  lines={1}
                  tone={active() ? "ink" : "mutedInk"}
                  style={{ minWidth: 0, flexShrink: 1 }}
                >
                  {option().label}
                </Label>
                <If when={option().count !== undefined}>
                  <Label variant="small" tone="muted">
                    {option().count}
                  </Label>
                </If>
              </TabItem>
            </If>
          );
        }}
      </Each>
    </View>
  );
}

/**
 * A compact ELY track. The active tab owns the interactive glass on supported devices.
 */
export function Segmented<T extends string>(props: {
  options: readonly { value: T; label: string; disabled?: boolean }[];
  value: T;
  height?: number;
  paddingHorizontal?: number;
  bordered?: boolean;
  /** The surrounding toolbar provides the track and its inset. */
  flush?: boolean;
  /** Show the chosen segment on a light raised surface. */
  subtle?: boolean;
  /** The darker outline the tablet header draws. */
  strong?: boolean;
  onChange: (value: T) => void;
}): JSX.Element {
  const c = colors();
  const bordered = (): boolean =>
    props.bordered === true || props.strong === true;
  const trackInset = (): number => {
    if (props.flush === true) {
      return 0;
    }
    return bordered() ? space[1] : space[2];
  };
  const roving = createRovingFocus<T>({
    orientation: "horizontal",
    activeId: () => props.value,
    items: () =>
      props.options.map((option) => ({
        id: option.value,
        disabled: option.disabled,
      })),
    onFocusChange: (id) => {
      props.onChange(id);
    },
  });
  return (
    <View
      role="tablist"
      captureKeys={roving.captureKeys}
      onKeyDown={roving.onKeyDown}
      style={{
        ...row,
        alignItems: "stretch",
        height: props.height ?? space[24],
        backgroundColor:
          props.bordered === true && props.subtle !== true
            ? c().input
            : c().surface,
        borderRadius: radius.lg,
        borderWidth: bordered() ? border.hair : 0,
        borderColor: props.strong === true ? c().strong : c().border,
        padding: trackInset(),
        gap: space[2],
        flexShrink: 0,
      }}
    >
      <Each of={props.options} key={(option) => option.value}>
        {(option) => {
          const active = (): boolean => props.value === option().value;
          return (
            <Tab
              ref={(node) => {
                roving.register(option().value, node);
              }}
              label={option().label}
              selected={active()}
              disabled={option().disabled}
              focusable={roving.isTabStop(option().value)}
              onPress={() => {
                if (option().disabled !== true) {
                  props.onChange(option().value);
                }
              }}
              style={{
                height: "100%",
                minWidth: 0,
                // Preserve ELY's 1pt inset when glass removes the selected tab's stroke.
                paddingHorizontal:
                  (props.paddingHorizontal ?? space[8]) +
                  (nativeGlass && active() && props.flush !== true
                    ? border.hair
                    : 0),
                ...(props.flush === true ? { borderWidth: 0 } : {}),
                ...(active() ? glassControl(option().disabled === true) : {}),
              }}
            />
          );
        }}
      </Each>
    </View>
  );
}
