import {
  compareTaskPinned,
  isExecutingRunStatus,
  type BoardTaskView,
  type TaskUsageBrief,
} from "@yuki/client-contracts";

import { computed, signal, View, type JSX } from "nsh";
import {
  Disclosure,
  type Layout,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  hoverFade,
  pressFade,
  control,
  icon,
  space,
  weight,
} from "../../ui";

import { justCompleted } from "../../services/completed";

import { uiText } from "../../i18n";
import { relativeTime, useHost } from "../../services/host";
import { ownerLine } from "./creator";
import {
  isWaiting,
  runLine,
  runTone,
  stepOf,
  taskDay,
  taskHint,
  taskTime,
} from "./facts";
import { tokens } from "../../usage";
import { statusName, TaskGlyph, TaskRunLine, TaskSwarmMark } from "./status";
import { TaskPinMark, TaskTriageBadges } from "./priority-badge";
import {
  cardUsage,
  UsageLine,
  usageShown,
  usageText,
  useLiveRate,
} from "./usage";

/** A task's row in the phone's list and in the tablet's. */
const phoneRowHeight = 56;
const phoneStateMaxWidth = "75%";
const tabletRowHeight = 52;

/** The task table's columns, on the desktop and (…Tablet) on the tablet and phone. */
const columnWidth = {
  number: 36,
  numberTablet: 32,
  usage: 200,
  usageTablet: 96,
  hint: 184,
  hintTablet: 180,
  hintNested: 160,
  hintPhone: 72,
  owner: 152,
  ownerTablet: 92,
  time: 116,
  timeTablet: 80,
} as const;

const phoneGroups = [
  { name: "Needs you", label: "taskNeedsYou", fold: false },
  { name: "Running", label: "running", fold: false },
  { name: "Waiting for others", label: "taskWaitingForOthers", fold: false },
  { name: "Later", label: "taskLater", fold: false },
  { name: "Done", label: "taskDone", fold: true },
  { name: "Backlog", label: "backlog", fold: true },
  { name: "Cancelled", label: "taskCancelled", fold: true },
] as const;

function phoneTaskGroup(task: BoardTaskView) {
  switch (task.status) {
    case "in_review":
    case "blocked":
      return "Needs you";
    case "later":
      return isExecutingRunStatus(task.runStatus) ? "Running" : "Later";
    case "done":
      return "Done";
    case "backlog":
      return "Backlog";
    case "cancelled":
      return "Cancelled";
    case "in_progress":
      return task.runStatus === "queued" &&
        ((task.subtasks?.total ?? 0) === 0 || task.runsWithChildren === true)
        ? "Waiting for others"
        : "Running";
    case "todo":
      return (task.subtasks?.total ?? 0) !== 0 && task.runsWithChildren !== true
        ? "Running"
        : "Waiting for others";
  }
}

