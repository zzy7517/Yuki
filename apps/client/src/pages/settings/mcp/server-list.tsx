import { createFoundSelection } from "../library/found-selection";
import type {
  McpArgs,
  McpFoundView,
  McpMarketView,
  McpServerView,
  McpToolView,
} from "@eta/client-contracts";
import type { Layout } from "../../../components";
import { cleanup, effect, signal, untracked, View } from "nsh";
import { SmoothScroll } from "../../../components/smooth-scroll";
import { colors, focusRing, grow, Header, row } from "../../../components";
import type { light } from "../../../components/theme";
import { StatusDot } from "../../../components/status-dot";
import { EmptyState } from "../../../components/empty-state";
import { canHover, touchScreen } from "../../../components/menu";
import { showToast } from "../../../components/toast";
import {
  control,
  icon,
  radius,
  space,
  weight,
} from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { runtimeName } from "../../../services/machine-refusal";
import {
  Button,
  Card,
  CheckControl,
  ConfirmDialog,
  Label,
  SearchField,
  ToggleSwitch,
} from "../../../ui";
import { createPressable } from "../../../ui/behaviors";
import { AgentChips, assignedTo, type ChipAgent } from "../library/agent-chips";
import { Discover, type DiscoverItem } from "../library/discover";
import {
  AgentFaces,
  AgentFilter,
  BringInMenu,
  PickBar,
} from "../library/found";
import { emptyStyle, LetterBox, LibraryGlyph, SectionHeader } from "../section";
import { detailOf, statusOf, type Status } from "./health";
import {
  draftOf,
  draftOfMarket,
  emptyDraft,
  lineOf,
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

/** How wide the list's search is at least; on a phone it fills what is left of its row. */
const searchWidth = 200;

/** Past this many servers the list can be searched. */
const SEARCH_AT = 8;

/** How long the tools' switches wait for the rest pressed with them, to be sent together. */
const TOOLS_MS = 300;

/**
 * Settings › MCP servers: the host's catalog as one library (docs/DESIGN.md §17).
 *
 * A row is a server: whether it answers and how many tools it has (its status opens the list of
 * them, each with a switch), what starts it, and the agents it is given to, ticked on the row.
 * Under the list are the servers the runtimes keep for themselves in their own files, to be
 * brought in: who gets it is chosen as it is, and several can be picked to come in together.
 * The page can show one agent's rows. Then what the MCP Registry lists, to be added. Nothing of
 * a value, a header or a token is shown.
 */
export function McpSettings(props: {
  picker?: import("nsh").JSX.Element | undefined;
  targets?: import("../skills/library").LibraryTarget[] | undefined;
  layout: Layout;
  onBack: () => void;
}) {
  const host = useHost();
  const text = useText();
  follow(() => (host.can("mcp.add") ? "mcp" : undefined));
  follow(() => "agents");
  const phone = () => props.layout === "phone";
  const servers = () => host.list<McpServerView>("mcp");
  const agents = () => props.targets ?? host.people();
  const load = useLoadState({ targets: () => ["mcp"] });
  const query = signal("");
  const editor = signal<{ draft: Draft; existing?: McpServerView } | undefined>(
    undefined,
  );
  const removing = signal<McpServerView | undefined>(undefined);

  const search = () => query().trim().toLowerCase();
  const matches = (one: McpServerView): boolean =>
    [one.name, lineOf(one), one.about ?? ""]
      .join("\n")
      .toLowerCase()
      .includes(search());

  // Each server that is on and given to an agent is asked for its tools once since it was
  // last written, and again when a check that did not go well falls due. The host keeps what
  // was found; this only asks.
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

  // What the runtimes have of their own: asked again whenever the catalog is written to, as
  // what is found is what the catalog does not have.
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

  // Whose rows are shown: every agent's, or one agent's — the servers ticked for it, and the
  // ones it already has of their own. Searched and chosen at once.
  const whose = signal<string | undefined>(undefined);
  const theirs = (ids: readonly string[]): boolean =>
    whose() === undefined ||
    assignedTo(
      agents().find((target) => target.id === whose()),
      ids,
    );
  const shown = () =>
    servers().filter((one) => matches(one) && theirs(one.agents));
  const foundShown = () => found().filter((one) => theirs(one.has));
  // An agent that is no more is no longer the one whose rows are shown.
  effect(() => {
    const ids = agents().map((one) => one.id);
    const id = untracked(() => whose());
    if (id !== undefined && !ids.includes(id)) whose.set(undefined);
  });
  /** How many servers the list is headed with: every one, or the agent's; whatever is searched. */
  const whoseOf = (): number =>
    servers().filter((one) => theirs(one.agents)).length;
  /** How many rows are an agent's: the servers ticked for it, and the ones it already has. */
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
  /** The one line of the list when nothing is shown: the search's doing, or the agent's. */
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
    // An agent the page does not know is not named; none named, none is said to have it.
    const who = names(given);
    showToast({
      title:
        who === ""
          ? uiText("libraryBrought", { name })
          : uiText("libraryBroughtFor", { name, agents: who }),
    });
  };
  // Asked for no agents in particular, the host gives it to every agent whose runtime does not
  // already have it of its own.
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
  /** Brought in for the agents chosen in its menu; what it was given to is said. */
  const bring = async (one: McpFoundView, given?: string[]): Promise<void> => {
    try {
      const { server } = await importOne(one, given);
      said(server.name, given ?? server.agents);
    } catch (error: unknown) {
      showToast({ title: problemDetail(error) });
    }
  };
  // Several as the host would have them: each that could not be is said, the rest as one.
  const bringMany = async (ones: readonly McpFoundView[]): Promise<void> => {
    const taken = await Promise.allSettled(ones.map((one) => importOne(one)));
    for (const one of taken)
      if (one.status === "rejected")
        showToast({ title: problemDetail(one.reason) });
    const count = taken.filter((one) => one.status === "fulfilled").length;
    if (count > 0)
      showToast({ title: uiText("libraryBroughtSome", { count }) });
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

  // Discover: the host's own few, and the Registry for whatever is searched.
  const featured = signal<readonly MarketCard[]>([]);
  const find = (words: string): Promise<readonly MarketCard[]> =>
    host
      .call("mcp", "market", words === "" ? {} : { query: words })
      .then((result) => {
        const cards = result.servers.map(cardOf);
        if (words === "") featured.set(cards);
        // The Registry's part is missing: the search says so; the host's few stay.
        else if (result.error !== null) throw new Error(result.error);
        return cards;
      });
  effect(() => {
    if (host.can("mcp.market"))
      untracked(() => void find("").catch(() => undefined));
  });
  const added = (one: MarketCard): boolean =>
    one.have !== null || servers().some((mine) => mine.name === one.name);
  const open = (one: McpServerView): void =>
    editor.set({ draft: draftOf(one), existing: one });
  /** The list's search, and whose rows are shown: in the header, or under it on a phone. */
  const Tools = () => (
    <>
      <If when={agents().length > 1}>
        <AgentFilter
          agents={agents()}
          count={rowsOf}
          value={() => whose()}
          onChange={(id) => whose.set(id)}
        />
      </If>
      <If when={servers().length > SEARCH_AT}>
        <View style={{ flexBasis: searchWidth, flexGrow: 1, minWidth: 0 }}>
          <SearchField
            compact
            label={uiText("mcpSearchServers")}
            value={query()}
            onChange={(value) => query.set(value)}
          />
        </View>
      </If>
    </>
  );

  return (
    <View style={grow}>
      <If when={phone() || !props.targets}>
        <Header
          title={text("mcpServers")}
          onBack={phone() ? props.onBack : undefined}
        >
          {props.picker}
        </Header>
      </If>
      <SmoothScroll style={grow}>
        <View style={{ paddingBottom: space[24] }}>
          <SectionHeader
            title={
              props.targets && !phone()
                ? text("mcpServers")
                : uiText("mcpInLibrary")
            }
            count={whoseOf() || undefined}
            description={uiText(
              host.can("agents.library")
                ? "mcpServersHintRuntime"
                : "mcpServersHint",
            )}
            phone={phone()}
          >
            <If when={!phone()}>
              <Tools />
            </If>
            <Button
              label={uiText("mcpAdd")}
              tone="primary"
              icon="plus"
              size={control.md}
              disabled={!host.can("mcp.add")}
              onPress={() => editor.set({ draft: emptyDraft() })}
            />
          </SectionHeader>
          {/* A phone's header has no room for them beside its button: a row of their own under it. */}
          <If
            when={
              phone() && (agents().length > 1 || servers().length > SEARCH_AT)
            }
          >
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                alignItems: "center",
                gap: space[8],
                paddingHorizontal: space[16],
                paddingTop: space[8],
              }}
            >
              <Tools />
            </View>
          </If>
          <If
            when={servers().length > 0}
            else={
              <View style={emptyStyle}>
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
            <View
              style={{ paddingHorizontal: space[16], paddingTop: space[8] }}
            >
              <Card>
                <Each of={shown()} key={(one) => one.id}>
                  {(one) => (
                    <ServerRow
                      targets={agents()}
                      item={one()}
                      last={shown()[shown().length - 1]?.id === one().id}
                      canEdit={host.can("mcp.update")}
                      onEdit={open}
                    />
                  )}
                </Each>
                <If when={shown().length === 0}>
                  <View style={{ padding: space[16] }}>
                    <Label variant="small" tone="muted">
                      {nothing()}
                    </Label>
                  </View>
                </If>
              </Card>
            </View>
          </If>
          <If when={foundShown().length > 0}>
            <View style={{ paddingTop: space[16] }}>
              <SectionHeader
                title={uiText(
                  host.can("agents.library")
                    ? "mcpInAgentsRuntime"
                    : "mcpInAgents",
                )}
                count={foundShown().length}
                description={uiText(
                  host.can("agents.library")
                    ? "mcpInAgentsHintRuntime"
                    : "mcpInAgentsHint",
                )}
                phone={phone()}
              >
                <If
                  when={picking()}
                  else={
                    <>
                      {/* Nobody to bring anything in for: nothing to pick. */}
                      <If when={host.can("mcp.import")}>
                        <Button
                          label={uiText("libraryPick")}
                          size={control.md}
                          onPress={() => picking.set(true)}
                        />
                      </If>
                      <Button
                        label={uiText("mcpBringAll")}
                        size={control.md}
                        disabled={!host.can("mcp.import")}
                        onPress={() => void bringMany(foundShown())}
                      />
                    </>
                  }
                >
                  <Button
                    label={uiText("done")}
                    size={control.md}
                    onPress={endPicking}
                  />
                </If>
              </SectionHeader>
              <View
                style={{ paddingHorizontal: space[16], paddingTop: space[8] }}
              >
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
            </View>
          </If>
          <If when={unread().length > 0 ? unread() : undefined}>
            {(files) => <UnreadFiles files={files()} />}
          </If>
          <If when={host.can("mcp.market")}>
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
                      disabled={!host.can("mcp.update")}
                      onPress={() => {
                        const mine = servers().find(
                          (it) => it.name === one.name,
                        );
                        if (mine) open(mine);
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
          </If>
        </View>
      </SmoothScroll>
      <If when={editor()}>
        {(opened) => (
          <ServerForm
            phone={phone()}
            agents={agents()}
            taken={servers().map((one) => one.name)}
            start={opened().draft}
            existing={opened().existing}
            onClose={() => editor.set(undefined)}
            // The editor stays under the question, with what was typed in it: said no to, it is
            // where the user is again.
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
              removing.set(undefined);
              editor.set(undefined);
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

/** A tick or a switch pressed on a row, shown at once and kept until the list says the same. */
interface Pending {
  agents?: string[];
  enabled?: boolean;
}

/** What is sent to the host about a server, less which one. */
type Change = Omit<McpArgs["update"], "id">;

/**
 * One server: its name (the editor), its status (the list of its tools, and why not where it
 * could not be asked), its switch, what starts it, and the agents it is given to. The panel its
 * status opens lists each tool with a switch.
 */
function ServerRow(props: {
  targets: readonly ChipAgent[];
  item: McpServerView;
  last: boolean;
  canEdit: boolean;
  onEdit: (one: McpServerView) => void;
}) {
  const host = useHost();
  const c = colors();
  const item = () => props.item;
  const open = signal(false);
  const tools = signal<readonly McpToolView[] | undefined>(undefined);
  const loading = signal(false);
  /** Tool names switched off since the list was read, sent together after a moment. */
  const off = signal(new Set<string>());
  const pending = signal<Pending>({});
  const reconnecting = signal(false);
  let toolTimer: ReturnType<typeof setTimeout> | undefined;

  const on = () => pending().enabled ?? item().enabled;
  const ticked = () => pending().agents ?? item().agents;
  const status = () => statusOf(item());
  /** It asks for a sign-in and nobody has signed in. */
  const signIn = () =>
    item().auth === "needs_login" || item().health?.state === "auth";

  const write = async (body: Change, undo: () => void): Promise<void> => {
    try {
      await host.call("mcp", "update", { ...body, id: item().id });
    } catch (error) {
      // What was pressed is taken back: the list still says what is saved.
      pending.set({});
      undo();
      showToast({ title: problemDetail(error) });
    }
  };

  // The list says what was pressed: it is no longer only what was pressed.
  effect(() => {
    const wait = pending();
    if (Object.keys(wait).length === 0) return;
    const now = item();
    const same = (a: string[], b: string[]): boolean =>
      a.length === b.length && a.every((id) => b.includes(id));
    if (
      (wait.agents === undefined || same(wait.agents, now.agents)) &&
      (wait.enabled === undefined || wait.enabled === now.enabled)
    )
      untracked(() => pending.set({}));
  });

  // The tools that are off are the saved ones, unless a switch was just pressed.
  effect(() => {
    const saved = item().disabledTools;
    if (toolTimer === undefined) off.set(new Set(saved));
  });

  // Opened on a server that answers, its tools are read; opened on one not asked yet, it is
  // asked (reading its tools asks).
  effect(() => {
    const one = item();
    const state = one.health?.state;
    if (!open() || one.checking || !one.enabled) return;
    if (state !== "ok" && one.health !== null) return;
    if (untracked(() => loading())) return;
    untracked(() => void load());
  });

  async function load(): Promise<void> {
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

  /** The server is started again and asked for its tools again. */
  async function reconnect(): Promise<void> {
    reconnecting.set(true);
    tools.set(undefined);
    try {
      await host.call("mcp", "reconnect", { id: item().id });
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
      void write({ disabledTools: [...off()] }, () =>
        off.set(new Set(item().disabledTools)),
      );
    }, TOOLS_MS);
  };
  cleanup(() => clearTimeout(toolTimer));

  const name = createPressable({
    label: () => uiText("mcpEdit", { name: item().name }),
    disabled: () => !props.canEdit,
    focusRingKind: "inset",
    onPress: () => props.onEdit(item()),
  });
  const under = space[24] + space[12] + space[8];
  const failed = (): boolean => {
    const health = item().health;
    return health !== null && health.state !== "ok";
  };
  return (
    <View
      style={{
        borderBottomWidth: props.last ? 0 : 1,
        borderColor: c().border,
      }}
    >
      <View
        hoverStyle={canHover ? { backgroundColor: c().selected } : undefined}
        style={{
          flexDirection:
            props.targets.some((one) => one.id.startsWith("runtime:")) &&
            !touchScreen
              ? "row"
              : "column",
          alignItems: "stretch",
        }}
      >
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <View
            style={{
              ...row,
              gap: space[8],
              paddingHorizontal: space[12],
              paddingTop: space[8],
            }}
          >
            <If
              when={host.can("agents.library")}
              else={<LetterBox name={item().name} />}
            >
              <LibraryGlyph
                kind={item().transport === "stdio" ? "terminal" : "globe"}
              />
            </If>
            <View
              role="button"
              accessibilityLabel={uiText("mcpEdit", { name: item().name })}
              accessibilityState={name.accessibilityState()}
              onMouseEnter={name.onMouseEnter}
              onMouseLeave={name.onMouseLeave}
              onPress={name.press}
              hoverStyle={name.hoverStyle()}
              focusVisibleStyle={name.focusVisibleStyle()}
              hitSlop={space[4]}
              style={{
                flexShrink: 1,
                minWidth: 0,
                paddingHorizontal: space[4],
                marginHorizontal: -space[4],
              }}
            >
              <Label
                mono={host.can("agents.library")}
                weight={weight.medium}
                lines={1}
              >
                {item().name}
              </Label>
            </View>
            <StatusPill
              status={status()}
              expanded={open()}
              onPress={() => open.set(!open())}
            />
            <ToggleSwitch
              label={uiText("mcpEnabled")}
              checked={on()}
              compact
              disabled={!props.canEdit}
              onChange={(value) => {
                pending.set({ ...pending(), enabled: value });
                void write({ enabled: value }, () => undefined);
              }}
            />
          </View>
          <View
            style={{
              paddingLeft: under,
              paddingRight: space[12],
              paddingBottom: space[8],
              gap: space[4],
            }}
          >
            <If when={item().about !== null}>
              <Label variant="small" tone="mutedInk" lines={1}>
                {item().about ?? ""}
              </Label>
            </If>
            <Label variant="small" mono tone="muted" lines={1}>
              {lineOf(item())}
            </Label>
          </View>
        </View>
        <If when={props.targets.length > 0}>
          <View
            style={{
              justifyContent: "center",
              paddingLeft: space[8],
              paddingRight: space[12],
              paddingVertical: space[4],
            }}
          >
            <AgentChips
              agents={props.targets}
              compact={props.targets.some((one) =>
                one.id.startsWith("runtime:"),
              )}
              ticked={ticked()}
              disabled={!props.canEdit}
              all
              id={(agent) => `mcp-chip-${item().id}-${agent}`}
              onChange={(next) => {
                pending.set({ ...pending(), agents: next });
                void write({ agents: next }, () => undefined);
              }}
            />
          </View>
        </If>
      </View>
      <If when={open()}>
        <View
          style={{
            paddingLeft: under,
            paddingRight: space[12],
            paddingBottom: space[8],
            paddingTop: space[4],
            gap: space[8],
          }}
        >
          <If when={failed()}>
            <Label
              variant="small"
              mono
              tone={signIn() ? "mutedInk" : "red"}
              lines={6}
            >
              {detailOf(item()) ?? ""}
            </Label>
          </If>
          <If when={signIn()}>
            <SignInBox id={item().id} />
          </If>
          <If when={status().tone === "red"}>
            <View>
              <Button
                label={uiText("retryNow")}
                icon="refresh"
                size={control.sm}
                busy={reconnecting()}
                onPress={() => void reconnect()}
              />
            </View>
          </If>
          <If when={item().checking}>
            <Label variant="small" tone="muted">
              {uiText("mcpAsking")}
            </Label>
          </If>
          <If when={!item().enabled}>
            <Label variant="small" tone="muted">
              {uiText("mcpOffHint")}
            </Label>
          </If>
          <If when={item().health?.state === "ok"}>
            <View style={{ gap: space[4] }}>
              <Label variant="small" tone="muted" lines={1}>
                {detailOf(item()) ?? ""}
              </Label>
              <If
                when={tools()}
                else={
                  <Label variant="small" tone="muted">
                    {uiText("loadingMcpTools")}
                  </Label>
                }
              >
                {(list) => (
                  <If
                    when={list().length > 0}
                    else={
                      <Label variant="small" tone="muted">
                        {uiText("mcpNoTools")}
                      </Label>
                    }
                  >
                    <Each of={[...list()]} key={(tool) => tool.name}>
                      {(tool) => (
                        <View
                          style={{
                            ...row,
                            alignItems: "flex-start",
                            gap: space[8],
                            paddingVertical: space[4],
                          }}
                        >
                          <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                            <Label variant="small" mono lines={1}>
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
                        </View>
                      )}
                    </Each>
                  </If>
                )}
              </If>
            </View>
          </If>
          <If when={item().health?.state === "ok"}>
            <Button
              label={uiText("mcpReload")}
              icon="refresh"
              size={control.sm}
              busy={reconnecting()}
              onPress={() => void reconnect()}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

/** The server's state on its row, as a pill that says one thing and opens the rest. */
function StatusPill(props: {
  status: Status;
  expanded: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const press = createPressable({
    label: () => props.status.label,
    expanded: () => props.expanded,
    hoverBackground: () => c().border,
    onPress: props.onPress,
  });
  const fill = () =>
    props.status.tone === "ok"
      ? c().greenFill
      : props.status.tone === "warning"
        ? c().warningFill
        : props.status.tone === "red"
          ? c().redFill
          : c().selected;
  /** The words' colour, as the palette names it. */
  const ink = (): keyof typeof light =>
    props.status.tone === "ok"
      ? "green"
      : props.status.tone === "warning"
        ? "warningInk"
        : props.status.tone === "red"
          ? "red"
          : "mutedInk";
  /** Its dot, where it has one: a state that says something, or one under way. */
  const dot = (): string | undefined =>
    props.status.busy
      ? c().muted
      : props.status.tone === "ok"
        ? c().green
        : props.status.tone === "warning"
          ? c().warning
          : props.status.tone === "red"
            ? c().red
            : undefined;
  return (
    <View
      role="button"
      accessibilityLabel={props.status.label}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...row,
        gap: space[4],
        height: control.sm,
        paddingLeft: space[8],
        paddingRight: space[8],
        borderRadius: radius.pill,
        backgroundColor: fill(),
        flexShrink: 1,
        cursor: "pointer",
        ...(canHover ? press.fade() : {}),
      }}
    >
      <If when={dot()}>
        {(color) => (
          <StatusDot
            color={color()}
            running={props.status.busy}
            failed={props.status.tone === "red"}
          />
        )}
      </If>
      <Label variant="small" tone={ink()} lines={1}>
        {props.status.label}
      </Label>
    </View>
  );
}

/**
 * A server one of the runtimes has in its own file, to be brought into the catalog. Its row
 * says which agents already have it, as faces; "Bring in" opens the menu of the agents, where
 * who gets it is chosen. While some rows are picked, its box stands for it instead.
 */
function FoundRow(props: {
  item: McpFoundView;
  agents: readonly ChipAgent[];
  /** While some of the found rows are picked: whether this one is, and what its box does. */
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
  /** Those that do not already have it: the ones the host gives it to unasked. */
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
          // The box is as wide as the leading box, so nothing moves; a finger's is bigger
          // still, over the box's edges.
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
        <Label variant="small" tone="muted" lines={1}>
          {uiText("mcpFoundIn", { agents: from() })}
        </Label>
        <Label variant="small" mono tone="muted" lines={1}>
          {line()}
        </Label>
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
          // An agent already has it through its own runtime, which keeps a file it was found in.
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
        paddingHorizontal: space[16],
        paddingTop: space[16],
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
              <Label
                variant="small"
                mono
                tone="muted"
                lines={2}
                style={{ flex: 1, minWidth: 0 }}
              >
                {one().file}
              </Label>
            </View>
          )}
        </Each>
      </Card>
    </View>
  );
}
