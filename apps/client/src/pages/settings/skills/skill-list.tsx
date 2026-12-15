import type {
  AgentView,
  MachineView,
  SkillFoundView,
  SkillMarketView,
  SkillRootsView,
  SkillView,
} from "@eta/client-contracts";
import type { Layout } from "../../../components";
import { effect, signal, untracked, View } from "nsh";
import { SmoothScroll } from "../../../components/smooth-scroll";
import { colors, grow, Header, row } from "../../../components";
import { EmptyState } from "../../../components/empty-state";
import { canHover } from "../../../components/menu";
import { showToast } from "../../../components/toast";
import { control, icon, space, weight } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { runtimeName } from "../../../services/machine-refusal";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { Button, Card, ConfirmDialog, Label, SearchField } from "../../../ui";
import { createPressable } from "../../../ui/behaviors";
import { AgentChips } from "../library/agent-chips";
import { Discover, type DiscoverItem } from "../library/discover";
import { emptyStyle, LetterBox, SectionHeader } from "../section";
import { AddSkillDialog } from "./add-skill-dialog";
import { skillFailure } from "./failure";
import { type Given, marksOf, sourceShort, tickBlocked } from "./library";
import { SkillMarks } from "./marks";
import { NewSkillDialog } from "./new-skill-dialog";
import { SkillDialog } from "./skill-dialog";
import { SkillEditor } from "./skill-editor";
import { FileViewer } from "./skill-files";

/** Past this many skills the list can be searched. */
const SEARCH_AT = 8;

/** How wide the list's search is, in the header's row. */
const searchWidth = 200;

/** The room left where a row's actions appear under the pointer. */
const actionsWidth = 88;

/** A skill of skills.sh as Discover's card shows it. */
type MarketCard = SkillMarketView & DiscoverItem;

const cardOf = (one: SkillMarketView): MarketCard => ({
  ...one,
  // skills.sh says of a skill only where it is, not what it is for.
  description: "",
  title: one.name,
  by: one.by,
});

/** The skills folders a found skill is in, as their names: a runtime's, or `~/.agents/skills`. */
const placesOf = (one: SkillFoundView): string =>
  one.in
    .map((place) =>
      place.where === "agents" ? "~/.agents/skills" : runtimeName(place.where),
    )
    .join(", ");

/**
 * Settings › Skills: the host's library as one library (docs/DESIGN.md §17).
 *
 * A row is a skill: its marks beside its name, what it says of itself, where it came from, and
 * the agents it is ticked for, ticked on the row. Under the pointer it can be updated or
 * removed without being opened; pressed, it opens. Above the list every repository is looked
 * at at once. Under the list are the skills the agents keep in folders of their own, to be
 * brought in, and what skills.sh lists, to be added.
 */
