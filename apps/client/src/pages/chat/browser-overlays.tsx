/**
 * Transient overlays and inline bars for `CenterBrowserTabView`:
 * JavaScript dialogs, download relay rows, custom native `<select>` popups, and ended overlay.
 */
import type {
  AttachmentView,
  BrowserConsoleEntry,
  BrowserViewport,
  WorkspaceBrowserDialogEvent,
  WorkspaceBrowserDownloadEvent,
  WorkspaceBrowserSelectPopupEvent,
} from "@yuki/client-contracts";
import { cleanup, signal, View, type JSX } from "nsh";

import { canHover } from "../../ui/pointer";

import { uiText } from "../../i18n";
import {
  Modal,
  Selectable,
  Button,
  colors,
  Field,
  focusRing,
  Icon,
  Label,
  row,
  Screen,
  SmoothScroll,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../ui";
import {
  browserEndedText,
  browserProblem,
  formatBrowserDownloadSize,
  type BrowserEnded,
} from "./browser-session";

const fieldMinWidth = 120;
const selectPopupMinWidth = 180;
const selectPopupMaxWidth = 320;
const selectPopupMaxHeight = 240;
const endedCardMaxWidth = 360;

export function BrowserConsoleDialog(props: {
  load: () => Promise<{ entries: readonly BrowserConsoleEntry[] }>;
  onClose: () => void;
}): JSX.Element {
  const layout = Screen();
  const entries = signal<readonly BrowserConsoleEntry[]>([]);
  const status = signal(uiText("browserConsoleLoading"));
  let closed = false;
  cleanup(() => {
    closed = true;
  });
  void props
    .load()
    .then((result) => {
      if (closed) {
        return;
      }
      entries.set([...result.entries].reverse());
      status.set(result.entries.length ? "" : uiText("browserConsoleEmpty"));
    })
    .catch((error: unknown) => {
      if (!closed) {
        status.set(browserProblem(error));
      }
    });
  return (
    <Modal
      title={uiText("browserConsoleTitle")}
      phone={layout() === "phone"}
      onClose={props.onClose}
    >
      <SmoothScroll style={{ flexShrink: 1, minHeight: 0 }}>
        <Selectable style={{ gap: space[12], padding: space[16] }}>
          <If when={status()}>
            <Label variant="small" tone="muted">
              {status()}
            </Label>
          </If>
          <Each of={entries()}>
            {(entry) => (
              <View style={{ gap: space[4] }}>
                <Label variant="small">{entry().text}</Label>
                <If when={entry().url}>
                  {(url) => (
                    <Label variant="caption" tone="muted">
                      {url()}
                    </Label>
                  )}
                </If>
              </View>
            )}
          </Each>
        </Selectable>
      </SmoothScroll>
    </Modal>
  );
}

export function BrowserDialogBar(props: {
  dialog: WorkspaceBrowserDialogEvent;
  promptValue: () => string;
  onPromptChange: (value: string) => void;
  onRespond: (accept: boolean) => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="alert"
      testID="browser-dialog-bar"
      style={{
        ...row,
        flexWrap: "wrap",
        alignItems: "center",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <Icon name="info" size={icon.sm} tone="warningInk" />
      <Label variant="small" style={{ flex: 1, minWidth: fieldMinWidth }}>
        {props.dialog.message}
      </Label>
      <If when={props.dialog.dialogType === "prompt"}>
        <View style={{ minWidth: fieldMinWidth }}>
          <Field
            compact
            label={uiText("browserDialogPromptPlaceholder")}
            placeholder={uiText("browserDialogPromptPlaceholder")}
            value={props.promptValue()}
            onChange={props.onPromptChange}
            onSubmit={() => {
              props.onRespond(true);
            }}
          />
        </View>
      </If>
      <View style={{ ...row, gap: space[4] }}>
        <If when={props.dialog.dialogType !== "alert"}>
          <Button
            label={uiText("browserDialogDismiss")}
            tone="ghost"
            exit
            size={control.sm}
            onPress={() => {
              props.onRespond(false);
            }}
          />
        </If>
        <Button
          label={uiText("browserDialogAccept")}
          tone="plain"
          size={control.sm}
          onPress={() => {
            props.onRespond(true);
          }}
        />
      </View>
    </View>
  );
}

function downloadStatusLabel(item: WorkspaceBrowserDownloadEvent): string {
  const size = formatBrowserDownloadSize(
    item.attachment?.size ?? item.totalBytes ?? item.receivedBytes,
  );
  const base =
    item.state === "started"
      ? uiText("browserDownloadStarted", { name: item.filename })
      : item.state === "completed"
        ? uiText("browserDownloadCompleted", { name: item.filename })
        : item.state === "canceled"
          ? uiText("browserDownloadCanceled", { name: item.filename })
          : (item.message ?? "") ||
            uiText("browserDownloadFailed", { name: item.filename });
  return size ? `${base} (${size})` : base;
}

export function BrowserDownloadBar(props: {
  downloads: () => readonly WorkspaceBrowserDownloadEvent[];
  canSave: boolean;
  savingId: () => string | undefined;
  onSave: (file: AttachmentView) => void;
  onDismiss: (downloadId: string) => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID="browser-download-bar"
      style={{
        borderBottomWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <Each of={props.downloads()} key={(item) => item.downloadId}>
        {(item) => (
          <View
            testID={`browser-download-${item().downloadId}`}
            style={{
              ...row,
              alignItems: "center",
              gap: space[8],
              paddingHorizontal: space[12],
              paddingVertical: space[4],
            }}
          >
            <Icon
              name="download"
              size={icon.sm}
              tone={
                item().state === "failed"
                  ? "red"
                  : item().state === "completed"
                    ? "green"
                    : "muted"
              }
            />
            <Label
              variant="small"
              tone={item().state === "failed" ? "red" : "ink"}
              lines={1}
              style={{ flex: 1, minWidth: fieldMinWidth }}
            >
              {downloadStatusLabel(item())}
            </Label>
            <If
              when={
                item().state === "completed" &&
                Boolean(item().attachment) &&
                props.canSave
              }
            >
              <Button
                label={uiText("browserDownloadSave")}
                icon="download"
                tone="plain"
                size={control.sm}
                busy={props.savingId() === item().attachment?.id}
                onPress={() => {
                  const file = item().attachment;
                  if (file) {
                    props.onSave(file);
                  }
                }}
              />
            </If>
            <Button
              label={uiText("dismiss")}
              icon="close"
              iconOnly
              tone="ghost"
              size={control.sm}
              onPress={() => {
                props.onDismiss(item().downloadId);
              }}
            />
          </View>
        )}
      </Each>
    </View>
  );
}

export function BrowserSelectPopup(props: {
  popup: () => WorkspaceBrowserSelectPopupEvent;
  viewport: () => BrowserViewport;
  multiIndices: () => readonly number[];
  onToggleMulti: (index: number) => void;
  onRespond: (selectedIndices: readonly number[] | null) => void;
}): JSX.Element {
  const c = colors();
  const anchorLeft = (): number =>
    Math.max(
      space[8],
      Math.min(
        Math.round(props.popup().bounds.x),
        Math.max(
          space[8],
          props.viewport().width - selectPopupMaxWidth - space[8],
        ),
      ),
    );
  const anchorTop = (): number =>
    Math.max(
      space[8],
      Math.min(
        Math.round(
          props.popup().bounds.y + props.popup().bounds.height + space[4],
        ),
        Math.max(
          space[8],
          props.viewport().height - selectPopupMaxHeight - space[8],
        ),
      ),
    );
  const isSelected = (index: number): boolean =>
    props.popup().multiple
      ? props.multiIndices().includes(index)
      : Boolean(
          props.popup().options.find((opt) => opt.index === index)?.selected,
        );

  return (
    <View
      testID="browser-select-popup-backdrop"
      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
    >
      <View
        role="button"
        accessibilityLabel={uiText("browserSelectDismiss")}
        onPress={() => {
          props.onRespond(null);
        }}
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      />
      <View
        role="listbox"
        testID="browser-select-popup"
        style={{
          position: "absolute",
          top: anchorTop(),
          left: anchorLeft(),
          minWidth: selectPopupMinWidth,
          maxWidth: selectPopupMaxWidth,
          maxHeight: selectPopupMaxHeight,
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: radius.md,
          backgroundColor: c().surface,
          boxShadow: shadow().popover,
          overflow: "hidden",
        }}
      >
        <SmoothScroll
          style={{
            flexShrink: 1,
            minHeight: 0,
            maxHeight: props.popup().multiple
              ? selectPopupMaxHeight - 44
              : selectPopupMaxHeight,
          }}
          scrollbar={false}
        >
          <View style={{ paddingVertical: space[4] }}>
            <Each of={props.popup().options} key={(opt) => String(opt.index)}>
              {(opt) => {
                const showGroup = (): boolean => {
                  const group = opt().groupLabel;
                  if (group === undefined || group === "") {
                    return false;
                  }
                  const opts = props.popup().options;
                  const pos = opts.findIndex(
                    (item) => item.index === opt().index,
                  );
                  return pos === 0 || opts[pos - 1]?.groupLabel !== group;
                };
                const selected = (): boolean => isSelected(opt().index);
                return (
                  <>
                    <If when={showGroup()}>
                      <View
                        style={{
                          paddingHorizontal: space[12],
                          paddingTop: space[8],
                          paddingBottom: space[2],
                        }}
                      >
                        <Label
                          variant="caption"
                          tone="muted"
                          weight={weight.medium}
                          lines={1}
                        >
                          {opt().groupLabel ?? ""}
                        </Label>
                      </View>
                    </If>
                    <View
                      testID={`browser-select-option-${opt().index}`}
                      role="option"
                      accessibilityLabel={opt().label}
                      accessibilityState={{
                        selected: selected(),
                        disabled: Boolean(opt().disabled),
                      }}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      hoverStyle={
                        canHover && opt().disabled !== true
                          ? { backgroundColor: c().selectedSoft }
                          : undefined
                      }
                      onPress={() => {
                        if (opt().disabled === true) {
                          return;
                        }
                        if (props.popup().multiple) {
                          props.onToggleMulti(opt().index);
                        } else {
                          props.onRespond([opt().index]);
                        }
                      }}
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[8],
                        minHeight: control.md,
                        paddingHorizontal: space[12],
                        paddingVertical: space[4],
                        backgroundColor: selected() ? c().selected : undefined,
                        opacity: opt().disabled === true ? opacity.disabled : 1,
                        cursor: opt().disabled === true ? "default" : "pointer",
                      }}
                    >
                      <Label
                        variant="small"
                        tone={opt().disabled === true ? "muted" : "ink"}
                        lines={1}
                        style={{ flex: 1 }}
                      >
                        {opt().label}
                      </Label>
                      <If when={selected()}>
                        <Icon name="check" size={icon.sm} tone="ink" />
                      </If>
                    </View>
                  </>
                );
              }}
            </Each>
          </View>
        </SmoothScroll>
        <If when={props.popup().multiple}>
          <View
            style={{
              ...row,
              flexShrink: 0,
              justifyContent: "flex-end",
              gap: space[4],
              paddingHorizontal: space[8],
              paddingVertical: space[4],
              borderTopWidth: 1,
              borderColor: c().border,
            }}
          >
            <Button
              label={uiText("browserDialogDismiss")}
              tone="ghost"
              exit
              size={control.sm}
              onPress={() => {
                props.onRespond(null);
              }}
            />
            <Button
              label={uiText("browserSelectApply")}
              tone="plain"
              size={control.sm}
              onPress={() => {
                props.onRespond(props.multiIndices());
              }}
            />
          </View>
        </If>
      </View>
    </View>
  );
}

export function BrowserEndedOverlay(props: {
  ended: BrowserEnded;
  reopening: () => boolean;
  onReopen: () => void;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID="browser-ended-bar"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: "center",
        justifyContent: "center",
        padding: space[24],
        backgroundColor: c().canvas,
      }}
    >
      <View
        style={{
          alignItems: "center",
          gap: space[12],
          maxWidth: endedCardMaxWidth,
          padding: space[20],
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: radius.lg,
          backgroundColor: c().surface,
          boxShadow: shadow().card,
        }}
      >
        <Icon name="globe" size={icon.lg} tone="muted" />
        <Label variant="body" tone="mutedInk" style={{ textAlign: "center" }}>
          {browserEndedText(props.ended)}
        </Label>
        <View style={{ ...row, gap: space[8] }}>
          <Button
            label={uiText("centerFileCloseTab")}
            tone="ghost"
            exit
            size={control.md}
            onPress={props.onClose}
          />
          <Button
            label={uiText("browserReopen")}
            tone="plain"
            size={control.md}
            busy={props.reopening()}
            onPress={props.onReopen}
          />
        </View>
      </View>
    </View>
  );
}
