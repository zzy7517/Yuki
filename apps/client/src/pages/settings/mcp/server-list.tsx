import { createFoundSelection } from "../library/found-selection";
import type {
  AgentRuntimeInfo,
  McpArgs,
  McpFoundView,
  McpMarketView,
  McpServerView,
  McpToolView,
} from "@yuki/client-contracts";
import type { JSX } from "nsh";
import type { Layout } from "../../../components";
import { cleanup, effect, signal, untracked, View } from "nsh";
import { colors, grow, row } from "../../../components";
import { StatusDot } from "../../../components/status-dot";
import { EmptyState } from "../../../components/empty-state";
import { touchScreen } from "../../../components/menu";
import { showToast } from "../../../components/toast";
import { control, space, weight } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { runtimeName } from "../../../services/machine-refusal";
import {
  Button,
  Callout,
  Card,
  CheckControl,
  ConfirmDialog,
  Empty,
  FieldDialog,
  Label,
  SearchField,
  Selectable,
  SettingCell,
  SettingGroup,
  ToggleSwitch,
} from "../../../ui";
import { createRovingFocus } from "../../../ui/behaviors";
import {
  AgentChip,
  assignedTo,
  type ChipAgent,
  withoutTarget,
} from "../library/agent-chips";
import { Discover, type DiscoverItem } from "../library/discover";
import {
  AgentFaces,
  AgentFilter,
  BringInMenu,
  PickBar,
} from "../library/found";
import {
  CommandBox,
  DefinitionRow,
  LibraryAgentRow,
  LibraryDetailHeader,
  LibraryListRow,
  LibraryMasterDetail,
  ProblemPill,
  type StatusTag,
  StatusTagPill,
  useSplitMode,
} from "../library/master-detail";
import { reasonText, runtimeReason } from "../runtimes/status";
import { emptyStyle, LetterBox } from "../section";
import type { LibraryTarget } from "../skills/library";
import { detailOf, statusOf } from "./health";
import {
  draftOf,
  draftOfMarket,
  emptyDraft,
  lineOf,
  nameOk,
  type Draft,
} from "./model";
import { SignInBox } from "./sign-in";
import { ServerForm } from "./server-form";

/** A server of the Registry as Discover's card shows it. */
type MarketCard = McpMarketView & DiscoverItem;

const cardOf = (one: McpMarketView): MarketCard => ({
  ...one,
  title: one.title ?? one.name,
  by: one.publisher,
});

/** Minimum width for the search field in the list column toolbar. */
const searchMinWidth = 140;

/** How long the tools' switches wait for the rest pressed with them, to be sent together. */
const TOOLS_MS = 300;

/** A tick or a switch pressed on a server, shown at once and kept until the list says the same. */
interface Pending {
  agents?: string[];
  enabled?: boolean;
}

/** What is sent to the host about a server, less which one. */
type Change = Omit<McpArgs["update"], "id">;

const transportLabel = (transport: McpServerView["transport"]): string =>
  transport === "http" ? "HTTP" : transport === "sse" ? "SSE" : "stdio";

const serverHasProblem = (server: McpServerView): boolean =>
  server.enabled &&
  (server.auth === "needs_login" ||
    server.health?.state === "auth" ||
    server.health?.state === "error");

/**
 * Settings › MCP servers: master-detail split view.
 * Left column (~30%): compact list of servers with transport glyph, protocol, enabled agent
 * icons, and problem badge, plus search/filter, unimported local runtime servers, and Discover
 * entry. Right column (~70%): selected server header, Rename/Remove, Definition card with safe
 * copy, error/OAuth boxes, Runtimes/Agents switches, and Tools switches.
 */
