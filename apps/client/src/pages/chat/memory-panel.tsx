import type {
  ConversationInfo,
  ConversationResults,
  GlobalLeaderView,
  MemoryCacheEntry,
  MemoryEventEvidence,
  MemorySearchHit,
  MemorySettings,
  MemorySource,
} from "@yuki/client-contracts";
import { cleanup, type JSX, signal, View } from "nsh";

import { EmptyState, type EmptyStatus } from "../../components/empty-state";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import {
  Disclosure,
  Segmented,
  Button,
  colors,
  Field,
  Label,
  row,
  Selectable,
  control,
  space,
  weight,
} from "../../ui";

type Page = ConversationResults["readMemory"];

interface EvidenceState {
  open: boolean;
  busy: boolean;
  failed: boolean;
  loaded: boolean;
  items: MemoryEventEvidence[];
}

function stripInlineHotCache(text: string): string {
  if (!text.startsWith("L0 Hot Cache\n")) {
    return text;
  }
  const splitIndex = text.indexOf("\n\n");
  return splitIndex >= 0 ? text.slice(splitIndex + 2) : "";
}

export function memoryScope(
  host: ReturnType<typeof useHost>,
  id: string,
  info?: ConversationInfo,
): "personal" | "project" | undefined {
  if (
    !host.can("conversations.readMemory") ||
    info?.id !== id ||
    info.archived
  ) {
    return undefined;
  }
  const settings = host.section<MemorySettings>("conversations", "memory");
  const logIndexActive = settings?.logIndex?.enabled === true;
  const legacySqlite =
    settings?.logIndex === undefined &&
    String(settings?.provider ?? "") === "sqlite";
  if (
    info.type === "project" &&
    (info.isMain === true || logIndexActive || legacySqlite)
  ) {
    return "project";
  }
  const leader = host.section<GlobalLeaderView | null>(
    "conversations",
    "globalLeader",
  );
  return leader?.conversationId === id &&
    (settings?.enabled === true || logIndexActive)
    ? "personal"
    : undefined;
}

