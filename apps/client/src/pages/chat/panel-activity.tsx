import type {
  BoardTaskDetail,
  BoardTaskStatus,
  BoardTaskView,
  MemberView,
  MessageView,
  TaskActivityView,
  TaskRunView,
} from "@eta/client-contracts";
import { statusEntry } from "@eta/client-contracts";
import { computed, View } from "nsh";
import { AgentFace } from "../../components/agent-face";
import { colors, focusRing, Label, row } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { faceColor } from "../../components/face-color";
import { StatusDot } from "../../components/status-dot";
import { avatar, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, relativeTime, useHost } from "../../services/host";
import { statusName, TaskGlyph } from "../tasks/status";
import { activeReply } from "./member-status";

/** One thing that happened in a group, for its activity: a member's turn, or a task. */
interface Happening {
  id: string;
  at: number;
}
type ActivityEvent = Happening &
  (
    | {
        kind: "turnStarted" | "turnEnded" | "turnFailed" | "turnStopped";
        agentId: string;
        replyId: string;
        /** How long a finished turn took, in milliseconds. */
        duration?: number;
      }
    | {
        kind: "taskCreated";
        taskId: string;
        number: number;
        title: string;
        /** The task's status now, for its mark. */
        now: BoardTaskStatus;
        /** The member that made it; null when the user did. */
        agentId: string | null;
      }
    | {
        kind:
          | "taskRunStarted"
          | "taskRunEnded"
          | "taskRunFailed"
          | "taskRunStopped";
        taskId: string;
        number: number;
        title: string;
        now: BoardTaskStatus;
      }
    | {
        kind: "taskStatus";
        taskId: string;
        number: number;
        title: string;
        now: BoardTaskStatus;
        /** The status it moved to. */
        status: BoardTaskStatus;
      }
  );

/** A task's status changes that the activity names: the ones the user acts on, or that end it. */
const toldStatuses = new Set<string>([
  "in_review",
  "done",
  "blocked",
  "cancelled",
]);

/**
 * What happened in a group, newest first: each member's turns (begun, ended, failed or stopped)
 * and its tasks (made, each run begun and ended, moved to a status the user acts on). A turn is
 * read off its rows; a task off its row and, when its page is at hand, its runs and its log.
 */
export function groupActivity(input: {
  /** The conversation's rows as the transcript draws them. */
  rows: MessageView[];
  /** The conversation's tasks, as the board lists them. */
  tasks: BoardTaskView[];
  /** A followed task's page: its runs and its log; undefined for a task not followed. */
  detail: (
    taskId: string,
  ) => { runs: TaskRunView[]; activity: TaskActivityView[] } | undefined;
  /** How many events at most; the rest are older. */
  limit?: number;
}): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (const row of input.rows) {
    if (
      (row.author !== "agent" && row.author !== "captain") ||
      row.kind !== "message" ||
      !row.agentId
    )
      continue;
    const who = { agentId: row.agentId, replyId: row.id };
    events.push({
      id: `turn:${row.id}:started`,
      kind: "turnStarted",
      at: row.createdAt,
      ...who,
    });
    if (row.status === "done")
      events.push({
        id: `turn:${row.id}:ended`,
        kind: "turnEnded",
        at: row.updatedAt,
        ...who,
        duration: Math.max(0, row.updatedAt - row.createdAt),
      });
    else if (row.status === "failed" || row.status === "stopped")
      events.push({
        id: `turn:${row.id}:${row.status}`,
        kind: row.status === "failed" ? "turnFailed" : "turnStopped",
        at: row.updatedAt,
        ...who,
      });
  }
  for (const task of input.tasks) {
    const named = {
      taskId: task.id,
      number: task.number,
      title: task.title,
      now: task.status,
    };
    events.push({
      id: `task:${task.id}:created`,
      kind: "taskCreated",
      at: task.createdAt,
      ...named,
      agentId: task.createdBy?.kind === "agent" ? task.createdBy.agentId : null,
    });
    const page = input.detail(task.id);
    if (!page) {
      // Not followed, or its page not come yet: the row still says when its run began.
      if (task.runStartedAt)
        events.push({
          id: `task:${task.id}:run:started`,
          kind: "taskRunStarted",
          at: task.runStartedAt,
          ...named,
        });
      continue;
    }
    for (const run of page.runs) {
      if (run.startedAt !== null)
        events.push({
          id: `task:${task.id}:run:${run.id}:started`,
          kind: "taskRunStarted",
          at: run.startedAt,
          ...named,
        });
      if (run.finishedAt !== null)
        events.push({
          id: `task:${task.id}:run:${run.id}:${run.status}`,
          kind:
            run.status === "completed"
              ? "taskRunEnded"
              : run.status === "failed"
                ? "taskRunFailed"
                : "taskRunStopped",
          at: run.finishedAt,
          ...named,
        });
    }
    for (const entry of page.activity) {
      if (entry.kind !== "status") continue;
      const to = statusEntry(entry.data)?.to;
      if (to === undefined || !toldStatuses.has(to)) continue;
      events.push({
        id: `task:${task.id}:status:${entry.id}`,
        kind: "taskStatus",
        at: entry.createdAt,
        ...named,
        status: to,
      });
    }
  }
  return events
    .filter((event) => Number.isFinite(event.at))
    .sort((a, b) => b.at - a.at)
    .slice(0, input.limit ?? 60);
}

