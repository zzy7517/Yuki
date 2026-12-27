import { holdHostWhile } from "../host-switch";
import {
  createLibrarySelection,
  createPendingReconciler,
  sameStringSet,
  useLibraryEffects,
} from "../library/controller";
import type {
  AgentRuntimeInfo,
  MachineView,
  McpArgs,
  McpMarketView,
  McpNativeOrigin,
  McpRuntimeDiff,
  McpServerView,
  McpToolView,
  McpUnreadFile,
  AgentView,
} from "@yuki/client-contracts";
import {
  type JSX,
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  View,
} from "nsh";

import { EmptyState } from "../../../components/empty-state";

import { uiText, useText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { runtimeName } from "../../../services/machine-refusal";
import {
  Button,
  Callout,
  Card,
  ConfirmDialog,
  Empty,
  FieldDialog,
  Label,
  SearchField,
  Selectable,
  SettingCell,
  SettingGroup,
  ToggleSwitch,
  type Layout,
  colors,
  grow,
  row,
  StatusDot,
  control,
  space,
  weight,
} from "../../../ui";
import {
  AgentChip,
  assignedTo,
  type ChipAgent,
  preservedTargets,
  type ShareTargetState,
  withoutTarget,
} from "../library/agent-chips";
import { Discover, type DiscoverItem } from "../library/discover";
import {
  AgentFilter,
  BatchShareBar,
  createBatchSelection,
} from "../library/found";
import {
  CommandBox,
  DefinitionRow,
  DiffPill,
  LibraryAgentRow,
  LibraryDetailHeader,
  LibraryFoldFooter,
  LibraryListGroup,
  LibraryListRow,
  LibraryMasterDetail,
  ProblemPill,
  type StatusTag,
  StatusTagPill,
  useSplitMode,
} from "../library/master-detail";
import {
  isInstalledRuntime,
  reasonText,
  runtimeReason,
} from "../runtimes/status";
import { emptyStyle } from "../section";
import type { LibraryTarget } from "../skills/library";
import { detailOf, statusOf, type Status } from "./health";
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
/** Max unchecked servers dispatched per `mcp.check` batch so opening the page never spikes. */
const CHECK_BATCH_SIZE = 2;
/** Backoff delay before retrying a transient `mcp.check` RPC failure (avoids tight retry loops). */
const CHECK_ERROR_RETRY_MS = 15_000;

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
  (server.enabled &&
    (server.auth === "needs_login" ||
      server.health?.state === "auth" ||
      server.health?.state === "error")) ||
  Object.keys(server.syncErrors ?? {}).length > 0;

function runtimeOfTarget(
  target: ChipAgent,
  hostAgent: (id: string) => { runtime: string } | undefined,
): string | undefined {
  if (target.id.startsWith("runtime:")) {
    return target.id.slice(8);
  }
  if (target.runtime !== undefined) {
    return target.runtime;
  }
  return hostAgent(target.id)?.runtime;
}

function nativeOriginFor(
  server: McpServerView,
  runtime: string | undefined,
): McpNativeOrigin | undefined {
  if (runtime === undefined) {
    return undefined;
  }
  return server.nativeRuntimes?.find((one) => one.runtime === runtime);
}

function runtimeDiffFor(
  server: McpServerView,
  runtime: string | undefined,
): McpRuntimeDiff | undefined {
  if (runtime === undefined) {
    return undefined;
  }
  return server.diffRuntimes?.find((one) => one.runtime === runtime);
}

/** Format a compact Magpie-style diff badge (`• Codex 中不同` / `• Differs in Codex`). */
function diffLabelOf(diffs: readonly McpRuntimeDiff[]): string {
  const names = [...new Set(diffs.map((one) => runtimeName(one.runtime)))];
  if (names.length <= 2) {
    return uiText("mcpDiffersIn", { agents: names.join(", ") });
  }
  return uiText("mcpDiffersInMore", {
    first: names.slice(0, 2).join(", "),
    count: names.length - 2,
  });
}

/** Command or URL line of a differing runtime's native definition. */
function diffLineOf(diff: McpRuntimeDiff): string {
  return diff.transport === "stdio"
    ? [diff.command ?? "", ...diff.args].filter((part) => part !== "").join(" ")
    : (diff.url ?? "");
}

/**
 * Settings › MCP servers: unified single-list master-detail view.
 * Left column (~30%): compact hairline-separated merged list of native runtime servers and
 * Yuki-added servers showing only active runtime icons (with one on-demand share popover),
 * diff badges (`• <Runtime> 中不同`), progressive folding, search, runtime filter, batch sharing,
 * and Discover entry.
 * Right column (~70%): selected server details, Definition card with source paths and differing
 * runtime definitions, per-runtime native sync switches with ownership protection, and Tools controls.
 */
export function McpSettings(props: {
  picker?: JSX.Element | undefined;
  targets?: LibraryTarget[] | undefined;
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  layout: Layout;
  onBack: () => void;
}): JSX.Element {
  const host = useHost();
  const { notify, current, online } = useLibraryEffects();
  const text = useText();
  follow(() => (host.can("mcp.add") ? "mcp" : undefined));
  follow(() => "agents");
  follow(() => "machines");
  const phone = (): boolean => props.layout === "phone";
  const { split, onLayout } = useSplitMode(() => props.layout);
  const servers = (): McpServerView[] => host.list<McpServerView>("mcp");
  const unread = (): McpUnreadFile[] =>
    host.section<McpUnreadFile[]>("mcp", "unread") ?? [];
  const agents = (): AgentView[] | LibraryTarget[] =>
    props.targets ?? host.people();
  const primaryId = (): string | undefined =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  const load = useLoadState({ targets: () => ["mcp"] });

  const query = signal("");
  const whose = signal<string | undefined>();
  /** At most one row's on-demand runtime share popover is open at any time. */
  const openShareId = signal<string | undefined>();

  const editor = signal<
    { draft: Draft; existing?: McpServerView } | undefined
  >();
  const removing = signal<McpServerView | undefined>();
  const renaming = signal<
    | {
        item: McpServerView;
        name: string;
        busy: boolean;
        error?: string | undefined;
      }
    | undefined
  >();

  const pending = createPendingReconciler<McpServerView, Pending>(
    servers,
    (now, wait) =>
      (wait.agents === undefined || sameStringSet(wait.agents, now.agents)) &&
      (wait.enabled === undefined || wait.enabled === now.enabled),
  );
  holdHostWhile(() => !!editor() || !!renaming() || !!removing());
  const pendingOf = (id: string): Pending => pending.get(id) ?? {};
  const setPending = (id: string, next: Pending | undefined): void => {
    pending.set(
      id,
      next !== undefined && Object.keys(next).length > 0 ? next : undefined,
    );
  };
  const onOf = (one: McpServerView): boolean =>
    pendingOf(one.id).enabled ?? one.enabled;
  const tickedOf = (one: McpServerView): readonly string[] =>
    pendingOf(one.id).agents ?? one.agents;

  const targetById = computed(
    () => new Map(agents().map((target) => [target.id, target])),
  );
  const runtimeByTargetId = computed(() => {
    const out = new Map<string, string>();
    for (const target of agents()) {
      const rt = runtimeOfTarget(target, host.agent);
      if (rt !== undefined) {
        out.set(target.id, rt);
      }
    }
    return out;
  });

  const search = computed(() => query().trim().toLowerCase());
  const matches = (one: McpServerView, needle: string): boolean => {
    if (needle === "") {
      return true;
    }
    return [
      one.name,
      lineOf(one),
      one.about ?? "",
      ...(one.nativeRuntimes?.map((n) => runtimeName(n.runtime)) ?? []),
      ...(one.diffRuntimes?.map((d) => runtimeName(d.runtime)) ?? []),
    ]
      .join("\n")
      .toLowerCase()
      .includes(needle);
  };

  const isLocalTarget = (target: ChipAgent): boolean => {
    if (target.id.startsWith("runtime:")) {
      return true;
    }
    const person = host.agent(target.id);
    if (person === undefined) {
      return true;
    }
    const machineId = person.machineId;
    const primary = primaryId();
    return (
      machineId === null ||
      machineId === undefined ||
      primary === undefined ||
      machineId === primary
    );
  };

  const belongsToTarget = (
    one: McpServerView,
    target: ChipAgent,
    rt: string | undefined,
  ): boolean => {
    if (assignedTo(target, one.agents)) {
      return true;
    }
    if (!isLocalTarget(target)) {
      return false;
    }
    return (
      nativeOriginFor(one, rt) !== undefined ||
      runtimeDiffFor(one, rt) !== undefined
    );
  };

  const theirsList = computed<readonly McpServerView[]>(() => {
    const id = whose();
    const all = servers();
    if (id === undefined) {
      return all;
    }
    const target = targetById().get(id);
    if (target === undefined) {
      return all;
    }
    const rt = runtimeByTargetId().get(id);
    return all.filter((one) => belongsToTarget(one, target, rt));
  });

  const shown = computed<readonly McpServerView[]>(() => {
    const needle = search();
    const list = theirsList();
    if (needle === "") {
      return list;
    }
    return list.filter((one) => matches(one, needle));
  });

  effect(() => {
    const id = untracked(() => whose());
    if (id !== undefined && !targetById().has(id)) {
      whose.set(undefined);
    }
  });

  const {
    selectedId,
    detailMode,
    mobileDetailOpen,
    activeItem: activeServer,
    selectItem: selectServer,
    openDiscover,
    closeMobileDetail,
    handleRemoved,
    fold,
    roving,
  } = createLibrarySelection({
    all: servers,
    shown,
    split,
    foldBypass: () => search() !== "" || whose() !== undefined,
  });

  // Ask unchecked/retry-due catalog servers in small bounded batches (prioritizing the selected
  // server) so opening the page with many servers never floods the host or stalls scrolling.
  const asked = new Map<string, string>();
  const clock = signal(Date.now());
  const checkingLocal = signal(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  const ask = (items: readonly { id: string; slot: string }[]): void => {
    const ids = items.map((item) => item.id);
    checkingLocal.update((n) => n + ids.length);
    void host
      .call("mcp", "check", { ids })
      .catch((error: unknown) => {
        if (!current()) {
          return;
        }
        notify({ title: problemDetail(error) });
        // Keep the slot marked in `asked` across backoff so a failing RPC never spins in a tight loop.
        const handle = setTimeout(() => {
          retryTimers.delete(handle);
          for (const item of items) {
            if (asked.get(item.id) === item.slot) {
              asked.delete(item.id);
            }
          }
          untracked(() => {
            clock.set(Date.now());
          });
        }, CHECK_ERROR_RETRY_MS);
        retryTimers.add(handle);
      })
      .finally(() => {
        checkingLocal.update((n) => Math.max(0, n - ids.length));
      });
  };
  effect(() => {
    if (!host.can("mcp.check")) {
      return;
    }
    const all = servers();
    const nowMs = clock();
    const inFlightHost = all.filter((one) => one.checking).length;
    const budget = Math.max(
      0,
      CHECK_BATCH_SIZE - Math.max(inFlightHost, checkingLocal()),
    );
    const candidates: { id: string; slot: string }[] = [];
    for (const one of all) {
      if (
        one.origin === "native" ||
        !one.enabled ||
        one.checking ||
        one.agents.length === 0
      ) {
        continue;
      }
      const slot =
        one.health === null
          ? `w${one.updatedAt}`
          : one.retryAt !== null && one.retryAt <= nowMs
            ? `r${one.retryAt}`
            : undefined;
      if (slot === undefined || asked.get(one.id) === slot) {
        continue;
      }
      candidates.push({ id: one.id, slot });
    }
    if (candidates.length > 0 && budget > 0) {
      const currentId = untracked(() => activeServer()?.id);
      if (currentId !== undefined) {
        const idx = candidates.findIndex((c) => c.id === currentId);
        if (idx > 0) {
          const [picked] = candidates.splice(idx, 1);
          if (picked !== undefined) {
            candidates.unshift(picked);
          }
        }
      }
      const batchItems = candidates.slice(0, budget);
      for (const item of batchItems) {
        asked.set(item.id, item.slot);
      }
      untracked(() => {
        ask(batchItems);
      });
    }
    const next = all.flatMap((one) =>
      one.retryAt !== null && one.retryAt > nowMs ? [one.retryAt] : [],
    );
    clearTimeout(timer);
    if (next.length > 0) {
      timer = setTimeout(
        () => {
          untracked(() => clock.set(Date.now()));
        },
        Math.min(...next) - Date.now() + 100,
      );
    }
  });
  cleanup(() => {
    clearTimeout(timer);
    for (const handle of retryTimers) {
      clearTimeout(handle);
    }
    retryTimers.clear();
  });

  const batch = createBatchSelection(servers, shown);

  /** Tracks which row's share popover is awaiting native->catalog promotion handoff. */
  let handoffShareId: string | undefined;

  effect(() => {
    const openId = openShareId();
    if (openId === undefined) {
      return;
    }
    if (batch.picking() || mobileDetailOpen()) {
      handoffShareId = undefined;
      untracked(() => {
        openShareId.set(undefined);
      });
      return;
    }
    if (!fold.visible().some((one) => one.id === openId)) {
      untracked(() => {
        openShareId.set(undefined);
      });
    }
  });

  const countsByTarget = computed(() => {
    const counts = new Map<string, number>();
    const all = servers();
    const rts = runtimeByTargetId();
    for (const target of agents()) {
      const rt = rts.get(target.id);
      let n = 0;
      for (const one of all) {
        if (belongsToTarget(one, target, rt)) {
          n += 1;
        }
      }
      counts.set(target.id, n);
    }
    return counts;
  });
  const whoseOf = (): number => theirsList().length;
  const rowsOf = (id: string | undefined): number =>
    id === undefined ? servers().length : (countsByTarget().get(id) ?? 0);
  const nothing = (): string =>
    search() !== ""
      ? uiText("mcpSearchNothing")
      : uiText("mcpNoneForAgent", {
          agent:
            (whose() !== undefined
              ? targetById().get(whose()!)?.name
              : undefined) ?? "",
        });

  const shareStateOf = (
    one: McpServerView,
    target: ChipAgent,
  ): ShareTargetState => {
    const local = isLocalTarget(target);
    const rt = runtimeByTargetId().get(target.id);
    const nativeOrigin = local ? nativeOriginFor(one, rt) : undefined;
    const diffOrigin = local ? runtimeDiffFor(one, rt) : undefined;
    const syncError =
      local && rt !== undefined ? one.syncErrors?.[rt] : undefined;
    const active =
      nativeOrigin !== undefined ||
      (diffOrigin === undefined && assignedTo(target, tickedOf(one)));
    return {
      active,
      locked:
        nativeOrigin !== undefined
          ? "native"
          : diffOrigin !== undefined
            ? "diff"
            : undefined,
      error: syncError,
    };
  };

  const activeTargetsOf = (one: McpServerView): ChipAgent[] => {
    const rts = runtimeByTargetId();
    const ticked = tickedOf(one);
    return agents().filter((target) => {
      const local = isLocalTarget(target);
      const rt = rts.get(target.id);
      if (local && nativeOriginFor(one, rt) !== undefined) {
        return true;
      }
      if (local && runtimeDiffFor(one, rt) !== undefined) {
        return false;
      }
      return assignedTo(target, ticked);
    });
  };

  const writeServer = async (
    id: string,
    body: Change,
    patch: Pending,
    undo?: () => void,
  ): Promise<McpServerView | undefined> => {
    const previous = pendingOf(id);
    if (openShareId() === id) {
      handoffShareId = id;
    }
    setPending(id, { ...previous, ...patch });
    try {
      const result = await host.call("mcp", "update", { ...body, id });
      if (result.server.id !== id) {
        setPending(id, undefined);
        if (selectedId() === id) {
          selectedId.set(result.server.id);
        }
        if (
          handoffShareId === id &&
          !batch.picking() &&
          !mobileDetailOpen() &&
          (openShareId() === id || openShareId() === undefined)
        ) {
          openShareId.set(result.server.id);
        }
        if (handoffShareId === id) {
          handoffShareId = undefined;
        }
      }
      return result.server;
    } catch (error) {
      if (handoffShareId === id) {
        handoffShareId = undefined;
      }
      setPending(id, undefined);
      undo?.();
      notify({ title: problemDetail(error) });
      return undefined;
    }
  };

  const toggleTargetOnServer = (
    one: McpServerView,
    target: ChipAgent,
    checked: boolean,
  ): void => {
    if (!host.can("mcp.update")) {
      return;
    }
    const current = tickedOf(one);
    const next = checked
      ? assignedTo(target, current)
        ? [...current]
        : [...current, target.id]
      : withoutTarget(target, current);
    void writeServer(one.id, { agents: next }, { agents: next });
  };

  const notifyLocked = (
    target: ChipAgent,
    kind: "native" | "shared" | "diff" = "native",
  ): void => {
    notify({
      title: uiText(
        kind === "diff" ? "mcpDiffCannotOverwrite" : "mcpOwnCannotRemove",
        { runtime: target.name },
      ),
    });
  };

  const batchShare = async (target: ChipAgent, on: boolean): Promise<void> => {
    const selected = batch.selectedItems();
    if (selected.length === 0 || !host.can("mcp.update")) {
      return;
    }
    batch.busy.set(true);
    let updated = 0;
    try {
      const local = isLocalTarget(target);
      const rt = runtimeByTargetId().get(target.id);
      for (const one of selected) {
        if (local && !on && nativeOriginFor(one, rt) !== undefined) {
          continue;
        }
        if (local && on && runtimeDiffFor(one, rt) !== undefined) {
          continue;
        }
        const current = tickedOf(one);
        const already = assignedTo(target, current);
        if (on === already) {
          continue;
        }
        const next = on
          ? [...current, target.id]
          : withoutTarget(target, current);
        const res = await writeServer(
          one.id,
          { agents: next },
          { agents: next },
        );
        if (res !== undefined) {
          updated += 1;
        }
      }
      if (updated > 0) {
        notify({
          title: uiText(on ? "libraryBatchShared" : "libraryBatchUnshared", {
            count: updated,
            runtime: target.name,
          }),
        });
      }
    } finally {
      batch.busy.set(false);
    }
  };

  // Discover: Registry search & featured servers.
  const featured = signal<readonly MarketCard[]>([]);
  const find = (words: string): Promise<readonly MarketCard[]> =>
    host
      .call("mcp", "market", words === "" ? {} : { query: words })
      .then((result) => {
        const cards = result.servers.map(cardOf);
        if (words === "") {
          featured.set(cards);
        } else if (result.error !== null) {
          throw new Error(result.error);
        }
        return cards;
      });
  effect(() => {
    if (host.can("mcp.market")) {
      untracked(() => void find("").catch(() => undefined));
    }
  });
  const added = (one: MarketCard): boolean =>
    one.have !== null || servers().some((mine) => mine.name === one.name);
  const openEditor = (one: McpServerView): void => {
    editor.set({ draft: draftOf(one), existing: one });
  };

  async function saveRename(): Promise<void> {
    const state = renaming();
    if (!state || state.busy || !online()) {
      return;
    }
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
      const res = await host.call("mcp", "update", {
        id: state.item.id,
        name: trimmed,
      });
      if (res.server.id !== state.item.id && selectedId() === state.item.id) {
        selectedId.set(res.server.id);
      }
      renaming.set(undefined);
    } catch (error) {
      renaming.set({
        ...state,
        busy: false,
        error: problemDetail(error),
      });
    }
  }

  const discoverView = (): JSX.Element => (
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
                if (mine) {
                  selectServer(mine.id);
                }
              }}
            />
          }
        >
          <Button
            label={uiText("discoverAdd")}
            size={control.sm}
            disabled={!host.can("mcp.add")}
            onPress={() => {
              editor.set({ draft: draftOfMarket(one) });
            }}
          />
        </If>
      )}
    />
  );

  const hasToolbar = (): boolean =>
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
            <If
              when={
                shown().length > 0 &&
                agents().length > 0 &&
                host.can("mcp.update")
              }
            >
              <If
                when={batch.picking()}
                else={
                  <Button
                    label={uiText("libraryPick")}
                    tone="ghost"
                    size={control.sm}
                    onPress={() => {
                      batch.picking.set(true);
                    }}
                  />
                }
              >
                <Button
                  label={uiText("done")}
                  tone="plain"
                  size={control.sm}
                  onPress={batch.endPicking}
                />
              </If>
            </If>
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
              onPress={() => {
                editor.set({ draft: emptyDraft() });
              }}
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
                    onChange={(value) => {
                      query.set(value);
                    }}
                  />
                </View>
              </If>
              <If when={agents().length > 1}>
                <AgentFilter
                  agents={agents()}
                  count={rowsOf}
                  value={() => whose()}
                  onChange={(id) => {
                    whose.set(id);
                  }}
                />
              </If>
            </>
          ) : undefined
        }
        subHeader={
          batch.picking() ? (
            <BatchShareBar
              picked={batch.picked().size}
              allShownPicked={batch.allShownPicked()}
              agents={agents()}
              busy={batch.busy()}
              disabled={!host.can("mcp.update")}
              onAll={batch.pickAll}
              onShare={(target, on) => void batchShare(target, on)}
            />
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
                <LibraryListGroup roving={roving}>
                  <Each of={fold.visible()} key={(one) => one.id}>
                    {(one): JSX.Element => (
                      <LibraryListRow
                        id={one().id}
                        testID={`mcp-row-${one().id}`}
                        title={one().name}
                        monoTitle
                        titleTone={onOf(one()) ? "ink" : "muted"}
                        titleBadge={
                          !onOf(one()) ? (
                            <StatusTagPill label={uiText("mcpOff")} />
                          ) : undefined
                        }
                        subtitle={lineOf(one())}
                        monoSubtitle
                        glyph={
                          one().transport === "stdio" ? "terminal" : "globe"
                        }
                        diffBadge={
                          (one().diffRuntimes?.length ?? 0) > 0 ? (
                            <DiffPill
                              testID={`mcp-diff-${one().id}`}
                              label={diffLabelOf(one().diffRuntimes!)}
                            />
                          ) : undefined
                        }
                        trailing={
                          onOf(one()) && serverHasProblem(one()) ? (
                            <ProblemPill label={uiText("mcpHasProblem")} />
                          ) : undefined
                        }
                        agents={agents()}
                        activeAgents={activeTargetsOf(one())}
                        shareOpen={openShareId() === one().id}
                        shareStateOf={(target) => shareStateOf(one(), target)}
                        shareDisabled={!host.can("mcp.update")}
                        shareTriggerTestID={`mcp-row-share-${one().id}`}
                        shareOptionTestID={(agentId) =>
                          `mcp-row-share-opt-${one().id}-${agentId}`
                        }
                        onShareOpenChange={(open) => {
                          if (!open && handoffShareId === one().id) {
                            handoffShareId = undefined;
                          }
                          openShareId.update((cur) =>
                            open
                              ? one().id
                              : cur === one().id
                                ? undefined
                                : cur,
                          );
                        }}
                        onShareToggle={(target, next) => {
                          toggleTargetOnServer(one(), target, next);
                        }}
                        onShareLocked={(target, kind) => {
                          notifyLocked(target, kind);
                        }}
                        picking={
                          batch.picking()
                            ? {
                                checked: batch.picked().has(one().id),
                                onToggle: () => {
                                  batch.toggle(one().id);
                                },
                              }
                            : undefined
                        }
                        selected={
                          detailMode() === "item" &&
                          (split()
                            ? activeServer()?.id === one().id
                            : selectedId() === one().id)
                        }
                        last={
                          one().id ===
                          fold.visible()[fold.visible().length - 1]?.id
                        }
                        narrow={!split()}
                        roving={roving}
                        onSelect={() => {
                          selectServer(one().id);
                        }}
                      />
                    )}
                  </Each>
                  <If when={fold.remaining() > 0}>
                    <LibraryFoldFooter
                      label={uiText("libraryShowMore", {
                        count: fold.remaining(),
                      })}
                      onPress={fold.showMore}
                    />
                  </If>
                  <If when={fold.canCollapse()}>
                    <LibraryFoldFooter
                      expanded
                      label={uiText("libraryShowLess")}
                      onPress={fold.showLess}
                    />
                  </If>
                </LibraryListGroup>
              </If>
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
                      primaryId={primaryId()}
                      runtimes={props.runtimes}
                      narrow={!split()}
                      canEdit={host.can("mcp.update")}
                      canRemove={
                        host.can("mcp.remove") && one().origin !== "native"
                      }
                      onWrite={async (body, patch, undo) => {
                        await writeServer(one().id, body, patch, undo);
                      }}
                      onLocked={notifyLocked}
                      onEdit={() => {
                        openEditor(one());
                      }}
                      onRename={() => {
                        renaming.set({
                          item: one(),
                          name: one().name,
                          busy: false,
                        });
                      }}
                      onRemove={() => {
                        removing.set(one());
                      }}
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
            valid={online() && state().name.trim() !== ""}
            selectAll
            error={online() ? state().error : uiText("reviewOffline")}
            onChange={(value) => {
              renaming.set({ ...state(), name: value, error: undefined });
            }}
            onSave={() => void saveRename()}
            onClose={() => {
              renaming.set(undefined);
            }}
          />
        )}
      </If>

      <If when={editor()}>
        {(opened) => (
          <ServerForm
            phone={phone()}
            agents={agents()}
            primaryId={primaryId()}
            taken={servers().map((one) => one.name)}
            start={opened().draft}
            existing={opened().existing}
            onSaved={(saved) => {
              if (saved[0]) {
                selectedId.set(saved[0].id);
                detailMode.set("item");
              }
            }}
            onClose={() => {
              editor.set(undefined);
            }}
            onRemove={
              opened().existing?.origin === "catalog"
                ? (): void => {
                    removing.set(opened().existing);
                  }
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
              removing.set(undefined);
              editor.set(undefined);
              handleRemoved(id);
              void host
                .call("mcp", "remove", { id })
                .catch((error: unknown) => {
                  notify({ title: problemDetail(error) });
                });
            }}
            onClose={() => {
              removing.set(undefined);
            }}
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
  primaryId?: string | undefined;
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  narrow: boolean;
  canEdit: boolean;
  canRemove: boolean;
  onWrite: (body: Change, patch: Pending, undo?: () => void) => Promise<void>;
  onLocked: (target: ChipAgent, kind?: "native" | "shared" | "diff") => void;
  onEdit: () => void;
  onRename: () => void;
  onRemove: () => void;
}): JSX.Element {
  const host = useHost();
  const { notify, current } = useLibraryEffects();
  const c = colors();
  const text = useText();
  const item = (): McpServerView => props.item;
  const isNativeOnly = (): boolean => item().origin === "native";
  const tools = signal<readonly McpToolView[] | undefined>();
  const loading = signal(false);
  const off = signal(new Set<string>(props.item.disabledTools));
  const reconnecting = signal(false);
  const pendingTools = signal(false);
  holdHostWhile(pendingTools);
  let toolTimer: ReturnType<typeof setTimeout> | undefined;

  const status = (): Status => statusOf(item());
  const signIn = (): boolean =>
    item().auth === "needs_login" || item().health?.state === "auth";
  const failed = (): boolean => {
    const health = item().health;
    return health !== null && health.state === "error";
  };

  effect(() => {
    const saved = item().disabledTools;
    if (toolTimer === undefined) {
      off.set(new Set(saved));
    }
  });

  // Load tools automatically for catalog servers when enabled and healthy/unchecked.
  effect(() => {
    const one = item();
    if (one.origin === "native") {
      return;
    }
    const state = one.health?.state;
    if (one.checking || !one.enabled) {
      return;
    }
    if (state !== "ok" && one.health !== null) {
      return;
    }
    if (untracked(() => loading() || tools() !== undefined)) {
      return;
    }
    untracked(() => void loadTools());
  });

  async function loadTools(): Promise<void> {
    if (isNativeOnly()) {
      return;
    }
    loading.set(true);
    try {
      const result = await host.call("mcp", "tools", { id: item().id });
      tools.set(result.tools);
    } catch (error) {
      notify({ title: problemDetail(error) });
    } finally {
      loading.set(false);
    }
  }

  async function reconnect(): Promise<void> {
    if (isNativeOnly()) {
      return;
    }
    reconnecting.set(true);
    tools.set(undefined);
    try {
      const result = await host.call("mcp", "reconnect", { id: item().id });
      if (current() && result.health?.state === "ok") {
        await loadTools();
      }
    } catch (error) {
      notify({ title: problemDetail(error) });
    } finally {
      reconnecting.set(false);
    }
  }

  const switchTool = (name: string, value: boolean): void => {
    const next = new Set(off());
    if (value) {
      next.delete(name);
    } else {
      next.add(name);
    }
    off.set(next);
    clearTimeout(toolTimer);
    pendingTools.set(true);
    toolTimer = setTimeout(() => {
      pendingTools.set(false);
      toolTimer = undefined;
      void props.onWrite({ disabledTools: [...off()] }, {}, () => {
        off.set(new Set(item().disabledTools));
      });
    }, TOOLS_MS);
  };
  cleanup(() => {
    clearTimeout(toolTimer);
  });

  const isLocalTarget = (target: ChipAgent | undefined): boolean => {
    if (target === undefined || target.id.startsWith("runtime:")) {
      return true;
    }
    const person = host.agent(target.id);
    if (person === undefined) {
      return true;
    }
    return (
      person.machineId === null ||
      person.machineId === undefined ||
      props.primaryId === undefined ||
      person.machineId === props.primaryId
    );
  };

  const isTargetActive = (target: ChipAgent): boolean => {
    const local = isLocalTarget(target);
    const rt = runtimeOfTarget(target, host.agent);
    if (local && nativeOriginFor(item(), rt) !== undefined) {
      return true;
    }
    if (local && runtimeDiffFor(item(), rt) !== undefined) {
      return false;
    }
    return assignedTo(target, props.ticked);
  };

  const enabledCount = (): number =>
    props.targets.filter((target) => isTargetActive(target)).length;

  const isRuntimeMode = (): boolean =>
    props.targets.some((one) => one.id.startsWith("runtime:")) ||
    host.can("agents.library");

  const enabledSummary = (): string => {
    const count = enabledCount();
    if (count === 0) {
      return uiText("mcpUnenabled");
    }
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
    if (!props.on) {
      return c().faint;
    }
    if (status().tone === "red") {
      return c().red;
    }
    if (status().tone === "warning") {
      return c().warning;
    }
    return enabledCount() > 0 ? c().green : c().faint;
  };

  const editableTargets = (): ChipAgent[] =>
    props.targets.filter((target) => {
      if (!isLocalTarget(target)) {
        return true;
      }
      const rt = runtimeOfTarget(target, host.agent);
      return (
        nativeOriginFor(item(), rt) === undefined &&
        runtimeDiffFor(item(), rt) === undefined
      );
    });

  const everyone = (): boolean => {
    const able = editableTargets();
    return able.length > 0 && able.every((target) => isTargetActive(target));
  };

  const toggleTarget = (target: ChipAgent, checked: boolean): void => {
    if (!props.canEdit) {
      return;
    }
    const local = isLocalTarget(target);
    const rt = runtimeOfTarget(target, host.agent);
    if (local && !checked && nativeOriginFor(item(), rt) !== undefined) {
      props.onLocked(target, "native");
      return;
    }
    if (local && runtimeDiffFor(item(), rt) !== undefined) {
      props.onLocked(target, "diff");
      return;
    }
    const next = checked
      ? assignedTo(target, props.ticked)
        ? [...props.ticked]
        : [...props.ticked, target.id]
      : withoutTarget(target, props.ticked);
    void props.onWrite({ agents: next }, { agents: next });
  };

  const toggleAll = (): void => {
    if (!props.canEdit) {
      return;
    }
    // Preserve hidden/uninstalled targets, differing-config runtimes, and native owners.
    const managed = props.targets.filter((t) => {
      if (!isLocalTarget(t)) {
        return true;
      }
      const rt = runtimeOfTarget(t, host.agent);
      return runtimeDiffFor(item(), rt) === undefined;
    });
    const preserved = preservedTargets(managed, props.ticked);
    const nativeTargets = managed
      .filter((t) => {
        if (!isLocalTarget(t)) {
          return false;
        }
        const rt = runtimeOfTarget(t, host.agent);
        return nativeOriginFor(item(), rt) !== undefined;
      })
      .map((t) => t.id);
    const next = everyone()
      ? [...preserved, ...nativeTargets]
      : [
          ...preserved,
          ...nativeTargets,
          ...editableTargets().map((one) => one.id),
        ];
    void props.onWrite({ agents: next }, { agents: next });
  };

  interface AgentEntry {
    key: string;
    faceId: string;
    name: string;
    tags: StatusTag[];
    detail: string;
    monoDetail: boolean;
    checked: boolean;
    disabled: boolean;
    nativeOwned: boolean;
    target?: ChipAgent | undefined;
  }

  const agentEntries = (): AgentEntry[] => {
    const syncedSet = new Set(item().syncedRuntimes ?? []);
    const errors = item().syncErrors ?? {};

    const buildEntry = (
      key: string,
      name: string,
      rtId: string | undefined,
      target: ChipAgent | undefined,
      rtInfo?: AgentRuntimeInfo,
    ): AgentEntry => {
      const local = isLocalTarget(target);
      const nativeOrigin = local ? nativeOriginFor(item(), rtId) : undefined;
      const diffOrigin = local ? runtimeDiffFor(item(), rtId) : undefined;
      const isSynced = local && rtId !== undefined && syncedSet.has(rtId);
      const syncErr = local && rtId !== undefined ? errors[rtId] : undefined;
      const checked =
        nativeOrigin !== undefined ||
        (diffOrigin === undefined &&
          assignedTo(target ?? { id: key, name }, props.ticked));
      const tags: StatusTag[] = [];
      if (rtInfo !== undefined) {
        const reason = runtimeReason(rtInfo);
        if (reason !== undefined) {
          tags.push({
            label: uiText(reasonText[reason]),
            tone:
              reason === "timeout" || reason === "failed"
                ? "red"
                : reason === "unauthenticated"
                  ? "warning"
                  : "neutral",
          });
        }
      }
      if (nativeOrigin !== undefined) {
        tags.push({ label: uiText("mcpNativeSource") });
      } else if (diffOrigin !== undefined) {
        tags.push({ label: uiText("mcpDiffTag"), tone: "warning" });
      } else if (syncErr !== undefined) {
        tags.push({ label: uiText("mcpSyncFailed"), tone: "red" });
      } else if (isSynced) {
        tags.push({ label: uiText("mcpSynced") });
      }

      let detail: string;
      let monoDetail = false;
      if (syncErr !== undefined) {
        detail = syncErr;
      } else if (nativeOrigin !== undefined) {
        detail = uiText("mcpOwnConfigAt", { file: nativeOrigin.file });
        monoDetail = true;
      } else if (diffOrigin !== undefined) {
        detail = uiText("mcpDiffOwnConfigAt", { file: diffOrigin.file });
        monoDetail = true;
      } else if (isSynced) {
        detail = uiText("mcpSyncedConfig");
      } else if (checked) {
        detail = item().direct
          ? uiText("mcpDirectSession")
          : uiText("mcpSharedRouter");
      } else if (
        target === undefined &&
        rtInfo?.detail !== undefined &&
        rtInfo?.detail !== ""
      ) {
        detail = rtInfo.detail;
      } else {
        detail = uiText("mcpUnenabled");
      }

      if (rtInfo === undefined && !key.startsWith("runtime:")) {
        const person = host.agent(key);
        if (person) {
          detail = `${runtimeName(person.runtime)} · ${detail}`;
          monoDetail = false;
        }
      }

      return {
        key,
        faceId: key,
        name,
        tags,
        detail,
        monoDetail,
        checked,
        disabled:
          !props.canEdit ||
          target === undefined ||
          nativeOrigin !== undefined ||
          diffOrigin !== undefined,
        nativeOwned: nativeOrigin !== undefined,
        target,
      };
    };

    if (props.runtimes !== undefined) {
      const targetById = new Map(props.targets.map((t) => [t.id, t]));
      return props.runtimes.filter(isInstalledRuntime).map((rt) => {
        const key = `runtime:${rt.id}`;
        return buildEntry(key, rt.label, rt.id, targetById.get(key), rt);
      });
    }
    return props.targets.map((target) => {
      const rt = runtimeOfTarget(target, host.agent);
      return buildEntry(target.id, target.name, rt, target);
    });
  };

  return (
    <View style={{ gap: space[8] }}>
      <LibraryDetailHeader
        glyph={item().transport === "stdio" ? "terminal" : "globe"}
        title={item().name}
        badges={
          <>
            <If when={isNativeOnly()}>
              <StatusTagPill label={uiText("mcpNativeSource")} />
            </If>
            <If when={(item().diffRuntimes?.length ?? 0) > 0}>
              <DiffPill label={diffLabelOf(item().diffRuntimes!)} />
            </If>
          </>
        }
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
            <If when={props.on && !isNativeOnly()}>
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
            <If when={!isNativeOnly()}>
              <ToggleSwitch
                testID={`mcp-enable-${item().id}`}
                label={uiText("mcpEnabled")}
                checked={props.on}
                disabled={!props.canEdit}
                onChange={(value) =>
                  void props.onWrite({ enabled: value }, { enabled: value })
                }
              />
            </If>
            <Button
              label={uiText("mcpRename")}
              icon="pencil"
              size={control.md}
              disabled={!props.canEdit}
              onPress={props.onRename}
            />
            <If when={props.canRemove}>
              <Button
                label={uiText("mcpRemoveEllipsis")}
                icon="trash"
                size={control.md}
                onPress={props.onRemove}
              />
            </If>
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
        <If when={(item().nativeRuntimes?.length ?? 0) > 0}>
          <DefinitionRow
            label={uiText("mcpNativeOriginLabel")}
            stack={props.narrow}
          >
            <View style={{ gap: space[4], paddingTop: space[2] }}>
              <Each
                of={item().nativeRuntimes ?? []}
                key={(origin) => `${origin.runtime}:${origin.file}`}
              >
                {(origin) => (
                  <View style={{ gap: space[1] }}>
                    <Label variant="small" weight={weight.medium}>
                      {runtimeName(origin().runtime)}
                    </Label>
                    <Selectable>
                      <Label variant="caption" mono tone="muted">
                        {origin().file}
                      </Label>
                    </Selectable>
                  </View>
                )}
              </Each>
            </View>
          </DefinitionRow>
        </If>
      </SettingGroup>

      {/* Differing same-name native configs in other runtimes */}
      <If when={(item().diffRuntimes?.length ?? 0) > 0}>
        <SettingGroup title={uiText("mcpDiffDetailHeading")}>
          <SettingCell
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[8],
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText("mcpDiffDetailNote")}
            </Label>
          </SettingCell>
          <Each
            of={item().diffRuntimes ?? []}
            key={(diff) => `${diff.runtime}:${diff.file}`}
          >
            {(diff) => (
              <SettingCell
                testID={`mcp-diff-detail-${diff().runtime}`}
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                  gap: space[4],
                }}
              >
                <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                  <Label variant="small" weight={weight.medium}>
                    {runtimeName(diff().runtime)}
                  </Label>
                  <StatusTagPill label={transportLabel(diff().transport)} />
                  <StatusTagPill label={uiText("mcpDiffTag")} tone="warning" />
                </View>
                <Selectable>
                  <Label variant="caption" mono tone="muted">
                    {diff().file}
                  </Label>
                </Selectable>
                <If when={diffLineOf(diff()) !== ""}>
                  <Selectable>
                    <Label variant="caption" mono tone="mutedInk">
                      {diffLineOf(diff())}
                    </Label>
                  </Selectable>
                </If>
                <If when={diff().envNames.length > 0}>
                  <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                    <Label variant="caption" tone="muted">
                      {uiText("mcpEnv")}
                    </Label>
                    <Label variant="caption" mono tone="mutedInk">
                      {diff().envNames.join(", ")}
                    </Label>
                  </View>
                </If>
                <If when={diff().headerNames.length > 0}>
                  <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                    <Label variant="caption" tone="muted">
                      {uiText("mcpHeaders")}
                    </Label>
                    <Label variant="caption" mono tone="mutedInk">
                      {diff().headerNames.join(", ")}
                    </Label>
                  </View>
                </If>
              </SettingCell>
            )}
          </Each>
        </SettingGroup>
      </If>

      {/* Agents / Runtimes */}
      <If when={agentEntries().length > 0}>
        <SettingGroup
          title={text(isRuntimeMode() ? "runtimes" : "agents")}
          actions={
            editableTargets().length > 0 && props.targets.length > 1 ? (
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
                monoDetail={entry().monoDetail}
                checked={entry().checked}
                disabled={entry().disabled}
                testID={`mcp-chip-${item().id}-${entry().key}`}
                onToggle={(checked) => {
                  const target = entry().target;
                  if (target) {
                    toggleTarget(target, checked);
                  }
                }}
              />
            )}
          </Each>
          <If when={(item().nativeRuntimes?.length ?? 0) > 0}>
            <SettingCell
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[8],
              }}
            >
              <Label variant="caption" tone="muted">
                {uiText("mcpNativeRemoveHint")}
              </Label>
            </SettingCell>
          </If>
        </SettingGroup>
      </If>

      {/* Tools */}
      <SettingGroup
        title={uiText("mcpTools")}
        actions={
          props.on && !isNativeOnly() ? (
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
        <If when={isNativeOnly()}>
          <SettingCell style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("mcpToolsNeedSave")}
            </Label>
          </SettingCell>
        </If>
        <If when={!isNativeOnly() && !props.on}>
          <SettingCell style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("mcpOffHint")}
            </Label>
          </SettingCell>
        </If>
        <If when={!isNativeOnly() && props.on && item().checking}>
          <SettingCell style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("mcpAsking")}
            </Label>
          </SettingCell>
        </If>
        <If
          when={
            !isNativeOnly() &&
            props.on &&
            !item().checking &&
            item().health?.state === "ok"
          }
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
                        onChange={(value) => {
                          switchTool(tool().name, value);
                        }}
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
            !isNativeOnly() &&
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
 * The runtimes' configuration files that exist on disk and could not be read to the end.
 */
function UnreadFiles(props: { files: readonly McpUnreadFile[] }): JSX.Element {
  const c = colors();
  const files = (): readonly McpUnreadFile[] => props.files;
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
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                gap: space[2],
                borderBottomWidth:
                  files()[files().length - 1]?.file === one().file ? 0 : 1,
                borderColor: c().border,
              }}
            >
              <Label variant="small" weight={weight.medium} lines={1}>
                {runtimeName(one().runtime)}
              </Label>
              <Selectable>
                <Label variant="caption" mono tone="muted" lines={1}>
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