export function MemoryPanel(props: {
  id: string;
  scope: "personal" | "project";
  /** Pin to a specific memory source (e.g. `log_index` for ordinary project chats, `long_term` in Settings). */
  source?: MemorySource;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const title = (): string =>
    uiText(props.scope === "personal" ? "memoryPersonal" : "memoryProject");
  const settings = (): MemorySettings | undefined =>
    host.section<MemorySettings>("conversations", "memory");
  const bothActive = (): boolean =>
    props.source === undefined &&
    settings()?.enabled === true &&
    settings()?.logIndex?.enabled === true;
  const defaultSource = (): MemorySource => {
    if (props.source !== undefined) {
      return props.source;
    }
    const legacySqlite =
      settings()?.logIndex === undefined &&
      String(settings()?.provider ?? "") === "sqlite";
    if (
      legacySqlite ||
      (settings()?.enabled !== true && settings()?.logIndex?.enabled === true)
    ) {
      return "log_index";
    }
    return "long_term";
  };
  const key = (): string =>
    JSON.stringify([
      hostIdentity(host.address()),
      props.id,
      props.scope,
      props.source,
      settings()?.provider,
      settings()?.hasKey,
      settings()?.enabled,
      settings()?.logIndex?.enabled,
      settings()?.revision,
    ]);
  // Always start folded at a new destination. Never carry a page or a pending read across.
  return (
    <Each of={[key()]} key={(value) => value}>
      {() => {
        const chosen = signal<MemorySource>(defaultSource());
        const activeSource = (): MemorySource =>
          bothActive() ? chosen() : defaultSource();
        return (
          <Disclosure.Root>
            <Disclosure.Trigger
              label={title()}
              style={{
                paddingHorizontal: props.phone ? space[16] : space[12],
                minHeight: props.phone ? control.touch : space[40],
              }}
            >
              <Label
                variant={props.phone ? "body" : "small"}
                weight={weight.medium}
              >
                {title()}
              </Label>
            </Disclosure.Trigger>
            <Disclosure.Content
              style={{
                paddingHorizontal: props.phone ? space[16] : space[12],
                paddingBottom: space[12],
                borderBottomWidth: 1,
                borderColor: c().border,
                gap: space[8],
              }}
            >
              <If when={bothActive()}>
                <Segmented
                  subtle
                  value={chosen()}
                  options={[
                    {
                      value: "long_term",
                      label: uiText("memorySourceLongTerm"),
                    },
                    {
                      value: "log_index",
                      label: uiText("memorySourceLogIndex"),
                    },
                  ]}
                  onChange={(next) => {
                    chosen.set(next);
                  }}
                />
              </If>
              <Each of={[activeSource()]} key={(source) => source}>
                {(source) => (
                  <If
                    when={
                      source() === "long_term" &&
                      settings()?.provider === "everos" &&
                      settings()?.hasKey !== true
                    }
                    else={
                      <MemoryReader
                        id={props.id}
                        phone={props.phone}
                        source={source()}
                      />
                    }
                  >
                    <Label variant="small" tone="muted">
                      {uiText("memoryNeedKey")}
                    </Label>
                  </If>
                )}
              </Each>
            </Disclosure.Content>
          </Disclosure.Root>
        );
      }}
    </Each>
  );
}

function MemoryReader(props: {
  id: string;
  phone: boolean;
  source: MemorySource;
}): JSX.Element {
  const host = useHost();
  const result = signal<Page>();
  const page = signal(1);
  const busy = signal(false);
  const failed = signal(false);
  const query = signal("");
  const searching = signal(false);
  const searchFailed = signal(false);
  const hits = signal<MemorySearchHit[] | undefined>();
  const cacheEntries = signal<MemoryCacheEntry[]>([]);
  const cacheLoaded = signal(false);
  const pendingCacheId = signal<string | null>(null);
  const evidence = signal<Record<string, EvidenceState>>({});
  let cacheEpoch = 0;
  let evidenceEpoch = 0;
  let closed = false;
  const isClosed = (): boolean => closed;
  cleanup(() => {
    closed = true;
  });

  const activeProvider = (): "mastra" | "everos" | "sqlite" =>
    result()?.provider ??
    (props.source === "log_index"
      ? "sqlite"
      : (host.section<MemorySettings>("conversations", "memory")?.provider ??
        "mastra"));
  const isSqlite = (): boolean => activeProvider() === "sqlite";
  const canRestoreCache = (): boolean =>
    host.can("conversations.restoreMemoryCache") &&
    host.can("conversations.listMemoryCache");
  const activeCacheEntries = (): MemoryCacheEntry[] => {
    const now = Date.now();
    return cacheEntries().filter(
      (entry) =>
        entry.status === "active" &&
        (entry.expiresAt === null || entry.expiresAt > now),
    );
  };
  const inactiveCacheEntries = (): MemoryCacheEntry[] =>
    cacheEntries()
      .filter(
        (entry) =>
          entry.status === "invalidated" || entry.status === "superseded",
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);

  async function loadCache(): Promise<void> {
    if (
      isClosed() ||
      !isSqlite() ||
      !host.can("conversations.listMemoryCache")
    ) {
      return;
    }
    const requestEpoch = (cacheEpoch += 1);
    try {
      const answer = await host.call("conversations", "listMemoryCache", {
        conversationId: props.id,
        ...(canRestoreCache() ? { includeInactive: true } : {}),
      });
      if (!isClosed() && requestEpoch === cacheEpoch) {
        cacheEntries.set(answer.entries);
        cacheLoaded.set(true);
      }
    } catch {
      // Cache listing is auxiliary to the main memory read; keep inline L0 fallback visible.
    }
  }

  async function runSearch(): Promise<void> {
    const trimmed = query().trim();
    if (isClosed() || searching() || !host.can("conversations.searchMemory")) {
      return;
    }
    if (!trimmed) {
      hits.set(undefined);
      searchFailed.set(false);
      return;
    }
    searching.set(true);
    searchFailed.set(false);
    try {
      const answer = await host.call("conversations", "searchMemory", {
        conversationId: props.id,
        query: trimmed,
        limit: 15,
      });
      if (!isClosed()) {
        hits.set(answer.hits);
        searchFailed.set(false);
      }
    } catch {
      if (!isClosed()) {
        hits.set(undefined);
        searchFailed.set(true);
      }
    } finally {
      if (!isClosed()) {
        searching.set(false);
      }
    }
  }

  async function invalidateCache(id: string): Promise<void> {
    if (
      isClosed() ||
      pendingCacheId() !== null ||
      !host.can("conversations.invalidateMemoryCache")
    ) {
      return;
    }
    pendingCacheId.set(id);
    try {
      await host.call("conversations", "invalidateMemoryCache", {
        conversationId: props.id,
        id,
      });
      if (!isClosed()) {
        cacheEpoch += 1;
        evidenceEpoch += 1;
        const nextEvidence = { ...evidence() };
        delete nextEvidence[id];
        evidence.set(nextEvidence);
        if (canRestoreCache()) {
          const now = Date.now();
          cacheEntries.set(
            cacheEntries().map((entry) =>
              entry.id === id
                ? { ...entry, status: "invalidated" as const, updatedAt: now }
                : entry,
            ),
          );
          await loadCache();
        } else {
          cacheEntries.set(cacheEntries().filter((entry) => entry.id !== id));
        }
      }
    } catch {
      // Keep existing list on transient error.
    } finally {
      if (!isClosed()) {
        pendingCacheId.set(null);
      }
    }
  }

  async function restoreCache(id: string): Promise<void> {
    if (isClosed() || pendingCacheId() !== null || !canRestoreCache()) {
      return;
    }
    pendingCacheId.set(id);
    try {
      const answer = await host.call("conversations", "restoreMemoryCache", {
        conversationId: props.id,
        id,
      });
      if (!isClosed() && answer.restored) {
        evidenceEpoch += 1;
        const nextEvidence = { ...evidence() };
        delete nextEvidence[id];
        evidence.set(nextEvidence);
        await loadCache();
      }
    } catch {
      // Keep existing list on transient error.
    } finally {
      if (!isClosed()) {
        pendingCacheId.set(null);
      }
    }
  }

  async function toggleEvidence(entry: MemoryCacheEntry): Promise<void> {
    if (
      isClosed() ||
      !host.can("conversations.readMemoryEvents") ||
      entry.sourceEventIds.length === 0
    ) {
      return;
    }
    const id = entry.id;
    const prev = evidence()[id];
    if (prev?.open) {
      evidence.set({
        ...evidence(),
        [id]: { ...prev, open: false },
      });
      return;
    }
    if (prev?.busy) {
      evidence.set({
        ...evidence(),
        [id]: { ...prev, open: true },
      });
      return;
    }
    if (prev?.loaded && !prev.failed) {
      evidence.set({
        ...evidence(),
        [id]: { ...prev, open: true },
      });
      return;
    }
    const requestEpoch = evidenceEpoch;
    evidence.set({
      ...evidence(),
      [id]: {
        open: true,
        busy: true,
        failed: false,
        loaded: false,
        items: prev?.items ?? [],
      },
    });
    try {
      const answer = await host.call("conversations", "readMemoryEvents", {
        conversationId: props.id,
        eventIds: entry.sourceEventIds.slice(0, 5),
        offset: 0,
        limit: 1200,
      });
      if (isClosed() || requestEpoch !== evidenceEpoch) {
        return;
      }
      const current = evidence()[id];
      evidence.set({
        ...evidence(),
        [id]: {
          open: current?.open ?? true,
          busy: false,
          failed: false,
          loaded: true,
          items: answer.events,
        },
      });
    } catch {
      if (isClosed() || requestEpoch !== evidenceEpoch) {
        return;
      }
      const current = evidence()[id];
      evidence.set({
        ...evidence(),
        [id]: {
          open: current?.open ?? true,
          busy: false,
          failed: true,
          loaded: false,
          items: [],
        },
      });
    }
  }

  async function read(number: number): Promise<void> {
    if (isClosed() || busy()) {
      return;
    }
    busy.set(true);
    failed.set(false);
    try {
      const answer = await host.call("conversations", "readMemory", {
        conversationId: props.id,
        page: number,
        ...(host.section<MemorySettings>("conversations", "memory")
          ?.logIndex !== undefined
          ? { source: props.source }
          : {}),
      });
      if (isClosed()) {
        return;
      }
      result.set(answer);
      page.set(number);
      if (answer.provider === "sqlite") {
        evidenceEpoch += 1;
        evidence.set({});
        await loadCache();
      }
    } catch {
      if (!isClosed()) {
        failed.set(true);
      }
    } finally {
      if (!isClosed()) {
        busy.set(false);
      }
    }
  }
  void read(1);

  const displayText = (): string => {
    const raw = result()?.text ?? "";
    if (isSqlite() && page() === 1 && cacheLoaded()) {
      return stripInlineHotCache(raw);
    }
    return raw;
  };
  const hasCacheSection = (): boolean =>
    isSqlite() &&
    (activeCacheEntries().length > 0 ||
      (canRestoreCache() && inactiveCacheEntries().length > 0));
  const hasContent = (): boolean => displayText() !== "" || hasCacheSection();
  const status = (): EmptyStatus => {
    if (failed()) {
      return "error";
    }
    return busy() ? "loading" : "empty";
  };
  const size = (): number => (props.phone ? control.touch : control.sm);
  const renderCacheEntry = (
    entry: () => MemoryCacheEntry,
    inactive: boolean,
  ): JSX.Element => (
    <View style={{ gap: space[4] }}>
      <View style={{ ...row, gap: space[8] }}>
        <Selectable style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <Label
            variant={props.phone ? "body" : "small"}
            tone={inactive ? "muted" : undefined}
          >
            {`${entry().key}: ${entry().value}`}
          </Label>
          <If when={inactive}>
            <Label variant="caption" tone="faint">
              {uiText(
                entry().status === "superseded"
                  ? "memoryCacheSuperseded"
                  : "memoryCacheInvalidated",
              )}
            </Label>
          </If>
          <If when={entry().sourceDate}>
            {(sourceDate) => (
              <Label variant="caption" tone="faint">
                {sourceDate()}
              </Label>
            )}
          </If>
        </Selectable>
        <If
          when={
            host.can("conversations.readMemoryEvents") &&
            entry().sourceEventIds.length > 0
          }
        >
          <Button
            tone="ghost"
            size={size()}
            busy={evidence()[entry().id]?.busy === true}
            label={uiText(
              evidence()[entry().id]?.open === true
                ? "memoryCacheHideEvidence"
                : "memoryCacheEvidence",
            )}
            onPress={() => void toggleEvidence(entry())}
          />
        </If>
        <If
          when={inactive}
          else={
            <If when={host.can("conversations.invalidateMemoryCache")}>
              <Button
                tone="ghost"
                size={size()}
                busy={pendingCacheId() === entry().id}
                disabled={pendingCacheId() !== null}
                label={uiText("memoryCacheInvalidate")}
                onPress={() => void invalidateCache(entry().id)}
              />
            </If>
          }
        >
          <Button
            tone="ghost"
            size={size()}
            busy={pendingCacheId() === entry().id}
            disabled={pendingCacheId() !== null}
            label={uiText("memoryCacheRestore")}
            onPress={() => void restoreCache(entry().id)}
          />
        </If>
      </View>
      <If when={evidence()[entry().id]?.open === true}>
        <View style={{ paddingLeft: space[12], gap: space[4] }}>
          <If when={evidence()[entry().id]?.failed === true}>
            <Label variant="small" tone="red">
              {uiText("memoryReadFailed")}
            </Label>
          </If>
          <If
            when={
              evidence()[entry().id]?.failed !== true &&
              evidence()[entry().id]?.busy !== true
            }
          >
            <If
              when={(evidence()[entry().id]?.items.length ?? 0) > 0}
              else={
                <Label variant="small" tone="muted">
                  {uiText("memoryCacheEvidenceEmpty")}
                </Label>
              }
            >
              <Selectable style={{ gap: space[4] }}>
                <Each
                  of={evidence()[entry().id]?.items ?? []}
                  key={(ev) => String(ev.eventId)}
                >
                  {(ev) => (
                    <Label variant="small" tone="muted">
                      {`[${ev().sessionId}#${ev().seq}] ${ev().text}${ev().hasMore ? "…" : ""}`}
                    </Label>
                  )}
                </Each>
              </Selectable>
            </If>
          </If>
        </View>
      </If>
    </View>
  );

  return (
    <View style={{ gap: space[8] }}>
      <View style={{ ...row, gap: space[4] }}>
        <Label variant="caption" tone="muted" style={{ flex: 1 }}>
          {uiText(
            activeProvider() === "sqlite"
              ? "memorySqlite"
              : activeProvider() === "everos"
                ? "memoryCloud"
                : "memoryLocal",
          )}
        </Label>
        <If when={page() > 1 || result()?.hasMore}>
          <Button
            label={uiText("memoryPrevious")}
            tooltip={uiText("memoryPrevious")}
            iconOnly
            icon="back"
            tone="ghost"
            size={size()}
            disabled={busy() || page() <= 1}
            onPress={() => void read(page() - 1)}
          />
          <Label variant="caption" tone="muted">
            {uiText("memoryPage", { page: page() })}
          </Label>
          <Button
            label={uiText("memoryNext")}
            tooltip={uiText("memoryNext")}
            iconOnly
            icon="right"
            tone="ghost"
            size={size()}
            disabled={busy() || result()?.hasMore !== true}
            onPress={() => void read(page() + 1)}
          />
        </If>
        <Button
          label={uiText("memoryReload")}
          tooltip={uiText("memoryReload")}
          iconOnly
          icon="refresh"
          tone="ghost"
          size={size()}
          busy={busy()}
          spinIcon
          onPress={() => void read(page())}
        />
      </View>
      <If when={result()?.enabled === false}>
        <Label variant="small" tone="muted">
          {uiText("memoryPaused")}
        </Label>
      </If>
      <If when={failed() || !hasContent()}>
        <EmptyState
          size="row"
          status={status()}
          loading={uiText("memoryLoading")}
          error={{ title: uiText("memoryReadFailed") }}
          empty={{ title: uiText("memoryEmpty") }}
        />
      </If>
      <If when={displayText()}>
        {(text) => (
          <Selectable>
            <Label variant={props.phone ? "body" : "small"}>{text()}</Label>
          </Selectable>
        )}
      </If>
      <If when={hasCacheSection()}>
        <View style={{ gap: space[4] }}>
          <Label variant="caption" tone="muted">
            {uiText("memoryCacheTitle")}
          </Label>
          <Each of={activeCacheEntries()} key={(entry) => entry.id}>
            {(entry) => renderCacheEntry(entry, false)}
          </Each>
          <If when={canRestoreCache() && inactiveCacheEntries().length > 0}>
            <Disclosure.Root>
              <Disclosure.Trigger
                label={uiText("memoryCacheInactiveTitle", {
                  count: inactiveCacheEntries().length,
                })}
                style={{ minHeight: size() }}
              >
                <Label variant="caption" tone="muted">
                  {uiText("memoryCacheInactiveTitle", {
                    count: inactiveCacheEntries().length,
                  })}
                </Label>
              </Disclosure.Trigger>
              <Disclosure.Content
                style={{ paddingLeft: space[12], gap: space[4] }}
              >
                <Each of={inactiveCacheEntries()} key={(entry) => entry.id}>
                  {(entry) => renderCacheEntry(entry, true)}
                </Each>
              </Disclosure.Content>
            </Disclosure.Root>
          </If>
        </View>
      </If>
      <If when={isSqlite() && host.can("conversations.searchMemory")}>
        <View style={{ gap: space[8] }}>
          <View style={{ ...row, gap: space[8] }}>
            <View style={{ flex: 1 }}>
              <Field
                label={uiText("memorySearchRun")}
                placeholder={uiText("memorySearchPlaceholder")}
                value={query()}
                onChange={(value) => {
                  query.set(value);
                }}
              />
            </View>
            <Button
              tone="plain"
              size={size()}
              label={uiText("memorySearchRun")}
              busy={searching()}
              disabled={searching() || !query().trim()}
              onPress={() => void runSearch()}
            />
          </View>
          <If when={searchFailed()}>
            <Label variant="small" tone="red">
              {uiText("memoryReadFailed")}
            </Label>
          </If>
          <If when={!searchFailed() && hits() !== undefined}>
            <If
              when={(hits()?.length ?? 0) > 0}
              else={
                <Label variant="small" tone="muted">
                  {uiText("memorySearchNoResults")}
                </Label>
              }
            >
              <Selectable style={{ gap: space[4] }}>
                <Each of={hits() ?? []} key={(hit) => String(hit.eventId)}>
                  {(hit) => (
                    <Label variant="small">
                      {`[${hit().sessionId}#${hit().seq}] ${hit().snippet}`}
                    </Label>
                  )}
                </Each>
              </Selectable>
            </If>
          </If>
        </View>
      </If>
    </View>
  );
}
