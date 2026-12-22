import type { LlmModel, ProvidersView } from "@yuki/client-contracts";
import type { TextStyle, ViewRef, ViewStyle } from "nsh";
import type { SelectItem, SelectProps } from "nsh/base";
import { computed, effect, keymap, safeArea, signal, View } from "nsh";
import { Select } from "nsh/base";
import {
  canHover,
  inSheet,
  menuEngine,
  MenuFrame,
  menuPresentation,
  MenuRow,
  touchRow,
  touchScreen,
} from "../components/menu";
import { screenInsets } from "../components/safe-area";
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
  textStyle,
} from "../components/theme";
import {
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../components/tokens";
import { uiText, useText } from "../i18n";
import { useHost } from "../services/host";
import { createRovingFocus, createTypeahead } from "./behaviors";
import { Button } from "./button";
import { SearchField } from "./search-field";
import { Icon, Label } from "./text";

/** The menu of a select on a desktop, unless its caller says. */
const menuWidth = 220;
/** A choice's row in a phone sheet. */
const sheetRowHeight = 52;
/** How much of the screen a phone's select sheet may take. */
const sheetMaxHeight = "80%";

/** The model picker's popup: wide enough for a provider's long model ids. */
const popupWidth = 336;
const popupHeight = 312;
const searchHeight = 36;

/**
 * NSH's `Select`, shown as the layout says (`menuPresentation`): a sheet at
 * the bottom in the phone layout, a popup at the trigger in the tablet and
 * desktop layouts, whatever the platform. Searchable selects, phone sheets,
 * and touch-tablet popups always render through Tone UI `MenuFrame` +
 * `SearchField` + `MenuRow` with full keyboard navigation (`createRovingFocus`
 * / `createTypeahead`); plain desktop popups keep NSH's `Select`.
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
  },
) {
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const layout = Screen();
  const presentation = () => menuPresentation(layout());
  const sheet = () => presentation() === "sheet";
  const native = () =>
    !props.searchable &&
    presentation() === "popup" &&
    menuEngine("popup") === "menu";
  const text = useText();
  const open = signal(false);
  const isOpen = () => props.open ?? open();
  const query = signal("");
  const composing = signal(false);
  const highlighted = signal<string | undefined>(undefined);
  const items = () => props.items ?? [];
  const filtered = computed(() => {
    const all = items();
    if (!props.searchable) return all;
    const needle = query().trim().toLowerCase();
    if (!needle) return all;
    return all.filter(
      (item) =>
        item.title.toLowerCase().includes(needle) ||
        (item.group?.toLowerCase().includes(needle) ?? false),
    );
  });
  const itemStyle = () => (props.itemStyle ?? {}) as TextStyle;
  const choose = (value: string) => props.onChange?.({ value });
  const setOpen = (next: boolean) => {
    open.set(next);
    props.onOpenChange?.({
      open: next,
      reason: next ? "triggerPress" : "cancel",
    });
  };

  effect(() => {
    if (!isOpen()) {
      query.set("");
      composing.set(false);
    }
  });

  effect(() => {
    if (!props.searchable || !isOpen()) return;
    const list = filtered();
    const current = highlighted();
    if (
      current !== undefined &&
      list.some((item) => item.value === current && !item.disabled)
    ) {
      return;
    }
    const chosenMatch = list.find(
      (item) => item.value === props.value && !item.disabled,
    );
    const first = chosenMatch ?? list.find((item) => !item.disabled);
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
    onFocusChange: (id) => highlighted.set(id),
  });
  const attachRow = (value: string, node: ViewRef | null) => {
    roving.register(value, node);
    if (node) rows.set(value, node);
    else rows.delete(value);
  };
  const activeRow = () => {
    const id = highlighted();
    return id !== undefined ? (rows.get(id) ?? null) : null;
  };

  effect(() => {
    if (!props.searchable || !isOpen() || composing()) return;
    const unbind = keymap.bind(
      {
        down: () => roving.move(1),
        up: () => roving.move(-1),
        home: () => roving.focusEdge("first"),
        end: () => roving.focusEdge("last"),
      },
      { when: "always" },
    );
    return () => unbind();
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

  const searchHeader = () => (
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
          onCompositionChange={(event) => composing.set(event.composing)}
          onBlur={() => composing.set(false)}
          onChange={(next) => {
            query.set(next);
            const first = filtered().find((item) => !item.disabled);
            highlighted.set(first?.value);
          }}
          onSubmit={() => {
            if (composing()) return;
            const id = highlighted();
            const match =
              (id !== undefined
                ? filtered().find((item) => item.value === id && !item.disabled)
                : undefined) ?? filtered().find((item) => !item.disabled);
            if (!match) return;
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
          disabled={props.disabled}
          scroll={Boolean(props.searchable)}
          align={props.align === "end" ? "end" : "start"}
          offset={props.offset ?? space[4]}
          open={isOpen()}
          onOpenChange={setOpen}
          header={props.searchable ? searchHeader() : undefined}
          popupStyle={{
            width: props.menuWidth ?? menuWidth,
            maxHeight: props.searchable ? popupHeight : undefined,
            ...(props.popupStyle as ViewStyle | undefined),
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
                  onPress={() => setOpen(false)}
                />
              </View>
            </If>
          }
          trigger={
            // NSH's Select names its trigger; the trigger here says the same.
            <View
              accessibilityLabel={props.accessibilityLabel}
              accessibilityValue={{
                text: items().find((item) => item.value === props.value)?.title,
              }}
              focusVisibleStyle={focusRing(c())}
              onKeyDown={(event) => {
                if (!props.searchable) typeahead.onKeyDown(event);
              }}
            >
              {props.trigger}
            </View>
          }
        >
          <View
            style={{
              paddingVertical: sheet() ? 0 : space[4],
            }}
            onKeyDown={(event) => {
              if (!props.searchable) typeahead.onKeyDown(event);
            }}
          >
            <If when={props.searchable && filtered().length === 0}>
              <If
                when={props.empty}
                else={
                  <View
                    style={{
                      paddingVertical: space[16],
                      paddingHorizontal: sheet() ? space[16] : space[12],
                      alignItems: "center",
                    }}
                  >
                    <Label variant="small" tone="muted">
                      {props.emptyText ?? uiText("paletteNothing")}
                    </Label>
                  </View>
                }
              >
                {(empty) => empty()}
              </If>
            </If>
            <Each of={filtered()} key={(item) => item.value}>
              {(item) => {
                const chosen = () => item().value === props.value;
                const active = () =>
                  Boolean(props.searchable) && highlighted() === item().value;
                return (
                  <MenuRow
                    ref={(node) => attachRow(item().value, node)}
                    role="menuitemradio"
                    label={item().title}
                    checked={chosen()}
                    disabled={item().disabled}
                    style={{
                      ...row,
                      gap: inSheet() ? space[12] : space[8],
                      minHeight: inSheet()
                        ? sheetRowHeight
                        : touchScreen
                          ? touchRow
                          : (itemStyle().minHeight ?? control.lg),
                      paddingHorizontal: inSheet()
                        ? space[16]
                        : (itemStyle().paddingHorizontal ?? space[12]),
                      ...(inSheet()
                        ? { borderTopWidth: 1, borderColor: c().border }
                        : {}),
                      backgroundColor: active()
                        ? c().selected
                        : chosen()
                          ? props.searchable
                            ? c().selectedSoft
                            : c().selected
                          : undefined,
                    }}
                    onSelect={() => choose(item().value)}
                  >
                    <If
                      when={props.renderItem}
                      else={
                        <>
                          <Label
                            variant="small"
                            mono={props.mono}
                            weight={chosen() ? weight.medium : undefined}
                            tone={item().disabled ? "muted" : undefined}
                            lines={1}
                            style={{ flex: 1, minWidth: 0 }}
                          >
                            {item().title}
                          </Label>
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
                          disabled: !!item().disabled,
                          index: items().indexOf(item()),
                          group: item().group,
                        })
                      }
                    </If>
                  </MenuRow>
                );
              }}
            </Each>
          </View>
        </MenuFrame>
      }
    >
      <Select
        {...props}
        popupStyle={{
          minWidth: props.menuWidth ?? menuWidth,
          maxHeight: popupHeight,
          backgroundColor: c().canvas,
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: radius.md,
          overflow: "hidden",
          boxShadow: shadow().popover,
          ...(props.popupStyle as ViewStyle | undefined),
        }}
        itemStyle={{
          color: c().ink,
          fontFamily: fontFamily(fonts().interface),
          fontSize: type("small").size,
          paddingHorizontal: space[8],
          minHeight: control.lg,
          ...itemStyle(),
        }}
        searchStyle={{
          color: c().ink,
          placeholderColor: c().muted,
          paddingHorizontal: space[8],
          height: searchHeight,
          borderBottomWidth: 1,
          borderColor: c().border,
          ...(props.searchStyle as TextStyle | undefined),
        }}
        groupStyle={{
          ...groupHeaderStyle(type("caption"), fonts(), c()),
          ...(props.groupStyle as TextStyle | undefined),
        }}
      />
    </If>
  );
}

/** Models available from the host’s configured services. */
export function useModels() {
  const host = useHost();
  return () => {
    const configured =
      host.section<ProvidersView>("providers", "config")?.providers ?? [];
    return [
      ...host
        .list<LlmModel>("llm", "models")
        .filter((model) => model.available)
        .map((model) => ({
          id: `llm:${model.id}`,
          name: model.name,
          provider: "Gateway",
        })),
      ...configured
        .filter((provider) => provider.id !== "llm")
        .flatMap((provider) =>
          provider.models.map((model) => ({
            id: `${provider.id}:${model.id}`,
            name: model.name ?? model.id,
            provider: provider.name,
          })),
        ),
    ];
  };
}

export function ModelSelect(props: {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  /** Drawn as the caller's form draws its other fields, when it has an opinion. */
  triggerStyle?: ViewStyle;
  /** What there is to choose, where it is not the host's model services: a runtime's own
   * models, as NSH's `Select` lists them. Without it the host's models are the choice. */
  items?: readonly SelectItem[];
  /** It does not open, while a choice is being kept. */
  disabled?: boolean;
}) {
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const layout = Screen();
  const phone = () => layout() === "phone";
  const surfaceInsets = screenInsets();
  const bottomInset = () => Math.max(safeArea().bottom, surfaceInsets().bottom);
  const models = useModels();
  const items = () => {
    const given = props.items;
    const all: SelectItem[] = given
      ? [...given]
      : models().map((model) => ({
          value: model.id,
          title: model.name,
          group: model.provider,
        }));
    // A model no list names any more stays choosable, by its id, until another is chosen.
    if (props.value && !all.some((item) => item.value === props.value))
      all.unshift(
        given
          ? { value: props.value, title: props.value }
          : { value: props.value, title: props.value, group: "Current model" },
      );
    return all;
  };
  return (
    <Select
      accessibilityLabel={uiText("model")}
      disabled={props.disabled}
      items={items()}
      value={props.value || null}
      placeholder={props.placeholder ?? uiText("selectModel")}
      searchable
      searchPlaceholder={uiText("searchModels")}
      searchAccessibilityLabel={uiText("searchModels")}
      cover={false}
      offset={2}
      backdropStyle={phone() ? { backgroundColor: c().sheetScrim } : undefined}
      popupStyle={
        phone()
          ? {
              width: "100%",
              borderWidth: 0,
              borderTopWidth: 1,
              borderColor: c().strong,
              backgroundColor: c().canvas,
              maxHeight: sheetMaxHeight,
              paddingBottom: space[8] + bottomInset(),
            }
          : {
              minWidth: popupWidth,
              borderWidth: 1,
              borderColor: c().strong,
              borderRadius: radius.lg,
              overflow: "hidden",
              backgroundColor: c().canvas,
              boxShadow: shadow().popover,
              maxHeight: popupHeight,
            }
      }
      searchStyle={{
        color: c().ink,
        placeholderColor: c().muted,
        fontFamily: fontFamily(fonts().interface),
        ...textStyle(type("small")),
        paddingHorizontal: phone() ? space[16] : space[12],
        height: phone() ? control.touch : searchHeight,
        backgroundColor: "transparent",
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
      groupStyle={{
        ...groupHeaderStyle(type("caption"), fonts(), c()),
        paddingHorizontal: phone() ? space[16] : space[12],
        paddingTop: space[8],
        paddingBottom: space[4],
      }}
      itemStyle={{
        minHeight: phone()
          ? sheetRowHeight
          : touchScreen
            ? touchRow
            : control.md,
        paddingHorizontal: 0,
        color: c().ink,
        fontFamily: fontFamily(fonts().interface),
        fontSize: type("small").size,
      }}
      empty={
        <View
          style={{
            alignItems: "center",
            paddingVertical: space[24],
            paddingHorizontal: space[12],
          }}
        >
          <Label variant="small" tone="muted">
            {uiText("noModelsMatch")}
          </Label>
        </View>
      }
      renderItem={(item) => (
        <View
          style={{
            ...row,
            flex: 1,
            height: phone()
              ? sheetRowHeight
              : touchScreen
                ? touchRow
                : control.md,
            gap: phone() ? space[12] : space[8],
            paddingHorizontal: phone() ? space[16] : space[12],
            ...(phone() ? { borderTopWidth: 1, borderColor: c().border } : {}),
            backgroundColor:
              item.value === props.value ? c().selected : "transparent",
          }}
        >
          <Label
            variant="small"
            lines={1}
            tone={item.disabled ? "faint" : "ink"}
            style={{ flex: 1 }}
          >
            {item.title}
          </Label>
          <View style={{ width: space[12], height: space[12], flexShrink: 0 }}>
            <If when={item.value === props.value}>
              <Icon name="check" size={icon.sm} />
            </If>
          </View>
        </View>
      )}
      trigger={
        <View
          hoverStyle={canHover ? { borderColor: c().strong } : undefined}
          focusVisibleStyle={focusRing(c())}
          style={{
            ...row,
            height: control.md,
            gap: space[8],
            paddingHorizontal: space[8],
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: radius.md,
            backgroundColor: c().input,
            cursor: props.disabled ? "default" : "pointer",
            opacity: props.disabled ? opacity.disabled : undefined,
            ...props.triggerStyle,
          }}
        >
          <Label variant="small" lines={1} style={{ flex: 1 }}>
            {items().find((item) => item.value === props.value)?.title ??
              props.placeholder ??
              uiText("selectModel")}
          </Label>
          <Icon name="down" size={icon.sm} tone="muted" />
        </View>
      }
      onChange={({ value }) => props.onChange(value ?? "")}
    />
  );
}
