import type {
  AgentView,
  BoardTaskDetail,
  ProjectView,
  SwarmSnapshotView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { isRecord } from "@yuki/json";
import { colorScheme, mount, signal, Storage, Text, View } from "nsh";
import { palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";
import { Fonts, Palette, Screen, type Layout } from "../../src/ui";

const now = 1_770_000_000_000;
const minutes = (count: number): number => now - count * 60_000;
const noop = (): void => {};
const fixtureColors = () => palette(colorScheme());

const op = (target: string, action: string) => ({
  name: `${target}.${action}`,
  target,
  action,
});

const agents: AgentView[] = [
  {
    id: "ada",
    name: "Ada",
    instructions: "",
    persona: "",
    model: null,
    runtime: "claude",
    thinkingLevel: null,
    machineId: "m1",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/ada",
    homeProjectId: "home-ada",
    status: "idle",
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
  {
    id: "bo",
    name: "Bo",
    instructions: "",
    persona: "",
    model: null,
    runtime: "codex",
    thinkingLevel: null,
    machineId: "m1",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/bo",
    homeProjectId: "home-ada",
    status: "idle",
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
];

const projects: ProjectView[] = [
  {
    id: "p-site",
    machineId: "m1",
    path: "/workspace/site",
    display: "~/workspace/site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
];

function makeTaskDetail(extra: Partial<BoardTaskDetail> = {}): BoardTaskDetail {
  return {
    id: "t-1",
    number: 12,
    title: "Auth overhaul",
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: null,
    originConversationId: null,
    executionConversationId: "conv-task-1",
    projectId: "p-site",
    executionMode: "single",
    runStatus: null,
    comments: 0,
    createdAt: minutes(20),
    updatedAt: minutes(1),
    description: "Refactor authentication handlers",
    artifacts: [],
    workspace: {
      mode: "worktree",
      base: "main",
      path: "/workspace/site/.worktrees/t-1",
      branch: "yuki/auth-overhaul",
    },
    runs: [],
    ...extra,
  };
}

function makeEagerSwarmSnapshot(withWorkers: boolean): SwarmSnapshotView {
  const coord = {
    name: "coordinator",
    role: "coordinator" as const,
    conversationId: "conv-task-1",
    agentId: "ada",
    runtime: "claude",
    model: "claude:claude-sonnet-4",
    parent: null,
    group: null,
    state: "waiting" as const,
    done: false,
    posts: withWorkers ? 1 : 0,
    lastPostAt: withWorkers ? minutes(5) : null,
    activity: null,
    unread: 0,
    brief: null,
    channels: [],
    workdir: "/workspace/site/.worktrees/t-1",
    joinedAt: minutes(10),
  };
  const apiWorker = {
    name: "api",
    role: "worker" as const,
    conversationId: "conv-api",
    agentId: "bo",
    runtime: "codex",
    model: "codex:gpt-5",
    parent: "coordinator",
    group: null,
    state: "working" as const,
    done: false,
    posts: 2,
    lastPostAt: minutes(1),
    activity: "Implementing JWT middleware",
    unread: 0,
    brief: "Implement JWT middleware",
    channels: [],
    workdir: "/workspace/site/.worktrees/t-1-api",
    branch: "swarm/api-1",
    joinedAt: minutes(9),
  };
  const webWorker = {
    name: "web",
    role: "worker" as const,
    conversationId: "conv-web",
    agentId: "ada",
    runtime: "claude",
    model: "claude:claude-sonnet-4",
    parent: "coordinator",
    group: null,
    state: "waiting" as const,
    done: false,
    posts: 1,
    lastPostAt: minutes(2),
    activity: null,
    unread: 0,
    brief: "Update login forms",
    channels: [],
    workdir: null,
    joinedAt: minutes(8),
  };
  const members = withWorkers ? [coord, apiWorker, webWorker] : [coord];
  return {
    etag: withWorkers ? "etag-workers" : "etag-eager",
    me: "coordinator",
    swarm: {
      id: "sw-t-1",
      title: "Auth overhaul",
      taskId: "t-1",
      coordinatorConversationId: "conv-task-1",
      createdAt: minutes(10),
      updatedAt: minutes(1),
      done: null,
      counts: {
        members: members.length,
        working: withWorkers ? 1 : 0,
        waiting: withWorkers ? 2 : 1,
        blocked: 0,
        starting: 0,
        stopped: 0,
        done: 0,
        workers: withWorkers ? 2 : 0,
      },
      stalls: 0,
      asks: [],
    },
    members,
    posts: withWorkers
      ? [
          {
            seq: 1,
            agent: "coordinator",
            text: "@api implement JWT middleware",
            time: minutes(5),
            to: ["api"],
            kind: "brief",
            refs: [],
          },
        ]
      : [],
    total: withWorkers ? 1 : 0,
    edges: withWorkers
      ? [{ from: "coordinator", to: "api", count: 1, last: 1 }]
      : [],
    channels: [],
    plan: null,
  };
}

function summaryOf(snapshot: SwarmSnapshotView): SwarmSummaryView {
  return {
    id: snapshot.swarm.id,
    title: snapshot.swarm.title,
    taskId: snapshot.swarm.taskId ?? null,
    coordinatorConversationId: snapshot.swarm.coordinatorConversationId,
    conversationIds: snapshot.members.map((m) => m.conversationId),
    members: snapshot.members.map((m) => ({
      name: m.name,
      role: m.role,
      conversationId: m.conversationId,
      agentId: m.agentId,
      runtime: m.runtime,
      model: m.model,
      parent: m.parent,
      group: m.group,
      state: m.state,
      done: m.done,
      killed: m.state === "killed",
    })),
    done: snapshot.swarm.done,
    counts: snapshot.swarm.counts,
    asks: snapshot.swarm.asks,
    stalls: snapshot.swarm.stalls,
    createdAt: snapshot.swarm.createdAt,
    updatedAt: snapshot.swarm.updatedAt,
  };
}

type Scenario =
  | "leaf-switch"
  | "active-swarm"
  | "no-stop"
  | "ineligible-done"
  | "ineligible-parent"
  | "no-enable-op"
  | "legacy";

function opsFor(scenario: Scenario) {
  const base = [
    op("conversations", "send"),
    ...(scenario === "no-stop" ? [] : [op("conversations", "stop")]),
    op("conversations", "read"),
    op("conversations", "switchTaskAgent"),
    op("tasks", "update"),
    op("tasks", "createSubtask"),
  ];
  if (scenario === "legacy") {
    return base;
  }
  if (scenario === "no-enable-op") {
    return [...base, op("swarms", "list"), op("swarms", "get")];
  }
  return [
    ...base,
    op("tasks", "enableSwarm"),
    ...(scenario === "no-stop" ? [] : [op("tasks", "stop")]),
    op("swarms", "list"),
    op("swarms", "get"),
    op("swarms", "post"),
    op("swarms", "kill"),
    op("swarms", "end"),
  ];
}

function initialTaskFor(scenario: Scenario): BoardTaskDetail {
  if (scenario === "active-swarm" || scenario === "no-stop") {
    return makeTaskDetail({ executionMode: "swarm", runStatus: null });
  }
  if (scenario === "ineligible-done") {
    return makeTaskDetail({ status: "done" });
  }
  if (scenario === "ineligible-parent") {
    return makeTaskDetail({
      subtasks: { total: 1, done: 0 },
      children: [
        {
          taskId: "t-child",
          number: 13,
          title: "Child subtask",
          status: "todo",
        },
      ],
    });
  }
  return makeTaskDetail({ executionMode: "single" });
}

async function main() {
  const [storedLayout, storedScenario] = await Promise.all([
    Storage.getItem("layout"),
    Storage.getItem("scenario"),
  ]);
  const resolvedLayout: Layout =
    storedLayout === "phone" || storedLayout === "tablet"
      ? storedLayout
      : "desktop";
  const scenario: Scenario =
    storedScenario === "active-swarm" ||
    storedScenario === "no-stop" ||
    storedScenario === "ineligible-done" ||
    storedScenario === "ineligible-parent" ||
    storedScenario === "no-enable-op" ||
    storedScenario === "legacy"
      ? storedScenario
      : "leaf-switch";

  const fonts = signal({ interface: "", mono: "" });

  function Fixture() {
    const calls = signal<string[]>([]);
    const subs = signal<string[]>([]);
    let taskState = initialTaskFor(scenario);
    let swarmSnapshot: SwarmSnapshotView | null =
      scenario === "active-swarm" || scenario === "no-stop"
        ? makeEagerSwarmSnapshot(true)
        : null;

    const host = createHost({
      openSocket: (_address, events) => {
        events.open();
        events.message(
          JSON.stringify({
            type: "hello",
            protocolVersion: PROTOCOL_VERSION,
            mounted: [],
            ops: opsFor(scenario),
            state: {
              agents: { sections: { list: agents }, revisions: {} },
              projects: { sections: { list: projects }, revisions: {} },
              conversations: { sections: { list: [] }, revisions: {} },
              inbox: { sections: { list: [] }, revisions: {} },
              tasks: { sections: { list: [taskState] }, revisions: {} },
              "tasks.t-1": {
                sections: { task: taskState, activity: [] },
                revisions: {},
              },
              "conversations.conv-task-1": {
                sections: {
                  info: {
                    id: "conv-task-1",
                    projectId: "p-site",
                    kind: "group",
                    name: "Auth overhaul",
                    archived: false,
                    stewardId: "ada",
                    readSeq: 0,
                    createdAt: minutes(20),
                    updatedAt: minutes(1),
                  },
                  members: [
                    {
                      agentId: "ada",
                      sessionId: "s-coord",
                      lastSeq: 1,
                      status: "idle",
                    },
                  ],
                  timeline: { messages: [], held: [], hasMore: false },
                },
                revisions: {},
              },
              "conversations.conv-api": {
                sections: {
                  info: {
                    id: "conv-api",
                    projectId: "p-site",
                    kind: "group",
                    name: "api",
                    archived: false,
                    stewardId: "bo",
                    readSeq: 0,
                    createdAt: minutes(9),
                    updatedAt: minutes(1),
                  },
                  members: [
                    {
                      agentId: "bo",
                      sessionId: "s-api",
                      lastSeq: 2,
                      status: "working",
                    },
                  ],
                  timeline: { messages: [], held: [], hasMore: false },
                },
                revisions: {},
              },
              "conversations.conv-web": {
                sections: {
                  info: {
                    id: "conv-web",
                    projectId: "p-site",
                    kind: "group",
                    name: "web",
                    archived: false,
                    stewardId: "ada",
                    readSeq: 0,
                    createdAt: minutes(8),
                    updatedAt: minutes(2),
                  },
                  members: [
                    {
                      agentId: "ada",
                      sessionId: "s-web",
                      lastSeq: 1,
                      status: "idle",
                    },
                  ],
                  timeline: { messages: [], held: [], hasMore: false },
                },
                revisions: {},
              },
              ...(scenario === "legacy"
                ? {}
                : {
                    swarms: {
                      sections: {
                        list:
                          swarmSnapshot !== null
                            ? [summaryOf(swarmSnapshot)]
                            : [],
                      },
                      revisions: {},
                    },
                  }),
            },
          }),
        );

        const pushState = (
          target: string,
          section: string,
          value: unknown,
          version: number,
        ): void => {
          events.message(
            JSON.stringify({
              type: "state",
              target,
              version,
              snapshot: {
                sections: { [section]: value },
                revisions: { [section]: String(version) },
              },
            }),
          );
        };

        let ver = 2;
        return {
          close: noop,
          send: (raw) => {
            const parsed: unknown = JSON.parse(raw);
            if (!isRecord(parsed) || typeof parsed.op !== "string") {
              return;
            }
            if (
              parsed.op === "subscribe" &&
              typeof parsed.target === "string"
            ) {
              const target = parsed.target;
              subs.update((prev) =>
                prev.includes(target) ? prev : [...prev, target],
              );
              return;
            }
            if (
              parsed.op !== "call" ||
              typeof parsed.target !== "string" ||
              typeof parsed.action !== "string" ||
              typeof parsed.requestId !== "string"
            ) {
              return;
            }
            const target = parsed.target;
            const action = parsed.action;
            const requestId = parsed.requestId;
            const args = isRecord(parsed.args) ? parsed.args : {};

            if (target === "tasks" && action === "enableSwarm") {
              const taskId = typeof args.taskId === "string" ? args.taskId : "";
              calls.update((prev) => [...prev, `tasks.enableSwarm:${taskId}`]);
              taskState = { ...taskState, executionMode: "swarm" };
              swarmSnapshot = makeEagerSwarmSnapshot(false);
              ver += 1;
              pushState("tasks", "list", [taskState], ver);
              pushState("tasks.t-1", "task", taskState, ver);
              pushState("swarms", "list", [summaryOf(swarmSnapshot)], ver);
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId,
                  result: { task: taskState },
                }),
              );
              return;
            }

            if (target === "tasks" && action === "stop") {
              const taskId = typeof args.taskId === "string" ? args.taskId : "";
              calls.update((prev) => [...prev, `tasks.stop:${taskId}`]);
              if (swarmSnapshot !== null) {
                swarmSnapshot = {
                  ...swarmSnapshot,
                  etag: "etag-stopped",
                  swarm: {
                    ...swarmSnapshot.swarm,
                    counts: {
                      ...swarmSnapshot.swarm.counts,
                      working: 0,
                      waiting: swarmSnapshot.swarm.counts.members,
                    },
                  },
                  members: swarmSnapshot.members.map((m) => ({
                    ...m,
                    state: "waiting",
                  })),
                };
                ver += 1;
                pushState("swarms", "list", [summaryOf(swarmSnapshot)], ver);
              }
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId,
                  result: { task: taskState, stoppedWorkers: ["api"] },
                }),
              );
              return;
            }

            if (target === "conversations" && action === "stop") {
              const cid =
                typeof args.conversationId === "string"
                  ? args.conversationId
                  : "";
              calls.update((prev) => [...prev, `conversations.stop:${cid}`]);
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId,
                  result: {},
                }),
              );
              return;
            }

            if (target === "swarms" && action === "get") {
              const cid =
                typeof args.conversationId === "string"
                  ? args.conversationId
                  : "";
              calls.update((prev) => [...prev, `swarms.get:${cid}`]);
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId,
                  result: swarmSnapshot ?? { swarm: null },
                }),
              );
              return;
            }

            if (target === "swarms" && action === "kill") {
              const name = typeof args.name === "string" ? args.name : "";
              calls.update((prev) => [...prev, `swarms.kill:${name}`]);
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId,
                  result: { killed: [name], etag: "etag-killed" },
                }),
              );
            }
          },
        };
      },
    });

    host.start({ origin: "http://task-swarm-mode-test.invalid" });

    return (
      <Palette.Provider value={fixtureColors}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={() => resolvedLayout}>
            <Host.Provider value={host}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: "row", gap: 8, padding: 4 }}>
                  <Text testID="rpc-calls">{`calls:${calls().join("|")}`}</Text>
                  <Text testID="wire-subs">{`subs:${subs().join(",")}`}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <TaskDetail
                    id="t-1"
                    layout={resolvedLayout}
                    onClose={noop}
                    onTask={noop}
                  />
                </View>
              </View>
              <NotificationHost />
            </Host.Provider>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }

  mount(() => <Fixture />);
}

await main();
