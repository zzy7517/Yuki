import { isStringArray } from "@yuki/json";
import { scriptedCall } from "./scripted-call";
import { type Layout, Button, Fonts, Palette, Screen } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentRequestView,
  AgentRuntimeInfo,
  AgentView,
  BoardTaskView,
  ChatAbilities,
  ConversationInfo,
  ConversationSections,
  ConversationSummary,
  MachineView,
  MemberView,
  MessageView,
  ProjectView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { palette } from "../../src/components";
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

import type { PaletteId } from "../../src/components/palettes";
import { storedPalette } from "../../src/app/appearance-preferences";
import { Workspace } from "../../src/app/workspace";
import { allowances, magpieAccounts } from "./subscription";
import { createHost, Host } from "../../src/services/host";

// The whole workspace on the new version's host: a project's name in the sidebar is a title
// (the arrow folds it, "+" makes a chat of it, "…" its settings), and its chats are rows under
// it — the historical main chat among them, named by the agent that answered it. A chat with an
// agent of a project is had with `conversations.openProjectChat` (one per project and agent,
// reused); a project's settings change its runtime (`projects.setRuntime`), which touches no
// chat. The layout is the one the window's width picks, as the app does. Opened on
// `?conversation=<id>` (or `project:<id>`, an old entry address that resolves to the project's
// historical main chat). Every call is written out after it, as `call:<target>.<action> <args>`;
// so is the address bar (`at:`), so a test can see where a step went. Nothing waits for a host:
// the calls answer from what they were asked. (Read once, here: the app's own links change the
// address.)

const now = Date.now();
const primary = "m-local";
const address = UrlScheme.url() ?? "";
const panel = address.includes("leader-panel");
const market = address.includes("leader-panel-market");
const history = address.includes("task-history");
const direct = address.includes("direct-project");
/**
 * "legacy-host": a host from before project chats — no `conversations.openProjectChat`, so a
 * project's chats are topics of its folders, made and changed with `conversations.create` and
 * `conversations.update`.
 */
const legacy = address.includes("legacy-host");
/**
 * "leader-sync": two launch configurations on the SSH host "dev", and the projects "api" and
 * "bare" on that host following the home Leader (the Codex one), as a project on another machine
 * does. "web" is there too, its main chat answered by the Grok configuration (`mainWebInfo`).
 */
const leaderSync = address.includes("leader-sync");
const codexLead = "codex-lead";
const grokLead = "grok-lead";

const agent = (
  id: string,
  name: string,
  extra: Partial<AgentView> = {},
): AgentView => ({
  id,
  name,
  instructions: "",
  persona: "",
  runtime: "codex",
  model: "fake:model",
  thinkingLevel: null,
  machineId: null,
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
  avatarSeed: null,
  avatarSeeds: [],
  home: `/home/${id}`,
  homeProjectId: `home-${id}`,
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});
const agents: AgentView[] = [
  agent("captain", "Captain", { systemRole: "captain" }),
  agent(
    "ada",
    "Ada",
    address.includes("runtime-ada") ? { runtimeOnly: true, model: null } : {},
  ),
  agent("ben", "Ben", panel ? { runtime: "claude" } : {}),
  ...(address.includes("runtime-mode")
    ? [
        agent("internal", "Auto only", { runtimeOnly: true, model: null }),
        agent("fast", "Fast runtime", {
          runtimeOnly: true,
          model: "codex:fast",
        }),
      ]
    : []),
  // Another machine: it cannot be named in a chat of a project on this computer.
  agent("zed", "Zed", { machineId: "m-lab" }),
  ...(leaderSync
    ? [
        agent(codexLead, "codex · gpt-6.3-astra · high", {
          runtimeOnly: true,
          model: "codex:gpt-6.3-astra",
          thinkingLevel: "high",
          machineId: "m-dev",
        }),
        agent(grokLead, "grok · grok-4.7 · high", {
          runtime: "grok",
          runtimeOnly: true,
          model: "grok:grok-4.7",
          thinkingLevel: "high",
          machineId: "m-dev",
        }),
      ]
    : []),
];
if (address.includes("no-custom")) {
  agents.splice(0, agents.length, ...agents.filter((one) => one.runtimeOnly));
}
// With "vibe-default" in the address the default agent is on Mistral Vibe, which the host says
// cannot be a Leader (`canLead` false); with "vibe-only" it is the one ordinary agent. With
// "passed-over" the host, asked for the first Leader unasked, passes that one by and names it.
const vibeWorker = agent("vibe", "Vibe Worker", {
  runtime: "vibe",
  canLead: false,
  ...(address.includes("vibe-default") ? { isDefault: true } : {}),
});
if (address.includes("vibe-default")) {
  agents.push(vibeWorker);
}
if (address.includes("vibe-only")) {
  agents.splice(
    0,
    agents.length,
    expectPresent(agents[0]),
    ...agents.filter((one) => one.runtimeOnly),
    vibeWorker,
  );
}
// With "vibe-rows" in the address this computer's runtimes answer as the host does, each saying
// whether it can be a Leader (`canLead`): Claude Code and Codex are not installed, Mistral Vibe
// is and cannot be a Leader, and a runtime after it in the list can. A creator opened for a
// Leader passes Mistral Vibe by and does not offer it; any other creator opens on it.
const vibeRows = address.includes("vibe-rows");
const runtimeRows = [
  { id: "vibe", label: "Mistral Vibe", canLead: false, model: "magistral" },
  { id: "bottega", label: "Later runtime", canLead: true, model: "late-model" },
] as const;
const answerRuntimes = (args: Record<string, unknown>) => ({
  runtimes: runtimeRows
    .filter((one) => one.id === args.runtime)
    .map(
      (one): AgentRuntimeInfo => ({
        id: one.id,
        label: one.label,
        status: "available",
        version: "1.0",
        canLead: one.canLead,
        models: [
          { id: one.model, name: one.model, default: true, efforts: [] },
        ],
      }),
    ),
});
const machines = [
  { id: primary, kind: "primary", name: "This computer", status: "online" },
  { id: "m-lab", kind: "ssh", name: "lab", status: "online" },
  ...(leaderSync
    ? [{ id: "m-dev", kind: "ssh", name: "dev", status: "online" }]
    : []),
] as unknown as MachineView[];

