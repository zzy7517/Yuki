import { createFoundSelection } from "../library/found-selection";
import {
  createLatestRequest,
  createLibrarySelection,
  createPendingReconciler,
  sameStringSet,
} from "../library/controller";
import type {
  AgentRuntimeInfo,
  MachineView,
  SkillFoundView,
  SkillMarketView,
  SkillRootsView,
  SkillView,
} from "@yuki/client-contracts";
import type { JSX } from "nsh";
import type { Layout } from "../../../components";
import { effect, signal, untracked, View } from "nsh";
import { colors, grow, row } from "../../../components";
import { EmptyState } from "../../../components/empty-state";
import { touchScreen } from "../../../components/menu";
import { showToast } from "../../../components/toast";
import { control, space, weight } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { runtimeName } from "../../../services/machine-refusal";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import {
  Button,
  Card,
  CheckControl,
  Empty,
  Label,
  SearchField,
  Selectable,
  WarningLine,
} from "../../../ui";
import { assignedTo, type ChipAgent } from "../library/agent-chips";
import { Discover, type DiscoverItem } from "../library/discover";
import {
  AgentFaces,
  AgentFilter,
  BringInMenu,
  PickBar,
} from "../library/found";
import {
  LibraryListRow,
  LibraryMasterDetail,
  ProblemPill,
  useSplitMode,
} from "../library/master-detail";
import { emptyStyle, LetterBox } from "../section";
import { AddSkillDialog } from "./add-skill-dialog";
import { skillFailure } from "./failure";
import {
  type Given,
  type LibraryTarget,
  markLabel,
  marksOf,
  sourceShort,
  tickBlocked,
} from "./library";
import { NewSkillDialog } from "./new-skill-dialog";
import { SkillDetail } from "./skill-dialog";
import { SkillEditor } from "./skill-editor";
import { FileViewer } from "./skill-files";

/** Minimum width for the search field in the list column toolbar. */
const searchMinWidth = 140;

/** A skill of skills.sh as Discover's card shows it. */
type MarketCard = SkillMarketView & DiscoverItem;

