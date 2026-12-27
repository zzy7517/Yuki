import type {
  MemorySearchHit,
  MemorySessionEvent,
  MemorySessionSummary,
  MemorySessionTranscript,
} from "@yuki/client-contracts";
import { cleanup, type JSX, signal, View } from "nsh";

import { EmptyState, type EmptyStatus } from "../../../components/empty-state";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  Disclosure,
  SearchField,
  Button,
  colors,
  Label,
  Selectable,
  border,
  control,
  space,
  weight,
} from "../../../ui";
import {
  boxStyle,
  formatShortDateTime,
  speakerLabel,
  spreadRow,
} from "./markdown";

const SEARCH_DEBOUNCE_MS = 220;
const PAGE_SIZE = 50;

const isToolEvent = (e: MemorySessionEvent): boolean =>
  e.role === "tool" || e.kind === "tool_call" || e.kind === "tool_result";

const toolHeading = (e: MemorySessionEvent): string => {
  const name = e.toolName?.trim();
  return name !== undefined && name !== ""
    ? uiText(
        e.kind === "tool_call"
          ? "memoryBrowserToolCall"
          : "memoryBrowserToolResult",
        { name },
      )
    : uiText("memoryBrowserToolGeneric");
};

function SessionRowCard(props: {
  title: string;
  trailing: string;
  meta?: string;
  snippet?: string;
  snippetLines?: number;
  clickable: boolean;
  phone?: boolean;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.title}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      style={boxStyle(c(), "canvas", {
        gap: space[4],
        cursor: props.clickable ? "pointer" : "default",
      })}
    >
      <View style={spreadRow}>
        <Label
          variant={props.phone === true ? "body" : "small"}
          weight={weight.medium}
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {props.title}
        </Label>
        <Label variant="caption" tone="faint">
          {props.trailing}
        </Label>
      </View>
      <If when={props.meta}>
        {(m) => (
          <Label variant="caption" tone="faint">
            {m()}
          </Label>
        )}
      </If>
      <If when={props.snippet}>
        {(s) => (
          <Label variant="small" tone="muted" lines={props.snippetLines ?? 2}>
            {s()}
          </Label>
        )}
      </If>
    </View>
  );
}

