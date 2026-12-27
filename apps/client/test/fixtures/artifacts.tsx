import { scriptedCall } from "./scripted-call";
import { type Layout, Button, Fonts, Palette, SafeArea } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import {
  type AgentView,
  type OperationResults,
  type ArtifactDbRequest,
  type ArtifactDetail,
  type ArtifactDocument,
  type ArtifactSummary,
  type BoardTaskDetail,
  type BoardTaskView,
  type ConversationSummary,
  type MachineView,
  type MessageView,
  type ProjectView,
  type WorkspaceStatusView,
  buildArtifactDiffView,
} from "@yuki/client-contracts";

import { palette } from "../../src/components";
import {
  cleanup,
  colorScheme,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Workspace } from "../../src/app/workspace";

import { NotificationHost } from "../../src/components/notifications";
import { Host, createHost } from "../../src/services/host";
import { inboxTrail } from "../../src/services/inbox-trail";
import { inboxSectionFolded } from "../../src/services/inbox/view";

const now = Date.parse("2026-06-01T10:00:00.000Z");

const primaryMachine: MachineView = {
  id: "m-local",
  kind: "primary",
  name: "studio",
  status: "online",
  fingerprint: null,
  home: "/home/dev",
  os: "linux",
  createdAt: now - 10_000,
  lastSeenAt: now,
  version: null,
  platform: "linux-x64",
  install: null,
  protocol: null,
  updateError: null,
  tailnetNode: null,
  build: null,
};

const agent: AgentView = {
  id: "agent-1",
  name: "Builder",
  runtime: "claude",
  machineId: "m-local",
  machineName: "studio",
  avatar: null,
  status: "idle",
  home: "/home/dev/.yuki/agents/agent-1",
  model: null,
  thinkingLevel: null,
  canLead: true,
  isHomeLeader: true,
  createdAt: now - 10_000,
  updatedAt: now - 10_000,
} as unknown as AgentView;

const project: ProjectView = {
  id: "proj-1",
  kind: "project",
  name: "Yuki Core",
  path: "/repo/yuki",
  display: "~/yuki",
  machineId: "m-local",
  git: true,
  archived: false,
  leaderAgentId: "agent-1",
  directories: [
    {
      id: "dir-1",
      machineId: "m-local",
      path: "/repo/yuki",
      display: "~/yuki",
      name: "yuki",
      git: true,
      position: 0,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    },
  ],
  createdAt: now - 10_000,
  updatedAt: now - 10_000,
} as unknown as ProjectView;

const chat: ConversationSummary = {
  id: "chat-1",
  projectId: "proj-1",
  kind: "group",
  name: "Architecture Review",
  archived: false,
  stewardId: "agent-1",
  leaderId: "agent-1",
  participants: [
    { agentId: "agent-1", sessionId: "sess-1", lastSeq: 2, status: "idle" },
  ],
  lastSeq: 2,
  readSeq: 2,
  unread: 0,
  preview: "Published the updated architecture plan.",
  lastMessageAt: now,
  createdAt: now - 60_000,
  updatedAt: now,
};

const emptyChat: ConversationSummary = {
  id: "chat-empty",
  projectId: "proj-1",
  kind: "group",
  name: "Empty Chat",
  archived: false,
  stewardId: "agent-1",
  leaderId: "agent-1",
  participants: [
    { agentId: "agent-1", sessionId: "sess-empty", lastSeq: 1, status: "idle" },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "No deliverables yet.",
  lastMessageAt: now - 5000,
  createdAt: now - 60_000,
  updatedAt: now - 5000,
};

const taskWorkspaceStatus: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-7",
  path: "/repo/yuki",
  changes: [
    {
      path: "README.md",
      from: null,
      change: "modified",
      staged: false,
      plus: 1,
      minus: 0,
    },
  ],
  plus: 1,
  minus: 0,
  truncated: false,
};

const taskDetail: BoardTaskDetail = {
  id: "task-7",
  number: 7,
  title: "Deliver architecture report",
  status: "in_progress",
  createdBy: { kind: "user", agentId: null },
  assigneeAgentId: "agent-1",
  conversationId: "chat-1",
  executionConversationId: "task-chat-7",
  runStatus: null,
  comments: 0,
  createdAt: now - 60_000,
  updatedAt: now,
  description: "Publish architecture report and latency dashboard.",
  artifacts: [],
  projectId: "proj-1",
  directoryIds: ["dir-1"],
  workspace: {
    mode: "worktree",
    base: "main",
    path: "/repo/yuki",
    branch: "yuki/task-7",
  },
  workspaces: [
    {
      projectId: "proj-1",
      directoryId: "dir-1",
      mode: "worktree",
      base: "main",
      path: "/repo/yuki",
      branch: "yuki/task-7",
    },
  ],
  originConversationId: "chat-1",
  runs: [],
} as unknown as BoardTaskDetail;

