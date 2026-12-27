import { type ViewStyle, View, type JSX } from "nsh";
import { type TextVariant, colors, focusRing, row } from "./theme";

import { chosenFade, hoverFade } from "./motion";
import { border, radius, shadow, space, weight } from "./tokens";
import { createRovingFocus } from "./behaviors";
import { Label } from "./text";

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
  labelVariant?: TextVariant;
  boldActive?: boolean;
  style?: ViewStyle;
  onChange: (value: T) => void;
}): JSX.Element {
  const c = colors();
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
              alignItems: "center",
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
          const resolveTone = (): "ink" | "mutedInk" | "muted" => {
            if (active()) {
              return "ink";
            }
            return sidebar() || props.stretch === true ? "mutedInk" : "muted";
          };
          return (
            <View
              ref={(node) => {
                roving.register(option().value, node);
              }}
              role="tab"
              focusable={roving.isTabStop(option().value)}
              accessibilityLabel={option().label}
              accessibilityState={{
                selected: active(),
                disabled: option().disabled,
              }}
              onPress={() => {
                if (option().disabled !== true) {
                  props.onChange(option().value);
                }
              }}
              hoverStyle={
                option().disabled !== true
                  ? {
                      backgroundColor: active()
                        ? sidebar()
                          ? c().selected
                          : c().canvas
                        : c().selectedSoft,
                    }
                  : undefined
              }
              focusVisibleStyle={focusRing(c(), "inset")}
              style={
                sidebar()
                  ? {
                      ...row,
                      height: space[32],
                      paddingHorizontal: space[12],
                      borderRadius: radius.md,
                      backgroundColor: active() ? c().selected : "transparent",
                      cursor:
                        option().disabled === true ? "default" : "pointer",
                      ...hoverFade(),
                      ...chosenFade(active()),
                    }
                  : {
                      ...row,
                      height: space[24] + space[4],
                      paddingHorizontal: space[12],
                      gap: space[4],
                      ...(props.stretch === true
                        ? { flex: 1, justifyContent: "center" }
                        : {}),
                      borderRadius: radius.pill,
                      borderWidth: border.hair,
                      borderColor: active() ? c().border : "transparent",
                      backgroundColor: active() ? c().canvas : "transparent",
                      boxShadow: active() ? shadow().control : undefined,
                      cursor:
                        option().disabled === true ? "default" : "pointer",
                      ...hoverFade(),
                      ...chosenFade(active()),
                    }
              }
            >
              <Label
                variant={
                  props.labelVariant ??
                  (props.stretch === true ? "small" : undefined)
                }
                weight={
                  active() && (props.boldActive ?? props.stretch) === true
                    ? weight.strong
                    : active()
                      ? weight.medium
                      : weight.regular
                }
                tone={resolveTone()}
                style={chosenFade(active())}
              >
                {option().label}
              </Label>
              <If when={option().count !== undefined}>
                <Label variant="small" tone="muted">
                  {option().count}
                </Label>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

/**
 * Zero-track airy pill switcher aligned with Tone UI v1.3 Lock 4 (`ToneSegmentedControl`),
 * backed by `createRovingFocus`: Board / List / Plan, Overview / Plan.
 */
export function Segmented<T extends string>(props: {
  options: readonly { value: T; label: string; disabled?: boolean }[];
  value: T;
  height?: number;
  /** The labels' role; `small` by default. */
  labelVariant?: TextVariant;
  /** Draw the chosen label semibold. */
  boldActive?: boolean;
  paddingHorizontal?: number;
  bordered?: boolean;
  /** A lighter chosen state: crisp elevated paper capsule instead of solid ink pill. */
  subtle?: boolean;
  /** The darker outline the tablet header draws. */
  strong?: boolean;
  onChange: (value: T) => void;
}): JSX.Element {
  const c = colors();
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
        gap: space[2],
        flexShrink: 0,
      }}
    >
      <Each of={props.options} key={(option) => option.value}>
        {(option) => {
          const active = (): boolean => props.value === option().value;
          const resolveBorderColor = (): string => {
            if (active()) {
              if (props.subtle === true) {
                return props.strong === true ? c().strong : c().border;
              }
              return c().ink;
            }
            return "transparent";
          };
          const resolveBackgroundColor = (): string | undefined => {
            if (active()) {
              return props.subtle === true ? c().canvas : c().ink;
            }
            return undefined;
          };
          const getTone = (): "ink" | "muted" | "buttonInk" => {
            if (active()) {
              return props.subtle === true ? "ink" : "buttonInk";
            }
            return "muted";
          };
          return (
            <View
              ref={(node) => {
                roving.register(option().value, node);
              }}
              role="tab"
              focusable={roving.isTabStop(option().value)}
              accessibilityLabel={option().label}
              accessibilityState={{
                selected: active(),
                disabled: option().disabled,
              }}
              onPress={() => {
                if (option().disabled !== true) {
                  props.onChange(option().value);
                }
              }}
              hoverStyle={
                active() || option().disabled === true
                  ? undefined
                  : { backgroundColor: c().selectedSoft }
              }
              focusVisibleStyle={focusRing(c(), "inset")}
              style={{
                ...row,
                paddingHorizontal: props.paddingHorizontal ?? space[8],
                borderRadius: radius.pill,
                borderWidth: border.hair,
                borderColor: resolveBorderColor(),
                // The chosen segment is the palette's ink or paper capsule, not its brand (DESIGN §3).
                backgroundColor: resolveBackgroundColor(),
                boxShadow: active() ? shadow().control : undefined,
                cursor: option().disabled === true ? "default" : "pointer",
                ...hoverFade(),
                ...chosenFade(active()),
              }}
            >
              <Label
                variant={props.labelVariant ?? "small"}
                weight={
                  active() && props.boldActive === true
                    ? weight.strong
                    : weight.regular
                }
                tone={getTone()}
                style={chosenFade(active())}
              >
                {option().label}
              </Label>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