export function PhoneTaskList(props: {
  tasks: BoardTaskView[];
  onOpen: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const expanded = signal<string[]>([]);
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <Each of={phoneGroups}>
        {(group) => {
          const entries = (): BoardTaskView[] =>
            props.tasks
              .filter((task) => phoneTaskGroup(task) === group().name)
              .sort(compareTaskPinned);
          const open = (): boolean =>
            !group().fold || expanded().includes(group().name);
          const heading = (): JSX.Element => (
            <>
              <Label
                variant="caption"
                weight={weight.strong}
                tone={group().name === "Needs you" ? "warning" : "mutedInk"}
              >
                {uiText(group().label)}
              </Label>
              <Label
                variant="caption"
                tone={group().name === "Needs you" ? "warning" : "muted"}
              >
                {entries().length}
              </Label>
            </>
          );
          const headingStyle = (fold: boolean) => ({
            height: fold ? space[32] : space[24],
            paddingLeft: space[16],
            paddingRight: fold ? space[12] : space[16],
            borderBottomWidth: 1,
            borderColor: c().border,
            backgroundColor: fold ? c().canvas : c().surface,
          });
          const body = (): JSX.Element => (
            <>
              <Each of={entries()} key={(entry) => entry.id}>
                {(entry) => {
                  const owner = (): string =>
                    ownerLine(entry(), host.agentDisplay);
                  const state = (): string =>
                    taskRowStateText(entry(), host, {
                      includeParentProgress: true,
                    });
                  /** Only the state is toned, after the muted number and owner; a blocked row is muted ink throughout. */
                  const stateTone = ():
                    | "red"
                    | "blue"
                    | "warning"
                    | "muted"
                    | undefined => {
                    const task = entry();
                    if ((task.subtasks?.total ?? 0) !== 0) {
                      return undefined;
                    }
                    if (task.status === "in_review") {
                      return "warning";
                    }
                    if (
                      (task.status === "in_progress" &&
                        (task.waitingOn?.length ?? 0) === 0) ||
                      (task.status === "later" &&
                        isExecutingRunStatus(task.runStatus))
                    ) {
                      return runTone(task);
                    }
                    return undefined;
                  };
                  const lead = (): string =>
                    `${[
                      `#${entry().number}`,
                      Boolean(entry().subtasks?.total) &&
                      entry().runsWithChildren !== true
                        ? undefined
                        : owner(),
                    ]
                      .filter(Boolean)
                      .join(" · ")} · `;
                  return (
                    <View
                      role="button"
                      accessibilityLabel={entry().title}
                      onPress={() => {
                        props.onOpen(entry().id);
                      }}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      activeStyle={{ backgroundColor: c().selected }}
                      style={{
                        ...row,
                        height: phoneRowHeight,
                        paddingLeft: space[16],
                        paddingRight: space[12],
                        borderBottomWidth: 1,
                        borderColor: c().border,
                        gap: space[12],
                      }}
                    >
                      <View
                        style={{
                          width: control.md,
                          alignItems: "center",
                        }}
                      >
                        <TaskGlyph
                          status={
                            group().name === "Running"
                              ? "in_progress"
                              : entry().status
                          }
                          size={icon.md}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                        <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                          <Label
                            lines={1}
                            style={{ flexShrink: 1, minWidth: 0 }}
                          >
                            {entry().title}
                          </Label>
                          <TaskSwarmMark
                            executionMode={entry().executionMode}
                            testID={`phone-task-swarm-mark-${entry().id}`}
                          />
                          <TaskPinMark
                            pinned={entry().pinned}
                            testID={`phone-task-pin-mark-${entry().id}`}
                          />
                        </View>
                        {/* The owner gives way when the line is short; the state, the word that
                          matters, stays whole (it was cut to "Fo…" after a long owner). */}
                        <View style={{ ...row, minWidth: 0 }}>
                          <Label
                            variant="caption"
                            lines={1}
                            tone={
                              entry().status === "blocked"
                                ? "mutedInk"
                                : "muted"
                            }
                            style={{ flexShrink: 1, minWidth: 0 }}
                          >
                            {lead()}
                          </Label>
                          <Label
                            variant="caption"
                            lines={1}
                            tone={
                              stateTone() ??
                              (entry().status === "blocked"
                                ? "mutedInk"
                                : "muted")
                            }
                            style={{
                              flexShrink: 0,
                              maxWidth: phoneStateMaxWidth,
                            }}
                          >
                            {state()}
                          </Label>
                        </View>
                      </View>
                      <PhoneRowEnd
                        task={entry()}
                        time={relativeTime(entry().updatedAt)}
                      />
                      <Icon name="right" size={icon.md} tone="muted" />
                    </View>
                  );
                }}
              </Each>
              <If when={entries().length === 0}>
                <View
                  style={{
                    ...row,
                    height: space[40],
                    paddingLeft: space[16],
                    paddingRight: space[12],
                    borderBottomWidth: 1,
                    borderColor: c().border,
                  }}
                >
                  <Label variant="small" tone="muted">
                    {uiText("noTasksInGroup", {
                      group: uiText(group().label),
                    })}
                  </Label>
                </View>
              </If>
            </>
          );
          // A group that folds is a disclosure, its arrow before its name (docs/DESIGN.md §12); the others have a plain heading.
          const section = (): JSX.Element =>
            group().fold ? (
              <Disclosure.Root
                open={open}
                onOpenChange={(next) => {
                  expanded.update((names) =>
                    next
                      ? [...names, group().name]
                      : names.filter((name) => name !== group().name),
                  );
                }}
              >
                <Disclosure.Trigger
                  label={`${uiText(group().label)} ${entries().length}`}
                  style={headingStyle(true)}
                >
                  {heading()}
                </Disclosure.Trigger>
                <Disclosure.Content>{body()}</Disclosure.Content>
              </Disclosure.Root>
            ) : (
              <>
                <View style={{ ...row, gap: space[4], ...headingStyle(false) }}>
                  {heading()}
                </View>
                {body()}
              </>
            );
          return (
            <If when={group().fold || entries().length > 0}>{section()}</If>
          );
        }}
      </Each>
    </SmoothScroll>
  );
}

/**
 * The end of a phone's (or a narrow tablet list's) row: its time, and under it what it used while
 * the setting is on. A run that is going says tokens over its live rate instead.
 */
export function PhoneRowEnd(props: {
  task: BoardTaskView;
  time: string;
}): JSX.Element {
  const usage = ():
    | { brief: TaskUsageBrief; withSubtasks: boolean }
    | undefined => (usageShown() ? cardUsage(props.task) : undefined);
  const rate = useLiveRate(() =>
    usage() && !usage()!.withSubtasks
      ? usage()!.brief.liveSessionId
      : undefined,
  );
  return (
    <View style={{ alignItems: "flex-end", gap: space[2], flexShrink: 0 }}>
      <If
        when={rate()}
        else={
          <Label variant="caption" tone="muted">
            {props.time}
          </Label>
        }
      >
        <Label variant="caption" tone="mutedInk">
          {usageText(usage()!, {})}
        </Label>
      </If>
      <If when={usage()}>
        {(current) => (
          <If
            when={rate()}
            else={
              <Label
                variant="caption"
                tone={current().brief.tokens ? "mutedInk" : "faint"}
              >
                {current().brief.tokens
                  ? uiText("usageTok", {
                      count: tokens(current().brief.tokens!.total),
                    })
                  : uiText("usageNoDataShort")}
              </Label>
            }
          >
            {(value) => (
              <Label variant="caption" tone="green">
                {uiText("usageRate", { rate: value().toFixed(1) })}
              </Label>
            )}
          </If>
        )}
      </If>
    </View>
  );
}

/** Shared status-line formatter for task list rows so waitingOn fallback stays consistent. */
function taskRowStateText(
  task: BoardTaskView,
  host: ReturnType<typeof useHost>,
  options: { includeParentProgress?: boolean; doneStep?: boolean } = {},
): string {
  if (task.status === "in_review") {
    return statusName(task.status);
  }
  if (task.status === "blocked") {
    return uiText("taskNeedsDecision");
  }
  if (
    options.includeParentProgress === true &&
    task.subtasks?.total !== undefined &&
    Boolean(task.subtasks.total)
  ) {
    return uiText("parentTaskProgress", task.subtasks);
  }
  if (options.doneStep === true && task.status === "done") {
    const step = stepOf(task, host.tasks());
    return step !== undefined && Boolean(step)
      ? uiText("step", { value1: step })
      : statusName("done");
  }
  const wait = task.waitingOn?.[0];
  if (wait) {
    return uiText("waitsForTask", {
      title: wait.title || `#${wait.number}`,
    });
  }
  if (
    task.status === "in_progress" ||
    (task.status === "later" && isExecutingRunStatus(task.runStatus))
  ) {
    return runLine(task, host);
  }
  return statusName(task.status);
}

const tone = (
  task: BoardTaskView,
): "red" | "blue" | "mutedInk" | "warning" | "muted" => {
  if ((task.subtasks?.total ?? 0) !== 0) {
    return "muted";
  }
  if (task.status === "in_review") {
    return "warning";
  }
  if (
    task.status === "in_progress" ||
    (task.status === "later" && isExecutingRunStatus(task.runStatus))
  ) {
    return runTone(task);
  }
  return task.status === "blocked" ? "mutedInk" : "muted";
};

const time = (task: BoardTaskView): string =>
  task.status === "done" ||
  task.status === "cancelled" ||
  Date.now() - task.updatedAt >= 86_400_000
    ? taskDay(task.updatedAt)
    : relativeTime(task.updatedAt);

/** The narrow list beside an open task on tablet: one flat row per task. */
export function TabletTaskList(props: {
  tasks: BoardTaskView[];
  selected?: string;
  onOpen: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const meta = (task: BoardTaskView): string => {
    const owner = ownerLine(task, host.agentDisplay);
    if (task.subtasks && task.subtasks.total > 0) {
      return [
        `#${task.number}`,
        uiText("parentTaskProgress", task.subtasks),
      ].join(" · ");
    }
    const state = (): string =>
      taskRowStateText(task, host, { doneStep: true });
    return [`#${task.number}`, owner, state()].filter(Boolean).join(" · ");
  };
  const ordered = computed(() => [...props.tasks].sort(compareTaskPinned));
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <Each of={ordered()} key={(task) => task.id}>
        {(task) => (
          <View
            role="button"
            accessibilityLabel={task().title}
            accessibilityState={{ selected: task().id === props.selected }}
            onPress={() => {
              props.onOpen(task().id);
            }}
            focusVisibleStyle={focusRing(c(), "inset")}
            hoverStyle={{
              backgroundColor:
                task().id === props.selected ? c().selected : c().selectedSoft,
            }}
            activeStyle={pressFade({
              backgroundColor:
                task().id === props.selected ? c().selected : c().selectedSoft,
            })}
            style={{
              ...row,
              height: tabletRowHeight,
              paddingHorizontal: space[16],
              gap: space[8],
              borderBottomWidth: 1,
              borderColor: c().border,
              backgroundColor:
                task().id === props.selected
                  ? c().selected
                  : justCompleted(task().id)
                    ? c().greenFill // design-value: momentary completion flash before row leaves list
                    : undefined,
              cursor: "pointer",
              ...hoverFade(),
            }}
          >
            <TaskGlyph status={task().status} size={icon.md} />
            <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
              <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                <Label
                  variant="small"
                  lines={1}
                  style={{ flexShrink: 1, minWidth: 0 }}
                >
                  {task().title}
                </Label>
                <TaskSwarmMark
                  executionMode={task().executionMode}
                  selected={task().id === props.selected}
                  testID={`tablet-task-swarm-mark-${task().id}`}
                />
                <TaskPinMark
                  pinned={task().pinned}
                  selected={task().id === props.selected}
                  testID={`tablet-task-pin-mark-${task().id}`}
                />
              </View>
              <Label variant="caption" lines={1} tone={tone(task())}>
                {meta(task())}
              </Label>
            </View>
            <PhoneRowEnd task={task()} time={time(task())} />
          </View>
        )}
      </Each>
    </SmoothScroll>
  );
}

export function TaskTableRow(props: {
  item: BoardTaskView;
  layout: Layout;
  /** How far under its parent it sits: 0 is a task at the top of the list, 1 a child, and so on. */
  depth?: number;
  onOpen: () => void;
}): JSX.Element {
  const depth = (): number => props.depth ?? 0;
  const c = colors();
  const host = useHost();
  const desktop = (): boolean => props.layout === "desktop";
  const phone = (): boolean => props.layout === "phone";
  const hint = (): string => {
    const task = props.item;
    if (task.status === "done") {
      const step = stepOf(task, host.tasks());
      return step !== undefined && Boolean(step)
        ? uiText("step", { value1: step })
        : statusName(task.status);
    }
    return taskHint(task, host.tasks()) ?? statusName(task.status);
  };
  const hintTone = (): "ink" | "red" | "mutedInk" | "warning" => {
    const status = props.item.status;
    if (status === "in_review") {
      return "warning";
    }
    if (status === "todo" && (props.item.waitingOn?.length ?? 0) === 0) {
      return "ink";
    }
    return status === "blocked" && (props.item.waitingOn?.length ?? 0) === 0
      ? "red"
      : "mutedInk";
  };
  return (
    <View
      role="button"
      accessibilityLabel={props.item.title}
      onPress={props.onOpen}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        height: space[32],
        borderBottomWidth: 1,
        borderColor: c().border,
        // Nested under its parent's title: the row's inset, then one indent per level, so a
        // subtask of a subtask reads as deep as it is (`workspace-list.tsx` walks the tree).
        paddingLeft:
          space[16] + depth() * (desktop() ? space[24] : space[12] + space[8]),
        paddingRight: space[16],
        gap: desktop() ? 0 : space[8],
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <View
        style={{ width: desktop() ? space[24] : phone() ? icon.md : icon.sm }}
      >
        <TaskGlyph
          status={props.item.status}
          size={phone() ? icon.md : icon.sm}
        />
      </View>
      <Label
        variant="caption"
        tone="muted"
        mono
        style={{
          width: desktop() ? columnWidth.number : columnWidth.numberTablet,
        }}
      >{`#${props.item.number}`}</Label>
      <View
        style={{
          ...row,
          gap: space[8],
          flex: 1,
          minWidth: 0,
          paddingRight: desktop() ? space[12] : 0,
        }}
      >
        <Label
          variant="small"
          weight={weight.medium}
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {props.item.title}
        </Label>
        <TaskSwarmMark
          executionMode={props.item.executionMode}
          labeled={desktop()}
          testID={`table-task-swarm-mark-${props.item.id}`}
        />
      </View>
      <If when={!phone()}>
        <TaskTriageBadges
          pinned={props.item.pinned}
          downstreamBlockCount={props.item.downstreamBlockCount}
          showNextAction={false}
        />
      </If>
      <If when={usageShown() && !phone()}>
        <View
          style={{
            width: desktop() ? columnWidth.usage : columnWidth.usageTablet,
            paddingRight: space[12],
            flexShrink: 0,
          }}
        >
          <UsageLine
            task={props.item}
            model={desktop()}
            rate
            variant="caption"
          />
        </View>
      </If>
      <View
        style={{
          ...row,
          gap: space[4],
          paddingRight: desktop() ? space[12] : 0,
          width: phone()
            ? columnWidth.hintPhone
            : desktop()
              ? columnWidth.hint
              : depth() > 0
                ? columnWidth.hintNested
                : columnWidth.hintTablet,
          flexShrink: 0,
          overflow: "hidden",
        }}
      >
        <If
          when={
            (props.item.status === "in_progress" ||
              (props.item.status === "later" &&
                isExecutingRunStatus(props.item.runStatus))) &&
            ((props.item.subtasks?.total ?? 0) === 0 ||
              props.item.runsWithChildren)
          }
          else={
            <>
              <If when={isWaiting(props.item)}>
                <Icon name="lock" size={icon.sm} tone="mutedInk" />
              </If>
              <Label
                variant="caption"
                lines={1}
                tone={hintTone()}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {hint()}
              </Label>
            </>
          }
        >
          <TaskRunLine task={props.item} variant="caption" />
        </If>
      </View>
      <If when={!phone()}>
        <Label
          variant="caption"
          tone="mutedInk"
          lines={1}
          style={{
            width: desktop() ? columnWidth.owner : columnWidth.ownerTablet,
          }}
        >
          {ownerLine(props.item, host.agentDisplay)}
        </Label>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{
            width: desktop() ? columnWidth.time : columnWidth.timeTablet,
            textAlign: "right",
          }}
        >
          {phone() ? relativeTime(props.item.updatedAt) : taskTime(props.item)}
        </Label>
      </If>
    </View>
  );
}
