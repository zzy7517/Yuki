import { expectPresent } from "../../../../test/expect-present";
import type {
  BoardTaskDetail,
  MessageView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import {
  colorScheme,
  mount,
  signal,
  Storage,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";
import { Button, type Layout, Palette, Screen } from "../../src/ui";

const createdAt = Date.UTC(2026, 11, 19, 10, 0);

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 700 ? "tablet" : "phone";
}

function makeDiff(version: number, path = "src/login.ts"): WorkspaceDiffView {
  return {
    path,
    from: null,
    change: "modified",
    binary: false,
    truncated: false,
    plus: 2,
    minus: 1,
    hunks: [
      {
        oldStart: 10,
        oldLines: 3,
        newStart: 14,
        newLines: 4,
        heading: "export async function login(req)",
        lines: [
          { kind: "context", text: "export async function login(req) {" },
          { kind: "del", text: "  return sign(req.body.user);" },
          {
            kind: "add",
            text:
              version === 1
                ? "  const user = await verify(req.body.user);"
                : "  const user = await verifyV2(req.body?.user);",
          },
          { kind: "add", text: "  return sign(user);" },
          { kind: "context", text: "}" },
        ],
      },
    ],
  };
}

function makeStatus(
  branch: string,
  directoryPath: string,
): WorkspaceStatusView {
  return {
    isGit: true,
    branch,
    path: directoryPath,
    changes: [
      {
        path: "src/login.ts",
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
      branches: ["origin/main"],
      target: "origin/main",
      custom: false,
      freshness: "cached",
      state: "ahead",
      targetOid: "5b3f1d09aa11",
      committed: {
        snapshot: "origin/main:5b3f1d09aa11:1234abcd9900:9f8e7d6c5544",
        changes: [
          {
            path: "src/login.ts",
            from: null,
            change: "modified",
            staged: false,
            plus: 2,
            minus: 1,
          },
        ],
        truncated: false,
      },
    },
  };
}

function makeTask(input: {
  id: string;
  number: number;
  title: string;
  execId: string;
  assignee: string | null;
  multiRepo?: boolean;
}): BoardTaskDetail {
  const place = {
    mode: "worktree" as const,
    base: "main",
    path: `/w/${input.id}`,
    branch: `yuki/${input.id}`,
  };
  return {
    id: input.id,
    number: input.number,
    title: input.title,
    status: "in_review",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: input.assignee,
    conversationId: null,
    executionConversationId: input.execId,
    runStatus: null,
    comments: 0,
    createdAt,
    updatedAt: createdAt,
    description: input.title,
    artifacts: [],
    projectId: "p1",
    workspace: place,
    workspaces:
      input.multiRepo === true
        ? [
            {
              projectId: "p1",
              directoryId: "web",
              mode: "worktree",
              base: "main",
              path: `/w/${input.id}-web`,
              branch: `yuki/${input.id}`,
            },
            {
              projectId: "p1",
              directoryId: "api",
              mode: "worktree",
              base: "main",
              path: `/w/${input.id}-api`,
              branch: `yuki/${input.id}`,
            },
          ]
        : [{ projectId: "p1", ...place }],
    ...(input.multiRepo === true ? { directoryIds: ["web", "api"] } : {}),
    originConversationId: null,
    runs: [],
  };
}

function Fixture(props: { scenario: string }) {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const multiRepo = props.scenario === "multi";
  const activeTaskId = signal("t1");
  const diffVersion = signal(1);
  const diffGone = signal(false);
  let stepCounter = 0;
  let archiveDuringDiff = false;
  let failNextSend = props.scenario === "failOnce";
  const sentCalls = signal<
    {
      conversationId: string;
      clientId: string;
      text: string;
      mode: string;
    }[]
  >([]);

  const t1 = makeTask({
    id: "t1",
    number: 101,
    title: "Harden login handler",
    execId: "exec-1",
    assignee: props.scenario === "noWorker" ? null : "ada",
    multiRepo,
  });
  const t2 = makeTask({
    id: "t2",
    number: 102,
    title: "Add rate limiter",
    execId: "exec-2",
    assignee: "ben",
  });

  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["taskWorkspace.diff", "taskWorkspace.save"],
    targets: {
      ...state.targets,
      projects: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            {
              id: "p1",
              name: "Portal",
              path: "/portal",
              kind: "project",
              directories: multiRepo
                ? [
                    { id: "web", display: "web", path: "/portal/web" },
                    { id: "api", display: "api", path: "/portal/api" },
                  ]
                : [{ id: "web", display: "Portal", path: "/portal" }],
            },
          ],
        },
      },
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
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [t1, t2], archived: [] },
      },
      "tasks.t1": {
        version: 1,
        revisions: {},
        sections: { task: t1, activity: [] },
      },
      "tasks.t2": {
        version: 1,
        revisions: {},
        sections: { task: t2, activity: [] },
      },
      "conversations.exec-1": {
        version: 1,
        revisions: {},
        sections: {
          members:
            props.scenario === "noWorker"
              ? []
              : [
                  {
                    agentId: "ada",
                    status: props.scenario === "busy" ? "working" : "idle",
                    sessionId: "s1",
                    lastSeq: 0,
                  },
                ],
          info: {
            id: "exec-1",
            kind: "group",
            stewardId: props.scenario === "noWorker" ? null : "ada",
            projectId: "p1",
            name: "#101 Harden login handler",
            projectIds: ["p1"],
          },
          timeline: { messages: [], hasMore: false, held: [] },
        },
      },
      "conversations.exec-2": {
        version: 1,
        revisions: {},
        sections: {
          members: [
            { agentId: "ben", status: "idle", sessionId: "s2", lastSeq: 0 },
          ],
          info: {
            id: "exec-2",
            kind: "group",
            stewardId: "ben",
            projectId: "p1",
            name: "#102 Add rate limiter",
            projectIds: ["p1"],
          },
          timeline: { messages: [], hasMore: false, held: [] },
        },
      },
    },
  }));

  function mutateTask1(patch: Partial<BoardTaskDetail>) {
    host.state.update((state) => {
      const current = state.targets["tasks.t1"]?.sections
        .task as BoardTaskDetail;
      const updated = { ...current, ...patch };
      return {
        ...state,
        targets: {
          ...state.targets,
          tasks: {
            version: expectPresent(state.targets.tasks).version + 1,
            revisions: {},
            sections: {
              list:
                updated.archivedAt !== undefined &&
                updated.archivedAt !== null &&
                Boolean(updated.archivedAt)
                  ? [t2]
                  : [updated, t2],
              archived:
                updated.archivedAt !== undefined &&
                updated.archivedAt !== null &&
                Boolean(updated.archivedAt)
                  ? [updated]
                  : [],
            },
          },
          "tasks.t1": {
            version: expectPresent(state.targets["tasks.t1"]).version + 1,
            revisions: {},
            sections: { task: updated, activity: [] },
          },
        },
      };
    });
  }

  function removeWorker() {
    mutateTask1({ assigneeAgentId: null });
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        "conversations.exec-1": {
          version:
            expectPresent(state.targets["conversations.exec-1"]).version + 1,
          revisions: {},
          sections: {
            ...expectPresent(state.targets["conversations.exec-1"]).sections,
            members: [],
          },
        },
      },
    }));
  }

  host.call = (async (target: string, action: string, rawArgs: unknown) => {
    const args = rawArgs as Record<string, unknown>;
    if (target === "tasks" && action === "unarchive") {
      mutateTask1({ archivedAt: null });
      return {};
    }
    if (target === "conversations" && action === "send") {
      const conversationId = String(args.conversationId ?? "");
      const clientId = String(args.clientId ?? "");
      const text = String(args.text ?? "");
      const mode = String(args.mode ?? "steer");
      sentCalls.set([...sentCalls(), { conversationId, clientId, text, mode }]);
      if (failNextSend) {
        failNextSend = false;
        throw new WireError("disconnected", "socket closed");
      }
      const convKey = `conversations.${conversationId}`;
      const row: MessageView = {
        id: clientId,
        conversationId,
        seq: sentCalls().length,
        kind: "message",
        author: "user",
        agentId: null,
        text,
        thinking: "",
        status: "done",
        revision: 1,
        mentions: [],
        rootMessageId: clientId,
        replyToId: null,
        data: {},
        createdAt,
        updatedAt: createdAt,
      };
      host.state.update((state) => {
        const existing = expectPresent(state.targets[convKey]);
        const prevTimeline = existing.sections.timeline as {
          messages: MessageView[];
          hasMore: boolean;
          held: MessageView[];
        };
        const deduped = prevTimeline.messages.some((m) => m.id === clientId)
          ? prevTimeline.messages
          : [...prevTimeline.messages, row];
        return {
          ...state,
          targets: {
            ...state.targets,
            [convKey]: {
              version: existing.version + 1,
              revisions: {},
              sections: {
                ...existing.sections,
                timeline: { ...prevTimeline, messages: deduped },
              },
            },
          },
        };
      });
      return { message: row };
    }
    if (target === "taskWorkspace") {
      const taskId = String(args.taskId ?? "t1");
      const dir = typeof args.directoryId === "string" ? args.directoryId : "";
      if (action === "status") {
        if (multiRepo && dir === "web") {
          return {
            ...makeStatus(`yuki/${taskId}`, `/w/${taskId}-web`),
            changes: [],
            plus: 0,
            minus: 0,
          };
        }
        return makeStatus(
          `yuki/${taskId}`,
          dir ? `/w/${taskId}-${dir}` : `/w/${taskId}`,
        );
      }
      if (action === "tree") {
        return {
          files: ["src/login.ts"],
          truncated: false,
        };
      }
      if (action === "diff") {
        if (archiveDuringDiff) {
          mutateTask1({ archivedAt: createdAt + 1 });
        }
        if (diffGone()) {
          throw new WireError("server", "no_such_change", {
            code: "no_such_change",
          });
        }
        return makeDiff(diffVersion(), String(args.path ?? "src/login.ts"));
      }
      if (action === "file") {
        return {
          path: String(args.path ?? "src/login.ts"),
          kind: "text",
          lines: [
            "export async function login(req) {",
            "  const user = await verify(req.body.user);",
            "  return sign(user);",
            "}",
          ],
          truncated: false,
          edit: { version: `v${diffVersion()}`, finalNewline: true },
        };
      }
    }
    return undefined;
  }) as typeof host.call;

  const layout = () => layoutOf(windowSize().width);
  const noop = () => {};
  const summaryLine = () =>
    sentCalls()
      .map(
        (call) =>
          `${call.conversationId}:${call.mode}:${call.clientId.slice(0, 8)}`,
      )
      .join(",");

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Palette.Provider value={() => palette(colorScheme(), "default")}>
          <View style={{ flex: 1 }}>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 6,
                padding: 4,
              }}
            >
              <Button
                label="Switch task"
                onPress={() => {
                  activeTaskId.set(activeTaskId() === "t1" ? "t2" : "t1");
                }}
              />
              <Button
                label="Mutate diff"
                onPress={() => {
                  diffVersion.update((v) => v + 1);
                }}
              />
              <Button
                label="Finish step"
                onPress={() => {
                  stepCounter += 1;
                  host.state.update((s) => {
                    const prev = s.targets["conversations.exec-1"];
                    const prevTimeline = prev?.sections.timeline as
                      | {
                          messages: unknown[];
                          hasMore: boolean;
                          held: unknown[];
                        }
                      | undefined;
                    const list = prevTimeline?.messages ?? [];
                    return {
                      ...s,
                      targets: {
                        ...s.targets,
                        "conversations.exec-1": {
                          version: (prev?.version ?? 1) + 1,
                          revisions: prev?.revisions ?? {},
                          sections: {
                            ...(prev?.sections ?? {}),
                            timeline: {
                              messages: [
                                ...list,
                                {
                                  id: `step-${stepCounter}`,
                                  conversationId: "exec-1",
                                  seq: list.length + 1,
                                  kind: "message",
                                  author: "agent",
                                  agentId: "ada",
                                  text: `Updated ${stepCounter}`,
                                  thinking: "",
                                  status: "done",
                                  revision: 1,
                                  rootMessageId: null,
                                  replyToId: null,
                                  mentions: [],
                                  createdAt: createdAt + stepCounter,
                                  updatedAt: createdAt + stepCounter,
                                  data: {
                                    activity: [
                                      {
                                        id: `tool-${stepCounter}`,
                                        name: "edit_file",
                                        status: "completed",
                                      },
                                    ],
                                  },
                                },
                              ],
                              hasMore: false,
                              held: [],
                            },
                          },
                        },
                      },
                    };
                  });
                }}
              />
              <Button
                label="Archive on next diff"
                onPress={() => {
                  archiveDuringDiff = true;
                }}
              />
              <Button
                label="Drop diff"
                onPress={() => {
                  diffGone.set(true);
                }}
              />
              <Button
                label="Archive now"
                onPress={() => {
                  mutateTask1({ archivedAt: createdAt + 1 });
                }}
              />
              <Button
                label="Drop worker"
                onPress={() => {
                  removeWorker();
                }}
              />
              <Text>{`Deliveries:${sentCalls().length}:${summaryLine()}`}</Text>
              <Text>{`LastBody:${sentCalls().at(-1)?.text ?? ""}`}</Text>
            </View>
            <TaskDetail
              id={activeTaskId()}
              layout={layout()}
              onClose={noop}
              onTask={(id) => {
                activeTaskId.set(id);
              }}
            />
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

async function startFixture() {
  const url = new URLSearchParams(UrlScheme.url()?.split("?")[1] ?? "");
  const scenario =
    url.get("scenario") ?? (await Storage.getItem("scenario")) ?? "default";
  mount(() => <Fixture scenario={scenario} />);
}
void startFixture();
