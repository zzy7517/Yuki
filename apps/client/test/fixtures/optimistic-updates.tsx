import { Button, colors, Label, row, space } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  BoardTaskDetail,
  RoutineInfo,
  RoutineSummary,
} from "@yuki/client-contracts";
import { mount, signal, Storage, View } from "nsh";

import { NotificationHost } from "../../src/components/notifications";

import { ArchiveSettings } from "../../src/pages/settings/archive";
import { createHost, Host } from "../../src/services/host";

const now = Date.UTC(2026, 10, 24, 12, 0);

function Fixture(props: { mode: string }) {
  const c = colors();
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const shouldFail = signal(false);
  const calls = signal<string[]>([]);
  const resolvers: (() => void)[] = [];
  const rejectors: ((err: Error) => void)[] = [];

  const steward = signal<string | null>("ada");

  const routine: RoutineInfo = {
    id: "r1",
    name: "Daily Standup",
    enabled: true,
    schedule: { kind: "daily", time: "09:00" },
    timezone: "UTC",
    nextRunAt: null,
    revising: false,
    unseenReports: 0,
    unseenFailures: 0,
    createdAt: now - 86_400_000,
    updatedAt: now,
  };

  const taskDetail: BoardTaskDetail = {
    id: "t1",
    number: 1,
    title: "Initial title",
    description: "Initial description",
    status: "todo",
    assigneeAgentId: "ada",
    createdBy: { kind: "user", agentId: null },
    conversationId: "c1",
    projectId: null,
    parentId: null,
    workspace: { mode: "local", path: null, base: null, branch: null },
    createdAt: now - 10_000,
    updatedAt: now,
    archivedAt: null,
    archivedBy: null,
    runs: [],
    runStatus: null,
    artifacts: [],
    originConversationId: null,
    comments: 0,
  };

  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["routines.update", "tasks.unarchive"],
    targets: {
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            { id: "ada", name: "Ada" },
            { id: "ben", name: "Ben" },
          ],
        },
      },
      conversations: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            {
              id: "c-arch",
              name: "Old chat",
              kind: "group",
              archived: true,
              projectId: null,
              stewardId: "ada",
              participants: [],
              unread: 0,
              updatedAt: now,
              lastMessageAt: now,
              preview: "",
            },
          ],
        },
      },
      routines: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            {
              id: "r1",
              name: "Daily Standup",
              enabled: true,
              schedule: { kind: "daily", time: "09:00" },
              timezone: "UTC",
              nextRunAt: null,
              runs: [],
              unseenReports: 0,
              unseenFailures: 0,
            },
          ],
          status: { captainOn: true, reason: null },
        },
      },
      "routines.r1": {
        version: 1,
        revisions: {},
        sections: {
          info: routine,
          briefs: [{ version: 1, text: "Summarize progress" }],
          runs: [],
        },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: {
          list: [taskDetail],
          archived: [
            {
              ...taskDetail,
              id: "t-arch",
              number: 9,
              title: "Archived cleanup",
              archivedAt: now - 1000,
              archivedBy: "user",
            },
          ],
        },
      },
      "tasks.t1": {
        version: 1,
        revisions: {},
        sections: {
          task: taskDetail,
          activity: [],
        },
      },
      providers: {
        version: 1,
        revisions: {},
        sections: {
          config: { revision: "r1", providers: [] },
          checks: {},
        },
      },
    },
  }));

  host.call = ((target: string, action: string, args?: unknown) => {
    calls.update((all) => [
      ...all,
      `${target}.${action}:${JSON.stringify(args)}`,
    ]);
    return new Promise((resolve, reject) => {
      if (shouldFail()) {
        rejectors.push(reject);
      } else {
        resolvers.push(() => {
          if (target === "conversations" && action === "setSteward") {
            const payload = args as { agentId: string | null };
            steward.set(payload.agentId);
          } else if (target === "routines" && action === "update") {
            const payload = args as { routineId: string; enabled: boolean };
            host.state.update((state) => {
              const currentList = state.targets.routines?.sections
                .list as RoutineSummary[];
              const currentInfo = state.targets["routines.r1"]?.sections
                .info as RoutineInfo;
              return {
                ...state,
                targets: {
                  ...state.targets,
                  routines: {
                    ...expectPresent(state.targets.routines),
                    sections: {
                      ...expectPresent(state.targets.routines).sections,
                      list: currentList.map((item) =>
                        item.id === payload.routineId
                          ? { ...item, enabled: payload.enabled }
                          : item,
                      ),
                    },
                  },
                  "routines.r1": {
                    ...expectPresent(state.targets["routines.r1"]),
                    sections: {
                      ...expectPresent(state.targets["routines.r1"]).sections,
                      info: { ...currentInfo, enabled: payload.enabled },
                    },
                  },
                },
              };
            });
          } else if (target === "tasks" && action === "unarchive") {
            const payload = args as { taskId: string };
            host.state.update((state) => {
              const archived = state.targets.tasks?.sections
                .archived as BoardTaskDetail[];
              return {
                ...state,
                targets: {
                  ...state.targets,
                  tasks: {
                    ...expectPresent(state.targets.tasks),
                    sections: {
                      ...expectPresent(state.targets.tasks).sections,
                      archived: archived.filter(
                        (item) => item.id !== payload.taskId,
                      ),
                    },
                  },
                },
              };
            });
          }
          resolve({} as never);
        });
      }
    });
  }) as typeof host.call;

  function flushOk() {
    while (resolvers.length > 0) {
      resolvers.shift()?.();
    }
  }
  function flushFail() {
    while (rejectors.length > 0) {
      rejectors.shift()?.(new Error("Host rejected"));
    }
  }

  return (
    <Host.Provider value={host}>
      <View
        style={{
          flex: 1,
          backgroundColor: c().canvas,
          padding: space[16],
          gap: space[12],
        }}
      >
        <View style={{ ...row, gap: space[8] }}>
          <Button
            label={shouldFail() ? "Mode: fail" : "Mode: succeed"}
            onPress={() => {
              shouldFail.set(!shouldFail());
            }}
          />
          <Button label="Resolve" onPress={flushOk} />
          <Button label="Reject" onPress={flushFail} />
          <Label>{`Calls: ${calls().length}`}</Label>
        </View>

        <If when={props.mode === "archive"}>
          <View style={{ flex: 1 }}>
            <ArchiveSettings />
          </View>
        </If>

        <NotificationHost />
      </View>
    </Host.Provider>
  );
}

void Storage.getItem("mode").then((mode) =>
  mount(() => <Fixture mode={mode ?? "archive"} />),
);
