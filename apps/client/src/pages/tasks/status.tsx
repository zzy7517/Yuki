import type {
  BoardTaskStatus,
  BoardTaskView,
  TaskWaitView,
} from "@yuki/client-contracts";
import { View, type ViewRef, type JSX } from "nsh";

import {
  TaskGlyph,
  TaskSwarmMark,
  tones,
  progressColor,
} from "../../components/task-marks";

import { uiText } from "../../i18n";
import {
  Badge,
  Card,
  Disclosure,
  Icon,
  Caption,
  colors,
  focusRing,
  Label,
  row,
  icon,
  space,
  weight,
  StatusDot,
  ActionLink,
} from "../../ui";

import { useHost } from "../../services/host";
import { dispatchLabel } from "./dispatch";
import { runLine, runTone, runUnderWay } from "./facts";
import { runStateText } from "../../services/task-run-state";
import { UsageLine } from "./usage";
import { statusName } from "../../services/task-facts";

export {
  TaskGlyph,
  TaskSwarmMark,
  tones,
  progressColor,
} from "../../components/task-marks";
export { statusName, taskNeedsAttention } from "../../services/task-facts";

/** A task can stay in the in-progress column after its run ends. */
export function TaskRunLine(props: {
  task: BoardTaskView;
  variant: "small" | "caption";
}): JSX.Element {
  const host = useHost();
  const c = colors();
  return (
    <View style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}>
      <If when={runUnderWay(props.task)}>
        <StatusDot
          testID={`run-dot:${props.task.id}`}
          color={c().blue}
          running
        />
      </If>
      <If when={props.task.runStatus === "failed"}>
        <StatusDot color={c().red} failed />
      </If>
      <Label
        variant={props.variant}
        tone={runTone(props.task)}
        lines={1}
        style={{ flexShrink: 1, minWidth: 0 }}
      >
        {runLine(props.task, host)}
      </Label>
    </View>
  );
}

const statusHints = {
  backlog: "statusHintBacklog",
  todo: "statusHintTodo",
  in_progress: "statusHintInProgress",
  in_review: "statusHintInReview",
  later: "statusHintLater",
  done: "statusHintDone",
  blocked: "statusHintBlocked",
  cancelled: "statusHintCancelled",
} as const satisfies Record<BoardTaskStatus, Parameters<typeof uiText>[0]>;

/** What moving a task to a status does, under its name in the status menu. */
export function statusHint(status: BoardTaskStatus, waiting = 0): string {
  if (status === "cancelled" && waiting) {
    return uiText(
      waiting === 1
        ? "statusHintCancelledDependent"
        : "statusHintCancelledDependents",
      { count: waiting },
    );
  }
  return uiText(statusHints[status]);
}

export function TaskStatus(props: { task: BoardTaskView }): JSX.Element {
  const waiting = (): boolean =>
    Boolean(props.task.waitingOn?.length && props.task.status === "todo");
  return (
    <Badge
      label={
        waiting()
          ? uiText("waitingForPrerequisites")
          : statusName(props.task.status)
      }
      textTone={waiting() ? "mutedInk" : tones[props.task.status]}
      leading={
        waiting() ? (
          <Icon name="lock" size={icon.sm} tone="mutedInk" />
        ) : (
          <TaskGlyph status={props.task.status} size={icon.sm} />
        )
      }
    />
  );
}

/** A parent's subtasks, oldest first, each as one coloured segment. */
export function subtasksOf(
  tasks: BoardTaskView[],
  parent: BoardTaskView,
): BoardTaskView[] {
  return tasks
    .filter(
      (task) => task.parentId === parent.id && task.status !== "cancelled",
    )
    .sort((a, b) => a.number - b.number);
}

export function SubtaskSegments(props: {
  subtasks: BoardTaskView[];
  width?: number;
  gap?: number;
}): JSX.Element {
  const c = colors();
  return (
    <View style={{ ...row, gap: props.gap ?? 1, flexShrink: 0 }}>
      <Each of={props.subtasks} key={(task) => task.id}>
        {(task) => (
          <View
            style={{
              width: props.width ?? space[4],
              height: space[4],
              backgroundColor: progressColor(task().status, c()),
            }}
          />
        )}
      </Each>
    </View>
  );
}

/** The status pill of a task card in the transcript: glyph, then what it waits on. */
function TaskCardStatus(props: { task: BoardTaskView }): JSX.Element {
  const task = (): BoardTaskView => props.task;
  const waitingOn = (): TaskWaitView[] =>
    task().status === "todo" ? (task().waitingOn ?? []) : [];
  const waiting = (): boolean => waitingOn().length > 0;
  const blocked = (): boolean => task().status === "blocked";
  const label = (): string => {
    const waits = waitingOn();
    if (waits.length > 0) {
      const first = waits[0]!;
      return waits.length > 1
        ? uiText("taskWaitingForMore", {
            number: first.number,
            more: waits.length - 1,
          })
        : uiText("taskWaitingForNumber", { number: first.number });
    }
    if (blocked()) {
      return uiText("taskBlockedNeedsDecision");
    }
    const total = task().subtasks?.total;
    return total !== undefined && Boolean(total)
      ? `${statusName(task().status)} · ${task().subtasks?.done ?? 0}/${total}`
      : statusName(task().status);
  };
  return (
    <Badge
      label={label()}
      textTone={
        waiting() ? "mutedInk" : blocked() ? "ink" : tones[task().status]
      }
      leading={
        waiting() ? (
          <Icon name="lock" size={icon.sm} tone="mutedInk" />
        ) : (
          <TaskGlyph status={task().status} size={icon.sm} />
        )
      }
      style={{ flexShrink: 1, minWidth: 0 }}
    />
  );
}

