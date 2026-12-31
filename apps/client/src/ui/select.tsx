import {
  type TextStyle,
  type ViewRef,
  type ViewStyle,
  type StyleProp,
  computed,
  effect,
  signal,
  View,
  type JSX,
} from "nsh";
import { type SelectProps, Select } from "nsh/base";
import {
  Select as ShadcnSelect,
  SelectTrigger,
  SelectContent,
} from "shadcn-nsh/select";

import {
  inSheet,
  menuEngine,
  MenuFrame,
  menuPresentation,
  MenuRow,
} from "./menu-frame";
import { canHover, touchRow, touchScreen } from "./pointer";
import {
  colors,
  focusRing,
  fontFamily,
  Fonts,
  groupHeaderStyle,
  grow,
  row,
  Screen,
  textFaces,
} from "./theme";
import { EmptyMenu } from "./empty";
import { popupSurface } from "./popup-surface";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "./tokens";
import { uiText, useText } from "../i18n";
import { bindListKeys, createRovingFocus, createTypeahead } from "./behaviors";
import { Button } from "./button";
import { SearchField } from "./search-field";
import { Icon, Label } from "./text";

/** The menu of a select on a desktop, unless its caller says. */
const menuWidth = 220;
/** A choice's row in a phone sheet. */
const sheetRowHeight = 52;
const popupHeight = 312;
const searchHeight = 36;

/** Read a style the way NSH applies it, including conditional and nested overrides. */
function selectStyle(value: StyleProp<TextStyle>): TextStyle {
  if (value === false || value === null || value === undefined) {
    return {};
  }
  if (!(Symbol.iterator in value)) {
    return value;
  }
  const result: TextStyle = {};
  for (const entry of value) {
    Object.assign(result, selectStyle(entry));
  }
  return result;
}

/**
 * NSH's `Select`, shown as the layout says (`menuPresentation`): a sheet at
 * the bottom in the phone layout, a popup at the trigger in the tablet and
 * desktop layouts, whatever the platform. Searchable selects, phone sheets,
 * and touch-tablet popups always render through `MenuFrame` +
 * `SearchField` + `MenuRow` with full keyboard navigation (`createRovingFocus`
 * / `createTypeahead`). Plain desktop toolbar selects use shadcn-nsh's ghost trigger;
 * custom triggers and glass popups need the underlying NSH Select slots.
 */
