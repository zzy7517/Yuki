import { projectLocation } from "./directories";
import type { AgentView, ProjectView } from "@yuki/client-contracts";
import type { JSX, Signal, ViewStyle } from "nsh";
import type { Layout } from "../../components";
import type { EmptyAction } from "../../components/empty-state";
import { computed, effect, Scroll, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Field,
  focusRing,
  grow,
  Header,
  Icon,
  Label,
  row,
  textFaces,
  textStyle,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../components/tokens";
import { CheckControl } from "../../components/check-control";
import { showToast } from "../../components/toast";
import { ConfirmDialog } from "../../ui";
import { createDataTable, DataTableToolbar } from "../../ui/data-table";
import { uiText, useText } from "../../i18n";
import { follow, relativeTime, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { sshHostOf, useSshHosts } from "../../services/ssh-hosts";
import { AddProjectDialog } from "./add/add-project-dialog";
import { projectFailure } from "./project-failure";
import { AddProjectMenu } from "./add/add-project-menu";
import { ProjectDetail } from "./project-detail";

type Scope = "all" | "active" | "archived";
/** What the list is sorted by, and the way it runs. */
type SortField = "name" | "activity";
/** What its rows are gathered under; `none` is one list. */
type GroupField = "none" | "kind" | "machine" | "progress";
/** How the projects are drawn: one to a line, or a card to a column. */
type ViewMode = "list" | "board";

/**
 * What a project is to the list: its tasks and its last change. A host that says nothing of
 * them leaves a project with no tasks and its last change at its own.
 */
const doneOf = (project: ProjectView) => project.tasks?.done ?? 0;
const totalOf = (project: ProjectView) => project.tasks?.total ?? 0;
const activityOf = (project: ProjectView) =>
  project.lastActivityAt ?? project.updatedAt;
/** What kind of directory it is, as the list says it. */
const kindOf = (project: ProjectView) =>
  project.mode === "git"
    ? uiText("projectKindGitProject")
    : project.git === true
      ? uiText("projectKindGit")
      : uiText("projectKindFolder");
const isGit = (project: ProjectView) =>
  project.mode === "git" || project.git === true;
/** How far its tasks are: not started, under way, or all of them done. */
const progressOf = (project: ProjectView) => {
  const total = totalOf(project);
  if (total === 0) return "none" as const;
  return doneOf(project) >= total ? ("done" as const) : ("started" as const);
};

/**
 * The list's one column template: the head and every row are drawn into it, slot for slot, so a
 * head stands over its own column. The name takes what is left; a tablet has not the width for a
 * path of its own, so it goes under the name there.
 */
const column = {
  check: space[16],
  icon: icon.lg,
  path: { desktop: 200, tablet: 0 },
  type: { desktop: 104, tablet: 88 },
  tasks: { desktop: 136, tablet: 112 },
  activity: { desktop: 96, tablet: 80 },
  menu: space[24],
} as const;
/** A row: one line on a computer, two on a tablet, three on a phone. */
const rowHeight = { desktop: 40, tablet: 48, phone: 64 } as const;
/** The header's search box on a computer. */
const searchWidth = 200;
/** A board's column, its card's padding and the bar that says how far a project is. */
const boardColumnWidth = 264;
const boardCardPadding = 12;
const progressBarHeight = 4;
/** The bar that gathers the ticked rows, and the pad a list keeps under its last row while that
 * bar is there (its height, its 16 from the edge, and nothing less): a row is never under it. */
const batchBarHeight = space[40];
const listBottomRoom = space[48] + space[8];
/** A group's band: as tall as a section's own head. */
const groupHeight = 40;

/**
 * Projects: the list, a project's page over it, and the ways of adding one. Which of the two is
 * shown is the page's own (the address does not say), as it is for a machine in Settings.
 *
 * A task opened in a project's page is that page's: it closes when the page goes (the page does
 * it where it is left from, and here for any other change of the open project), so it does not
 * stand open in the next project's page.
 */
export function Projects(props: {
  layout: Layout;
  taskId: string;
  onDetailChange?: (visible: boolean) => void;
  onOpenTask: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onCloseTask: () => void;
  /** A project's page is left with its task open: the task closes, the related ones under it too. */
  onLeaveTasks: () => void;
  /** A task is being made for this project, from its page. */
  onCreateTask: (projectId: string) => void;
  /** One of a project's groups opened, as the sidebar opens one. */
  onOpenConversation: (id: string) => void;
  /** A new topic of a project, made from its page. */
  onNewTopic: (projectId: string) => void;
  onOpenContact?: (projectId: string, agentId: string) => void;
  /** The project whose page is to open (its settings), and when that was asked. */
  openProject?: { id: string; n: number } | undefined;
  /**
   * Opens the agent creator on a machine, where there is nobody to choose a Leader from; the
   * agent it makes (`made`) is told to the picker that asked for it.
   */
  onCreateAgent?: (
    machineId: string | undefined,
    made?: (agent: AgentView) => void,
  ) => void;
}) {
  const host = useHost();
  /** The project whose page is open, by id. */
  const open = signal("");
  /** A project entered: the project's own page. */
  const enter = (id: string) => open.set(id);
  const settings = (id: string) => open.set(id);
  effect(() => {
    const asked = props.openProject;
    if (asked && host.projects().some((entry) => entry.id === asked.id))
      open.set(asked.id);
  });
  /** The dialog from the empty state, which opens on its start. */
  const adding = signal(false);
  const list = createProjectListState();
  const opened = () => host.projects().find((entry) => entry.id === open());
  effect(() => {
    if (open() !== "" && !opened() && host.state().status === "open") {
      open.set("");
    }
  });
  effect(() => props.onDetailChange?.(!!opened()));
  /** The project whose page was shown before the last change. */
  let page = "";
  effect(() => {
    const now = open();
    const left = page;
    page = now;
    if (left !== "" && left !== now && props.taskId !== "")
      props.onLeaveTasks();
  });
  return (
    <>
      <If
        when={opened()}
        else={
          <ProjectList
            layout={props.layout}
            list={list}
            onOpen={enter}
            onSettings={settings}
            onAdd={() => adding.set(true)}
            onAdded={enter}
            onCreateAgent={props.onCreateAgent}
          />
        }
      >
        {(project) => (
          <ProjectDetail
            layout={props.layout}
            project={project()}
            taskId={props.taskId}
            onBack={() => open.set("")}
            onOpenTask={props.onOpenTask}
            onRelatedTask={props.onRelatedTask}
            onCloseTask={props.onCloseTask}
            onLeaveTasks={props.onLeaveTasks}
            onCreateTask={() => props.onCreateTask(project().id)}
            onOpenConversation={props.onOpenConversation}
            onOpenContact={props.onOpenContact}
            onNewTopic={() => props.onNewTopic(project().id)}
            onCreateAgent={props.onCreateAgent}
          />
        )}
      </If>
      <If when={adding()}>
        <AddProjectDialog
          layout={props.layout}
          empty
          onCreateAgent={props.onCreateAgent}
          onClose={() => adding.set(false)}
          onAdded={(id) => {
            adding.set(false);
            enter(id);
          }}
        />
      </If>
    </>
  );
}

/** The scope choices, as the title's menu takes them. */
const scopes = () => ["all", "active", "archived"] as const;
const scopeLabel = (scope: Scope) =>
  uiText(
    scope === "all"
      ? "projectScopeAll"
      : scope === "active"
        ? "projectScopeActive"
        : "projectScopeArchived",
  );

/** A group of rows: the value they share, as the band says it, and how many there are. */
interface Group {
  key: string;
  label: string;
  items: ProjectView[];
}

/**
 * The projects as a page lists them: an agent's own directory is one, but not a project of the
 * user's. Searched by name and path, in the scope chosen, then sorted, filtered and gathered as
 * the toolbar has it, and drawn either as rows or as a board.
 */
/** Keep the visible list context while a project occupies the detail page.
 * Batch selection stays local to the list, so returning cannot act on hidden rows. */
function createProjectListState() {
  return {
    query: signal(""),
    scope: signal<Scope>("all"),
    searching: signal(false),
    view: signal<ViewMode>("list"),
    sort: signal<SortField>("activity"),
    newestFirst: signal(true),
    group: signal<GroupField>("none"),
    withoutKinds: signal<string[]>([]),
    withoutMachines: signal<string[]>([]),
  };
}

function ProjectList(props: {
  layout: Layout;
  list: ReturnType<typeof createProjectListState>;
  /** A project entered: its main chat, or (an older host) its page. */
  onOpen: (id: string) => void;
  /** A project's page (its settings), from a row's menu. */
  onSettings: (id: string) => void;
  /** The dialog from the empty state: a project is added, and entered. */
  onAdd: () => void;
  /** A project added from the header's menu; it is entered. */
  onAdded: (id: string) => void;
  /**
   * Opens the agent creator on a machine, where there is nobody to choose a Leader from; the
   * agent it makes (`made`) is told to the picker that asked for it.
   */
  onCreateAgent?: (
    machineId: string | undefined,
    made?: (agent: AgentView) => void,
  ) => void;
}) {
  const host = useHost();
  const text = useText();
  const c = colors();
  const type = textFaces();
  const phone = () => props.layout === "phone";
  const tablet = () => props.layout === "tablet";
  follow(() => "projects");
  const load = useLoadState({ targets: () => ["projects"] });
  const sshHosts = useSshHosts();
  const {
    query,
    scope,
    searching,
    view,
    sort,
    newestFirst,
    group,
    withoutKinds,
    withoutMachines,
  } = props.list;
  /** The projects ticked for what the batch bar does to them. */
  const selected = signal<string[]>([]);
  const machineName = (machineId: string) =>
    sshHostOf(sshHosts(), machineId)?.name;
  const all = () => host.projects().filter((entry) => entry.kind === "project");
  const scoped = computed(() =>
    all().filter(
      (entry) =>
        scope() === "all" || (scope() === "archived") === entry.archived,
    ),
  );
  const filtered = computed(() =>
    scoped()
      .filter(
        (entry) =>
          withoutKinds().length === 0 ||
          !withoutKinds().includes(isGit(entry) ? "git" : "folder"),
      )
      .filter(
        (entry) =>
          withoutMachines().length === 0 ||
          (entry.machineId === null
            ? !withoutMachines().includes("__git__")
            : !withoutMachines().includes(entry.machineId)),
      ),
  );
  const listed = createDataTable({
    source: filtered,
    query,
    fields: (entry) => [
      entry.name,
      entry.path,
      entry.display,
      ...(entry.directories ?? []).flatMap((d) => [d.path, d.display]),
    ],
    sortByDefault: true,
    compare: (a, b) =>
      (newestFirst() ? -1 : 1) *
      (sort() === "name"
        ? a.name.localeCompare(b.name)
        : activityOf(a) - activityOf(b)),
  }).rows;
  /** What the rows are gathered under: the grouping. A board has none of its own — columns are
   * its shape — so an ungrouped board gathers them by machine, which every project has. */
  const groupField = (): GroupField =>
    view() === "board" && group() === "none" ? "machine" : group();
  /**
   * What this machine is called in the grouping: the id a project on it carries. A list with a
   * project on another machine and none here has no such id to name, so the group is the one the
   * host calls its own — `machineId` of the projects that no SSH host claims.
   */
  const localMachine = () => {
    const one = all().find(
      (entry) => entry.machineId !== null && !machineName(entry.machineId),
    );
    return one?.machineId ?? "";
  };
  /** The board's columns: every value of the field, in its own order, and the empty ones too. */
  const boardGroups = (field: GroupField, byKey: Map<string, Group>) => {
    if (field === "kind")
      return [
        { key: "git", label: uiText("projectsFilterKindGit") },
        { key: "folder", label: uiText("projectsFilterKindFolder") },
      ].map(({ key, label }) => byKey.get(key) ?? { key, label, items: [] });
    if (field === "progress")
      return [
        { key: "none", label: uiText("projectsGroupNoTasks") },
        { key: "started", label: uiText("projectsGroupInProgress") },
        { key: "done", label: uiText("projectsGroupDone") },
      ].map(({ key, label }) => byKey.get(key) ?? { key, label, items: [] });
    // This machine's column leads, and stands only when something of it is here.
    const here = byKey.get(localMachine());
    const rest = [...byKey.values()].filter(
      (one) => one.key !== localMachine(),
    );
    return here ? [here, ...rest] : rest;
  };
  const groups = computed<Group[]>(() => {
    const field = groupField();
    const items = listed();
    if (field === "none") return [];
    const byKey = new Map<string, Group>();
    const add = (key: string, label: string, project: ProjectView) => {
      const one = byKey.get(key) ?? { key, label, items: [] };
      one.items.push(project);
      byKey.set(key, one);
    };
    for (const project of items) {
      if (field === "kind")
        add(
          isGit(project) ? "git" : "folder",
          isGit(project)
            ? uiText("projectsFilterKindGit")
            : uiText("projectsFilterKindFolder"),
          project,
        );
      else if (field === "machine")
        add(
          project.machineId ?? "__git__",
          project.machineId === null
            ? uiText("projectKindGitProject")
            : (machineName(project.machineId) ?? uiText("projectThisMachine")),
          project,
        );
      else if (field === "progress") {
        const state = progressOf(project);
        add(
          state,
          uiText(
            state === "none"
              ? "projectsGroupNoTasks"
              : state === "started"
                ? "projectsGroupInProgress"
                : "projectsGroupDone",
          ),
          project,
        );
      }
    }
    // The board keeps a column for a value with no card, so a group may be empty there; a list
    // shows only the ones that have rows.
    return view() === "board" ? boardGroups(field, byKey) : [...byKey.values()];
  });
  const anyFilter = () =>
    withoutKinds().length > 0 || withoutMachines().length > 0;
  /** Clear what hid every project: the search, the scope, the filters, or all of them. */
  const noMatchActions = (): EmptyAction[] =>
    [
      query().trim()
        ? {
            label: uiText("projectsClearSearch"),
            onPress: () => query.set(""),
          }
        : undefined,
      anyFilter()
        ? {
            label: uiText("projectsFilterClear"),
            onPress: () => {
              withoutKinds.set([]);
              withoutMachines.set([]);
            },
          }
        : undefined,
      scope() !== "all"
        ? {
            label: uiText("projectsClearScope"),
            onPress: () => scope.set("all"),
          }
        : undefined,
    ].filter((action) => action !== undefined);
  const toggleIn = (target: Signal<string[]>, value: string) =>
    target.set(
      target().includes(value)
        ? target().filter((one) => one !== value)
        : [...target(), value],
    );
  const selectedProjects = () =>
    all().filter((entry) => selected().includes(entry.id));
  const toggleSelected = (id: string) => toggleIn(selected, id);
  const canDelete = () => host.can("projects.delete");
  const confirmingDelete = signal<string[]>([]);
  const deleting = signal(false);
  const deleteError = signal<string | undefined>(undefined);
  const closeDelete = () => {
    confirmingDelete.set([]);
    deleteError.set(undefined);
  };
  const askDelete = (ids: string[]) => {
    if (!ids.length) return;
    deleteError.set(undefined);
    confirmingDelete.set(ids);
  };
  /** Soft-delete one or more archived projects; keeps local files and historical references intact. */
  async function deleteProjects() {
    const ids = confirmingDelete();
    if (!canDelete() || deleting() || !ids.length) return;
    deleting.set(true);
    deleteError.set(undefined);
    try {
      const result = await host.call(
        "projects",
        "delete",
        ids.length === 1 ? { projectId: ids[0]! } : { projectIds: ids },
      );
      const removed = new Set(result?.deleted ?? ids);
      selected.set(selected().filter((one) => !removed.has(one)));
      closeDelete();
      showToast({
        title:
          removed.size === 1
            ? uiText("projectDeleted")
            : uiText("projectsDeleted", { count: removed.size }),
      });
    } catch (problem) {
      deleteError.set(projectFailure(problem).text);
    } finally {
      deleting.set(false);
    }
  }
  /** Put a project away, or bring it back; a refusal is said, and the row stays where it was. */
  async function archiveOne(id: string, archived: boolean) {
    try {
      await host.call("projects", "update", { projectId: id, archived });
    } catch (problem) {
      const why = projectFailure(problem);
      showToast({ title: why.text, body: why.detail, tone: "red" });
    }
  }
  /** The same for every ticked project: what went through leaves the tick, what was refused stays
   * ticked, so the bar can be tried again. */
  async function archiveSelected(archived: boolean) {
    const ids = selected();
    for (const id of ids) {
      const before = all().find((entry) => entry.id === id)?.archived;
      await archiveOne(id, archived);
      const after = all().find((entry) => entry.id === id)?.archived;
      if (before !== after)
        selected.set(selected().filter((one) => one !== id));
    }
  }
  /**
   * A field chosen to sort by: from the side it reads best on, the latest activity first and names
   * from A. The order stays what it was only when the field is not changed (a column head pressed
   * again turns it around, where it is).
   */
  const chooseSort = (field: SortField) => {
    sort.set(field);
    newestFirst.set(field === "activity");
  };
  /**
   * How the Sort menu words the order the list is in; choosing the item turns the order around. By
   * time it is newest or oldest first, by name it is A to Z or Z to A.
   */
  const orderLabel = () =>
    uiText(
      sort() === "name"
        ? newestFirst()
          ? "projectsSortZA"
          : "projectsSortAZ"
        : newestFirst()
          ? "projectsSortDescending"
          : "projectsSortAscending",
    );
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header
        title={text("projects")}
        titleSlot={
          <ActionMenu
            label={uiText("projectsScopeMenu")}
            value={scopeLabel(scope())}
            valueTone="ink"
            truncateValue
            triggerStyle={{
              borderWidth: 0,
              height: space[32],
              paddingHorizontal: space[8],
              marginLeft: -space[8],
              gap: space[4],
            }}
          >
            <Each of={scopes()} key={(one) => one}>
              {(one) => (
                <ActionItem
                  label={scopeLabel(one())}
                  detail={String(
                    all().filter(
                      (entry) =>
                        one() === "all" ||
                        (one() === "archived") === entry.archived,
                    ).length,
                  )}
                  checked={scope() === one()}
                  onSelect={() => scope.set(one())}
                />
              )}
            </Each>
          </ActionMenu>
        }
        layout={props.layout}
        inset={tablet() ? space[16] : undefined}
        end={phone() ? space[8] : space[12]}
        background="canvas"
        titleWeight={weight.regular}
      >
        <ActionMenu
          label={uiText("projectsFilterMenu")}
          icon="funnel"
          iconSize={icon.md}
          triggerStyle={{
            width: control.lg,
            paddingHorizontal: 0,
            ...(anyFilter()
              ? {
                  borderWidth: 1,
                  borderColor: c().blue,
                  backgroundColor: c().blueFill,
                }
              : {}),
          }}
          triggerHoverStyle={{ backgroundColor: c().selected }}
        >
          <ActionItem
            label={uiText("projectsFilterKindGit")}
            checked={!withoutKinds().includes("git")}
            onSelect={() => toggleIn(withoutKinds, "git")}
          />
          <ActionItem
            label={uiText("projectsFilterKindFolder")}
            checked={!withoutKinds().includes("folder")}
            onSelect={() => toggleIn(withoutKinds, "folder")}
          />
          <Each of={[...sshHosts()]} key={(one) => one.id}>
            {(one) => (
              <ActionItem
                label={one().name}
                checked={!withoutMachines().includes(one().machineId)}
                onSelect={() => toggleIn(withoutMachines, one().machineId)}
              />
            )}
          </Each>
          <If when={anyFilter()}>
            <ActionItem
              label={uiText("projectsFilterClear")}
              onSelect={() => {
                withoutKinds.set([]);
                withoutMachines.set([]);
              }}
            />
          </If>
        </ActionMenu>
        <If when={phone()}>
          <Button
            label={text("search")}
            tooltip={uiText("projectsSearch")}
            icon="search"
            iconOnly
            tone="ghost"
            size={control.touch}
            iconSize={icon.md}
            selected={searching()}
            onPress={() => {
              searching.set(!searching());
              if (!searching()) query.set("");
            }}
          />
        </If>
        <If when={!phone()}>
          <View
            style={{
              ...row,
              width: tablet() ? searchWidth * 0.75 : searchWidth,
              height: control.lg,
              paddingHorizontal: space[8],
              gap: space[8],
              flexShrink: 0,
              borderWidth: 1,
              borderColor: c().strong,
              borderRadius: radius.md,
            }}
          >
            <Icon name="search" size={icon.sm} tone="muted" />
            <Field
              label={uiText("projectsSearch")}
              placeholder={uiText("projectsSearchPlaceholder")}
              value={query()}
              onChange={query.set}
              style={{
                flex: 1,
                minWidth: 0,
                height: control.sm,
                paddingHorizontal: 0,
                paddingVertical: 0,
                borderWidth: 0,
                backgroundColor: "transparent",
                ...textStyle(type("small")),
              }}
            />
            <If when={query()}>
              <View
                role="button"
                accessibilityLabel={uiText("projectsClearSearch")}
                onPress={() => query.set("")}
                hoverStyle={{ backgroundColor: c().selected }}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  width: space[16],
                  height: space[16],
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  borderRadius: radius.pill,
                }}
              >
                <Icon name="close" size={icon.sm} tone="muted" />
              </View>
            </If>
          </View>
        </If>
        <View style={{ flex: 1 }} />
        <ActionMenu
          label={uiText("projectsViewMenu")}
          icon="sliders"
          iconSize={icon.md}
          triggerStyle={{ width: control.lg, paddingHorizontal: 0 }}
          triggerHoverStyle={{ backgroundColor: c().selected }}
        >
          <ActionItem
            label={uiText("projectsViewList")}
            checked={view() === "list"}
            onSelect={() => view.set("list")}
          />
          <ActionItem
            label={uiText("projectsViewBoard")}
            checked={view() === "board"}
            onSelect={() => view.set("board")}
          />
          <If when={view() === "list"}>
            <ActionItem
              label={uiText("projectsGroupNone")}
              checked={group() === "none"}
              onSelect={() => group.set("none")}
            />
          </If>
          <ActionItem
            label={uiText("projectsGroupKind")}
            checked={groupField() === "kind"}
            onSelect={() => group.set("kind")}
          />
          <ActionItem
            label={uiText("projectsGroupMachine")}
            checked={groupField() === "machine"}
            onSelect={() => group.set("machine")}
          />
          <ActionItem
            label={uiText("projectsGroupProgress")}
            checked={groupField() === "progress"}
            onSelect={() => group.set("progress")}
          />
        </ActionMenu>
        <ActionMenu
          label={uiText("projectsSortMenu")}
          icon="sort"
          iconSize={icon.md}
          triggerStyle={{ width: control.lg, paddingHorizontal: 0 }}
          triggerHoverStyle={{ backgroundColor: c().selected }}
        >
          <ActionItem
            label={uiText("projectsSortName")}
            checked={sort() === "name"}
            onSelect={() => chooseSort("name")}
          />
          <ActionItem
            label={uiText("projectsSortActivity")}
            checked={sort() === "activity"}
            onSelect={() => chooseSort("activity")}
          />
          <ActionItem
            label={orderLabel()}
            onSelect={() => newestFirst.set(!newestFirst())}
          />
        </ActionMenu>
        <AddProjectMenu
          layout={props.layout}
          iconOnly
          tone="primary"
          size={phone() ? control.touch : undefined}
          iconSize={phone() ? icon.md : undefined}
          trigger={{ marginLeft: space[4] }}
          onAdded={props.onAdded}
          onCreateAgent={props.onCreateAgent}
        />
      </Header>
      <If when={phone() && searching()}>
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: space[16],
            paddingVertical: space[8],
            gap: space[8],
            borderBottomWidth: 1,
            borderColor: c().border,
            backgroundColor: c().canvas,
          }}
        >
          <Field
            label={uiText("projectsSearch")}
            placeholder={uiText("projectsSearchPlaceholder")}
            value={query()}
            onChange={query.set}
            autoFocus
            compact
            style={{ width: "100%", backgroundColor: c().canvas }}
          />
        </View>
      </If>
      <If when={query().trim() && listed().length}>
        <DataTableToolbar count={listed().length} total={filtered().length} />
      </If>
      <If
        when={listed().length && load.status() === "ready"}
        else={
          <EmptyState
            size="page"
            testID="projects-empty"
            width="wide"
            status={load.shown()}
            loading={<ListSkeleton label={uiText("loadingProjects")} />}
            error={{
              title: uiText("projectsDidNotLoad"),
              description: load.why(),
              retry: load.retry,
              retrying: load.retrying(),
            }}
            empty={
              all().length
                ? {
                    title: uiText("projectsNoMatchTitle"),
                    actions: noMatchActions(),
                  }
                : {
                    title: uiText("projectsEmptyTitle"),
                    description: uiText("projectsEmptyDescription"),
                    actions: [
                      {
                        label: uiText("addProject"),
                        icon: "plus",
                        onPress: props.onAdd,
                      },
                    ],
                  }
            }
            announce={all().length > 0}
          />
        }
      >
        <View
          style={{
            ...grow,
            paddingBottom: selectedProjects().length > 0 ? listBottomRoom : 0,
          }}
        >
          <If
            when={view() === "board"}
            else={
              <If
                when={!phone()}
                else={
                  <PhoneRows
                    items={listed()}
                    canDelete={canDelete()}
                    onOpen={props.onOpen}
                    onSettings={props.onSettings}
                    onArchive={(id, archived) => void archiveOne(id, archived)}
                    onDelete={(id) => askDelete([id])}
                  />
                }
              >
                <ProjectTable
                  items={listed()}
                  groups={groups()}
                  grouped={groupField() !== "none"}
                  tablet={tablet()}
                  selected={selected()}
                  sorting={sort()}
                  newestFirst={newestFirst()}
                  canDelete={canDelete()}
                  onSort={(field) => {
                    if (sort() === field) newestFirst.set(!newestFirst());
                    else chooseSort(field);
                  }}
                  onToggle={toggleSelected}
                  onOpen={props.onOpen}
                  onSettings={props.onSettings}
                  onArchive={(id, archived) => void archiveOne(id, archived)}
                  onDelete={(id) => askDelete([id])}
                />
              </If>
            }
          >
            <ProjectBoard
              columns={groups()}
              canDelete={canDelete()}
              onOpen={props.onOpen}
              onSettings={props.onSettings}
              onArchive={(id, archived) => void archiveOne(id, archived)}
              onDelete={(id) => askDelete([id])}
              selected={selected()}
              onToggle={toggleSelected}
            />
          </If>
        </View>
      </If>
      <If when={selectedProjects().length > 0}>
        <BatchBar
          count={selectedProjects().length}
          archived={selectedProjects().every((entry) => entry.archived)}
          canDelete={canDelete()}
          onClear={() => selected.set([])}
          onArchive={(archived) => void archiveSelected(archived)}
          onDelete={() =>
            askDelete(selectedProjects().map((entry) => entry.id))
          }
        />
      </If>
      <If when={canDelete() && confirmingDelete().length > 0}>
        <ConfirmDialog
          phone={phone()}
          title={
            confirmingDelete().length === 1
              ? uiText("projectDeleteTitle")
              : uiText("projectDeleteBatchTitle", {
                  count: confirmingDelete().length,
                })
          }
          description={
            confirmingDelete().length === 1
              ? uiText("projectDeleteDescription")
              : uiText("projectDeleteBatchDescription")
          }
          confirmLabel={
            confirmingDelete().length === 1
              ? uiText("projectDelete")
              : uiText("projectDeleteMany")
          }
          tone="danger"
          busy={deleting()}
          error={deleteError()}
          onConfirm={() => void deleteProjects()}
          onClose={closeDelete}
        />
      </If>
    </View>
  );
}

