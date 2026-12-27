/**
 * End-to-end scripted workspace fixture for #264:
 * - Unified Free Chats panel (unbound / project direct / task-workspace / archived task)
 * - Left sidebar two-level tree (L1 project direct chats + active tasks, L2 task free chats + Subagents)
 * - Persist-on-first-send drafts across top-bar +, project +, task +, and Fork
 * - Fork visibility matrix (hidden on task execution, global Leader, Subagent; shown on all free chats)
 * - Universal `<RuntimeButton purpose="switch" />` across all 5 conversation classes
 * - CommandPalette (`Cmd+K`) and Settings -> Archived integration
 * - Desktop (1440), Tablet (940), and Phone (390) layouts
 */
import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentView,
  BoardTaskDetail,
  BoardTaskStatus,
  BoardTaskView,
  ConversationInfo,
  ConversationSummary,
  MemberView,
  MessageView,
  NativeChildDetail,
  NativeChildView,
  ProjectView,
} from "@yuki/client-contracts";
import { initialWireState, type Wire } from "@yuki/client-transport";
import { colorScheme, mount, signal, Text, View, windowSize } from "nsh";
import { Workspace } from "../../src/app/workspace";
import { palette } from "../../src/components";
import { createHost, Host } from "../../src/services/host";
import { Button, Palette, Screen, type Layout } from "../../src/ui";

const now = Date.UTC(2026, 11, 23, 10, 0);

const layoutOf = (width: number): Layout =>
  width >= 1200 ? "desktop" : width >= 600 ? "tablet" : "phone";