export function McpSettings(props: {
  picker?: JSX.Element | undefined;
  targets?: LibraryTarget[] | undefined;
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  layout: Layout;
  onBack: () => void;
}) {
  const host = useHost();
  const text = useText();
  follow(() => (host.can("mcp.add") ? "mcp" : undefined));
  follow(() => "agents");
  const phone = () => props.layout === "phone";
  const { split, onLayout } = useSplitMode(() => props.layout);
  const servers = () => host.list<McpServerView>("mcp");
  const agents = () => props.targets ?? host.people();
  const load = useLoadState({ targets: () => ["mcp"] });

  const query = signal("");
  const whose = signal<string | undefined>(undefined);
  const selectedId = signal<string | undefined>(undefined);
  const detailMode = signal<"item" | "discover">("item");
  const mobileDetailOpen = signal(false);

  const editor = signal<{ draft: Draft; existing?: McpServerView } | undefined>(
    undefined,
  );
  const removing = signal<McpServerView | undefined>(undefined);
  const renaming = signal<
    | {
        item: McpServerView;
        name: string;
        busy: boolean;
        error?: string | undefined;
      }
    | undefined
  >(undefined);
  const pendingById = signal<Record<string, Pending>>({});

  const pendingOf = (id: string): Pending => pendingById()[id] ?? {};
  const setPending = (id: string, next: Pending | undefined): void => {
    const copy = { ...pendingById() };
    if (next === undefined || Object.keys(next).length === 0) delete copy[id];
    else copy[id] = next;
    pendingById.set(copy);
  };
  const onOf = (one: McpServerView): boolean =>
    pendingOf(one.id).enabled ?? one.enabled;
  const tickedOf = (one: McpServerView): readonly string[] =>
    pendingOf(one.id).agents ?? one.agents;

  // Clear optimistic pending entries once the host's list catches up.
  effect(() => {
    const map = pendingById();
    const keys = Object.keys(map);
    if (keys.length === 0) return;
    const byId = new Map(servers().map((one) => [one.id, one]));
    const same = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((id) => b.includes(id));
    let changed = false;
    const next: Record<string, Pending> = {};
    for (const [id, wait] of Object.entries(map)) {
      const now = byId.get(id);
      if (
        now === undefined ||
        ((wait.agents === undefined || same(wait.agents, now.agents)) &&
          (wait.enabled === undefined || wait.enabled === now.enabled))
      ) {
        changed = true;
      } else {
        next[id] = wait;
      }
    }
    if (changed) untracked(() => pendingById.set(next));
  });

  const search = () => query().trim().toLowerCase();
  const matches = (one: McpServerView): boolean =>
    [one.name, lineOf(one), one.about ?? ""]
      .join("\n")
      .toLowerCase()
      .includes(search());

  // Ask each enabled, assigned server for its tools once per update or due retry.
  const asked = new Map<string, string>();
  const clock = signal(Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = (ids: string[]): void => {
    void host
      .call("mcp", "check", { ids })
      .catch((error: unknown) => showToast({ title: problemDetail(error) }));
  };
  effect(() => {
    if (!host.can("mcp.check")) return;
    const due = servers().filter((one) => {
      if (!one.enabled || one.checking || one.agents.length === 0) return false;
      const slot =
        one.health === null
          ? `w${one.updatedAt}`
          : one.retryAt !== null && one.retryAt <= clock()
            ? `r${one.retryAt}`
            : undefined;
      if (slot === undefined || asked.get(one.id) === slot) return false;
      asked.set(one.id, slot);
      return true;
    });
    if (due.length > 0) untracked(() => ask(due.map((one) => one.id)));
    const next = servers().flatMap((one) =>
      one.retryAt !== null && one.retryAt > clock() ? [one.retryAt] : [],
    );
    clearTimeout(timer);
    if (next.length > 0)
      timer = setTimeout(
        () => untracked(() => clock.set(Date.now())),
        Math.min(...next) - Date.now() + 100,
      );
  });
  cleanup(() => clearTimeout(timer));

  // Servers configured in runtimes' own files.
  const found = signal<McpFoundView[]>([]);
  // Their files that are there and could not be read to the end: a server of theirs is not
  // among those found, and nothing else would say so. An older host says nothing of them.
  const unread = signal<UnreadFile[]>([]);
  effect(() => {
    if (!host.can("mcp.found")) return;
    void servers()
      .map((one) => one.updatedAt)
      .join(",");
    untracked(
      () =>
        void host.call("mcp", "found", {}).then(
          (result) => {
            unread.set(result.unread ?? []);
            found.set(
              props.targets
                ? result.servers.map((one) => ({
                    ...one,
                    has: one.from.map((place) => "runtime:" + place.runtime),
                  }))
                : result.servers,
            );
          },
          () => undefined,
        ),
    );
  });

  const theirs = (ids: readonly string[]): boolean =>
    whose() === undefined ||
    assignedTo(
      agents().find((target) => target.id === whose()),
      ids,
    );
  const shown = () =>
    servers().filter((one) => matches(one) && theirs(one.agents));
  const foundShown = () => found().filter((one) => theirs(one.has));

  effect(() => {
    const ids = agents().map((one) => one.id);
    const id = untracked(() => whose());
    if (id !== undefined && !ids.includes(id)) whose.set(undefined);
  });

  // Keep selection valid as servers are loaded, filtered, added, or removed.
  let previousShownIds: string[] = [];
  effect(() => {
    const list = shown();
    const all = servers();
    const current = selectedId();
    if (current !== undefined && !all.some((one) => one.id === current)) {
      const oldIndex = previousShownIds.indexOf(current);
      const nextId =
        oldIndex >= 0 && list.length > 0
          ? list[Math.min(oldIndex, list.length - 1)]?.id
          : list[0]?.id;
      previousShownIds = list.map((one) => one.id);
      untracked(() => {
        selectedId.set(nextId);
        if (!split() && detailMode() === "item") mobileDetailOpen.set(false);
      });
      return;
    }
    previousShownIds = list.map((one) => one.id);
    if (split() && detailMode() === "item" && list.length > 0) {
      if (current === undefined || !list.some((one) => one.id === current)) {
        untracked(() => selectedId.set(list[0]?.id));
      }
    }
  });

  const activeServer = (): McpServerView | undefined => {
    const list = shown();
    const current = selectedId();
    if (current !== undefined) {
      const exact =
        list.find((one) => one.id === current) ??
        (!split() ? servers().find((one) => one.id === current) : undefined);
      if (exact !== undefined) return exact;
    }
    return split() ? list[0] : undefined;
  };

  const selectServer = (id: string): void => {
    selectedId.set(id);
    detailMode.set("item");
    if (!split()) mobileDetailOpen.set(true);
  };

  const openDiscover = (): void => {
    detailMode.set("discover");
    if (!split()) mobileDetailOpen.set(true);
  };

  const closeMobileDetail = (): void => {
    mobileDetailOpen.set(false);
    if (detailMode() === "discover") detailMode.set("item");
  };

  const roving = createRovingFocus({
    orientation: "vertical",
    activeId: () => activeServer()?.id ?? shown()[0]?.id,
    items: () => shown().map((one) => ({ id: one.id })),
    onFocusChange: (id) => {
      selectedId.set(id);
      if (split()) detailMode.set("item");
    },
  });

  const whoseOf = (): number =>
    servers().filter((one) => theirs(one.agents)).length;
  const rowsOf = (id: string | undefined): number =>
    servers().filter(
      (one) =>
        id === undefined ||
        assignedTo(
          agents().find((target) => target.id === id),
          one.agents,
        ),
    ).length +
    found().filter((one) => id === undefined || one.has.includes(id)).length;
  const nothing = (): string =>
    search() !== ""
      ? uiText("mcpSearchNothing")
      : uiText("mcpNoneForAgent", {
          agent: agents().find((one) => one.id === whose())?.name ?? "",
        });

  const names = (ids: readonly string[]): string =>
    agents()
      .filter((one) => ids.includes(one.id))
      .map((one) => one.name)
      .join(", ");
  const said = (name: string, given: readonly string[]): void => {
    const who = names(given);
    showToast({
      title:
        who === ""
          ? uiText("libraryBrought", { name })
          : uiText("libraryBroughtFor", { name, agents: who }),
    });
  };
  const importOne = (one: McpFoundView, given?: string[]) =>
    host.call("mcp", "import", {
      key: one.key,
      ...(props.targets
        ? {
            agents:
              given ??
              agents()
                .map((t) => t.id)
                .filter((id) => !one.has.includes(id)),
          }
        : given === undefined
          ? {}
          : { agents: given }),
    });
  const bring = async (one: McpFoundView, given?: string[]): Promise<void> => {
    try {
      const { server } = await importOne(one, given);
      selectedId.set(server.id);
      detailMode.set("item");
      said(server.name, given ?? server.agents);
    } catch (error: unknown) {
      showToast({ title: problemDetail(error) });
    }
  };
  const bringMany = async (ones: readonly McpFoundView[]): Promise<void> => {
    const taken = await Promise.allSettled(ones.map((one) => importOne(one)));
    for (const one of taken)
      if (one.status === "rejected")
        showToast({ title: problemDetail(one.reason) });
    const fulfilled = taken.flatMap((one) =>
      one.status === "fulfilled" ? [one.value.server] : [],
    );
    if (fulfilled[0]) {
      selectedId.set(fulfilled[0].id);
      detailMode.set("item");
    }
    if (fulfilled.length > 0)
      showToast({
        title: uiText("libraryBroughtSome", { count: fulfilled.length }),
      });
  };

  const {
    picking,
    picked,
    bringing,
    toggle,
    pickAll,
    endPicking,
    bringPicked,
    allShownPicked,
  } = createFoundSelection(found, foundShown, bringMany);

  // Discover: Registry search & featured servers.
  const featured = signal<readonly MarketCard[]>([]);
  const find = (words: string): Promise<readonly MarketCard[]> =>
    host
      .call("mcp", "market", words === "" ? {} : { query: words })
      .then((result) => {
        const cards = result.servers.map(cardOf);
        if (words === "") featured.set(cards);
        else if (result.error !== null) throw new Error(result.error);
        return cards;
      });
  effect(() => {
    if (host.can("mcp.market"))
      untracked(() => void find("").catch(() => undefined));
  });
  const added = (one: MarketCard): boolean =>
    one.have !== null || servers().some((mine) => mine.name === one.name);
  const openEditor = (one: McpServerView): void =>
    editor.set({ draft: draftOf(one), existing: one });

  const writeServer = async (
    id: string,
    body: Change,
    patch: Pending,
    undo?: () => void,
  ): Promise<void> => {
    const previous = pendingOf(id);
    setPending(id, { ...previous, ...patch });
    try {
      await host.call("mcp", "update", { ...body, id });
    } catch (error) {
      setPending(id, undefined);
      undo?.();
      showToast({ title: problemDetail(error) });
    }
  };

  async function saveRename(): Promise<void> {
    const state = renaming();
    if (!state || state.busy) return;
    const trimmed = state.name.trim();
    if (trimmed === state.item.name) {
      renaming.set(undefined);
      return;
    }
    if (!nameOk(trimmed)) {
      renaming.set({ ...state, error: uiText("mcpNameRule") });
      return;
    }
    const otherNames = servers()
      .filter((one) => one.id !== state.item.id)
      .map((one) => one.name);
    if (otherNames.includes(trimmed)) {
      renaming.set({ ...state, error: uiText("mcpNameTaken") });
      return;
    }
    renaming.set({ ...state, busy: true, error: undefined });
    try {
      await host.call("mcp", "update", { id: state.item.id, name: trimmed });
      renaming.set(undefined);
    } catch (error) {
      renaming.set({
        ...state,
        busy: false,
        error: problemDetail(error),
      });
    }
  }

  const discoverView = () => (
    <Discover<MarketCard>
      title={uiText("mcpDiscover")}
      searchLabel={uiText("mcpSearchRegistry")}
      featured={() => featured()}
      find={find}
      nothing={uiText("mcpDiscoverNothing")}
      action={(one) => (
        <If
          when={!added(one)}
          else={
            <Button
              label={uiText("mcpAdded")}
              size={control.sm}
              onPress={() => {
                const mine = servers().find(
                  (it) => it.name === one.have || it.name === one.name,
                );
                if (mine) selectServer(mine.id);
              }}
            />
          }
        >
          <Button
            label={uiText("discoverAdd")}
            size={control.sm}
            disabled={!host.can("mcp.add")}
            onPress={() => editor.set({ draft: draftOfMarket(one) })}
          />
        </If>
      )}
    />
  );

  const hasToolbar = () =>
    servers().length > 0 || query().trim() !== "" || agents().length > 1;

  return (
    <View style={grow}>
      <LibraryMasterDetail
        layout={props.layout}
        split={split()}
        onContainerWidth={onLayout}
        title={text("mcpServers")}
        count={whoseOf() || undefined}
        picker={props.picker}
        listScrollTestID="mcp-list-scroll"
        detailScrollTestID="mcp-detail-scroll"
        onBack={props.onBack}
        detailOpen={mobileDetailOpen()}
        detailTitle={
          detailMode() === "discover"
            ? uiText("mcpDiscover")
            : activeServer()?.name
        }
        onCloseDetail={closeMobileDetail}
        listActions={
          <>
            <If when={host.can("mcp.market")}>
              <Button
                label={uiText("mcpDiscover")}
                icon="globe"
                tone={
                  detailMode() === "discover" && (split() || mobileDetailOpen())
                    ? "plain"
                    : "ghost"
                }
                size={control.sm}
                onPress={openDiscover}
              />
            </If>
            <Button
              label={uiText("mcpAdd")}
              tone="primary"
              icon="plus"
              size={control.sm}
              disabled={!host.can("mcp.add")}
              onPress={() => editor.set({ draft: emptyDraft() })}
            />
          </>
        }
        toolbar={
          hasToolbar() ? (
            <>
              <If when={servers().length > 0 || query().trim() !== ""}>
                <View
                  style={{
                    flexBasis: searchMinWidth,
                    flexGrow: 1,
                    minWidth: 0,
                  }}
                >
                  <SearchField
                    compact
                    label={uiText("mcpSearchServers")}
                    value={query()}
                    onChange={(value) => query.set(value)}
                  />
                </View>
              </If>
              <If when={agents().length > 1}>
                <AgentFilter
                  agents={agents()}
                  count={rowsOf}
                  value={() => whose()}
                  onChange={(id) => whose.set(id)}
                />
              </If>
            </>
          ) : undefined
        }
        listContent={
          <>
            <If
              when={servers().length > 0}
              else={
                <View style={{ paddingVertical: space[16] }}>
                  <EmptyState
                    size="page"
                    width="narrow"
                    status={load.shown()}
                    loading={<Label>{uiText("loadingMcpServers")}</Label>}
                    error={{
                      title: uiText("mcpDidNotLoad"),
                      description: load.why(),
                      retry: load.retry,
                      retrying: load.retrying(),
                    }}
                    empty={{
                      title: uiText("mcpEmptyTitle"),
                      description: uiText(
                        host.can("agents.library")
                          ? "mcpEmptyHintRuntime"
                          : "mcpEmptyHint",
                      ),
                    }}
                  />
                </View>
              }
            >
              <If
                when={shown().length > 0}
                else={
                  <Card padding={space[16]}>
                    <Label variant="small" tone="muted">
                      {nothing()}
                    </Label>
                  </Card>
                }
              >
                <View
                  captureKeys={roving.captureKeys}
                  onKeyDown={roving.onKeyDown}
                  style={{ gap: space[8] }}
                >
                  <Each of={shown()} key={(one) => one.id}>
                    {(one) => (
                      <LibraryListRow
                        id={one().id}
                        testID={`mcp-row-${one().id}`}
                        title={one().name}
                        monoTitle={host.can("agents.library")}
                        titleTone={onOf(one()) ? "ink" : "muted"}
                        glyph={
                          one().transport === "stdio" ? "terminal" : "globe"
                        }
                        trailing={
                          !onOf(one()) ? (
                            <StatusTagPill label={uiText("mcpOff")} />
                          ) : serverHasProblem(one()) ? (
                            <ProblemPill label={uiText("mcpHasProblem")} />
                          ) : undefined
                        }
                        kindText={transportLabel(one().transport)}
                        agents={agents()}
                        ticked={tickedOf(one())}
                        unenabledLabel={uiText("mcpUnenabled")}
                        selected={
                          detailMode() === "item" &&
                          (split()
                            ? activeServer()?.id === one().id
                            : selectedId() === one().id)
                        }
                        narrow={!split()}
                        roving={roving}
                        onSelect={() => selectServer(one().id)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </If>

            <If when={foundShown().length > 0}>
              <View style={{ paddingTop: space[12], gap: space[8] }}>
                <View
                  style={{
                    ...row,
                    flexWrap: "wrap",
                    gap: space[8],
                    paddingHorizontal: space[4],
                  }}
                >
                  <View style={{ ...row, gap: space[8], flex: 1, minWidth: 0 }}>
                    <Label variant="small" weight={weight.strong} lines={1}>
                      {uiText(
                        host.can("agents.library")
                          ? "mcpInAgentsRuntime"
                          : "mcpInAgents",
                      )}
                    </Label>
                    <Label variant="caption" tone="muted">
                      {String(foundShown().length)}
                    </Label>
                  </View>
                  <View style={{ ...row, gap: space[4] }}>
                    <If
                      when={picking()}
                      else={
                        <>
                          <If when={host.can("mcp.import")}>
                            <Button
                              label={uiText("libraryPick")}
                              size={control.sm}
                              onPress={() => picking.set(true)}
                            />
                          </If>
                          <Button
                            label={uiText("mcpBringAll")}
                            size={control.sm}
                            disabled={!host.can("mcp.import")}
                            onPress={() => void bringMany(foundShown())}
                          />
                        </>
                      }
                    >
                      <Button
                        label={uiText("done")}
                        size={control.sm}
                        onPress={endPicking}
                      />
                    </If>
                  </View>
                </View>
                <Label
                  variant="caption"
                  tone="muted"
                  style={{ paddingHorizontal: space[4] }}
                >
                  {uiText(
                    host.can("agents.library")
                      ? "mcpInAgentsHintRuntime"
                      : "mcpInAgentsHint",
                  )}
                </Label>
                <Card>
                  <If when={picking()}>
                    <PickBar
                      picked={picked().size}
                      allShownPicked={allShownPicked()}
                      label={uiText("mcpBringIn")}
                      busy={bringing()}
                      disabled={!host.can("mcp.import")}
                      onAll={pickAll}
                      onBring={() => void bringPicked()}
                    />
                  </If>
                  <Each of={foundShown()} key={(one) => one.key}>
                    {(one) => (
                      <FoundRow
                        item={one()}
                        agents={agents()}
                        picking={
                          picking()
                            ? {
                                checked: picked().has(one().key),
                                onToggle: () => toggle(one().key),
                              }
                            : undefined
                        }
                        last={
                          foundShown()[foundShown().length - 1]?.key ===
                          one().key
                        }
                        disabled={!host.can("mcp.import")}
                        onBring={(given) => void bring(one(), given)}
                      />
                    )}
                  </Each>
                </Card>
              </View>
            </If>
            <If when={unread().length > 0 ? unread() : undefined}>
              {(files) => <UnreadFiles files={files()} />}
            </If>
          </>
        }
        detailContent={
          <If when={detailMode() !== "discover"} else={discoverView()}>
            <If
              when={activeServer()}
              else={
                <If
                  when={
                    servers().length === 0 &&
                    load.shown() === "empty" &&
                    host.can("mcp.market")
                  }
                  else={
                    <View style={emptyStyle}>
                      <Empty
                        title={
                          servers().length > 0 && shown().length === 0
                            ? nothing()
                            : uiText("mcpSelectPrompt")
                        }
                      />
                    </View>
                  }
                >
                  {discoverView()}
                </If>
              }
            >
              {(item) => (
                <Each of={[item()]} key={(one) => one.id}>
                  {(one) => (
                    <ServerDetail
                      item={one()}
                      on={onOf(one())}
                      ticked={tickedOf(one())}
                      targets={agents()}
                      runtimes={props.runtimes}
                      narrow={!split()}
                      canEdit={host.can("mcp.update")}
                      canRemove={host.can("mcp.remove")}
                      onWrite={(body, patch, undo) =>
                        writeServer(one().id, body, patch, undo)
                      }
                      onEdit={() => openEditor(one())}
                      onRename={() =>
                        renaming.set({
                          item: one(),
                          name: one().name,
                          busy: false,
                        })
                      }
                      onRemove={() => removing.set(one())}
                    />
                  )}
                </Each>
              )}
            </If>
          </If>
        }
      />

      <If when={renaming()}>
        {(state) => (
          <FieldDialog
            title={uiText("mcpRenameTitle")}
            label={uiText("mcpName")}
            value={state().name}
            phone={phone()}
            busy={state().busy}
            valid={state().name.trim() !== ""}
            selectAll
            error={state().error}
            onChange={(value) =>
              renaming.set({ ...state(), name: value, error: undefined })
            }
            onSave={() => void saveRename()}
            onClose={() => renaming.set(undefined)}
          />
        )}
      </If>

      <If when={editor()}>
        {(opened) => (
          <ServerForm
            phone={phone()}
            agents={agents()}
            taken={servers().map((one) => one.name)}
            start={opened().draft}
            existing={opened().existing}
            onSaved={(saved) => {
              if (saved[0]) {
                selectedId.set(saved[0].id);
                detailMode.set("item");
              }
            }}
            onClose={() => editor.set(undefined)}
            onRemove={
              opened().existing
                ? () => removing.set(opened().existing)
                : undefined
            }
          />
        )}
      </If>

      <If when={removing()}>
        {(one) => (
          <ConfirmDialog
            title={uiText("mcpRemoveTitle", { name: one().name })}
            description={uiText("mcpRemoveBody")}
            confirmLabel={uiText("mcpRemove")}
            tone="danger"
            phone={phone()}
            onConfirm={() => {
              const id = one().id;
              const list = shown();
              const index = list.findIndex((entry) => entry.id === id);
              const neighbor =
                list[index + 1]?.id ?? list[index - 1]?.id ?? undefined;
              removing.set(undefined);
              editor.set(undefined);
              if (selectedId() === id) {
                selectedId.set(neighbor);
                if (!split()) mobileDetailOpen.set(false);
              }
              void host
                .call("mcp", "remove", { id })
                .catch((error: unknown) =>
                  showToast({ title: problemDetail(error) }),
                );
            }}
            onClose={() => removing.set(undefined)}
          />
        )}
      </If>
    </View>
  );
}

/** Right-hand detail pane for the currently selected MCP server. */
function ServerDetail(props: {
  item: McpServerView;
  on: boolean;
  ticked: readonly string[];
  targets: readonly ChipAgent[];
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  narrow: boolean;
  canEdit: boolean;
  canRemove: boolean;
  onWrite: (body: Change, patch: Pending, undo?: () => void) => Promise<void>;
  onEdit: () => void;
  onRename: () => void;
  onRemove: () => void;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const item = () => props.item;
  const tools = signal<readonly McpToolView[] | undefined>(undefined);
  const loading = signal(false);
  const off = signal(new Set<string>(props.item.disabledTools));
  const reconnecting = signal(false);
  let toolTimer: ReturnType<typeof setTimeout> | undefined;

  const status = () => statusOf(item());
  const signIn = () =>
    item().auth === "needs_login" || item().health?.state === "auth";
  const failed = (): boolean => {
    const health = item().health;
    return health !== null && health.state === "error";
  };

  effect(() => {
    const saved = item().disabledTools;
    if (toolTimer === undefined) off.set(new Set(saved));
  });

  // Load tools automatically for the selected server when enabled and healthy/unchecked.
  effect(() => {
    const one = item();
    const state = one.health?.state;
    if (one.checking || !one.enabled) return;
    if (state !== "ok" && one.health !== null) return;
    if (untracked(() => loading() || tools() !== undefined)) return;
    untracked(() => void loadTools());
  });

  async function loadTools(): Promise<void> {
    loading.set(true);
    try {
      const result = await host.call("mcp", "tools", { id: item().id });
      tools.set(result.tools);
    } catch (error) {
      showToast({ title: problemDetail(error) });
    } finally {
      loading.set(false);
    }
  }

  async function reconnect(): Promise<void> {
    reconnecting.set(true);
    tools.set(undefined);
    try {
      const result = await host.call("mcp", "reconnect", { id: item().id });
      if (result.health?.state === "ok") await loadTools();
    } catch (error) {
      showToast({ title: problemDetail(error) });
    } finally {
      reconnecting.set(false);
    }
  }

  const switchTool = (name: string, value: boolean): void => {
    const next = new Set(off());
    if (value) next.delete(name);
    else next.add(name);
    off.set(next);
    clearTimeout(toolTimer);
    toolTimer = setTimeout(() => {
      toolTimer = undefined;
      void props.onWrite({ disabledTools: [...off()] }, {}, () =>
        off.set(new Set(item().disabledTools)),
      );
    }, TOOLS_MS);
  };
  cleanup(() => clearTimeout(toolTimer));

  const enabledCount = () =>
    props.targets.filter((target) => assignedTo(target, props.ticked)).length;

  const isRuntimeMode = () =>
    props.targets.some((one) => one.id.startsWith("runtime:")) ||
    host.can("agents.library");

  const enabledSummary = (): string => {
    const count = enabledCount();
    if (count === 0) return uiText("mcpUnenabled");
    if (isRuntimeMode()) {
      return uiText(
        count === 1 ? "mcpEnabledInRuntimeOne" : "mcpEnabledInRuntimeCount",
        { count },
      );
    }
    return uiText(count === 1 ? "mcpEnabledInOne" : "mcpEnabledInCount", {
      count,
    });
  };

  const dotColor = (): string => {
    if (!props.on) return c().faint;
    if (status().tone === "red") return c().red;
    if (status().tone === "warning") return c().warning;
    return enabledCount() > 0 ? c().green : c().faint;
  };

  const everyone = () =>
    props.targets.length > 0 &&
    props.targets.every((target) => assignedTo(target, props.ticked));

  const toggleTarget = (target: ChipAgent, checked: boolean): void => {
    if (!props.canEdit) return;
    const next = checked
      ? assignedTo(target, props.ticked)
        ? [...props.ticked]
        : [...props.ticked, target.id]
      : withoutTarget(target, props.ticked);
    void props.onWrite({ agents: next }, { agents: next });
  };

  const toggleAll = (): void => {
    if (!props.canEdit) return;
    const next = everyone() ? [] : props.targets.map((one) => one.id);
    void props.onWrite({ agents: next }, { agents: next });
  };

  interface AgentEntry {
    key: string;
    faceId: string;
    name: string;
    tags: StatusTag[];
    detail: string;
    checked: boolean;
    disabled: boolean;
    target?: ChipAgent | undefined;
  }

  const agentEntries = (): AgentEntry[] => {
    if (props.runtimes !== undefined) {
      const targetById = new Map(props.targets.map((t) => [t.id, t]));
      return props.runtimes.map((rt) => {
        const key = "runtime:" + rt.id;
        const target = targetById.get(key);
        const checked = assignedTo(
          target ?? { id: key, name: rt.label },
          props.ticked,
        );
        const reason = runtimeReason(rt);
        const tags: StatusTag[] =
          reason === undefined
            ? []
            : [
                {
                  label: uiText(reasonText[reason]),
                  tone:
                    reason === "timeout" || reason === "failed"
                      ? "red"
                      : reason === "unauthenticated"
                        ? "warning"
                        : "neutral",
                },
              ];
        const delivery = checked
          ? item().direct
            ? uiText("mcpDirectSession")
            : uiText("mcpSharedRouter")
          : target === undefined
            ? (rt.detail ?? uiText("mcpUnenabled"))
            : uiText("mcpUnenabled");
        return {
          key,
          faceId: key,
          name: rt.label,
          tags,
          detail: delivery,
          checked,
          disabled: !props.canEdit || target === undefined,
          target,
        };
      });
    }
    return props.targets.map((target) => {
      const checked = assignedTo(target, props.ticked);
      const person = target.id.startsWith("runtime:")
        ? undefined
        : host.agent(target.id);
      const delivery = checked
        ? item().direct
          ? uiText("mcpDirectSession")
          : uiText("mcpSharedRouter")
        : uiText("mcpUnenabled");
      return {
        key: target.id,
        faceId: target.id,
        name: target.name,
        tags: [],
        detail: person
          ? `${runtimeName(person.runtime)} · ${delivery}`
          : delivery,
        checked,
        disabled: !props.canEdit,
        target,
      };
    });
  };

  return (
    <View style={{ gap: space[8] }}>
      <LibraryDetailHeader
        glyph={item().transport === "stdio" ? "terminal" : "globe"}
        title={item().name}
        subtitle={
          <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
            <Label variant="small" mono tone="muted">
              {transportLabel(item().transport)}
            </Label>
            <Label variant="small" tone="faint">
              ·
            </Label>
            <View style={{ ...row, gap: space[4] }}>
              <StatusDot
                color={dotColor()}
                running={status().busy}
                failed={status().tone === "red"}
              />
              <Label
                variant="small"
                tone={
                  status().tone === "red"
                    ? "red"
                    : status().tone === "warning"
                      ? "warningInk"
                      : enabledCount() > 0 && props.on
                        ? "green"
                        : "muted"
                }
              >
                {props.on ? enabledSummary() : uiText("mcpOff")}
              </Label>
            </View>
            <If when={props.on}>
              <Label variant="small" tone="faint">
                ·
              </Label>
              <Label
                variant="small"
                tone={
                  status().tone === "red"
                    ? "red"
                    : status().tone === "warning"
                      ? "warningInk"
                      : "muted"
                }
              >
                {status().label}
              </Label>
            </If>
          </View>
        }
        actions={
          <>
            <ToggleSwitch
              testID={`mcp-enable-${item().id}`}
              label={uiText("mcpEnabled")}
              checked={props.on}
              disabled={!props.canEdit}
              onChange={(value) =>
                void props.onWrite({ enabled: value }, { enabled: value })
              }
            />
            <Button
              label={uiText("mcpRename")}
              icon="pencil"
              size={control.md}
              disabled={!props.canEdit}
              onPress={props.onRename}
            />
            <Button
              label={uiText("mcpRemoveEllipsis")}
              icon="trash"
              size={control.md}
              disabled={!props.canRemove}
              onPress={props.onRemove}
            />
          </>
        }
      />

      <If when={item().about !== null && item().about !== ""}>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[8],
          }}
        >
          <Label variant="small" tone="mutedInk">
            {item().about ?? ""}
          </Label>
        </View>
      </If>

      <If when={failed()}>
        <View style={{ paddingHorizontal: space[16], paddingTop: space[8] }}>
          <Callout
            tone="danger"
            title={status().label}
            description={detailOf(item())}
            actions={
              <Button
                label={uiText("retryNow")}
                icon="refresh"
                size={control.sm}
                busy={reconnecting()}
                onPress={() => void reconnect()}
              />
            }
          />
        </View>
      </If>

      <If when={signIn() || item().auth === "signed_in"}>
        <View style={{ paddingHorizontal: space[16], paddingTop: space[8] }}>
          <Card padding={space[16]}>
            <If when={signIn() && detailOf(item()) !== undefined}>
              <Label
                variant="small"
                mono
                tone="mutedInk"
                style={{ paddingBottom: space[8] }}
              >
                {detailOf(item()) ?? ""}
              </Label>
            </If>
            <SignInBox id={item().id} />
          </Card>
        </View>
      </If>

      {/* Definition */}
      <SettingGroup
        title={uiText("mcpDefinition")}
        actions={
          <Button
            label={uiText("edit")}
            accessibilityLabel={uiText("mcpEdit", { name: item().name })}
            icon="pencil"
            size={control.sm}
            disabled={!props.canEdit}
            onPress={props.onEdit}
          />
        }
      >
        <If
          when={item().transport === "stdio"}
          else={
            <>
              <DefinitionRow label={uiText("mcpUrl")} stack={props.narrow}>
                <CommandBox
                  display={item().url ?? ""}
                  copyValue={() => item().url ?? ""}
                  copyLabel={uiText("mcpCopyUrl")}
                />
              </DefinitionRow>
              <If when={item().headerNames.length > 0}>
                <DefinitionRow
                  label={uiText("mcpHeaders")}
                  stack={props.narrow}
                >
                  <View style={{ gap: space[4], paddingTop: space[2] }}>
                    <Each of={item().headerNames} key={(name) => name}>
                      {(name) => (
                        <View
                          style={{
                            ...row,
                            flexWrap: "wrap",
                            gap: space[8],
                          }}
                        >
                          <Label variant="small" mono weight={weight.medium}>
                            {name()}
                          </Label>
                          <Label variant="caption" tone="muted">
                            {uiText("mcpValueSaved")}
                          </Label>
                        </View>
                      )}
                    </Each>
                  </View>
                </DefinitionRow>
              </If>
            </>
          }
        >
          <>
            <DefinitionRow label={uiText("mcpCommand")} stack={props.narrow}>
              <CommandBox
                display={`$ ${lineOf(item())}`}
                copyValue={() => lineOf(item())}
                copyLabel={uiText("mcpCopyCommand")}
              />
            </DefinitionRow>
            <If when={item().envNames.length > 0}>
              <DefinitionRow label={uiText("mcpEnv")} stack={props.narrow}>
                <View style={{ gap: space[4], paddingTop: space[2] }}>
                  <Each of={item().envNames} key={(name) => name}>
                    {(name) => (
                      <View
                        style={{
                          ...row,
                          flexWrap: "wrap",
                          gap: space[8],
                        }}
                      >
                        <Label variant="small" mono weight={weight.medium}>
                          {name()}
                        </Label>
                        <Label variant="caption" tone="muted">
                          {uiText("mcpValueSaved")}
                        </Label>
                      </View>
                    )}
                  </Each>
                </View>
              </DefinitionRow>
            </If>
            <If when={item().direct}>
              <DefinitionRow label={uiText("mcpDirect")} stack={props.narrow}>
                <Label variant="small" tone="mutedInk">
                  {uiText("mcpDirectHint")}
                </Label>
              </DefinitionRow>
            </If>
          </>
        </If>
      </SettingGroup>

      {/* Agents / Runtimes */}
      <If when={agentEntries().length > 0}>
        <SettingGroup
          title={text(isRuntimeMode() ? "runtimes" : "agents")}
          actions={
            props.targets.length > 1 ? (
              <AgentChip
                testID={`mcp-chip-${item().id}-all`}
                label={uiText("libraryEveryAgent")}
                disabled={!props.canEdit}
                selected={everyone()}
                onPress={toggleAll}
              />
            ) : undefined
          }
        >
          <Each of={agentEntries()} key={(entry) => entry.key}>
            {(entry) => (
              <LibraryAgentRow
                faceId={entry().faceId}
                name={entry().name}
                tags={entry().tags}
                detail={entry().detail}
                checked={entry().checked}
                disabled={entry().disabled}
                testID={`mcp-chip-${item().id}-${entry().key}`}
                onToggle={(checked) => {
                  const target = entry().target;
                  if (target) toggleTarget(target, checked);
                }}
              />
            )}
          </Each>
        </SettingGroup>
      </If>

      {/* Tools */}
      <SettingGroup
        title={uiText("mcpTools")}
        actions={
          props.on ? (
            <Button
              label={uiText("mcpReload")}
              icon="refresh"
              size={control.sm}
              busy={reconnecting()}
              onPress={() => void reconnect()}
            />
          ) : undefined
        }
      >
        <If when={!props.on}>
          <SettingCell style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("mcpOffHint")}
            </Label>
          </SettingCell>
        </If>
        <If when={props.on && item().checking}>
          <SettingCell style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("mcpAsking")}
            </Label>
          </SettingCell>
        </If>
        <If
          when={props.on && !item().checking && item().health?.state === "ok"}
        >
          <If when={detailOf(item()) !== undefined}>
            <SettingCell
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[8],
              }}
            >
              <Label variant="caption" tone="muted" lines={1}>
                {detailOf(item()) ?? ""}
              </Label>
            </SettingCell>
          </If>
          <If
            when={tools()}
            else={
              <SettingCell style={{ padding: space[16] }}>
                <Label variant="small" tone="muted">
                  {uiText("loadingMcpTools")}
                </Label>
              </SettingCell>
            }
          >
            {(list) => (
              <If
                when={list().length > 0}
                else={
                  <SettingCell style={{ padding: space[16] }}>
                    <Label variant="small" tone="muted">
                      {uiText("mcpNoTools")}
                    </Label>
                  </SettingCell>
                }
              >
                <Each of={[...list()]} key={(tool) => tool.name}>
                  {(tool) => (
                    <SettingCell
                      style={{
                        ...row,
                        alignItems: "flex-start",
                        gap: space[12],
                        paddingHorizontal: space[16],
                        paddingVertical: space[12],
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                        <Label
                          variant="small"
                          mono
                          weight={weight.medium}
                          lines={1}
                        >
                          {tool().name}
                        </Label>
                        <If when={tool().description !== ""}>
                          <Label variant="small" tone="muted" lines={2}>
                            {tool().description}
                          </Label>
                        </If>
                      </View>
                      <ToggleSwitch
                        label={uiText("mcpToolUse", { name: tool().name })}
                        checked={!off().has(tool().name)}
                        compact
                        disabled={!props.canEdit}
                        onChange={(value) => switchTool(tool().name, value)}
                      />
                    </SettingCell>
                  )}
                </Each>
              </If>
            )}
          </If>
        </If>
        <If
          when={
            props.on &&
            !item().checking &&
            item().health !== null &&
            item().health?.state !== "ok"
          }
        >
          <SettingCell style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {status().label}
            </Label>
          </SettingCell>
        </If>
      </SettingGroup>
    </View>
  );
}

/**
 * A server one of the runtimes has in its own file, to be brought into the catalog.
 */
function FoundRow(props: {
  item: McpFoundView;
  agents: readonly ChipAgent[];
  picking?: { checked: boolean; onToggle: () => void } | undefined;
  last: boolean;
  disabled: boolean;
  onBring: (agents: string[] | undefined) => void;
}) {
  const host = useHost();
  const c = colors();
  const item = () => props.item;
  const line = () =>
    item().transport === "stdio"
      ? [item().command ?? "", ...item().args].join(" ")
      : (item().url ?? "");
  const from = () =>
    [...new Set(item().from.map((one) => runtimeName(one.runtime)))].join(", ");
  const unticked = () =>
    props.agents.flatMap((one) =>
      item().has.includes(one.id) ? [] : [one.id],
    );
  return (
    <View
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        borderBottomWidth: props.last ? 0 : 1,
        borderColor: c().border,
      }}
    >
      <If when={props.picking} else={<LetterBox name={item().name} />}>
        {(picking) => (
          <View
            style={{
              width: space[24],
              height: space[24],
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <CheckControl
              label={item().name}
              checked={picking().checked}
              size={touchScreen ? control.md : space[24]}
              onChange={() => picking().onToggle()}
            />
          </View>
        )}
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label weight={weight.medium} lines={1}>
          {item().name}
        </Label>
        <Label variant="caption" tone="muted" lines={1}>
          {uiText("mcpFoundIn", { agents: from() })}
        </Label>
        <Selectable>
          <Label variant="caption" mono tone="muted" lines={1}>
            {line()}
          </Label>
        </Selectable>
        <If when={props.agents.length > 0}>
          <AgentFaces
            agents={props.agents}
            has={item().has}
            testID={(id) => `mcp-has-${item().key}-${id}`}
          />
        </If>
      </View>
      <If when={!props.picking}>
        <BringInMenu
          label={uiText("mcpBringIn")}
          agents={props.agents}
          has={item().has}
          ticked={unticked()}
          how={(one) =>
            uiText("mcpHasOwn", {
              runtime: one.id.startsWith("runtime:")
                ? one.name
                : runtimeName(host.agent(one.id)?.runtime ?? ""),
            })
          }
          disabled={props.disabled}
          testID={(id) => `mcp-pick-${item().key}-${id}`}
          onBring={props.onBring}
        />
      </If>
    </View>
  );
}

type UnreadFile = { runtime: string; file: string };

/**
 * The runtimes' configuration files that are there and could not be read to the end, each by
 * the runtime that keeps it and where it is.
 */
function UnreadFiles(props: { files: UnreadFile[] }) {
  const c = colors();
  const files = () => props.files;
  return (
    <View
      testID="mcp-unread"
      style={{
        paddingTop: space[12],
        gap: space[8],
      }}
    >
      <Label variant="small" tone="warning">
        {uiText("mcpFilesUnread")}
      </Label>
      <Card>
        <Each of={files()} key={(one) => one.file}>
          {(one) => (
            <View
              testID={`mcp-unread-row-${one().runtime}`}
              style={{
                ...row,
                alignItems: "center",
                flexShrink: 1,
                gap: space[8],
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                borderBottomWidth:
                  files()[files().length - 1]?.file === one().file ? 0 : 1,
                borderColor: c().border,
              }}
            >
              <Label variant="small" tone="muted" style={{ flexShrink: 0 }}>
                {runtimeName(one().runtime)}
              </Label>
              <Selectable style={{ flex: 1, minWidth: 0 }}>
                <Label variant="small" mono tone="muted" lines={2}>
                  {one().file}
                </Label>
              </Selectable>
            </View>
          )}
        </Each>
      </Card>
    </View>
  );
}