function runText(task: BoardTaskView): string {
  if (task.status === "done") {
    return uiText("taskRunDone");
  }
  return task.runStatus
    ? runStateText(task.runStatus, "log")
    : statusName(task.status);
}

/** Format a parent task's Now / Then summary line from its subtasks. */
export function planNowThen(
  subtasks: readonly BoardTaskView[],
  options: { includeThen?: boolean } = {},
): string {
  const now = subtasks.find((task) => task.status === "in_progress");
  const then =
    options.includeThen === false
      ? undefined
      : subtasks.find(
          (task) => task.status === "todo" || task.status === "backlog",
        );
  return [
    now && uiText("taskNow", { title: now.title }),
    then && uiText("taskThen", { title: then.title }),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * A task card in the transcript. Its head line folds it, as a turn's process and a draft fold:
 * chevron, status, kind, number, title and status pill. The number and title are the way to the
 * task, and so is the body under the head while the card is open; pressing them is spent there and
 * does not also fold the card.
 */
/** A summary row's link to its task, at its narrowest; the segments of a parent's progress. */
const openMinWidth = 48;
const segmentWidth = 44;

const kind = (): string => uiText("taskKind");

export function TaskSummary(props: {
  task: BoardTaskView;
  subtasks?: BoardTaskView[];
  /** The phone transcript says the kind "Task" rather than "Task card". */
  phone?: boolean;
  /** Whether the body under the head line shows. */
  open: boolean;
  onToggle: () => void;
  controlRef?: (node: ViewRef) => void;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const subtasks = (): BoardTaskView[] => props.subtasks ?? [];
  const plan = (): string => planNowThen(subtasks());
  const openTask = (): string =>
    uiText("taskCardOpenTask", { number: props.task.number });
  return (
    <Card style={{ alignSelf: "stretch" }}>
      <Disclosure.Root open={() => props.open} onOpenChange={props.onToggle}>
        {/* The card's head folds its body: a disclosure, arrow first (docs/DESIGN.md §12). */}
        <Disclosure.Trigger
          controlRef={props.controlRef}
          label={`${kind()} #${props.task.number} ${props.task.title}`}
          style={{
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            gap: space[8],
          }}
        >
          <TaskGlyph status={props.task.status} size={icon.sm} />
          <Caption text={kind()} style={{ color: c().faint, flexShrink: 0 }} />
          <ActionLink
            openWith="app"
            accessibilityLabel={openTask()}
            onPress={() => {
              props.onPress();
            }}
            focusVisibleStyle={focusRing(c())}
            style={{
              ...row,
              gap: space[8],
              flex: 1,
              minWidth: openMinWidth,
              cursor: "pointer",
            }}
          >
            <Label variant="small" tone="muted" mono>
              {`#${props.task.number}`}
            </Label>
            <Label
              variant="small"
              weight={weight.regular}
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {props.task.title}
            </Label>
          </ActionLink>
          <TaskSwarmMark
            executionMode={props.task.executionMode}
            labeled
            testID={`task-card-swarm-${props.task.id}`}
          />
          <TaskCardStatus task={props.task} />
        </Disclosure.Trigger>
        <If when={props.task.dispatch}>
          {(dispatch) => (
            <Label
              variant="caption"
              tone="muted"
              style={{ paddingHorizontal: space[12], paddingBottom: space[8] }}
            >
              {dispatchLabel(dispatch())}
            </Label>
          )}
        </If>
        <Disclosure.Content>
          <View
            onPress={() => {
              props.onPress();
            }}
            focusable={false}
            hoverStyle={{ backgroundColor: c().selected }}
            style={{
              borderTopWidth: 1,
              borderColor: c().border,
              cursor: "pointer",
            }}
          >
            <If
              when={subtasks().length}
              else={
                <View
                  style={{
                    ...row,
                    paddingVertical: space[8],
                    paddingHorizontal: space[12],
                    gap: space[12],
                    justifyContent: "space-between",
                  }}
                >
                  <Label variant="small" tone="muted" style={{ flexShrink: 0 }}>
                    {runText(props.task)}
                  </Label>
                  <UsageLine
                    task={props.task}
                    model={props.phone !== true}
                    rate
                    tone="mutedInk"
                  />
                </View>
              }
            >
              <View
                style={{
                  paddingVertical: space[8],
                  paddingHorizontal: space[12],
                  gap: space[4],
                }}
              >
                <View
                  style={{
                    ...row,
                    gap: space[12],
                    justifyContent: "space-between",
                  }}
                >
                  <SubtaskSegments
                    subtasks={subtasks()}
                    width={segmentWidth}
                    gap={space[4]}
                  />
                  <UsageLine task={props.task} tone="mutedInk" />
                </View>
                <If when={plan()}>
                  <Label variant="caption" tone="muted">
                    {plan()}
                  </Label>
                </If>
              </View>
            </If>
          </View>
        </Disclosure.Content>
      </Disclosure.Root>
    </Card>
  );
}
