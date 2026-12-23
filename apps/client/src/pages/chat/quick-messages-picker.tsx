import type { QuickMessageView } from "@yuki/client-contracts";
import { filterQuickMessages } from "@yuki/client-contracts";
import { computed, effect, keymap, safeArea, signal, View } from "nsh";
import { Sheet } from "nsh/base";
import {
  Button,
  colors,
  focusRing,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { Compact } from "../../components/density";
import { canHover } from "../../components/menu";
import { hoverFade, pressFade } from "../../components/motion";
import { screenInsets } from "../../components/safe-area";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { canOpenSettings, openSettings } from "../../services/settings-opener";
import { Empty, Popover, SearchField } from "../../ui";
import { trackPopup } from "../../ui/behaviors/dismissable";

/** Desktop / tablet popover width, on the 4px grid. */
const pickerWidth = 340;
/** Max scroll height for the desktop / tablet quick-message list. */
const listMaxHeight = 280;
/** Grabber width atop the phone bottom sheet. */
const grabberWidth = 36;
/** Phone bottom sheet height cap. */
const sheetMaxHeight = "75%";

function contentPreview(content: string): string {
  return content.replace(/\s+/gu, " ").trim();
}

/**
 * Quiet composer trigger + searchable quick-messages picker (`Popover` on desktop/tablet, bottom
 * `Sheet` on phone). Clicking a row or pressing Enter inserts into the editor; Shift+Enter,
 * Cmd/Ctrl+Enter, or the trailing arrow button sends immediately without touching an existing draft.
 */
export function QuickMessagesPicker(props: {
  phone: boolean;
  disabled: boolean;
  canSendNow: boolean;
  onInsert: (content: string) => void;
  onSendNow: (content: string) => void;
  onRestoreFocus?: () => void;
}) {
  const host = useHost();
  const c = colors();
  const supported = () => host.can("quickMessages.list");
  follow(() => (supported() ? "quickMessages" : undefined));

  const open = signal(false);
  const query = signal("");
  const activeIndex = signal(0);
  const hoveredId = signal<string | undefined>(undefined);
  const composing = signal(false);

  // `Popover` calls `trackPopup` itself; track the phone sheet explicitly so Esc closes it cleanly.
  trackPopup(() => props.phone && open());

  const items = () => host.list<QuickMessageView>("quickMessages");
  const filtered = computed(() => filterQuickMessages(items(), query()));
  const clampedIndex = () => {
    const list = filtered();
    if (list.length === 0) return -1;
    return Math.min(Math.max(activeIndex(), 0), list.length - 1);
  };

  effect(() => {
    query();
    activeIndex.set(0);
  });

  effect(() => {
    if (props.disabled && open()) open.set(false);
  });

  function setOpen(next: boolean, restoreFocus = false) {
    if (next && props.disabled) return;
    open.set(next);
    if (!next) {
      query.set("");
      activeIndex.set(0);
      hoveredId.set(undefined);
      composing.set(false);
      if (restoreFocus) props.onRestoreFocus?.();
    }
  }

  function chooseInsert(item: QuickMessageView) {
    setOpen(false);
    props.onInsert(item.content);
  }

  function chooseSendNow(item: QuickMessageView) {
    if (!props.canSendNow) return;
    setOpen(false);
    props.onSendNow(item.content);
  }

  function manageInSettings() {
    setOpen(false);
    openSettings("Quick messages");
  }

  function submitActive(immediate: boolean) {
    const list = filtered();
    const picked = list[clampedIndex()];
    if (!picked) return;
    if (immediate && props.canSendNow) chooseSendNow(picked);
    else chooseInsert(picked);
  }

  // Native inputs swallow arrow keys; bind navigation and quick-send keys while open, matching
  // `command-palette.tsx`. IME composition pauses bindings so candidate selection stays untouched.
  effect(() => {
    if (!open() || props.phone || composing()) return;
    const unbind = keymap.bind(
      {
        down: () => {
          const list = filtered();
          if (list.length > 0)
            activeIndex.set((clampedIndex() + 1) % list.length);
        },
        up: () => {
          const list = filtered();
          if (list.length > 0)
            activeIndex.set((clampedIndex() - 1 + list.length) % list.length);
        },
        "shift+enter": () => submitActive(true),
        "mod+enter": () => submitActive(true),
        escape: () => setOpen(false, true),
      },
      { when: "always" },
    );
    return () => unbind();
  });

  const controlSize = () => (props.phone ? control.lg : control.md);
  const trigger = () => (
    <Button
      testID="composer-quick-messages-trigger"
      label={uiText("composerQuickMessages")}
      tooltip={!open() ? uiText("composerQuickMessages") : undefined}
      tone="ghost"
      labelTone={open() ? "ink" : "muted"}
      hoverTone="ink"
      size={controlSize()}
      icon="lightning"
      iconSize={icon.md}
      iconOnly
      disabled={props.disabled}
      onPress={() => setOpen(!open())}
    />
  );

  const surfaceInsets = screenInsets();
  const bottomInset = () => Math.max(safeArea().bottom, surfaceInsets().bottom);

  const body = () => (
    <Compact when={!props.phone}>
      <If when={props.phone}>
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            paddingHorizontal: space[16],
            paddingVertical: space[8],
          }}
        >
          <Label weight={weight.strong}>
            {uiText("composerQuickMessages")}
          </Label>
          <If when={canOpenSettings() && items().length > 0}>
            <Button
              label={uiText("composerQuickMessagesManage")}
              tone="ghost"
              size={control.md}
              onPress={manageInSettings}
            />
          </If>
        </View>
      </If>
      <If when={items().length > 0}>
        <View
          style={{
            paddingHorizontal: props.phone ? space[16] : space[8],
            paddingTop: props.phone ? 0 : space[8],
            paddingBottom: space[4],
          }}
        >
          <SearchField
            compact={!props.phone}
            autoFocus={!props.phone}
            label={uiText("composerQuickMessagesSearch")}
            placeholder={uiText("composerQuickMessagesSearch")}
            value={query()}
            onChange={query.set}
            onSubmit={() => {
              if (!composing()) submitActive(false);
            }}
            onBlur={() => composing.set(false)}
            onCompositionChange={(event) => composing.set(event.composing)}
          />
        </View>
      </If>
      <If
        when={filtered().length > 0}
        else={
          <If
            when={items().length > 0}
            else={
              <Empty
                testID="quick-messages-picker-empty"
                title={uiText("composerQuickMessagesEmpty")}
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[24],
                }}
              >
                <If when={canOpenSettings()}>
                  <Button
                    label={uiText("composerQuickMessagesOpenSettings")}
                    tone="plain"
                    size={props.phone ? control.touch : control.sm}
                    onPress={manageInSettings}
                  />
                </If>
              </Empty>
            }
          >
            <Empty
              testID="quick-messages-picker-no-match"
              title={uiText("composerQuickMessagesNoMatches")}
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[20],
              }}
            />
          </If>
        }
      >
        <SmoothScroll
          testID="quick-messages-picker-list"
          style={{
            flexShrink: 1,
            maxHeight: props.phone ? undefined : listMaxHeight,
            paddingVertical: space[4],
          }}
          scrollbar={false}
        >
          <Each of={filtered()} key={(item) => item.id}>
            {(item, index) => {
              const highlighted = () =>
                hoveredId() === item().id ||
                (!props.phone && index() === clampedIndex());
              const showSendAction = () =>
                props.phone || !canHover || highlighted();
              return (
                <View
                  testID={`quick-message-option-${item().id}`}
                  onMouseEnter={() => {
                    hoveredId.set(item().id);
                    activeIndex.set(index());
                  }}
                  onMouseLeave={() => {
                    if (hoveredId() === item().id) hoveredId.set(undefined);
                  }}
                  style={{
                    ...row,
                    marginHorizontal: props.phone ? 0 : space[4],
                    paddingLeft: props.phone ? space[16] : space[8],
                    paddingRight: props.phone ? space[12] : space[4],
                    minHeight: props.phone ? control.touch : control.lg,
                    borderRadius: props.phone ? 0 : radius.sm,
                    backgroundColor: highlighted() ? c().selected : undefined,
                    gap: space[4],
                    ...hoverFade(),
                  }}
                >
                  <View
                    role="menuitem"
                    accessibilityLabel={item().title}
                    accessibilityDescription={contentPreview(item().content)}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    activeStyle={pressFade({ backgroundColor: c().selected })}
                    onPress={() => chooseInsert(item())}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      paddingVertical: space[8],
                      gap: space[2],
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="small" weight={weight.medium} lines={1}>
                      {item().title}
                    </Label>
                    <Label variant="caption" tone="muted" lines={1}>
                      {contentPreview(item().content)}
                    </Label>
                  </View>
                  <If when={showSendAction()}>
                    <Button
                      testID={`quick-message-send-${item().id}`}
                      label={uiText("composerQuickMessagesSendNowItem", {
                        title: item().title,
                      })}
                      tooltip={uiText("composerQuickMessagesSendNow")}
                      icon="arrowUp"
                      iconOnly
                      iconSize={icon.sm}
                      size={props.phone ? control.md : control.sm}
                      tone="ghost"
                      labelTone="muted"
                      hoverTone="ink"
                      disabled={!props.canSendNow}
                      onPress={() => chooseSendNow(item())}
                    />
                  </If>
                </View>
              );
            }}
          </Each>
        </SmoothScroll>
      </If>
      <If when={!props.phone && items().length > 0}>
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            alignItems: "center",
            gap: space[8],
            borderTopWidth: border.hair,
            borderColor: c().border,
            paddingHorizontal: space[8],
            paddingVertical: space[4],
          }}
        >
          <Label variant="caption" tone="faint" lines={1} style={{ flex: 1 }}>
            {uiText("composerQuickMessagesShortcutHint")}
          </Label>
          <If when={canOpenSettings()}>
            <Button
              label={uiText("composerQuickMessagesManage")}
              tone="ghost"
              labelTone="muted"
              hoverTone="ink"
              size={control.sm}
              labelVariant="caption"
              onPress={manageInSettings}
            />
          </If>
        </View>
      </If>
    </Compact>
  );

  return (
    <If when={supported()}>
      <If
        when={props.phone}
        else={
          <Popover
            open={open()}
            placement="top"
            align="start"
            offset={space[4]}
            margin={space[8]}
            elevation="popover"
            onOpenChange={(next) => setOpen(next, !next)}
            popupStyle={{
              width: pickerWidth,
              overflow: "hidden",
              borderColor: c().strong,
            }}
            trigger={trigger()}
          >
            <View testID="quick-messages-popover">{body()}</View>
          </Popover>
        }
      >
        <View style={{ minWidth: 0, alignSelf: "center" }}>{trigger()}</View>
        <Sheet
          side="bottom"
          open={open()}
          onOpenChange={(event) => setOpen(event.open, !event.open)}
          popupStyle={{
            width: "100%",
            borderTopWidth: border.hair,
            borderColor: c().strong,
            backgroundColor: c().canvas,
            maxHeight: sheetMaxHeight,
            paddingBottom: space[8] + bottomInset(),
          }}
          backdropStyle={{ backgroundColor: c().sheetScrim }}
        >
          <View testID="quick-messages-sheet" style={{ flexShrink: 1 }}>
            <View
              style={{
                alignItems: "center",
                paddingTop: space[8],
                paddingBottom: space[4],
              }}
            >
              <View
                style={{
                  width: grabberWidth,
                  height: space[4],
                  borderRadius: radius.pill,
                  backgroundColor: c().strong,
                }}
              />
            </View>
            {body()}
          </View>
        </Sheet>
      </If>
    </If>
  );
}
