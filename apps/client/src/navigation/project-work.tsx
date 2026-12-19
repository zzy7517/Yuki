import type { BoardTaskView, ProjectView } from "@eta/client-contracts";
import { isExecutingRunStatus } from "@eta/client-contracts";
import { computed, signal, View } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../components";
import { hoverFade } from "../components/motion";
import { StatusDot } from "../components/status-dot";
import { icon, radius, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import { runStateText } from "../pages/tasks/run-state";
import { statusName, TaskGlyph } from "../pages/tasks/status";
import { useHost } from "../services/host";
import { hint } from "../ui";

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
          <StatusDot
            color={active() ? c().green : c().blue}
            running={!active()}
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

function ProjectTask(props: {
  task: BoardTaskView;
  selected: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const title = () => `#${props.task.number} ${props.task.title}`;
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
          when={running(props.task) || problem(props.task)}
          else={<TaskGlyph status={props.task.status} size={icon.sm} />}
        >
          <StatusDot color={problem(props.task) ? c().red : c().green} />
        </If>
      </View>
      <Label
        variant="small"
        tone={props.selected ? "ink" : "mutedInk"}
        weight={props.selected ? weight.medium : weight.regular}
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {props.task.title}
      </Label>
      <If when={problem(props.task)}>
        <AlertMark label={state()} testID={`task-alert-${props.task.id}`} />
      </If>
    </View>
  );
}

/** The chat and the task disclosure are independent keyboard and pointer targets. */
export function ProjectWork(props: {
  project: ProjectView;
  tasks: BoardTaskView[];
  mainRunning: boolean;
  selected: boolean;
  onOpenChat: () => void;
  selectedTask?: string;
  onOpenTask: (id: string) => void;
}) {
  const c = colors();
  const host = useHost();
  const folded = signal(false);
  const count = () => props.tasks.length;
  const name = () => {
    const id = props.project.leaderAgentId;
    return id ? (host.agent(id)?.name ?? id) : undefined;
  };
  const toggle = () =>
    uiText(folded() ? "expandProjectTasks" : "foldProjectTasks", {
      project: props.project.name,
    });
  const description = () =>
    [
      props.project.name,
      name() ? `${uiText("leader")} · ${name()}` : uiText("leaderUnset"),
      props.mainRunning ? uiText("running") : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <>
      <View
        testID={`project-lead-${props.project.id}`}
        style={{
          ...row,
          height: space[32],
          flexShrink: 0,
          marginLeft: space[24],
          marginRight: space[8],
        }}
      >
        <View
          testID={`project-chat-${props.project.id}`}
          role="button"
          accessibilityLabel={description()}
          accessibilityHint={uiText("openMainChat")}
          accessibilityState={{ selected: props.selected }}
          tooltip={hint(`${uiText("openMainChat")} · ${description()}`, c)}
          onPress={props.onOpenChat}
          focusVisibleStyle={focusRing(c(), "inset")}
          hoverStyle={{
            backgroundColor: props.selected ? c().selected : c().selectedSoft,
          }}
          style={{
            ...row,
            ...hoverFade(),
            flex: 1,
            minWidth: 0,
            height: "100%",
            paddingHorizontal: space[8],
            gap: space[8],
            borderRadius: radius.md,
            cursor: "pointer",
            backgroundColor: props.selected ? c().selected : "transparent",
          }}
        >
          <View style={{ width: icon.sm, alignItems: "center", flexShrink: 0 }}>
            <StatusDot
              color={props.mainRunning ? c().green : c().muted}
              running={!props.mainRunning}
            />
          </View>
          <If when={name()}>
            <Label variant="caption" weight={weight.strong} tone="mutedInk">
              {uiText("projectLeadShort")}
            </Label>
          </If>
          <Label
            lines={1}
            variant="small"
            tone={props.selected ? "ink" : "muted"}
            weight={props.selected ? weight.medium : weight.regular}
            style={{ flex: 1, minWidth: 0 }}
          >
            {name() ?? uiText("leaderUnset")}
          </Label>
        </View>
        <If when={count()}>
          <View
            role="button"
            accessibilityLabel={toggle()}
            accessibilityHint={uiText("projectTaskCount", { count: count() })}
            accessibilityState={{ expanded: !folded() }}
            tooltip={hint(toggle(), c)}
            onPress={() => folded.set(!folded())}
            focusVisibleStyle={focusRing(c(), "inset")}
            hoverStyle={{ backgroundColor: c().selectedSoft }}
            style={{
              ...row,
              ...hoverFade(),
              height: "100%",
              flexShrink: 0,
              paddingHorizontal: space[8],
              gap: space[8],
              borderRadius: radius.md,
              cursor: "pointer",
            }}
          >
            <Label variant="small" tone="muted">
              {count()}
            </Label>
            <Icon
              name={folded() ? "right" : "down"}
              size={icon.sm}
              tone="muted"
            />
          </View>
        </If>
      </View>
      <If when={!folded()}>
        <Each of={props.tasks} key={(item) => item.id}>
          {(task) => (
            <ProjectTask
              task={task()}
              selected={props.selectedTask === task().id}
              onPress={() => props.onOpenTask(task().id)}
            />
          )}
        </Each>
      </If>
    </>
  );
}
