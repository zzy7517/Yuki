import type {
  BoardTaskDetail,
  InboxItemView,
  TaskActivityView,
  TaskRunView,
} from "@eta/client-contracts";
import type { Layout } from "../../src/components";
import { mount, signal, Storage, View, windowSize } from "nsh";
import { Button } from "../../src/components";
import { Pending } from "../../src/pages/chat/pending";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";
import { inboxTrail } from "../../src/services/inbox-trail";

// The task page, opened the way the list opens it or the way the inbox does
// (`entry`), with a long thread or a short one (`length`). "Add a round"
// appends one comment. "Open the other task" swaps to a second long thread.
// `mode` "inbox" is the inbox list with one row's task open beside it.

const start = Date.UTC(2026, 10, 21, 9, 0);
const rounds = 30;

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 600 ? "tablet" : "phone";
}

function detail(id: string, number: number, title: string): BoardTaskDetail {
  return {
    id,
    number,
    title,
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group",
    runStatus: null,
    comments: 0,
    createdAt: start,
    updatedAt: start,
    description: "Add POST /api/login.",
    artifacts: [],
    projectId: null,
    workspace: {
      mode: "local",
      base: { kind: "head" },
      path: null,
      branch: null,
    },
    originConversationId: "group",
    runs: [],
  } as unknown as BoardTaskDetail;
}

function one(
  id: string,
  kind: TaskActivityView["kind"],
  body: string | null,
  at: number,
  data: Record<string, unknown> = {},
): TaskActivityView {
  return {
    id,
    kind,
    runId: null,
    actor: { kind: "user", agentId: null },
    body,
    data,
    createdAt: at,
  };
}

/** Two comments from one person, then a status change. Same author, two cards. */
function pairThread(id: string): TaskActivityView[] {
  return [
    one(`${id}-1`, "comment", "First note", start + 60_000),
    one(`${id}-2`, "comment", "Second note", start + 120_000),
    one(`${id}-status`, "status", null, start + 180_000, {
      from: "todo",
      to: "in_progress",
    }),
  ];
}

function taskRun(
  id: string,
  status: TaskRunView["status"],
  createdAt: number,
  finishedAt: number,
  extra: Partial<TaskRunView> = {},
): TaskRunView {
  return {
    id,
    agentId: null,
    status,
    queueReason: null,
    machineId: null,
    sessionId: id,
    continuesRunId: null,
    workspace: null,
    nudged: false,
    error: null,
    createdAt,
    startedAt: createdAt,
    finishedAt,
    ...extra,
  };
}

/** Two quiet runs, then a failure, then a run whose reply is a comment. */
function runsActivity(): TaskActivityView[] {
  return [
    {
      id: "shipped",
      kind: "comment",
      runId: null,
      actor: { kind: "agent", agentId: "ada" },
      body: "Shipped the login route.",
      data: {},
      createdAt: start + 35_000,
    },
  ];
}

function thread(id: string, label: string, count: number): TaskActivityView[] {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    return {
      id: `${id}-${n}`,
      kind: "comment",
      runId: null,
      actor: { kind: "user", agentId: null },
      body: `${label} ${String(n).padStart(2, "0")}`,
      data: {},
      createdAt: start + n * 60_000,
    };
  });
}

function row(
  id: string,
  taskId: string,
  title: string,
  number: number,
): InboxItemView {
  return {
    id,
    taskId,
    kind: "comment",
    unread: true,
    archived: false,
    snoozeUntil: null,
    held: 0,
    woke: null,
    title,
    number,
    detail: "",
    status: "in_progress",
    actorAgentId: null,
    conversationId: null,
    messageId: null,
    at: start,
  };
}

function Fixture(props: { mode: string; entry: string; length: string }) {
  const host = createHost();
  const taskId = signal("t2");
  const count =
    props.length === "short" || props.length === "runs" ? 0 : rounds;
  const first = detail("t2", 2, "Build the login API");
  const second = detail("t3", 3, "Build the other API");
  if (props.length === "runs") {
    first.runs = [
      taskRun("q1", "completed", start + 1_000, start + 4_000),
      taskRun("q2", "completed", start + 5_000, start + 8_000),
      taskRun("bad", "failed", start + 20_000, start + 24_000, {
        error: "boom",
      }),
      taskRun("pub", "completed", start + 30_000, start + 40_000),
    ];
  }
  const activityOf = (id: string, label: string) =>
    props.length === "pair"
      ? pairThread(id)
      : props.length === "runs" && id === "t2"
        ? runsActivity()
        : thread(id, label, count);
  const target = (id: string, task: BoardTaskDetail, label: string) => ({
    version: 1,
    revisions: {},
    sections: { task, activity: activityOf(id, label) },
  });
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", name: "Ada" }] },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [first, second] },
      },
      "tasks.t2": target("t2", first, "Round"),
      "tasks.t3": target("t3", second, "Other"),
      inbox: {
        version: 1,
        revisions: {},
        sections: {
          list: [],
          items: [
            row("i2", "t2", "Build the login API", 2),
            row("i3", "t3", "Build the other API", 3),
          ],
        },
      },
      captain: { version: 1, revisions: {}, sections: { operations: [] } },
      routines: { version: 1, revisions: {}, sections: { list: [] } },
    },
  }));
  host.call = (async () => undefined) as typeof host.call;
  function addRound() {
    const id = taskId();
    const key = `tasks.${id}`;
    host.state.update((state) => {
      const current = state.targets[key];
      if (!current) return state;
      const activity = [...(current.sections.activity as TaskActivityView[])];
      const n = activity.length + 1;
      activity.push({
        id: `${id}-extra-${n}`,
        kind: "comment",
        runId: null,
        actor: { kind: "user", agentId: null },
        body: `${id === "t2" ? "Round" : "Other"} ${String(n).padStart(2, "0")}`,
        data: {},
        createdAt: start + n * 60_000,
      });
      return {
        ...state,
        targets: {
          ...state.targets,
          [key]: {
            ...current,
            sections: { ...current.sections, activity },
          },
        },
      };
    });
  }
  const noop = () => {};
  const layout = () => layoutOf(windowSize().width);
  if (props.mode === "inbox") {
    return (
      <Host.Provider value={host}>
        <View style={{ flex: 1, width: 300 }}>
          <Pending layout="tablet" taskId="t2" onTask={noop} />
        </View>
      </Host.Provider>
    );
  }
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Button label="Add a round" onPress={addRound} />
        <Button
          label="Open the other task"
          onPress={() => taskId.set(taskId() === "t2" ? "t3" : "t2")}
        />
        <TaskDetail
          id={taskId()}
          layout={layout()}
          onClose={noop}
          onTask={noop}
        />
      </View>
    </Host.Provider>
  );
}

void Promise.all([
  Storage.getItem("mode"),
  Storage.getItem("entry"),
  Storage.getItem("length"),
]).then(([mode, entry, length]) => {
  inboxTrail.set(entry === "inbox" ? ["t2", "t3"] : null);
  mount(() => (
    <Fixture
      mode={mode ?? "page"}
      entry={entry ?? "list"}
      length={length ?? "long"}
    />
  ));
});
