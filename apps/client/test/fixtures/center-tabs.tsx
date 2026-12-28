/**
 * Scripted host fixture for the central workspace tab bar (`center-tabs.test.tsx` and
 * screenshot captures). Provides two isolated tasks (`t2` and `t3`), realistic files & Git diffs,
 * multi-terminal PTY state with live event emission and disconnect/reconnect simulation, and
 * multi-turn temporary sessions (`taskWorkspace.sessionCreate` / `sessionList`).
 */
import { fixtureList, fixtureRecord } from "../fixture-values";
import { expectPresent } from "../../../../test/expect-present";
import {
  workspaceMatches,
  type BoardTaskDetail,
  type ConversationInfo,
  type MemberView,
  type MessageView,
  type WorkspaceChangeView,
  type WorkspaceDiffView,
  type WorkspaceFileView,
  type WorkspaceSessionInfo,
  type WorkspaceStatusView,
  type WorkspaceTerminalInfo,
} from "@yuki/client-contracts";
import { initialWireState, WireError } from "@yuki/client-transport";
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
import { storedPalette } from "../../src/app/appearance-preferences";
import { palette } from "../../src/components";
import { hasWorkspaceDrafts } from "../../src/pages/chat/workspace-state";
import { resetShortcuts } from "../../src/ui/behaviors/workspace-shortcuts";
import { FocusAreas, createFocusAreas } from "../../src/app/focus-areas";
import { createTaskLinks } from "../../src/app/task-links";
import { FreeChatsControl } from "../../src/navigation/free-chats";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";
import { Button, Modal, Palette, Screen, type Layout } from "../../src/ui";

const now = Date.UTC(2026, 11, 21, 8, 30);

const layoutOf = (width: number): Layout =>
  width >= 1024 ? "desktop" : width >= 640 ? "tablet" : "phone";

const t2Path = "/Users/zhongyuanzhang/test/Setsuna";
const t3Path = "/Users/zhongyuanzhang/test/OtherTask";

const changedFile = (
  path: string,
  plus = 1,
  minus = 0,
): WorkspaceChangeView => ({
  path,
  from: null,
  staged: false,
  change: "modified",
  plus,
  minus,
});

const t2Status: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-175",
  path: t2Path,
  changes: [
    changedFile("src/login.ts", 2, 1),
    changedFile("apps/host/package.json"),
  ],
  plus: 3,
  minus: 1,
  truncated: false,
};

const t3Status: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-3",
  path: t3Path,
  changes: [],
  plus: 0,
  minus: 0,
  truncated: false,
};

const loginDiff: WorkspaceDiffView = {
  path: "src/login.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      heading: "handler",
      lines: [
        { kind: "context", text: "export async function handler(req) {" },
        { kind: "del", text: "  return login(req.body.user);" },
        { kind: "add", text: "  const user = await check(req.body.user);" },
        { kind: "add", text: "  return login(user);" },
        { kind: "context", text: "}" },
      ],
    },
  ],
  plus: 2,
  minus: 1,
};

const packageJsonDiff: WorkspaceDiffView = {
  path: "apps/host/package.json",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 4,
      oldLines: 4,
      newStart: 4,
      newLines: 5,
      heading: "scripts",
      lines: [
        { kind: "context", text: '  "type": "module",' },
        { kind: "context", text: '  "scripts": {' },
        { kind: "context", text: '    "typecheck": "tsc -p tsconfig.json",' },
        { kind: "add", text: '    "test": "vitest run"' },
        { kind: "context", text: "  }" },
      ],
    },
  ],
  plus: 1,
  minus: 0,
};

const committedLoginDiff: WorkspaceDiffView = {
  path: "src/login.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 2,
      heading: "handler",
      lines: [
        { kind: "del", text: "export function handler(req) {" },
        { kind: "add", text: "export async function handler(req) {" },
        { kind: "context", text: "  return login(req.body.user);" },
      ],
    },
  ],
  plus: 1,
  minus: 1,
};

const packageJsonLines = [
  "{",
  '  "name": "@yuki/host",',
  '  "private": true,',
  '  "type": "module",',
  '  "scripts": {',
  '    "typecheck": "tsc -p tsconfig.json"',
  "  }",
  "}",
];

function makeTask(id: "t2" | "t3", english = false): BoardTaskDetail {
  const isTwo = id === "t2";
  const path = isTwo ? t2Path : t3Path;
  const branch = isTwo ? "yuki/task-175" : "yuki/task-3";
  const title = isTwo
    ? english
      ? "Pull and rebuild"
      : "重新拉取构建。"
    : english
      ? "Clean worktree"
      : "清理工作树";
  return {
    id,
    number: isTwo ? 175 : 3,
    title,
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group",
    executionConversationId: isTwo ? "exec-t2" : "exec-t3",
    runStatus: null,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    description: isTwo
      ? "Implement central workspace tabs."
      : "Independent task 3.",
    artifacts: [],
    projectId: isTwo ? "p1" : "p2",
    workspace: { mode: "worktree", base: "main", path, branch },
    workspaces: [
      {
        projectId: isTwo ? "p1" : "p2",
        directoryId: isTwo ? "d1" : "d2",
        mode: "worktree",
        base: "main",
        path,
        branch,
      },
    ],
    directoryIds: [isTwo ? "d1" : "d2"],
    originConversationId: "group",
    runs: isTwo
      ? [{ agentId: null, sessionId: "run-1", sessionTitle: title }]
      : [],
  } as unknown as BoardTaskDetail;
}

