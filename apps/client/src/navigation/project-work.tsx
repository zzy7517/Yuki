import {
  type BoardTaskDetail,
  type BoardTaskView,
  type ConversationSummary,
  type MemberView,
  type NativeChildView,
  type ProjectView,
  type SwarmSummaryMemberView,
  type ViewCore,
  executorOf,
  isExecutingRunStatus,
  isTaskPinnable,
} from "@yuki/client-contracts";

import {
  type MotionSpec,
  type Point,
  type ViewRef,
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  reduceMotion,
  signal,
  View,
  type JSX,
} from "nsh";

import { AgentFace } from "../components/agent-face";
import { menuSheetSurface, popupSurface } from "../ui/popup-surface";
import { MenuFrame } from "../ui/menu-frame";
import { canHover, touchScreen } from "../ui/pointer";

import { runtimeHasMark, RuntimeMark } from "../components/runtime-mark";
import {
  sidebarStatusColor,
  LinearStatusIcon,
  type LinearStatusKind,
} from "../components/status-dot";

import { uiText } from "../i18n";
import type { TaskLinks } from "./task-links";
import {
  effectiveNativeChildStatus,
  nativeChildStatusKind,
  nativeChildStatusLabel,
  nativeChildStatusTone,
} from "../services/native-child-status";
import { taskExecutorRuntime, statusName } from "../services/task-facts";
import {
  TaskPinMark,
  TaskSwarmMark,
  TaskGlyph,
} from "../components/task-marks";
import { runStateText } from "../services/task-run-state";
import { follow, followSession, useHost } from "../services/host";
import { projectsOf } from "../services/bindings";
import { SwarmMemberDot } from "../components/swarm-dot";
import {
  findSwarmForTask,
  hasActiveSwarmWork,
  orderedSwarmWorkers,
  type OrderedSwarmWorker,
} from "../services/swarms";
import {
  hint,
  Screen as useScreen,
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  UnreadPill,
  ActionItem,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  sizes,
  hoverFade,
  motion,
  StatusDot,
  avatar,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../ui";
import { memberWorking } from "./group-sections";
import { activityOf } from "./group-sort";
import { RailEntry } from "./rail-controls";
import { problem, running, type TaskBranch } from "./task-tree";

function AlertMark(props: { label: string; testID: string }): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={hint(props.label, c)}
      style={{
        width: space[16],
        height: space[16],
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.pill,
        backgroundColor: c().red,
      }}
    >
      <Label variant="caption" weight={weight.strong} tone="canvas">
        {"!"}
      </Label>
    </View>
  );
}

/** The green count describes tasks, separate from the chat's unread pill. */
export function ProjectWorkSummary(props: {
  projectId: string;
  folded: boolean;
  runningChats: number;
  tasks: BoardTaskView[];
}): JSX.Element {
  const c = colors();
  const host = useHost();
  follow(() => (host.can("swarms.get") ? "swarms" : undefined));
  const active = computed(() => {
    const swarms = host.can("swarms.get") ? host.list("swarms") : [];
    return props.tasks.filter(
      (task) =>
        running(task) ||
        (task.status === "in_progress" &&
          task.executionMode === "swarm" &&
          hasActiveSwarmWork(findSwarmForTask(swarms, task.id))),
    ).length;
  });
  const problems = computed(() => props.tasks.filter(problem).length);
  // A folded project may have a chat replying even with no tasks executing.
  const summary = (): string =>
    active()
      ? uiText("taskCountRunning", { count: active() })
      : uiText("chatRunningCount", { count: props.runningChats });
  return (
    <>
      <If when={props.folded && (active() || props.runningChats)}>
        <View
          testID={`project-running-${props.projectId}`}
          accessibilityLabel={summary()}
          tooltip={hint(summary(), c)}
          style={{
            ...row,
            gap: space[4],
            flexShrink: 0,
            marginRight: problems() ? space[8] : 0,
          }}
        >
          <StatusDot
            color={active() ? c().activityGreen : c().activityBlue}
            running
          />
          <Label tone="muted" variant="small">
            {active() || props.runningChats}
          </Label>
        </View>
      </If>
      <If when={problems()}>
        <AlertMark
          testID={`project-alert-${props.projectId}`}
          label={uiText("projectTaskAlerts", { count: problems() })}
        />
      </If>
    </>
  );
}

/** One full revolution of the active output arc, at an even speed. */
const outputRingTurn: MotionSpec = {
  keyframes: { rotate: [0, 360] },
  duration: motion.spin,
  easing: "linear",
};

