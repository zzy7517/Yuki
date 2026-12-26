import type { BoardTaskStatus, BoardTaskView } from "@yuki/client-contracts";
import type { ViewRef } from "nsh";
import { effect, Image, signal, View } from "nsh";
import type { light } from "../../components/theme";
import { Caption, colors, focusRing, Label, row } from "../../components";
import { motion, passing } from "../../components/motion";
import { icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Badge, Card, Disclosure, Icon } from "../../ui";
import { sidebarStatusColor, StatusDot } from "../../components/status-dot";
import { useHost } from "../../services/host";
import { dispatchLabel } from "./dispatch";
import { runLine, runTone, runUnderWay } from "./facts";
import { runStateText } from "./run-state";
import { UsageLine } from "./usage";

/** A task can stay in the in-progress column after its run ends. */
export function TaskRunLine(props: {
  task: BoardTaskView;
  variant: "small" | "caption";
}) {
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

export const statusKeys = {
  backlog: "backlog",
  todo: "taskToDo",
  in_progress: "taskInProgress",
  in_review: "taskInReview",
  later: "taskLater",
  done: "taskCompleted",
  blocked: "taskBlocked",
  cancelled: "taskCancelled",
} as const satisfies Record<BoardTaskStatus, Parameters<typeof uiText>[0]>;

export function statusName(status: BoardTaskStatus) {
  return uiText(statusKeys[status]);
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
export function statusHint(status: BoardTaskStatus, waiting = 0) {
  if (status === "cancelled" && waiting)
    return uiText(
      waiting === 1
        ? "statusHintCancelledDependent"
        : "statusHintCancelledDependents",
      { count: waiting },
    );
  return uiText(statusHints[status]);
}

/** Single authoritative tone table per BoardTaskStatus: text/glyph tone and progress bar tone. */
const statusAppearance = {
  backlog: { tone: "faint", progress: "strong" },
  todo: { tone: "ink", progress: "strong" },
  in_progress: { tone: "blue", progress: "blue" },
  in_review: { tone: "warning", progress: "warning" },
  later: { tone: "muted", progress: "strong" },
  blocked: { tone: "red", progress: "red" },
  done: { tone: "green", progress: "green" },
  cancelled: { tone: "muted", progress: "strong" },
} as const satisfies Record<
  BoardTaskStatus,
  { tone: string; progress: string }
>;

export const tones = {
  backlog: statusAppearance.backlog.tone,
  todo: statusAppearance.todo.tone,
  in_progress: statusAppearance.in_progress.tone,
  in_review: statusAppearance.in_review.tone,
  later: statusAppearance.later.tone,
  blocked: statusAppearance.blocked.tone,
  done: statusAppearance.done.tone,
  cancelled: statusAppearance.cancelled.tone,
} as const;

const statusShapes: Record<BoardTaskStatus, string> = {
  backlog:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-dasharray="2 2"/>',
  todo: '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  in_progress:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 010 13z" fill="currentColor"/>',
  in_review:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M3.6 8C5.2 5.2 10.8 5.2 12.4 8 10.8 10.8 5.2 10.8 3.6 8Z" fill="paper"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/>',
  later:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.6v3.6l2.5 1.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  blocked:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.5 8h7" stroke="white" stroke-width="1.8"/>',
  done: '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.8 8.2 7 10.4l4.2-4.6" fill="none" stroke="white" stroke-width="1.6"/>',
  cancelled:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="m5.5 5.5 5 5m0-5-5 5" stroke="white" stroke-width="1.4"/>',
};

export function taskNeedsAttention(task: BoardTaskView): boolean {
  return (
    !task.archivedAt &&
    ((task.status === "in_review" &&
      (!task.subtasks?.total || !!task.runsWithChildren)) ||
      (task.status === "blocked" &&
        !!task.waitingOn?.some((edge) => edge.state === "cancelled")))
  );
}

export function TaskGlyph(props: {
  sidebar?: boolean;
  status: BoardTaskStatus;
  size?: number;
  tone?: keyof typeof light | undefined;
  testID?: string;
}) {
  const c = colors();
  const shape = (status: BoardTaskStatus, tone?: keyof typeof light) =>
    statusShapes[status]
      .replaceAll(
        "currentColor",
        props.sidebar
          ? sidebarStatusColor(c(), tone ?? tones[status])
          : c()[tone ?? tones[status]],
      )
      .replaceAll("paper", c().canvas);
  // A status becoming another: the one leaving fades off the one arriving (`motion.check`), so
  // a circle turning into a check reads as one mark changing rather than two drawn over each
  // other. The one arriving is there at once, under the one leaving.
  const leaving = signal<BoardTaskStatus | undefined>(undefined);
  // Made when a mark first changes, not before: a board of two hundred cards draws two hundred
  // of these, and a motion nobody plays is a motion nobody pays for.
  let fade: ReturnType<typeof passing> | undefined;
  let shown = props.status;
  effect(() => {
    const next = props.status;
    if (next === shown) return;
    const previous = shown;
    shown = next;
    leaving.set(previous);
    fade ??= passing();
    void fade
      .play(
        {
          keyframes: { opacity: [1, 0] },
          duration: motion.check,
          easing: motion.close,
        },
        true,
      )
      .then(() => {
        if (shown === next) leaving.set(undefined);
      });
  });
  const size = () => props.size ?? icon.sm;
  return (
    <View
      style={{
        width: size(),
        height: size(),
        flexShrink: 0,
        position: "relative",
      }}
    >
      <ShapeImage
        shape={shape(props.status, props.tone)}
        size={size()}
        testID={props.testID}
      />
      <If when={leaving()}>
        {(status) => (
          <View
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              ...fade!.style(),
            }}
          >
            <ShapeImage shape={shape(status())} size={size()} />
          </View>
        )}
      </If>
    </View>
  );
}

function ShapeImage(props: { shape: string; size?: number; testID?: string }) {
  const src = () =>
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${props.shape}</svg>`)}`;
  return (
    <Image
      testID={props.testID}
      src={src()}
      fadeDuration={0}
      style={{
        width: props.size ?? icon.sm,
        height: props.size ?? icon.sm,
        flexShrink: 0,
      }}
    />
  );
}

export function TaskStatus(props: { task: BoardTaskView }) {
  const waiting = () =>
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
export function subtasksOf(tasks: BoardTaskView[], parent: BoardTaskView) {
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
}) {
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
function TaskCardStatus(props: { task: BoardTaskView }) {
  const task = () => props.task;
  const waitingOn = () =>
    task().status === "todo" ? (task().waitingOn ?? []) : [];
  const waiting = () => waitingOn().length > 0;
  const blocked = () => task().status === "blocked";
  const label = () => {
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
    if (blocked()) return uiText("taskBlockedNeedsDecision");
    const total = task().subtasks?.total;
    return total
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

function runText(task: BoardTaskView) {
  if (task.status === "done") return uiText("taskRunDone");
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

/** A subtask's segment in its parent's progress bar: what is not started yet stays neutral. */
export function progressColor(
  status: BoardTaskStatus,
  c: ReturnType<ReturnType<typeof colors>>,
) {
  return c[statusAppearance[status].progress];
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
}) {
  const c = colors();
  const subtasks = () => props.subtasks ?? [];
  const plan = () => planNowThen(subtasks());
  const kind = () => uiText("taskKind");
  const openTask = () =>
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
          <View
            role="link"
            accessibilityLabel={openTask()}
            onPress={() => props.onPress()}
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
          </View>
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
            onPress={() => props.onPress()}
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
                    model={!props.phone}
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