function Fixture(props: {
  capture: boolean;
  skin?: string;
  scenario?: string;
}) {
  const host = createHost();
  const log: string[] = [];
  const sent = signal<string[]>([]);
  const activeTask = signal<"t2" | "t3">("t2");
  let broken = false;
  let failPackageDiffOnce = props.scenario === "changesCompare";
  let statusCallCount = 0;
  let releaseStatus: (() => void) | undefined;
  const delayedDiffs =
    props.scenario === "filterBatch" || props.scenario === "filterQueue";
  let releaseDiffs: (() => void) | undefined;
  const diffGate = new Promise<void>((resolve) => {
    releaseDiffs = resolve;
  });
  let pauseTerminal = false;
  let releaseTerminal: (() => void) | undefined;
  let fetchedCompare = false;
  const restartState = signal("");
  const dialog = signal(false);

  const record = (entry: string) => {
    log.push(entry);
    sent.set([...log]);
  };

  // Event listeners registered by terminal tabs (`host.onEvent`).
  const listeners = new Map<
    string,
    Set<(event: { name: string; data: unknown }) => void>
  >();
  host.onEvent = (target, listener) => {
    let set = listeners.get(target);
    if (!set) {
      set = new Set();
      listeners.set(target, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  };
  const emit = (target: string, name: string, data: unknown) => {
    for (const listener of listeners.get(target) ?? []) {
      listener({ name, data });
    }
  };

  // Seed files on disk.
  const files = new Map<string, { version: string; lines: string[] }>([
    [
      "t2:apps/host/package.json",
      { version: "v1", lines: [...packageJsonLines] },
    ],
    [
      "t2:src/check.ts",
      {
        version: "v1",
        lines: [
          "export function check(value) {",
          "  return validate(value);",
          "}",
        ],
      },
    ],
    [
      "t2:src/validate.ts",
      {
        version: "v1",
        lines: ["export function validate(value) {", "  return value;", "}"],
      },
    ],
    [
      "t2:src/login.ts",
      {
        version: "v1",
        lines: [
          "export async function handler(req) {",
          "  const user = await check(req.body.user);",
          "  return login(user);",
          "}",
        ],
      },
    ],
    [
      "t2:README.md",
      { version: "v1", lines: ["# Setsuna", "Task 175 worktree"] },
    ],
    [
      "t3:README.md",
      { version: "v1", lines: ["# OtherTask", "Task 3 worktree"] },
    ],
  ]);

  // An earlier client left a terminal running. It must never be closed by a different tab.
  let terminalSeq = 1;
  const terminals = new Map<
    string,
    {
      taskId: string;
      info: WorkspaceTerminalInfo;
      output: string;
    }
  >([
    [
      "term-1",
      {
        taskId: "t2",
        info: {
          terminalId: "term-1",
          open: true,
          code: null,
          startedAt: now,
          kind: "local",
          machineId: "m1",
        },
        output: `$ pwd\r\n${t2Path}\r\n$ `,
      },
    ],
  ]);

  // Seed temporary sessions store.
  let sessionSeq = 0;
  let finishSend: (() => void) | undefined;
  const tempSessions = new Map<string, WorkspaceSessionInfo>();
  const convTimelines = new Map<string, MessageView[]>([
    [
      "exec-t2",
      [
        {
          id: "m-main-1",
          conversationId: "exec-t2",
          seq: 1,
          kind: "message",
          author: "agent",
          agentId: "ada",
          text: props.capture
            ? "Please check [package.json](apps/host/package.json#L1) and verify the scripts."
            : "请查看 [package.json](apps/host/package.json#L1) 并核对依赖。",
          thinking: "",
          status: "done",
          revision: 1,
          mentions: [],
          rootMessageId: "m-main-1",
          replyToId: null,
          data: {},
          createdAt: now,
          updatedAt: now,
        },
      ],
    ],
    [
      "exec-t3",
      [
        {
          id: "m-t3-1",
          conversationId: "exec-t3",
          seq: 1,
          kind: "message",
          author: "agent",
          agentId: "ada",
          text: "这是任务 3 的主会话。",
          thinking: "",
          status: "done",
          revision: 1,
          mentions: [],
          rootMessageId: "m-t3-1",
          replyToId: null,
          data: {},
          createdAt: now,
          updatedAt: now,
        },
      ],
    ],
  ]);

  const convInfos = new Map<string, ConversationInfo>();
  const convMembers = new Map<string, MemberView[]>();

  const targets: Record<string, { sections: Record<string, unknown> }> = {
    machines: {
      sections: {
        list: [
          {
            id: "m1",
            name: "This computer",
            kind: "primary",
            status: "online",
          },
        ],
      },
    },
    agents: {
      sections: {
        list: [
          {
            id: "ada",
            name: "Ada",
            runtime: "claude",
            model: "claude-sonnet",
            machineId: "m1",
            systemRole: null,
            status: "idle",
          },
          {
            id: "bo",
            name: "Bo",
            runtime: "codex",
            model: "gpt-5",
            machineId: "m1",
            systemRole: null,
            status: "idle",
          },
          ...(props.scenario === "runtimeContext"
            ? [
                {
                  id: "remote-zed",
                  name: "RemoteZed",
                  runtime: "claude",
                  model: "claude-sonnet",
                  machineId: "m2",
                  systemRole: null,
                  status: "idle",
                },
              ]
            : []),
        ],
      },
    },
    projects: {
      sections: {
        list: [
          {
            id: "p1",
            name: "Setsuna",
            path: t2Path,
            kind: "project",
            machineId: "m1",
            leaderAgentId: "ada",
            directories: [
              { id: "d1", machineId: "m1", path: t2Path, display: "Setsuna" },
            ],
          },
          {
            id: "p2",
            name: "OtherTask",
            path: t3Path,
            kind: "project",
            machineId: "m1",
            leaderAgentId: "ada",
            directories: [
              { id: "d2", machineId: "m1", path: t3Path, display: "OtherTask" },
            ],
          },
        ],
      },
    },
    conversations: { sections: { list: [], globalLeader: null } },
    tasks: {
      sections: {
        list: [makeTask("t2", props.capture), makeTask("t3", props.capture)],
      },
    },
    "tasks.t2": {
      sections: { task: makeTask("t2", props.capture), activity: [] },
    },
    "tasks.t3": {
      sections: { task: makeTask("t3", props.capture), activity: [] },
    },
    "conversations.exec-t2": {
      sections: {
        info: {
          id: "exec-t2",
          projectId: "p1",
          projectIds: ["p1"],
          directoryIds: ["d1"],
          kind: "group",
          name: props.capture ? "#175 Pull and rebuild" : "#175 重新拉取构建。",
          archived: false,
          stewardId: "ada",
          leaderId: "ada",
          readSeq: 1,
          lastSeq: 1,
          createdAt: now,
          updatedAt: now,
        },
        members: [
          { agentId: "ada", sessionId: "s-main-2", lastSeq: 1, status: "idle" },
        ],
        timeline: {
          messages: expectPresent(convTimelines.get("exec-t2")),
          hasMore: false,
          held: [],
        },
      },
    },
    "conversations.exec-t3": {
      sections: {
        info: {
          id: "exec-t3",
          projectId: "p2",
          projectIds: ["p2"],
          directoryIds: ["d2"],
          kind: "group",
          name: "#3 清理工作树",
          archived: false,
          stewardId: "ada",
          leaderId: "ada",
          readSeq: 1,
          lastSeq: 1,
          createdAt: now,
          updatedAt: now,
        },
        members: [
          { agentId: "ada", sessionId: "s-main-3", lastSeq: 1, status: "idle" },
        ],
        timeline: {
          messages: expectPresent(convTimelines.get("exec-t3")),
          hasMore: false,
          held: [],
        },
      },
    },
  };

  const ops = [
    "tasks.update",
    "tasks.archive",
    "conversations.create",
    "conversations.discardDraft",
    "conversations.send",
    "conversations.stop",
    "conversations.read",
    "conversations.setSteward",
    "conversations.update",
    "conversations.regenerateName",
    "conversations.resetContext",
    "conversations.retry",
    "taskWorkspace.status",
    "taskWorkspace.diff",
    "taskWorkspace.file",
    "taskWorkspace.tree",
    ...(props.scenario === "navigation" ||
    props.scenario === "slowSearch" ||
    props.scenario === "partialSearch"
      ? ["taskWorkspace.search"]
      : []),
    "taskWorkspace.save",
    "taskWorkspace.commit",
    "taskWorkspace.terminalOpen",
    "taskWorkspace.terminalList",
    "taskWorkspace.terminalAttach",
    "taskWorkspace.terminalInput",
    "taskWorkspace.terminalResize",
    "taskWorkspace.terminalClose",
    "taskWorkspace.sessionCreate",
    "taskWorkspace.sessionDiscard",
  ];

  if (props.scenario === "sessionOnly" || props.scenario === "none") {
    ops.splice(ops.indexOf("taskWorkspace.terminalOpen"), 1);
  }
  if (props.scenario === "terminalOnly" || props.scenario === "none") {
    ops.splice(ops.indexOf("taskWorkspace.sessionCreate"), 1);
    ops.splice(ops.indexOf("conversations.discardDraft"), 1);
    ops.splice(ops.indexOf("conversations.create"), 1);
  }
  const detail = makeTask("t2");
  if (
    props.scenario === "unmade" ||
    props.scenario === "local" ||
    props.scenario === "coldFileLink"
  ) {
    const mode = props.scenario === "unmade" ? "worktree" : "local";
    targets["tasks.t2"].sections.task = {
      ...detail,
      workspace: { ...detail.workspace, mode, path: null },
      workspaces: detail.workspaces?.map((one) => ({
        ...one,
        mode,
        path: null,
      })),
    };
    if (props.scenario === "coldFileLink") {
      targets.projects = { sections: { list: [] } };
    }
  }
  if (
    props.scenario === "fastBatch" ||
    props.scenario === "filterBatch" ||
    props.scenario === "batchTerminalError" ||
    props.scenario === "staleCacheRevalidate"
  ) {
    ops.push("taskWorkspace.diffBatch");
  }
  if (props.scenario === "history") {
    ops.push("taskWorkspace.sessionHistory");
    const archived = { ...makeTask("t2"), archivedAt: now };
    Object.assign(targets.tasks.sections, {
      list: [makeTask("t3")],
      archived: [archived],
    });
    targets["tasks.t2"].sections.task = archived;
  }
  if (props.scenario === "runtimeContext") {
    ops.push(
      "agents.resolveRuntime",
      "agents.runtimes",
      "sessions.breakdown",
      "sessions.resync",
    );
    (targets.machines.sections.list as unknown[]).push({
      id: "m2",
      name: "Remote box",
      kind: "ssh",
      status: "online",
    });
    targets["sessions.s-main-2"] = {
      sections: {
        context: {
          session: "s-main-2",
          source: "oar",
          model: "claude-sonnet",
          used: 100_000,
          window: 200_000,
          observedAt: now,
          compactedAt: null,
          reason: null,
          runId: "run-1",
          observation: "live",
        },
      },
    };
    targets["conversations.exec-t2"].sections.usage = {
      total: 4200,
      input: 3000,
      output: 1200,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.05,
      unpriced: 0,
      requests: 1,
    };
  }
  const buildSessionSummary = (session: WorkspaceSessionInfo) => {
    const allTasks = [
      ...((targets.tasks.sections.list as BoardTaskDetail[]) ?? []),
      ...((targets.tasks.sections.archived as BoardTaskDetail[]) ?? []),
    ];
    const owner = allTasks.find((one) => one.id === session.taskId);
    const info = convInfos.get(session.conversationId);
    const members = convMembers.get(session.conversationId) ?? [];
    const timeline = convTimelines.get(session.conversationId) ?? [];
    const last = timeline.at(-1);
    return {
      id: session.conversationId,
      projectId: session.taskId === "t3" ? "p2" : "p1",
      projectIds: [session.taskId === "t3" ? "p2" : "p1"],
      directoryIds: [session.directoryId],
      kind: "group",
      name: info?.name ?? session.name,
      nameSource: info?.nameSource ?? session.nameSource,
      archived: info?.archived ?? false,
      type: "free",
      workspaceTask: {
        taskId: session.taskId,
        directoryId: session.directoryId,
        number: owner?.number ?? (session.taskId === "t3" ? 3 : 175),
        title:
          owner?.title ??
          (session.taskId === "t3" ? "任务 3" : "重新拉取构建。"),
        archived: owner?.archivedAt != null,
      },
      ownContext: true,
      stewardId: info?.stewardId ?? session.agentId ?? "ada",
      leaderId: info?.leaderId ?? session.agentId ?? "ada",
      participants: members,
      lastSeq: timeline.length,
      readSeq: timeline.length,
      unread: 0,
      preview: last?.text ?? "",
      lastMessageAt: last?.createdAt ?? null,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  };

  let hostStatus: "open" | "reconnecting" = "open";
  const pushState = (status: "open" | "reconnecting" = hostStatus) => {
    hostStatus = status;
    const nextTargets: Record<string, { sections: Record<string, unknown> }> = {
      ...targets,
      conversations: {
        sections: {
          list: [...tempSessions.values()]
            .filter((one) => !one.draft)
            .map(buildSessionSummary),
        },
      },
    };
    for (const [id, info] of convInfos) {
      const members = convMembers.get(id) ?? [];
      nextTargets[`conversations.${id}`] = {
        sections: {
          info,
          members,
          timeline: {
            messages: [...(convTimelines.get(id) ?? [])],
            hasMore: false,
            held: [],
          },
          ...(props.scenario === "runtimeContext" &&
          (convTimelines.get(id)?.length ?? 0) > 0
            ? {
                usage: {
                  total: 1800,
                  input: 1200,
                  output: 600,
                  cacheRead: 0,
                  cacheWrite: 0,
                  cost: 0.02,
                  unpriced: 0,
                  requests: 1,
                },
              }
            : {}),
        },
      };
      if (props.scenario === "runtimeContext") {
        for (const member of members) {
          if (member.sessionId === null || member.sessionId === "") {
            continue;
          }
          nextTargets[`sessions.${member.sessionId}`] = {
            sections: {
              context: {
                session: member.sessionId,
                source: "oar",
                model: "claude-sonnet",
                used: 100_000,
                window: 200_000,
                observedAt: now,
                compactedAt: null,
                reason: null,
                runId: "run-temp",
                observation: "live",
              },
            },
          };
        }
      }
    }
    host.state.set({
      ...initialWireState(),
      status,
      ops,
      targets: nextTargets as never,
    });
  };
  host.address.set({ origin: "http://127.0.0.1:8788", token: "t" });
  pushState("open");

  function receiveTaskReply() {
    const target = "conversations.exec-t2";
    const { sections } = expectPresent(targets[target]);
    const first = expectPresent(convTimelines.get("exec-t2")?.[0]);
    const reply = { ...first, id: "m-main-2", seq: 2, text: "Build complete" };
    targets[target] = {
      sections: {
        ...sections,
        info: { ...fixtureRecord(sections.info), lastSeq: reply.seq },
        timeline: { messages: [first, reply], held: [], hasMore: false },
      },
    };
    pushState();
  }

  host.call = (async (
    target: string,
    action: string,
    args: Record<string, unknown> = {},
  ) => {
    const taskId = String(args.taskId ?? "");
    const label =
      action === "file" || action === "diff" || action === "save"
        ? `${target}.${action} ${String(args.path)}`
        : action === "terminalAttach" ||
            action === "terminalClose" ||
            action === "terminalInput"
          ? `${target}.${action} ${String(args.terminalId)}`
          : action === "send"
            ? `${target}.${action} ${String(args.conversationId)}`
            : `${target}.${action}`;
    record(label);

    if (target === "sessions") {
      if (action === "resync") {
        return { ok: true };
      }
      if (action === "breakdown") {
        return {
          breakdown: {
            tokens: 100_000,
            contextWindow: 200_000,
            categories: [
              { name: "System prompt", kind: "used", tokens: 100_000 },
            ],
          },
        };
      }
      return { ok: true };
    }

    if (target === "agents") {
      if (action === "runtimes") {
        const all = [
          {
            id: "claude",
            label: "Claude Code",
            status: "available",
            version: "1.0",
            models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
          },
          {
            id: "codex",
            label: "Codex",
            status: "available",
            version: "1.0",
            models: [{ id: "gpt-5", name: "GPT-5" }],
          },
        ];
        const requested =
          typeof args.runtime === "string" ? args.runtime : undefined;
        return {
          runtimes:
            requested !== undefined && requested !== ""
              ? all.filter((one) => one.id === requested)
              : all,
        };
      }
      if (action === "resolveRuntime") {
        const runtime = String(args.runtime ?? "codex");
        const model = String(args.model ?? "codex:gpt-5");
        const id = `rt-${runtime}`;
        const list = targets.agents.sections.list as Record<string, unknown>[];
        let found = list.find((item) => item.id === id);
        if (!found) {
          found = {
            id,
            name: `${runtime} · ${model}`,
            runtime,
            model,
            machineId: String(args.machineId ?? "m1"),
            systemRole: null,
            runtimeOnly: true,
            status: "idle",
          };
          list.push(found);
          pushState();
        }
        return { agent: found };
      }
    }

    if (target === "conversations") {
      if (action === "read") {
        return { ok: true };
      }
      if (action === "create") {
        const wt = args.workspaceTask as
          | { taskId?: string; directoryId?: string; resumeId?: string }
          | undefined;
        if (broken && wt) {
          throw new WireError("server", "This workspace is unavailable", {
            code: "no_workspace",
          });
        }
        const wtTaskId = String(wt?.taskId ?? "t2");
        sessionSeq += 1;
        const cid =
          typeof wt?.resumeId === "string"
            ? wt.resumeId
            : `temp-${wtTaskId}-${sessionSeq}`;
        const agentId =
          typeof args.stewardId === "string"
            ? args.stewardId
            : Array.isArray(args.agentIds) &&
                typeof args.agentIds[0] === "string"
              ? args.agentIds[0]
              : "ada";
        const directoryId =
          wt?.directoryId ?? (wtTaskId === "t3" ? "d2" : "d1");
        const info: WorkspaceSessionInfo = {
          draft: true,
          conversationId: cid,
          taskId: wtTaskId,
          directoryId,
          machineId: "m1",
          agentId,
          name: `自由聊天 ${sessionSeq}`,
          nameSource: "agent",
          createdAt: now + sessionSeq,
          updatedAt: now + sessionSeq,
        };
        tempSessions.set(cid, info);
        const allTasks = [
          ...((targets.tasks.sections.list as BoardTaskDetail[]) ?? []),
          ...((targets.tasks.sections.archived as BoardTaskDetail[]) ?? []),
        ];
        const owner = allTasks.find((one) => one.id === wtTaskId);
        convInfos.set(cid, {
          id: cid,
          projectId: wtTaskId === "t3" ? "p2" : "p1",
          projectIds: [wtTaskId === "t3" ? "p2" : "p1"],
          directoryIds: [directoryId],
          kind: "group",
          name: info.name,
          nameSource: info.nameSource,
          archived: false,
          type: "free",
          workspaceTask: {
            taskId: wtTaskId,
            directoryId,
            number: owner?.number ?? (wtTaskId === "t3" ? 3 : 175),
            title:
              owner?.title ?? (wtTaskId === "t3" ? "任务 3" : "重新拉取构建。"),
            archived: owner?.archivedAt != null,
          },
          ownContext: true,
          stewardId: agentId,
          leaderId: agentId,
          abilities: {
            edit: true,
            reset: "chat",
            retry: true,
            slash: true,
            switchAgent: true,
            address: false,
          },
          readSeq: 0,
          lastSeq: 0,
          createdAt: info.createdAt,
          updatedAt: info.updatedAt,
        } as unknown as ConversationInfo);
        convMembers.set(cid, [
          {
            agentId,
            sessionId: `s-${cid}`,
            lastSeq: 0,
            status: "idle",
          },
        ]);
        convTimelines.set(cid, []);
        pushState();
        return {
          conversation: buildSessionSummary(info),
          draft: true as const,
        };
      }
      if (action === "discardDraft") {
        const id = String(args.conversationId);
        const pending = tempSessions.get(id);
        if (!pending?.draft) {
          return { discarded: false };
        }
        tempSessions.delete(id);
        convInfos.delete(id);
        convMembers.delete(id);
        convTimelines.delete(id);
        pushState();
        return { discarded: true };
      }
      if (action === "send") {
        const cid = String(args.conversationId);
        if (broken && tempSessions.has(cid)) {
          throw new WireError("server", "Workspace unavailable", {
            code: "no_workspace",
          });
        }
        if (props.scenario === "sending") {
          await new Promise<void>((done) => {
            finishSend = done;
          });
        }
        const list = convTimelines.get(cid) ?? [];
        const seq1 = list.length + 1;
        const clientId =
          typeof args.clientId === "string" && args.clientId
            ? args.clientId
            : undefined;
        const prior = list.find((one) => one.id === clientId);
        if (prior) {
          return { message: prior };
        }
        const msgId = clientId ?? `u-${cid}-${seq1}`;
        const userMsg: MessageView = {
          id: msgId,
          conversationId: cid,
          seq: seq1,
          kind: "message",
          author: "user",
          agentId: null,
          text: String(args.text ?? ""),
          thinking: "",
          status: "done",
          revision: 1,
          mentions: [],
          rootMessageId: msgId,
          replyToId: null,
          data: clientId !== undefined && clientId !== "" ? { clientId } : {},
          createdAt: now + seq1,
          updatedAt: now + seq1,
        };
        const seq2 = seq1 + 1;
        const cwd = tempSessions.get(cid)?.taskId === "t3" ? t3Path : t2Path;
        const replyMsg: MessageView = {
          id: `a-${cid}-${seq2}`,
          conversationId: cid,
          seq: seq2,
          kind: "message",
          author: "agent",
          agentId: convInfos.get(cid)?.stewardId ?? "ada",
          text: props.capture
            ? `Checked in ${cwd}: ${String(args.text ?? "")}`
            : `已在 ${cwd} 收到：${String(args.text ?? "")}`,
          thinking: "",
          status: "done",
          revision: 1,
          mentions: [],
          rootMessageId: userMsg.id,
          replyToId: userMsg.id,
          data: {},
          createdAt: now + seq2,
          updatedAt: now + seq2,
        };
        convTimelines.set(cid, [...list, userMsg, replyMsg]);
        const session = tempSessions.get(cid);
        if (session) {
          delete session.draft;
        }
        const derived = userMsg.text.trim();
        if (session && seq1 === 1 && derived !== "") {
          session.name = derived;
          const info = convInfos.get(cid);
          if (info) {
            convInfos.set(cid, {
              ...info,
              name: derived,
              nameSource: "derived",
            });
          }
        }
        pushState();
        return { message: userMsg };
      }
      if (action === "setSteward") {
        const cid = String(args.conversationId);
        const agentId = String(args.agentId);
        const existing = convInfos.get(cid);
        if (existing) {
          convInfos.set(cid, {
            ...existing,
            stewardId: agentId,
            leaderId: agentId,
          });
          convMembers.set(cid, [
            {
              agentId,
              sessionId: `s-${cid}-${agentId}`,
              lastSeq: 0,
              status: "idle",
            },
          ]);
          pushState();
        }
        return { ok: true };
      }
      if (action === "stop") {
        return { stopped: true };
      }
      return { ok: true };
    }

    if (target === "taskWorkspace") {
      if (
        broken &&
        (action === "terminalOpen" ||
          action === "terminalAttach" ||
          action === "terminalClose" ||
          action === "sessionCreate")
      ) {
        throw new WireError("server", "This workspace is unavailable", {
          code: "no_workspace",
        });
      }
      if (
        pauseTerminal &&
        (action === "terminalOpen" || action === "terminalClose")
      ) {
        pauseTerminal = false;
        await new Promise<void>((resolve) => {
          releaseTerminal = resolve;
        });
      }
      if (action === "status") {
        statusCallCount += 1;
        if (
          props.scenario === "fastBatch" ||
          props.scenario === "batchTerminalError" ||
          props.scenario === "staleCacheRevalidate" ||
          props.scenario === "coldFileLink"
        ) {
          record("ws.status");
        }
        if (props.scenario === "coldFileLink" && statusCallCount === 1) {
          await new Promise<void>((resolve) => {
            releaseStatus = resolve;
          });
        }
        if (taskId === "t3") {
          return t3Status;
        }
        if (delayedDiffs) {
          const paths = [
            ...Array.from({ length: 17 }, (_, index) => `src/${index}.ts`),
            "README.md",
          ];
          return {
            ...t2Status,
            changes: paths.map((path) => changedFile(path)),
            plus: paths.length,
            minus: 0,
          };
        }
        if (props.scenario === "emptyCategory" && statusCallCount >= 2) {
          return { ...t2Status, truncated: true };
        }
        if (
          props.scenario === "changeCategories" ||
          props.scenario === "emptyCategory" ||
          props.scenario === "filterRefresh"
        ) {
          if (props.scenario === "filterRefresh" && statusCallCount >= 3) {
            record("refresh pending");
            await new Promise<void>((resolve) => {
              releaseStatus = resolve;
            });
            throw new WireError("timeout", "status timed out");
          }
          return {
            ...t2Status,
            changes: [
              changedFile("src/login.ts", 2, 1),
              changedFile("README.md"),
              changedFile("tests/login.spec.ts"),
              changedFile("tests/reset.spec.ts"),
            ],
            plus: 5,
            comparison: {
              branches: ["origin/main"],
              target: "origin/main",
              custom: false,
              freshness: "cached",
              state: "ahead",
              targetOid: "abc12345",
              committed: {
                snapshot: "snap-origin-main",
                changes: [
                  changedFile("src/login.ts", 1, 1),
                  changedFile("docs/login.md"),
                ],
                truncated: false,
              },
            },
          } satisfies WorkspaceStatusView;
        }
        if (props.scenario === "staleCacheRevalidate") {
          const changes = [...t2Status.changes, changedFile("tests/login.ts")];
          if (statusCallCount >= 2) {
            changes.push(changedFile("README.md"));
          }
          return {
            ...t2Status,
            changes,
            plus: t2Status.plus + changes.length - t2Status.changes.length,
          };
        }
        if (props.scenario === "compare-fetch") {
          if (args.refreshRemote === true) {
            fetchedCompare = true;
          }
          return {
            ...t2Status,
            comparison: {
              target: "origin/main",
              custom: false,
              branches: ["origin/main"],
              state: fetchedCompare ? "diverged" : "ahead",
              targetOid: fetchedCompare ? "99887766" : "11223344",
              freshness: fetchedCompare ? "fetched" : "cached",
              committed: {
                snapshot: fetchedCompare ? "snap-2" : "snap-1",
                changes: [
                  {
                    path: "src/login.ts",
                    from: null,
                    change: "modified",
                    staged: false,
                    plus: fetchedCompare ? 4 : 2,
                    minus: 1,
                  },
                ],
                truncated: false,
              },
            },
          } satisfies WorkspaceStatusView;
        }
        if (props.scenario === "changesCompare") {
          return {
            ...t2Status,
            comparison: {
              branches: ["origin/main"],
              target: "origin/main",
              custom: false,
              freshness: "cached",
              state: "ahead",
              targetOid: "abc12345",
              committed: {
                snapshot: "snap-origin-main",
                changes: [
                  {
                    path: "src/login.ts",
                    from: null,
                    change: "modified",
                    staged: false,
                    plus: 1,
                    minus: 1,
                  },
                ],
                truncated: false,
              },
            },
          } satisfies WorkspaceStatusView;
        }
        return t2Status;
      }
      if (action === "search") {
        const prefix = `${taskId}:`;
        const mode = args.mode;
        if (mode !== "text" && mode !== "definition" && mode !== "references") {
          throw new Error("invalid search mode");
        }
        if (props.scenario === "slowSearch") {
          await diffGate;
          record("search finished");
        }
        const matches = [...files].flatMap(([key, file]) =>
          key.startsWith(prefix)
            ? workspaceMatches(key.slice(prefix.length), file.lines, {
                query: String(args.query),
                mode,
              })
            : [],
        );
        return { matches, truncated: props.scenario === "partialSearch" };
      }
      if (action === "tree") {
        return {
          files:
            taskId === "t3"
              ? ["README.md"]
              : [
                  "apps/host/package.json",
                  "src/login.ts",
                  ...(ops.includes("taskWorkspace.search")
                    ? ["src/check.ts", "src/validate.ts"]
                    : []),
                  "README.md",
                ],
          truncated: false,
        };
      }
      if (action === "diff") {
        const path = String(args.path);
        if (delayedDiffs) {
          record(`requested:${path}`);
          await diffGate;
        }
        if (
          props.scenario === "fastBatch" ||
          props.scenario === "batchTerminalError" ||
          props.scenario === "staleCacheRevalidate"
        ) {
          record(`ws.diff:${path}`);
        }
        if (args.committed) {
          if (props.scenario === "compare-fetch") {
            const expected = fetchedCompare ? "snap-2" : "snap-1";
            if (args.committed !== expected) {
              throw new WireError("server", "Refresh the comparison", {
                code: "stale_comparison",
              });
            }
            return {
              ...loginDiff,
              path,
              hunks: [
                {
                  ...expectPresent(loginDiff.hunks[0]),
                  lines: [
                    {
                      kind: "add",
                      text: fetchedCompare ? "committed v2" : "committed v1",
                    },
                  ],
                },
              ],
            };
          }
          return { ...committedLoginDiff, path };
        }
        if (path === "README.md") {
          return {
            path: "README.md",
            from: null,
            change: "modified",
            binary: false,
            truncated: false,
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                heading: "README",
                lines: [
                  { kind: "context", text: "# Setsuna" },
                  { kind: "add", text: "Revalidated readme change" },
                ],
              },
            ],
            plus: 1,
            minus: 0,
          };
        }
        if (path === "apps/host/package.json") {
          if (failPackageDiffOnce) {
            failPackageDiffOnce = false;
            throw new WireError("server", "Could not read diff", {
              code: "io_error",
            });
          }
          return packageJsonDiff;
        }
        if (
          props.scenario === "changeCategories" &&
          path.startsWith("tests/")
        ) {
          return {
            path,
            from: null,
            change: "modified",
            binary: false,
            truncated: false,
            plus: 1,
            minus: 0,
            hunks: [
              {
                oldStart: 4,
                oldLines: 0,
                newStart: 5,
                newLines: 1,
                heading: "tests",
                lines: [
                  {
                    kind: "add",
                    text:
                      path === "tests/login.spec.ts"
                        ? 'test("login checks the password", verifyLogin);'
                        : 'test("reset expires the old token", verifyReset);',
                  },
                ],
              },
            ],
          } satisfies WorkspaceDiffView;
        }
        return { ...loginDiff, path };
      }
      if (action === "diffBatch") {
        const rawItems = fixtureList(args.items).map((value) => {
          const { path, from } = fixtureRecord(value);
          if (
            typeof path !== "string" ||
            (from !== undefined && typeof from !== "string")
          ) {
            throw new TypeError("Invalid diff path");
          }
          return { path, from };
        });
        if (delayedDiffs) {
          for (const item of rawItems) {
            record(`requested:${item.path}`);
          }
          await diffGate;
        }
        if (
          props.scenario === "fastBatch" ||
          props.scenario === "batchTerminalError" ||
          props.scenario === "staleCacheRevalidate"
        ) {
          record(`ws.diffBatch:${rawItems.length}`);
        }
        if (props.scenario === "batchTerminalError") {
          throw new WireError("server", "Comparison snapshot is stale", {
            code: "stale_comparison",
          });
        }
        const results: Record<
          string,
          | { ok: true; diff: WorkspaceDiffView }
          | { ok: false; code: string; message: string }
        > = {};
        for (const item of rawItems) {
          const key = JSON.stringify([item.path, item.from ?? null]);
          const diff = args.committed
            ? { ...committedLoginDiff, path: item.path }
            : item.path === "apps/host/package.json"
              ? packageJsonDiff
              : { ...loginDiff, path: item.path };
          results[key] = { ok: true, diff };
        }
        return { results };
      }
      if (action === "file") {
        const path = String(args.path);
        const entry = files.get(`${taskId || "t2"}:${path}`);
        const view: WorkspaceFileView = entry
          ? {
              path,
              kind: "text",
              lines: [...entry.lines],
              truncated: false,
              edit: { version: entry.version, finalNewline: false },
            }
          : { path, kind: "missing", lines: [], truncated: false };
        return view;
      }
      if (action === "save") {
        const path = String(args.path);
        const nextText = String(args.text ?? "");
        const lines = nextText.split("\n");
        const version = `v${Date.now()}`;
        files.set(`${taskId || "t2"}:${path}`, { version, lines });
        return {
          path,
          kind: "text",
          lines,
          truncated: false,
          edit: { version, finalNewline: false },
        } satisfies WorkspaceFileView;
      }
      if (action === "terminalList") {
        const list = [...terminals.values()]
          .filter((one) => one.taskId === taskId)
          .map((one) => ({ ...one.info }));
        return { terminals: list };
      }
      if (action === "terminalOpen") {
        terminalSeq += 1;
        const id = `term-${terminalSeq}`;
        const cwd = taskId === "t3" ? t3Path : t2Path;
        terminals.set(id, {
          taskId,
          info: {
            terminalId: id,
            open: true,
            code: null,
            startedAt: now + terminalSeq,
            kind: "local",
            machineId: "m1",
          },
          output: `$ pwd\r\n${cwd}\r\n$ `,
        });
        return { terminalId: id };
      }
      if (action === "terminalAttach") {
        const id = String(args.terminalId);
        const term = terminals.get(id);
        if (!term || term.taskId !== taskId) {
          throw new WireError("server", "No terminal", { code: "no_terminal" });
        }
        return {
          text: term.output,
          end: term.output.length,
          open: term.info.open,
          code: term.info.code,
        };
      }
      if (action === "terminalInput") {
        const id = String(args.terminalId);
        const term = terminals.get(id);
        if (!term) {
          return { ok: false };
        }
        const chunk = String(args.data ?? "");
        if (chunk === "\u0017") {
          record("Ctrl+W");
        }
        if ((term.output + chunk).endsWith("exit\r")) {
          term.info.open = false;
          term.info.code = 0;
          emit(`taskWorkspace.terminals.${id}`, "exit", { code: 0 });
          return { ok: true };
        }
        term.output += chunk;
        emit(`taskWorkspace.terminals.${id}`, "data", {
          text: chunk,
          end: term.output.length,
        });
        return { ok: true };
      }
      if (action === "terminalResize") {
        return { ok: true };
      }
      if (action === "terminalClose") {
        const id = String(args.terminalId);
        const term = terminals.get(id);
        if (!term || term.taskId !== taskId) {
          throw new WireError("server", "No terminal", { code: "no_terminal" });
        }
        terminals.delete(id);
        return { closed: true };
      }
      if (action === "sessionCreate") {
        sessionSeq += 1;
        const cid =
          typeof args.resumeId === "string"
            ? args.resumeId
            : `temp-${taskId}-${sessionSeq}`;
        const info: WorkspaceSessionInfo = {
          draft: true,
          conversationId: cid,
          taskId,
          directoryId: taskId === "t3" ? "d2" : "d1",
          machineId: "m1",
          agentId: "ada",
          name: taskId === "t3" ? "OtherTask" : "Setsuna",
          createdAt: now + sessionSeq,
          updatedAt: now + sessionSeq,
        };
        tempSessions.set(cid, info);
        convInfos.set(cid, {
          id: cid,
          projectId: taskId === "t3" ? "p2" : "p1",
          projectIds: [taskId === "t3" ? "p2" : "p1"],
          directoryIds: [info.directoryId],
          kind: "group",
          name: info.name,
          archived: false,
          type: "free",
          ownContext: true,
          stewardId: "ada",
          leaderId: "ada",
          abilities: {
            edit: true,
            reset: "chat",
            retry: true,
            slash: true,
            switchAgent: true,
            address: false,
          },
          readSeq: 0,
          lastSeq: 0,
          createdAt: info.createdAt,
          updatedAt: info.updatedAt,
        } as unknown as ConversationInfo);
        convMembers.set(cid, [
          { agentId: "ada", sessionId: `s-${cid}`, lastSeq: 0, status: "idle" },
        ]);
        convTimelines.set(cid, []);
        pushState();
        return { session: { ...info } };
      }
      if (action === "sessionDiscard") {
        const id = String(args.conversationId);
        const pending = tempSessions.get(id);
        if (!pending?.draft || pending.taskId !== taskId) {
          return { discarded: false };
        }
        tempSessions.delete(id);
        convInfos.delete(id);
        convMembers.delete(id);
        convTimelines.delete(id);
        pushState();
        return { discarded: true };
      }
      if (action === "sessionHistory") {
        if (broken) {
          broken = false;
          throw new WireError("server", "History unavailable");
        }
        return {
          sessions: [...tempSessions.values()].filter((one) => !one.draft),
        };
      }
      if (action === "sessionList") {
        const list = [...tempSessions.values()].filter(
          (one) => one.taskId === taskId && !one.draft,
        );
        return { sessions: list };
      }
    }
    return undefined;
  }) as typeof host.call;

  const layout = () => layoutOf(windowSize().width);

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Palette.Provider
          value={() => palette(colorScheme(), props.skin as never)}
        >
          <View style={{ flex: 1 }}>
            <If when={!props.capture}>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap:
                    props.scenario === "coldFileLink" ? "wrap" : "nowrap",
                  gap: 8,
                  padding: 4,
                }}
              >
                <Text style={{ flex: 1 }}>{`Sent: ${sent().join(", ")}`}</Text>
                <If when={props.scenario === "unread"}>
                  <Button label="Task reply" onPress={receiveTaskReply} />
                </If>
                <If when={props.scenario === "history"}>
                  <FreeChatsControl
                    layout={layout()}
                    selected=""
                    onConversation={() => undefined}
                    onCreate={() => undefined}
                    onArchived={() => undefined}
                    taskLinks={createTaskLinks(host, (id) => {
                      activeTask.set(id === "t2" ? "t2" : "t3");
                    })}
                  />
                </If>
                <Button
                  label="Switch task"
                  onPress={() => {
                    activeTask.set(activeTask() === "t2" ? "t3" : "t2");
                  }}
                />
                <Button
                  label="Toggle offline"
                  onPress={() => {
                    pushState(hostStatus === "open" ? "reconnecting" : "open");
                  }}
                />
                <Button
                  label="Break workspace"
                  onPress={() => {
                    broken = !broken;
                  }}
                />
                <Button
                  label="Pause terminal"
                  onPress={() => {
                    pauseTerminal = true;
                  }}
                />
                <Button
                  label="Resume terminal"
                  onPress={() => releaseTerminal?.()}
                />
                <Button
                  label="Check drafts"
                  onPress={() => {
                    restartState.set(
                      hasWorkspaceDrafts(host) ? "Dirty" : "Clean",
                    );
                  }}
                />
                <If when={props.scenario === "restart"}>
                  <Button
                    label="Restart host"
                    onPress={() => {
                      const missing: Record<string, true> = {};
                      for (const [id, session] of tempSessions) {
                        if (!session.draft) {
                          continue;
                        }
                        missing[`conversations.${id}`] = true;
                        tempSessions.delete(id);
                        convInfos.delete(id);
                        convMembers.delete(id);
                        convTimelines.delete(id);
                      }
                      host.state.update((state) => ({ ...state, missing }));
                    }}
                  />
                </If>
                <If when={props.scenario === "sending"}>
                  <Button label="Accept send" onPress={() => finishSend?.()} />
                </If>
                <If when={props.scenario === "navigation"}>
                  <Button
                    label="Reset keys"
                    onPress={() => {
                      void resetShortcuts();
                    }}
                  />
                  <Button
                    label="Open dialog"
                    onPress={() => {
                      dialog.set(true);
                    }}
                  />
                  <If when={dialog()}>
                    <Modal
                      title="In front"
                      onClose={() => {
                        dialog.set(false);
                      }}
                    />
                  </If>
                </If>
                <If when={props.scenario === "slowSearch"}>
                  <Button
                    label="Finish search"
                    onPress={() => {
                      releaseDiffs?.();
                    }}
                  />
                </If>
                <If when={delayedDiffs}>
                  <Button
                    label="Finish diffs"
                    onPress={() => releaseDiffs?.()}
                  />
                </If>
                <If
                  when={
                    props.scenario === "coldFileLink" ||
                    props.scenario === "filterRefresh"
                  }
                >
                  <Button
                    label="Finish status"
                    onPress={() => releaseStatus?.()}
                  />
                </If>
                <Text>{restartState()}</Text>
              </View>
            </If>
            <FocusAreas.Provider value={createFocusAreas()}>
              <View style={{ flex: 1, flexDirection: "row" }}>
                <If when={props.scenario === "widePanes"}>
                  <View style={{ width: 420, flexShrink: 0 }} />
                </If>
                <TaskDetail
                  docked={props.scenario === "docked"}
                  id={activeTask()}
                  layout={layout()}
                  onClose={() => undefined}
                  onTask={() => undefined}
                />
              </View>
            </FocusAreas.Provider>
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

async function startFixture() {
  const url = new URLSearchParams(UrlScheme.url()?.split("?")[1] ?? "");
  const capture =
    url.has("capture") || (await Storage.getItem("capture")) === "1";
  const skin = storedPalette(
    url.get("skin") ?? (await Storage.getItem("skin")),
  );
  const scenario = (await Storage.getItem("scenario")) ?? "";
  mount(() => <Fixture capture={capture} skin={skin} scenario={scenario} />);
}
void startFixture();