export function SkillSettings(props: { layout: Layout; onBack: () => void }) {
  const host = useHost();
  const text = useText();
  follow(() => "skills");
  follow(() => "agents");
  // This computer's id, for which agents are on the machine the library is on.
  follow(() => "machines");
  const phone = () => props.layout === "phone";
  const adding = signal(false);
  const making = signal(false);
  const opened = signal<string | undefined>(undefined);
  const editing = signal<string | undefined>(undefined);
  /** Another file of a skill's folder, open to be read. */
  const reading = signal<{ id: string; path: string } | undefined>(undefined);
  const removing = signal<SkillView | undefined>(undefined);
  const query = signal("");
  const looking = signal(false);
  const updating = signal(false);
  /** What an update of all could not bring in, by skill. */
  const notUpdated = signal<{ id: string; why: string }[]>([]);
  const found = signal<SkillFoundView[]>([]);
  /** Skills of skills.sh being added, by id. */
  const taking = signal<readonly string[]>([]);
  const skills = () => host.list<SkillView>("skills");
  const load = useLoadState({ targets: () => ["skills"] });
  const agents = () => host.people();
  const roots = () => host.section<SkillRootsView>("skills", "roots");
  /** What the projects are given: a skill's marks count a conflict in a project's folder too. */
  const given = () => host.section<Given>("skills", "projects");
  const primaryId = () =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  /** The skill whose dialog is open, as the library has it now; gone, its dialog goes with it. */
  const skill = () => skills().find((one) => one.id === opened());
  /** The skill whose editor is open. */
  const edited = () => skills().find((one) => one.id === editing());

  const search = () => query().trim().toLowerCase();
  const shown = () =>
    search() === ""
      ? skills()
      : skills().filter((one) =>
          [one.name, one.description, sourceShort(one.source)]
            .join("\n")
            .toLowerCase()
            .includes(search()),
        );
  const fromGit = () => skills().some((one) => one.source.kind === "git");
  const waiting = () =>
    skills().filter((one) => one.update?.state === "available");
  const canWrite = () => host.can("skills.setAgents");

  const say = (problem: unknown): void =>
    showToast({ title: skillFailure(problem).text });

  async function checkAll(): Promise<void> {
    if (looking() || updating()) return;
    looking.set(true);
    notUpdated.set([]);
    try {
      await host.call("skills", "checkUpdates", {});
    } catch (problem) {
      say(problem);
    } finally {
      looking.set(false);
    }
  }
  async function updateAll(): Promise<void> {
    if (looking() || updating()) return;
    updating.set(true);
    notUpdated.set([]);
    try {
      const result = await host.call("skills", "updateAll", {});
      notUpdated.set(result.failed);
    } catch (problem) {
      say(problem);
    } finally {
      updating.set(false);
    }
  }

  // What the agents have of their own: asked again whenever the library is written to, as what
  // is found is what the library does not have.
  effect(() => {
    if (!host.can("skills.found")) return;
    const stamp = skills()
      .map((one) => `${one.id}:${one.agents.join("+")}:${one.name}`)
      .join(",");
    untracked(
      () =>
        void host.call("skills", "found", {}).then(
          (result) => found.set(result.skills),
          () => undefined,
        ),
    );
  });
  const bring = (one: SkillFoundView): void => {
    void host
      .call("skills", "importSkill", { key: one.key })
      .catch((problem: unknown) => say(problem));
  };

  // Discover: what skills.sh lists for a search, and its most installed before any.
  const featured = signal<readonly MarketCard[]>([]);
  const find = (words: string): Promise<readonly MarketCard[]> =>
    host
      .call("skills", "market", words === "" ? {} : { query: words })
      .then((result) => {
        const cards = result.skills.map(cardOf);
        if (words === "") featured.set(cards);
        else if (result.error !== null) throw new Error(result.error);
        return cards;
      });
  effect(() => {
    if (host.can("skills.market"))
      untracked(() => void find("").catch(() => undefined));
  });
  const added = (one: MarketCard): boolean =>
    one.have !== null || skills().some((mine) => mine.name === one.name);
  const take = (one: MarketCard): void => {
    if (one.by === null || taking().includes(one.id)) return;
    taking.set([...taking(), one.id]);
    void host
      .call("skills", "install", {
        from: { kind: "git", url: one.by, ref: null },
        keys: [one.name],
      })
      .then(
        (result) => {
          // Those not brought in are said; those that were are in the list.
          for (const miss of result.failed) showToast({ title: miss.why });
        },
        (problem: unknown) => say(problem),
      )
      .finally(() => taking.set(taking().filter((id) => id !== one.id)));
  };

  const whyBlocked = (id: string): string | undefined => {
    const agent = agents().find((one) => one.id === id);
    if (agent === undefined) return undefined;
    const why = tickBlocked(agent, roots(), primaryId());
    return why === undefined ? undefined : uiText(why);
  };

  /** Whether every repository was looked at since the page opened: then "up to date" is known. */
  const checked = (): boolean =>
    fromGit() &&
    skills().every((one) => one.source.kind !== "git" || one.update !== null);

  return (
    <View style={grow}>
      <Header
        title={text("skills")}
        onBack={phone() ? props.onBack : undefined}
      />
      <SmoothScroll style={grow}>
        <View style={{ paddingBottom: space[24] }}>
          <SectionHeader
            title={text("skills")}
            count={skills().length || undefined}
            description={uiText("libraryHint")}
            phone={phone()}
          >
            <If when={skills().length > SEARCH_AT}>
              <View style={{ width: searchWidth }}>
                <SearchField
                  compact
                  label={uiText("librarySearch")}
                  value={query()}
                  onChange={(value) => query.set(value)}
                />
              </View>
            </If>
            <Button
              label={uiText("libraryNew")}
              icon="plus"
              size={control.md}
              disabled={!host.can("skills.create")}
              onPress={() => making.set(true)}
            />
            <Button
              label={uiText("libraryAdd")}
              tone="primary"
              icon="plus"
              size={control.md}
              disabled={!host.can("skills.add")}
              onPress={() => adding.set(true)}
            />
          </SectionHeader>
          <If when={fromGit() && host.can("skills.checkUpdates")}>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                gap: space[8],
                paddingHorizontal: space[16],
                paddingTop: space[8],
              }}
            >
              <Label
                variant="small"
                tone={waiting().length > 0 ? "ink" : "muted"}
                style={{ flex: 1, minWidth: 0 }}
                lines={1}
              >
                {waiting().length > 0
                  ? uiText("libraryUpdatesReady", { count: waiting().length })
                  : checked()
                    ? uiText("libraryUpToDate")
                    : uiText("libraryNotCheckedAll")}
              </Label>
              <Button
                label={uiText("libraryCheckAll")}
                icon="refreshAll"
                size={control.sm}
                busy={looking()}
                disabled={updating()}
                onPress={() => void checkAll()}
              />
              <If when={waiting().length > 0}>
                <Button
                  label={uiText("libraryUpdateAll", {
                    count: waiting().length,
                  })}
                  tone="primary"
                  size={control.sm}
                  busy={updating()}
                  disabled={looking()}
                  onPress={() => void updateAll()}
                />
              </If>
            </View>
            <If when={notUpdated().length > 0}>
              <View style={{ paddingHorizontal: space[16], gap: space[2] }}>
                <Each of={notUpdated()} key={(one) => one.id}>
                  {(one) => (
                    <Label variant="small" tone="red" lines={2}>
                      {`${skills().find((mine) => mine.id === one().id)?.name ?? one().id}: ${one().why}`}
                    </Label>
                  )}
                </Each>
                <Label variant="small" tone="muted">
                  {uiText("libraryNotUpdatedNote")}
                </Label>
              </View>
            </If>
          </If>
          <If
            when={skills().length > 0}
            else={
              <View style={emptyStyle}>
                <EmptyState
                  size="page"
                  width="narrow"
                  status={load.shown()}
                  loading={<Label>{uiText("libraryLoading")}</Label>}
                  error={{
                    title: uiText("libraryDidNotLoad"),
                    description: load.why(),
                    retry: load.retry,
                    retrying: load.retrying(),
                  }}
                  empty={{
                    title: uiText("libraryEmptyTitle"),
                    description: uiText("libraryEmptyHint"),
                  }}
                />
              </View>
            }
          >
            <View
              style={{ paddingHorizontal: space[16], paddingTop: space[8] }}
            >
              <Card>
                <Each of={shown()} key={(item) => item.id}>
                  {(item) => (
                    <SkillRow
                      item={item()}
                      given={given()}
                      canTick={canWrite()}
                      whyBlocked={whyBlocked}
                      last={shown()[shown().length - 1]?.id === item().id}
                      onPress={() => opened.set(item().id)}
                      onRemove={() => removing.set(item())}
                    />
                  )}
                </Each>
                <If when={shown().length === 0}>
                  <View style={{ padding: space[16] }}>
                    <Label variant="small" tone="muted">
                      {uiText("librarySearchNothing")}
                    </Label>
                  </View>
                </If>
              </Card>
            </View>
          </If>
          <If when={found().length > 0}>
            <View style={{ paddingTop: space[16] }}>
              <SectionHeader
                title={uiText("libraryInAgents")}
                count={found().length}
                description={uiText("libraryInAgentsHint")}
                phone={phone()}
              >
                <Button
                  label={uiText("libraryBringAllIn")}
                  size={control.md}
                  disabled={!host.can("skills.importSkill")}
                  onPress={() => found().forEach(bring)}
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
                        disabled={!host.can("skills.importSkill")}
                        onBring={() => bring(one())}
                      />
                    )}
                  </Each>
                </Card>
              </View>
            </View>
          </If>
          <If when={host.can("skills.market")}>
            <Discover<MarketCard>
              title={uiText("mcpDiscover")}
              searchLabel={uiText("librarySearchRegistry")}
              featured={() => featured()}
              find={find}
              nothing={uiText("libraryDiscoverNothing")}
              meta={(one) => (
                <Label variant="small" tone="mutedInk" lines={1}>
                  {uiText("libraryInstalls", { count: one.installs ?? 0 })}
                </Label>
              )}
              action={(one) => (
                <If
                  when={!added(one)}
                  else={
                    <Button
                      label={uiText("mcpAdded")}
                      size={control.sm}
                      onPress={() => {
                        const mine = skills().find(
                          (it) => it.name === one.have || it.name === one.name,
                        );
                        if (mine) opened.set(mine.id);
                      }}
                    />
                  }
                >
                  <Button
                    label={uiText("discoverAdd")}
                    size={control.sm}
                    busy={taking().includes(one.id)}
                    disabled={!host.can("skills.install") || one.by === null}
                    onPress={() => take(one)}
                  />
                </If>
              )}
            />
          </If>
        </View>
      </SmoothScroll>
      <If when={adding()}>
        <AddSkillDialog
          phone={phone()}
          onAdded={(added) => {
            adding.set(false);
            if (added.length === 1) opened.set(added[0]?.id);
          }}
          onClose={() => adding.set(false)}
        />
      </If>
      <If when={making()}>
        <NewSkillDialog
          onMade={(one) => {
            making.set(false);
            editing.set(one.id);
          }}
          onClose={() => making.set(false)}
        />
      </If>
      <If when={skill()}>
        {(one) => (
          <SkillDialog
            skill={one()}
            phone={phone()}
            agents={agents()}
            roots={roots()}
            primaryId={primaryId()}
            projects={host.projects()}
            onEdit={() => editing.set(one().id)}
            onRead={(path) => reading.set({ id: one().id, path })}
            onRemoved={() => opened.set(undefined)}
            onClose={() => opened.set(undefined)}
          />
        )}
      </If>
      <If when={edited()}>
        {(one) => (
          <SkillEditor
            skillId={one().id}
            phone={phone()}
            onClose={() => editing.set(undefined)}
          />
        )}
      </If>
      <If when={reading()}>
        {(file) => (
          <FileViewer
            skillId={file().id}
            path={file().path}
            phone={phone()}
            onClose={() => reading.set(undefined)}
          />
        )}
      </If>
      <If when={removing()}>
        {(one) => (
          <ConfirmDialog
            title={uiText("libraryRemoveTitle", { name: one().name })}
            description={uiText("libraryRemoveBody")}
            confirmLabel={uiText("libraryRemove")}
            tone="danger"
            phone={phone()}
            onConfirm={() => {
              const id = one().id;
              removing.set(undefined);
              void host
                .call("skills", "remove", { id })
                .catch((problem: unknown) => say(problem));
            }}
            onClose={() => removing.set(undefined)}
          />
        )}
      </If>
    </View>
  );
}

