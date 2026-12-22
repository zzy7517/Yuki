import type {
  BoardTaskView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import { executorOf, isExecutingRunStatus } from "@yuki/client-contracts";
import type { MotionSpec } from "nsh";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  reduceMotion,
  View,
} from "nsh";
import {
  ActionItem,
  colors,
  focusRing,
  Label,
  row,
  sizes,
} from "../components";
import { MenuFrame } from "../components/menu";
import { hoverFade, motion } from "../components/motion";
import { runtimeHasMark, RuntimeMark } from "../components/runtime-mark";
import { StatusDot } from "../components/status-dot";
import { avatar, icon, radius, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import { taskExecutorRuntime } from "../pages/tasks/facts";
import { runStateText } from "../pages/tasks/run-state";
import { statusName, TaskGlyph } from "../pages/tasks/status";
import { useHost } from "../services/host";
import { projectsOf } from "../services/bindings";
import { hint } from "../ui";
import { RailEntry } from "./rail-controls";

/** An in-progress task may have stopped, failed or still be queued. */
const running = (task: BoardTaskView) =>
  task.status === "in_progress" && isExecutingRunStatus(task.runStatus);
const problem = (task: BoardTaskView) =>
  task.status === "blocked" ||
  (task.status === "in_progress" && task.runStatus === "failed");

function AlertMark(props: { label: string; testID: string }) {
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
}) {
  const c = colors();
  const active = computed(() => props.tasks.filter(running).length);
  const problems = computed(() => props.tasks.filter(problem).length);
  // A folded project may have a chat replying even with no tasks executing.
  const summary = () =>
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
          <StatusDot color={active() ? c().green : c().blue} running />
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
}) {
  const spin = createMotion();
  effect(() => {
    if (reduceMotion()) {
      spin.stop();
      spin.reset();
      return;
    }
    void spin.play({ ...outputRingTurn, iterations: "infinite" });
  });
  cleanup(() => spin.stop());
  const src = () => {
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

function ProjectTask(props: {
  task: BoardTaskView;
  selected: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const host = useHost();
  const title = () => `#${props.task.number} ${props.task.title}`;
  const runtime = () => taskExecutorRuntime(props.task, host.agentDisplay);
  const streaming = () => running(props.task) && host.taskStreaming(props.task);
  const state = () => {
    const { status, runStatus } = props.task;
    return status === "in_progress" && runStatus
      ? runStateText(runStatus, "log")
      : statusName(status);
  };
  return (
    <View
      testID={`project-task-${props.task.id}`}
      role="button"
      accessibilityLabel={title()}
      accessibilityHint={state()}
      accessibilityState={{ selected: props.selected }}
      tooltip={hint(`${title()} · ${state()}`, c)}
      onPress={props.onPress}
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={{
        backgroundColor: props.selected ? c().selected : c().selectedSoft,
      }}
      style={{
        ...row,
        ...hoverFade(),
        marginLeft: space[40],
        marginRight: space[8],
        paddingHorizontal: space[8],
        gap: space[8],
        height: space[32],
        flexShrink: 0,
        cursor: "pointer",
        borderRadius: radius.md,
        backgroundColor: props.selected ? c().selected : "transparent",
      }}
    >
      <View style={{ width: icon.sm, alignItems: "center", flexShrink: 0 }}>
        <If
          when={streaming()}
          else={
            <If
              when={
                running(props.task) ||
                (props.task.status === "in_progress" && problem(props.task))
              }
              else={
                <TaskGlyph
                  status={props.task.status}
                  size={icon.sm}
                  testID={`task-status-glyph-${props.task.id}`}
                />
              }
            >
              <StatusDot
                size={icon.sm}
                color={problem(props.task) ? c().red : c().blue}
                running={running(props.task)}
                failed={problem(props.task)}
                testID={`task-status-dot-${props.task.id}`}
              />
            </If>
          }
        >
          <TaskStreamingRing
            size={icon.sm}
            color={c().blue}
            testID={`task-streaming-${props.task.id}`}
          />
        </If>
      </View>
      <If when={runtime()}>
        {(id) => (
          <RuntimeMark
            runtime={id()}
            size={avatar.sm}
            testID={`task-runtime-${props.task.id}-${id()}`}
          />
        )}
      </If>
      <Label
        variant="small"
        tone={props.selected ? "ink" : "mutedInk"}
        weight={props.selected ? weight.medium : weight.regular}
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {props.task.title}
      </Label>
      <If when={problem(props.task) || props.task.status === "in_review"}>
        <View
          testID={
            problem(props.task) ? `task-alert-${props.task.id}` : undefined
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
    </View>
  );
}

export function ProjectWork(props: {
  tasks: BoardTaskView[];
  selectedTask?: string;
  onOpenTask: (id: string) => void;
}) {
  return (
    <Each of={props.tasks} key={(item) => item.id}>
      {(task) => (
        <ProjectTask
          task={task()}
          selected={props.selectedTask === task().id}
          onPress={() => props.onOpenTask(task().id)}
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
}) {
  const host = useHost();
  const c = colors();
  const workers = computed(() => {
    const byAgent = new Map<string, WorkingAgent>();
    const agents = new Map(host.agents().map((agent) => [agent.id, agent]));
    const names = new Map<string, number>();
    for (const project of props.projects.values())
      if (!project.archived && project.kind !== "agent_home")
        names.set(project.name, (names.get(project.name) ?? 0) + 1);

    const add = (
      projectId: string,
      id: string | null,
      runtime: string | undefined,
      target: WorkTarget,
    ) => {
      const project = props.projects.get(projectId);
      if (!project || project.archived || project.kind === "agent_home") return;
      if (!id || !runtime || !runtimeHasMark(runtime)) return;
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
        if (!task.projectId || task.archivedAt != null || !running(task))
          continue;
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
      if (!project || chat.type === "free") continue;
      for (const member of chat.participants) {
        if (member.status !== "working") continue;
        add(project, member.agentId, agents.get(member.agentId)?.runtime, {
          kind: "chat",
          id: chat.id,
          label: chat.name,
        });
      }
    }
    return [...byAgent.values()];
  });
  const open = (target: WorkTarget | undefined) => {
    if (!target) return;
    if (target.kind === "task") props.onOpenTask?.(target.id);
    else props.onConversation(target.id);
  };
  const selected = (target: WorkTarget) =>
    target.id ===
    (target.kind === "task" ? props.selectedTask : props.selected);
  return (
    <Each of={workers()} key={(worker) => worker.id}>
      {(worker) => {
        const targets = () => worker().targets;
        const button = (onPress?: () => void) => (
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
            else={button(() => open(targets()[0]))}
          >
            <MenuFrame
              sideMenu
              trigger={button()}
              popupStyle={{
                width: sizes.sidebar,
                backgroundColor: c().canvas,
                borderWidth: 1,
                borderColor: c().strong,
              }}
            >
              <Each of={targets()} key={(item) => item.kind + item.id}>
                {(item) => (
                  <ActionItem
                    label={item().label}
                    onSelect={() => open(item())}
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