/** How long a turn took, in the reader's language: seconds under a minute, minutes and seconds
 * under an hour, hours and minutes under a day, days and hours past that (docs/DESIGN.md §13). */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const unit = (
    count: number,
    key:
      | "groupDurationSeconds"
      | "groupDurationMinutes"
      | "groupDurationHours"
      | "groupDurationDays",
  ) => uiText(key, { count: String(count) });
  const days = Math.floor(seconds / 86_400);
  if (days)
    return `${unit(days, "groupDurationDays")} ${unit(Math.floor((seconds % 86_400) / 3600), "groupDurationHours")}`;
  const hours = Math.floor(seconds / 3600);
  if (hours)
    return `${unit(hours, "groupDurationHours")} ${unit(Math.floor((seconds % 3600) / 60), "groupDurationMinutes")}`;
  const minutes = Math.floor(seconds / 60);
  return minutes
    ? `${unit(minutes, "groupDurationMinutes")} ${unit(seconds % 60, "groupDurationSeconds")}`
    : unit(seconds, "groupDurationSeconds");
}

/** Names in a row, as a sentence joins them: "Lin and Ada", "Lin, Ada and Grace", "Lin、Ada". */
export function joinNames(names: string[]): string {
  if (names.length < 2) return names.join("");
  const and = uiText("groupNameAnd");
  if (names.length === 2) return names.join(and);
  const comma = uiText("queueSeparator");
  return `${names.slice(0, -1).join(comma)}${and}${names.at(-1)!}`;
}

/**
 * The group's state in one line, atop the panel: what waits for the user, else who is working,
 * else that nobody is. The dot carries the state's colour and nothing else does
 * (docs/DESIGN.md §9).
 */
export function GroupStatus(props: {
  /** How many things in the group wait for the user (the panel's attention count). */
  waiting: number;
  members: MemberView[];
}) {
  const host = useHost();
  const c = colors();
  const working = () =>
    props.members
      .filter((member) => activeReply(member.status))
      .map((member) => host.agent(member.agentId)?.name ?? uiText("agent"));
  const text = () =>
    props.waiting > 0
      ? uiText("waitingForYou", { value1: props.waiting })
      : working().length
        ? uiText("groupStatusWorking", { names: joinNames(working()) })
        : uiText("groupStatusQuiet");
  const color = () =>
    props.waiting > 0 ? c().warning : working().length ? c().blue : c().muted;
  return (
    <View
      testID="group-status"
      accessibilityLabel={text()}
      style={{
        ...row,
        height: space[32],
        gap: space[8],
        paddingHorizontal: space[12],
        flexShrink: 0,
      }}
    >
      <StatusDot
        color={color()}
        opacity={props.waiting > 0 || working().length ? 1 : 0.4}
      />
      <Label variant="small" tone="muted" lines={1} style={{ flex: 1 }}>
        {text()}
      </Label>
    </View>
  );
}

/** How many of a group's tasks have their page asked for: the ones touched last. */
const followedTasks = 8;

/**
 * The Activity tab: what happened in the group, newest first. A line goes to where it happened:
 * a turn to its reply, a task to its page.
 */