/**
 * One skill of the list: its name and its marks, what it says of itself, where it came from,
 * and who is ticked for it. Under the pointer: updated, removed. Pressed: opened.
 */
function SkillRow(props: {
  item: SkillView;
  /** What the projects are given, for the marks. */
  given: Given | undefined;
  canTick: boolean;
  whyBlocked: (id: string) => string | undefined;
  last: boolean;
  onPress: () => void;
  onRemove: () => void;
}) {
  const host = useHost();
  const c = colors();
  const item = () => props.item;
  const marks = () => marksOf(item(), props.given);
  const hovered = signal(false);
  const updating = signal(false);
  const pressed = createPressable({
    label: () => item().name,
    onPress: props.onPress,
  });
  /** What was just ticked, shown at once and kept until the list says the same. */
  const justTicked = signal<string[] | undefined>(undefined);
  const agents = (): string[] => justTicked() ?? item().agents;
  effect(() => {
    const mine = justTicked();
    if (mine === undefined) return;
    const now = item().agents;
    if (mine.length === now.length && mine.every((id) => now.includes(id)))
      untracked(() => justTicked.set(undefined));
  });
  const tickNow = (next: string[]): void => {
    justTicked.set(next);
    void host
      .call("skills", "setAgents", { id: item().id, agents: next })
      .catch((problem: unknown) => {
        // Taken back: the list still says what is saved.
        justTicked.set(undefined);
        showToast({ title: skillFailure(problem).text });
      });
  };
  async function update(): Promise<void> {
    // Changed here: the dialog asks first, and keeps what was changed in the backups.
    if (item().edited) {
      props.onPress();
      return;
    }
    if (updating()) return;
    updating.set(true);
    try {
      await host.call("skills", "applyUpdate", { id: item().id });
    } catch (problem) {
      showToast({ title: skillFailure(problem).text });
    } finally {
      updating.set(false);
    }
  }
  const under = space[24] + space[12] + space[8];
  return (
    <View
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      style={{
        borderBottomWidth: props.last ? 0 : 1,
        borderColor: c().border,
      }}
    >
      <View
        role="button"
        accessibilityLabel={item().name}
        accessibilityState={pressed.accessibilityState()}
        onMouseEnter={pressed.onMouseEnter}
        onMouseLeave={pressed.onMouseLeave}
        onPress={pressed.press}
        hoverStyle={pressed.hoverStyle()}
        focusVisibleStyle={pressed.focusVisibleStyle()}
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingTop: space[8],
        }}
      >
        <LetterBox name={item().name} />
        <Label
          mono
          weight={weight.medium}
          tone={item().missing ? "muted" : "ink"}
          lines={1}
          style={{ flexShrink: 1 }}
        >
          {item().name}
        </Label>
        <View style={{ flex: 1, minWidth: 0 }}>
          <SkillMarks marks={marks()} />
        </View>
        <If when={canHover && hovered()}>
          <View
            testID="skill-row-actions"
            style={{
              ...row,
              gap: space[4],
              width: actionsWidth,
              justifyContent: "flex-end",
            }}
          >
            <If when={item().update?.state === "available" && !item().missing}>
              <Button
                label={uiText("update")}
                icon="refresh"
                iconOnly
                size={control.sm}
                iconSize={icon.md}
                busy={updating()}
                onPress={() => void update()}
              />
            </If>
            <Button
              label={uiText("libraryRemove")}
              icon="trash"
              iconOnly
              size={control.sm}
              iconSize={icon.md}
              onPress={props.onRemove}
            />
          </View>
        </If>
      </View>
      <View
        style={{
          paddingLeft: under,
          paddingRight: space[12],
          paddingBottom: space[8],
          gap: space[4],
        }}
      >
        <If
          when={item().description}
          else={
            <Label variant="small" tone="muted" lines={1}>
              {uiText("libraryNoDescription")}
            </Label>
          }
        >
          <Label variant="small" tone="mutedInk" lines={2}>
            {item().description}
          </Label>
        </If>
        <Label variant="small" tone="muted" lines={1}>
          {sourceShort(item().source)}
        </Label>
        <AgentChips
          agents={host.people()}
          ticked={agents()}
          blocked={props.whyBlocked}
          disabled={!props.canTick || item().missing}
          all
          id={(agent) => `skill-chip-${item().id}-${agent}`}
          onChange={tickNow}
        />
      </View>
    </View>
  );
}

/** A skill the agents have in a skills folder of their own, to be brought into the library. */
function FoundRow(props: {
  item: SkillFoundView;
  last: boolean;
  disabled: boolean;
  onBring: () => void;
}) {
  const c = colors();
  const item = () => props.item;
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
        <Label mono weight={weight.medium} lines={1}>
          {item().name}
        </Label>
        <If when={item().description !== ""}>
          <Label variant="small" tone="mutedInk" lines={2}>
            {item().description}
          </Label>
        </If>
        <Label variant="small" tone="muted" lines={1}>
          {uiText("mcpFoundIn", { agents: placesOf(item()) })}
        </Label>
        <Label variant="small" mono tone="muted" lines={1}>
          {item().key}
        </Label>
      </View>
      <Button
        label={uiText("libraryBringIn")}
        size={control.sm}
        disabled={props.disabled}
        onPress={props.onBring}
      />
    </View>
  );
}
