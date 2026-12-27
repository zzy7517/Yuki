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
  SkillMarketView,
  SkillRootsView,
  SkillView,
  AgentView,
} from "@yuki/client-contracts";
import { type JSX, computed, effect, signal, untracked, View } from "nsh";

import { EmptyState } from "../../../components/empty-state";

import { uiText, useText } from "../../../i18n";
import { runtimeName } from "../../../services/machine-refusal";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import {
  Button,
  Card,
  Empty,
  Label,
  SearchField,
  Selectable,
  type Layout,
  grow,
  row,
  control,
  space,
} from "../../../ui";
import {
  assignedTo,
  type ChipAgent,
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
  LibraryFoldFooter,
  LibraryListGroup,
  LibraryListRow,
  LibraryMasterDetail,
  ProblemPill,
  useSplitMode,
} from "../library/master-detail";
import { emptyStyle } from "../section";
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

/**
 * Settings › Skills: unified single-list master-detail view.
 * Left column (~30%): compact hairline-separated merged list of Yuki-managed skills and skills
 * discovered in runtime folders / `~/.agents/skills`, showing only active runtime icons (with
 * one on-demand share popover), progressive folding, search, runtime filter, batch sharing,
 * batch git update check, and Discover.
 * Right column (~70%): selected skill detail, SKILL.md preview & folder files, per-runtime
 * symlink sharing switches with original & shared-directory protection, placements, and projects.
 */
