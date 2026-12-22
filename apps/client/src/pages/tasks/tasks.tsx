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
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Field,
  grow,
  Header,
  Icon,
  Label,
  row,
  textFaces,
  textStyle,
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
import { Segmented } from "./segmented";
import { StatusDot } from "../../components/status-dot";
import { TaskListSkeleton } from "./skeleton";
import { TaskGlyph } from "./status";
import { ViewMenu } from "./view-menu";
import { type ActiveFilter, FilterBar } from "../../ui/filter-bar";
import { TaskWorkspaceBoard } from "./workspace-board";
import { TaskWorkspaceList } from "./workspace-list";
import { PhoneSectorStrip, TaskWorkspaceOverview } from "./workspace-overview";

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
  hidden?: boolean;
  /** Off for a project where no task can be started (one on an SSH host): New is closed, and says why. */
  canCreate?: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
}) {
  const host = useHost();
  const c = colors();
  const type = textFaces();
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
          host.call("tasks", "update", { taskId: id, status }),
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
  const listGrouping = signal<"Part of" | "Status">("Part of");
  const foldedParents = signal<string[]>([]);
  const query = signal("");
  const archive = signal(false);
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
  const inProject = (task: BoardTaskView) =>
    !own() || projectsOf(task).includes(own()!);
  /** The Project filter's choice, on the board; the page's own project is not offered there. */
  const inFilter = (task: BoardTaskView) =>
    !project() || projectsOf(task).includes(project());
  const shown = () =>
    (archive()
      ? host.list<BoardTaskView>("tasks", "archived")
      : host.tasks()
    ).filter(inProject);
  const parents = () => shown().filter((entry) => entry.subtasks?.total);
  const archivedCount = () =>
    host.list<BoardTaskView>("tasks", "archived").filter(inProject).length;
  /** The projects with a task on the board, for the Project filter; the one chosen stays in it
   * when its last task leaves the board, so the filter still says which is chosen. */
  const projectsWithTasks = () => {
    // Every project a task works in, in any position: a task of several is under each of them.
    const ids = new Set(shown().flatMap(projectsOf));
    if (project()) ids.add(project());
    return host
      .projects()
      .filter((entry) => entry.kind === "project" && ids.has(entry.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  /** The agents that execute a task on the board, and the one picked, once each. */
  const executors = () => {
    const ids = shown().map(executorOf);
    if (executor()) ids.push(executor());
    return [...new Set(ids)].flatMap((id) => {
      const agent = id ? host.agent(id) : undefined;
      return agent ? [agent] : [];
    });
  };
  // Read by every row, card and plan below: filtered once per change, not on each read.
  const filtered = computed(() => {
    const words = query().trim().toLowerCase();
    return shown().filter(
      (task) =>
        (!executor() || executorOf(task) === executor()) &&
        (!part() || task.parentId === part() || task.id === part()) &&
        inFilter(task) &&
        `${task.title} #${task.number}`.toLowerCase().includes(words),
    );
  });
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
  const activeFilters = () => {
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
  };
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
  return (
    <View testID="task-page" style={{ ...grow, backgroundColor: c().canvas }}>
      <If
        when={!props.condensed}
        else={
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
              tooltip={canCreate() ? undefined : uiText("projectRemoteNoTasks")}
              onPress={props.onCreate}
            />
          </Header>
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
            <If when={!archive()} else={<View style={{ flex: 1 }} />}>
              <View
                style={
                  tablet()
                    ? {
                        ...row,
                        flex: 1,
                        minWidth: 0,
                        gap: space[4],
                        marginLeft: space[4],
                      }
                    : {
                        ...row,
                        width: searchWidth,
                        height: control.sm,
                        paddingHorizontal: space[8],
                        gap: space[8],
                        marginRight: space[8],
                        flexShrink: 0,
                      }
                }
              >
                <Icon name="search" size={icon.sm} tone="muted" />
                <Field
                  label={uiText("searchTasks")}
                  placeholder={uiText("search")}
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
                    accessibilityLabel={uiText("clearSearch")}
                    onPress={() => query.set("")}
                    hoverStyle={{ backgroundColor: c().selected }}
                    style={{
                      width: space[20],
                      height: space[20],
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                    }}
                  >
                    <Icon name="close" size={icon.sm} />
                  </View>
                </If>
              </View>
            </If>
            <View style={{ ...row, gap: tablet() ? space[12] : space[8] }}>
              <If when={!archive()}>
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
                        host.agentDisplay(executor())?.name ??
                        uiText("executor")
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
                      projectsWithTasks().length
                        ? undefined
                        : uiText("noProjectTasksYet")
                    }
                    trigger={
                      <FilterTrigger
                        tablet={tablet()}
                        active={projectOpen()}
                        label={projectLabel()}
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
                  empty={
                    parents().length ? undefined : uiText("noParentTasksYet")
                  }
                  trigger={
                    <FilterTrigger
                      tablet={tablet()}
                      active={partOpen()}
                      label={partLabel()}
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
                        leading={
                          <TaskGlyph status={entry().status} size={icon.sm} />
                        }
                        checked={part() === entry().id}
                        onSelect={() => part.set(entry().id)}
                      />
                    )}
                  </Each>
                </TaskMenu>
              </If>
              <ArchiveToggle
                tablet={tablet()}
                label={uiText("archived", {
                  length: archivedCount(),
                })}
                selected={archive()}
                onPress={() => {
                  query.set("");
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
      <If when={!archive() && filtered().length > 0}>
        <FilterBar
          items={activeFilters()}
          clear={clearFilters}
          style={{ paddingHorizontal: space[16], paddingVertical: space[4] }}
        />
      </If>
      <If
        when={archive() && !phone() && !props.condensed}
        else={
          <>
            <If
              when={filtered().length && load.status() === "ready"}
              else={
                <EmptyState
                  size="page"
                  width="wide"
                  status={load.shown()}
                  loading={<TaskListSkeleton label={uiText("loadingTasks")} />}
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
                      <View style={grow}>
                        <If
                          when={
                            !own() &&
                            !archive() &&
                            projectsWithTasks().length > 0
                          }
                        >
                          <PhoneSectorStrip
                            projects={projectsWithTasks()}
                            tasks={shown()}
                            selectedProject={project()}
                            onSelectProject={(id) =>
                              project.set(project() === id ? "" : id)
                            }
                          />
                        </If>
                        <PhoneTaskList
                          tasks={filtered()}
                          onOpen={props.onOpen}
                        />
                      </View>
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
                  when={shownView() === "Overview" && !archive()}
                  else={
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
                  }
                >
                  <TaskWorkspaceOverview
                    hidden={props.hidden}
                    layout={props.layout}
                    items={filtered()}
                    selected={props.selected}
                    activeExecutor={executor()}
                    onToggleExecutor={(agentId) =>
                      executor.set(executor() === agentId ? "" : agentId)
                    }
                    onOpen={props.onOpen}
                  />
                </If>
              </If>
            </If>
          </>
        }
      >
        {/* None of the board's filters applies here: their triggers are not drawn in this view, and
            the executor's and the part-of's do not apply either. The search alone narrows it. */}
        <ArchivedTasks
          load={load}
          tablet={tablet()}
          count={archivedCount()}
          items={shown().filter((task) =>
            `${task.title} #${task.number}`
              .toLowerCase()
              .includes(query().trim().toLowerCase()),
          )}
          query={query()}
          onQuery={query.set}
          expanded={expanded()}
          foldedParents={foldedParents}
          onFoldStatus={collapse}
          onBack={() => {
            query.set("");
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
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const c = colors();
  const type = textFaces();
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
          accessibilityLabel={uiText("backToBoard")}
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
          <Label variant="small">{uiText("backToBoard")}</Label>
        </View>
      </View>
      <View
        style={{
          ...row,
          height: control.lg,
          paddingHorizontal: space[12],
          gap: space[8],
          borderWidth: 1,
          borderColor: c().border,
          flexShrink: 0,
        }}
      >
        <Icon name="search" size={icon.sm} tone="muted" />
        <Field
          label={uiText("searchTitleOrNumber")}
          placeholder={uiText("searchTitleOrNumber")}
          value={props.query}
          onChange={props.onQuery}
          style={{
            flex: 1,
            minWidth: 0,
            height: control.md,
            paddingHorizontal: 0,
            paddingVertical: 0,
            borderWidth: 0,
            backgroundColor: "transparent",
            ...textStyle(type("small")),
          }}
        />
      </View>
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
