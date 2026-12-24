import { executorOf } from "@yuki/client-contracts";
import type {
  AgentView,
  BoardTaskStatus,
  BoardTaskView,
} from "@yuki/client-contracts";
import type { JSX, Signal } from "nsh";
import type { Layout } from "../../components";
import type { EmptyAction } from "../../components/empty-state";
import type { LoadState } from "../../services/load-status";
import { computed, signal, View } from "nsh";
import { SearchField } from "../../ui";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Header,
  Icon,
  Label,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { EmptyState } from "../../components/empty-state";
import { foldNext } from "../../components/motion";
import { avatar, control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { projectsOf } from "../../services/bindings";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { taskDropZones } from "./drag";
import { PhoneTaskList, TabletTaskList } from "./list";
import { FilterTrigger, TaskMenu, TaskMenuItem, TaskMenuRule } from "./menu";
import { Segmented } from "../../ui/tabs";
import { TaskListSkeleton } from "./skeleton";
import { PluginActionSlot } from "../../plugins";
import { TaskGlyph } from "./status";
import { ViewMenu } from "./view-menu";
import { type ActiveFilter, FilterBar } from "../../ui/filter-bar";
import { TaskWorkspaceBoard } from "./workspace-board";
import { TaskWorkspaceList } from "./workspace-list";
import { TaskWorkspaceOverview } from "./workspace-overview";
import { type OverviewFilter, taskMatcher } from "./overview-model";

const taskViews = {
  Overview: "overviewView",
  Board: "boardView",
  List: "listView",
  Plan: "plan",
} as const;

/** The header's search box; the Project, Part of and Executor filter menus; the archive's column. */
const searchWidth = 152;
const menuWidth = { project: 220, partOf: 220, executor: 200 } as const;
const archiveWidth = 916;

export function Tasks(props: {
  layout: Layout;
  /**
   * The project whose tasks alone are listed: the list on a project's own page. The Project
   * filter is then not offered, the project being the page's.
   */
  projectId?: string;
  condensed?: boolean;
  unread?: () => JSX.Element;
  /** The task open beside the list, highlighted in it. */
  selected?: string;
  officeLayout?: "stack" | "side" | undefined;
  onOfficeOpen?: (id: string) => void;
  onExpand?: () => void;
  hidden?: boolean;
  /** Off for a project where no task can be started (one on an SSH host): New is closed, and says why. */
  canCreate?: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
}) {
  const host = useHost();
  const c = colors();
  follow(() => "tasks");
  const canCreate = () => props.canCreate !== false;
  const foldedColumns = signal<BoardTaskStatus[]>([]);
  const boardDrag = taskDropZones<BoardTaskStatus>((id, status) => {
    const task = host.tasks().find((item) => item.id === id);
    if (task && !task.subtasks && task.status !== status) {
      if (foldedColumns().includes(status))
        foldedColumns.update((cols) =>
          cols.filter((column) => column !== status),
        );
      // The card lands in its column at once (#380); a refused move puts it back.
      void host.action(() =>
        host.optimistic(id, { status }, () =>
          host.call("tasks", "update", {
            taskId: id,
            status,
            // Drag only moves leaves. Refuse if a child was added in flight.
            ...(status === "cancelled" ? { expectedCancelledIds: [] } : {}),
          }),
        ),
      );
    }
  });
  const hasOverview = () => !props.projectId && !props.condensed;
  const view = signal<keyof typeof taskViews>(
    !props.projectId && !props.condensed ? "Overview" : "Board",
  );
  const shownView = (): keyof typeof taskViews =>
    !hasOverview() && view() === "Overview" ? "Board" : view();
  const overview = () =>
    hasOverview() && !archive() && (phone() || shownView() === "Overview");
  const listGrouping = signal<"Part of" | "Status">("Part of");
  const foldedParents = signal<string[]>([]);
  const query = signal("");
  const archive = signal(false);
  const archiveQuery = signal("");
  // A tablet swaps out the overview while a task is open. Keep its selection here.
  const overviewFilter = signal<OverviewFilter>("all");
  const executor = signal("");
  const filterOpen = signal(false);
  const expanded = signal<string[]>([]);
  const part = signal("");
  const partOpen = signal(false);
  const project = signal("");
  const projectOpen = signal(false);
  const phone = () => props.layout === "phone";
  const tablet = () => props.layout === "tablet";
  /**
   * A project's own page lists that project's tasks alone, a task of several included; a task the
   * host does not say the project of (a host older than this field) is nowhere's.
   */
  const own = () => props.projectId;
  const inProject = (task: BoardTaskView) => {
    const id = own();
    return !id || projectsOf(task).includes(id);
  };
  /** The Project filter's choice, on the board; the page's own project is not offered there. */
  const inFilter = (task: BoardTaskView) =>
    !project() || projectsOf(task).includes(project());
  // Keep the archive by section identity. Unrelated streaming updates must not re-index it.
  const archived = computed(() => host.section("tasks", "archived"));
  const archivedProjects = computed(
    () => new Set((archived() ?? []).flatMap(projectsOf)),
  );
  const shown = computed(() =>
    (archive() ? (archived() ?? []) : host.tasks()).filter(inProject),
  );
  const parents = () => shown().filter((entry) => entry.subtasks?.total);
  const archivedCount = computed(
    () => (archived() ?? []).filter(inProject).length,
  );
  /** The projects with a task on the board, for the Project filter; the one chosen stays in it
   * when its last task leaves the board, so the filter still says which is chosen. */
  const projectsWithTasks = computed(() => {
    // Every project a task works in, in any position: a task of several is under each of them.
    const ids = new Set(shown().flatMap(projectsOf));
    if (overview()) {
      for (const id of archivedProjects()) ids.add(id);
    }
    if (project()) ids.add(project());
    return host
      .projects()
      .filter((entry) => entry.kind === "project" && ids.has(entry.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
  /** The agents that execute a task on the board, and the one picked, once each. */
  const executors = () => {
    const ids = shown().map(executorOf);
    if (executor()) ids.push(executor());
    return [...new Set(ids)].flatMap((id) => {
      const agent = id ? host.agent(id) : undefined;
      return agent ? [agent] : [];
    });
  };
  const inScope = (task: BoardTaskView) =>
    (!executor() || executorOf(task) === executor()) &&
    (!part() || task.parentId === part() || task.id === part()) &&
    inFilter(task);
  const projectNames = computed(
    () =>
      new Map([
        ...host.deletedProjects().map((p) => [p.id, p.name] as const),
        ...host.projects().map((p) => [p.id, p.name] as const),
      ]),
  );
  const scopedArchive = computed(() => (archived() ?? []).filter(inScope));
  const scoped = computed(() => shown().filter(inScope));
  const filtered = computed(() =>
    scoped().filter(taskMatcher(query(), projectNames())),
  );
  const archivedMatches = computed(() =>
    shown().filter(taskMatcher(archiveQuery(), projectNames())),
  );
  const groupByParent = () =>
    shownView() === "List" &&
    !archive() &&
    (props.layout !== "desktop" || listGrouping() === "Part of");
  const collapse = (status: string) => {
    foldNext();
    expanded.update((items) =>
      items.includes(status)
        ? items.filter((entry) => entry !== status)
        : [...items, status],
    );
  };
  const load = useLoadState({ targets: () => ["tasks"] });
  /** The one way out of an empty search (DESIGN §13): the search clears first, and the filters
   * once it has; they stay on the toolbar either way. */
  const noMatchActions = (): EmptyAction[] =>
    [
      query().trim()
        ? { label: uiText("clearSearch"), onPress: () => query.set("") }
        : executor() || part() || project()
          ? {
              label: uiText("clearFilters"),
              onPress: clearFilters,
            }
          : undefined,
    ].filter((action) => action !== undefined);
  /** The name the Project filter shows: the project chosen, or every project's. */
  const projectLabel = () =>
    uiText("projectFilter", {
      value1:
        projectsWithTasks().find((entry) => entry.id === project())?.name ??
        uiText("allProjects"),
    });
  function clearFilters() {
    executor.set("");
    part.set("");
    project.set("");
  }
  const partLabel = () =>
    uiText("partOf", {
      value1:
        parents().find((entry) => entry.id === part())?.title ??
        (part() || uiText("allItems")),
    });
  const activeFilters = computed(() => {
    const items: ActiveFilter[] = [];
    if (project())
      items.push({
        id: "project",
        label: projectLabel(),
        remove: () => project.set(""),
      });
    if (executor())
      items.push({
        id: "executor",
        label:
          host.agentDisplay(executor())?.name ?? uiText("taskDeletedAgent"),
        remove: () => executor.set(""),
      });
    if (part())
      items.push({
        id: "part",
        label: partLabel(),
        remove: () => part.set(""),
      });
    return items;
  });
  /** The Project filter's rows: the same off a phone, where its trigger is a folder to press. */
  const ProjectItems = () => (
    <>
      <TaskMenuItem
        label={uiText("allProjects")}
        checked={!project()}
        onSelect={() => project.set("")}
      />
      <If when={projectsWithTasks().length}>
        <TaskMenuRule />
      </If>
      <Each of={projectsWithTasks()} key={(entry) => entry.id}>
        {(entry) => (
          <TaskMenuItem
            label={entry().name}
            checked={project() === entry().id}
            onSelect={() => project.set(entry().id)}
          />
        )}
      </Each>
    </>
  );
  const Filters = () => (
    <>
      <ExecutorMenu
        tablet={tablet()}
        open={filterOpen()}
        onOpenChange={filterOpen.set}
        executors={executors()}
        value={executor()}
        onChange={executor.set}
        trigger={
          <FilterTrigger
            tablet={tablet()}
            active={filterOpen()}
            label={
              overview()
                ? uiText("executor")
                : (host.agentDisplay(executor())?.name ?? uiText("executor"))
            }
          />
        }
      />
      <If when={!own()}>
        <TaskMenu
          width={menuWidth.project}
          caption={uiText("filterProject")}
          open={projectOpen()}
          onOpenChange={projectOpen.set}
          empty={
            projectsWithTasks().length ? undefined : uiText("noProjectTasksYet")
          }
          trigger={
            <FilterTrigger
              tablet={tablet()}
              active={projectOpen()}
              label={overview() ? uiText("filterProject") : projectLabel()}
            />
          }
        >
          <ProjectItems />
        </TaskMenu>
      </If>
      <TaskMenu
        width={menuWidth.partOf}
        caption={uiText("partOfCaption")}
        open={partOpen()}
        onOpenChange={partOpen.set}
        empty={parents().length ? undefined : uiText("noParentTasksYet")}
        trigger={
          <FilterTrigger
            tablet={tablet()}
            active={partOpen()}
            label={overview() ? uiText("partOfCaption") : partLabel()}
          />
        }
      >
        <TaskMenuItem
          label={uiText("allItems")}
          checked={!part()}
          onSelect={() => part.set("")}
        />
        <If when={parents().length}>
          <TaskMenuRule />
        </If>
        <Each of={parents()} key={(task) => task.id}>
          {(entry) => (
            <TaskMenuItem
              label={entry().title}
              suffix={`#${entry().number}`}
              leading={<TaskGlyph status={entry().status} size={icon.sm} />}
              checked={part() === entry().id}
              onSelect={() => part.set(entry().id)}
            />
          )}
        </Each>
      </TaskMenu>
    </>
  );
  return (
    <View testID="task-page" style={{ ...grow, backgroundColor: c().canvas }}>
      <If
        when={!props.condensed && !props.officeLayout}
        else={
          <If when={!props.officeLayout}>
            <Header
              title={uiText("tasks2")}
              count={shown().length}
              layout={props.layout}
              inset={space[16]}
              end={space[12]}
              countVariant="body"
            >
              <View style={{ flex: 1 }} />
              <ExecutorMenu
                tablet
                align="end"
                open={filterOpen()}
                onOpenChange={filterOpen.set}
                executors={executors()}
                value={executor()}
                onChange={executor.set}
                trigger={
                  <View
                    accessibilityLabel={uiText("executor")}
                    hoverStyle={{ backgroundColor: c().selected }}
                    style={{
                      ...row,
                      justifyContent: "center",
                      width: space[24],
                      height: space[24],
                      cursor: "pointer",
                      backgroundColor:
                        filterOpen() || executor() ? c().selected : undefined,
                    }}
                  >
                    <Icon name="funnel" size={icon.md} />
                  </View>
                }
              />
              <Button
                label={uiText("new")}
                icon="plus"
                iconOnly
                disabled={!canCreate()}
                tooltip={
                  canCreate() ? undefined : uiText("projectRemoteNoTasks")
                }
                onPress={props.onCreate}
              />
            </Header>
          </If>
        }
      >
        <Header
          title={uiText("tasks2")}
          count={
            phone() && !shown().length
              ? undefined
              : archive()
                ? host.tasks().filter(inProject).length
                : shown().length
          }
          layout={props.layout}
          inset={tablet() ? space[16] : undefined}
          end={phone() ? space[8] : undefined}
        >
          <If when={phone()}>
            <View style={{ flex: 1 }} />
            <If when={!own() && !archive()}>
              <TaskMenu
                width={menuWidth.project}
                caption={uiText("filterProject")}
                open={projectOpen()}
                onOpenChange={projectOpen.set}
                empty={
                  projectsWithTasks().length
                    ? undefined
                    : uiText("noProjectTasksYet")
                }
                trigger={
                  <View
                    accessibilityLabel={projectLabel()}
                    hoverStyle={{ backgroundColor: c().selected }}
                    style={{
                      ...row,
                      justifyContent: "center",
                      width: space[24],
                      height: space[24],
                      cursor: "pointer",
                      backgroundColor:
                        projectOpen() || project() ? c().selected : undefined,
                    }}
                  >
                    <Icon name="folder" size={icon.md} />
                  </View>
                }
              >
                <ProjectItems />
              </TaskMenu>
            </If>
            <ViewMenu phone />
            {/* The phone's way to a new task: the header's, as the desktop's button is, kept off
                the phone until a task could only be made from an empty list. */}
            <Button
              label={uiText("new")}
              icon="plus"
              iconOnly
              disabled={!canCreate()}
              tooltip={canCreate() ? undefined : uiText("projectRemoteNoTasks")}
              onPress={props.onCreate}
            />
          </If>
          <If when={!phone()}>
            <If
              when={!archive() && !overview()}
              else={<View style={{ flex: 1 }} />}
            >
              <SearchField
                label={uiText("searchTasks")}
                placeholder={uiText("search")}
                clearLabel={uiText("clearSearch")}
                value={query()}
                compact
                onChange={query.set}
                style={
                  tablet()
                    ? { flex: 1, minWidth: 0, marginLeft: space[4] }
                    : {
                        width: searchWidth,
                        marginRight: space[8],
                        flexShrink: 0,
                      }
                }
              />
            </If>
            <View style={{ ...row, gap: tablet() ? space[12] : space[8] }}>
              <If when={!archive() && !overview()}>
                <Filters />
              </If>
              <ArchiveToggle
                tablet={tablet()}
                label={uiText("archived", {
                  length: archivedCount(),
                })}
                selected={archive()}
                onPress={() => {
                  archiveQuery.set("");
                  archive.set(!archive());
                }}
              />
              <If when={!archive() && shownView() !== "Overview"}>
                <ViewMenu tablet={tablet()} />
              </If>
              <If
                when={
                  props.layout === "desktop" &&
                  shownView() === "List" &&
                  !archive()
                }
              >
                <ActionMenu
                  label={uiText("groupTasksBy")}
                  triggerStyle={{ borderWidth: 0, height: control.sm }}
                  value={uiText("taskGrouping", {
                    name: uiText(
                      listGrouping() === "Part of" ? "groupByPartOf" : "status",
                    ),
                  })}
                >
                  <Each of={["Part of", "Status"] as const}>
                    {(mode) => (
                      <ActionItem
                        label={uiText(
                          mode() === "Part of" ? "groupByPartOf" : "status",
                        )}
                        checked={listGrouping() === mode()}
                        onSelect={() => listGrouping.set(mode())}
                      />
                    )}
                  </Each>
                </ActionMenu>
              </If>
              <If when={!archive()}>
                <Segmented
                  options={(hasOverview()
                    ? (["Overview", "Board", "List", "Plan"] as const)
                    : (["Board", "List", "Plan"] as const)
                  ).map((mode) => ({
                    value: mode,
                    label: uiText(taskViews[mode]),
                  }))}
                  value={shownView()}
                  strong={tablet()}
                  paddingHorizontal={tablet() ? space[8] : undefined}
                  onChange={view.set}
                />
              </If>
              <PluginActionSlot
                slot="tasks.toolbar"
                compact={phone()}
                tone="plain"
                context={() => ({
                  ...(props.projectId ? { projectId: props.projectId } : {}),
                })}
              />
              <Button
                label={uiText("new")}
                tone="primary"
                icon="plus"
                disabled={!canCreate()}
                tooltip={
                  canCreate() ? undefined : uiText("projectRemoteNoTasks")
                }
                onPress={props.onCreate}
              />
            </View>
          </If>
        </Header>
      </If>
      {props.unread?.()}
      <If when={!archive() && !overview() && filtered().length > 0}>
        <FilterBar
          items={activeFilters()}
          clear={clearFilters}
          style={{ paddingHorizontal: space[16], paddingVertical: space[4] }}
        />
      </If>
      <If
        when={archive() && !phone() && !props.condensed}
        else={
          <If
            when={
              overview() &&
              load.status() === "ready" &&
              (shown().length || archivedCount())
            }
            else={
              <>
                <If
                  when={filtered().length && load.status() === "ready"}
                  else={
                    <EmptyState
                      size="page"
                      width="wide"
                      status={load.shown()}
                      loading={
                        <TaskListSkeleton label={uiText("loadingTasks")} />
                      }
                      error={{
                        title: uiText("tasksDidNotLoad"),
                        description: load.why(),
                        retry: load.retry,
                        retrying: load.retrying(),
                      }}
                      empty={
                        shown().length
                          ? {
                              title: query().trim()
                                ? uiText("noTasksMatchQuery", {
                                    query: query().trim(),
                                  })
                                : uiText("noTasksMatchTheFilters"),
                              actions: noMatchActions(),
                            }
                          : {
                              title: uiText("noTasksYet"),
                              // On a project's page the task needs no conversation: the project
                              // is where it works. Where none can be started, that is said.
                              description: uiText(
                                !canCreate()
                                  ? "projectRemoteNoTasks"
                                  : own()
                                    ? "noTasksYetInProjectDescription"
                                    : "noTasksYetDescription",
                              ),
                              actions: canCreate()
                                ? [
                                    {
                                      label: uiText("newTask"),
                                      icon: "plus",
                                      onPress: props.onCreate,
                                    },
                                  ]
                                : undefined,
                            }
                      }
                      announce={shown().length > 0}
                    />
                  }
                >
                  <If
                    when={!phone() && !props.condensed}
                    else={
                      <If
                        when={props.condensed}
                        else={
                          <PhoneTaskList
                            tasks={filtered()}
                            onOpen={props.onOpen}
                          />
                        }
                      >
                        <TabletTaskList
                          tasks={filtered()}
                          selected={props.selected}
                          onOpen={props.onOpen}
                        />
                      </If>
                    }
                  >
                    <If
                      when={shownView() === "Board" && !archive()}
                      else={
                        <TaskWorkspaceList
                          layout={props.layout}
                          view={shownView()}
                          items={filtered()}
                          groupByParent={groupByParent()}
                          foldedParents={foldedParents}
                          expanded={expanded()}
                          onFoldStatus={collapse}
                          onOpen={props.onOpen}
                        />
                      }
                    >
                      <TaskWorkspaceBoard
                        folded={foldedColumns()}
                        onToggle={(status) => {
                          foldNext();
                          foldedColumns.update((cols) =>
                            cols.includes(status)
                              ? cols.filter((id) => id !== status)
                              : [...cols, status],
                          );
                        }}
                        selected={props.selected}
                        items={filtered()}
                        drag={boardDrag}
                        layout={props.layout}
                        onOpen={props.onOpen}
                      />
                    </If>
                  </If>
                </If>
              </>
            }
          >
            <TaskWorkspaceOverview
              filter={overviewFilter}
              officeLayout={props.officeLayout}
              selected={props.selected}
              hidden={props.hidden || (!!props.selected && !props.officeLayout)}
              onOfficeOpen={props.onOfficeOpen ?? props.onOpen}
              onExpand={props.onExpand}
              items={scoped()}
              archived={scopedArchive()}
              names={projectNames()}
              query={query()}
              onQuery={query.set}
              layout={props.layout}
              filters={() => <Filters />}
              activeFilters={activeFilters()}
              clearFilters={clearFilters}
              onOpen={props.onOpen}
              onCreate={canCreate() ? props.onCreate : undefined}
            />
          </If>
        }
      >
        {/* None of the board's filters applies here: their triggers are not drawn in this view, and
            the executor's and the part-of's do not apply either. The search alone narrows it. */}
        <ArchivedTasks
          load={load}
          tablet={tablet()}
          count={archivedCount()}
          items={archivedMatches()}
          query={archiveQuery()}
          onQuery={archiveQuery.set}
          backLabel={uiText(
            shownView() === "Overview" ? "overviewBack" : "backToBoard",
          )}
          expanded={expanded()}
          foldedParents={foldedParents}
          onFoldStatus={collapse}
          onBack={() => {
            archive.set(false);
          }}
          onOpen={props.onOpen}
          layout={props.layout}
        />
      </If>
    </View>
  );
}

/** The Executor filter: every agent that executes a task on the board. */
function ExecutorMenu(props: {
  tablet: boolean;
  align?: "start" | "end";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  executors: AgentView[];
  value: string;
  onChange: (id: string) => void;
  trigger: JSX.Element;
}) {
  return (
    <TaskMenu
      width={menuWidth.executor}
      caption={uiText("executor")}
      align={props.align}
      open={props.open}
      onOpenChange={props.onOpenChange}
      trigger={props.trigger}
      empty={props.executors.length ? undefined : uiText("noExecutorsYet")}
    >
      <TaskMenuItem
        label={uiText("allExecutors")}
        checked={!props.value}
        onSelect={() => props.onChange("")}
      />
      <If when={props.executors.length}>
        <TaskMenuRule />
      </If>
      <Each of={props.executors} key={(agent) => agent.id}>
        {(agent) => (
          <TaskMenuItem
            label={agent().name}
            leading={<AgentFace id={agent().id} size={avatar.sm} />}
            checked={props.value === agent().id}
            onSelect={() => props.onChange(agent().id)}
          />
        )}
      </Each>
    </TaskMenu>
  );
}

/** The header's Archived toggle: muted until it is on, then ink on a muted fill. */
function ArchiveToggle(props: {
  label: string;
  tablet: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        height: control.sm,
        paddingHorizontal: props.tablet && !props.selected ? 0 : space[8],
        gap: space[4],
        flexShrink: 0,
        cursor: "pointer",
        backgroundColor: props.selected ? c().selected : undefined,
      }}
    >
      <Icon
        name="archive"
        size={icon.sm}
        tone={props.selected ? "ink" : "muted"}
      />
      <Label variant="small" tone={props.selected ? "ink" : "muted"}>
        {props.label}
      </Label>
    </View>
  );
}

/**
 * The Archived view in place of the board: its title with the way back, a
 * search over the archive, and the archived tasks (or why there are none) in a
 * bordered box. A 916px column on desktop, the full width on tablet.
 */
function ArchivedTasks(props: {
  layout: Layout;
  load: LoadState;
  tablet: boolean;
  count: number;
  items: BoardTaskView[];
  query: string;
  expanded: string[];
  foldedParents: Signal<string[]>;
  onQuery: (value: string) => void;
  onFoldStatus: (status: string) => void;
  backLabel: string;
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const c = colors();
  return (
    <View
      style={{
        ...grow,
        alignSelf: props.tablet ? "stretch" : "center",
        width: props.tablet ? undefined : "100%",
        maxWidth: props.tablet ? undefined : archiveWidth,
        paddingTop: space[20],
        paddingHorizontal: props.tablet ? space[20] : 0,
        gap: space[12],
      }}
    >
      <View style={{ ...row, gap: space[8] }}>
        <View
          style={{ ...row, flex: 1, gap: space[4], alignItems: "baseline" }}
        >
          <Label weight={weight.strong}>{uiText("archivedTitle")}</Label>
          <Label variant="small" tone="muted">
            {props.count}
          </Label>
        </View>
        <View
          role="button"
          accessibilityLabel={props.backLabel}
          onPress={props.onBack}
          hoverStyle={{ backgroundColor: c().selected }}
          style={{
            ...row,
            height: space[24],
            paddingHorizontal: space[8],
            gap: space[4],
            cursor: "pointer",
          }}
        >
          <Icon name="arrowLeft" size={icon.sm} />
          <Label variant="small">{props.backLabel}</Label>
        </View>
      </View>
      <SearchField
        label={uiText("searchTitleOrNumber")}
        placeholder={uiText("overviewSearch")}
        clearLabel={uiText("clearSearch")}
        value={props.query}
        compact
        onChange={props.onQuery}
        style={{ flexShrink: 0 }}
      />
      <View
        style={{
          ...grow,
          marginBottom: space[12],
          borderWidth: 1,
          borderColor: c().border,
        }}
      >
        <If
          when={props.items.length}
          else={
            <EmptyState
              size="page"
              width="wide"
              status={props.load.shown()}
              loading={<TaskListSkeleton label={uiText("loadingTasks")} />}
              error={{
                title: uiText("tasksDidNotLoad"),
                description: props.load.why(),
                retry: props.load.retry,
                retrying: props.load.retrying(),
              }}
              empty={
                props.count
                  ? {
                      title: uiText("noArchivedTasksMatchQuery", {
                        query: props.query.trim(),
                      }),
                      actions: [
                        {
                          label: uiText("clearSearch"),
                          onPress: () => props.onQuery(""),
                        },
                      ],
                    }
                  : {
                      title: uiText("noArchivedTasks"),
                      description: uiText("noArchivedTasksDescription"),
                    }
              }
              announce={props.count > 0}
            />
          }
        >
          <TaskWorkspaceList
            layout={props.layout}
            view="List"
            items={props.items}
            groupByParent={false}
            foldedParents={props.foldedParents}
            expanded={props.expanded}
            onFoldStatus={props.onFoldStatus}
            onOpen={props.onOpen}
          />
        </If>
      </View>
    </View>
  );
}