export function SkillSettings(props: {
  machineId?: string | undefined;
  picker?: JSX.Element | undefined;
  targets?: LibraryTarget[] | undefined;
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  layout: Layout;
  onBack: () => void;
}): JSX.Element {
  const host = useHost();
  const { notify } = useLibraryEffects();
  const text = useText();
  follow(() => "skills");
  follow(() => "agents");
  follow(() => "machines");
  const phone = (): boolean => props.layout === "phone";
  const { split, onLayout } = useSplitMode(() => props.layout);

  const adding = signal(false);
  const making = signal(false);
  const editing = signal<string | undefined>();
  const reading = signal<{ id: string; path: string } | undefined>();
  const previewRevision = signal(0);

  const query = signal("");
  const looking = signal(false);
  const updating = signal(false);
  const notUpdated = signal<{ id: string; why: string }[]>([]);
  const taking = signal<readonly string[]>([]);
  /** At most one row's on-demand runtime share popover is open at any time. */
  const openShareId = signal<string | undefined>();

  const skills = (): SkillView[] => host.list<SkillView>("skills");
  const load = useLoadState({ targets: () => ["skills"] });
  const agents = (): AgentView[] | LibraryTarget[] =>
    props.targets ?? host.people();
  const roots = (): SkillRootsView | undefined =>
    host.section<SkillRootsView>("skills", "roots");
  const given = (): Given | undefined =>
    host.section<Given>("skills", "projects");
  const primaryId = (): string | undefined =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;

  const pendingAgents = createPendingReconciler<SkillView, readonly string[]>(
    skills,
    (now, want) => sameStringSet(want, now.agents),
  );
  holdHostWhile(() => (editing() ?? "") !== "" || making() || adding());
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
  const matches = (one: SkillView, needle: string): boolean => {
    if (needle === "") {
      return true;
    }
    return [
      one.name,
      one.description,
      sourceShort(one.source),
      ...(one.nativePlaces?.map((p) =>
        p.where === "agents" ? "~/.agents/skills" : runtimeName(p.where),
      ) ?? []),
    ]
      .join("\n")
      .toLowerCase()
      .includes(needle);
  };
  const fromGit = computed(() =>
    skills().some((one) => one.source.kind === "git"),
  );
  const waiting = computed(() =>
    skills().filter((one) => one.update?.state === "available"),
  );
  const canWrite = (): boolean => host.can("skills.setAgents");

  const say = (problem: unknown): void => {
    notify({ title: skillFailure(problem).text });
  };

  async function checkAll(): Promise<void> {
    if (looking() || updating()) {
      return;
    }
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
    if (looking() || updating()) {
      return;
    }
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

  const whose = signal<string | undefined>();
  const isLocalTarget = (target: LibraryTarget | undefined): boolean =>
    target !== undefined &&
    tickBlocked(target, roots(), primaryId()) !== "libraryAgentOtherMachine";

  const activeForTarget = (
    one: SkillView,
    target: LibraryTarget | undefined,
    rt: string | undefined,
  ): boolean => {
    if (target === undefined) {
      return true;
    }
    if (assignedTo(target, one.agents)) {
      return true;
    }
    if (rt === undefined || !isLocalTarget(target)) {
      return false;
    }
    return (
      one.nativeRuntimes?.includes(rt) === true ||
      one.sharedRuntimes?.includes(rt) === true
    );
  };
  const theirsList = computed<readonly SkillView[]>(() => {
    const id = whose();
    const all = skills();
    if (id === undefined) {
      return all;
    }
    const target = targetById().get(id);
    if (target === undefined) {
      return all;
    }
    const rt = runtimeByTargetId().get(id);
    return all.filter((one) => activeForTarget(one, target, rt));
  });
  const shown = computed<readonly SkillView[]>(() => {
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
    activeItem: activeSkill,
    selectItem: selectSkill,
    openDiscover,
    closeMobileDetail,
    handleRemoved,
    fold,
    roving,
  } = createLibrarySelection({
    all: skills,
    shown,
    split,
    foldBypass: () => search() !== "" || whose() !== undefined,
  });

  const batch = createBatchSelection(skills, shown);

  effect(() => {
    const openId = openShareId();
    if (openId === undefined) {
      return;
    }
    if (
      batch.picking() ||
      mobileDetailOpen() ||
      !fold.visible().some((one) => one.id === openId)
    ) {
      untracked(() => {
        openShareId.set(undefined);
      });
    }
  });

  const countsByTarget = computed(() => {
    const counts = new Map<string, number>();
    const all = skills();
    const rts = runtimeByTargetId();
    for (const target of agents()) {
      const rt = rts.get(target.id);
      let n = 0;
      for (const one of all) {
        if (activeForTarget(one, target, rt)) {
          n += 1;
        }
      }
      counts.set(target.id, n);
    }
    return counts;
  });
  const whoseOf = (): number => theirsList().length;
  const rowsOf = (id: string | undefined): number =>
    id === undefined ? skills().length : (countsByTarget().get(id) ?? 0);
  const nothing = (): string =>
    search() !== ""
      ? uiText("librarySearchNothing")
      : uiText("libraryNoneForAgent", {
          agent:
            (whose() !== undefined
              ? targetById().get(whose()!)?.name
              : undefined) ?? "",
        });

  const whyBlocked = (id: string): string | undefined => {
    const agent = targetById().get(id);
    if (agent === undefined) {
      return undefined;
    }
    const why = tickBlocked(agent, roots(), primaryId());
    return why === undefined ? undefined : uiText(why);
  };

  const shareStateOf = (
    one: SkillView,
    target: ChipAgent,
  ): ShareTargetState => {
    const libTarget = targetById().get(target.id);
    const local = isLocalTarget(libTarget);
    const rt = runtimeByTargetId().get(target.id);
    const blocked = one.missing
      ? uiText("libraryMarkMissing")
      : whyBlocked(target.id);
    const isNative =
      local && rt !== undefined && one.nativeRuntimes?.includes(rt) === true;
    const isShared =
      local && rt !== undefined && one.sharedRuntimes?.includes(rt) === true;
    const placement =
      local && rt !== undefined
        ? one.placements.find((p) => p.scope === "user" && p.runtime === rt)
        : undefined;
    const active = isNative || isShared || assignedTo(target, tickedOf(one));
    return {
      active,
      locked: isNative ? "native" : isShared ? "shared" : undefined,
      blocked: isNative || isShared ? undefined : blocked,
      error:
        placement?.state === "error"
          ? (placement.detail ?? uiText("libraryStateError"))
          : undefined,
    };
  };

  const activeTargetsOf = (one: SkillView): ChipAgent[] => {
    const rts = runtimeByTargetId();
    const ticked = tickedOf(one);
    return agents().filter((target) => {
      const rt = rts.get(target.id);
      if (
        isLocalTarget(target) &&
        rt !== undefined &&
        (one.nativeRuntimes?.includes(rt) === true ||
          one.sharedRuntimes?.includes(rt) === true)
      ) {
        return true;
      }
      return assignedTo(target, ticked);
    });
  };

  const toggleTargetOnSkill = (
    one: SkillView,
    target: ChipAgent,
    checked: boolean,
  ): void => {
    if (!canWrite() || one.missing) {
      return;
    }
    const current = tickedOf(one);
    const next = checked
      ? assignedTo(target, current)
        ? [...current]
        : [...current, target.id]
      : withoutTarget(target, current);
    void writeAgents(one.id, next).catch(say);
  };

  const notifyLocked = (
    target: ChipAgent,
    kind: "native" | "shared" | "diff",
  ): void => {
    notify({
      title: uiText(
        kind === "shared"
          ? "librarySharedCannotRemove"
          : "libraryOwnCannotRemove",
        { runtime: target.name },
      ),
    });
  };

  const batchShare = async (target: ChipAgent, on: boolean): Promise<void> => {
    const selected = batch.selectedItems();
    if (selected.length === 0 || !canWrite()) {
      return;
    }
    batch.busy.set(true);
    let updated = 0;
    try {
      const rt = runtimeOfTarget(target, host.agent);
      for (const one of selected) {
        if (one.missing) {
          continue;
        }
        if (
          !on &&
          rt !== undefined &&
          (one.nativeRuntimes?.includes(rt) === true ||
            one.sharedRuntimes?.includes(rt) === true)
        ) {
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
        try {
          await writeAgents(one.id, next);
          updated += 1;
        } catch (problem) {
          say(problem);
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

  const featured = signal<readonly MarketCard[]>([]);
  const find = (words: string): Promise<readonly MarketCard[]> =>
    host
      .call("skills", "market", words === "" ? {} : { query: words })
      .then((result) => {
        const cards = result.skills.map(cardOf);
        if (words === "") {
          featured.set(cards);
        } else if (result.error !== null) {
          throw new Error(result.error);
        }
        return cards;
      });
  effect(() => {
    if (host.can("skills.market")) {
      untracked(() => void find("").catch(() => undefined));
    }
  });
  const added = (one: MarketCard): boolean =>
    one.have !== null || skills().some((mine) => mine.name === one.name);
  const take = async (one: MarketCard): Promise<void> => {
    if (one.by === null || taking().includes(one.id)) {
      return;
    }
    taking.set([...taking(), one.id]);
    try {
      const result = await host.call("skills", "install", {
        from: { kind: "git", url: one.by, ref: null },
        keys: [one.name],
      });
      for (const miss of result.failed) {
        notify({ title: miss.why });
      }
      const first = result.skills.at(0);
      if (first !== undefined) {
        selectedId.set(first.id);
        detailMode.set("item");
      }
    } catch (error) {
      say(error);
    } finally {
      taking.set(taking().filter((id) => id !== one.id));
    }
  };

  const detailActions = (): JSX.Element | undefined => {
    if (split() || detailMode() !== "item") {
      return undefined;
    }
    const skill = activeSkill();
    if (skill === undefined || skill.origin === "native") {
      return undefined;
    }
    return (
      <Button
        label={uiText("edit")}
        size={control.md}
        disabled={skill.missing}
        onPress={() => {
          editing.set(skill.id);
        }}
      />
    );
  };

  const checked = (): boolean =>
    fromGit() &&
    skills().every((one) => one.source.kind !== "git" || one.update !== null);

  const rowBadge = (one: SkillView): JSX.Element | undefined => {
    const marks = marksOf(one, given());
    const urgent = marks.find(
      (m) => m.key === "missing" || m.key === "conflict" || m.key === "update",
    );
    if (urgent) {
      return <ProblemPill label={markLabel(urgent)} />;
    }
    return undefined;
  };

  const rowSourceText = (one: SkillView): string => {
    if (one.origin === "native" && (one.nativePlaces?.length ?? 0) > 0) {
      return [
        ...new Set(
          one.nativePlaces!.map((place) =>
            place.where === "agents"
              ? uiText("librarySourceShared")
              : runtimeName(place.where),
          ),
        ),
      ].join(", ");
    }
    return sourceShort(one.source);
  };

  const discoverView = (): JSX.Element => (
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
                if (mine) {
                  selectSkill(mine.id);
                }
              }}
            />
          }
        >
          <Button
            label={uiText("discoverAdd")}
            size={control.sm}
            busy={taking().includes(one.id)}
            disabled={!host.can("skills.install") || one.by === null}
            onPress={() => {
              void take(one);
            }}
          />
        </If>
      )}
    />
  );

  const hasToolbar = (): boolean =>
    skills().length > 0 || query().trim() !== "" || agents().length > 1;

  const hasSubHeader = (): boolean =>
    batch.picking() || (fromGit() && host.can("skills.checkUpdates"));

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
        detailHeaderActions={detailActions()}
        onCloseDetail={closeMobileDetail}
        listActions={
          <>
            <If when={shown().length > 0 && agents().length > 0 && canWrite()}>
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
              onPress={() => {
                making.set(true);
              }}
            />
            <Button
              label={uiText("libraryAdd")}
              tone="primary"
              icon="plus"
              size={control.sm}
              disabled={!host.can("skills.add")}
              onPress={() => {
                adding.set(true);
              }}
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
          hasSubHeader() ? (
            <View style={{ gap: space[8] }}>
              <If when={batch.picking()}>
                <BatchShareBar
                  picked={batch.picked().size}
                  allShownPicked={batch.allShownPicked()}
                  agents={agents()}
                  blocked={whyBlocked}
                  busy={batch.busy()}
                  disabled={!canWrite()}
                  onAll={batch.pickAll}
                  onShare={(target, on) => void batchShare(target, on)}
                />
              </If>
              <If when={fromGit() && host.can("skills.checkUpdates")}>
                <View style={{ gap: space[4] }}>
                  <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                    <Label
                      variant="caption"
                      tone={waiting().length > 0 ? "ink" : "muted"}
                      style={{ flex: 1, minWidth: 0 }}
                      lines={1}
                    >
                      {waiting().length > 0
                        ? uiText("libraryUpdatesReady", {
                            count: waiting().length,
                          })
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
              </If>
            </View>
          ) : undefined
        }
        listContent={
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
              <LibraryListGroup roving={roving}>
                <Each of={fold.visible()} key={(item) => item.id}>
                  {(item): JSX.Element => (
                    <LibraryListRow
                      id={item().id}
                      testID={`skill-row-${item().id}`}
                      title={item().name}
                      monoTitle
                      titleTone={item().missing ? "muted" : "ink"}
                      subtitle={item().description.trim()}
                      meta={rowSourceText(item())}
                      glyph="book"
                      trailing={rowBadge(item())}
                      agents={agents()}
                      activeAgents={activeTargetsOf(item())}
                      shareOpen={openShareId() === item().id}
                      shareStateOf={(target) => shareStateOf(item(), target)}
                      shareDisabled={!canWrite() || item().missing}
                      shareTriggerTestID={`skill-row-share-${item().id}`}
                      shareOptionTestID={(agentId) =>
                        `skill-row-share-opt-${item().id}-${agentId}`
                      }
                      onShareOpenChange={(open) => {
                        openShareId.update((cur) =>
                          open
                            ? item().id
                            : cur === item().id
                              ? undefined
                              : cur,
                        );
                      }}
                      onShareToggle={(target, next) => {
                        toggleTargetOnSkill(item(), target, next);
                      }}
                      onShareLocked={notifyLocked}
                      picking={
                        batch.picking()
                          ? {
                              checked: batch.picked().has(item().id),
                              onToggle: () => {
                                batch.toggle(item().id);
                              },
                            }
                          : undefined
                      }
                      selected={
                        detailMode() === "item" &&
                        (split()
                          ? activeSkill()?.id === item().id
                          : selectedId() === item().id)
                      }
                      last={
                        item().id ===
                        fold.visible()[fold.visible().length - 1]?.id
                      }
                      narrow={!split()}
                      roving={roving}
                      onSelect={() => {
                        selectSkill(item().id);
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
                      canRemove={
                        host.can("skills.remove") && one().origin !== "native"
                      }
                      onWriteAgents={(nextAgents) =>
                        writeAgents(one().id, nextAgents)
                      }
                      onEdit={() => {
                        editing.set(one().id);
                      }}
                      onRead={(path) => {
                        reading.set({ id: one().id, path });
                      }}
                      onRemoved={() => {
                        handleRemoved(one().id);
                      }}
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
            const first = addedSkills.at(0);
            if (first !== undefined) {
              selectSkill(first.id);
            }
          }}
          onClose={() => {
            adding.set(false);
          }}
        />
      </If>
      <If when={making()}>
        <NewSkillDialog
          onMade={(one) => {
            making.set(false);
            selectSkill(one.id);
            editing.set(one.id);
          }}
          onClose={() => {
            making.set(false);
          }}
        />
      </If>
      <If when={editing()}>
        {(id) => (
          <SkillEditor
            skillId={id()}
            phone={phone()}
            onSaved={() => {
              previewRevision.set(previewRevision() + 1);
            }}
            onClose={() => {
              editing.set(undefined);
            }}
          />
        )}
      </If>
      <If when={reading()}>
        {(file) => (
          <FileViewer
            skillId={file().id}
            path={file().path}
            phone={phone()}
            onClose={() => {
              reading.set(undefined);
            }}
          />
        )}
      </If>
    </View>
  );
}