export function ActivityTab(props: {
  conversationId: string;
  rows: MessageView[];
  onTask: (id: string) => void;
  /** Takes the reader to the reply in the transcript. */
  onReply: (replyId: string) => void;
}) {
  const host = useHost();
  const tasks = () =>
    host.tasks().filter((task) => task.conversationId === props.conversationId);
  const followed = computed(() =>
    [...tasks()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, followedTasks)
      .map((task) => task.id),
  );
  const detail = (taskId: string) => {
    const page = host.section<BoardTaskDetail>(`tasks.${taskId}`, "task");
    if (!page) return undefined;
    return {
      runs: page.runs,
      activity: host.list<TaskActivityView>(`tasks.${taskId}`, "activity"),
    };
  };
  const events = computed(() =>
    groupActivity({ rows: props.rows, tasks: tasks(), detail }),
  );
  return (
    <View testID="panel-activity" style={{ paddingVertical: space[4] }}>
      <Each of={followed()} key={(id) => id}>
        {(id) => <FollowTask id={id()} />}
      </Each>
      <If
        when={events().length}
        else={
          <EmptyState
            size="row"
            status="empty"
            loading={null}
            error={null}
            empty={{ title: uiText("groupNoActivity") }}
            style={{ paddingHorizontal: space[12] }}
          />
        }
      >
        <Each of={events()} key={(event) => event.id}>
          {(event) => (
            <ActivityRow
              event={event()}
              onTask={props.onTask}
              onReply={props.onReply}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

function FollowTask(props: { id: string }) {
  follow(() => `tasks.${props.id}`);
  return null;
}

/** What one line says: who did it (a member, named and coloured, or the task, `#number title`),
 * then what; the mark beside it. */
function said(event: ActivityEvent): {
  /** The member the line leads with, when one does. */
  agentId?: string;
  /** The line's first words when no member leads: a task's number and title, or nothing. */
  lead: string;
  /** What happened; when `status`, the task's mark says it and the words are its name. */
  rest: string;
  status?: BoardTaskStatus;
  tone?: "ink" | "mutedInk" | "warning" | "green" | "red";
  /** The task's mark, for a line about a task. */
  mark?: BoardTaskStatus;
} {
  /** A task's number and title, the words a line about a task leads with. */
  const task = () =>
    "number" in event ? `#${event.number} ${event.title}` : "";
  switch (event.kind) {
    case "turnStarted":
      return {
        agentId: event.agentId,
        lead: "",
        rest: uiText("groupTurnStarted"),
        tone: "mutedInk",
      };
    case "turnEnded":
      return {
        agentId: event.agentId,
        lead: "",
        rest: `${uiText("groupTurnEnded")} · ${uiText("runTook", {
          duration: durationText(event.duration ?? 0),
        })}`,
        tone: "mutedInk",
      };
    case "turnFailed":
      return {
        agentId: event.agentId,
        lead: "",
        rest: uiText("groupTurnFailed"),
        tone: "red",
      };
    case "turnStopped":
      return {
        agentId: event.agentId,
        lead: "",
        rest: uiText("groupTurnStopped"),
        tone: "mutedInk",
      };
    case "taskCreated":
      return event.agentId
        ? {
            agentId: event.agentId,
            lead: "",
            rest: uiText("groupTaskCreated", {
              number: String(event.number),
              title: event.title,
            }),
            tone: "mutedInk",
          }
        : {
            lead: "",
            rest: uiText("groupTaskCreatedByYou", {
              number: String(event.number),
              title: event.title,
            }),
            mark: event.now,
          };
    case "taskRunStarted":
      return {
        lead: task(),
        rest: uiText("groupRunStarted"),
        tone: "mutedInk",
        mark: event.now,
      };
    case "taskRunEnded":
      return {
        lead: task(),
        rest: uiText("groupRunEnded"),
        tone: "mutedInk",
        mark: event.now,
      };
    case "taskRunFailed":
      return {
        lead: task(),
        rest: uiText("groupRunFailed"),
        tone: "red",
        mark: event.now,
      };
    case "taskRunStopped":
      return {
        lead: task(),
        rest: uiText("groupRunStopped"),
        tone: "mutedInk",
        mark: event.now,
      };
    case "taskStatus":
      return {
        lead: task(),
        rest: statusName(event.status),
        status: event.status,
        tone:
          event.status === "done"
            ? "green"
            : event.status === "cancelled"
              ? "mutedInk"
              : "warning",
        mark: event.status,
      };
  }
}

function ActivityRow(props: {
  event: ActivityEvent;
  onTask: (id: string) => void;
  onReply: (replyId: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const words = () => said(props.event);
  /** A member's name, as the host calls it now. */
  const name = () => {
    const { agentId } = words();
    if (!agentId) return "";
    return host.agent(agentId)?.name ?? uiText("taskDeletedAgent");
  };
  /** The line's first words: a member's name, or else what it is about (a task). */
  const lead = () => name() || words().lead;
  /** A member's name in the colour of its face, as the timeline names it; a task in ink. */
  const leadColor = () => {
    const { agentId } = words();
    return agentId
      ? faceColor(host.agent(agentId)?.avatarSeed ?? agentId, c().canvas)
      : c().ink;
  };
  const text = () => [lead(), words().rest].filter(Boolean).join(" ");
  const onPress = () =>
    "taskId" in props.event
      ? props.onTask(props.event.taskId)
      : props.onReply(props.event.replyId);
  return (
    <View
      role="button"
      accessibilityLabel={text()}
      onPress={onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        minHeight: space[32],
        gap: space[8],
        paddingHorizontal: space[12],
        cursor: "pointer",
      }}
    >
      <View
        style={{
          width: avatar.md,
          height: avatar.md,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <If
          when={words().agentId}
          else={
            <If when={words().mark}>
              {(mark) => <TaskGlyph status={mark()} size={icon.md} />}
            </If>
          }
        >
          {(agentId) => <AgentFace id={agentId()} size={avatar.sm} />}
        </If>
      </View>
      <Label
        variant="small"
        tone={words().tone ?? "ink"}
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        <If when={lead()}>
          {() => (
            <Label
              variant="small"
              weight={weight.medium}
              style={{ color: leadColor() }}
            >
              {lead()}
            </Label>
          )}
        </If>
        {lead() ? " " : ""}
        {words().rest}
      </Label>
      <Label variant="caption" tone="muted" lines={1} style={{ flexShrink: 0 }}>
        {relativeTime(props.event.at)}
      </Label>
    </View>
  );
}
