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
import { canHover } from "../../../components/menu";
import { showToast } from "../../../components/toast";
import { control, icon, space, weight } from "../../../components/tokens";
import { corner, Skin } from "../../../components/window-style";
import { uiText, useText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { runtimeName } from "../../../services/machine-refusal";
import {
  Button,
  Card,
  ConfirmDialog,
  Label,
  SearchField,
  ToggleSwitch,
} from "../../../ui";
import { createPressable } from "../../../ui/behaviors";
import { AgentChips, type ChipAgent } from "../library/agent-chips";
import { Discover, type DiscoverItem } from "../library/discover";
import { emptyStyle, LetterBox, SectionHeader } from "../section";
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

/** How wide the list's search is, in the header's row. */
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
 * brought in, and what the MCP Registry lists, to be added. Nothing of a value, a header or a
 * token is shown.
 */
export function McpSettings(props: { layout: Layout; onBack: () => void }) {
  const host = useHost();
  const text = useText();
  follow(() => (host.can("mcp.add") ? "mcp" : undefined));
  follow(() => "agents");
  const phone = () => props.layout === "phone";
  const servers = () => host.list<McpServerView>("mcp");
  const agents = () => host.people();
  const load = useLoadState({ targets: () => ["mcp"] });
  const query = signal("");
  const editor = signal<{ draft: Draft; existing?: McpServerView } | undefined>(
    undefined,
  );
  const removing = signal<McpServerView | undefined>(undefined);

  const search = () => query().trim().toLowerCase();
  const shown = () =>
    search() === ""
      ? servers()
      : servers().filter((one) =>
          [one.name, lineOf(one), one.about ?? ""]
            .join("\n")
            .toLowerCase()
            .includes(search()),
        );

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
  effect(() => {
    if (!host.can("mcp.found")) return;
    void servers()
      .map((one) => one.updatedAt)
      .join(",");
    untracked(
      () =>
        void host.call("mcp", "found", {}).then(
          (result) => found.set(result.servers),
          () => undefined,
        ),
    );
  });

  const bring = (one: McpFoundView): void => {
    void host
      .call("mcp", "import", { key: one.key })
      .catch((error: unknown) => showToast({ title: problemDetail(error) }));
  };
  const bringAll = (): void => {
    for (const one of found()) bring(one);
  };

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

  return (
    <View style={grow}>
      <Header
        title={text("mcpServers")}
        onBack={phone() ? props.onBack : undefined}
      />
      <SmoothScroll style={grow}>
        <View style={{ paddingBottom: space[24] }}>
          <SectionHeader
            title={uiText("mcpInLibrary")}
            count={servers().length || undefined}
            description={uiText("mcpServersHint")}
            phone={phone()}
          >
            <If when={servers().length > SEARCH_AT}>
              <View style={{ width: searchWidth }}>
                <SearchField
                  compact
                  label={uiText("mcpSearchServers")}
                  value={query()}
                  onChange={(value) => query.set(value)}
                />
              </View>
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
                    description: uiText("mcpEmptyHint"),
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
                      {uiText("mcpSearchNothing")}
                    </Label>
                  </View>
                </If>
              </Card>
            </View>
          </If>
          <If when={found().length > 0}>
            <View style={{ paddingTop: space[16] }}>
              <SectionHeader
                title={uiText("mcpInAgents")}
                count={found().length}
                description={uiText("mcpInAgentsHint")}
                phone={phone()}
              >
                <Button
                  label={uiText("mcpBringAll")}
                  size={control.md}
                  disabled={!host.can("mcp.import")}
                  onPress={bringAll}
                />
              </SectionHeader>
              <View
                style={{ paddingHorizontal: space[16], paddingTop: space[8] }}
              >
                <Card>
                  <Each of={found()} key={(one) => one.key}>
                    {(one) => (
                      <FoundRow
                        item={one()}
                        last={found()[found().length - 1]?.key === one().key}
                        disabled={!host.can("mcp.import")}
                        onBring={() => bring(one())}
                      />
                    )}
                  </Each>
                </Card>
              </View>
            </View>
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
        style={{
          ...row,
          gap: space[8],
          paddingHorizontal: space[12],
          paddingTop: space[8],
        }}
      >
        <LetterBox name={item().name} />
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
          <Label weight={weight.medium} lines={1}>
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
        <AgentChips
          agents={host.people()}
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
  const skin = Skin();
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
        borderRadius: corner(skin(), "pill"),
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

/** A server one of the runtimes has in its own file, to be brought into the catalog. */
function FoundRow(props: {
  item: McpFoundView;
  last: boolean;
  disabled: boolean;
  onBring: () => void;
}) {
  const c = colors();
  const item = () => props.item;
  const line = () =>
    item().transport === "stdio"
      ? [item().command ?? "", ...item().args].join(" ")
      : (item().url ?? "");
  const from = () =>
    [...new Set(item().from.map((one) => runtimeName(one.runtime)))].join(", ");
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
      <LetterBox name={item().name} />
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
      </View>
      <Button
        label={uiText("mcpBringIn")}
        size={control.sm}
        disabled={props.disabled}
        onPress={props.onBring}
      />
    </View>
  );
}