/** A column's head: a caption as wide as what is under it (`flex`), or of a width of its own. */
function ColumnHead(props: {
  label: string;
  width?: number | `${number}%`;
  flex?: boolean;
  align?: "right";
  /** What pressing it does, and which way it sorts now: none leaves the head a caption. */
  onPress?: () => void;
  sorted?: boolean;
  descending?: boolean;
}) {
  const c = colors();
  /** The label, and the arrow that says which way it sorts — before the label on a head that
   * stands to the right, so the caption's own right edge is the column's edge either way. */
  const head = (
    <>
      <If when={props.sorted && props.align === "right"}>
        <Icon
          name={props.descending ? "down" : "arrowUp"}
          size={icon.sm}
          tone="muted"
        />
      </If>
      <Label variant="caption" tone={props.sorted ? "ink" : "muted"} lines={1}>
        {props.label}
      </Label>
      <If when={props.sorted && props.align !== "right"}>
        <Icon
          name={props.descending ? "down" : "arrowUp"}
          size={icon.sm}
          tone="muted"
        />
      </If>
    </>
  );
  return (
    <View
      role={props.onPress ? "button" : undefined}
      accessibilityLabel={props.onPress ? props.label : undefined}
      onPress={props.onPress}
      hoverStyle={props.onPress ? { backgroundColor: c().selected } : undefined}
      focusVisibleStyle={props.onPress ? focusRing(c(), "inset") : undefined}
      style={{
        ...(props.flex
          ? { flex: 1, minWidth: 0 }
          : {
              ...(props.width === undefined ? {} : { width: props.width }),
              flexShrink: 0,
            }),
        height: space[20],
        alignItems: props.align === "right" ? "flex-end" : "flex-start",
        justifyContent: "center",
        cursor: props.onPress ? "pointer" : undefined,
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: props.align === "right" ? "flex-end" : "flex-start",
          gap: space[4],
        }}
      >
        {head}
      </View>
    </View>
  );
}

