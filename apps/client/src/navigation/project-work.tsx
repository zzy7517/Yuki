import type { BoardTaskView } from "@eta/client-contracts";
import { executorOf, isExecutingRunStatus } from "@eta/client-contracts";
import { computed, View } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../components";
import { hoverFade } from "../components/motion";
import { RuntimeMark } from "../components/runtime-mark";
import { StatusDot } from "../components/status-dot";
import { avatar, icon, radius, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import { runStateText } from "../pages/tasks/run-state";
import { statusName, TaskGlyph } from "../pages/tasks/status";
import { useHost } from "../services/host";
import { hint } from "../ui";

/**
 * The runtime the task's executor actually runs. Named agents and runtime-only bindings both
 * carry it on the agent record. A `runtime:` id is the library's direct runtime choice. Leader,
 * model and the executor's name are not used: they can name a different brand.
 */
export function taskExecutorRuntime(
  task: Pick<BoardTaskView, "assigneeAgentId" | "createdBy">,
  agent: (id: string) => { runtime: string } | undefined,
): string | undefined {
  const id = executorOf(task);
  if (id === null || id === "") return undefined;
  const known = agent(id)?.runtime;
  if (known !== undefined && known !== "") return known;
  if (!id.startsWith("runtime:")) return undefined;
  const runtime = id.slice("runtime:".length);
  return runtime === "" ? undefined : runtime;
}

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

function ProjectTask(props: {
  task: BoardTaskView;
  selected: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const host = useHost();
  const title = () => `#${props.task.number} ${props.task.title}`;
  const runtime = () => taskExecutorRuntime(props.task, host.agent);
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
        marginLeft: space[24],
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
          when={
            running(props.task) ||
            (props.task.status === "in_progress" && problem(props.task))
          }
          else={<TaskGlyph status={props.task.status} size={icon.sm} />}
        >
          <StatusDot
            size={icon.sm}
            color={problem(props.task) ? c().red : c().blue}
            running={running(props.task)}
            failed={problem(props.task)}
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

export function ProjectTaskToggle(props: {
  project: string;
  count: number;
  folded: boolean;
  onToggle: () => void;
}) {
  const c = colors();
  const toggle = () =>
    uiText(props.folded ? "expandProjectTasks" : "foldProjectTasks", {
      project: props.project,
    });
  return (
    <View
      role="button"
      accessibilityLabel={toggle()}
      accessibilityHint={uiText("projectTaskCount", { count: props.count })}
      accessibilityState={{ expanded: !props.folded }}
      tooltip={hint(toggle(), c)}
      onPress={props.onToggle}
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      style={{
        ...row,
        ...hoverFade(),
        height: space[32],
        flexShrink: 0,
        paddingHorizontal: space[8],
        gap: space[8],
        borderRadius: radius.md,
        cursor: "pointer",
      }}
    >
      <Label variant="small" tone="muted">
        {props.count}
      </Label>
      <Icon
        name={props.folded ? "right" : "down"}
        size={icon.sm}
        tone="muted"
      />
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