const taskBoardRow: BoardTaskView = {
  id: taskDetail.id,
  number: taskDetail.number,
  title: taskDetail.title,
  status: taskDetail.status,
  createdBy: taskDetail.createdBy,
  assigneeAgentId: taskDetail.assigneeAgentId,
  conversationId: taskDetail.conversationId,
  executionConversationId: taskDetail.executionConversationId,
  runStatus: null,
  comments: 0,
  projectId: taskDetail.projectId,
  createdAt: taskDetail.createdAt,
  updatedAt: taskDetail.updatedAt,
} as unknown as BoardTaskView;

const taskChat: ConversationSummary = {
  id: "task-chat-7",
  projectId: "proj-1",
  kind: "group",
  name: "#7 Deliver architecture report",
  archived: false,
  stewardId: "agent-1",
  leaderId: "agent-1",
  participants: [
    {
      agentId: "agent-1",
      sessionId: "sess-task-7",
      lastSeq: 1,
      status: "idle",
    },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "Published task deliverables.",
  lastMessageAt: now,
  createdAt: now - 60_000,
  updatedAt: now,
};

const taskMessages: MessageView[] = [
  {
    id: "tm-1",
    conversationId: "task-chat-7",
    seq: 1,
    author: "agent",
    agentId: "agent-1",
    kind: "message",
    status: "done",
    thinking: "",
    data: {
      artifacts: [
        {
          artifactId: "art-task-1",
          title: "Task Spec",
          kind: "markdown",
          version: 1,
          filename: "task-spec.md",
          size: 32,
          summary: "Task deliverable",
        },
      ],
    },
    text: "Published task spec.",
    createdAt: now,
  } as unknown as MessageView,
];

function makeTaskArtifact(
  id: string,
  title: string,
  filename: string,
  updatedAt: number,
): ArtifactDetail {
  return {
    id,
    title,
    kind: "markdown",
    currentVersion: 1,
    filename,
    contentType: "text/markdown; charset=utf-8",
    size: 32,
    sha256: `hash-${id}`,
    summary: "Task deliverable",
    projectId: "proj-1",
    taskId: "task-7",
    conversationId: "task-chat-7",
    originMessageId: "tm-1",
    createdBy: { kind: "agent", agentId: "agent-1" },
    sourceMachineId: "m-local",
    pinned: false,
    kvBytes: 0,
    archivedAt: null,
    createdAt: updatedAt,
    updatedAt,
    versions: [
      {
        artifactId: id,
        version: 1,
        filename,
        contentType: "text/markdown; charset=utf-8",
        size: 32,
        sha256: `hash-${id}`,
        summary: "Task deliverable",
        createdBy: { kind: "agent", agentId: "agent-1" },
        conversationId: "task-chat-7",
        messageId: "tm-1",
        runId: null,
        sourcePath: null,
        sourceCommit: null,
        createdAt: updatedAt,
      },
    ],
  };
}

const planV1Text = `# Architecture Plan

Initial draft section.

\`\`\`ts
export const version = 1;
\`\`\`
`;

const planV2Text = `# Architecture Plan

Updated section with SSH recovery details.

\`\`\`ts
export const version = 2;
\`\`\`
`;

const planV3Text = `# Architecture Plan

Version 3 after review.

\`\`\`ts
export const version = 3;
\`\`\`
`;

const htmlDashText = `<div><h1>Latency Dashboard</h1><button id="ping">Ping</button></div>`;
const svgLogoText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="100" height="40" fill="#111"/></svg>`;
// 1x1 transparent PNG base64
const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makePlanArtifact(currentVersion: number): ArtifactDetail {
  const versions = [
    {
      artifactId: "art-plan",
      version: 1,
      filename: "architecture-plan.md",
      contentType: "text/markdown; charset=utf-8",
      size: planV1Text.length,
      sha256: "aaaa111122223333",
      summary: "Initial draft",
      createdBy: { kind: "agent" as const, agentId: "agent-1" },
      conversationId: "chat-1",
      messageId: "m-2",
      runId: null,
      sourcePath: null,
      sourceCommit: null,
      createdAt: now - 120_000,
    },
    {
      artifactId: "art-plan",
      version: 2,
      filename: "architecture-plan.md",
      contentType: "text/markdown; charset=utf-8",
      size: planV2Text.length,
      sha256: "bbbb111122223333",
      summary: "Added SSH recovery details",
      createdBy: { kind: "agent" as const, agentId: "agent-1" },
      conversationId: "chat-1",
      messageId: "m-2",
      runId: null,
      sourcePath: null,
      sourceCommit: null,
      createdAt: now - 30_000,
    },
  ];
  if (currentVersion >= 3) {
    versions.push({
      artifactId: "art-plan",
      version: 3,
      filename: "architecture-plan.md",
      contentType: "text/markdown; charset=utf-8",
      size: planV3Text.length,
      sha256: "cccc111122223333",
      summary: "Addressed review feedback",
      createdBy: { kind: "agent" as const, agentId: "agent-1" },
      conversationId: "chat-1",
      messageId: "m-2",
      runId: null,
      sourcePath: null,
      sourceCommit: null,
      createdAt: now,
    });
  }
  const latest = expectPresent(versions.at(-1));
  return {
    id: "art-plan",
    title: "Architecture Plan",
    kind: "markdown",
    currentVersion,
    filename: latest.filename,
    contentType: latest.contentType,
    size: latest.size,
    sha256: latest.sha256,
    summary: latest.summary,
    projectId: "proj-1",
    taskId: null,
    conversationId: "chat-1",
    originMessageId: "m-2",
    createdBy: { kind: "agent", agentId: "agent-1" },
    sourceMachineId: "m-local",
    pinned: true,
    kvBytes: 0,
    archivedAt: null,
    createdAt: now - 120_000,
    updatedAt: latest.createdAt,
    versions: [...versions].reverse(),
  };
}

const dashArtifact: ArtifactDetail = {
  id: "art-dash",
  title: "Latency Dashboard",
  kind: "html",
  currentVersion: 1,
  filename: "dashboard.html",
  contentType: "text/html; charset=utf-8",
  size: htmlDashText.length,
  sha256: "dddd111122223333",
  summary: "Interactive latency chart",
  projectId: "proj-1",
  taskId: null,
  conversationId: "chat-1",
  originMessageId: "m-2",
  createdBy: { kind: "agent", agentId: "agent-1" },
  sourceMachineId: "m-local",
  pinned: false,
  kvBytes: 0,
  archivedAt: null,
  createdAt: now - 90_000,
  updatedAt: now - 90_000,
  versions: [
    {
      artifactId: "art-dash",
      version: 1,
      filename: "dashboard.html",
      contentType: "text/html; charset=utf-8",
      size: htmlDashText.length,
      sha256: "dddd111122223333",
      summary: "Interactive latency chart",
      createdBy: { kind: "agent", agentId: "agent-1" },
      conversationId: "chat-1",
      messageId: "m-2",
      runId: null,
      sourcePath: null,
      sourceCommit: null,
      createdAt: now - 90_000,
    },
  ],
};

const svgArtifact: ArtifactDetail = {
  id: "art-svg",
  title: "System Diagram SVG",
  kind: "svg",
  currentVersion: 1,
  filename: "diagram.svg",
  contentType: "image/svg+xml",
  size: svgLogoText.length,
  sha256: "eeee111122223333",
  summary: "Vector diagram",
  projectId: "proj-1",
  taskId: null,
  conversationId: "chat-1",
  originMessageId: "m-2",
  createdBy: { kind: "agent", agentId: "agent-1" },
  sourceMachineId: "m-local",
  pinned: false,
  kvBytes: 0,
  archivedAt: null,
  createdAt: now - 80_000,
  updatedAt: now - 80_000,
  versions: [
    {
      artifactId: "art-svg",
      version: 1,
      filename: "diagram.svg",
      contentType: "image/svg+xml",
      size: svgLogoText.length,
      sha256: "eeee111122223333",
      summary: "Vector diagram",
      createdBy: { kind: "agent", agentId: "agent-1" },
      conversationId: "chat-1",
      messageId: "m-2",
      runId: null,
      sourcePath: null,
      sourceCommit: null,
      createdAt: now - 80_000,
    },
  ],
};

const imageArtifact: ArtifactDetail = {
  id: "art-img",
  title: "Preview Screenshot",
  kind: "image",
  currentVersion: 1,
  filename: "screenshot.png",
  contentType: "image/png",
  size: 68,
  sha256: "ffff111122223333",
  summary: "Rendered capture",
  projectId: "proj-1",
  taskId: null,
  conversationId: "chat-1",
  originMessageId: "m-2",
  createdBy: { kind: "agent", agentId: "agent-1" },
  sourceMachineId: "m-local",
  pinned: false,
  kvBytes: 0,
  archivedAt: null,
  createdAt: now - 70_000,
  updatedAt: now - 70_000,
  versions: [
    {
      artifactId: "art-img",
      version: 1,
      filename: "screenshot.png",
      contentType: "image/png",
      size: 68,
      sha256: "ffff111122223333",
      summary: "Rendered capture",
      createdBy: { kind: "agent", agentId: "agent-1" },
      conversationId: "chat-1",
      messageId: "m-2",
      runId: null,
      sourcePath: null,
      sourceCommit: null,
      createdAt: now - 70_000,
    },
  ],
};

const messages: MessageView[] = [
  {
    id: "m-1",
    conversationId: "chat-1",
    seq: 1,
    author: "user",
    agentId: null,
    kind: "message",
    thinking: "",
    data: {},
    text: "Please draft the artifact architecture plan.",
    createdAt: now - 60_000,
  } as unknown as MessageView,
  {
    id: "m-2",
    conversationId: "chat-1",
    seq: 2,
    author: "agent",
    agentId: "agent-1",
    kind: "message",
    status: "done",
    thinking: "",
    data: {
      artifacts: [
        {
          artifactId: "art-plan",
          title: "Architecture Plan",
          kind: "markdown",
          version: 2,
          filename: "architecture-plan.md",
          size: planV2Text.length,
          summary: "Added SSH recovery details",
        },
        {
          artifactId: "art-dash",
          title: "Latency Dashboard",
          kind: "html",
          version: 1,
          filename: "dashboard.html",
          size: htmlDashText.length,
          summary: "Interactive latency chart",
        },
      ],
      activity: [
        {
          id: "blk-widget-1",
          name: "show_widget",
          status: "completed",
          details: {
            title: "Quick Calculator",
            widget_code: "<div>Quick Calculator Widget</div>",
          },
        },
      ],
      process: [{ type: "tool", id: "blk-widget-1" }],
    },
    text: "Published the updated architecture plan.",
    createdAt: now,
  } as unknown as MessageView,
];

const target = <T,>(sections: T, version = 1) => ({
  sections,
  revisions: {},
  version,
});

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const legacy = variant.includes("legacy");
  const interactive = variant.includes("interactive");
  const kvEntries = new Map<string, unknown>([["color", "red"]]);
  const note: ArtifactDocument = {
    path: "notes/first",
    revision: 1,
    data: { name: "test" },
  };
  let lanUrl: string | null = null;
  const single = variant.includes("single");
  const staleHello = variant.includes("stale-hello");
  const taskMode = variant.includes("task-artifacts");
  const wireSub = variant.includes("wire-sub");
  const calls = signal<string[]>([]);
  const record = (name: string, payload: unknown) => {
    calls.update((list) => [
      ...list,
      `${name} ${JSON.stringify(payload ?? {})}`,
    ]);
  };

  const artifactsTargetVersion = signal(staleHello ? 0 : 1);
  const artifactsTargetList = signal<ArtifactSummary[] | undefined>(
    staleHello ? [] : undefined,
  );

  const detailsMap = signal<Map<string, ArtifactDetail>>(
    single
      ? new Map([["art-plan", makePlanArtifact(2)]])
      : taskMode
        ? new Map([
            [
              "art-task-1",
              makeTaskArtifact("art-task-1", "Task Spec", "task-spec.md", now),
            ],
            [
              "art-task-2",
              makeTaskArtifact(
                "art-task-2",
                "Rollout Notes",
                "rollout.md",
                now - 10_000,
              ),
            ],
          ])
        : new Map([
            ["art-plan", makePlanArtifact(2)],
            ["art-dash", dashArtifact],
            ["art-svg", svgArtifact],
            ["art-img", imageArtifact],
          ]),
  );
  const deletedMap = new Map<string, ArtifactDetail>();

  const summaryList = (): ArtifactSummary[] =>
    [...detailsMap().values()].map(({ versions: _v, ...rest }) => rest);

  const host = wireSub
    ? createHost({
        openSocket: (_address, events) => {
          let closed = false;
          queueMicrotask(() => {
            if (closed) {
              return;
            }
            events.open();
            events.message(
              JSON.stringify({
                type: "hello",
                protocolVersion: PROTOCOL_VERSION,
                ops: (legacy
                  ? ["conversations.send", "inbox.read", "projects.add"]
                  : [
                      "conversations.send",
                      "inbox.read",
                      "projects.add",
                      "artifacts.list",
                    ]
                ).map((name) => ({
                  name,
                  target: name.slice(0, name.lastIndexOf(".")),
                  action: name.slice(name.lastIndexOf(".") + 1),
                })),
                mounted: [],
                state: {
                  machines: {
                    sections: { list: [primaryMachine] },
                    revisions: {},
                  },
                  agents: { sections: { list: [agent] }, revisions: {} },
                  projects: { sections: { list: [project] }, revisions: {} },
                  conversations: {
                    sections: { list: [chat, emptyChat] },
                    revisions: {},
                  },
                  inbox: {
                    sections: { items: [], archived: [] },
                    revisions: {},
                  },
                  ...(legacy
                    ? {}
                    : {
                        artifacts: { sections: { list: [] }, revisions: {} },
                      }),
                },
              }),
            );
          });
          return {
            send: (raw) => {
              if (closed) {
                return;
              }
              const frame = JSON.parse(raw) as {
                op?: string;
                target?: string;
              };
              if (
                frame.op === "subscribe" &&
                frame.target !== undefined &&
                frame.target !== ""
              ) {
                record("wire.subscribe", { target: frame.target });
                if (frame.target === "artifacts") {
                  events.message(
                    JSON.stringify({
                      type: "state",
                      target: "artifacts",
                      version: 1,
                      snapshot: {
                        sections: { list: summaryList() },
                        revisions: { list: "1" },
                      },
                    }),
                  );
                }
              }
            },
            close: () => {
              closed = true;
            },
          };
        },
      })
    : createHost();
  const syncHost = () => {
    const plan = detailsMap().get("art-plan") ?? null;
    const pushedList = artifactsTargetList() ?? summaryList();
    const listVersion = artifactsTargetVersion();
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: legacy
        ? ["conversations.send", "inbox.read", "projects.add"]
        : [
            "conversations.send",
            "inbox.read",
            "projects.add",
            "tasks.list",
            "tasks.update",
            "taskWorkspace.status",
            "taskWorkspace.tree",
            "taskWorkspace.file",
            "taskWorkspace.save",
            "artifacts.list",
            "artifacts.get",
            "artifacts.readText",
            "artifacts.readChunk",
            "artifacts.versions",
            "artifacts.create",
            "artifacts.createFromWidget",
            "artifacts.createFromMessage",
            "artifacts.updateMeta",
            "artifacts.restoreVersion",
            "artifacts.delete",
            "artifacts.restore",
            "artifacts.exportToWorkspace",
            "artifacts.diff",
            "artifacts.kvGet",
            "artifacts.kvSet",
            "artifacts.kvDelete",
            "artifacts.kvClear",
            "artifacts.kvList",
            ...(interactive
              ? [
                  "artifacts.createFromTemplate",
                  "artifacts.openBrowser",
                  "artifacts.lan",
                  "artifacts.comments",
                  "artifacts.readSource",
                  "artifacts.storage",
                  "artifacts.data",
                  "artifacts.runtime",
                  "artifacts.page",
                  "artifacts.resource",
                ]
              : []),
          ],
      targets: {
        ...state.targets,
        machines: target({ list: [primaryMachine] }),
        agents: target({ list: [agent] }),
        projects: target({ list: [project] }),
        conversations: target({ list: [chat, emptyChat] }),
        "conversations.chat-1": target({
          info: chat,
          members: chat.participants,
          timeline: { messages, hasMore: false, held: [] },
        }),
        "conversations.chat-empty": target({
          info: emptyChat,
          members: emptyChat.participants,
          timeline: { messages: [], hasMore: false, held: [] },
        }),
        tasks: target({
          list: taskMode ? [taskBoardRow] : [],
          archived: [],
        }),
        ...(taskMode
          ? {
              "tasks.task-7": target({
                task: taskDetail,
                activity: [],
              }),
              "conversations.task-chat-7": target({
                info: taskChat,
                members: taskChat.participants,
                timeline: { messages: taskMessages, hasMore: false, held: [] },
              }),
            }
          : {}),
        inbox: target({ items: [], archived: [] }),
        ...(legacy
          ? {}
          : {
              artifacts: target({ list: pushedList }, listVersion),
              ...(staleHello
                ? {}
                : {
                    "artifacts.art-plan": target({
                      meta: plan,
                      versions: plan?.versions ?? [],
                    }),
                  }),
            }),
      },
    }));
  };
  if (wireSub) {
    host.start({ origin: "http://example.invalid" });
    cleanup(() => {
      host.start(null);
    });
  } else {
    syncHost();
    host.address.set({
      origin:
        interactive && !variant.includes("remote")
          ? "http://127.0.0.1:8000"
          : "http://example.invalid",
    });
    host.everConnected.set(true);
  }
  inboxSectionFolded.set(false);
  inboxTrail.set(null);

  const textFor = (id: string, version: number): string => {
    if (id === "art-plan") {
      if (version === 1) {
        return planV1Text;
      }
      if (version === 3) {
        return planV3Text;
      }
      return planV2Text;
    }
    if (id === "art-dash") {
      return htmlDashText;
    }
    if (id === "art-svg") {
      return svgLogoText;
    }
    if (id === "art-task-1") {
      return "# Task Spec\n\nTask deliverable body.\n";
    }
    if (id === "art-task-2") {
      return "# Rollout Notes\n\nRollout steps.\n";
    }
    return "saved widget code";
  };

  async function replyToHost(
    targetName: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    const payload = (args ?? {}) as Record<string, unknown>;
    record(`${targetName}.${action}`, payload);

    if (targetName === "taskWorkspace") {
      if (action === "status") {
        return taskWorkspaceStatus satisfies OperationResults["taskWorkspace"]["status"];
      }
      if (action === "tree") {
        return {
          path: "",
          entries: [{ name: "README.md", path: "README.md", kind: "file" }],
          truncated: false,
        };
      }
      if (action === "file") {
        return {
          path: String(payload.path ?? "README.md"),
          lines: ["# Yuki"],
          binary: false,
          truncated: false,
        };
      }
    }

    if (targetName === "conversations" && action === "send") {
      return {
        message: {
          id: "m-sent",
          conversationId: payload.conversationId ?? "chat-1",
          seq: 3,
          author: "user",
          agentId: null,
          kind: "message",
          data: {},
          text: String(payload.text ?? ""),
          createdAt: Date.now(),
        },
      };
    }

    if (targetName === "artifacts") {
      if (action === "list") {
        return { artifacts: summaryList() };
      }
      if (action === "get") {
        const art = detailsMap().get(String(payload.artifactId));
        if (!art) {
          throw new Error("not_found");
        }
        return { artifact: art };
      }
      if (action === "readText") {
        const id = String(payload.artifactId);
        const art = detailsMap().get(id);
        const version =
          typeof payload.version === "number"
            ? payload.version
            : (art?.currentVersion ?? 1);
        const text = textFor(id, version);
        return {
          artifactId: id,
          version,
          filename: art?.filename ?? "file.txt",
          contentType: art?.contentType ?? "text/plain",
          size: text.length,
          sha256: art?.sha256 ?? "0000",
          text,
          binary: false,
          truncated: false,
        };
      }
      if (action === "readChunk") {
        const id = String(payload.artifactId);
        return {
          data: pngBase64,
          offset: 0,
          nextOffset: 68,
          size: 68,
          contentType: "image/png",
          name: id === "art-img" ? "screenshot.png" : "file.bin",
          done: true,
        };
      }
      if (action === "diff") {
        const id = String(payload.artifactId);
        const fromV = Number(payload.fromVersion ?? 1);
        const toV = Number(payload.toVersion ?? 2);
        const diff = buildArtifactDiffView({
          fromName: `v${fromV}/architecture-plan.md`,
          toName: `v${toV}/architecture-plan.md`,
          fromText: textFor(id, fromV),
          toText: textFor(id, toV),
        });
        return {
          artifactId: id,
          fromVersion: fromV,
          toVersion: toV,
          diff,
        };
      }
      if (action === "createFromTemplate") {
        const id = "art-starter";
        const artifact = {
          ...dashArtifact,
          id,
          title: String(payload.title),
          versions: dashArtifact.versions.map((v) => ({
            ...v,
            artifactId: id,
            files: [
              {
                path: "styles.css",
                size: 9,
                contentType: "text/css",
                sha256: "abc",
              },
            ],
          })),
        };
        detailsMap.update((prev) => new Map(prev).set(id, artifact));
        syncHost();
        return { artifact, version: artifact.versions[0] };
      }
      if (action === "lan") {
        if (payload.action === "start") {
          lanUrl = "http://192.168.1.5:8472/share/local-test";
        }
        if (payload.action === "stop") {
          lanUrl = null;
        }
        return { url: lanUrl };
      }
      if (action === "runtime") {
        return {
          script: "",
          capabilities: [],
        } satisfies OperationResults["artifacts"]["runtime"];
      }
      if (action === "comments") {
        return {
          comments: [],
        } satisfies OperationResults["artifacts"]["comments"];
      }
      if (action === "readSource") {
        return {
          artifactId: payload.artifactId,
          version: 1,
          filename: payload.path,
          text: "body{margin:0}",
          contentType: "text/css",
          binary: false,
          truncated: false,
          size: 14,
          sha256: "abc",
        };
      }
      if (action === "storage") {
        return {
          kvBytes: 10,
          dbBytes: 200,
          assetBytes: 512,
          versionBytes: 300,
          documents: 1,
        };
      }
      if (action === "data") {
        const request = payload.request as ArtifactDbRequest;
        if (request.action === "batch") {
          const write = request.writes[0];
          if (
            write?.action === "set" &&
            write.path === note.path &&
            write.data
          ) {
            note.data = write.data;
            note.revision++;
          }
          return { revision: note.revision };
        }
        return {
          revision: note.revision,
          documents: [note],
          count: 1,
          bytes: 200,
        };
      }
      if (action === "createFromWidget") {
        const saved: ArtifactDetail = {
          id: "art-widget-1",
          title: String(payload.title ?? "Quick Calculator"),
          kind: "html",
          currentVersion: 1,
          filename: "quick-calculator.html",
          contentType: "text/html; charset=utf-8",
          size: String(payload.fallbackCode ?? "").length,
          sha256: "9999aaaa",
          summary: "Saved from widget",
          projectId: "proj-1",
          taskId: null,
          conversationId: String(payload.conversationId ?? "chat-1"),
          originMessageId: String(payload.messageId ?? "m-2"),
          createdBy: { kind: "user", agentId: null },
          sourceMachineId: null,
          pinned: false,
          kvBytes: 0,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
          versions: [
            {
              artifactId: "art-widget-1",
              version: 1,
              filename: "quick-calculator.html",
              contentType: "text/html; charset=utf-8",
              size: String(payload.fallbackCode ?? "").length,
              sha256: "9999aaaa",
              summary: "Saved from widget",
              createdBy: { kind: "user", agentId: null },
              conversationId: String(payload.conversationId ?? "chat-1"),
              messageId: String(payload.messageId ?? "m-2"),
              runId: null,
              sourcePath: null,
              sourceCommit: null,
              createdAt: now,
            },
          ],
        };
        detailsMap.update((prev) => {
          const next = new Map(prev);
          next.set(saved.id, saved);
          return next;
        });
        syncHost();
        return {
          artifact: saved,
          version: expectPresent(saved.versions[0]),
        } satisfies OperationResults["artifacts"]["create"];
      }
      if (action === "createFromMessage") {
        const content = String(payload.content ?? "");
        const saved: ArtifactDetail = {
          id: "art-msg-1",
          title: String(payload.title ?? "Saved Reply"),
          kind: "markdown",
          currentVersion: 1,
          filename: "saved-reply.md",
          contentType: "text/markdown; charset=utf-8",
          size: content.length,
          sha256: "8888bbbb",
          summary: "Saved from reply",
          projectId: "proj-1",
          taskId: null,
          conversationId: String(payload.conversationId ?? "chat-1"),
          originMessageId: String(payload.messageId ?? "m-2"),
          createdBy: { kind: "user", agentId: null },
          sourceMachineId: null,
          pinned: false,
          kvBytes: 0,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
          versions: [
            {
              artifactId: "art-msg-1",
              version: 1,
              filename: "saved-reply.md",
              contentType: "text/markdown; charset=utf-8",
              size: content.length,
              sha256: "8888bbbb",
              summary: "Saved from reply",
              createdBy: { kind: "user", agentId: null },
              conversationId: String(payload.conversationId ?? "chat-1"),
              messageId: String(payload.messageId ?? "m-2"),
              runId: null,
              sourcePath: null,
              sourceCommit: null,
              createdAt: now,
            },
          ],
        };
        detailsMap.update((prev) => {
          const next = new Map(prev);
          next.set(saved.id, saved);
          return next;
        });
        syncHost();
        return {
          artifact: saved,
          version: expectPresent(saved.versions[0]),
        } satisfies OperationResults["artifacts"]["create"];
      }
      if (action === "kvList") {
        return { entries: Object.fromEntries(kvEntries), kvBytes: 15 };
      }
      if (action === "kvSet" || action === "kvDelete") {
        const key = String(payload.key);
        if (action === "kvSet") {
          kvEntries.set(key, payload.value);
        } else {
          kvEntries.delete(key);
        }
        return { ok: true, kvBytes: kvEntries.size > 0 ? 15 : 0 };
      }
      if (action === "kvClear") {
        kvEntries.clear();
        return { ok: true, kvBytes: 0 };
      }
      if (action === "updateMeta") {
        const id = String(payload.artifactId);
        const existing = detailsMap().get(id);
        if (!existing) {
          throw new Error("not_found");
        }
        const updated: ArtifactDetail = {
          ...existing,
          ...(typeof payload.pinned === "boolean"
            ? { pinned: payload.pinned }
            : {}),
          ...(typeof payload.title === "string"
            ? { title: payload.title }
            : {}),
        };
        detailsMap.update((prev) => {
          const next = new Map(prev);
          next.set(id, updated);
          return next;
        });
        syncHost();
        return { artifact: updated };
      }
      if (action === "delete") {
        const id = String(payload.artifactId);
        const existing = detailsMap().get(id);
        if (existing) {
          deletedMap.set(id, existing);
        }
        detailsMap.update((prev) => {
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
        syncHost();
        return { deleted: true };
      }
      if (action === "restore") {
        const id = String(payload.artifactId);
        const restored = deletedMap.get(id);
        if (!restored) {
          throw new Error("not_found");
        }
        detailsMap.update((prev) => {
          const next = new Map(prev);
          next.set(id, restored);
          return next;
        });
        syncHost();
        return { artifact: restored };
      }
    }
    return {};
  }
  host.call = scriptedCall(replyToHost);

  const bumpPlanVersion = () => {
    detailsMap.update((prev) => {
      const next = new Map(prev);
      next.set("art-plan", makePlanArtifact(3));
      return next;
    });
    syncHost();
  };

  const subscribeLiveArtifacts = () => {
    artifactsTargetVersion.set(1);
    artifactsTargetList.set(undefined);
    syncHost();
  };

  const deletePlanLive = () => {
    const existing = detailsMap().get("art-plan");
    if (existing) {
      deletedMap.set("art-plan", existing);
    }
    detailsMap.update((prev) => {
      const next = new Map(prev);
      next.delete("art-plan");
      return next;
    });
    artifactsTargetVersion.update((v) => Math.max(1, v) + 1);
    artifactsTargetList.set(undefined);
    syncHost();
  };

  const restorePlanLive = () => {
    const restored = deletedMap.get("art-plan");
    if (restored) {
      detailsMap.update((prev) => {
        const next = new Map(prev);
        next.set("art-plan", restored);
        return next;
      });
    }
    artifactsTargetVersion.update((v) => Math.max(1, v) + 1);
    artifactsTargetList.set(undefined);
    syncHost();
  };

  const clearTaskArtifacts = () => {
    detailsMap.set(new Map());
    artifactsTargetVersion.update((v) => Math.max(1, v) + 1);
    artifactsTargetList.set(undefined);
    syncHost();
  };

  const addTaskArtifact = () => {
    detailsMap.update((prev) => {
      const next = new Map(prev);
      next.set(
        "art-task-3",
        makeTaskArtifact(
          "art-task-3",
          "Benchmark Summary",
          "benchmark.md",
          now + 1000,
        ),
      );
      return next;
    });
    artifactsTargetVersion.update((v) => Math.max(1, v) + 1);
    artifactsTargetList.set(undefined);
    syncHost();
  };

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const c = () => palette(colorScheme(), "default");
  const fonts = signal({ interface: "", mono: "" });

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Fonts.Provider value={fonts}>
          <SafeArea style={{ backgroundColor: c().canvas }}>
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
          </SafeArea>
          <NotificationHost />
          <View
            style={{
              position: "absolute",
              left: 0,
              bottom: 0,
              flexDirection: "row",
              opacity: 0.01,
            }}
          >
            <Button label="fixture-bump-v3" onPress={bumpPlanVersion} />
            <If when={staleHello}>
              <Button
                label="fixture-subscribe-live"
                onPress={subscribeLiveArtifacts}
              />
              <Button label="fixture-delete-plan" onPress={deletePlanLive} />
              <Button label="fixture-restore-plan" onPress={restorePlanLive} />
            </If>
            <If when={taskMode}>
              <Button
                label="fixture-clear-task-artifacts"
                onPress={clearTaskArtifacts}
              />
              <Button
                label="fixture-add-task-artifact"
                onPress={addTaskArtifact}
              />
            </If>
            <Text>{calls().join("\n")}</Text>
          </View>
        </Fonts.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