/**
 * Active work indicator for an expanded project task row: preserves the exact `icon.sm`
 * footprint of `StatusDot` while smoothly rotating a short bright arc on the blue ring whenever
 * the task's current executor is actively working (thinking, calling tools, streaming output, or
 * running remotely). Under reduced motion it stands still with an inner dot so active work stays
 * distinguishable from a paused running ring.
 */
function TaskStreamingRing(props: {
  size: number;
  color: string;
  testID: string;
}): JSX.Element {
  const spin = createMotion();
  effect(() => {
    if (reduceMotion()) {
      spin.stop();
      spin.reset();
      return;
    }
    void spin.play({ ...outputRingTurn, iterations: "infinite" });
  });
  cleanup(() => {
    spin.stop();
  });
  const src = (): string => {
    const color = props.color;
    const svg = reduceMotion()
      ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="${color}" stroke-opacity="0.3" stroke-width="1.5"/><path d="M8 1.75A6.25 6.25 0 0 1 14.25 8" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/><circle cx="8" cy="8" r="2.2" fill="${color}"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="${color}" stroke-opacity="0.28" stroke-width="1.5"/><path d="M8 1.75A6.25 6.25 0 0 1 14.25 8" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  };
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: props.size,
        height: props.size,
        flexShrink: 0,
        ...spin.style,
      }}
    >
      <Image
        src={src()}
        fadeDuration={0}
        style={{
          width: props.size,
          height: props.size,
          flexShrink: 0,
        }}
      />
    </View>
  );
}

/** Prefer live usage while a task is running, then its latest run or execution conversation. */
function sessionForTask(
  host: ReturnType<typeof useHost>,
  task: BoardTaskView,
): string | undefined {
  const live = task.usage?.liveSessionId;
  if (live !== undefined && live !== null && live !== "") {
    return live;
  }
  const detail = host.section<BoardTaskDetail>(`tasks.${task.id}`, "task");
  const fromRuns = detail?.runs.findLast((run) =>
    Boolean(run.sessionId),
  )?.sessionId;
  if (fromRuns !== undefined && fromRuns !== null && fromRuns !== "") {
    return fromRuns;
  }
  const execId = detail?.executionConversationId;
  if (execId !== undefined && execId !== "") {
    const members = host.section<MemberView[]>(
      `conversations.${execId}`,
      "members",
    );
    const fromMember = members?.find((member) =>
      Boolean(member.sessionId),
    )?.sessionId;
    if (fromMember !== undefined && fromMember !== null && fromMember !== "") {
      return fromMember;
    }
  }
  return undefined;
}

function taskChatWeight(unread: number, selected: boolean): 400 | 500 | 600 {
  if (unread > 0) {
    return weight.strong;
  }
  return selected ? weight.medium : weight.regular;
}

/**
 * L2 child items nested under an active task row in the left sidebar:
 * 1) Task-workspace free chats (agent/runtime icon + chat name + running/unread)
 * 2) Task Swarm workers (live breathing dot + runtime mark + worker name + blocked tag)
 * 3) Task native subagents (linear status icon + gitBranch icon + name + non-completed status)
 *
 * Clicking any L2 row jumps straight to the task and focuses its corresponding center tab.
 */