export function LayoutSelect(
  props: SelectProps & {
    accessibilityLabel: string;
    /** The width of the list as a popup of rows (NSH's is as wide as the trigger). */
    menuWidth?: number;
    /** Render item titles in monospace (e.g. branch names, machine identifiers). */
    mono?: boolean;
    /** Message shown when search filtering yields no matching items. */
    emptyText?: string;
    /** Searchable fields share a trigger and row unless a caller draws its own. */
    triggerStyle?: ViewStyle;
    renderLeading?: (value: string) => JSX.Element;
    disabledText?: string;
    emptyAction?: { label: string; onPress: () => void };
  },
): JSX.Element {
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const layout = Screen();
  const presentation = (): "sheet" | "popup" => menuPresentation(layout());
  const sheet = (): boolean => presentation() === "sheet";
  const native = (): boolean =>
    props.searchable !== true &&
    presentation() === "popup" &&
    menuEngine("popup") === "menu";
  // shadcn-nsh owns its popup. Keep the low-level API when Yuki supplies the trigger,
  // menu geometry or material. The ghost variant leaves existing labels in place.
  const plainToolbar = (): boolean => {
    const surface = popupSurface(c());
    return (
      surface.glassEffect === undefined &&
      surface.backdropFilter === undefined &&
      props.trigger === undefined &&
      props.menuWidth === undefined &&
      props.triggerStyle === undefined &&
      props.popupStyle === undefined &&
      props.itemStyle === undefined &&
      props.renderItem === undefined &&
      (props.open === null || props.open === undefined) &&
      props.onOpenChange === undefined
    );
  };
  const text = useText();
  const open = signal(false);
  const isOpen = (): boolean =>
    props.disabled !== true && (props.open ?? open());
  const query = signal("");
  const composing = signal(false);
  const highlighted = signal<string | undefined>();
  const items = computed(() => props.items ?? []);
  const selected = computed(() =>
    items().find((item) => item.value === props.value),
  );
  const filtered = computed(() => {
    const all = items();
    if (props.searchable !== true) {
      return all;
    }
    const needle = query().trim().toLowerCase();
    if (!needle) {
      return all;
    }
    return all.filter(
      (item) =>
        item.title.toLowerCase().includes(needle) ||
        (item.group?.toLowerCase().includes(needle) ?? false) ||
        (item.keywords?.some((word) => word.toLowerCase().includes(needle)) ??
          false),
    );
  });
  const itemStyle = computed((): TextStyle => selectStyle(props.itemStyle));
  const rowHeight = (): ViewStyle["minHeight"] => {
    if (inSheet()) {
      return sheetRowHeight;
    }
    return touchScreen ? touchRow : (itemStyle().minHeight ?? control.lg);
  };
  const choose = (value: string): void => {
    if (props.disabled !== true) {
      props.onChange?.({ value });
    }
  };
  const setOpen = (next: boolean): void => {
    open.set(next);
    props.onOpenChange?.({
      open: next,
      reason: next ? "triggerPress" : "cancel",
    });
  };

  effect(() => {
    if (props.disabled === true) {
      open.set(false);
    }
    if (!isOpen()) {
      highlighted.set(undefined);
      query.set("");
      composing.set(false);
    }
  });

  effect(() => {
    if (props.searchable !== true || !isOpen()) {
      return;
    }
    const list = filtered();
    const current = highlighted();
    if (
      current !== undefined &&
      list.some((item) => item.value === current && item.disabled !== true)
    ) {
      return;
    }
    const chosenMatch = list.find(
      (item) => item.value === props.value && item.disabled !== true,
    );
    const first = chosenMatch ?? list.find((item) => item.disabled !== true);
    highlighted.set(first?.value);
  });

  const rows = new Map<string, ViewRef>();
  const roving = createRovingFocus({
    orientation: "vertical",
    loop: false,
    moveFocus: false,
    activeId: () => highlighted(),
    items: () =>
      filtered().map((item) => ({
        id: item.value,
        disabled: item.disabled,
      })),
    onFocusChange: (id) => {
      highlighted.set(id);
      rows.get(id)?.reveal({ vertical: "nearest", animated: false });
    },
  });
  const attachRow = (value: string, node: ViewRef | null): void => {
    roving.register(value, node);
    if (node) {
      rows.set(value, node);
    } else {
      rows.delete(value);
    }
  };
  const activeRow = (): ViewRef | null => {
    const id = highlighted();
    return id !== undefined ? (rows.get(id) ?? null) : null;
  };

  // The searchable list is driven from its field, which keeps the caret: the arrows move the list
  // as app shortcuts while it is open.
  bindListKeys(roving, {
    active: () => Boolean(props.searchable) && isOpen() && !composing(),
  });

  const typeahead = createTypeahead({
    items: () =>
      items().map((item) => ({
        id: item.value,
        label: item.title,
        disabled: item.disabled,
      })),
    activeId: () => props.value ?? undefined,
    onMatch: choose,
  });

  const fieldTrigger = (): JSX.Element => (
    <View
      hoverStyle={
        canHover && props.disabled !== true
          ? { borderColor: c().ring }
          : undefined
      }
      style={{
        ...row,
        height: control.md,
        gap: space[8],
        paddingHorizontal: space[8],
        borderWidth: border.hair,
        borderColor: c().strong,
        borderRadius: radius.md,
        backgroundColor: c().input,
        boxShadow: shadow().control,
        cursor: props.disabled === true ? "default" : "pointer",
        opacity: props.disabled === true ? opacity.disabled : undefined,
        ...props.triggerStyle,
      }}
    >
      <If when={selected()}>{(item) => props.renderLeading?.(item().value)}</If>
      <Label
        variant="small"
        lines={1}
        tone={selected() ? "ink" : "muted"}
        style={grow}
      >
        {selected()?.title ?? props.placeholder}
      </Label>
      <Icon name="down" size={icon.sm} tone="muted" />
    </View>
  );

  const searchHeader = (): JSX.Element => (
    <If when={props.searchable}>
      <View
        testID="select-search-header"
        style={{
          paddingHorizontal: sheet() ? space[16] : space[8],
          paddingVertical: space[8],
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <SearchField
          label={
            props.searchAccessibilityLabel ??
            props.searchPlaceholder ??
            text("search")
          }
          placeholder={props.searchPlaceholder ?? text("search")}
          value={query()}
          compact={!sheet()}
          autoFocus={!touchScreen}
          clearLabel={uiText("clearSearch")}
          accessibilityActiveDescendant={activeRow()}
          onCompositionChange={(event) => {
            composing.set(event.composing);
          }}
          onBlur={() => {
            composing.set(false);
          }}
          onChange={(next) => {
            query.set(next);
            const first = filtered().find((item) => item.disabled !== true);
            highlighted.set(first?.value);
          }}
          onSubmit={() => {
            if (composing()) {
              return;
            }
            const id = highlighted();
            const match =
              (id !== undefined
                ? filtered().find(
                    (item) => item.value === id && item.disabled !== true,
                  )
                : undefined) ??
              filtered().find((item) => item.disabled !== true);
            if (!match) {
              return;
            }
            setOpen(false);
            choose(match.value);
          }}
        />
      </View>
    </If>
  );

  return (
    <If
      when={native()}
      else={
        <MenuFrame
          label={sheet() ? props.accessibilityLabel : undefined}
          disabled={props.disabled}
          scroll={Boolean(props.searchable)}
          align={props.align === "end" ? "end" : "start"}
          offset={props.offset ?? space[4]}
          open={isOpen()}
          onOpenChange={setOpen}
          header={props.searchable === true ? searchHeader() : undefined}
          popupStyle={{
            width: props.menuWidth ?? menuWidth,
            maxHeight: props.searchable === true ? popupHeight : undefined,
            ...selectStyle(props.popupStyle),
          }}
          sheetHeader={
            <If when={props.accessibilityLabel}>
              <View
                testID="select-sheet-header"
                style={{
                  ...row,
                  height: control.touch,
                  paddingLeft: space[16],
                  paddingRight: space[8],
                }}
              >
                <Label weight={weight.strong} lines={1} style={grow}>
                  {props.accessibilityLabel}
                </Label>
                <Button
                  label={text("close")}
                  icon="close"
                  iconOnly
                  iconSize={icon.md}
                  tone="ghost"
                  size={control.lg}
                  onPress={() => {
                    setOpen(false);
                  }}
                />
              </View>
            </If>
          }
          trigger={
            // NSH's Select names its trigger; the trigger here says the same.
            <View
              accessibilityLabel={
                sheet() ? undefined : props.accessibilityLabel
              }
              accessibilityState={{
                expanded: isOpen(),
                disabled: props.disabled,
              }}
              accessibilityValue={{
                text: selected()?.title ?? props.placeholder ?? undefined,
              }}
              focusVisibleStyle={focusRing(c())}
              onKeyDown={(event) => {
                if (props.searchable !== true) {
                  typeahead.onKeyDown(event);
                }
              }}
            >
              {props.trigger ?? fieldTrigger()}
            </View>
          }
        >
          <View
            style={{
              paddingVertical: sheet() ? 0 : space[4],
            }}
            onKeyDown={(event) => {
              if (props.searchable !== true) {
                typeahead.onKeyDown(event);
              }
            }}
          >
            <If when={props.searchable && filtered().length === 0}>
              <If
                when={props.empty}
                else={
                  <View
                    style={{
                      paddingVertical: space[8],
                      paddingHorizontal: sheet() ? space[8] : space[4],
                      alignItems: "center",
                    }}
                  >
                    <EmptyMenu
                      title={props.emptyText ?? uiText("paletteNothing")}
                      announce
                    />
                    <If when={props.emptyAction}>
                      {(action) => (
                        <Button
                          label={action().label}
                          icon="plus"
                          tone="primary"
                          size={
                            sheet() || touchScreen ? control.touch : control.md
                          }
                          onPress={() => {
                            const run = action().onPress;
                            setOpen(false);
                            run();
                          }}
                        />
                      )}
                    </If>
                  </View>
                }
              >
                {(empty) => empty()}
              </If>
            </If>
            <Each of={filtered()} key={(item) => item.value}>
              {(item, index) => {
                const group = (): string | undefined => {
                  const name = item().group ?? "";
                  if (name === "" || filtered()[index() - 1]?.group === name) {
                    return undefined;
                  }
                  return name;
                };
                const chosen = (): boolean => item().value === props.value;
                const active = (): boolean =>
                  Boolean(props.searchable) && highlighted() === item().value;
                return (
                  <>
                    <If when={group()}>
                      {(name) => (
                        <Label
                          variant="caption"
                          tone="muted"
                          weight={weight.medium}
                          lines={1}
                          style={{
                            paddingHorizontal: inSheet()
                              ? space[16]
                              : space[12],
                            paddingTop: space[8],
                            paddingBottom: space[4],
                            ...selectStyle(props.groupStyle),
                          }}
                        >
                          {name()}
                        </Label>
                      )}
                    </If>
                    <MenuRow
                      ref={(node) => {
                        attachRow(item().value, node);
                      }}
                      role="menuitemradio"
                      label={item().title}
                      checked={chosen()}
                      disabled={item().disabled}
                      description={
                        item().disabled === true
                          ? props.disabledText
                          : undefined
                      }
                      style={{
                        ...row,
                        gap: inSheet() ? space[12] : space[8],
                        minHeight: rowHeight(),
                        paddingHorizontal: inSheet()
                          ? space[16]
                          : (itemStyle().paddingHorizontal ?? space[12]),
                        ...(inSheet()
                          ? { borderTopWidth: 1, borderColor: c().border }
                          : {}),
                        backgroundColor: active() ? c().selected : undefined,
                        opacity:
                          item().disabled === true
                            ? opacity.disabled
                            : undefined,
                      }}
                      onSelect={() => {
                        choose(item().value);
                      }}
                    >
                      <If
                        when={props.renderItem}
                        else={
                          <>
                            {props.renderLeading?.(item().value)}
                            <Label
                              variant="small"
                              mono={props.mono}
                              weight={chosen() ? weight.medium : undefined}
                              tone={
                                item().disabled === true ? "muted" : undefined
                              }
                              lines={1}
                              style={{ flex: 1, minWidth: 0 }}
                            >
                              {item().title}
                            </Label>
                            <If
                              when={
                                item().disabled === true && props.disabledText
                              }
                            >
                              <Label variant="caption" lines={1} tone="muted">
                                {props.disabledText}
                              </Label>
                            </If>
                            <View
                              style={{
                                width: icon.sm,
                                height: icon.sm,
                                alignItems: "center",
                                justifyContent: "center",
                                flexShrink: 0,
                              }}
                            >
                              <If when={chosen()}>
                                <Icon name="check" size={icon.sm} />
                              </If>
                            </View>
                          </>
                        }
                      >
                        {(render) =>
                          render()({
                            value: item().value,
                            title: item().title,
                            disabled: item().disabled === true,
                            index: items().indexOf(item()),
                            group: item().group,
                          })
                        }
                      </If>
                    </MenuRow>
                  </>
                );
              }}
            </Each>
          </View>
        </MenuFrame>
      }
    >
      <If
        when={plainToolbar()}
        else={
          <Select
            {...props}
            trigger={props.trigger ?? fieldTrigger()}
            popupStyle={{
              minWidth: props.menuWidth ?? menuWidth,
              maxHeight: popupHeight,
              ...popupSurface(c()),
              padding: space[4],
              overflow: "hidden",
              ...selectStyle(props.popupStyle),
            }}
            itemStyle={{
              color: c().foreground,
              fontFamily: fontFamily(fonts().interface),
              fontSize: type("small").size,
              borderRadius: radius.sm,
              paddingHorizontal: space[8],
              minHeight: control.lg,
              ...itemStyle(),
            }}
            searchStyle={{
              color: c().foreground,
              placeholderColor: c().muted,
              paddingHorizontal: space[8],
              height: searchHeight,
              borderBottomWidth: 1,
              borderColor: c().border,
              ...selectStyle(props.searchStyle),
            }}
            groupStyle={{
              ...groupHeaderStyle(type("caption"), fonts(), c()),
              ...selectStyle(props.groupStyle),
            }}
          />
        }
      >
        <ShadcnSelect
          value={props.value ?? null}
          placeholder={props.placeholder ?? ""}
          disabled={props.disabled === true}
          onValueChange={(value) => {
            if (value !== null) {
              choose(value);
            }
          }}
        >
          <SelectTrigger
            accessibilityLabel={props.accessibilityLabel}
            variant="ghost"
            size="sm"
            style={{ height: space[32] }}
          />
          <SelectContent items={items()} />
        </ShadcnSelect>
      </If>
    </If>
  );
}
