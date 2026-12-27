import {
  Button,
  Caption,
  colors,
  Field,
  Label,
  row,
  Selectable,
  border,
  control,
  radius,
  space,
  weight,
} from "../../../ui";
import type {
  MemoryCacheEntry,
  MemoryEventEvidence,
  MemoryLongTermResult,
} from "@yuki/client-contracts";
import { cleanup, type JSX, signal, View } from "nsh";

import { EmptyState } from "../../../components/empty-state";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  boxStyle,
  formatShortDate,
  formatShortDateTime,
  speakerLabel,
  spreadRow,
} from "./markdown";

interface SourceView {
  open: boolean;
  items?: MemoryEventEvidence[];
  failed?: boolean;
}

export function MemoryNotesTab(props: {
  scope: string;
  entries: MemoryCacheEntry[];
  longTerm?: MemoryLongTermResult;
  longTermPage: number;
  longTermNeedKey: boolean;
  phone?: boolean;
  onLongTermPage: (page: number) => void;
  onMutated: () => Promise<void>;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const adding = signal(false);
  const title = signal("");
  const content = signal("");
  const saving = signal(false);
  const saveError = signal(false);
  const showRemoved = signal(false);
  const pendingId = signal<string | null>(null);
  const sources = signal<Record<string, SourceView>>({});
  let epoch = 0;
  let closed = false;
  const isClosed = (): boolean => closed;
  cleanup(() => {
    closed = true;
  });

  const btnSize = (): 24 | 44 =>
    props.phone === true ? control.touch : control.sm;
  const v = (): "small" | "body" => (props.phone === true ? "body" : "small");
  const setSrc = (id: string, next: SourceView): void => {
    sources.set({ ...sources(), [id]: next });
  };

  const activeNotes = (): MemoryCacheEntry[] => {
    const now = Date.now();
    return props.entries.filter(
      (e) =>
        e.status === "active" && (e.expiresAt === null || e.expiresAt > now),
    );
  };
  const removedNotes = (): MemoryCacheEntry[] =>
    props.entries
      .filter((e) => e.status === "invalidated" || e.status === "superseded")
      .sort((a, b) => b.updatedAt - a.updatedAt);
  const showingRemoved = (): boolean =>
    showRemoved() && removedNotes().length > 0;
  const visible = (): MemoryCacheEntry[] =>
    showingRemoved() ? removedNotes() : activeNotes();
  const hasLongTerm = (): boolean =>
    Boolean(props.longTerm?.text.trim()) || props.longTermPage > 1;

  async function saveNewNote(): Promise<void> {
    const key = title().trim();
    const value = content().trim();
    if (closed || saving() || !key || !value) {
      return;
    }
    saving.set(true);
    saveError.set(false);
    try {
      await host.call("memory", "setNote", { scope: props.scope, key, value });
      if (isClosed()) {
        return;
      }
      title.set("");
      content.set("");
      adding.set(false);
      showRemoved.set(false);
      await props.onMutated();
    } catch {
      if (!isClosed()) {
        saveError.set(true);
      }
    } finally {
      if (!isClosed()) {
        saving.set(false);
      }
    }
  }

  async function mutateNote(
    action: "removeNote" | "restoreNote",
    id: string,
  ): Promise<void> {
    if (closed || pendingId() !== null) {
      return;
    }
    pendingId.set(id);
    try {
      const left = removedNotes().filter((e) => e.id !== id).length;
      await host.call("memory", action, { scope: props.scope, id });
      if (isClosed()) {
        return;
      }
      epoch += 1;
      const next = { ...sources() };
      delete next[id];
      sources.set(next);
      if (action === "restoreNote" && left === 0) {
        showRemoved.set(false);
      }
      await props.onMutated();
    } catch {
      // Keep current list on transient error.
    } finally {
      if (!isClosed()) {
        pendingId.set(null);
      }
    }
  }

  async function toggleSource(entry: MemoryCacheEntry): Promise<void> {
    if (closed || entry.sourceEventIds.length === 0) {
      return;
    }
    const prev = sources()[entry.id];
    if (prev && (prev.open || prev.items !== undefined)) {
      setSrc(entry.id, { ...prev, open: !prev.open });
      return;
    }
    const req = epoch;
    setSrc(entry.id, { open: true });
    try {
      const { events } = await host.call("memory", "readEvents", {
        scope: props.scope,
        eventIds: entry.sourceEventIds.slice(0, 5),
        offset: 0,
        limit: 1600,
      });
      if (!closed && req === epoch) {
        setSrc(entry.id, {
          open: sources()[entry.id]?.open ?? true,
          items: events,
        });
      }
    } catch {
      if (!closed && req === epoch) {
        setSrc(entry.id, {
          open: sources()[entry.id]?.open ?? true,
          failed: true,
        });
      }
    }
  }

  return (
    <View testID="memory-browser-notes-tab" style={{ gap: space[12] }}>
      <View style={{ ...spreadRow, flexWrap: "wrap" }}>
        <If when={host.can("memory.setNote")}>
          <Button
            tone="plain"
            size={btnSize()}
            label={uiText("memoryBrowserAddNote")}
            onPress={() => {
              adding.set(!adding());
              saveError.set(false);
            }}
          />
        </If>
        <If when={host.can("memory.restoreNote") && removedNotes().length > 0}>
          <Button
            tone={showingRemoved() ? "plain" : "ghost"}
            size={btnSize()}
            label={uiText("memoryBrowserRemovedToggle", {
              count: removedNotes().length,
            })}
            onPress={() => {
              showRemoved.set(!showingRemoved());
            }}
          />
        </If>
      </View>

      <If when={adding()}>
        <View
          testID="memory-browser-add-form"
          style={boxStyle(c(), "surface", { gap: space[8] })}
        >
          <Field
            label={uiText("memoryBrowserNoteTitleLabel")}
            placeholder={uiText("memoryBrowserNoteTitlePlaceholder")}
            value={title()}
            onChange={(t) => {
              title.set(t);
              saveError.set(false);
            }}
          />
          <Field
            multiline
            label={uiText("memoryBrowserNoteContentLabel")}
            placeholder={uiText("memoryBrowserNoteContentPlaceholder")}
            value={content()}
            onChange={(t) => {
              content.set(t);
              saveError.set(false);
            }}
          />
          <If when={saveError()}>
            <Label variant="small" tone="red">
              {uiText("memoryBrowserNoteSaveFailed")}
            </Label>
          </If>
          <View style={{ ...row, justifyContent: "flex-end", gap: space[8] }}>
            <Button
              tone="ghost"
              size={btnSize()}
              label={uiText("cancel")}
              disabled={saving()}
              onPress={() => {
                adding.set(false);
              }}
            />
            <Button
              tone="primary"
              size={btnSize()}
              label={uiText("memoryBrowserNoteSave")}
              busy={saving()}
              disabled={saving() || !title().trim() || !content().trim()}
              onPress={() => void saveNewNote()}
            />
          </View>
        </View>
      </If>

      <If
        when={visible().length > 0}
        else={
          <If when={!showingRemoved() && !hasLongTerm()}>
            <EmptyState
              size="row"
              status="empty"
              loading={uiText("memoryBrowserLoading")}
              error={{ title: uiText("memoryBrowserLoadFailed") }}
              empty={{ title: uiText("memoryBrowserNotesEmpty") }}
            />
          </If>
        }
      >
        <View style={{ gap: space[8] }}>
          <Each of={visible()} key={(e) => e.id}>
            {(entry) => {
              const src = (): SourceView | undefined => sources()[entry().id];
              const busySrc = (): boolean => {
                const source = src();
                return (
                  source?.open === true &&
                  source.failed !== true &&
                  source.items === undefined
                );
              };
              const date = (): string =>
                entry().sourceDate ?? formatShortDate(entry().updatedAt);
              return (
                <View style={boxStyle(c(), "canvas", { gap: space[8] })}>
                  <View style={{ ...spreadRow, alignItems: "flex-start" }}>
                    <Selectable style={{ flex: 1, minWidth: 0, gap: space[4] }}>
                      <Label
                        variant={v()}
                        weight={weight.medium}
                        tone={showingRemoved() ? "muted" : "ink"}
                      >
                        {entry().key}
                      </Label>
                      <Label
                        variant={v()}
                        tone={showingRemoved() ? "muted" : "mutedInk"}
                      >
                        {entry().value}
                      </Label>
                    </Selectable>
                    <If when={date()}>
                      {(d) => (
                        <Label variant="caption" tone="faint">
                          {d()}
                        </Label>
                      )}
                    </If>
                  </View>

                  <View style={{ ...spreadRow, flexWrap: "wrap" }}>
                    <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                      <If when={showingRemoved()}>
                        <Label variant="caption" tone="faint">
                          {uiText(
                            entry().status === "superseded"
                              ? "memoryBrowserReplacedStatus"
                              : "memoryBrowserRemovedStatus",
                          )}
                        </Label>
                      </If>
                      <If
                        when={
                          host.can("memory.readEvents") &&
                          entry().sourceEventIds.length > 0
                        }
                      >
                        <Button
                          tone="ghost"
                          size={btnSize()}
                          busy={busySrc()}
                          label={uiText(
                            src()?.open
                              ? "memoryBrowserHideSource"
                              : "memoryBrowserViewSource",
                          )}
                          onPress={() => void toggleSource(entry())}
                        />
                      </If>
                    </View>
                    <If
                      when={showingRemoved() || host.can("memory.removeNote")}
                    >
                      <Button
                        tone={showingRemoved() ? "plain" : "ghost"}
                        size={btnSize()}
                        busy={pendingId() === entry().id}
                        disabled={pendingId() !== null}
                        label={uiText(
                          showingRemoved()
                            ? "memoryBrowserRestoreNote"
                            : "memoryBrowserRemoveNote",
                        )}
                        onPress={() =>
                          void mutateNote(
                            showingRemoved() ? "restoreNote" : "removeNote",
                            entry().id,
                          )
                        }
                      />
                    </If>
                  </View>

                  <If when={src()?.open === true}>
                    <View
                      style={{
                        backgroundColor: c().surface,
                        borderWidth: border.hair,
                        borderColor: c().border,
                        borderRadius: radius.sm,
                        padding: space[8],
                        gap: space[8],
                      }}
                    >
                      <If when={src()?.failed === true}>
                        <Label variant="small" tone="red">
                          {uiText("memoryBrowserSourceFailed")}
                        </Label>
                      </If>
                      <If when={src()?.items}>
                        {(items) => (
                          <If
                            when={items().length > 0}
                            else={
                              <Label variant="small" tone="muted">
                                {uiText("memoryBrowserSourceEmpty")}
                              </Label>
                            }
                          >
                            <Each of={items()} key={(i) => String(i.eventId)}>
                              {(item) => (
                                <View style={{ gap: space[2] }}>
                                  <View style={{ ...row, gap: space[8] }}>
                                    <Label
                                      variant="caption"
                                      weight={weight.medium}
                                      tone="mutedInk"
                                    >
                                      {speakerLabel(item().role, item().kind)}
                                    </Label>
                                    <Label variant="caption" tone="faint">
                                      {formatShortDateTime(item().ts)}
                                    </Label>
                                  </View>
                                  <Selectable>
                                    <Label variant="small" tone="mutedInk">
                                      {`${item().text}${item().hasMore ? "…" : ""}`}
                                    </Label>
                                  </Selectable>
                                </View>
                              )}
                            </Each>
                          </If>
                        )}
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={!showingRemoved() && hasLongTerm()}>
        <View
          testID="memory-browser-long-term-section"
          style={{
            borderTopWidth: border.hair,
            borderColor: c().border,
            paddingTop: space[12],
            gap: space[8],
          }}
        >
          <View style={spreadRow}>
            <Caption text={uiText("memoryBrowserLongTermHeading")} />
            <If when={props.longTermPage > 1 || props.longTerm?.hasMore}>
              <View style={{ ...row, gap: space[4] }}>
                <Button
                  label={uiText("memoryPrevious")}
                  tooltip={uiText("memoryPrevious")}
                  iconOnly
                  icon="back"
                  tone="ghost"
                  size={btnSize()}
                  disabled={props.longTermPage <= 1}
                  onPress={() => {
                    props.onLongTermPage(props.longTermPage - 1);
                  }}
                />
                <Label variant="caption" tone="muted">
                  {uiText("memoryPage", { page: props.longTermPage })}
                </Label>
                <Button
                  label={uiText("memoryNext")}
                  tooltip={uiText("memoryNext")}
                  iconOnly
                  icon="right"
                  tone="ghost"
                  size={btnSize()}
                  disabled={props.longTerm?.hasMore !== true}
                  onPress={() => {
                    props.onLongTermPage(props.longTermPage + 1);
                  }}
                />
              </View>
            </If>
          </View>
          <Selectable style={boxStyle(c(), "surface")}>
            <Label variant={v()} tone="mutedInk">
              {props.longTerm?.text ?? ""}
            </Label>
          </Selectable>
        </View>
      </If>

      <If when={!showingRemoved() && props.longTermNeedKey}>
        <Label variant="caption" tone="muted">
          {uiText("memoryNeedKey")}
        </Label>
      </If>
    </View>
  );
}
