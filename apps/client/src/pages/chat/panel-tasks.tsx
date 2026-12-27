import {
  executorOf,
  type BoardTaskStatus,
  type BoardTaskView,
  type TaskWaitView,
} from "@yuki/client-contracts";

import { computed, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import { hasProjectChats } from "../../services/project-chats";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { taskInProject } from "../../services/bindings";
import {
  Disclosure,
  colors,
  Icon,
  Label,
  row,
  Screen,
  dotSize,
  StatusDot,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { taskTime } from "../tasks/facts";
import {
  statusName,
  SubtaskSegments,
  subtasksOf,
  TaskGlyph,
  TaskStatus,
} from "../tasks/status";
import { cardUsage, UsageLine, usageShown, useLiveRate } from "../tasks/usage";
import {
  latestChange,
  needingYou,
  parentOpen,
  setParentOpen,
  taskRoots,
  treeRows,
} from "./panel-tree";
import { SectionHeading, ViewAll } from "./section-heading";

const closed = (task: BoardTaskView): boolean =>
  task.status === "done" || task.status === "cancelled";

/**
 * A root waits on you when it is in review or blocked, or a subtask under it is. Subtasks start
 * folded, and the rank follows `needingYou` whether or not the parent is open, so opening it does
 * not reshuffle the list.
 */
const waitsOnYou = (task: BoardTaskView, all: BoardTaskView[]): boolean =>
  task.status === "in_review" ||
  task.status === "blocked" ||
  needingYou(task, all) > 0;

/** A parent's fold: its subtasks under it, or not. */
export function SubtaskToggle(props: {
  task: BoardTaskView;
  open: boolean;
  onToggle: () => void;
  /** The side of its square: bigger on a phone, for a thumb. */
  size?: number;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={uiText(props.open ? "subtasksHide" : "subtasksShow", {
        title: props.task.title,
      })}
      accessibilityState={{ expanded: props.open }}
      onPress={props.onToggle}
      hoverStyle={{ backgroundColor: c().strong }}
      style={{
        ...row,
        justifyContent: "center",
        width: props.size ?? control.sm,
        height: props.size ?? control.sm,
        marginRight: -space[8],
        flexShrink: 0,
        cursor: "pointer",
      }}
    >
      <View
        style={{ transform: props.open ? [{ rotate: "180deg" }] : undefined }}
      >
        <Icon name="down" size={icon.sm} tone="muted" />
      </View>
    </View>
  );
}

/** A parent's progress: a segment per subtask, then how many are done. */
export function SubtaskProgress(props: {
  task: BoardTaskView;
  width?: number;
}): JSX.Element {
  const host = useHost();
  return (
    <>
      <SubtaskSegments
        subtasks={subtasksOf(host.tasks(), props.task)}
        width={props.width}
      />
      <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
        {`${props.task.subtasks?.done ?? 0}/${props.task.subtasks?.total ?? 0}`}
      </Label>
    </>
  );
}

/** A task's row in the context panel's list. */
const contextRowHeight = 32;

/** Whose tasks a panel lists, on this host's version: a project's (its main chat) or one chat's. */
export type TaskScope = "project" | "chat";
const taskScopeLabel = (
  scope: TaskScope | undefined,
): "projectTasksLabel" | "chatTasksLabel" | "tasks2" =>
  scope === "project"
    ? "projectTasksLabel"
    : scope === "chat"
      ? "chatTasksLabel"
      : "tasks2";

const progressOrder: BoardTaskStatus[] = [
  "blocked",
  "in_progress",
  "in_review",
  "later",
  "todo",
  "backlog",
];

/** The Context tab's Tasks section: open tasks, each parent folded over its subtasks. */
export function ContextTasks(props: {
  tasks: BoardTaskView[];
  /** The project's tasks, for a main chat; a topic's are only its own. */
  projectId?: string | undefined;
  /** What the list is called: the project's tasks, or this chat's. Left out: the chat's, unnamed (an older host). */
  scope?: TaskScope | undefined;
  onTask: (id: string) => void;
  /** To the Tasks tab, which also lists the closed ones and those past the first few. */
  onViewAll: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const load = useLoadState({ targets: () => ["tasks"] });
  const progress = (): boolean =>
    props.scope === "project" && hasProjectChats(host);
  const all = (): BoardTaskView[] => (progress() ? props.tasks : host.tasks());
  const listed = computed(() =>
    props.tasks.filter(
      (task) =>
        task.archivedAt === undefined ||
        task.archivedAt === null ||
        !Boolean(task.archivedAt),
    ),
  );
  const open = computed(() =>
    taskRoots(
      listed().filter((task) => !closed(task)),
      all(),
    ),
  );
  const shown = computed(() => {
    const { roots } = open();
    if (!progress()) {
      return [...roots].sort((a, b) => a.number - b.number).slice(0, 6);
    }
    // Keep live work above the backlog even when the project has many older tasks.
    const tasks = all();
    return roots
      .map((task) => ({
        task,
        rank: progressOrder.indexOf(task.status),
        at:
          task.subtasks?.total !== undefined && Boolean(task.subtasks?.total)
            ? latestChange(task, tasks)
            : task.updatedAt,
      }))
      .sort(
        (a, b) =>
          a.rank - b.rank || b.at - a.at || b.task.number - a.task.number,
      )
      .slice(0, 6)
      .map((entry) => entry.task);
  });
  const rows = () => treeRows(shown(), open().revealed, all());
  return (
    <View>
      <SectionHeading
        label={uiText(taskScopeLabel(props.scope))}
        count={open().roots.length}
      >
        <If when={taskRoots(listed(), all()).roots.length > shown().length}>
          <ViewAll label={uiText("tasksViewAll")} onPress={props.onViewAll} />
        </If>
      </SectionHeading>
      <Each of={rows()} key={(entry) => entry.task.id}>
        {(entry): JSX.Element => (
          <If
            when={progress()}
            else={
              <View
                role="button"
                accessibilityLabel={entry().task.title}
                onPress={() => {
                  props.onTask(entry().task.id);
                }}
                hoverStyle={{ backgroundColor: c().selected }}
                style={{
                  ...row,
                  height: contextRowHeight,
                  // Under the parent's number: its mark and the gap, a step per level.
                  paddingLeft: space[12] + entry().depth * (icon.sm + space[8]),
                  paddingRight: space[12],
                  gap: space[8],
                  borderBottomWidth: 1,
                  borderColor: c().border,
                  cursor: "pointer",
                }}
              >
                <TaskGlyph status={entry().task.status} size={icon.sm} />
                <Label variant="caption" tone="muted" mono>
                  {`#${entry().task.number}`}
                </Label>
                <Label
                  variant="small"
                  weight={weight.medium}
                  lines={1}
                  style={{ flex: 1 }}
                >
                  {entry().task.title}
                </Label>
                <If
                  when={entry().parent}
                  else={
                    <>
                      <TaskStatus task={entry().task} />
                      <Icon name="right" size={icon.sm} tone="muted" />
                    </>
                  }
                >
                  <If
                    when={
                      !entry().open && needingYou(entry().task, host.tasks())
                    }
                  >
                    <StatusDot color={c().warning} />
                  </If>
                  <SubtaskProgress task={entry().task} />
                  <SubtaskToggle
                    task={entry().task}
                    open={entry().open}
                    onToggle={() => {
                      setParentOpen(entry().task.id, !entry().open);
                    }}
                  />
                </If>
              </View>
            }
          >
            <View style={{ paddingLeft: entry().depth * (icon.sm + space[8]) }}>
              <TaskRow
                task={entry().task}
                progress
                toggle={
                  entry().parent
                    ? {
                        open: entry().open,
                        onToggle: () => {
                          setParentOpen(entry().task.id, !entry().open);
                        },
                      }
                    : undefined
                }
                onPress={() => {
                  props.onTask(entry().task.id);
                }}
              />
            </View>
          </If>
        )}
      </Each>
      <If when={!shown().length}>
        <EmptyState
          size="row"
          status={props.tasks.length ? "empty" : load.shown()}
          loading={uiText("loadingTasks")}
          error={{
            title: uiText("tasksDidNotLoad"),
            retry: load.retry,
            retrying: load.retrying(),
          }}
          empty={{
            title: props.tasks.length
              ? uiText("noOpenTasks")
              : uiText("noTasksYet"),
          }}
          style={{
            paddingHorizontal: space[12],
            paddingVertical: space[12],
          }}
        />
      </If>
    </View>
  );
}

/** The Tasks tab's side inset, on each part rather than the whole, so rows can reach both edges. */
const inset = space[12];

/** A task's row in the Tasks tab, and how far the line naming what it waits for runs. */
const taskRowHeight = 52;
const waitingWidth = 160;
/** A subtask's row under its parent in the Tasks tab. */
const subtaskRowHeight = 36;

const folded = [
  ["done", "taskCompletedCount"],
  ["cancelled", "taskCancelledCount"],
] as const;

/**
 * The Tasks tab: this group's unarchived tasks, whoever runs them; the project's own where the
 * chat is the project's main chat, said so in the heading. Open ones are one list, those
 * waiting on you first, and within that by when anything in the task last changed. Done and
 * cancelled stay folded underneath, newest first when opened.
 */
export function TasksTab(props: {
  conversationId: string;
  /** The project's tasks, for a main chat; left out, the chat's own. */
  projectId?: string | undefined;
  /** As `ContextTasks`'s. */
  scope?: TaskScope | undefined;
  onTask: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const load = useLoadState({ targets: () => ["tasks"] });
  const open = signal<BoardTaskStatus[]>([]);
  const tasks = (): BoardTaskView[] =>
    host
      .tasks()
      .filter((task) => {
        if (
          task.archivedAt !== undefined &&
          task.archivedAt !== null &&
          Boolean(task.archivedAt)
        ) {
          return false;
        }
        return props.projectId !== undefined && props.projectId !== ""
          ? taskInProject(task, props.projectId)
          : task.conversationId === props.conversationId;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  // Parents with their subtasks under them. Open roots wait on you first; every band is newest
  // first, and a parent's time is its newest subtask's.
  const tree = (): { roots: BoardTaskView[]; revealed: Set<string> } =>
    taskRoots(tasks(), host.tasks());
  const roots = (): BoardTaskView[] => {
    const all = host.tasks();
    return tree()
      .roots.map((task) => ({ task, at: latestChange(task, all) }))
      .sort((a, b) => b.at - a.at)
      .map((entry) => entry.task);
  };
  const openRoots = (): BoardTaskView[] => {
    const all = host.tasks();
    // `roots` is already newest first. A stable sort keeps that order inside each band.
    return roots()
      .filter((task) => !closed(task))
      .sort((a, b) => Number(waitsOnYou(b, all)) - Number(waitsOnYou(a, all)));
  };
  const branch = (task: BoardTaskView): JSX.Element => (
    <TaskBranch
      task={task}
      depth={0}
      revealed={tree().revealed}
      onTask={props.onTask}
    />
  );
  return (
    // No side padding here: each part carries its own, so the rows can reach both edges.
    <View>
      <If when={props.scope}>
        <View style={{ paddingHorizontal: inset, paddingTop: space[8] }}>
          <Label variant="caption" tone="muted">
            {uiText(taskScopeLabel(props.scope))}
          </Label>
        </View>
      </If>
      <Each of={openRoots()} key={(task) => task.id}>
        {(task) => branch(task())}
      </Each>
      <Each of={folded}>
        {(group, index) => {
          const items = (): BoardTaskView[] =>
            roots().filter((task) => task.status === group()[0]);
          const expanded = (): boolean => open().includes(group()[0]);
          return (
            <If when={items().length}>
              <Disclosure.Root
                open={expanded}
                animated
                onOpenChange={(next) => {
                  open.set(
                    next
                      ? [...open(), group()[0]]
                      : open().filter((status) => status !== group()[0]),
                  );
                }}
              >
                <Disclosure.Trigger
                  label={uiText(group()[1], {
                    count: items().length,
                  })}
                  style={{
                    height: control.md,
                    gap: space[8],
                    paddingTop: index() ? 0 : space[8],
                    paddingHorizontal: inset,
                  }}
                >
                  <TaskGlyph status={group()[0]} size={icon.sm} />
                  <Label variant="small">
                    {uiText(group()[1], { count: items().length })}
                  </Label>
                </Disclosure.Trigger>
                <Disclosure.Content>
                  <Each of={items()} key={(task) => task.id}>
                    {(task) => branch(task())}
                  </Each>
                </Disclosure.Content>
              </Disclosure.Root>
            </If>
          );
        }}
      </Each>
      <If when={!tasks().length}>
        <EmptyState
          size="row"
          status={load.shown()}
          loading={uiText("loadingTasks")}
          error={{
            title: uiText("tasksDidNotLoad"),
            retry: load.retry,
            retrying: load.retrying(),
          }}
          empty={{
            title:
              props.projectId !== undefined && props.projectId !== ""
                ? uiText("projectNoTasksYet")
                : uiText("noTasksInThisGroupYet"),
          }}
          style={{ paddingHorizontal: inset, paddingVertical: space[12] }}
        />
      </If>
    </View>
  );
}

/** The live rate of a task's run going, before its running time. */
function PanelRate(props: { task: BoardTaskView }): JSX.Element {
  const rate = useLiveRate(() =>
    usageShown() ? props.task.usage?.liveSessionId : undefined,
  );
  return (
    <If when={rate()}>
      {(value) => (
        <Label variant="small" tone="green" style={{ flexShrink: 0 }}>
          {uiText("usageRate", { rate: value().toFixed(1) })}
        </Label>
      )}
    </If>
  );
}

/** A task and, when it is open, its subtasks under it, each its own branch. */
function TaskBranch(props: {
  task: BoardTaskView;
  depth: number;
  revealed: Set<string>;
  onTask: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const children = (): BoardTaskView[] => subtasksOf(host.tasks(), props.task);
  const open = (): boolean =>
    parentOpen(props.task.id, props.revealed.has(props.task.id));
  const toggle = (): { open: boolean; onToggle: () => void } | undefined =>
    children().length
      ? {
          open: open(),
          onToggle: () => {
            setParentOpen(props.task.id, !open());
          },
        }
      : undefined;
  return (
    <>
      <If
        when={props.depth === 0}
        else={
          <SubtaskRow
            task={props.task}
            depth={props.depth}
            toggle={toggle()}
            onPress={() => {
              props.onTask(props.task.id);
            }}
          />
        }
      >
        <TaskRow
          task={props.task}
          toggle={toggle()}
          onPress={() => {
            props.onTask(props.task.id);
          }}
        />
      </If>
      <If when={open() && children().length}>
        <Each of={children()} key={(task) => task.id}>
          {(child) => (
            <TaskBranch
              task={child()}
              depth={props.depth + 1}
              revealed={props.revealed}
              onTask={props.onTask}
            />
          )}
        </Each>
      </If>
    </>
  );
}

/** A subtask under its open parent: its mark, number, title and status, a step in. */
function SubtaskRow(props: {
  task: BoardTaskView;
  depth: number;
  toggle?: { open: boolean; onToggle: () => void } | undefined;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.task.title}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        height: subtaskRowHeight,
        gap: space[8],
        flexShrink: 0,
        // Under the parent's title: the inset, its mark and the gap, a step per level.
        paddingLeft: inset + (icon.sm + space[8]) * props.depth,
        paddingRight: inset,
        cursor: "pointer",
      }}
    >
      <TaskGlyph status={props.task.status} size={icon.sm} />
      <Label variant="caption" tone="muted" mono style={{ flexShrink: 0 }}>
        {`#${props.task.number}`}
      </Label>
      <Label
        variant="small"
        weight={weight.medium}
        lines={1}
        style={{ flex: 1 }}
      >
        {props.task.title}
      </Label>
      <If when={props.toggle} else={<TaskStatus task={props.task} />}>
        {(toggle) => (
          <>
            <SubtaskProgress task={props.task} />
            <SubtaskToggle
              task={props.task}
              open={toggle().open}
              onToggle={toggle().onToggle}
            />
          </>
        )}
      </If>
    </View>
  );
}

function TaskRow(props: {
  /** Project Leader sidebar: status at a glance, usage details in the Tasks tab. */
  progress?: boolean;
  task: BoardTaskView;
  /** A parent's fold, beside its progress. */
  toggle?: { open: boolean; onToggle: () => void } | undefined;
  onPress: () => void;
}): JSX.Element {
  const layout = Screen();
  const host = useHost();
  const c = colors();
  const task = (): BoardTaskView => props.task;
  // A parent's time is its newest subtask's: what moved in it last.
  const changed = (): string =>
    taskTime({ ...task(), updatedAt: latestChange(task(), host.tasks()) });
  const waiting = (): number =>
    props.progress !== true && props.toggle && !props.toggle.open
      ? needingYou(task(), host.tasks())
      : 0;
  const executor = (): string | undefined =>
    host.agentDisplay(executorOf(task()))?.name;
  // `taskTime`, not the routines' `runAgo`: a task's line says its own words ("Just now", "3 hours
  // ago", the date once it is a day old), and it says them without a relative-time formatter.
  const meta = (): string =>
    [`#${task().number}`, executor(), changed()].filter(Boolean).join(" · ");
  const waitingFor = (): TaskWaitView | undefined =>
    task().status === "todo" ? task().waitingOn?.[0] : undefined;
  const minutes = (): number =>
    Math.max(0, Math.floor((Date.now() - task().updatedAt) / 60_000));
  return (
    <View
      role="button"
      accessibilityLabel={task().title}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        height: taskRowHeight,
        gap: space[8],
        flexShrink: 0,
        paddingHorizontal: inset,
        // A line under every row, as the Context tab's rows: the row reaches both edges, so the
        // line and the hover do too.
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: "pointer",
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <View style={{ ...row, gap: space[8], minWidth: 0 }}>
          <TaskGlyph
            status={task().status}
            size={icon.sm}
            testID={`panel-task-glyph-${task().number}`}
          />
          <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
            {task().title}
          </Label>
        </View>
        <View
          style={{
            ...row,
            minWidth: 0,
            paddingLeft: icon.sm + space[8],
          }}
        >
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flexShrink: 0 }}
          >
            {meta()}
          </Label>
          <If when={waiting()}>
            <Label
              variant="caption"
              tone="muted"
              style={{ flexShrink: 0, marginHorizontal: space[4] }}
            >
              ·
            </Label>
            <Label variant="caption" tone="warning" style={{ flexShrink: 0 }}>
              {uiText("subtasksNeedYou", { count: waiting() })}
            </Label>
          </If>
          <If
            when={props.progress !== true && usageShown() && cardUsage(task())}
          >
            <Label
              variant="caption"
              tone="muted"
              style={{ flexShrink: 0, marginHorizontal: space[4] }}
            >
              ·
            </Label>
            <UsageLine
              task={task()}
              variant="caption"
              model={layout() === "desktop"}
              tone="mutedInk"
              style={{ flexShrink: 1 }}
            />
          </If>
        </View>
      </View>
      <If when={props.progress !== true && !Boolean(task().subtasks?.total)}>
        <PanelRate task={task()} />
      </If>
      <If when={props.progress && !Boolean(task().subtasks?.total)}>
        <TaskStatus task={task()} />
      </If>
      <If when={task().subtasks?.total}>
        <SubtaskProgress task={task()} width={dotSize} />
      </If>
      <If when={props.toggle}>
        {(toggle) => (
          <SubtaskToggle
            task={task()}
            open={toggle().open}
            onToggle={toggle().onToggle}
          />
        )}
      </If>
      <If when={props.progress !== true && !Boolean(task().subtasks?.total)}>
        <If when={waitingFor()}>
          {(wait) => (
            <View
              style={{
                ...row,
                gap: space[4],
                flexShrink: 1,
                maxWidth: waitingWidth,
              }}
            >
              <Icon name="lock" size={icon.sm} tone="muted" />
              <Label variant="small" tone="muted" lines={1}>
                {wait().title}
              </Label>
            </View>
          )}
        </If>
        <If when={task().status === "in_progress"}>
          <View style={{ ...row, gap: space[4] }}>
            <StatusDot color={c().blue} />
            <Label variant="small" tone="blue">
              {uiText("minutesShort", { count: minutes() })}
            </Label>
          </View>
        </If>
        <If
          when={
            task().status === "in_review" ||
            task().status === "blocked" ||
            task().status === "done" ||
            task().status === "cancelled"
          }
        >
          <TaskStatus task={task()} />
        </If>
        <If
          when={
            (task().status === "todo" && !waitingFor()) ||
            task().status === "later"
          }
        >
          <Label variant="small" tone="muted">
            {statusName(task().status)}
          </Label>
        </If>
      </If>
    </View>
  );
}
