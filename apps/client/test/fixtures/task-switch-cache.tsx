import { Button, Palette, Screen } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import type {
  BoardTaskDetail,
  WorkspaceFileView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import type { WireSocketEvents } from "@yuki/client-transport";
import { colorScheme, mount, signal, Storage, Text, View } from "nsh";
import { palette } from "../../src/components";
import { WorkspacePanel } from "../../src/pages/chat/workspace-panel";
import { createWorkspaceState } from "../../src/pages/chat/workspace-state";
import type { FileReference } from "../../src/pages/chat/workspace-links";
import { createHost, follow, Host, useHost } from "../../src/services/host";
import { hostIdentity } from "../../src/services/host-storage-key";

const noop = () => undefined;

function ChatPanel(props: { id: string }) {
  const host = useHost();
  follow(() => `conversations.${props.id}`);
  const timeline = () =>
    host.section<{ messages: Array<{ text: string }> }>(
      `conversations.${props.id}`,
      "timeline",
    );
  return (
    <Text>
      {timeline()
        ? `chat:${props.id}:${expectPresent(timeline()).messages[0]?.text ?? ""}`
        : `loading:chat:${props.id}`}
    </Text>
  );
}

function TaskPanel(props: { id: string }) {
  const host = useHost();
  follow(() => `tasks.${props.id}`);
  const detail = () =>
    host.section<BoardTaskDetail>(`tasks.${props.id}`, "task");
  return (
    <View>
      <If when={detail()} else={<Text>{`loading:task:${props.id}`}</Text>}>
        {(task) => (
          <View>
            <Text>{`task:${task().id}:${task().title}`}</Text>
            <If when={task().executionConversationId}>
              {(chatId) => <ChatPanel id={chatId()} />}
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

function ExtraTaskWatcher(props: {
  id: string;
  onReady: (fn: () => void) => void;
}) {
  const refresh = follow(() => `tasks.${props.id}`);
  props.onReady(refresh);
  return <Text>{`extra:${props.id}`}</Text>;
}

function CenterFileSibling(props: { taskId: string }) {
  const state = createWorkspaceState(
    { taskId: props.taskId, directoryId: "d1" },
    [],
    { skipInitialRead: true },
  );
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      <Button label="Center refresh" onPress={() => void state.refresh()} />
    </View>
  );
}

function RetentionFixture() {
  const frames = signal<string[]>([]);
  const activeTask = signal("t1");
  const holdSub = signal(false);
  const extraWatcher = signal(false);
  let extraRefresh: (() => void) | undefined;
  let generation = 0;
  let activeEvents: WireSocketEvents | undefined;
  let activeOrigin = "http://host-a.invalid";
  const pendingSubs: Array<() => void> = [];

  function sendSnapshot(events: WireSocketEvents, gen: number, target: string) {
    if (target.startsWith("tasks.")) {
      const id = target.slice("tasks.".length);
      const num = Number(id.replaceAll(/\D/gu, "")) || 1;
      events.message(
        JSON.stringify({
          type: "state",
          target,
          version: gen,
          snapshot: {
            sections: {
              task: {
                id,
                number: num,
                title: `Title ${id} (${activeOrigin})`,
                status: "in_progress",
                executionConversationId: `c${num}`,
                runs: [],
                children: [],
              },
            },
            revisions: { task: `r-${gen}-${id}` },
          },
        }),
      );
      return;
    }
    if (target.startsWith("conversations.")) {
      const id = target.slice("conversations.".length);
      events.message(
        JSON.stringify({
          type: "state",
          target,
          version: gen,
          snapshot: {
            sections: {
              timeline: {
                messages: [
                  { id: `m-${id}`, text: `Body ${id} (${activeOrigin})` },
                ],
                hasMore: false,
                held: [],
              },
            },
            revisions: { timeline: `r-${gen}-${id}` },
          },
        }),
      );
    }
  }

  const host = createHost({
    openSocket: (address, events) => {
      generation += 1;
      const gen = generation;
      activeEvents = events;
      activeOrigin = address.origin;
      frames.update((all) => [...all, `open:g${gen}:${address.origin}`]);
      return {
        close: () => undefined,
        send: (raw) => {
          const parsed = JSON.parse(raw) as { op: string; target?: string };
          if (
            parsed.op === "subscribe" &&
            parsed.target !== undefined &&
            parsed.target !== ""
          ) {
            frames.update((all) => [...all, `sub:g${gen}:${parsed.target}`]);
            const deliver = () => {
              sendSnapshot(events, gen, expectPresent(parsed.target));
            };
            if (holdSub()) {
              pendingSubs.push(deliver);
            } else {
              deliver();
            }
            return;
          }
          if (
            parsed.op === "unsubscribe" &&
            parsed.target !== undefined &&
            parsed.target !== ""
          ) {
            frames.update((all) => [...all, `unsub:g${gen}:${parsed.target}`]);
          }
        },
      };
    },
  });

  function greet() {
    if (!activeEvents) {
      return;
    }
    activeEvents.open();
    activeEvents.message(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        ops: [],
        mounted: [],
        state: {},
      }),
    );
  }

  host.start({ origin: "http://host-a.invalid" });
  greet();

  const currentNumber = () => Number(activeTask().replaceAll(/\D/gu, "")) || 1;

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={() => "desktop"}>
        <Palette.Provider value={() => palette(colorScheme())}>
          <View style={{ flex: 1, gap: 8, padding: 12 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Button
                label="Next task"
                onPress={() => {
                  activeTask.set(`t${currentNumber() + 1}`);
                }}
              />
              <Button
                label="Go t1"
                onPress={() => {
                  activeTask.set("t1");
                }}
              />
              <Button
                label="Go t2"
                onPress={() => {
                  activeTask.set("t2");
                }}
              />
              <Button
                label="Go t3"
                onPress={() => {
                  activeTask.set("t3");
                }}
              />
              <Button
                label="Go t6"
                onPress={() => {
                  activeTask.set("t6");
                }}
              />
              <Button
                label="Toggle extra watcher"
                onPress={() => {
                  extraWatcher.update((v) => !v);
                }}
              />
              <Button
                label="Refresh extra watcher"
                onPress={() => extraRefresh?.()}
              />
              <Button
                label="Drop in-place"
                onPress={() => {
                  pendingSubs.length = 0;
                  activeEvents?.close();
                }}
              />
              <Button
                label="Greet current"
                onPress={() => {
                  greet();
                }}
              />
              <Button
                label="Toggle hold sub"
                onPress={() => {
                  holdSub.update((v) => !v);
                }}
              />
              <Button
                label="Release sub"
                onPress={() => {
                  while (pendingSubs.length > 0) {
                    pendingSubs.shift()?.();
                  }
                }}
              />
              <Button
                label="Switch host B"
                onPress={() => {
                  pendingSubs.length = 0;
                  host.start({ origin: "http://host-b.invalid" });
                  greet();
                }}
              />
              <Button
                label="Reconnect new wire"
                onPress={() => {
                  pendingSubs.length = 0;
                  host.start({ origin: activeOrigin }, { keepWorkspace: true });
                  greet();
                }}
              />
              <Button
                label="Clear log"
                onPress={() => {
                  frames.set([]);
                }}
              />
            </View>
            <Text>{`active:${activeTask()}`}</Text>
            <Text>{`hold:${holdSub()}`}</Text>
            <If when={extraWatcher()}>
              <ExtraTaskWatcher
                id="t1"
                onReady={(fn) => {
                  extraRefresh = fn;
                }}
              />
            </If>
            <Each of={[activeTask()]}>{(id) => <TaskPanel id={id()} />}</Each>
            <Text testID="wire-log">{`LOG|${frames().join("|")}`}</Text>
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

function makeStatus(
  taskId: string,
  overrides: Partial<WorkspaceStatusView> = {},
): WorkspaceStatusView {
  return {
    isGit: true,
    branch: `yuki/${taskId}`,
    path: `/wt/${taskId}`,
    changes: [
      {
        path: "src/alpha.ts",
        from: null,
        change: "modified",
        staged: false,
        plus: 2,
        minus: 1,
      },
    ],
    plus: 2,
    minus: 1,
    truncated: false,
    comparison: {
      branches: ["origin/main", "origin/release"],
      target: "origin/main",
      custom: false,
      freshness: "cached",
      state: "diverged",
      ahead: 1,
      behind: 1,
    },
    ...overrides,
  };
}

function WorkspaceTreeFixture() {
  const calls = signal<string[]>([]);
  const activeTask = signal("t1");
  const holdTree = signal(false);
  const pendingTrees: Array<() => void> = [];
  let activeEvents: WireSocketEvents | undefined;
  let activeOrigin = "http://host-a.invalid";

  const treeByTask = new Map<string, { files: string[]; truncated: boolean }>([
    ["t1", { files: ["README.md", "src/alpha.ts"], truncated: false }],
    ["t2", { files: ["src/beta.ts"], truncated: false }],
  ]);
  const statusByTask = new Map<string, WorkspaceStatusView>([
    ["t1", makeStatus("t1")],
    ["t2", makeStatus("t2", { changes: [], plus: 0, minus: 0 })],
  ]);
  const removedTasks = new Set<string>();
  let runCount = 0;

  function treeFor(taskId: string) {
    return (
      treeByTask.get(taskId) ?? {
        files: [`src/${taskId}.ts`],
        truncated: false,
      }
    );
  }

  function statusFor(taskId: string) {
    return statusByTask.get(taskId) ?? makeStatus(taskId);
  }

  function pushTaskState(
    events: WireSocketEvents,
    taskId: string,
    version: number,
  ) {
    events.message(
      JSON.stringify({
        type: "state",
        target: `tasks.${taskId}`,
        version,
        snapshot: {
          sections: {
            task: {
              id: taskId,
              number: 1,
              title: `Task ${taskId}`,
              status: "in_progress",
              runs: Array.from({ length: runCount }, (_, index) => ({
                id: `run-${index + 1}`,
                agentId: null,
                status: "completed",
                createdAt: 1_765_000_000_000 + index,
              })),
            },
          },
          revisions: { task: `rev-${version}` },
        },
      }),
    );
  }

  const host = createHost({
    openSocket: (address, events) => {
      activeEvents = events;
      activeOrigin = address.origin;
      return {
        close: () => undefined,
        send: (raw) => {
          const parsed = JSON.parse(raw) as {
            op: string;
            target?: string;
            action?: string;
            requestId?: string;
            args?: Record<string, unknown>;
          };
          if (
            parsed.op === "subscribe" &&
            parsed.target?.startsWith("tasks.") === true
          ) {
            pushTaskState(events, parsed.target.slice("tasks.".length), 1);
            return;
          }
          if (parsed.op !== "call" || parsed.target !== "taskWorkspace") {
            return;
          }
          const action = parsed.action ?? "";
          const taskId = String(parsed.args?.taskId ?? "");
          calls.update((all) => [
            ...all,
            `${activeOrigin}:${action}:${taskId}`,
          ]);
          const replyOk = (result: unknown) => {
            events.message(
              JSON.stringify({
                type: "reply",
                ok: true,
                requestId: parsed.requestId,
                result,
              }),
            );
          };
          const replyErr = (code: string, error: string) => {
            events.message(
              JSON.stringify({
                type: "reply",
                ok: false,
                requestId: parsed.requestId,
                error,
                problem: { code },
              }),
            );
          };

          if (action === "status") {
            if (removedTasks.has(taskId)) {
              replyErr("no_workspace", "Workspace removed");
              return;
            }
            replyOk(statusFor(taskId));
            return;
          }
          if (action === "tree") {
            const deliver = () => {
              if (removedTasks.has(taskId)) {
                replyErr("no_workspace", "Workspace removed");
                return;
              }
              replyOk(treeFor(taskId));
            };
            if (holdTree()) {
              pendingTrees.push(deliver);
            } else {
              deliver();
            }
            return;
          }
          if (action === "file") {
            const filePath = String(parsed.args?.path ?? "src/alpha.ts");
            const view: WorkspaceFileView = {
              path: filePath,
              kind: "text",
              lines: ["const a = 1;"],
              edit: { version: "v1", finalNewline: true },
              truncated: false,
            };
            replyOk(view);
            return;
          }
          if (action === "save") {
            const filePath = String(parsed.args?.path ?? "src/alpha.ts");
            treeByTask.set(taskId, {
              files: ["README.md", "src/alpha.ts", "src/after-save.ts"],
              truncated: false,
            });
            const saved: WorkspaceFileView = {
              path: filePath,
              kind: "text",
              lines: String(parsed.args?.text ?? "").split("\n"),
              edit: { version: "v2", finalNewline: true },
              truncated: false,
            };
            replyOk(saved);
            return;
          }
          if (action === "commit") {
            const current = statusFor(taskId);
            statusByTask.set(taskId, {
              ...current,
              changes: [],
              plus: 0,
              minus: 0,
            });
            treeByTask.set(taskId, {
              files: ["src/after-commit.ts"],
              truncated: false,
            });
            replyOk({ commit: "abc1234" });
            return;
          }
          if (action === "setComparison") {
            const branch = String(parsed.args?.branch ?? "origin/main");
            const current = statusFor(taskId);
            const nextStatus: WorkspaceStatusView = {
              ...current,
              comparison: {
                branches: ["origin/main", "origin/release"],
                target: branch,
                custom: true,
                freshness: "cached",
                state: "ahead",
                ahead: 2,
                behind: 0,
              },
            };
            statusByTask.set(taskId, nextStatus);
            replyOk(nextStatus);
          }
        },
      };
    },
  });

  function greet() {
    if (!activeEvents) {
      return;
    }
    activeEvents.open();
    activeEvents.message(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        ops: [
          {
            name: "taskWorkspace.status",
            target: "taskWorkspace",
            action: "status",
          },
          {
            name: "taskWorkspace.tree",
            target: "taskWorkspace",
            action: "tree",
          },
          {
            name: "taskWorkspace.file",
            target: "taskWorkspace",
            action: "file",
          },
          {
            name: "taskWorkspace.save",
            target: "taskWorkspace",
            action: "save",
          },
          {
            name: "taskWorkspace.commit",
            target: "taskWorkspace",
            action: "commit",
          },
          {
            name: "taskWorkspace.setComparison",
            target: "taskWorkspace",
            action: "setComparison",
          },
        ],
        mounted: [],
        state: {},
      }),
    );
  }

  host.start({ origin: "http://host-a.invalid" });
  greet();

  const pending = signal<FileReference | undefined>(undefined);
  const currentLruIndex = signal(0);

  function TaskSubscriptionBridge(props: { id: string }) {
    follow(() => `tasks.${props.id}`);
    return null;
  }

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={() => "desktop"}>
        <Palette.Provider value={() => palette(colorScheme())}>
          <View style={{ flex: 1, gap: 6, padding: 8 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
              <Button
                label="Task t1"
                onPress={() => {
                  activeTask.set("t1");
                }}
              />
              <Button
                label="Task t2"
                onPress={() => {
                  activeTask.set("t2");
                }}
              />
              <Button
                label="Toggle hold tree"
                onPress={() => {
                  holdTree.update((v) => !v);
                }}
              />
              <Button
                label="Resolve oldest tree"
                onPress={() => {
                  pendingTrees.shift()?.();
                }}
              />
              <Button
                label="Resolve tree"
                onPress={() => {
                  while (pendingTrees.length > 0) {
                    pendingTrees.shift()?.();
                  }
                }}
              />
              <Button
                label="Set t1 tree v2"
                onPress={() => {
                  treeByTask.set("t1", {
                    files: ["README.md", "src/alpha.ts", "src/gamma.ts"],
                    truncated: false,
                  });
                }}
              />
              <Button
                label="Move t1 path"
                onPress={() => {
                  statusByTask.set(
                    "t1",
                    makeStatus("t1", { path: "/wt/t1-v2" }),
                  );
                  treeByTask.set("t1", {
                    files: ["src/moved.ts"],
                    truncated: false,
                  });
                }}
              />
              <Button
                label="Agent step"
                onPress={() => {
                  runCount += 1;
                  treeByTask.set("t1", {
                    files: ["README.md", "src/alpha.ts", "src/from-agent.ts"],
                    truncated: false,
                  });
                  if (activeEvents) {
                    pushTaskState(activeEvents, "t1", runCount + 1);
                  }
                }}
              />
              <Button
                label="Remove t1 workspace"
                onPress={() => {
                  removedTasks.add("t1");
                }}
              />
              <Button
                label="Restore t1 workspace"
                onPress={() => {
                  removedTasks.delete("t1");
                  treeByTask.set("t1", {
                    files: ["src/restored.ts"],
                    truncated: false,
                  });
                }}
              />
              <Button
                label="Next LRU task"
                onPress={() => {
                  const next = currentLruIndex() + 1;
                  currentLruIndex.set(next);
                  activeTask.set(`lru-${next}`);
                }}
              />
              <Button
                label="Go lru-1"
                onPress={() => {
                  activeTask.set("lru-1");
                }}
              />
              <Button
                label="Go lru-2"
                onPress={() => {
                  activeTask.set("lru-2");
                }}
              />
              <Button
                label="Switch host B"
                onPress={() => {
                  pendingTrees.length = 0;
                  treeByTask.set("t2", {
                    files: ["src/host-b-only.ts"],
                    truncated: false,
                  });
                  host.start({ origin: "http://host-b.invalid" });
                  greet();
                }}
              />
              <Button
                label="Load 1500 files"
                onPress={() => {
                  const big: string[] = [];
                  for (let m = 0; m < 30; m++) {
                    const mod = String(m).padStart(2, "0");
                    for (let f = 0; f < 50; f++) {
                      const file = String(f).padStart(2, "0");
                      big.push(`packages/mod-${mod}/file-${file}.ts`);
                    }
                  }
                  treeByTask.set("big", { files: big, truncated: false });
                  activeTask.set("big");
                }}
              />
              <Button
                label="Clear calls"
                onPress={() => {
                  calls.set([]);
                }}
              />
            </View>
            <Text testID="calls-log">{`CALLS|${calls().join("|")}`}</Text>
            <View style={{ flex: 1, minHeight: 0 }}>
              <Each
                of={[
                  {
                    origin: hostIdentity(host.address()),
                    taskId: activeTask(),
                  },
                ]}
                key={(entry) => JSON.stringify(entry)}
              >
                {(entry) => (
                  <View style={{ flex: 1, minHeight: 0 }}>
                    <TaskSubscriptionBridge id={entry().taskId} />
                    <CenterFileSibling taskId={entry().taskId} />
                    <WorkspacePanel
                      target={{ taskId: entry().taskId, directoryId: "d1" }}
                      pending={pending}
                      select={noop}
                    />
                  </View>
                )}
              </Each>
            </View>
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

async function start() {
  const scenario = (await Storage.getItem("scenario")) ?? "retention";
  mount(() =>
    scenario === "workspace-tree" ? (
      <WorkspaceTreeFixture />
    ) : (
      <RetentionFixture />
    ),
  );
}
void start();
