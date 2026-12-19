import type { BoardTaskStatus, BoardTaskView } from "@eta/client-contracts";
import type { ViewRef } from "nsh";
import { effect, Image, signal, View } from "nsh";
import {
  Caption,
  colors,
  focusRing,
  Label,
  row,
  Screen,
} from "../../components";
import { classic, Skin } from "../../components/window-style";
import { motion, passing } from "../../components/motion";
import { icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Badge, Card, Disclosure, Icon } from "../../ui";
import { UsageLine } from "./usage";

export const statusKeys = {
  backlog: "backlog",
  todo: "taskToDo",
  in_progress: "taskInProgress",
  in_review: "taskInReview",
  done: "taskCompleted",
  blocked: "taskBlocked",
  cancelled: "taskCancelled",
} as const satisfies Record<BoardTaskStatus, Parameters<typeof uiText>[0]>;

export function statusName(status: BoardTaskStatus): string {
  return uiText(statusKeys[status]);
}

const statusHints = {
  backlog: "statusHintBacklog",
  todo: "statusHintTodo",
  in_progress: "statusHintInProgress",
  in_review: "statusHintInReview",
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

export const tones = {
  backlog: "faint",
  todo: "ink",
  in_progress: "blue",
  in_review: "warning",
  blocked: "red",
  done: "green",
  cancelled: "muted",
} as const;

const statusShapes: Record<BoardTaskStatus, string> = {
  backlog:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-dasharray="2 2"/>',
  todo: '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  in_progress:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 010 13z" fill="currentColor"/>',
  in_review:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M3.6 8C5.2 5.2 10.8 5.2 12.4 8 10.8 10.8 5.2 10.8 3.6 8Z" fill="paper"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/>',
  blocked:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.5 8h7" stroke="white" stroke-width="1.8"/>',
  done: '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.8 8.2 7 10.4l4.2-4.6" fill="none" stroke="white" stroke-width="1.6"/>',
  cancelled:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="m5.5 5.5 5 5m0-5-5 5" stroke="white" stroke-width="1.4"/>',
};

// The tree's tiny file marks double as task symbols on the board. Their
// silhouettes (hourglass, inspection lens, stop sign) also read without color.
const desktopShapes: Record<BoardTaskStatus, string> = {
  backlog:
    '<path d="M2 2h12v12H2z" fill="none" stroke="currentColor" stroke-dasharray="2 2"/>',
  todo: '<path d="M2 2h12v12H2z" fill="white" stroke="currentColor"/>',
  in_progress:
    '<path d="M3 2h10v2L9 8l4 4v2H3v-2l4-4-4-4z" fill="white" stroke="currentColor"/><path d="M2 1h12v2H2zm3 3h6L8 7zm3 5 4 4H4zm-6 4h12v2H2z" fill="currentColor"/>',
  in_review:
    '<circle cx="6" cy="6" r="4.5" fill="white" stroke="currentColor" stroke-width="2"/><path d="M9 9l5 5" stroke="currentColor" stroke-width="3"/>',
  blocked:
    '<path d="M5 1h6l4 4v6l-4 4H5l-4-4V5z" fill="currentColor"/><path d="M7 3h2v6H7zm0 8h2v2H7z" fill="white"/>',
  done: '<path d="M2 2h12v12H2z" fill="white" stroke="currentColor"/><path d="M4 7l3 4 6-8" stroke="currentColor" stroke-width="2.5" fill="none"/>',
  cancelled:
    '<path d="M3 3l10 10M3 13 13 3" stroke="currentColor" stroke-width="3"/>',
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
  status: BoardTaskStatus;
  size?: number;
  testID?: string;
}) {
  const c = colors();
  const skin = Skin();
  const layout = Screen();
  const shape = (status: BoardTaskStatus): string =>
    (layout() !== "phone" && classic(skin()) ? desktopShapes : statusShapes)[
      status
    ]
      .replaceAll("currentColor", c()[tones[status]])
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
    if (next === shown) {
      return;
    }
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
        if (shown === next) {
          leaving.set(undefined);
        }
      });
  });
  const size = (): number => props.size ?? icon.sm;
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
        shape={shape(props.status)}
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

/** A parent's mark on its board card: the tree of its subtasks. */
export function SubtreeGlyph(props: { size?: number }) {
  const c = colors();
  return (
    <ShapeImage
      shape={`<path d="M2 3h4v3H2zM2 10h4v3H2zM6 4.5h4M6 11.5h4M10 4.5v7" fill="none" stroke="${c().mutedInk}"/>`}
      size={props.size}
    />
  );
}

function ShapeImage(props: { shape: string; size?: number; testID?: string }) {
  const src = (): string =>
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

const segmentTones = {
  backlog: "border",
  todo: "border",
  in_progress: "blue",
  in_review: "warning",
  blocked: "red",
  done: "green",
  cancelled: "border",
} as const;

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
              backgroundColor: c()[segmentTones[task().status]],
            }}
          />
        )}
      </Each>
    </View>
  );
}

/** The status pill of a task card in the transcript: glyph, then what it waits on. */
function TaskCardStatus(props: { task: BoardTaskView }) {
  const task = (): BoardTaskView => props.task;
  const waitingOn = () =>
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

function runText(task: BoardTaskView): string {
  if (task.status === "done") {
    return uiText("taskRunDone");
  }
  switch (task.runStatus) {
    case "completed":
      return uiText("taskRunDone");
    case "failed":
    case "interrupted":
      return uiText("taskRunStopped");
    case "running":
    case "starting":
      return uiText("taskRunRunning");
    case "queued":
      return uiText("taskRunQueued");
    default:
      return statusName(task.status);
  }
}

/** A subtask's segment in its parent's progress bar: what is not started yet stays grey. */
export function progressColor(
  status: BoardTaskStatus,
  c: ReturnType<ReturnType<typeof colors>>,
): string {
  return status === "todo" || status === "backlog" || status === "cancelled"
    ? c.strong
    : c[tones[status]];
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
  const subtasks = (): BoardTaskView[] => props.subtasks ?? [];
  const now = (): BoardTaskView | undefined =>
    subtasks().find((task): boolean => task.status === "in_progress");
  const then = (): BoardTaskView | undefined =>
    subtasks().find(
      (task) => task.status === "todo" || task.status === "backlog",
    );
  const plan = (): string =>
    [
      now() && uiText("taskNow", { title: now()!.title }),
      then() && uiText("taskThen", { title: then()!.title }),
    ]
      .filter(Boolean)
      .join(" · ");
  const kind = (): string => uiText("taskKind");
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