const cardOf = (one: SkillMarketView): MarketCard => ({
  ...one,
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
 * Settings › Skills: master-detail split view.
 * Left column (~30%): compact list of skills with book glyph, source, enabled agent icons, and
 * status badge, plus search/filter, batch git update check, unimported local skills, and Discover.
 * Right column (~70%): selected skill header, Check/Update/Edit/Remove actions, SKILL.md preview
 * & folder files, Runtimes/Agents switches, and placement/project conflict resolution.
 */
export function SkillSettings(props: {
  machineId?: string | undefined;
  picker?: JSX.Element | undefined;
  targets?: LibraryTarget[] | undefined;
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  layout: Layout;
  onBack: () => void;
}) {
  const host = useHost();
  const text = useText();
  follow(() => "skills");
  follow(() => "agents");
  follow(() => "machines");
  const phone = () => props.layout === "phone";
  const { split, onLayout } = useSplitMode(() => props.layout);

  const adding = signal(false);
  const making = signal(false);
  const editing = signal<string | undefined>(undefined);
  const reading = signal<{ id: string; path: string } | undefined>(undefined);
  const previewRevision = signal(0);

  const query = signal("");
  const looking = signal(false);
  const updating = signal(false);
  const notUpdated = signal<{ id: string; why: string }[]>([]);
  const found = signal<SkillFoundView[]>([]);
  const foundFailure = signal<string | undefined>(undefined);
  const foundRequest = createLatestRequest();
  const taking = signal<readonly string[]>([]);

  const skills = () => host.list<SkillView>("skills");
  const load = useLoadState({ targets: () => ["skills"] });
  const agents = () => props.targets ?? host.people();
  const roots = () => host.section<SkillRootsView>("skills", "roots");
  const given = () => host.section<Given>("skills", "projects");
  const primaryId = () =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  const edited = () => skills().find((one) => one.id === editing());

  const pendingAgents = createPendingReconciler<SkillView, readonly string[]>(
    skills,
    (now, want) => sameStringSet(want, now.agents),
  );
  const tickedOf = (one: SkillView): readonly string[] =>
    pendingAgents.get(one.id) ?? one.agents;

  const writeAgents = async (
    id: string,
    nextAgents: string[],
  ): Promise<boolean> => {
    pendingAgents.set(id, nextAgents);
    try {
      await host.call("skills", "setAgents", { id, agents: nextAgents });
      return true;
    } catch (problem) {
      pendingAgents.set(id, undefined);
      throw problem;
    }
  };

  const search = () => query().trim().toLowerCase();
  const matches = (one: SkillView): boolean =>
    [one.name, one.description, sourceShort(one.source)]
      .join("\n")
      .toLowerCase()
      .includes(search());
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

  effect(() => {
    if (!host.can("skills.found")) return;
    void skills()
      .map((one) => `${one.id}:${one.agents.join("+")}:${one.name}`)
      .join(",");
    const token = foundRequest.next();
    untracked(
      () =>
        void host.call("skills", "found", {}).then(
          (result) => {
            if (!foundRequest.isLatest(token)) return;
            foundFailure.set(undefined);
            found.set(
              props.targets
                ? result.skills.map((one) => ({
                    ...one,
                    has: one.in
                      .filter((place) => place.where !== "agents")
                      .map((place) => "runtime:" + place.where),
                  }))
                : result.skills,
            );
          },
          (problem: unknown) => {
            if (!foundRequest.isLatest(token)) return;
            foundFailure.set(skillFailure(problem).text);
          },
        ),
    );
  });

  const whose = signal<string | undefined>(undefined);
  const theirs = (ids: readonly string[]): boolean =>
    whose() === undefined ||
    assignedTo(
      agents().find((target) => target.id === whose()),
      ids,
    );
  const shown = () =>
    skills().filter((one) => matches(one) && theirs(one.agents));
  const foundShown = () => found().filter((one) => theirs(one.has));

  effect(() => {
    const ids = agents().map((one) => one.id);
    const id = untracked(() => whose());
    if (id !== undefined && !ids.includes(id)) whose.set(undefined);
  });

  const {
    selectedId,
    detailMode,
    mobileDetailOpen,
    activeItem: activeSkill,
    selectItem: selectSkill,
    openDiscover,
    closeMobileDetail,
    handleRemoved,
    roving,
  } = createLibrarySelection({
    all: skills,
    shown,
    split,
  });

  const whoseOf = (): number =>
    skills().filter((one) => theirs(one.agents)).length;
  const rowsOf = (id: string | undefined): number =>
    skills().filter(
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
      ? uiText("librarySearchNothing")
      : uiText("libraryNoneForAgent", {
          agent: agents().find((one) => one.id === whose())?.name ?? "",
        });

  const names = (ids: readonly string[]): string =>
    agents()
      .filter((one) => ids.includes(one.id))
      .map((one) => one.name)
      .join(", ");
  const said = (name: string, givenAgents: readonly string[]): void => {
    const who = names(givenAgents);
    showToast({
      title:
        who === ""
          ? uiText("libraryBrought", { name })
          : uiText("libraryBroughtFor", { name, agents: who }),
    });
  };
  const importOne = (one: SkillFoundView, givenAgents?: string[]) =>
    host.call("skills", "importSkill", {
      key: one.key,
      ...(props.targets
        ? { agents: [...new Set([...one.has, ...(givenAgents ?? [])])] }
        : givenAgents === undefined
          ? {}
          : { agents: givenAgents }),
    });
  const bring = async (
    one: SkillFoundView,
    givenAgents?: string[],
  ): Promise<void> => {
    try {
      const { skill } = await importOne(one, givenAgents);
      selectedId.set(skill.id);
      detailMode.set("item");
      said(skill.name, skill.agents);
    } catch (problem: unknown) {
      say(problem);
    }
  };
  const bringMany = async (ones: readonly SkillFoundView[]): Promise<void> => {
    const taken = await Promise.allSettled(ones.map((one) => importOne(one)));
    for (const one of taken) if (one.status === "rejected") say(one.reason);
    const fulfilled = taken.flatMap((one) =>
      one.status === "fulfilled" ? [one.value.skill] : [],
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
          for (const miss of result.failed) showToast({ title: miss.why });
          if (result.skills[0]) {
            selectedId.set(result.skills[0].id);
            detailMode.set("item");
          }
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

  const checked = (): boolean =>
    fromGit() &&
    skills().every((one) => one.source.kind !== "git" || one.update !== null);

  const rowBadge = (one: SkillView): JSX.Element | undefined => {
    const marks = marksOf(one, given());
    const urgent = marks.find(
      (m) => m.key === "missing" || m.key === "conflict" || m.key === "update",
    );
    if (urgent) return <ProblemPill label={markLabel(urgent)} />;
    return undefined;
  };

  const discoverView = () => (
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
                if (mine) selectSkill(mine.id);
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
  );

  const hasToolbar = () =>
    skills().length > 0 || query().trim() !== "" || agents().length > 1;

  return (
    <View style={grow}>
      <LibraryMasterDetail
        layout={props.layout}
        split={split()}
        onContainerWidth={onLayout}
        title={text("skills")}
        count={whoseOf() || undefined}
        picker={props.picker}
        listScrollTestID="skills-list-scroll"
        detailScrollTestID="skills-detail-scroll"
        onBack={props.onBack}
        detailOpen={mobileDetailOpen()}
        detailTitle={
          detailMode() === "discover"
            ? uiText("mcpDiscover")
            : activeSkill()?.name
        }
        detailHeaderActions={
          !split() && detailMode() === "item" && activeSkill() ? (
            <Button
              label={uiText("edit")}
              size={control.md}
              disabled={activeSkill()!.missing}
              onPress={() => editing.set(activeSkill()!.id)}
            />
          ) : undefined
        }
        onCloseDetail={closeMobileDetail}
        listActions={
          <>
            <If when={host.can("skills.market")}>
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
              label={uiText("libraryNew")}
              icon="plus"
              size={control.sm}
              disabled={!host.can("skills.create")}
              onPress={() => making.set(true)}
            />
            <Button
              label={uiText("libraryAdd")}
              tone="primary"
              icon="plus"
              size={control.sm}
              disabled={!host.can("skills.add")}
              onPress={() => adding.set(true)}
            />
          </>
        }
        toolbar={
          hasToolbar() ? (
            <>
              <If when={skills().length > 0 || query().trim() !== ""}>
                <View
                  style={{
                    flexBasis: searchMinWidth,
                    flexGrow: 1,
                    minWidth: 0,
                  }}
                >
                  <SearchField
                    compact
                    label={uiText("librarySearch")}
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
        subHeader={
          fromGit() && host.can("skills.checkUpdates") ? (
            <View style={{ gap: space[4] }}>
              <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                <Label
                  variant="caption"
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
                    size={control.sm}
                    busy={updating()}
                    disabled={looking()}
                    onPress={() => void updateAll()}
                  />
                </If>
              </View>
              <If when={notUpdated().length > 0}>
                <View style={{ gap: space[2] }}>
                  <Each of={notUpdated()} key={(one) => one.id}>
                    {(one) => (
                      <Selectable>
                        <Label variant="caption" tone="red" lines={2}>
                          {`${skills().find((mine) => mine.id === one().id)?.name ?? one().id}: ${one().why}`}
                        </Label>
                      </Selectable>
                    )}
                  </Each>
                  <Label variant="caption" tone="muted">
                    {uiText("libraryNotUpdatedNote")}
                  </Label>
                </View>
              </If>
            </View>
          ) : undefined
        }
        listContent={
          <>
            <If
              when={skills().length > 0}
              else={
                <View style={{ paddingVertical: space[16] }}>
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
                      description: uiText(
                        host.can("agents.library")
                          ? "libraryEmptyHintRuntime"
                          : "libraryEmptyHint",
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
                  <Each of={shown()} key={(item) => item.id}>
                    {(item) => (
                      <LibraryListRow
                        id={item().id}
                        testID={`skill-row-${item().id}`}
                        title={item().name}
                        monoTitle
                        titleTone={item().missing ? "muted" : "ink"}
                        glyph="book"
                        trailing={rowBadge(item())}
                        kindText={sourceShort(item().source)}
                        agents={agents()}
                        ticked={tickedOf(item())}
                        unenabledLabel={uiText("mcpUnenabled")}
                        selected={
                          detailMode() === "item" &&
                          (split()
                            ? activeSkill()?.id === item().id
                            : selectedId() === item().id)
                        }
                        narrow={!split()}
                        roving={roving}
                        onSelect={() => selectSkill(item().id)}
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
                          ? "libraryInAgentsRuntime"
                          : "libraryInAgents",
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
                          <If when={host.can("skills.importSkill")}>
                            <Button
                              label={uiText("libraryPick")}
                              size={control.sm}
                              onPress={() => picking.set(true)}
                            />
                          </If>
                          <Button
                            label={uiText("libraryBringAllIn")}
                            size={control.sm}
                            disabled={!host.can("skills.importSkill")}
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
                      ? "libraryInAgentsHintRuntime"
                      : "libraryInAgentsHint",
                  )}
                </Label>
                <Card>
                  <If when={picking()}>
                    <PickBar
                      picked={picked().size}
                      allShownPicked={allShownPicked()}
                      label={uiText("libraryBringIn")}
                      busy={bringing()}
                      disabled={!host.can("skills.importSkill")}
                      onAll={pickAll}
                      onBring={() => void bringPicked()}
                    />
                  </If>
                  <Each of={foundShown()} key={(one) => one.key}>
                    {(one) => (
                      <FoundRow
                        item={one()}
                        agents={agents()}
                        whyBlocked={whyBlocked}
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
                        disabled={!host.can("skills.importSkill")}
                        onBring={(givenAgents) =>
                          void bring(one(), givenAgents)
                        }
                      />
                    )}
                  </Each>
                </Card>
              </View>
            </If>
            <If when={foundFailure()}>
              {(why) => <WarningLine text={why()} />}
            </If>
          </>
        }
        detailContent={
          <If when={detailMode() !== "discover"} else={discoverView()}>
            <If
              when={activeSkill()}
              else={
                <If
                  when={
                    skills().length === 0 &&
                    load.shown() === "empty" &&
                    host.can("skills.market")
                  }
                  else={
                    <View style={emptyStyle}>
                      <Empty
                        title={
                          skills().length > 0 && shown().length === 0
                            ? nothing()
                            : uiText("librarySelectPrompt")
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
                    <SkillDetail
                      skill={one()}
                      ticked={tickedOf(one())}
                      phone={phone()}
                      narrow={!split()}
                      agents={agents()}
                      runtimes={props.runtimes}
                      roots={roots()}
                      primaryId={primaryId()}
                      projects={host.projects()}
                      previewRevision={previewRevision()}
                      canWrite={canWrite()}
                      canRemove={host.can("skills.remove")}
                      onWriteAgents={(nextAgents) =>
                        writeAgents(one().id, nextAgents)
                      }
                      onEdit={() => editing.set(one().id)}
                      onRead={(path) => reading.set({ id: one().id, path })}
                      onRemoved={() => handleRemoved(one().id)}
                    />
                  )}
                </Each>
              )}
            </If>
          </If>
        }
      />

      <If when={adding()}>
        <AddSkillDialog
          machineId={props.machineId}
          phone={phone()}
          onAdded={(addedSkills) => {
            adding.set(false);
            if (addedSkills[0]) selectSkill(addedSkills[0].id);
          }}
          onClose={() => adding.set(false)}
        />
      </If>
      <If when={making()}>
        <NewSkillDialog
          onMade={(one) => {
            making.set(false);
            selectSkill(one.id);
            editing.set(one.id);
          }}
          onClose={() => making.set(false)}
        />
      </If>
      <If when={edited()}>
        {(one) => (
          <SkillEditor
            skillId={one().id}
            phone={phone()}
            onSaved={() => previewRevision.set(previewRevision() + 1)}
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
    </View>
  );
}

/**
 * A skill the agents have in a skills folder of their own, to be brought into the library.
 */
function FoundRow(props: {
  item: SkillFoundView;
  agents: readonly ChipAgent[];
  whyBlocked: (id: string) => string | undefined;
  picking?: { checked: boolean; onToggle: () => void } | undefined;
  last: boolean;
  disabled: boolean;
  onBring: (agents: string[] | undefined) => void;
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
        <Label mono weight={weight.medium} lines={1}>
          {item().name}
        </Label>
        <If when={item().description !== ""}>
          <Label variant="caption" tone="mutedInk" lines={2}>
            {item().description}
          </Label>
        </If>
        <Label variant="caption" tone="muted" lines={1}>
          {uiText("mcpFoundIn", { agents: placesOf(item()) })}
        </Label>
        <Selectable>
          <Label variant="caption" mono tone="muted" lines={1}>
            {item().key}
          </Label>
        </Selectable>
        <If when={props.agents.length > 0}>
          <AgentFaces
            agents={props.agents}
            has={item().has}
            testID={(id) => `skill-has-${item().name}-${id}`}
          />
        </If>
      </View>
      <If when={!props.picking}>
        <BringInMenu
          label={uiText("libraryBringIn")}
          agents={props.agents}
          has={item().has}
          ticked={[]}
          blocked={props.whyBlocked}
          how={() => uiText("libraryReadsIt")}
          disabled={props.disabled}
          testID={(id) => `skill-pick-${item().name}-${id}`}
          onBring={props.onBring}
        />
      </If>
    </View>
  );
}