function makeMessage(
  conversationId: string,
  id: string,
  seq: number,
  author: "user" | "agent",
  text: string,
  extra?: Partial<MessageView>,
): MessageView {
  return {
    id,
    conversationId,
    seq,
    revision: 1,
    kind: "message",
    author,
    agentId: author === "agent" ? "ada" : null,
    text,
    thinking: "",
    status: "done",
    mentions: [],
    replyToId: null,
    rootMessageId: null,
    data: {},
    createdAt: now + seq * 1000,
    updatedAt: now + seq * 1000,
    ...extra,
  };
}

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://127.0.0.1:4264", token: "t" });

  const callLog: string[] = [];
  const calls = signal<string[]>([]);
  const record = (entry: string) => {
    callLog.push(entry);
    calls.set([...callLog]);
  };

  const agents: AgentView[] = [
    {
      id: "ada",
      name: "Ada",
      runtime: "claude",
      model: "claude-sonnet",
      machineId: "m1",
      systemRole: null,
      status: "idle",
      avatarSeed: "ada",
    } as unknown as AgentView,
    {
      id: "ben",
      name: "Ben",
      runtime: "codex",
      model: "gpt-5",
      machineId: "m1",
      systemRole: null,
      status: "idle",
      avatarSeed: "ben",
    } as unknown as AgentView,
  ];

  const projects: ProjectView[] = [
    {
      id: "p1",
      name: "Setsuna",
      kind: "project",
      path: "/workspace/setsuna",
      display: "~/setsuna",
      machineId: "m1",
      archived: false,
      directories: [
        {
          id: "d1",
          projectId: "p1",
          name: "setsuna",
          path: "/workspace/setsuna",
          display: "~/setsuna",
          position: 0,
        },
      ],
      createdAt: now,
      updatedAt: now,
    } as unknown as ProjectView,
    {
      id: "home-ada",
      name: "Ada",
      kind: "agent_home",
      ownerAgentId: "ada",
      path: "/home/ada",
      display: "~/ada",
      machineId: "m1",
      archived: false,
      createdAt: now,
      updatedAt: now,
    } as unknown as ProjectView,
  ];

  const related = signal(false);
  const task101Status = signal<BoardTaskStatus>("in_progress");
  const task101Archived = signal(false);

  const makeTask101 = (): BoardTaskDetail =>
    ({
      id: "t101",
      number: 101,
      title: "实现搜索",
      status: task101Status(),
      archivedAt: task101Archived() ? now : null,
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: "ada",
      conversationId: "leader-chat",
      executionConversationId: "exec-101",
      runStatus: task101Status() === "in_progress" ? "running" : "completed",
      comments: 0,
      createdAt: now,
      updatedAt: now,
      description: "Implement unified search.",
      artifacts: [],
      projectId: "p1",
      machineId: "m1",
      directoryIds: ["d1"],
      workspace: {
        mode: "worktree",
        base: "main",
        path: "/workspace/setsuna-wt-101",
        branch: "yuki/task-101",
      },
      workspaces: [
        {
          projectId: "p1",
          directoryId: "d1",
          mode: "worktree",
          base: "main",
          path: "/workspace/setsuna-wt-101",
          branch: "yuki/task-101",
        },
      ],
      usage: {
        tokens: null,
        model: "claude-sonnet",
        models: 1,
        runs: 1,
        runsWithoutData: 0,
        liveSessionId: "sess-exec-101",
      },
      runs: [
        {
          id: "run-101",
          agentId: null,
          sessionId: "sess-exec-101",
          sessionTitle: "实现搜索",
        },
      ],
    }) as unknown as BoardTaskDetail;

  const task102Archived: BoardTaskDetail = {
    id: "t102",
    number: 102,
    title: "旧任务",
    status: "done",
    archivedAt: now - 10_000,
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "leader-chat",
    executionConversationId: "exec-102",
    runStatus: "completed",
    comments: 0,
    createdAt: now - 20_000,
    updatedAt: now - 10_000,
    description: "Archived task.",
    artifacts: [],
    projectId: "p1",
    machineId: "m1",
    directoryIds: ["d1"],
    workspace: null,
    workspaces: [],
    runs: [],
  } as unknown as BoardTaskDetail;

  const abilities = {
    edit: true,
    reset: "chat" as const,
    retry: true,
    slash: true,
    switchAgent: true,
    address: false,
  };

  interface StoredChat {
    info: ConversationInfo;
    members: MemberView[];
    messages: MessageView[];
    unread: number;
    archivedAt?: number;
    draft?: boolean;
  }

  const chats = new Map<string, StoredChat>([
    [
      "leader-chat",
      {
        info: {
          id: "leader-chat",
          projectId: "home-ada",
          projectIds: ["home-ada"],
          kind: "group",
          name: "Leader",
          archived: false,
          type: "free",
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 1,
          lastSeq: 1,
          createdAt: now,
          updatedAt: now,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-leader",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [
          makeMessage(
            "leader-chat",
            "m-leader-1",
            1,
            "agent",
            "Leader ready.",
            {
              data: { forkSession: "sess-leader", forkAnchor: "anc-leader" },
            },
          ),
        ],
        unread: 0,
      },
    ],
    [
      "free-1",
      {
        info: {
          id: "free-1",
          projectId: "home-ada",
          projectIds: ["home-ada"],
          kind: "group",
          name: "无项目闲聊",
          archived: false,
          type: "free",
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 0,
          lastSeq: 1,
          createdAt: now - 1000,
          updatedAt: now - 1000,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-free-1",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [
          makeMessage("free-1", "m-free-1", 1, "agent", "Unbound reply.", {
            data: { forkSession: "sess-free-1", forkAnchor: "anc-free-1" },
          }),
        ],
        unread: 1,
      },
    ],
    [
      "proj-chat-1",
      {
        info: {
          id: "proj-chat-1",
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name: "架构讨论",
          archived: false,
          type: "project",
          directAgentId: "ada",
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 0,
          lastSeq: 1,
          createdAt: now - 2000,
          updatedAt: now - 2000,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-proj-1",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [
          makeMessage(
            "proj-chat-1",
            "m-proj-1",
            1,
            "agent",
            "Project free chat reply.",
            {
              data: { forkSession: "sess-proj-1", forkAnchor: "anc-proj-1" },
            },
          ),
        ],
        unread: 2,
      },
    ],
    [
      "task-chat-1",
      {
        info: {
          id: "task-chat-1",
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name: "排查日志",
          archived: false,
          type: "free",
          workspaceTask: {
            taskId: "t101",
            directoryId: "d1",
            number: 101,
            title: "实现搜索",
            archived: false,
          },
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 0,
          lastSeq: 1,
          createdAt: now - 3000,
          updatedAt: now - 3000,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-task-chat-1",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [
          makeMessage(
            "task-chat-1",
            "m-tchat-1",
            1,
            "agent",
            "Task free chat reply.",
            {
              data: {
                forkSession: "sess-task-chat-1",
                forkAnchor: "anc-tchat-1",
              },
            },
          ),
        ],
        unread: 3,
      },
    ],
    [
      "task-chat-old",
      {
        info: {
          id: "task-chat-old",
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name: "归档任务记录",
          archived: false,
          type: "free",
          workspaceTask: {
            taskId: "t102",
            directoryId: "d1",
            number: 102,
            title: "旧任务",
            archived: true,
          },
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 1,
          lastSeq: 1,
          createdAt: now - 4000,
          updatedAt: now - 4000,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-task-old",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [
          makeMessage(
            "task-chat-old",
            "m-told-1",
            1,
            "agent",
            "Old archived task note.",
          ),
        ],
        unread: 0,
      },
    ],
    [
      "archived-task-chat",
      {
        info: {
          id: "archived-task-chat",
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name: "已归档的排查会话",
          archived: true,
          archivedAt: now - 5000,
          type: "free",
          workspaceTask: {
            taskId: "t102",
            directoryId: "d1",
            number: 102,
            title: "旧任务",
            archived: true,
          },
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 1,
          lastSeq: 1,
          createdAt: now - 5000,
          updatedAt: now - 5000,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-arch-1",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [],
        unread: 0,
        archivedAt: now - 5000,
      },
    ],
    [
      "exec-101",
      {
        info: {
          id: "exec-101",
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name: "#101 实现搜索",
          archived: false,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 1,
          lastSeq: 1,
          createdAt: now,
          updatedAt: now,
        } as unknown as ConversationInfo,
        members: [
          {
            agentId: "ada",
            sessionId: "sess-exec-101",
            lastSeq: 1,
            status: "idle",
          },
        ],
        messages: [
          makeMessage(
            "exec-101",
            "m-exec-1",
            1,
            "agent",
            "Task execution reply.",
            {
              data: {
                taskRunId: "run-101",
                forkSession: "sess-exec-101",
                forkAnchor: "anc-exec-1",
              },
            },
          ),
        ],
        unread: 0,
      },
    ],
  ]);

  const subagent: NativeChildView = {
    id: "child-explore-1",
    name: "Explore",
    status: "running",
    background: true,
    model: "claude-sonnet",
    runtime: "claude",
    capability: "live_stream",
    depth: 0,
    rounds: 1,
    stepCount: 2,
    summary: "Exploring search index",
    startedAt: now,
    updatedAt: now,
  };

  const completedSubagent: NativeChildView = {
    id: "child-done-2",
    name: "Survey host core",
    status: "completed",
    background: true,
    model: "claude-sonnet",
    runtime: "claude",
    capability: "live_stream",
    depth: 0,
    rounds: 1,
    stepCount: 1,
    summary: "Completed survey",
    startedAt: now + 1,
    updatedAt: now + 2,
  };

  const antigravityReviewMode = signal(false);

  const antigravityChildren: NativeChildView[] = [
    {
      id: "agy-stale-1",
      name: "Lody Preview Diff GenUI Researcher",
      status: "running",
      background: true,
      runtime: "antigravity",
      capability: "summary_only",
      noTerminalEvent: true,
      depth: 0,
      rounds: 1,
      stepCount: 0,
      summary: "[research] Audit preview diff",
      startedAt: now,
      updatedAt: now,
    },
    {
      id: "agy-stopped-2",
      name: "Lody UX Workflow Researcher",
      status: "stopped",
      background: true,
      runtime: "antigravity",
      capability: "summary_only",
      noTerminalEvent: true,
      depth: 0,
      rounds: 1,
      stepCount: 1,
      summary: "[research] Audit UX workflow",
      startedAt: now + 1,
      updatedAt: now + 2,
    },
  ];

  const failedSubagent: NativeChildView = {
    id: "child-failed-3",
    name: "Verify lint",
    status: "failed",
    background: true,
    model: "claude-sonnet",
    runtime: "claude",
    capability: "live_stream",
    depth: 0,
    rounds: 1,
    stepCount: 1,
    summary: "Lint failed",
    startedAt: now + 2,
    updatedAt: now + 3,
  };

  const subagentDetail: NativeChildDetail = {
    sessionId: "sess-exec-101",
    childKey: "child-explore-1",
    streamTarget: "sessions.sess-exec-101.nativeChild.child-explore-1",
    live: true,
    seq: 2,
    truncated: false,
    truncationReasons: [],
    child: subagent,
    steps: [
      {
        seq: 1,
        round: 1,
        at: now,
        kind: "tool",
        callId: "c1",
        name: "Read",
        status: "completed",
        input: { path: "src/search.ts" },
        output: "export function search() {}",
      },
      {
        seq: 2,
        round: 1,
        at: now + 1000,
        kind: "text",
        text: "Checked `src/search.ts` successfully.",
      },
    ],
  };

  const summaryOf = (entry: StoredChat): ConversationSummary => ({
    id: entry.info.id,
    projectId: entry.info.projectId,
    projectIds: entry.info.projectIds,
    directoryIds: entry.info.directoryIds,
    kind: entry.info.kind,
    name: entry.info.name,
    archived: entry.info.archived,
    ...(entry.archivedAt !== undefined && Boolean(entry.archivedAt)
      ? { archivedAt: entry.archivedAt }
      : {}),
    type: entry.info.type,
    ...(entry.info.workspaceTask
      ? { workspaceTask: entry.info.workspaceTask }
      : {}),
    directAgentId: entry.info.directAgentId,
    ownContext: entry.info.ownContext,
    stewardId: entry.info.stewardId,
    leaderId: entry.info.leaderId,
    participants: entry.members,
    lastSeq: entry.messages.length,
    readSeq: entry.messages.length,
    unread: entry.unread,
    preview: entry.messages.at(-1)?.text ?? "",
    lastMessageAt: entry.messages.at(-1)?.createdAt ?? null,
    createdAt: entry.info.createdAt,
    updatedAt: entry.info.updatedAt,
  });

  const ops = [
    "agents.resolveRuntime",
    "agents.runtimes",
    "conversations.create",
    "conversations.openProjectChat",
    "conversations.discardDraft",
    "conversations.ensureGlobalLeader",
    "conversations.send",
    "conversations.read",
    "conversations.update",
    "conversations.regenerateName",
    "conversations.resetContext",
    "conversations.setSteward",
    "conversations.switchProjectAgent",
    "conversations.switchTaskAgent",
    "conversations.switchGlobalLeader",
    "conversations.deleteArchived",
    "projects.create",
    "projects.update",
    "tasks.create",
    "tasks.update",
    "tasks.archive",
    "tasks.unarchive",
    "taskWorkspace.status",
    "taskWorkspace.file",
    "taskWorkspace.tree",
    "taskWorkspace.save",
    "taskWorkspace.terminalOpen",
    "sessions.resync",
    "sessions.fork",
    "sessions.nativeChildDetail",
  ];

  const sync = () => {
    const t101 = makeTask101();
    const liveList: ConversationSummary[] = [];
    const archivedList: ConversationSummary[] = [];
    const targets: Record<string, { sections: Record<string, unknown> }> = {
      agents: { sections: { list: [...agents], deleted: [] } },
      machines: {
        sections: {
          list: [
            { id: "m1", name: "本机", kind: "primary", status: "online" },
            { id: "m2", name: "Remote", kind: "ssh", status: "online" },
          ],
        },
      },
      projects: {
        sections: { list: [...projects], deleted: [], singleLeader: true },
      },
      inbox: { sections: { items: [] } },
      tasks: {
        sections: {
          list:
            t101.archivedAt !== undefined &&
            t101.archivedAt !== null &&
            Boolean(t101.archivedAt)
              ? []
              : related()
                ? ([
                    { ...t101, parentId: "t331" },
                    {
                      ...t101,
                      id: "t331",
                      number: 331,
                      title: "调研",
                      status: "done",
                      runStatus: "completed",
                      projectId: "p2",
                      usage: undefined,
                    },
                    {
                      ...t101,
                      id: "t346",
                      number: 346,
                      title: "切会话",
                      status: "backlog",
                      runStatus: null,
                      originTaskId: "t331",
                      usage: undefined,
                    },
                  ] as unknown as BoardTaskView[])
                : [t101 as unknown as BoardTaskView],
          archived: [
            ...(t101.archivedAt !== undefined &&
            t101.archivedAt !== null &&
            Boolean(t101.archivedAt)
              ? [t101 as unknown as BoardTaskView]
              : []),
            task102Archived as unknown as BoardTaskView,
          ],
        },
      },
      "tasks.t101": { sections: { task: t101 } },
      "tasks.t102": { sections: { task: task102Archived } },
      "sessions.sess-exec-101": {
        sections: {
          core: {
            session: "sess-exec-101",
            running: !antigravityReviewMode() && t101.status === "in_progress",
          },
          nativeChildren: antigravityReviewMode()
            ? antigravityChildren
            : [subagent, completedSubagent, failedSubagent],
        },
      },
      [subagentDetail.streamTarget]: {
        sections: {
          meta: {
            child: subagentDetail.child,
            live: subagentDetail.live,
            seq: subagentDetail.seq,
            truncated: subagentDetail.truncated,
            truncationReasons: subagentDetail.truncationReasons,
          },
          committed: subagentDetail.steps,
          tail: [],
        },
      },
    };
    for (const [id, entry] of chats) {
      targets[`conversations.${id}`] = {
        sections: {
          info: entry.info,
          members: entry.members,
          timeline: { messages: entry.messages, hasMore: false, held: [] },
        },
      };
      if (id === "exec-101" || entry.draft === true) {
        continue;
      }
      if (entry.info.archived) {
        archivedList.push(summaryOf(entry));
      } else {
        liveList.push(summaryOf(entry));
      }
    }
    targets.conversations = {
      sections: {
        list: liveList,
        globalLeader: { conversationId: "leader-chat", agentId: "ada" },
        archiveCounts: { chat: archivedList.length, group: 0 },
      },
    };
    targets.archivedConversations = { sections: { list: archivedList } };
    host.state.set({
      ...initialWireState(),
      status: "open",
      ops,
      targets: targets as never,
    });
  };

  let seqCounter = 0;
  host.subscriptionWire.set({
    subscribe: () => () => {},
  } as unknown as Wire);

  host.call = (async (
    target: string,
    action: string,
    args: Record<string, unknown> = {},
  ) => {
    record(`${target}.${action} ${JSON.stringify(args)}`);
    if (target === "sessions") {
      if (action === "resync") {
        return { ok: true };
      }
      if (action === "nativeChildDetail") {
        return subagentDetail;
      }
      if (action === "fork") {
        seqCounter += 1;
        const id = `fork-${seqCounter}`;
        const name = String(args.name ?? "Fork");
        const isTaskChat = args.session === "sess-task-chat-1";
        const info: ConversationInfo = {
          id,
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name,
          archived: false,
          type: isTaskChat ? "free" : "project",
          ...(isTaskChat
            ? {
                workspaceTask: {
                  taskId: "t101",
                  directoryId: "d1",
                  number: 101,
                  title: "实现搜索",
                  archived: false,
                },
              }
            : { directAgentId: "ada" }),
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities,
          readSeq: 0,
          lastSeq: 0,
          createdAt: now + seqCounter,
          updatedAt: now + seqCounter,
        } as unknown as ConversationInfo;
        chats.set(id, {
          info,
          members: [
            {
              agentId: "ada",
              sessionId: `s-${id}`,
              lastSeq: 0,
              status: "idle",
            },
          ],
          messages: [],
          unread: 0,
          draft: true,
        });
        sync();
        return { conversationId: id, name, draft: true as const };
      }
    }
    if (target === "taskWorkspace") {
      if (action === "status") {
        return {
          isGit: true,
          path: "/workspace/setsuna-wt-101",
          branch: "yuki/task-101",
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        };
      }
      if (action === "tree") {
        return { entries: [] };
      }
      if (action === "file") {
        return {
          path: String(args.path ?? "src/search.ts"),
          content: "export function search() {}\n",
          binary: false,
          tooLarge: false,
          editable: true,
          version: "v1",
        };
      }
    }
    if (target === "conversations") {
      if (action === "read") {
        return { ok: true };
      }
      if (action === "create") {
        seqCounter += 1;
        const id = `draft-free-${seqCounter}`;
        const agentId =
          typeof args.stewardId === "string"
            ? args.stewardId
            : Array.isArray(args.agentIds) &&
                typeof args.agentIds[0] === "string"
              ? args.agentIds[0]
              : "ada";
        const asDraft = args.draft === true;
        const info: ConversationInfo = {
          id,
          projectId: "home-ada",
          projectIds: ["home-ada"],
          kind: "group",
          name: agents.find((a) => a.id === agentId)?.name ?? "Ada",
          archived: false,
          type: "free",
          ownContext: true,
          stewardId: agentId,
          leaderId: agentId,
          abilities,
          readSeq: 0,
          lastSeq: 0,
          createdAt: now + seqCounter,
          updatedAt: now + seqCounter,
        } as unknown as ConversationInfo;
        const entry: StoredChat = {
          info,
          members: [
            { agentId, sessionId: `s-${id}`, lastSeq: 0, status: "idle" },
          ],
          messages: [],
          unread: 0,
          draft: asDraft,
        };
        chats.set(id, entry);
        sync();
        return {
          conversation: summaryOf(entry),
          ...(asDraft ? { draft: true as const } : {}),
        };
      }
      if (action === "openProjectChat") {
        seqCounter += 1;
        const id = `draft-proj-${seqCounter}`;
        const agentId = String(args.agentId ?? "ada");
        const projectId = String(args.projectId ?? "p1");
        const asDraft = args.draft === true;
        const info: ConversationInfo = {
          id,
          projectId,
          projectIds: [projectId],
          directoryIds: ["d1"],
          kind: "group",
          name: agents.find((a) => a.id === agentId)?.name ?? "Ada",
          archived: false,
          type: "project",
          directAgentId: agentId,
          ownContext: true,
          stewardId: agentId,
          leaderId: agentId,
          abilities,
          readSeq: 0,
          lastSeq: 0,
          createdAt: now + seqCounter,
          updatedAt: now + seqCounter,
        } as unknown as ConversationInfo;
        const entry: StoredChat = {
          info,
          members: [
            { agentId, sessionId: `s-${id}`, lastSeq: 0, status: "idle" },
          ],
          messages: [],
          unread: 0,
          draft: asDraft,
        };
        chats.set(id, entry);
        sync();
        return {
          conversation: summaryOf(entry),
          ...(asDraft ? { draft: true as const } : {}),
        };
      }
      if (action === "discardDraft") {
        const id = String(args.conversationId);
        const entry = chats.get(id);
        if (entry?.draft !== true) {
          return { discarded: false };
        }
        chats.delete(id);
        sync();
        return { discarded: true };
      }
      if (action === "send") {
        const id = String(args.conversationId);
        const entry = chats.get(id);
        if (entry) {
          entry.draft = false;
          const text = String(args.text ?? "");
          if (entry.messages.length === 0 && text.trim()) {
            entry.info = { ...entry.info, name: text.trim() };
          }
          const userMsg = makeMessage(
            id,
            String(args.clientId ?? `u-${id}-${entry.messages.length + 1}`),
            entry.messages.length + 1,
            "user",
            text,
          );
          const replyMsg = makeMessage(
            id,
            `a-${id}-${entry.messages.length + 2}`,
            entry.messages.length + 2,
            "agent",
            `Reply: ${text}`,
          );
          entry.messages = [...entry.messages, userMsg, replyMsg];
          sync();
          return { message: userMsg };
        }
      }
      if (action === "update") {
        const id = String(args.conversationId);
        const entry = chats.get(id);
        if (entry) {
          entry.info = {
            ...entry.info,
            ...(typeof args.name === "string" ? { name: args.name } : {}),
            ...(typeof args.archived === "boolean"
              ? { archived: args.archived }
              : {}),
          };
          sync();
        }
        return { ok: true };
      }
      if (action === "regenerateName") {
        return { ok: true };
      }
      if (action === "resetContext") {
        return { ok: true };
      }
      if (
        action === "setSteward" ||
        action === "switchProjectAgent" ||
        action === "switchTaskAgent" ||
        action === "switchGlobalLeader"
      ) {
        const id = String(args.conversationId);
        const agentId = String(args.agentId);
        const entry = chats.get(id);
        if (entry) {
          entry.info = {
            ...entry.info,
            stewardId: agentId,
            leaderId: agentId,
            ...(entry.info.directAgentId !== undefined &&
            entry.info.directAgentId !== ""
              ? { directAgentId: agentId }
              : {}),
          };
          entry.members = [
            {
              agentId,
              sessionId: `s-${id}-${agentId}`,
              lastSeq: 1,
              status: "idle",
            },
          ];
          sync();
        }
        return { ok: true };
      }
    }
    return { ok: true };
  }) as typeof host.call;

  sync();

  const layout = () => layoutOf(windowSize().width);
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Palette.Provider value={() => palette(colorScheme())}>
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", gap: 4 }}>
              <Button
                label="Complete 101"
                onPress={() => {
                  task101Status.set("done");
                  sync();
                }}
              />
              <Button
                label="Archive 101"
                onPress={() => {
                  task101Archived.set(true);
                  sync();
                }}
              />
              <Button
                label="Remote checkout"
                onPress={() => {
                  const project = expectPresent(projects[0]);
                  agents[1] = { ...expectPresent(agents[1]), machineId: "m2" };
                  const checkout = {
                    machineId: "m2",
                    repoId: "r1",
                    directory: expectPresent(
                      expectPresent(project.directories)[0],
                    ),
                    remoteName: "origin",
                    preferredRemoteUrl: null,
                    createdAt: now,
                    updatedAt: now,
                  };
                  const git = {
                    ...project,
                    mode: "git" as const,
                    machineId: null,
                  };
                  projects[0] = { ...git, checkouts: [checkout] };
                  projects.push(
                    { ...git, id: "empty", name: "Empty", checkouts: [] },
                    {
                      ...git,
                      id: "both",
                      name: "Both",
                      checkouts: [checkout, { ...checkout, machineId: "m1" }],
                    },
                  );
                  sync();
                }}
              />
              <Button
                label="Add related"
                onPress={() => {
                  projects.push({
                    ...expectPresent(projects[0]),
                    id: "p2",
                    name: "hahaha",
                  });
                  related.set(true);
                  sync();
                }}
              />
              <Button
                label="In review Antigravity"
                onPress={() => {
                  task101Status.set("in_review");
                  antigravityReviewMode.set(true);
                  sync();
                }}
              />
              <Text>{() => `Calls:${calls().join(" | ")}`}</Text>
            </View>
            <Workspace
              layout={layout()}
              theme="system"
              onTheme={() => {}}
              paletteId="default"
              onPalette={() => {}}
              chatWidth="standard"
              onChatWidth={() => {}}
              chatRail={false}
              onChatRail={() => {}}
              onFonts={() => {}}
            />
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