export function TaskL2Children(props: {
  task: BoardTaskView;
  selectedTask?: string;
  phone?: boolean;
  indent?: number | undefined;
  hideChats?: boolean;
  taskLinks: TaskLinks | undefined;
  onChatMenu?: ((chatId: string, at: Point) => void) | undefined;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  follow(() => (host.can("swarms.get") ? "swarms" : undefined));
  const taskSessionId = (): string | undefined =>
    sessionForTask(host, props.task);
  followSession(() =>
    host.can("sessions.nativeChildDetail") ? taskSessionId() : undefined,
  );
  const freeChats = computed(() =>
    props.hideChats === true
      ? []
      : host
          .conversations()
          .filter(
            (chat) =>
              !chat.archived &&
              chat.kind === "group" &&
              chat.workspaceTask?.taskId === props.task.id,
          )
          .toSorted((a, b) => activityOf(b) - activityOf(a)),
  );
  const parentRunning = computed(() => {
    if (running(props.task)) {
      return true;
    }
    const id = taskSessionId();
    const core =
      id !== undefined && id !== ""
        ? host.section<ViewCore>(`sessions.${id}`, "core")
        : undefined;
    if (core !== undefined) {
      return core.running;
    }
    return false;
  });
  const settledFallback = (): "completed" | "stopped" =>
    props.task.status === "cancelled" ||
    props.task.runStatus === "interrupted" ||
    props.task.runStatus === "failed"
      ? "stopped"
      : "completed";
  const swarmWorkers = computed<readonly OrderedSwarmWorker[]>(() => {
    if (!host.can("swarms.get") || props.task.executionMode !== "swarm") {
      return [];
    }
    const swarm = findSwarmForTask(host.list("swarms"), props.task.id);
    return swarm !== undefined ? orderedSwarmWorkers(swarm) : [];
  });
  const subagents = computed<NativeChildView[]>(() => {
    const id = taskSessionId();
    if (id === undefined || id === "") {
      return [];
    }
    return (
      host.section<NativeChildView[]>(`sessions.${id}`, "nativeChildren") ?? []
    );
  });
  const hasAny = (): boolean =>
    freeChats().length > 0 ||
    swarmWorkers().length > 0 ||
    subagents().length > 0;
  const leftMargin = (): number => props.indent ?? space[48] + space[4];
  const rowHeight = (): 28 | 44 =>
    props.phone === true ? control.touch : control.md;
  return (
    <If when={hasAny()}>
      <View
        testID={`project-task-l2-${props.task.id}`}
        style={{
          marginLeft: leftMargin(),
          marginRight: space[8],
          paddingLeft: space[8],
          borderLeftWidth: border.hair,
          borderColor: c().border,
          gap: space[1],
          flexShrink: 0,
        }}
      >
        <Each of={freeChats()} key={(chat) => chat.id}>
          {(chat) => {
            const agentId = (): string =>
              chat().stewardId ??
              chat().leaderId ??
              chat().participants[0]?.agentId;
            const busy = (): boolean =>
              chat().participants.some((person) =>
                memberWorking(person.status),
              );
            const selected = (): boolean =>
              props.selectedTask === props.task.id &&
              props.taskLinks?.active(props.task.id, {
                kind: "session",
                chat: chat(),
              }) === true;
            return (
              <View
                testID={`project-task-chat-${chat().id}`}
                role="button"
                accessibilityLabel={chat().name}
                accessibilityState={{ selected: selected() }}
                tooltip={
                  props.phone === true ? undefined : hint(chat().name, c)
                }
                onPress={() => {
                  props.taskLinks?.open(props.task.id, {
                    kind: "session",
                    chat: chat(),
                  });
                }}
                onContextMenu={(event: { position: Point }) =>
                  props.onChatMenu?.(chat().id, event.position)
                }
                onLongPress={
                  touchScreen
                    ? (event: { position: Point }): void =>
                        props.onChatMenu?.(chat().id, event.position)
                    : undefined
                }
                focusVisibleStyle={focusRing(c(), "inset")}
                hoverStyle={{
                  backgroundColor: selected() ? c().selected : c().selectedSoft,
                }}
                style={{
                  ...row,
                  ...hoverFade(),
                  paddingHorizontal: space[8],
                  gap: space[8],
                  height: rowHeight(),
                  flexShrink: 0,
                  cursor: "pointer",
                  borderRadius: radius.md,
                  backgroundColor: selected() ? c().selected : "transparent",
                }}
              >
                <If
                  when={agentId()}
                  else={<Icon name="chat" size={icon.sm} tone="muted" />}
                >
                  {(id) => <AgentFace id={id()} size={avatar.sm} />}
                </If>
                <Label
                  variant="caption"
                  tone={selected() || chat().unread > 0 ? "ink" : "mutedInk"}
                  weight={taskChatWeight(chat().unread, selected())}
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {chat().name}
                </Label>
                <If when={busy()}>
                  <StatusDot color={c().activityBlue} running />
                </If>
                <If when={chat().unread > 0}>
                  <UnreadPill
                    testID={`unread-${chat().id}`}
                    count={chat().unread}
                    roll
                  />
                </If>
              </View>
            );
          }}
        </Each>
        <Each
          of={swarmWorkers()}
          key={(entry) => entry.member.conversationId || entry.member.name}
        >
          {(entry, index) => {
            const member = (): SwarmSummaryMemberView => entry().member;
            const selected = (): boolean =>
              props.selectedTask === props.task.id &&
              props.taskLinks?.active(props.task.id, {
                kind: "swarmWorker",
                conversationId: member().conversationId,
                memberName: member().name,
              }) === true;
            const canOpen = (): boolean => member().conversationId !== "";
            const extraIndent = (): number =>
              entry().depth >= 2 ? space[8] : 0;
            return (
              <View
                testID={`project-task-swarm-worker-${props.task.id}-${member().conversationId || member().name}`}
                role="button"
                accessibilityLabel={member().name}
                accessibilityState={{
                  selected: selected(),
                  disabled: !canOpen(),
                }}
                tooltip={
                  props.phone === true ? undefined : hint(member().name, c)
                }
                onPress={() => {
                  if (!canOpen()) {
                    return;
                  }
                  props.taskLinks?.open(props.task.id, {
                    kind: "swarmWorker",
                    conversationId: member().conversationId,
                    memberName: member().name,
                  });
                }}
                focusVisibleStyle={focusRing(c(), "inset")}
                hoverStyle={
                  canOpen()
                    ? {
                        backgroundColor: selected()
                          ? c().selected
                          : c().selectedSoft,
                      }
                    : undefined
                }
                style={{
                  ...row,
                  ...hoverFade(),
                  marginLeft: extraIndent(),
                  paddingHorizontal: space[8],
                  gap: space[4],
                  height: rowHeight(),
                  flexShrink: 0,
                  cursor: canOpen() ? "pointer" : "default",
                  borderRadius: radius.md,
                  backgroundColor: selected() ? c().selected : "transparent",
                }}
              >
                <SwarmMemberDot
                  state={member().state}
                  done={member().done}
                  phaseIndex={index()}
                  testID={`task-l2-swarm-dot-${member().name}`}
                />
                <If
                  when={
                    member().runtime !== "" && runtimeHasMark(member().runtime)
                  }
                >
                  <RuntimeMark
                    runtime={member().runtime}
                    size={icon.sm}
                    monochrome
                  />
                </If>
                <Label
                  variant="caption"
                  tone={selected() ? "ink" : "mutedInk"}
                  weight={selected() ? weight.medium : weight.regular}
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {member().name}
                </Label>
                <If when={member().state === "blocked"}>
                  <Label
                    variant="caption"
                    tone="warningInk"
                    lines={1}
                    style={{ flexShrink: 0 }}
                  >
                    {uiText("swarmStateBlocked")}
                  </Label>
                </If>
              </View>
            );
          }}
        </Each>
        <Each of={subagents()} key={(child) => child.id}>
          {(child) => {
            const selected = (): boolean => {
              const id = taskSessionId();
              return (
                id !== undefined &&
                id !== "" &&
                props.selectedTask === props.task.id &&
                props.taskLinks?.active(props.task.id, {
                  kind: "subagent",
                  sessionId: id,
                  child: child(),
                }) === true
              );
            };
            const status = ():
              | "pending"
              | "running"
              | "completed"
              | "failed"
              | "paused"
              | "stopped" =>
              effectiveNativeChildStatus(
                child(),
                parentRunning(),
                settledFallback(),
              );
            const statusKind = (): LinearStatusKind =>
              nativeChildStatusKind(status());
            const statusTone = (): "muted" | "blue" | "green" | "red" =>
              nativeChildStatusTone(status());
            const statusLabel = (): string => nativeChildStatusLabel(status());
            const showStatusTag = (): boolean => status() !== "completed";
            const description = (): string =>
              `${child().name} · ${uiText("subagentTag")} · ${statusLabel()}`;
            return (
              <View
                testID={`project-task-subagent-${props.task.id}-${child().id}`}
                role="button"
                accessibilityLabel={description()}
                accessibilityState={{ selected: selected() }}
                tooltip={
                  props.phone === true ? undefined : hint(description(), c)
                }
                onPress={() => {
                  const sessionId = taskSessionId();
                  if (sessionId !== undefined && sessionId !== "") {
                    props.taskLinks?.open(props.task.id, {
                      kind: "subagent",
                      sessionId,
                      child: child(),
                    });
                  }
                }}
                focusVisibleStyle={focusRing(c(), "inset")}
                hoverStyle={{
                  backgroundColor: selected() ? c().selected : c().selectedSoft,
                }}
                style={{
                  ...row,
                  ...hoverFade(),
                  paddingHorizontal: space[8],
                  gap: space[4],
                  height: rowHeight(),
                  flexShrink: 0,
                  cursor: "pointer",
                  borderRadius: radius.md,
                  backgroundColor: selected() ? c().selected : "transparent",
                }}
              >
                <LinearStatusIcon
                  kind={statusKind()}
                  color={sidebarStatusColor(c(), statusTone())}
                  size={icon.sm}
                  testID={`project-task-subagent-status-${props.task.id}-${child().id}-${statusKind()}`}
                />
                <Icon
                  name="gitBranch"
                  size={icon.sm}
                  tone={selected() ? "ink" : "muted"}
                />
                <Label
                  variant="caption"
                  tone={selected() ? "ink" : "mutedInk"}
                  weight={selected() ? weight.medium : weight.regular}
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {child().name}
                </Label>
                <If when={showStatusTag()}>
                  <Label
                    variant="caption"
                    tone={statusTone()}
                    lines={1}
                    style={{ flexShrink: 0 }}
                  >
                    {statusLabel()}
                  </Label>
                </If>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

interface TaskLayout {
  nodes: ReadonlyMap<string, TaskBranch>;
  folded: ReadonlySet<string>;
  labels: ReadonlyMap<string, string>;
  toggle: (id: string) => void;
}

const taskRowHeight = control.sm + space[2];
const taskRowGap = space[4] + space[2];
const taskMenuWidth = 172;
const taskSheetHeaderHeight = 36;

function ProjectTask(props: {
  layout?: TaskLayout | undefined;
  task: BoardTaskView;
  selectedTask?: string;
  taskLinks: TaskLinks | undefined;
  onChatMenu?: ((chatId: string, at: Point) => void) | undefined;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  follow(() => (host.can("swarms.get") ? "swarms" : undefined));
  const taskSwarm = computed(() =>
    host.can("swarms.get") && props.task.executionMode === "swarm"
      ? findSwarmForTask(host.list("swarms"), props.task.id)
      : undefined,
  );
  const swarmActive = (): boolean =>
    props.task.status === "in_progress" && hasActiveSwarmWork(taskSwarm());
  const swarmNeedsAttention = (): boolean => {
    if (
      props.task.status === "done" ||
      props.task.status === "cancelled" ||
      props.task.status === "later"
    ) {
      return false;
    }
    const swarm = taskSwarm();
    return (
      swarm !== undefined &&
      swarm.done === null &&
      (swarm.asks.length > 0 || swarm.stalls > 0 || swarm.counts.blocked > 0)
    );
  };
  const taskRunning = (): boolean => running(props.task) || swarmActive();
  const selected = (): boolean =>
    props.selectedTask === props.task.id &&
    props.taskLinks?.active(props.task.id, "main") === true;
  const screen = useScreen();
  const sheet = (): boolean => screen() === "phone";
  const canPin = (): boolean =>
    isTaskPinnable(props.task) && host.can("tasks.update");
  const pinLabel = (): string =>
    uiText(
      props.task.pinned === true ? "taskPriorityUnpin" : "taskPriorityPin",
    );
  const hovered = signal(false);
  const focused = signal(false);
  const showMutedStatus = (): boolean =>
    (props.task.status === "later" && !taskRunning()) ||
    props.task.status === "backlog" ||
    props.task.status === "done" ||
    props.task.status === "cancelled";
  // Quiet `later` tasks visually recede in the sidebar without folding or reordering,
  // while restoring full contrast on hover, keyboard focus, active task context, or a live run.
  const quietMark = (): boolean =>
    !taskRunning() &&
    props.selectedTask !== props.task.id &&
    !hovered() &&
    !focused();
  const receded = (): boolean => props.task.status === "later" && quietMark();
  const detailTone = (): "laterInk" | "muted" =>
    receded() ? "laterInk" : "muted";
  const titleTone = (): "ink" | "laterInk" | "mutedInk" => {
    if (selected()) {
      return "ink";
    }
    return receded() ? "laterInk" : "mutedInk";
  };
  let target: ViewRef | undefined;
  let wasSelected = false;
  effect(() => {
    const here = props.selectedTask === props.task.id;
    if (here && !wasSelected) {
      queueMicrotask(() =>
        target?.reveal({ vertical: "nearest", animated: false }),
      );
    }
    wasSelected = here;
  });
  const branch = (): TaskBranch | undefined =>
    props.layout?.nodes.get(props.task.id);
  const parent = (): TaskBranch | undefined => branch()?.parent;
  const folded = (): boolean | undefined =>
    props.layout?.folded.has(props.task.id);
  const count = (): number => branch()?.children.length ?? 0;
  const unread = computed(
    () => host.section("taskChats", "unread")?.[props.task.id] ?? 0,
  );
  const title = (): string => `#${props.task.number} ${props.task.title}`;
  const runtime = (): string | undefined =>
    taskExecutorRuntime(props.task, host.agentDisplay);
  const streaming = (): boolean =>
    running(props.task) && host.taskStreaming(props.task);
  const state = (): string => {
    const { status, runStatus } = props.task;
    return (status === "in_progress" ||
      (status === "later" && isExecutingRunStatus(runStatus))) &&
      runStatus
      ? runStateText(runStatus, "log")
      : statusName(status);
  };
  const hintText = (): string => {
    const above = parent();
    const replies = unread();
    return [
      above &&
      (props.task.parentId === undefined ||
        props.task.parentId === null ||
        props.task.parentId === "")
        ? uiText("sidebarFromConversation", { number: above.task.number })
        : above?.parent
          ? `#${above.task.number}`
          : undefined,
      props.layout?.labels.get(props.task.projectId ?? ""),
      replies > 0
        ? uiText(replies === 1 ? "sidebarUnreadOne" : "sidebarUnreadMessages", {
            count: replies,
          })
        : undefined,
      swarmNeedsAttention() ? uiText("swarmNeedsYou") : undefined,
      state(),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const indent = (): number =>
    props.layout ? (parent() ? space[24] : space[8]) : space[32];
  return (
    <>
      <View
        style={{
          ...row,
          marginLeft: indent(),
          marginRight: space[8],
          marginBottom: space[1],
          flexShrink: 0,
        }}
      >
        <If when={props.layout}>
          <View style={{ width: control.sm, flexShrink: 0 }}>
            <If when={count()}>
              <Button
                label={uiText(
                  folded() === true ? "sidebarExpandTask" : "sidebarFoldTask",
                  { number: props.task.number },
                )}
                icon={folded() === true ? "right" : "down"}
                iconOnly
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                onPress={() => props.layout?.toggle(props.task.id)}
              />
            </If>
          </View>
        </If>
        <View style={{ ...row, position: "relative", flex: 1, minWidth: 0 }}>
          <ContextMenu disabled={!canPin()}>
            <ContextMenuTrigger
              ref={(node) => {
                target = node;
              }}
              testID={`project-task-${props.task.id}`}
              role="button"
              accessibilityLabel={title()}
              accessibilityDescription={hintText()}
              accessibilityState={{
                selected: selected(),
                // The library marks every trigger as expandable, including disabled menus.
                ...(canPin() ? {} : { hasPopup: false, expanded: undefined }),
              }}
              tooltip={hint(`${title()} · ${hintText()}`, c)}
              onPress={() => {
                props.taskLinks?.open(props.task.id, "main");
              }}
              onMouseEnter={() => {
                hovered.set(canHover);
              }}
              onMouseLeave={() => {
                hovered.set(false);
              }}
              onFocusIn={() => {
                focused.set(true);
              }}
              onFocusOut={() => {
                focused.set(false);
              }}
              focusVisibleStyle={focusRing(c(), "inset")}
              hoverStyle={{
                backgroundColor: selected() ? c().selected : c().selectedSoft,
              }}
              style={{
                ...row,
                ...hoverFade(),
                flex: 1,
                minWidth: 0,
                paddingHorizontal: space[8],
                gap: taskRowGap,
                height: taskRowHeight,
                cursor: "pointer",
                borderRadius: radius.md,
                backgroundColor: selected() ? c().selected : "transparent",
              }}
            >
              <View
                testID={`task-status-${props.task.id}`}
                style={{
                  width: icon.sm,
                  alignItems: "center",
                  flexShrink: 0,
                }}
              >
                <If
                  when={streaming()}
                  else={
                    <If
                      when={
                        taskRunning() ||
                        (props.task.status === "in_progress" &&
                          problem(props.task))
                      }
                      else={
                        <TaskGlyph
                          sidebar
                          status={props.task.status}
                          tone={receded() ? "laterInk" : undefined}
                          size={icon.sm}
                          testID={`task-status-glyph-${props.task.id}`}
                        />
                      }
                    >
                      <StatusDot
                        size={icon.sm}
                        color={problem(props.task) ? c().red : c().activityBlue}
                        running={taskRunning()}
                        failed={problem(props.task)}
                        testID={`task-status-dot-${props.task.id}`}
                      />
                    </If>
                  }
                >
                  <TaskStreamingRing
                    size={icon.sm}
                    color={c().activityBlue}
                    testID={`task-streaming-${props.task.id}`}
                  />
                </If>
              </View>
              <If when={runtime()}>
                {(id) => (
                  <RuntimeMark
                    runtime={id()}
                    size={icon.sm}
                    monochrome={quietMark()}
                    tone={quietMark() ? detailTone() : "ink"}
                    testID={`task-runtime-${props.task.id}-${id()}`}
                  />
                )}
              </If>
              <View
                testID={`task-title-${props.task.id}`}
                style={{ flex: 1, minWidth: 0 }}
              >
                <Label
                  variant="small"
                  tone={titleTone()}
                  weight={taskChatWeight(unread(), selected())}
                  lines={1}
                >
                  {props.task.title}
                </Label>
              </View>
              <TaskSwarmMark
                executionMode={props.task.executionMode}
                selected={selected()}
                testID={`task-swarm-mark-${props.task.id}`}
              />
              <TaskPinMark
                pinned={props.task.pinned}
                selected={selected()}
                testID={`task-pin-mark-${props.task.id}`}
              />
              <If when={count()}>
                <View
                  style={{ ...row, gap: space[4], flexShrink: 0 }}
                  accessibilityLabel={uiText(
                    branch()?.children.some(
                      (child) =>
                        child.task.parentId === undefined ||
                        child.task.parentId === null ||
                        child.task.parentId === "",
                    ) === true
                      ? "sidebarRelatedTasks"
                      : "sidebarChildren",
                    { count: count() },
                  )}
                >
                  <If when={folded() === true && (branch()?.active ?? 0) > 0}>
                    <StatusDot color={c().activityBlue} running />
                    <Label variant="caption" tone="muted">
                      {branch()?.active}
                    </Label>
                  </If>
                  <If when={folded() === true && (branch()?.alerts ?? 0) > 0}>
                    <AlertMark
                      label={uiText("projectTaskAlerts", {
                        count: branch()?.alerts ?? 0,
                      })}
                      testID={`child-alert-${props.task.id}`}
                    />
                  </If>
                  <If when={folded() !== true || (branch()?.active ?? 0) === 0}>
                    <Label variant="caption" tone="muted">
                      {count()}
                    </Label>
                  </If>
                </View>
              </If>
              <If when={unread() > 0}>
                <UnreadPill
                  testID={`task-unread-${props.task.id}`}
                  count={unread()}
                />
              </If>
              <If
                when={problem(props.task) || props.task.status === "in_review"}
              >
                <View
                  testID={
                    problem(props.task)
                      ? `task-alert-${props.task.id}`
                      : undefined
                  }
                  style={{ flexShrink: 0 }}
                >
                  <Label
                    variant="caption"
                    tone={problem(props.task) ? "red" : "warning"}
                  >
                    {state()}
                  </Label>
                </View>
              </If>
              <If
                when={
                  !problem(props.task) &&
                  props.task.status !== "in_review" &&
                  swarmNeedsAttention()
                }
              >
                <View
                  testID={`task-swarm-attention-${props.task.id}`}
                  style={{ flexShrink: 0 }}
                >
                  <Label variant="caption" tone="warningInk">
                    {uiText("swarmNeedsYou")}
                  </Label>
                </View>
              </If>
              <If when={showMutedStatus()}>
                <View
                  testID={
                    props.task.status === "later"
                      ? `task-later-${props.task.id}`
                      : undefined
                  }
                  style={{ flexShrink: 0 }}
                >
                  <Label variant="caption" tone={detailTone()}>
                    {state()}
                  </Label>
                </View>
              </If>
            </ContextMenuTrigger>
            <ContextMenuContent
              presentation={sheet() ? "sheet" : "popover"}
              sideOffset={0}
              popupStyle={
                sheet()
                  ? menuSheetSurface(c())
                  : {
                      ...popupSurface(c()),
                      width: taskMenuWidth,
                      paddingVertical: space[4],
                    }
              }
            >
              <If when={sheet()}>
                <View
                  style={{
                    ...row,
                    height: taskSheetHeaderHeight,
                    paddingHorizontal: space[16],
                  }}
                >
                  <Label
                    variant="small"
                    tone="muted"
                    lines={1}
                    style={{ flex: 1 }}
                  >
                    {title()}
                  </Label>
                </View>
              </If>
              <If when={canPin()}>
                <ContextMenuItem
                  accessibilityLabel={pinLabel()}
                  style={{ minHeight: sheet() ? control.touch : control.md }}
                  onSelect={() => {
                    if (!canPin()) {
                      return;
                    }
                    void host.action(async () => {
                      await host.call("tasks", "update", {
                        taskId: props.task.id,
                        pinned: !(props.task.pinned === true),
                      });
                    });
                  }}
                >
                  <Label variant="small">{pinLabel()}</Label>
                </ContextMenuItem>
              </If>
            </ContextMenuContent>
          </ContextMenu>
        </View>
      </View>
      <TaskL2Children
        indent={props.layout ? indent() + control.sm + space[8] : undefined}
        hideChats={!!props.layout}
        task={props.task}
        selectedTask={props.selectedTask}
        taskLinks={props.taskLinks}
        onChatMenu={props.onChatMenu}
      />
    </>
  );
}

export function ProjectWork(props: {
  layout?: TaskLayout | undefined;
  tasks: BoardTaskView[];
  selectedTask?: string;
  taskLinks: TaskLinks | undefined;
  onChatMenu?: ((chatId: string, at: Point) => void) | undefined;
}): JSX.Element {
  return (
    <Each of={props.tasks} key={(item) => item.id}>
      {(task) => (
        <ProjectTask
          layout={props.layout}
          task={task()}
          selectedTask={props.selectedTask}
          taskLinks={props.taskLinks}
          onChatMenu={props.onChatMenu}
        />
      )}
    </Each>
  );
}

interface WorkTarget {
  kind: "task" | "chat";
  id: string;
  label: string;
}

interface WorkingAgent {
  id: string;
  name: string;
  runtime: string;
  targets: WorkTarget[];
}

/** Only an executing task or a member currently replying earns a place in the rail. */
export function WorkingAgents(props: {
  projects: ReadonlyMap<string, ProjectView>;
  chats: ConversationSummary[];
  selected: string;
  selectedTask?: string;
  onOpenTask?: (id: string) => void;
  onConversation: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  follow(() => (host.can("swarms.get") ? "swarms" : undefined));
  const workers = computed(() => {
    const byAgent = new Map<string, WorkingAgent>();
    const agents = new Map(host.agents().map((agent) => [agent.id, agent]));
    const swarms = host.can("swarms.get") ? host.list("swarms") : [];
    const names = new Map<string, number>();
    for (const project of props.projects.values()) {
      if (!project.archived && project.kind !== "agent_home")
        names.set(project.name, (names.get(project.name) ?? 0) + 1);
    }

    const add = (
      projectId: string,
      id: string | null,
      runtime: string | undefined,
      target: WorkTarget,
    ): void => {
      const project = props.projects.get(projectId);
      if (!project || project.archived || project.kind === "agent_home") {
        return;
      }
      if (
        id === null ||
        id === "" ||
        runtime === undefined ||
        runtime === "" ||
        !runtimeHasMark(runtime)
      ) {
        return;
      }
      const worker: WorkingAgent = byAgent.get(id) ?? {
        id,
        name: agents.get(id)?.name ?? runtime,
        runtime,
        targets: [],
      };
      const name =
        names.get(project.name) === 1
          ? project.name
          : `${project.name} · ${project.display}`;
      worker.targets.push({ ...target, label: `${name} · ${target.label}` });
      byAgent.set(id, worker);
    };

    if (props.onOpenTask) {
      for (const task of host.tasks()) {
        const swarmActive =
          task.status === "in_progress" &&
          task.executionMode === "swarm" &&
          hasActiveSwarmWork(findSwarmForTask(swarms, task.id));
        if (
          task.projectId === undefined ||
          task.projectId === null ||
          task.projectId === "" ||
          typeof task.archivedAt === "number" ||
          (!running(task) && !swarmActive)
        ) {
          continue;
        }
        add(
          task.projectId,
          executorOf(task),
          taskExecutorRuntime(task, (id) => agents.get(id)),
          {
            kind: "task",
            id: task.id,
            label: `#${task.number} ${task.title}`,
          },
        );
      }
    }
    for (const chat of props.chats) {
      const project = projectsOf(chat)[0];
      if (!project || chat.type === "free") {
        continue;
      }
      for (const member of chat.participants) {
        if (member.status !== "working") {
          continue;
        }
        add(project, member.agentId, agents.get(member.agentId)?.runtime, {
          kind: "chat",
          id: chat.id,
          label: chat.name,
        });
      }
    }
    return [...byAgent.values()];
  });
  const open = (target: WorkTarget | undefined): void => {
    if (!target) {
      return;
    }
    if (target.kind === "task") {
      props.onOpenTask?.(target.id);
    } else {
      props.onConversation(target.id);
    }
  };
  const selected = (target: WorkTarget): boolean =>
    target.id ===
    (target.kind === "task" ? props.selectedTask : props.selected);
  return (
    <Each of={workers()} key={(worker) => worker.id}>
      {(worker) => {
        const targets = (): WorkTarget[] => worker().targets;
        const button = (onPress?: () => void): JSX.Element => (
          <RailEntry
            testID={`rail-worker-${worker().id}`}
            label={[
              worker().name,
              ...targets().map((target) => target.label),
            ].join(" · ")}
            selected={targets().some(selected)}
            onPress={onPress}
          >
            <RuntimeMark
              runtime={worker().runtime}
              testID={`rail-runtime-${worker().id}-${worker().runtime}`}
            />
          </RailEntry>
        );
        return (
          <If
            when={targets().length > 1}
            else={button(() => {
              open(targets()[0]);
            })}
          >
            <MenuFrame
              sideMenu
              trigger={button()}
              popupStyle={{
                width: sizes.sidebar,
                paddingVertical: space[4],
              }}
            >
              <Each of={targets()} key={(item) => item.kind + item.id}>
                {(item) => (
                  <ActionItem
                    label={item().label}
                    onSelect={() => {
                      open(item());
                    }}
                  />
                )}
              </Each>
            </MenuFrame>
          </If>
        );
      }}
    </Each>
  );
}