export function MemorySessionsTab(props: {
  scope: string;
  sessions: MemorySessionSummary[];
  phone?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const query = signal("");
  const searching = signal(false);
  const searchFailed = signal(false);
  const hits = signal<MemorySearchHit[] | undefined>();
  const activeId = signal<string | null>(null);
  const transcript = signal<MemorySessionTranscript | undefined>();
  const loading = signal(false);
  const loadingMore = signal(false);
  const failed = signal(false);
  const fullTexts = signal<Record<number, string>>({});
  const expandingId = signal<number | null>(null);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let searchEpoch = 0;
  let readerEpoch = 0;
  let closed = false;
  const isClosed = (): boolean => closed;
  cleanup(() => {
    closed = true;
    clearTimeout(timer);
  });

  const btnSize = (): 24 | 44 =>
    props.phone === true ? control.touch : control.sm;
  const canSearch = (): boolean => host.can("memory.searchSessions");
  const canRead = (): boolean => host.can("memory.readSession");

  async function runSearch(raw: string): Promise<void> {
    const q = raw.trim();
    const epoch = (searchEpoch += 1);
    if (!q || !canSearch()) {
      searching.set(false);
      searchFailed.set(false);
      hits.set(undefined);
      return;
    }
    searching.set(true);
    searchFailed.set(false);
    try {
      const ans = await host.call("memory", "searchSessions", {
        scope: props.scope,
        query: q,
        limit: 25,
      });
      if (!closed && epoch === searchEpoch) {
        hits.set(ans.hits);
      }
    } catch {
      if (!closed && epoch === searchEpoch) {
        hits.set(undefined);
        searchFailed.set(true);
      }
    } finally {
      if (!closed && epoch === searchEpoch) {
        searching.set(false);
      }
    }
  }

  function onQuery(next: string): void {
    query.set(next);
    clearTimeout(timer);
    if (!next.trim()) {
      searchEpoch += 1;
      searching.set(false);
      searchFailed.set(false);
      hits.set(undefined);
      return;
    }
    timer = setTimeout(() => void runSearch(next), SEARCH_DEBOUNCE_MS);
  }

  async function openSession(sessionId: string): Promise<void> {
    if (closed || !canRead()) {
      return;
    }
    const epoch = (readerEpoch += 1);
    activeId.set(sessionId);
    transcript.set(undefined);
    fullTexts.set({});
    loading.set(true);
    failed.set(false);
    try {
      const doc = await host.call("memory", "readSession", {
        scope: props.scope,
        sessionId,
        fromSeq: 1,
        toSeq: PAGE_SIZE,
      });
      if (!isClosed() && epoch === readerEpoch) {
        transcript.set(doc);
      }
    } catch {
      if (!isClosed() && epoch === readerEpoch) {
        failed.set(true);
      }
    } finally {
      if (!isClosed() && epoch === readerEpoch) {
        loading.set(false);
      }
    }
  }

  async function loadMore(): Promise<void> {
    const cur = transcript();
    if (
      closed ||
      cur?.hasMore !== true ||
      cur.nextFromSeq === null ||
      loadingMore()
    ) {
      return;
    }
    const epoch = readerEpoch;
    loadingMore.set(true);
    try {
      const next = await host.call("memory", "readSession", {
        scope: props.scope,
        sessionId: cur.sessionId,
        fromSeq: cur.nextFromSeq,
        toSeq: cur.nextFromSeq + PAGE_SIZE - 1,
      });
      if (isClosed() || epoch !== readerEpoch) {
        return;
      }
      const seen = new Set(cur.events.map((e) => e.seq));
      transcript.set({
        ...next,
        events: [...cur.events, ...next.events.filter((e) => !seen.has(e.seq))],
      });
    } catch {
      // Keep already-loaded messages visible.
    } finally {
      if (!isClosed() && epoch === readerEpoch) {
        loadingMore.set(false);
      }
    }
  }

  async function expandFull(ev: MemorySessionEvent): Promise<void> {
    if (closed || expandingId() !== null || !host.can("memory.readEvents")) {
      return;
    }
    const epoch = readerEpoch;
    expandingId.set(ev.id);
    try {
      const slice = (
        await host.call("memory", "readEvents", {
          scope: props.scope,
          eventIds: [ev.id],
          offset: 0,
          limit: 48_000,
        })
      ).events[0];
      if (!closed && epoch === readerEpoch && slice) {
        fullTexts.set({ ...fullTexts(), [ev.id]: slice.text });
      }
    } finally {
      if (!isClosed() && epoch === readerEpoch) {
        expandingId.set(null);
      }
    }
  }

  const readerStatus = (): EmptyStatus =>
    failed() ? "error" : loading() ? "loading" : "empty";

  return (
    <View testID="memory-browser-sessions-tab" style={{ gap: space[12] }}>
      <If
        when={activeId()}
        else={
          <View style={{ gap: space[12] }}>
            <If when={canSearch()}>
              <SearchField
                label={uiText("memoryBrowserSessionsSearch")}
                placeholder={uiText("memoryBrowserSessionsSearchPlaceholder")}
                value={query()}
                onChange={onQuery}
                onSubmit={() => {
                  clearTimeout(timer);
                  void runSearch(query());
                }}
              />
            </If>

            <If
              when={query().trim().length > 0 && canSearch()}
              else={
                <If
                  when={props.sessions.length > 0}
                  else={
                    <EmptyState
                      size="row"
                      status="empty"
                      loading={uiText("memoryBrowserLoading")}
                      error={{ title: uiText("memoryBrowserLoadFailed") }}
                      empty={{ title: uiText("memoryBrowserSessionsEmpty") }}
                    />
                  }
                >
                  <View style={{ gap: space[8] }}>
                    <Each of={props.sessions} key={(s) => s.id}>
                      {(item) => (
                        <SessionRowCard
                          title={item().title}
                          trailing={uiText(
                            item().kind === "task"
                              ? "memoryBrowserSessionKindTask"
                              : "memoryBrowserSessionKindChat",
                          )}
                          meta={`${formatShortDateTime(item().updatedAt)} · ${uiText(
                            "memoryBrowserSessionCount",
                            { count: item().eventCount },
                          )}`}
                          snippet={(item().summary?.trim() ?? "") || undefined}
                          clickable={canRead()}
                          phone={props.phone}
                          onPress={() => void openSession(item().id)}
                        />
                      )}
                    </Each>
                  </View>
                </If>
              }
            >
              <If
                when={
                  !searching() && !searchFailed() && (hits()?.length ?? 0) > 0
                }
                else={
                  <EmptyState
                    size="row"
                    status={
                      searchFailed()
                        ? "error"
                        : searching()
                          ? "loading"
                          : "empty"
                    }
                    loading={uiText("memoryBrowserLoading")}
                    error={{
                      title: uiText("memoryBrowserLoadFailed"),
                      retry: () => void runSearch(query()),
                    }}
                    empty={{ title: uiText("memoryBrowserSessionsNoMatch") }}
                  />
                }
              >
                <View style={{ gap: space[8] }}>
                  <Each of={hits() ?? []} key={(h) => String(h.eventId)}>
                    {(hit) => (
                      <SessionRowCard
                        title={hit().sessionTitle}
                        trailing={formatShortDateTime(hit().ts)}
                        snippet={hit().snippet}
                        snippetLines={3}
                        clickable={canRead()}
                        onPress={() => void openSession(hit().sessionId)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </If>
          </View>
        }
      >
        {(sid) => (
          <View
            testID="memory-browser-session-reader"
            style={{ gap: space[12] }}
          >
            <View
              style={{
                ...spreadRow,
                paddingBottom: space[8],
                borderBottomWidth: border.hair,
                borderColor: c().border,
              }}
            >
              <Button
                tone="ghost"
                icon="arrowLeft"
                size={btnSize()}
                label={uiText("memoryBrowserBackToList")}
                onPress={() => {
                  readerEpoch += 1;
                  activeId.set(null);
                  transcript.set(undefined);
                }}
              />
              <If when={transcript()}>
                {(doc) => (
                  <View
                    style={{ flex: 1, minWidth: 0, alignItems: "flex-end" }}
                  >
                    <Label variant="small" weight={weight.medium} lines={1}>
                      {doc().title}
                    </Label>
                    <Label variant="caption" tone="faint">
                      {uiText("memoryBrowserSessionCount", {
                        count: doc().totalEvents,
                      })}
                    </Label>
                  </View>
                )}
              </If>
            </View>

            <If
              when={(transcript()?.events.length ?? 0) > 0}
              else={
                <EmptyState
                  size="row"
                  status={readerStatus()}
                  loading={uiText("memoryBrowserLoading")}
                  error={{
                    title: uiText("memoryBrowserLoadFailed"),
                    retry: () => void openSession(sid()),
                  }}
                  empty={{ title: uiText("memoryBrowserSessionEmpty") }}
                />
              }
            >
              <View style={{ gap: space[8] }}>
                <Each of={transcript()?.events ?? []} key={(e) => String(e.id)}>
                  {(ev) => {
                    const text = (): string =>
                      fullTexts()[ev().id] ?? ev().content;
                    const expandBtn = (): JSX.Element => (
                      <If
                        when={
                          ev().hasFullText &&
                          host.can("memory.readEvents") &&
                          fullTexts()[ev().id] === undefined
                        }
                      >
                        <Button
                          tone="ghost"
                          size={btnSize()}
                          busy={expandingId() === ev().id}
                          label={uiText("memoryBrowserExpandFullText")}
                          onPress={() => void expandFull(ev())}
                        />
                      </If>
                    );
                    return (
                      <If
                        when={isToolEvent(ev())}
                        else={
                          <View
                            style={boxStyle(
                              c(),
                              ev().role === "user" ? "surface" : "canvas",
                              { gap: space[4] },
                            )}
                          >
                            <View style={spreadRow}>
                              <Label
                                variant="caption"
                                weight={weight.medium}
                                tone="mutedInk"
                              >
                                {speakerLabel(ev().role, ev().kind)}
                              </Label>
                              <Label variant="caption" tone="faint">
                                {formatShortDateTime(ev().ts)}
                              </Label>
                            </View>
                            <Selectable>
                              <Label
                                variant={
                                  props.phone === true ? "body" : "small"
                                }
                              >
                                {text()}
                              </Label>
                            </Selectable>
                            {expandBtn()}
                          </View>
                        }
                      >
                        <View style={boxStyle(c(), "surface", { padding: 0 })}>
                          <Disclosure.Root>
                            <Disclosure.Trigger
                              label={toolHeading(ev())}
                              style={{
                                paddingHorizontal: space[12],
                                minHeight:
                                  props.phone === true
                                    ? control.touch
                                    : space[32],
                              }}
                            >
                              <View
                                style={{ ...spreadRow, flex: 1, minWidth: 0 }}
                              >
                                <Label
                                  variant="caption"
                                  tone={ev().isError ? "red" : "muted"}
                                  lines={1}
                                  style={{ flex: 1, minWidth: 0 }}
                                >
                                  {toolHeading(ev())}
                                </Label>
                                <Label variant="caption" tone="faint">
                                  {formatShortDateTime(ev().ts)}
                                </Label>
                              </View>
                            </Disclosure.Trigger>
                            <Disclosure.Content
                              style={{
                                paddingHorizontal: space[12],
                                paddingBottom: space[12],
                                gap: space[8],
                              }}
                            >
                              <Selectable>
                                <Label variant="caption" mono tone="mutedInk">
                                  {text()}
                                </Label>
                              </Selectable>
                              {expandBtn()}
                            </Disclosure.Content>
                          </Disclosure.Root>
                        </View>
                      </If>
                    );
                  }}
                </Each>
                <If when={transcript()?.hasMore === true}>
                  <View style={{ alignItems: "center", paddingTop: space[4] }}>
                    <Button
                      tone="plain"
                      size={btnSize()}
                      busy={loadingMore()}
                      disabled={loadingMore()}
                      label={uiText("memoryBrowserLoadMore")}
                      onPress={() => void loadMore()}
                    />
                  </View>
                </If>
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