/**
 * How many of a project's tasks are done: a thin bar and the count beside it. With no task at
 * all it says so, and draws no bar worth a look.
 */
function TaskProgress(props: {
  total: number;
  done: number;
  /** Its own width; else it takes what is left. */
  width?: number;
}) {
  const c = colors();
  const percent = () =>
    props.total === 0 ? 0 : Math.round((100 * props.done) / props.total);
  return (
    <View
      style={{
        ...row,
        ...(props.width === undefined
          ? { flex: 1, minWidth: 0 }
          : { width: props.width, flexShrink: 0 }),
        height: space[20],
        gap: space[8],
        alignItems: "center",
      }}
    >
      <If
        when={props.total > 0}
        else={
          <Label
            variant="small"
            tone="faint"
            lines={1}
            style={{ flexShrink: 0 }}
          >
            {uiText("projectNoTasks")}
          </Label>
        }
      >
        <View
          accessibilityElementsHidden
          style={{
            flex: 1,
            minWidth: space[24],
            height: progressBarHeight,
            borderRadius: radius.pill,
            backgroundColor: c().border,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${percent()}%`,
              height: "100%",
              borderRadius: radius.pill,
              backgroundColor: c().green,
            }}
          />
        </View>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 0 }}
        >
          {uiText("projectProgress", {
            done: props.done,
            total: props.total,
          })}
        </Label>
      </If>
    </View>
  );
}

/** The machine a project is on, as a capsule beside its name; nothing for one on this machine. */
function MachineCapsule(props: { project: ProjectView }) {
  const sshHosts = useSshHosts();
  const isGitProject = () => props.project.mode === "git";
  const boundMachines = () =>
    new Set((props.project.checkouts ?? []).map((one) => one.machineId)).size;
  const where = () =>
    props.project.machineId
      ? sshHostOf(sshHosts(), props.project.machineId)
      : undefined;
  const c = colors();
  return (
    <If
      when={isGitProject()}
      else={
        <If when={where()}>
          {(host) => (
            <View
              style={{
                ...row,
                alignItems: "center",
                gap: space[4],
                height: space[16],
                paddingHorizontal: space[4],
                borderRadius: radius.sm,
                backgroundColor: c().surface,
                flexShrink: 0,
              }}
            >
              <Icon name="monitor" size={icon.sm} tone="muted" />
              <Label variant="caption" tone="muted" lines={1}>
                {host().name}
              </Label>
            </View>
          )}
        </If>
      }
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[4],
          height: space[16],
          paddingHorizontal: space[4],
          borderRadius: radius.sm,
          backgroundColor: c().surface,
          flexShrink: 0,
        }}
      >
        <Icon name="gitBranch" size={icon.sm} tone="muted" />
        <Label variant="caption" tone="muted" lines={1}>
          {boundMachines() > 0
            ? uiText("projectGitMachinesBound", { count: boundMachines() })
            : uiText("projectGitUnbound")}
        </Label>
      </View>
    </If>
  );
}

/** The project's name, its machine and its marked state; a tablet has the path under them. */
function NameCell(props: { project: ProjectView; path?: boolean }) {
  const c = colors();
  return (
    <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
      <View
        style={{
          ...row,
          minWidth: 0,
          alignItems: "center",
          gap: space[8],
        }}
      >
        <Label weight={weight.strong} lines={1} style={{ flexShrink: 1 }}>
          {props.project.name}
        </Label>
        <MachineCapsule project={props.project} />
        <If when={props.project.archived}>
          <View
            style={{
              paddingHorizontal: space[4],
              height: space[16],
              justifyContent: "center",
              borderRadius: radius.sm,
              backgroundColor: c().selected,
              flexShrink: 0,
            }}
          >
            <Label variant="caption" tone="muted" lines={1}>
              {uiText("archivedLabel")}
            </Label>
          </View>
        </If>
      </View>
      <If when={props.path}>
        <Label variant="caption" tone="muted" mono lines={1}>
          {projectLocation(props.project)}
        </Label>
      </If>
    </View>
  );
}

/** A row that opens the project's page: pressed as a whole, the keyboard focus ring inside it. */
function PressedRow(props: {
  label: string;
  faded?: boolean;
  onPress: () => void;
  style?: ViewStyle;
  children?: JSX.Element;
}) {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        alignItems: "center",
        gap: space[12],
        paddingHorizontal: space[16],
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: "pointer",
        opacity: props.faded ? opacity.muted : 1,
        ...props.style,
      }}
    >
      {props.children}
    </View>
  );
}

/** The tick that puts a row in the batch: its own target, beside the row's own press. */
function RowCheck(props: {
  name: string;
  checked: boolean;
  onChange: () => void;
}) {
  const c = colors();
  return (
    <View style={{ width: column.check, flexShrink: 0 }}>
      <CheckControl
        label={uiText("projectsSelect", { name: props.name })}
        checked={props.checked}
        onChange={props.onChange}
        size={icon.md}
        indicatorStyle={{
          borderColor: props.checked ? c().ink : c().strong,
          borderRadius: radius.sm,
        }}
      />
    </View>
  );
}

/** A row's menu: what can be done to the project without opening it. */
function RowMenu(props: {
  project: ProjectView;
  canDelete: boolean;
  onSettings: (id: string) => void;
  onArchive: (archived: boolean) => void;
  onDelete: () => void;
}) {
  const c = colors();
  return (
    <View style={{ width: column.menu, flexShrink: 0 }}>
      <ActionMenu
        label={uiText("projectActions")}
        iconSize={icon.md}
        triggerStyle={{
          width: column.menu,
          height: column.menu,
          paddingHorizontal: 0,
          borderWidth: 0,
        }}
        triggerHoverStyle={{ backgroundColor: c().selected }}
      >
        <ActionItem
          label={uiText("manageProject")}
          onSelect={() => props.onSettings(props.project.id)}
        />
        <If
          when={props.project.archived}
          else={
            <ActionItem
              label={uiText("projectRemove")}
              onSelect={() => props.onArchive(true)}
            />
          }
        >
          <ActionItem
            label={uiText("projectRestore")}
            onSelect={() => props.onArchive(false)}
          />
          <If when={props.canDelete}>
            <ActionItem
              label={uiText("projectDelete")}
              onSelect={props.onDelete}
            />
          </If>
        </If>
      </ActionMenu>
    </View>
  );
}

/** A group's band: what the rows under it share, and how many there are. */
function GroupBand(props: { label: string; count: number }) {
  const c = colors();
  return (
    <View
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        height: groupHeight,
        marginTop: space[8],
        marginBottom: space[4],
        paddingHorizontal: space[12],
        borderRadius: radius.lg,
        backgroundColor: c().surface,
      }}
    >
      <Label weight={weight.strong} lines={1} style={{ flexShrink: 1 }}>
        {props.label}
      </Label>
      <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
        {props.count}
      </Label>
    </View>
  );
}

/**
 * The list as a table (a computer): the name, the path, what it is, its tasks, when it last
 * changed — gathered under the band of whatever they share, when the toolbar groups them.
 */
function ProjectTable(props: {
  items: ProjectView[];
  groups: Group[];
  grouped: boolean;
  /** A tablet has not the width for a path of its own: it goes under the name. */
  tablet: boolean;
  selected: string[];
  sorting: SortField;
  newestFirst: boolean;
  canDelete: boolean;
  onSort: (field: SortField) => void;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  onSettings: (id: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  onDelete: (id: string) => void;
}) {
  const c = colors();
  const layout = () => (props.tablet ? "tablet" : "desktop");
  const rows = () =>
    props.grouped ? props.groups : [{ key: "", label: "", items: props.items }];
  /** The slots between the tick and the menu: the name takes what the others leave. */
  const Columns = (props2: {
    icon?: JSX.Element;
    name: JSX.Element;
    path?: JSX.Element;
    kind: JSX.Element;
    tasks: JSX.Element;
    activity: JSX.Element;
  }) => (
    <>
      <View style={{ width: column.icon, flexShrink: 0, alignItems: "center" }}>
        {props2.icon}
      </View>
      {props2.name}
      <If when={!props.tablet}>{props2.path}</If>
      {props2.kind}
      {props2.tasks}
      {props2.activity}
    </>
  );
  const Row = (project: ProjectView) => (
    <View
      style={{
        ...row,
        alignItems: "center",
        gap: space[12],
        paddingHorizontal: space[16],
        borderBottomWidth: 1,
        borderColor: c().border,
        height: rowHeight[layout()],
      }}
    >
      <RowCheck
        name={project.name}
        checked={props.selected.includes(project.id)}
        onChange={() => props.onToggle(project.id)}
      />
      {/* The row's own press, between its tick and its menu: the two keep their own targets. */}
      <View
        role="button"
        accessibilityLabel={project.name}
        onPress={() => props.onOpen(project.id)}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          flex: 1,
          minWidth: 0,
          alignItems: "center",
          gap: space[12],
          cursor: "pointer",
          opacity: project.archived ? opacity.muted : 1,
        }}
      >
        <Columns
          icon={
            <Icon
              name={project.git === true ? "gitBranch" : "folder"}
              size={icon.md}
              tone="muted"
            />
          }
          name={<NameCell project={project} path={props.tablet} />}
          path={
            <Label
              variant="small"
              tone="muted"
              mono
              lines={1}
              style={{ width: column.path[layout()], flexShrink: 0 }}
            >
              {projectLocation(project)}
            </Label>
          }
          kind={
            <Label
              variant="small"
              tone="mutedInk"
              lines={1}
              style={{ width: column.type[layout()], flexShrink: 0 }}
            >
              {kindOf(project)}
            </Label>
          }
          tasks={
            <View style={{ width: column.tasks[layout()], flexShrink: 0 }}>
              <TaskProgress total={totalOf(project)} done={doneOf(project)} />
            </View>
          }
          activity={
            <Label
              variant="small"
              tone="muted"
              lines={1}
              style={{
                width: column.activity[layout()],
                flexShrink: 0,
                textAlign: "right",
              }}
            >
              {relativeTime(activityOf(project))}
            </Label>
          }
        />
      </View>
      <RowMenu
        project={project}
        canDelete={props.canDelete}
        onSettings={props.onSettings}
        onArchive={(archived) => props.onArchive(project.id, archived)}
        onDelete={() => props.onDelete(project.id)}
      />
    </View>
  );
  return (
    <>
      <View
        style={{
          ...row,
          alignItems: "center",
          height: space[32],
          gap: space[12],
          paddingHorizontal: space[16],
          borderBottomWidth: 1,
          borderColor: c().border,
          backgroundColor: c().canvas,
        }}
      >
        <View style={{ width: column.check, flexShrink: 0 }} />
        <View
          style={{
            ...row,
            flex: 1,
            minWidth: 0,
            alignItems: "center",
            gap: space[12],
          }}
        >
          <Columns
            name={
              <ColumnHead
                label={uiText("projectName")}
                flex
                onPress={() => props.onSort("name")}
                sorted={props.sorting === "name"}
                descending={props.newestFirst}
              />
            }
            path={
              <ColumnHead
                label={uiText("projectPath")}
                width={column.path[layout()]}
              />
            }
            kind={
              <ColumnHead
                label={uiText("projectType")}
                width={column.type[layout()]}
              />
            }
            tasks={
              <ColumnHead
                label={uiText("projectTasks")}
                width={column.tasks[layout()]}
              />
            }
            activity={
              <ColumnHead
                label={uiText("projectActivity")}
                width={column.activity[layout()]}
                align="right"
                onPress={() => props.onSort("activity")}
                sorted={props.sorting === "activity"}
                descending={props.newestFirst}
              />
            }
          />
        </View>
        <View style={{ width: column.menu, flexShrink: 0 }} />
      </View>
      <Each of={rows()} key={(one) => one.key}>
        {(one) => (
          <>
            <If when={props.grouped}>
              <GroupBand label={one().label} count={one().items.length} />
            </If>
            <Each of={one().items} key={(project) => project.id}>
              {(project) => Row(project())}
            </Each>
          </>
        )}
      </Each>
    </>
  );
}

/** The list on a phone: three lines in a row, the tasks' bar under them, and the row's menu. */
function PhoneRows(props: {
  items: ProjectView[];
  canDelete: boolean;
  onOpen: (id: string) => void;
  onSettings: (id: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  onDelete: (id: string) => void;
}) {
  const c = colors();
  return (
    <Each of={props.items} key={(entry) => entry.id}>
      {(entry) => {
        const project = () => entry();
        return (
          <View
            style={{
              ...row,
              alignItems: "flex-start",
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <PressedRow
              label={project().name}
              faded={project().archived}
              style={{
                alignItems: "flex-start",
                minHeight: rowHeight.phone,
                paddingVertical: space[12],
                flex: 1,
                minWidth: 0,
                borderBottomWidth: 0,
              }}
              onPress={() => props.onOpen(project().id)}
            >
              <View
                style={{
                  width: icon.lg,
                  height: icon.lg,
                  alignItems: "center",
                  justifyContent: "center",
                  marginTop: space[2],
                }}
              >
                <Icon
                  name={project().git === true ? "gitBranch" : "folder"}
                  size={icon.lg}
                  tone="muted"
                />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
                <View style={{ ...row, gap: space[8], alignItems: "baseline" }}>
                  <Label weight={weight.strong} lines={1} style={{ flex: 1 }}>
                    {project().name}
                  </Label>
                  {/* The count; with no task at all, the bar below says it once. */}
                  <If when={totalOf(project()) > 0}>
                    <Label
                      variant="caption"
                      tone="muted"
                      style={{ flexShrink: 0 }}
                    >
                      {`${doneOf(project())}/${totalOf(project())}`}
                    </Label>
                  </If>
                </View>
                <Label variant="small" tone="muted" mono lines={1}>
                  {projectLocation(project())}
                </Label>
                <View style={{ ...row, gap: space[4], alignItems: "center" }}>
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flexShrink: 1 }}
                  >
                    {[
                      kindOf(project()),
                      relativeTime(activityOf(project())),
                      ...(project().archived ? [uiText("archivedLabel")] : []),
                    ].join(" · ")}
                  </Label>
                  <MachineCapsule project={project()} />
                </View>
                <TaskProgress
                  total={totalOf(project())}
                  done={doneOf(project())}
                />
              </View>
            </PressedRow>
            {/* The row's menu: its own target, as a computer's row has it. */}
            <View
              style={{
                width: column.menu,
                height: column.menu,
                marginTop: space[20],
                marginRight: space[8],
                flexShrink: 0,
              }}
            >
              <RowMenu
                project={project()}
                canDelete={props.canDelete}
                onSettings={props.onSettings}
                onArchive={(archived) =>
                  props.onArchive(project().id, archived)
                }
                onDelete={() => props.onDelete(project().id)}
              />
            </View>
          </View>
        );
      }}
    </Each>
  );
}

/** A board's card: the project's name, how far its tasks are, and what it is. */
function BoardCard(props: {
  project: ProjectView;
  selected: boolean;
  canDelete: boolean;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  onSettings: (id: string) => void;
  onArchive: (archived: boolean) => void;
  onDelete: () => void;
}) {
  const c = colors();
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: props.selected ? c().ink : c().border,
        borderRadius: radius.lg,
        backgroundColor: c().canvas,
        boxShadow: shadow().card,
        opacity: props.project.archived ? opacity.muted : 1,
        overflow: "hidden",
      }}
    >
      <View
        role="button"
        accessibilityLabel={props.project.name}
        onPress={() => props.onOpen(props.project.id)}
        hoverStyle={{ backgroundColor: c().selectedSoft }}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          gap: space[8],
          padding: boardCardPadding,
          cursor: "pointer",
        }}
      >
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <Icon
            name={props.project.git === true ? "gitBranch" : "folder"}
            size={icon.md}
            tone="muted"
          />
          <Label weight={weight.strong} lines={1} style={{ flex: 1 }}>
            {props.project.name}
          </Label>
        </View>
        <If when={totalOf(props.project) > 0}>
          <TaskProgress
            total={totalOf(props.project)}
            done={doneOf(props.project)}
          />
        </If>
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            minWidth: 0,
          }}
        >
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flexShrink: 1 }}
          >
            {kindOf(props.project)}
          </Label>
          <View style={{ flex: 1 }} />
          <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
            {relativeTime(activityOf(props.project))}
          </Label>
          <MachineCapsule project={props.project} />
        </View>
      </View>
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: space[8],
          paddingVertical: space[2],
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <CheckControl
          label={uiText("projectsSelect", { name: props.project.name })}
          checked={props.selected}
          onChange={() => props.onToggle(props.project.id)}
          size={icon.md}
          indicatorStyle={{
            borderColor: props.selected ? c().ink : c().strong,
            borderRadius: radius.sm,
          }}
        />
        <RowMenu
          project={props.project}
          canDelete={props.canDelete}
          onSettings={props.onSettings}
          onArchive={props.onArchive}
          onDelete={props.onDelete}
        />
      </View>
    </View>
  );
}

/** The projects as a board: a column to a value of the grouping, a card to a project. */
function ProjectBoard(props: {
  columns: Group[];
  selected: string[];
  canDelete: boolean;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  onSettings: (id: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  onDelete: (id: string) => void;
}) {
  const c = colors();
  return (
    <Scroll
      horizontal
      style={grow}
      contentStyle={{
        paddingHorizontal: space[16],
        paddingTop: space[12],
        paddingBottom: space[16],
        gap: space[12],
        height: "100%",
      }}
    >
      <View style={{ ...row, gap: space[12], alignItems: "stretch" }}>
        <Each of={props.columns} key={(one) => one.key}>
          {(column) => (
            <View
              style={{
                width: boardColumnWidth,
                flexShrink: 0,
                gap: space[8],
                padding: space[8],
                borderRadius: radius.xl,
                backgroundColor: c().surface,
              }}
            >
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[8],
                  height: control.sm,
                  paddingHorizontal: space[4],
                }}
              >
                <Label
                  weight={weight.strong}
                  lines={1}
                  style={{ flexShrink: 1 }}
                >
                  {column().label}
                </Label>
                <View
                  style={{
                    height: space[16],
                    paddingHorizontal: space[4],
                    justifyContent: "center",
                    borderRadius: radius.pill,
                    backgroundColor: c().canvas,
                  }}
                >
                  <Label variant="caption" tone="muted">
                    {column().items.length}
                  </Label>
                </View>
              </View>
              <If
                when={column().items.length === 0}
                else={
                  <Each of={column().items} key={(project) => project.id}>
                    {(project) => (
                      <BoardCard
                        project={project()}
                        selected={props.selected.includes(project().id)}
                        canDelete={props.canDelete}
                        onToggle={props.onToggle}
                        onOpen={props.onOpen}
                        onSettings={props.onSettings}
                        onArchive={(archived) =>
                          props.onArchive(project().id, archived)
                        }
                        onDelete={() => props.onDelete(project().id)}
                      />
                    )}
                  </Each>
                }
              >
                <Label
                  variant="caption"
                  tone="muted"
                  style={{
                    paddingVertical: space[24],
                    textAlign: "center",
                  }}
                >
                  {uiText("projectsBoardColumnEmpty")}
                </Label>
              </If>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

/**
 * What the ticked rows can be done to, over the page as they are ticked. It floats, so the list
 * keeps a pad under its last row for it (`listBottomRoom`), and the frame around the bar lets a
 * press through to the page: only the bar itself takes one.
 */
function BatchBar(props: {
  count: number;
  archived: boolean;
  canDelete: boolean;
  onClear: () => void;
  onArchive: (archived: boolean) => void;
  onDelete: () => void;
}) {
  const c = colors();
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: space[16],
        alignItems: "center",
        pointerEvents: "none",
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          height: batchBarHeight,
          paddingLeft: space[12],
          paddingRight: space[8],
          borderRadius: radius.lg,
          borderWidth: 1,
          borderColor: c().border,
          backgroundColor: c().canvas,
          boxShadow: shadow().popover,
          pointerEvents: "auto",
        }}
      >
        <Label variant="small" weight={weight.strong}>
          {uiText("projectsSelected", { count: props.count })}
        </Label>
        <Button
          label={uiText("projectsSelectedClear")}
          icon="close"
          iconOnly
          iconSize={icon.md}
          tone="ghost"
          size={control.sm}
          onPress={props.onClear}
        />
        <View
          style={{
            width: border.hair,
            height: space[16],
            backgroundColor: c().border,
          }}
        />
        <Button
          label={
            props.archived ? uiText("projectRestore") : uiText("projectRemove")
          }
          icon={props.archived ? "refresh" : "archive"}
          tone="ghost"
          size={control.sm}
          onPress={() => props.onArchive(!props.archived)}
        />
        <If when={props.archived && props.canDelete}>
          <Button
            label={
              props.count === 1
                ? uiText("projectDelete")
                : uiText("projectDeleteMany")
            }
            icon="trash"
            tone="ghost"
            size={control.sm}
            onPress={props.onDelete}
          />
        </If>
      </View>
    </View>
  );
}
