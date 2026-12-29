import type {
  BoardTaskView,
  ProjectView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { mount, signal, Text, View } from "nsh";
import { Attention } from "../../src/services/attention";
import { createHost, follow, Host } from "../../src/services/host";
import { NotificationPreferences } from "../../src/services/notification-preferences";
import { Button } from "../../src/ui";

const WIRE_PROTOCOL_VERSION = 1;
const now = 1_770_000_000_000;
const noop = (): void => {};

type SocketEvents = Parameters<
  NonNullable<NonNullable<Parameters<typeof createHost>[0]>["openSocket"]>
>[1];

const op = (target: string, action: string) => ({
  name: `${target}.${action}`,
  target,
  action,
});

function makeSwarm(
  id: string,
  taskId: string,
  title: string,
  asks: number[],
  stalls = 0,
): SwarmSummaryView {
  return {
    id,
    taskId,
    title,
    coordinatorConversationId: `conv-${id}`,
    conversationIds: [`conv-${id}`],
    members: [],
    done: null,
    counts: {
      members: 1,
      working: 0,
      waiting: 1,
      blocked: 0,
      starting: 0,
      stopped: 0,
      done: 0,
      workers: 0,
    },
    asks,
    stalls,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTask(
  id: string,
  number: number,
  title: string,
  extra: Partial<BoardTaskView> = {},
): BoardTaskView {
  return {
    id,
    number,
    title,
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: null,
    projectId: "p-site",
    executionMode: "swarm",
    runStatus: null,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

const activeProject: ProjectView = {
  id: "p-site",
  machineId: "m1",
  path: "/workspace/site",
  display: "~/workspace/site",
  name: "site",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: now,
  updatedAt: now,
};

const archivedProject: ProjectView = {
  ...activeProject,
  id: "p-archived",
  name: "archived-site",
  archived: true,
};

function AttentionStartupFixture() {
  const title = signal("");
  let socketEvents: SocketEvents | undefined = undefined;
  let version = 1;

  const initialSwarms: SwarmSummaryView[] = [
    makeSwarm("sw-active", "t-active", "Active swarm", []),
    makeSwarm("sw-done", "t-done", "Done swarm", []),
    makeSwarm("sw-archived", "t-archived", "Archived swarm", []),
    makeSwarm("sw-arch-proj", "t-arch-proj", "Archived project swarm", []),
  ];

  const host = createHost({
    openSocket: (_address, events) => {
      socketEvents = events;
      events.open();
      // Startup snapshot has `conversations` + `swarms`, intentionally WITHOUT `tasks` yet.
      events.message(
        JSON.stringify({
          type: "hello",
          protocolVersion: WIRE_PROTOCOL_VERSION,
          mounted: [],
          ops: [op("swarms", "get"), op("swarms", "list")],
          state: {
            conversations: { sections: { list: [] }, revisions: {} },
            inbox: { sections: { list: [], items: [] }, revisions: {} },
            projects: {
              sections: { list: [activeProject, archivedProject] },
              revisions: {},
            },
            swarms: {
              sections: { list: initialSwarms },
              revisions: {},
            },
          },
        }),
      );
      return { close: noop, send: noop };
    },
  });
  host.start({ origin: "http://attention-startup.invalid" });

  const prefs = {
    system: () => true,
    sound: () => true,
    badge: () => true,
    island: () => true,
    setSystem: noop,
    setSound: noop,
    setBadge: noop,
    setIsland: noop,
    muted: () => false,
    setMuted: noop,
  };

  function emitSwarmAlerts(): void {
    version += 1;
    socketEvents?.message(
      JSON.stringify({
        type: "state",
        target: "swarms",
        version,
        snapshot: {
          sections: {
            list: [
              makeSwarm("sw-active", "t-active", "Active swarm", [7], 0),
              makeSwarm("sw-done", "t-done", "Done swarm", [8], 1),
              makeSwarm("sw-archived", "t-archived", "Archived swarm", [9], 0),
              makeSwarm(
                "sw-arch-proj",
                "t-arch-proj",
                "Archived project swarm",
                [10],
                1,
              ),
            ],
          },
          revisions: {},
        },
      }),
    );
  }

  function emitTasksTarget(): void {
    version += 1;
    socketEvents?.message(
      JSON.stringify({
        type: "state",
        target: "tasks",
        version,
        snapshot: {
          sections: {
            list: [
              makeTask("t-active", 12, "Active task"),
              makeTask("t-done", 13, "Done task", { status: "done" }),
              makeTask("t-archived", 14, "Archived task", { archivedAt: now }),
              makeTask("t-arch-proj", 15, "Archived project task", {
                projectId: "p-archived",
              }),
            ],
          },
          revisions: {},
        },
      }),
    );
  }

  function AttentionRunner() {
    follow(() => "tasks");
    return (
      <Attention
        onTitle={(next) => {
          title.set(next);
        }}
        onOpenConversation={noop}
        onOpenTask={noop}
      />
    );
  }

  return (
    <Host.Provider value={host}>
      <NotificationPreferences.Provider value={prefs}>
        <AttentionRunner />
        <View style={{ padding: 16, gap: 8 }}>
          <Text testID="attention-title">{`title:${title()}`}</Text>
          <Button label="Emit swarm alerts" onPress={emitSwarmAlerts} />
          <Button label="Load tasks" onPress={emitTasksTarget} />
        </View>
      </NotificationPreferences.Provider>
    </Host.Provider>
  );
}

mount(() => <AttentionStartupFixture />);
