import type {
  MemoryOverviewResult,
  MemoryScopeDataResult,
  MemoryScopeOverview,
  MemorySettings,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  type JSX,
  Scroll,
  signal,
  untracked,
  View,
} from "nsh";

import { EmptyState } from "../../../components/empty-state";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { hostIdentity } from "../../../services/host-storage-key";
import {
  CopyButton,
  settingTriggerStyle,
  Tabs,
  ActionItem,
  ActionMenu,
  Button,
  Caption,
  colors,
  Icon,
  Label,
  row,
  Selectable,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../../ui";
import {
  boxStyle,
  buildScopeMarkdown,
  formatBytes,
  spreadRow,
} from "./markdown";
import { MemoryNotesTab } from "./notes-tab";
import { MemorySessionsTab } from "./sessions-tab";

type BrowserTab = "notes" | "sessions" | "markdown";

const scopeSidebarWidth = 204;
const browserMinHeight = 440;
const markdownMaxHeight = 440;

const scopeLabel = (item?: MemoryScopeOverview): string =>
  !item || item.kind === "personal" ? uiText("memoryPersonal") : item.name;

export function MemoryDocumentBrowser(props: { phone?: boolean }): JSX.Element {
  const host = useHost();
  const c = colors();
  const overview = signal<MemoryOverviewResult | undefined>();
  const overviewLoading = signal(true);
  const overviewError = signal(false);
  const selectedScope = signal("personal");
  const activeTab = signal<BrowserTab>("notes");
  const scopeData = signal<MemoryScopeDataResult | undefined>();
  const scopeLoading = signal(false);
  const scopeError = signal(false);
  const longTermPage = signal(1);

  let overviewEpoch = 0;
  let scopeEpoch = 0;
  let closed = false;
  const isClosed = (): boolean => closed;
  cleanup(() => {
    closed = true;
  });

  const memSettings = (): MemorySettings | undefined =>
    host.section<MemorySettings>("conversations", "memory");
  const needKey = (): boolean =>
    memSettings()?.provider === "everos" && memSettings()?.hasKey !== true;
  const currentMeta = computed(
    () =>
      overview()?.scopes.find((s) => s.scope === selectedScope()) ??
      overview()?.scopes[0],
  );
  const activeNotes = computed(() => {
    const now = Date.now();
    return (scopeData()?.entries ?? []).filter(
      (e) =>
        e.status === "active" && (e.expiresAt === null || e.expiresAt > now),
    );
  });
  const markdownDoc = computed(() =>
    buildScopeMarkdown({
      scopeName: scopeLabel(currentMeta()),
      notes: activeNotes(),
      longTermText: scopeData()?.longTerm?.text ?? "",
      sessions: scopeData()?.sessions ?? [],
    }),
  );

  async function loadScope(
    scope: string,
    opts?: { silent?: boolean; page?: number },
  ): Promise<void> {
    if (closed || !host.can("memory.readScope")) {
      return;
    }
    const epoch = (scopeEpoch += 1);
    const page = opts?.page ?? 1;
    if (opts?.silent !== true && opts?.page === undefined) {
      scopeLoading.set(true);
      scopeError.set(false);
    }
    try {
      const res = await host.call("memory", "readScope", {
        scope,
        includeInactive: host.can("memory.restoreNote"),
        sessionLimit: 50,
        longTermPage: page,
        includeLongTerm: !needKey(),
      });
      if (isClosed() || epoch !== scopeEpoch) {
        return;
      }
      scopeData.set(res);
      longTermPage.set(page);
      scopeError.set(false);
    } catch {
      if (!closed && epoch === scopeEpoch && opts?.page === undefined) {
        scopeError.set(true);
      }
    } finally {
      if (!isClosed() && epoch === scopeEpoch) {
        scopeLoading.set(false);
      }
    }
  }

  async function loadOverview(silent = false): Promise<void> {
    if (closed || !host.can("memory.overview")) {
      return;
    }
    const epoch = (overviewEpoch += 1);
    if (!silent) {
      overviewLoading.set(overview() === undefined);
      overviewError.set(false);
    }
    try {
      const res = await host.call("memory", "overview", {});
      if (isClosed() || epoch !== overviewEpoch) {
        return;
      }
      overview.set(res);
      overviewError.set(false);
      const next = res.scopes.some((s) => s.scope === selectedScope())
        ? selectedScope()
        : (res.scopes[0]?.scope ?? "personal");
      if (next !== selectedScope()) {
        selectedScope.set(next);
      }
      await loadScope(next, { silent });
    } catch {
      if (!closed && epoch === overviewEpoch && (!silent || !overview())) {
        overviewError.set(true);
      }
    } finally {
      if (!isClosed() && epoch === overviewEpoch) {
        overviewLoading.set(false);
      }
    }
  }

  function selectScope(next: string): void {
    if (next === selectedScope()) {
      return;
    }
    selectedScope.set(next);
    scopeData.set(undefined);
    longTermPage.set(1);
    void loadScope(next);
  }

  const refreshKey = computed(() =>
    JSON.stringify([
      hostIdentity(host.address()),
      memSettings()?.revision,
      memSettings()?.enabled,
      memSettings()?.provider,
      memSettings()?.hasKey,
      memSettings()?.logIndex?.enabled,
    ]),
  );
  effect(() => {
    void refreshKey();
    untracked(() => void loadOverview());
  });

  const pill = (text: string, mono = false): JSX.Element => (
    <View
      style={{
        paddingHorizontal: space[8],
        paddingVertical: space[2],
        borderRadius: radius.pill,
        borderWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().canvas,
      }}
    >
      <Label variant="caption" tone={mono ? "muted" : "mutedInk"} mono={mono}>
        {text}
      </Label>
    </View>
  );

  const scopeRow = (item: () => MemoryScopeOverview): JSX.Element => {
    const active = (): boolean => selectedScope() === item().scope;
    const total = (): number => item().notesCount + item().sessionsCount;
    return (
      <View
        role="button"
        accessibilityLabel={scopeLabel(item())}
        accessibilityState={{ selected: active() }}
        onPress={() => {
          selectScope(item().scope);
        }}
        hoverStyle={{
          backgroundColor: active() ? c().selected : c().selectedSoft,
        }}
        style={{
          ...spreadRow,
          height: space[32],
          paddingHorizontal: space[8],
          borderRadius: radius.md,
          backgroundColor: active() ? c().selected : "transparent",
          cursor: "pointer",
        }}
      >
        <Label
          variant="small"
          weight={active() ? weight.medium : weight.regular}
          tone={active() ? "ink" : "mutedInk"}
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {scopeLabel(item())}
        </Label>
        <If when={total() > 0}>
          <Label variant="caption" tone="muted">
            {String(total())}
          </Label>
        </If>
      </View>
    );
  };

  return (
    <View
      testID="memory-document-browser"
      style={{
        marginTop: space[24],
        paddingHorizontal: props.phone === true ? space[16] : 0,
        gap: space[8],
      }}
    >
      <View
        style={{
          ...spreadRow,
          paddingHorizontal: props.phone === true ? 0 : space[4],
        }}
      >
        <Label variant="small" weight={weight.medium} tone="mutedInk">
          {uiText("memoryBrowserTitle")}
        </Label>
        <Button
          label={uiText("memoryBrowserRefresh")}
          tooltip={uiText("memoryBrowserRefresh")}
          iconOnly
          icon="refresh"
          tone="ghost"
          size={props.phone === true ? control.touch : control.sm}
          busy={overviewLoading() || scopeLoading()}
          spinIcon
          onPress={() => void loadOverview()}
        />
      </View>

      <View
        style={{
          borderWidth: border.hair,
          borderColor: c().border,
          borderRadius: radius.lg,
          backgroundColor: c().canvas,
          overflow: "hidden",
        }}
      >
        <If
          when={overview()}
          else={
            <View style={{ padding: space[16] }}>
              <EmptyState
                size="row"
                status={overviewError() ? "error" : "loading"}
                loading={uiText("memoryBrowserLoading")}
                error={{
                  title: uiText("memoryBrowserLoadFailed"),
                  retry: () => void loadOverview(),
                }}
                empty={{ title: uiText("memoryBrowserNotesEmpty") }}
              />
            </View>
          }
        >
          {(data) => {
            const personal = (): MemoryScopeOverview | undefined =>
              data().scopes.find((s) => s.kind === "personal");
            const projects = (): MemoryScopeOverview[] =>
              data().scopes.filter((s) => s.kind === "project");
            return (
              <View>
                <View
                  testID="memory-browser-storage-bar"
                  style={{
                    backgroundColor: c().surface,
                    borderBottomWidth: border.hair,
                    borderColor: c().border,
                    paddingHorizontal: space[16],
                    paddingVertical: space[12],
                    gap: space[8],
                  }}
                >
                  <View style={{ ...row, gap: space[8] }}>
                    <Icon name="folder" size={icon.sm} tone="muted" />
                    <Selectable style={{ flex: 1, minWidth: 0 }}>
                      <Label variant="caption" tone="muted" mono lines={1}>
                        {data().dbPath}
                      </Label>
                    </Selectable>
                  </View>
                  <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                    {pill(
                      uiText("memoryBrowserStatNotes", {
                        count: data().totalNotes,
                      }),
                    )}
                    {pill(
                      uiText("memoryBrowserStatSessions", {
                        count: data().totalSessions,
                      }),
                    )}
                    {pill(
                      formatBytes(
                        data().dbSizeBytes + (data().longTermDbSizeBytes ?? 0),
                      ),
                      true,
                    )}
                  </View>
                </View>

                <View
                  style={{
                    flexDirection: props.phone === true ? "column" : "row",
                    alignItems: "stretch",
                    minHeight:
                      props.phone === true ? undefined : browserMinHeight,
                  }}
                >
                  <If
                    when={props.phone}
                    else={
                      <View
                        testID="memory-browser-scope-sidebar"
                        style={{
                          width: scopeSidebarWidth,
                          flexShrink: 0,
                          backgroundColor: c().surface,
                          borderRightWidth: border.hair,
                          borderColor: c().border,
                          padding: space[8],
                          gap: space[12],
                        }}
                      >
                        <If when={personal()}>
                          {(p) => (
                            <View style={{ gap: space[4] }}>
                              <View style={{ paddingHorizontal: space[8] }}>
                                <Caption
                                  text={uiText("memoryBrowserGroupPersonal")}
                                />
                              </View>
                              {scopeRow(p)}
                            </View>
                          )}
                        </If>
                        <If when={projects().length > 0}>
                          <View style={{ gap: space[4] }}>
                            <View style={{ paddingHorizontal: space[8] }}>
                              <Caption
                                text={uiText("memoryBrowserGroupProjects")}
                              />
                            </View>
                            <Each of={projects()} key={(i) => i.scope}>
                              {(i) => scopeRow(i)}
                            </Each>
                          </View>
                        </If>
                      </View>
                    }
                  >
                    <View
                      style={{
                        padding: space[12],
                        borderBottomWidth: border.hair,
                        borderColor: c().border,
                      }}
                    >
                      <ActionMenu
                        label={uiText("memoryBrowserScopeSelect")}
                        value={scopeLabel(currentMeta())}
                        triggerStyle={settingTriggerStyle()}
                      >
                        <Each of={data().scopes} key={(i) => i.scope}>
                          {(i) => (
                            <ActionItem
                              label={scopeLabel(i())}
                              checked={selectedScope() === i().scope}
                              onSelect={() => {
                                selectScope(i().scope);
                              }}
                            />
                          )}
                        </Each>
                      </ActionMenu>
                    </View>
                  </If>

                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Tabs<BrowserTab>
                      stretch={props.phone}
                      value={activeTab()}
                      options={[
                        {
                          value: "notes",
                          label: uiText("memoryBrowserTabNotes"),
                          count: activeNotes().length,
                        },
                        {
                          value: "sessions",
                          label: uiText("memoryBrowserTabSessions"),
                          count: scopeData()?.sessions.length ?? 0,
                        },
                        {
                          value: "markdown",
                          label: uiText("memoryBrowserTabMarkdown"),
                        },
                      ]}
                      onChange={(next) => {
                        activeTab.set(next);
                      }}
                    />
                    <View
                      style={{
                        padding: props.phone === true ? space[12] : space[16],
                      }}
                    >
                      <If
                        when={scopeError() || scopeLoading()}
                        else={
                          <Each of={[selectedScope()]} key={(s) => s}>
                            {(scope) => (
                              <View>
                                <If when={activeTab() === "notes"}>
                                  <MemoryNotesTab
                                    scope={scope()}
                                    entries={scopeData()?.entries ?? []}
                                    longTerm={scopeData()?.longTerm}
                                    longTermPage={longTermPage()}
                                    longTermNeedKey={needKey()}
                                    phone={props.phone}
                                    onLongTermPage={(page) =>
                                      void loadScope(scope(), {
                                        silent: true,
                                        page,
                                      })
                                    }
                                    onMutated={() => loadOverview(true)}
                                  />
                                </If>
                                <If when={activeTab() === "sessions"}>
                                  <MemorySessionsTab
                                    scope={scope()}
                                    sessions={scopeData()?.sessions ?? []}
                                    phone={props.phone}
                                  />
                                </If>
                                <If when={activeTab() === "markdown"}>
                                  <View
                                    testID="memory-browser-markdown-tab"
                                    style={{ gap: space[12] }}
                                  >
                                    <View
                                      style={{ ...spreadRow, flexWrap: "wrap" }}
                                    >
                                      <Label
                                        variant="caption"
                                        tone="muted"
                                        style={{ flex: 1, minWidth: 0 }}
                                      >
                                        {uiText("memoryBrowserMarkdownHint")}
                                      </Label>
                                      <CopyButton
                                        value={() => markdownDoc()}
                                        label={uiText(
                                          "memoryBrowserCopyMarkdown",
                                        )}
                                        tone="plain"
                                        size={
                                          props.phone === true
                                            ? control.touch
                                            : control.sm
                                        }
                                      />
                                    </View>
                                    <Scroll
                                      style={boxStyle(c(), "surface", {
                                        padding: 0,
                                        maxHeight: markdownMaxHeight,
                                      })}
                                    >
                                      <Selectable
                                        style={{ padding: space[12] }}
                                      >
                                        <Label variant="small" mono>
                                          {markdownDoc()}
                                        </Label>
                                      </Selectable>
                                    </Scroll>
                                  </View>
                                </If>
                              </View>
                            )}
                          </Each>
                        }
                      >
                        <EmptyState
                          size="row"
                          status={scopeError() ? "error" : "loading"}
                          loading={uiText("memoryBrowserLoading")}
                          error={{
                            title: uiText("memoryBrowserLoadFailed"),
                            retry: () => void loadScope(selectedScope()),
                          }}
                          empty={{ title: uiText("memoryBrowserNotesEmpty") }}
                        />
                      </If>
                    </View>
                  </View>
                </View>
              </View>
            );
          }}
        </If>
      </View>
    </View>
  );
}