const directory = (id: string, path: string) => ({
  id,
  machineId: primary,
  path,
  display: `~${path.slice(10)}`,
  name: expectPresent(path.split("/").pop()),
  git: true,
  position: 0,
  createdAt: 0,
  updatedAt: 0,
});
const project = (
  id: string,
  extra: Partial<ProjectView> = {},
): ProjectView => ({
  id,
  machineId: primary,
  path: `/workspace/${id}`,
  display: `~/workspace/${id}`,
  name: id,
  kind: "project",
  ownerAgentId: null,
  archived: false,
  directories: [directory(`dir-${id}`, `/workspace/${id}`)],
  leaderAgentId: "ada",
  ...(legacy ? {} : { adhdMode: false }),
  shareReports: false,
  mainConversationId: null,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

/** A project on the SSH host "dev", working in one folder there and following the home Leader. */
const onDev = (id: string): Partial<ProjectView> => ({
  machineId: "m-dev",
  directories: [
    { ...directory(`dir-${id}`, `/workspace/${id}`), machineId: "m-dev" },
  ],
});

/** What a project's chat lets a page do, and what a free chat does. */
const projectAbilities: ChatAbilities = {
  edit: false,
  reset: "project",
  retry: true,
  slash: true,
  switchAgent: false,
  address: true,
};
const freeAbilities: ChatAbilities = {
  edit: true,
  reset: "chat",
  retry: true,
  slash: true,
  switchAgent: true,
  address: false,
};

const member = (
  agentId: string,
  status: MemberView["status"] = "idle",
): MemberView => ({ agentId, sessionId: null, lastSeq: 2, status });
const message = (
  conversationId: string,
  seq: number,
  author: "user" | "agent" | "system",
  agentId: string | null,
  text: string,
  extra: Partial<MessageView> = {},
): MessageView => ({
  id: `${conversationId}-${seq}`,
  conversationId,
  seq,
  // A system row is a notice, not a message.
  kind: author === "system" ? "system" : "message",
  author,
  agentId,
  text,
  thinking: "",
  status: "done",
  revision: 1,
  rootMessageId: null,
  replyToId: null,
  mentions: [],
  createdAt: now - 1000 + seq,
  updatedAt: now - 1000 + seq,
  data: {},
  ...extra,
});

const info = (
  id: string,
  projectId: string,
  name: string,
  abilities: ChatAbilities,
  type: "project" | "free",
  extra: Partial<ConversationInfo> = {},
): ConversationInfo => ({
  id,
  projectId,
  kind: "group",
  name,
  goal: "",
  decided: "",
  archived: false,
  stewardId: "ada",
  type,
  leaderId: "ada",
  abilities,
  readSeq: 2,
  lastSeq: 2,
  createdAt: 0,
  updatedAt: now,
  // A historical main chat is an ordinary chat of the agent that answered it.
  ...(extra.isMain === true
    ? {
        directAgentId: "ada",
        abilities: {
          ...abilities,
          address: false,
          switchAgent: address.includes("switchable"),
        },
      }
    : {}),
  ...extra,
  ...(extra.isMain === true && address.includes("non-main-direct")
    ? { isMain: false }
    : {}),
});
const summary = (
  of: ConversationInfo,
  participants: MemberView[],
  extra: Partial<ConversationSummary> = {},
): ConversationSummary => ({
  id: of.id,
  projectId: of.projectId,
  kind: "group",
  name: of.name,
  archived: false,
  stewardId: of.stewardId,
  type: of.type,
  ...(of.workspaceTask ? { workspaceTask: of.workspaceTask } : {}),
  isMain: of.isMain,
  directAgentId: of.directAgentId,
  leaderId: of.leaderId,
  participants,
  lastSeq: of.lastSeq,
  readSeq: of.readSeq,
  unread: 0,
  preview: "",
  lastMessageAt: now,
  createdAt: 0,
  updatedAt: now,
  ...extra,
});
const sections = (
  of: ConversationInfo,
  participants: MemberView[],
  messages: MessageView[],
): ConversationSections & Record<string, unknown> => ({
  info: of,
  members: participants,
  timeline: { messages, hasMore: false, held: [] },
});

// The project "site" has its main chat (three unread) and a topic; "api" has no chat yet (its
// first message makes it); "bare" has no Leader to answer; "loose" has no folder to work in.
// "Ada" is a free chat. The main chat's timeline holds a request from another agent.
const mainInfo = info(
  "main-site",
  "site",
  "site main",
  projectAbilities,
  "project",
  {
    isMain: true,
  },
);
const topicInfo = info(
  "topic-site",
  "site",
  "Pricing page",
  projectAbilities,
  "project",
);
// The free chat with Ada, named apart from her: a project's chat with her is titled "Ada" too.
const freeInfo = info(
  "free-ada",
  "home-ada",
  "Ada free",
  freeAbilities,
  "free",
);
// "duo" works in two folders: its topic works in the second alone. "legacy" has no Leader yet
// and a topic that already exists; "gone" has its main chat put away.
const mainDuoInfo = info(
  "main-duo",
  "duo",
  "duo main",
  projectAbilities,
  "project",
  {
    isMain: true,
  },
);
/** With "busy-ben": another chat of "site" with Ben, where naming him is blocked while he is
 * at work in the project's other topic (the link to which the composer offers). */
const anotherInfo = info(
  "topic-site-2",
  "site",
  "Another page",
  projectAbilities,
  "project",
  { stewardId: "ben", leaderId: "ben", directAgentId: "ben" },
);
const topicDuoInfo = info(
  "topic-duo",
  "duo",
  "On B only",
  projectAbilities,
  "project",
  {
    directoryIds: ["dir-b"],
  },
);
const legacyInfo = info(
  "topic-legacy",
  "legacy",
  "Legacy topic",
  projectAbilities,
  "project",
  { stewardId: null, leaderId: null },
);
/**
 * A chat of "loose", a project that works in no folder: it says so on its page. It is with Zed,
 * an agent of another machine — the row is titled by its name, as any chat with an agent is.
 */
const looseInfo = info(
  "chat-loose",
  "loose",
  "Loose thread",
  projectAbilities,
  "project",
  { stewardId: "zed", leaderId: "zed", directAgentId: "zed" },
);
const goneInfo = info(
  "main-gone",
  "gone",
  "gone main",
  projectAbilities,
  "project",
  {
    isMain: true,
    archived: true,
  },
);
/**
 * Under "leader-sync": the main chat of "web" is answered by the Grok configuration while the
 * project follows the Codex Leader, as a main chat is once another executor was picked for it.
 */
const mainWebInfo = info(
  "main-web",
  "web",
  "web main",
  projectAbilities,
  "project",
  {
    isMain: true,
    stewardId: grokLead,
    leaderId: grokLead,
    directAgentId: grokLead,
  },
);
const mainMembers = direct
  ? [member("ada")]
  : address.includes("new-leader")
    ? [{ ...member("ben"), sessionId: "session-ben" }]
    : [member("ada"), member("ben")];
const topicMembers = [member("ben", "working")];
const freeMembers = [
  { ...member("ada"), sessionId: panel ? "ada-session" : null },
];
const askRow = message("main-site", 3, "system", null, "", {
  data: { event: "agent_request", requestId: "r1" },
});

const request: AgentRequestView = {
  id: "r1",
  kind: "consult",
  status: "answered",
  text: "What does the header chip do on hover?",
  result: "It goes from muted to ink, with no fill.",
  detail: null,
  from: {
    agentId: "ben",
    projectId: "site",
    conversationId: "topic-site",
  },
  to: {
    agentId: "ada",
    projectId: "site",
    conversationId: "main-site",
  },
  task: null,
  createdAt: now - 500,
  updatedAt: now - 100,
};
// With "request-working" in the address: the Leader's delegation to Ben, whose turn is under way.
const workingRequest: AgentRequestView = {
  id: "r2",
  kind: "delegate",
  status: "working",
  text: "Draft the pricing page's copy.",
  result: null,
  detail: null,
  from: {
    agentId: "ada",
    projectId: "site",
    conversationId: "main-site",
  },
  to: {
    agentId: "ben",
    projectId: "site",
    conversationId: "topic-site",
  },
  task: null,
  createdAt: now - 50,
  updatedAt: now - 40,
};

/** The pages of the chats the host had when the workspace opened. */
const pages: Record<string, ConversationSections & Record<string, unknown>> = {
  "main-site": sections(mainInfo, mainMembers, [
    message("main-site", 1, "user", null, "Check the header chip."),
    message("main-site", 2, "agent", "ada", "Looking at it now."),
    askRow,
  ]),
  ...(address.includes("busy-ben")
    ? {
        "topic-site-2": sections(
          anotherInfo,
          [member("ben")],
          [message("topic-site-2", 1, "agent", "ben", "Quiet in here.")],
        ),
      }
    : {}),
  "topic-site": sections(topicInfo, topicMembers, [
    message("topic-site", 1, "user", null, "What should it cost?"),
    message("topic-site", 2, "agent", "ben", "Working on it."),
    ...(address.includes("deleted-agent")
      ? [
          message(
            "topic-site",
            3,
            "agent",
            "former",
            "Archived insight from Former.",
          ),
        ]
      : []),
  ]),
  "main-duo": sections(
    mainDuoInfo,
    [member("ada")],
    [
      message("main-duo", 1, "user", null, "Both folders, please."),
      message("main-duo", 2, "agent", "ada", "On it."),
    ],
  ),
  "topic-duo": sections(
    topicDuoInfo,
    [],
    [message("topic-duo", 1, "user", null, "Only B here.")],
  ),
  "topic-legacy": sections(
    legacyInfo,
    [member("ben")],
    [message("topic-legacy", 1, "user", null, "Who answers here?")],
  ),
  "chat-loose": sections(
    looseInfo,
    [member("zed")],
    [message("chat-loose", 1, "agent", "zed", "Nothing to file it under.")],
  ),
  "main-gone": sections(goneInfo, [], []),
  "free-ada": sections(freeInfo, freeMembers, [
    message("free-ada", 1, "user", null, "Hello."),
    message(
      "free-ada",
      2,
      "agent",
      "ada",
      panel ? "See [release notes](/workspace/site/README.md)." : "Hi.",
    ),
  ]),
};

const task = (
  id: string,
  number: number,
  title: string,
  conversationId: string,
  projectId: string | null,
) =>
  ({
    id,
    number,
    title,
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId,
    projectId,
    runStatus: null,
    comments: 0,
    createdAt: now - (panel ? 8 * 86_400_000 : 3000),
    updatedAt: now - 3000,
  }) as unknown as BoardTaskView;
const tasks: BoardTaskView[] = [
  ...(panel
    ? [
        {
          ...task("finished", 490, "Update dependencies", "free-ada", "site"),
          status: "done" as const,
          assigneeAgentId: "runtime:codex",
          lastActivityAt: now - 4 * 86_400_000,
        },
        {
          ...task("manual", 489, "Manual task", "free-ada", "site"),
          createdBy: { kind: "user" as const, agentId: null },
        },
        {
          ...task("relinked", 488, "Linked later", "free-ada", "site"),
          originConversationId: "elsewhere",
        },
        {
          ...task("deploy", 487, "Prepare release notes", "free-ada", "site"),
          assigneeAgentId: "ben",
          runStatus: "running" as const,
          runStartedAt: now - 6 * 60_000,
        },
        {
          ...task("schema", 486, "Review API schema", "elsewhere", "api"),
          originConversationId: "free-ada",
          assigneeAgentId: leaderSync ? grokLead : "ada",
          lastActivityAt: now - 2 * 3_600_000,
          createdBy: { kind: "agent" as const, agentId: "previous" },
          status: "in_review" as const,
        },
      ]
    : []),
  ...(panel && leaderSync
    ? [
        {
          ...task("missing", 479, "Check the build", "free-ada", "site"),
          assigneeAgentId: "deleted",
          modelOverride: "codex:fast",
        },
        {
          ...task("unknown", 478, "Check the logs", "free-ada", "site"),
          assigneeAgentId: "runtime:acp.unknown",
        },
        {
          ...task(
            "long",
            477,
            "Verify the release on every supported platform before publishing the new version",
            "free-ada",
            "site",
          ),
          assigneeAgentId: "runtime:cursor",
          updatedAt: now - 53 * 60_000,
        },
      ]
    : []),
  {
    ...task("task-main", 480, "Ship the header", "main-site", "site"),
    ...(direct ? { subtasks: { total: 2, done: 1 } } : {}),
    ...(address.includes("work-tree") ? { runStatus: "running" as const } : {}),
  },
  {
    ...task("task-topic", 481, "Price the page", "topic-site", "site"),
    ...(address.includes("work-tree") ? { runStatus: "failed" as const } : {}),
    assigneeAgentId: direct ? "ben" : "ada",
  },
  task("task-api", 482, "Write the API", "elsewhere", "api"),
  ...(direct
    ? [
        {
          ...task("board", 483, "Check the release", "", "site"),
          conversationId: null,
          status: "blocked" as const,
          assigneeAgentId: "ben",
        },
        {
          ...task("sent", 484, "Review the copy", "", "site"),
          conversationId: null,
          status: "in_review" as const,
        },
        {
          ...task("layout", 485, "Layout", "main-site", "site"),
          parentId: "task-main",
          status: "done" as const,
        },
        {
          ...task("icons", 486, "Icons", "main-site", "site"),
          parentId: "task-main",
          assigneeAgentId: "ben",
        },
        ...Array.from({ length: 6 }, (_, i) => ({
          ...task(`old-${i}`, 410 + i, `Backlog ${i}`, "main-site", "site"),
          status: "backlog" as const,
        })),
      ]
    : []),
];

const withUsage = address.includes("quota");
const pastTask = {
  ...task("old", 411, "Past release", "free-ada", "site"),
  status: "done",
  archivedAt: now,
  assigneeAgentId: "ben",
  lastActivityAt: now - 7 * 86_400_000,
};
const attention = address.includes("attention");
const ops = [
  ...(attention ? ["inbox.review"] : []),
  ...(address.includes("profile") ? ["conversations.setLeaderProfile"] : []),
  ...(history ? ["taskWorkspace.sessionHistory"] : []),
  ...(address.includes("runtime-mode")
    ? [
        "agents.resolveRuntime",
        "agents.create",
        "agents.update",
        "agents.delete",
        "conversations.setModelOverride",
        "projects.setRuntime",
        "conversations.setLeaderInstructions",
      ]
    : []),
  ...(address.includes("memory") ? ["conversations.readMemory"] : []),
  ...(withUsage
    ? ["subscription.refresh", "subscription.setMagpie", "usage.refreshPricing"]
    : []),
  ...(address.includes("sidebar") ? ["projects.add", "inbox.markRead"] : []),
  ...(panel
    ? [
        "tasks.list",
        "taskWorkspace.status",
        "taskWorkspace.file",
        "taskWorkspace.save",
        "taskWorkspace.tree",
        "taskWorkspace.diff",
      ]
    : []),
  "projects.update",
  "conversations.create",
  "conversations.send",
  "conversations.update",
  "conversations.resetContext",
  "conversations.commands",
  ...(legacy ? [] : ["conversations.openProjectChat"]),
  ...(address.includes("switchable")
    ? ["conversations.switchProjectAgent"]
    : []),
  ...(address.includes("global-home")
    ? ["conversations.ensureGlobalLeader", "conversations.switchGlobalLeader"]
    : []),
  ...(vibeRows ? ["agents.runtimes"] : []),
  "collaboration.list",
  "collaboration.cancel",
];
const home: ProjectView = {
  id: "home-ada",
  machineId: primary,
  path: "/home/ada",
  display: "/home/ada",
  name: "Ada",
  kind: "agent_home",
  ownerAgentId: "ada",
  archived: false,
  leaderAgentId: "ada",
  createdAt: 0,
  updatedAt: 0,
};

function Fixture(props: { skin: PaletteId }) {
  const host = createHost();
  const calls = signal<string[]>([]);
  const url = signal(UrlScheme.url() ?? "");
  UrlScheme.on("change", () => {
    url.set(UrlScheme.url() ?? "");
  });
  const longList = address.includes("long-list");
  const noProjects = address.includes("no-projects");
  const savedFreeInfo = info(
    "saved-free",
    "home-ada",
    "Morning ideas",
    freeAbilities,
    "free",
  );
  const projects = signal<ProjectView[]>(
    noProjects
      ? [home]
      : [
          project("site", { mainConversationId: "main-site" }),
          ...(longList
            ? Array.from({ length: 30 }, (_, i) =>
                project(`workspace-${i + 10}`),
              )
            : []),
          ...(leaderSync
            ? [
                project("web", {
                  ...onDev("web"),
                  mainConversationId: "main-web",
                }),
              ]
            : []),
          project(
            "api",
            leaderSync
              ? onDev("api")
              : direct
                ? {
                    directories: [
                      directory("dir-api", "/workspace/api"),
                      {
                        ...directory("dir-sdk", "/workspace/sdk"),
                        position: 1,
                      },
                    ],
                  }
                : {},
          ),
          project(
            "bare",
            leaderSync
              ? onDev("bare")
              : {
                  leaderAgentId: address.includes("two-empty") ? "ada" : null,
                },
          ),
          project("loose", {
            directories: [],
            path: "",
            display: "",
            machineId: "",
          }),
          project("duo", {
            mainConversationId: "main-duo",
            directories: [
              {
                ...directory("dir-a", "/workspace/duo/a"),
                name: "a",
                position: 0,
              },
              {
                ...directory("dir-b", "/workspace/duo/b"),
                name: "b",
                position: 1,
              },
            ],
          }),
          project("legacy", { leaderAgentId: "ben" }),
          project("gone", { mainConversationId: "main-gone" }),
          home,
        ],
  );
  /** A chat nothing happened in lately: after the ones something did. */
  const old = { lastMessageAt: 0, updatedAt: 0 };
  const chats = signal<ConversationSummary[]>(
    noProjects
      ? [
          summary(freeInfo, freeMembers),
          ...(address.includes("saved-free")
            ? [summary(savedFreeInfo, freeMembers, { preview: "Saved reply." })]
            : []),
        ]
      : [
          summary(mainInfo, mainMembers, {
            unread: 3,
            directoryIds: ["dir-site"],
            ...(address.includes("override-fast")
              ? { modelOverride: "codex:fast" }
              : {}),
          }),
          summary(topicInfo, topicMembers),
          ...(address.includes("busy-ben")
            ? [summary(anotherInfo, [member("ben")])]
            : []),
          ...(longList
            ? [
                summary(savedFreeInfo, freeMembers, {
                  unread: 2,
                  preview: "Saved reply.",
                }),
                ...Array.from({ length: 20 }, (_, i) =>
                  summary(freeInfo, freeMembers, {
                    id: `notes-${i}`,
                    name: `Notes ${i + 1}`,
                    lastMessageAt: now - (i + 1) * 60_000,
                    updatedAt: now - (i + 1) * 60_000,
                  }),
                ),
              ]
            : []),
          ...(leaderSync
            ? [summary(mainWebInfo, [member(grokLead)], old)]
            : []),
          summary(
            freeInfo,
            freeMembers,
            address.includes("sidebar")
              ? { preview: "Ready for\nreview.", unread: 4 }
              : {},
          ),
          // Older than "site" (which has `now`): "site" and its topic stay first in the sidebar, as
          // its tests read.
          summary(mainDuoInfo, [member("ada")], {
            ...old,
            directoryIds: ["dir-a", "dir-b"],
          }),
          summary(topicDuoInfo, [], { ...old, directoryIds: ["dir-b"] }),
          summary(legacyInfo, [member("ben")], {
            ...old,
            stewardId: null,
            leaderId: null,
          }),
          summary(looseInfo, [member("zed")], { ...old }),
          ...(history
            ? [
                summary(
                  {
                    ...freeInfo,
                    id: "saved",
                    name: "Build notes",
                    nameSource: "derived",
                    projectId: "site",
                    projectIds: ["site"],
                    directoryIds: ["dir-site"],
                    type: "free",
                    workspaceTask: {
                      taskId: "old",
                      directoryId: "dir-site",
                      number: 411,
                      title: "Past release",
                      archived: true,
                    },
                  },
                  [member("ada")],
                  { lastMessageAt: now, updatedAt: now },
                ),
              ]
            : []),
          ...(address.includes("cold-archive")
            ? []
            : [summary(goneInfo, [], { ...old, archived: true })]),
        ],
  );
  /** The pages of the chats the host made while the workspace was open. */
  const made = signal<
    Record<string, ConversationSections & Record<string, unknown>>
  >(
    longList || address.includes("saved-free")
      ? {
          "saved-free": sections(savedFreeInfo, freeMembers, [
            message("saved-free", 1, "user", null, "Earlier thought."),
            message("saved-free", 2, "agent", "ada", "Saved reply."),
          ]),
        }
      : leaderSync
        ? {
            "main-web": sections(
              mainWebInfo,
              [member(grokLead)],
              [
                message("main-web", 1, "user", null, "Who answers here?"),
                message(
                  "main-web",
                  2,
                  "agent",
                  grokLead,
                  "For this chat, I do.",
                ),
              ],
            ),
          }
        : {},
  );
  let leaderProfile = { name: "", avatarSeed: "" };
  const globalLeader = signal<{
    conversationId: string;
    agentId: string;
  } | null>(
    address.includes("global-home-bound") || address.includes("leader-bound")
      ? { conversationId: "free-ada", agentId: "ada" }
      : null,
  );
  let finishHome: (() => void) | undefined;
  /** The host's requests, newest first; one taken back stays in the list as cancelled. */
  const requests = signal<AgentRequestView[]>(
    address.includes("request-working") ? [workingRequest, request] : [request],
  );
  let failed = false;
  let topics = 0;
  let freeCreated = 0;
  /** The topics the host made while the workspace was open, by the call's order. */
  const madeTopics = signal<string[]>([]);
  const target = <T,>(sections: T) => ({ sections, revisions: {}, version: 1 });
  // Two tasks from the same global chat. Only one project has a chat of its own.
  const recent = address.includes("recent-projects");
  const work = signal(
    noProjects
      ? []
      : recent
        ? [
            {
              ...task("api", 482, "Write the API", "free-ada", "api"),
              createdAt: now + 1000,
              updatedAt: now + 1000,
            },
            task("duo", 483, "Review B", "free-ada", "duo"),
          ]
        : address.includes("two-running")
          ? tasks
              .filter((t) => t.id === "task-main" || t.id === "task-topic")
              .map((t) => ({ ...t, runStatus: "running" as const }))
          : tasks,
  );
  let quota = withUsage ? allowances(primary, false, false) : undefined;
  if (quota && address.includes("quota-magpie")) {
    quota = magpieAccounts(primary, false);
  }
  // `quota-empty`: the host exposes subscription refresh, but every machine has no readings yet.
  if (quota && address.includes("quota-empty")) {
    quota = { ...quota, readings: [] };
  }
  // `quota-unread`: Magpie's saved cards are there on the machine and could not be read, and
  // whether Magpie is there was never found out.
  if (quota && address.includes("quota-unread")) {
    quota = { ...quota, magpieDetected: false, magpieUnread: true };
  }
  if (address.includes("update-available")) {
    host.upgradeCheck.set({
      commit: "a1b2c3d",
      branch: "main",
      commitAt: "2026-12-17T14:02:00+08:00",
      target: "b2c3d4e",
      targetAt: "2026-12-18T09:30:00+08:00",
      behind: 1,
      ahead: 0,
      commits: [],
      available: true,
      blocked: null,
      reason: null,
      dirty: [],
      busy: [],
      remotes: [],
      supervised: true,
      webDir: null,
      checkedAt: now,
      error: null,
    });
  }
  let unreadRun = true;
  let marketCharts = true;
  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: address.includes("quota-offline") ? "reconnecting" : "open",
      ops: market
        ? [
            ...ops,
            "marketWatch.quotes",
            ...(address.includes("market-stream") ? ["marketWatch.watch"] : []),
            ...(marketCharts ? ["marketWatch.candles"] : []),
          ]
        : ops,
      targets: {
        ...state.targets,
        ...(attention
          ? {
              inbox: target({
                list: [],
                reviews: [],
                items: [
                  {
                    id: "schedule:run",
                    taskId: null,
                    kind: "schedule",
                    unread: unreadRun,
                    archived: false,
                    snoozeUntil: null,
                    held: 0,
                    woke: null,
                    title: "Daily checks",
                    number: null,
                    detail: "Checks passed",
                    status: "succeeded",
                    actorAgentId: null,
                    conversationId: "topic-site",
                    messageId: null,
                    at: now,
                  },
                ],
              }),
            }
          : {}),
        agents: target({
          list: agents,
          ...(address.includes("deleted-agent")
            ? {
                deleted: [
                  {
                    id: "former",
                    name: "Former",
                    runtime: "claude",
                    avatarSeed: null,
                    deletedAt: now - 5000,
                  },
                ],
              }
            : {}),
        }),
        ...(address.includes("new-leader")
          ? {
              "sessions.session-ben": target({
                liveFacts: { goals: true },
                nativeGoal: { objective: "BEN goal", status: "active" },
              }),
            }
          : {}),
        ...(quota ? { subscription: target({ list: [quota] }) } : {}),
        machines: target({ list: machines }),
        projects: target({
          list: projects(),
          singleLeader: address.includes("single-leader"),
        }),
        conversations: target({
          list: chats(),
          archiveCounts: { chat: 0, group: 0 },
          settings: { mode: "session", agentId: null },
          ...(address.includes("memory")
            ? { memory: { enabled: true, provider: "mastra" } }
            : {}),
          globalLeader: globalLeader(),
          leaderProfile: address.includes("broken-profile")
            ? null
            : leaderProfile,
          occupied: address.includes("busy-ben")
            ? [
                {
                  projectId: "site",
                  agentId: "ben",
                  conversationId: "topic-site",
                  status: "working",
                },
              ]
            : [],
        }),
        ...Object.fromEntries(
          Object.entries(pages).map(([id, one]) => [
            `conversations.${id}`,
            target(one),
          ]),
        ),
        tasks: target({
          list: work(),
          archived: panel ? [pastTask] : [],
        }),
        ...(history
          ? {
              "tasks.old": target({
                task: {
                  ...pastTask,
                  workspace: { mode: "worktree", path: null, branch: null },
                  description: "",
                  artifacts: [],
                  runs: [],
                },
                activity: [],
                timeline: { messages: [], hasMore: false, held: [] },
              }),
              "conversations.saved": target(
                sections(
                  info("saved", "site", "Build notes", freeAbilities, "free"),
                  [member("ada")],
                  [
                    message(
                      "saved",
                      1,
                      "user",
                      null,
                      "Keep the original build logs.",
                    ),
                  ],
                ),
              ),
            }
          : {}),
        ...(panel
          ? {
              "tasks.deploy": target({
                task: {
                  ...work().find((t) => t.id === "deploy"),
                  description: "Release draft",
                  workspace: {
                    mode: "local",
                    base: null,
                    path: null,
                    branch: null,
                  },
                  children: [],
                  artifacts: [],
                  runs: [],
                },
                activity: [],
                timeline: {
                  messages: [
                    message("deploy", 1, "user", null, "Prepare the release"),
                  ],
                  hasMore: false,
                  held: [],
                },
              }),
            }
          : {}),
        collaboration: target({ list: requests() }),
        ...Object.fromEntries(
          Object.entries(made()).map(([id, one]) => [
            `conversations.${id}`,
            target(one),
          ]),
        ),
      },
    }));
  };
  sync();
  host.address.set({ origin: "http://example.invalid" });
  /** A chat the host made with a message: its row, its page, and (a main chat) the project's. */
  function makeChat(
    id: string,
    projectId: string,
    name: string,
    isMain: boolean,
    directoryIds?: string[],
    recipient = "ada",
  ) {
    const of = info(id, projectId, name, projectAbilities, "project", {
      isMain,
      directoryIds,
      ...(direct && isMain
        ? {
            leaderId: recipient,
            directAgentId: recipient,
            stewardId: recipient,
          }
        : {}),
    });
    const members = isMain ? [member(recipient)] : [];
    chats.update((all) => [
      ...all,
      summary(of, members, { lastSeq: 0, directoryIds }),
    ]);
    if (isMain) {
      projects.update((all) =>
        all.map((one) =>
          one.id === projectId ? { ...one, mainConversationId: id } : one,
        ),
      );
    }
    made.update((all) => ({ ...all, [id]: sections(of, members, []) }));
    sync();
    return summary(of, members);
  }
  async function replyToHost(
    target: string,
    action: string,
    payload?: unknown,
  ): Promise<unknown> {
    calls.update((all) => [
      ...all,
      `call:${target}.${action} ${JSON.stringify(payload) ?? ""}`,
    ]);
    const args = (payload ?? {}) as Record<string, unknown>;
    if (target === "inbox" && action === "markRead") {
      unreadRun = Boolean(args.unread);
      sync();
      return { ids: args.ids };
    }
    if (market && target === "marketWatch") {
      if (action === "watch") {
        return { ok: true };
      }
      if (action === "quotes") {
        return {
          quotes: [
            {
              symbol: "BTCUSDT",
              asOf: now,
              last: 105.25,
              high24h: 110,
              low24h: 100,
              change24h: 0.025,
            },
          ],
          updatedAt: now,
        };
      }
      if (action === "candles") {
        return { candles: [] };
      }
      throw new Error(`Unexpected market operation ${action}`);
    }
    if (vibeRows && target === "agents" && action === "runtimes") {
      return answerRuntimes(args);
    }
    if (target === "taskWorkspace" && action === "sessionHistory" && history) {
      return {
        sessions: [
          {
            conversationId: "saved",
            taskId: "old",
            directoryId: "dir-site",
            machineId: primary,
            agentId: "ada",
            name: "Build notes",
            nameSource: "derived",
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
    }
    if (target === "taskWorkspace" && panel) {
      const path =
        args.directoryId === "dir-site"
          ? "/workspace/site"
          : args.directoryId === "dir-a"
            ? "/workspace/duo/a"
            : "/workspace/duo/b";
      const change = {
        path: "README.md",
        from: null,
        change: "modified",
        staged: false,
        plus: 1,
        minus: 1,
      };
      if (action === "status") {
        return {
          isGit: true,
          path,
          branch: "main",
          changes: [change],
          plus: 1,
          minus: 1,
          truncated: false,
        };
      }
      if (action === "tree") {
        return { files: ["README.md"], truncated: false };
      }
      if (action === "diff") {
        return {
          ...change,
          binary: false,
          truncated: false,
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              heading: "",
              lines: [
                { kind: "del", text: "Release 1.0" },
                { kind: "add", text: "Release 1.1" },
              ],
            },
          ],
        };
      }
      if (action === "file") {
        return {
          path: args.path,
          kind: "text",
          lines: ["Release 1.1"],
          truncated: false,
          edit: { version: "v1", finalNewline: true },
        };
      }
    }
    if (target === "projects" && action === "setRuntime") {
      const candidateProject = expectPresent(
        projects().find((one) => one.id === args.projectId),
      );
      const next = {
        ...candidateProject,
        leaderAgentId: String(args.agentId ?? "ada"),
        followsHome: args.agentId === null,
      };
      // The configuration alone changes: no chat is touched, as the host no longer hands a
      // project's chats to the agent it is set to.
      projects.update((all) =>
        all.map((one) => (one === candidateProject ? next : one)),
      );
      sync();
      return { project: next };
    }
    if (target === "agents" && action === "create") {
      const made = agent("new-agent", String(args.name), {
        instructions: String(args.instructions),
        machineId: primary,
      });
      agents.push(made);
      sync();
      return { agent: made };
    }
    if (target === "agents" && action === "resolveRuntime") {
      return {
        agent:
          agents.find((one) => one.runtimeOnly && one.model === args.model) ??
          agents.find((one) => one.id === "internal"),
      };
    }
    if (target === "conversations" && action === "readMemory") {
      return {
        provider: "mastra",
        enabled: true,
        hasMore: false,
        text: `Memory of ${String(args.conversationId)}`,
      };
    }
    if (target === "subscription" && quota) {
      if (action === "setMagpie") {
        quota = allowances(primary, args.enabled === true, false);
        sync();
      } else if (
        args.force === true &&
        args.source === "magpie" &&
        args.profileId === "b" &&
        quota.profileReadings
      ) {
        quota = magpieAccounts(primary, true);
        sync();
      } else if (args.force) {
        const updated = allowances(
          primary,
          quota.useMagpie === true,
          true,
        ).readings.find((r) => r.source === args.source);
        if (updated) {
          quota = {
            ...quota,
            readings: quota.readings.map((r) =>
              r.source === args.source ? updated : r,
            ),
          };
          sync();
        }
      }
      return quota;
    }
    if (target === "conversations" && action === "openProjectChat") {
      const agentId = String(args.agentId);
      const projectId = String(args.projectId);
      // The same project and agent share one chat: the one already there is reused, as the
      // host's `directOf` does (a historical main chat is the chat of the agent that answered it).
      const there = chats().find(
        (chat) =>
          chat.projectId === projectId &&
          (chat.projectEntryAgentId ?? chat.directAgentId) === agentId &&
          !chat.archived,
      );
      if (there) {
        return { conversation: there };
      }
      const id = `worker-${projectId}-${agentId}`;
      const of = info(
        id,
        projectId,
        "Automatic title",
        { ...projectAbilities, address: false },
        "project",
        {
          stewardId: agentId,
          leaderId: agentId,
          directAgentId: agentId,
        },
      );
      const peers = [member(agentId)];
      const row = summary(of, peers);
      chats.update((all) => [...all, row]);
      made.update((all) => ({
        ...all,
        [id]: sections(of, peers, [
          message(of.id, 1, "agent", agentId, `Private chat with ${agentId}`),
        ]),
      }));
      sync();
      return { conversation: row };
    }
    if (target === "conversations" && action === "create") {
      if (!args.projectId && !args.directoryIds) {
        const agentId =
          (args.agentIds as string[] | undefined)?.[0] ??
          String(args.stewardId ?? "ada");
        const person = agents.find((entry) => entry.id === agentId);
        const id = `free-chat-${++freeCreated}`;
        const label =
          typeof args.name === "string" && args.name.trim()
            ? args.name.trim()
            : (person?.name ?? agentId);
        const of = info(id, `home-${agentId}`, label, freeAbilities, "free", {
          stewardId: agentId,
          leaderId: agentId,
          lastSeq: 0,
          readSeq: 0,
        });
        const peers = [member(agentId)];
        const row = summary(of, peers, {
          lastSeq: 0,
          readSeq: 0,
          lastMessageAt: null,
          updatedAt: now + freeCreated * 100,
        });
        chats.update((all) => [row, ...all]);
        made.update((all) => ({ ...all, [id]: sections(of, peers, []) }));
        sync();
        return { conversation: row };
      }
      const { directoryIds } = args;
      if (directoryIds !== undefined && !isStringArray(directoryIds)) {
        throw new TypeError("Expected project directory IDs");
      }
      // "refuse-topic": the project's folders were changed elsewhere since this list was read.
      if (address.includes("refuse-topic")) {
        throw new WireError("server", "not a folder of this project", {
          code: "directory_not_in_project",
          params: {
            directoryId: String(directoryIds?.[0]),
          },
        });
      }
      // A host answers `directory_not_in_project` for a folder that is not the project's.
      const known =
        projects().find((one) => one.id === args.projectId)?.directories ?? [];
      for (const id of directoryIds ?? []) {
        if (!known.some((one) => one.id === id))
          throw new WireError("server", "not a folder of this project", {
            code: "directory_not_in_project",
            params: { directoryId: id },
          });
      }
      const id = `new-topic${topics ? `-${topics + 1}` : ""}`;
      topics++;
      madeTopics.update((all) => [...all, id]);
      return {
        conversation: makeChat(
          id,
          String(args.projectId),
          "New topic",
          false,
          directoryIds ?? [known[0]?.id],
        ),
      };
    }
    if (target === "conversations" && action === "update") {
      // This host takes a topic's folders ("keep-folders" in the address: one that does not).
      const current = chats().find((one) => one.id === args.conversationId);
      if (!current) {
        throw new WireError("server", "no such chat");
      }
      const directories = Array.isArray(args.directoryIds)
        ? address.includes("keep-folders")
          ? current.directoryIds
          : (args.directoryIds as string[])
        : current.directoryIds;
      const next = { ...current, directoryIds: directories };
      chats.update((all) =>
        all.map((one) => (one.id === current.id ? next : one)),
      );
      const page =
        made()[current.id] ??
        pages[current.id] ??
        sections(
          info(
            current.id,
            current.projectId,
            current.name,
            projectAbilities,
            "project",
          ),
          [],
          [],
        );
      made.update((all) => ({
        ...all,
        [current.id]: {
          ...page,
          info: { ...page.info, directoryIds: directories },
        },
      }));
      sync();
      return { conversation: next };
    }
    if (target === "conversations" && action === "send") {
      const id = String(args.conversationId);
      const current = made()[id];
      if (
        current.info.directAgentId !== undefined &&
        current.info.directAgentId !== "" &&
        args.expectedAgentId &&
        current.info.directAgentId !== args.expectedAgentId
      ) {
        throw new WireError("server", "recipient changed", {
          code: "leader_changed",
          params: {},
        });
      }
      if (current && current.info.type === "free") {
        const sentText = String(args.text ?? "").trim();
        const existing = current.timeline.messages;
        const seq = (existing.at(-1)?.seq ?? 0) + 1;
        const stewardId = current.info.stewardId ?? "ada";
        const replyText = `Reply: ${sentText}`;
        const nextMessages = [
          ...existing,
          message(id, seq, "user", null, sentText, {
            id: String(args.clientId ?? `${id}-${seq}`),
          }),
          message(id, seq + 1, "agent", stewardId, replyText),
        ];
        const nextName =
          existing.length === 0 && sentText ? sentText : current.info.name;
        const nextInfo = {
          ...current.info,
          name: nextName,
          lastSeq: seq + 1,
          readSeq: seq + 1,
          updatedAt: now + seq * 100,
        };
        made.update((all) => ({
          ...all,
          [id]: {
            ...current,
            info: nextInfo,
            timeline: { ...current.timeline, messages: nextMessages },
          },
        }));
        chats.update((all) =>
          all.map((chat) =>
            chat.id === id
              ? {
                  ...chat,
                  name: nextName,
                  preview: replyText,
                  lastSeq: seq + 1,
                  readSeq: seq + 1,
                  lastMessageAt: now + seq * 100,
                  updatedAt: now + seq * 100,
                }
              : chat,
          ),
        );
        sync();
      }
      return {
        message: {
          id: args.clientId,
          conversationId: id,
          data: {},
        },
      };
    }
    if (target === "projects" && action === "update") {
      const { projectId: _id, ...rest } = args;
      projects.update((all) =>
        all.map((one) =>
          one.id === args.projectId ? { ...one, ...rest } : one,
        ),
      );
      sync();
      return projects().find((one) => one.id === args.projectId);
    }
    if (target === "conversations" && action === "setLeaderProfile") {
      leaderProfile = { ...leaderProfile, ...args };
      sync();
      return leaderProfile;
    }
    if (target === "conversations" && action === "ensureGlobalLeader") {
      const hasAgent = typeof args.agentId === "string" && args.agentId !== "";
      if (address.includes("passed-over") && !hasAgent) {
        throw new WireError("server", "Choose an agent", {
          code: "global_leader_required",
          params: { agentId: "vibe" },
        });
      }
      if (address.includes("global-home-pick") && !hasAgent) {
        throw new WireError("server", "Choose an agent", {
          code: "global_leader_required",
        });
      }
      if (address.includes("global-home-wait")) {
        await new Promise<void>((resolve) => {
          finishHome = resolve;
        });
      }
      const of = info("global-ada", "home-ada", "Ada", freeAbilities, "free");
      chats.update((all) => [...all, summary(of, freeMembers)]);
      made.update((all) => ({
        ...all,
        [of.id]: sections(
          of,
          freeMembers,
          address.includes("global-home-empty")
            ? []
            : [message(of.id, 1, "agent", "ada", "Across all projects.")],
        ),
      }));
      globalLeader.set({ conversationId: of.id, agentId: "ada" });
      sync();
      return { globalLeader: globalLeader() };
    }
    if (
      target === "conversations" &&
      (action === "switchGlobalLeader" || action === "switchProjectAgent")
    ) {
      const id = String(args.conversationId);
      const agentId = String(args.agentId);
      const current = made()[id] ?? expectPresent(pages[id]);
      const next = {
        ...current.info,
        stewardId: agentId,
        leaderId: agentId,
        ...(action === "switchProjectAgent" ? { directAgentId: agentId } : {}),
      };
      const members = [member(agentId)];
      chats.update((all) =>
        all.map((chat) => (chat.id === id ? summary(next, members) : chat)),
      );
      made.update((all) => ({
        ...all,
        [id]: { ...current, info: next, members },
      }));
      if (action === "switchProjectAgent") {
        sync();
        return { conversation: summary(next, members) };
      }
      globalLeader.set({ conversationId: id, agentId });
      sync();
      return { globalLeader: globalLeader() };
    }
    if (target === "conversations" && action === "resetContext") {
      // Without the scope agreed to, the host names what the clear would reach.
      if (args.scope !== "project") {
        throw new WireError("server", "Confirm the scope first", {
          code: "shared_context_confirm",
          params: {
            conversations:
              args.conversationId === "topic-legacy"
                ? "topic-legacy"
                : "main-site,topic-site",
          },
        });
      }
      // "reset-busy": an agent of the chat is at work in another topic of the project.
      if (address.includes("reset-busy")) {
        throw new WireError(
          "server",
          "the agent is working in a chat of this project; stop it before clearing the context",
          { code: "busy", params: { conversationId: "main-site" } },
        );
      }
      return { cleared: 2, conversations: ["main-site", "topic-site"] };
    }
    if (target === "collaboration" && action === "cancel") {
      // Only a request that has not ended can be taken back.
      const one = requests().find((entry) => entry.id === args.requestId);
      if (!one || (one.status !== "queued" && one.status !== "working")) {
        throw new WireError("server", "This request has ended", {
          code: "request_finished",
          params: { requestId: String(args.requestId) },
        });
      }
      const now = Date.now();
      const taken = {
        ...one,
        status: "cancelled" as const,
        detail: "cancelled from the project's page",
        updatedAt: now,
      };
      requests.update((all) =>
        all.map((entry) => (entry.id === one.id ? taken : entry)),
      );
      sync();
      return { request: taken };
    }
    if (target === "conversations" && action === "commands") {
      return { commands: [], status: "ok" };
    }
    return {};
  }
  host.call = scriptedCall(replyToHost);
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const noop = () => {};
  const skin = signal(props.skin);
  const fonts = signal({ interface: "", mono: "" });
  const tree = () => (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Screen.Provider value={layout}>
          <Workspace
            layout={layout()}
            theme="light"
            onTheme={noop}
            paletteId="default"
            onPalette={noop}
            chatWidth="wide"
            onChatWidth={noop}
            chatRail={false}
            onChatRail={noop}
            onFonts={noop}
          />
        </Screen.Provider>
      </View>
      <If when={address.includes("quota-log")}>
        <Text>{`refreshes:${calls().filter((call) => call.startsWith("call:subscription.refresh")).length}`}</Text>
      </If>
      <If when={!withUsage}>
        <If when={market}>
          <Button
            label="Toggle chart operation"
            onPress={() => {
              marketCharts = !marketCharts;
              sync();
            }}
          />
        </If>
        <If when={panel}>
          <Button
            label="Reassign release"
            onPress={() => {
              work.update((all) =>
                all.map((t) =>
                  t.id === "deploy"
                    ? {
                        ...t,
                        assigneeAgentId: "runtime:cursor",
                        runStatus: null,
                      }
                    : t,
                ),
              );
              sync();
            }}
          />
          <Button
            label="Complete release"
            onPress={() => {
              work.update((all) =>
                all.map((t) =>
                  t.id === "deploy"
                    ? {
                        ...t,
                        status: "done" as const,
                        runStatus: "completed" as const,
                      }
                    : t,
                ),
              );
              sync();
            }}
          />
        </If>
        <Button
          label="Elsewhere: api main"
          onPress={() => {
            makeChat("new-main", "api", "api main", true);
          }}
        />
        <If when={recent}>
          <Button
            label="Progress on B"
            onPress={() => {
              work.update((all) =>
                all.map((t) =>
                  t.id === "duo"
                    ? {
                        ...t,
                        comments: 1,
                        lastActivityAt: now + 2000,
                        updatedAt: now + 2000,
                      }
                    : t,
                ),
              );
              sync();
            }}
          />
          <Button
            label="Refresh metadata"
            onPress={() => {
              projects.update((all) =>
                [...all]
                  .reverse()
                  .map((p) => ({ ...p, updatedAt: now + 3000 })),
              );
              chats.update((all) =>
                all.map((c) =>
                  c.id === "main-site" ? { ...c, updatedAt: now + 3000 } : c,
                ),
              );
              sync();
            }}
          />
        </If>
        <If when={address.includes("global-home-wait")}>
          <Button label="Finish global chat" onPress={() => finishHome?.()} />
        </If>
        <Text>{`at:${url()}`}</Text>
        <Text>{calls().join("\n")}</Text>
        <Text>{`topics:${madeTopics().join(",")}`}</Text>
        <If
          when={address.includes("two-empty") ? made()["new-main"] : undefined}
        >
          {(chat) => <Text>{`created:${chat().info.projectId}`}</Text>}
        </If>
      </If>
    </Host.Provider>
  );
  // The skin storage names (`yuki.appearance.palette`), as the app wears it. The default is what
  // the app reads without a provider of its own. The tree is made where it is put: a provider is
  // found through the place its children were made in.
  return skin() === "default" &&
    colorScheme() === "light" &&
    !withUsage &&
    !panel ? (
    tree()
  ) : (
    <Palette.Provider value={() => palette(colorScheme(), skin())}>
      <Fonts.Provider value={fonts}>{tree()}</Fonts.Provider>
    </Palette.Provider>
  );
}

void Storage.getItem("yuki.appearance.palette")
  .catch(() => null)
  .then((raw) => mount(() => <Fixture skin={storedPalette(raw)} />));
