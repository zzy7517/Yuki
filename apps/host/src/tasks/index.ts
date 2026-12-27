/*
 * `tasks` is eager, the whole board as one list; every task is a target of its own (`tasks.<id>`)
 * with its detail and its activity, made when the task is and taken away when it is deleted. What
 * the actions do is the board's (`board.ts`), what runs a task is the runner's (`runner.ts`), and
 * the wire modules own client actions. This module connects them and manages their lifetime.
 *
 * The board registers with this host's wire. Task descriptions use the task attachment
 * methods. Follow-ups use the execution conversation, with the same task as file owner.
 * The host checks repositories with git in a child process and decides each task's workspace mode
 * (`worktree` for Git repositories, `local` for non-Git directories); callers cannot override it.
 * The executor's tools are served over MCP (`tools.ts`) when a task's session is opened.
 * And a host may keep runs off (`runs: false`), for a test of the board alone. Yuki's own is
 * `projectId` on `create`: a task made from a project's page works in that project with no
 * conversation above it, and `create` says where it works as it does for a conversation's.
 */
import { TASK_RESULT_SQL } from "../conversations/message-queries";
import { BugReviews, reviewTool } from "./bug-review";
import { reviewResolver, workerRuntime } from "./worker-runtime";
import type { HostInfo, HostRuntimesReader } from "./discovery";
import type { RuntimeBindings } from "../runtime-bindings";
import type {
  MemberStatus,
  TaskActivityView,
  TaskDispatchTier,
  TaskDispatchTiersByHost,
  TaskDispatchTiersConfig,
  TaskWorkspaceMode,
  LayerMountSlots,
  WorkspaceSessionInfo,
} from "@yuki/client-contracts";
import {
  configuredTiers,
  defaultBugReviewerForMachine,
  dispatchTiersForMachine,
  isExecutingRunStatus,
  TASK_DISPATCH_TIERS,
  TASK_OUTPUT_EVENT,
  taskMessageMeta,
} from "@yuki/client-contracts";
import {
  DepsTidy,
  depsRoot,
  inspectWorktree,
  worktreeInventory,
  removeDeadWorktree,
  takeAwayWorktree,
  unmountLayer,
} from "@yuki/reposcan";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { ASK_MS, runGit } from "../git";
import { messageOf } from "../store";
import { type Agents, type AgentSnapshot } from "../agents";
import { onThisHost } from "../agent-files";
import { DRAFT_ATTACHMENT_TTL } from "../attachments";
import type { Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import type { HostSchedules } from "../schedules";
import type { Engine } from "../conversations/engine";
import { describeConversation } from "../conversations/scope";
import type { ConversationDrafts } from "../conversations/drafts";
import { TaskChats } from "./chats";
import { jsonObject } from "../json-columns";
import {
  type CompletionCandidate,
  deliverCompletion,
  selectCompletionDelivery,
} from "./report";
import type { ConversationRecord, Conversations } from "../conversations/store";
import type { ConversationSchedule } from "../conversations/execution";
import type { MachineOf } from "../machine-work";
import type { MachineRecord } from "../machines";
import type { Wire } from "../pipe/wire-service";
import {
  agentOtherMachine,
  machineCheckoutMissing,
  type DirectoryRecord,
  type ProjectRecord,
  type Projects,
} from "../projects";
import type { Sessions, TaskToolServer } from "../sessions";
import type { LocalDaemon } from "../local-daemon";
import type { Settings } from "../settings";
import { branchPrefix } from "./branch-name";
import type { SshHosts } from "../ssh/hosts";
import type { Store } from "../store";
import type { PriceCatalog } from "../usage/pricing";
import { MutationDedup } from "../relay/devices";
import { publish, Refusal } from "../wire";
import {
  computeTaskUsage,
  computeTaskUsageBrief,
  taskAncestorIds,
} from "./usage";
import { TaskBoard, type NewTaskInput } from "./board";
import {
  boardSettings,
  createTasksDirectly,
  dispatchPrompt,
  dispatchTiers,
  dispatchTiersByHost,
  saveBoardSettings,
  TaskArchiver,
} from "./archiver";
import { resolveAssignee } from "./assignee";
import { TaskDrafts } from "./drafts";
import { serveMcpTools, type HostTool } from "@botiverse/oar/mcp";
import {
  type ConversationToolDeps,
  conversationTools,
} from "./conversation-tools";
import { LeaderRoundBudget } from "./leader-round-budget";
import { SessionToolServers } from "./session-tools";
import { leaderRole } from "./standing";
import { TaskProposals } from "./proposals";
import { anyRuleOn, WorkspaceCleanup, type WorkspaceMachine } from "./cleanup";
import { TaskBrowsers, type TaskBrowsersDeps } from "./browser";
import {
  TaskWorkspace,
  type BoundCheckout,
  type Owner,
} from "./task-workspace";
import { TaskTerminals } from "./terminal";
import { serveBrowserMcpTools } from "../mcp/browser";
import { serveComputerMcpTools } from "../mcp/computer";
import type { ComputerUse } from "../computer";
import { attachSshBrowserNodes } from "../ssh/browsers";
import { TaskInbox } from "./inbox";
import { TaskQuestions } from "./questions";
import { FINISHED_SQL } from "./status";
import { executorOf, type TaskRecord, TaskStore } from "./store";
import { TaskRunStore } from "./runs";
import { TaskSchedule } from "./schedule";
import { TaskRunner } from "./runner";
import { TaskOutputTracker } from "./output";
import type { RunSessions } from "./conversation";
import { gitHere } from "./workspace";
import { taskTools, TOOLS_SERVER } from "./tools";
import {
  resolveConversationTurnChainDepth,
  resolveTaskTurnOrchestration,
  WorkerMessageGuard,
} from "./worker-messages";
import type { LeaderFactsDelta } from "./leader-facts-delta";
import { type LeaderReportBatchConfig } from "./leader-report-batcher";

import { LeaderDelivery } from "./leader-delivery";

import { registerTaskOps } from "./task-wire";
import { registerInboxOps } from "./inbox-wire";
import { registerWorkspaceOps } from "./workspace-wire";
/** The git program the host runs, where nothing says otherwise. */
const GIT = "git";

/**
 * Whether a directory is inside a git work tree. A directory that is not there, or cannot be
 * entered, is not in one. Anything else the
 * machine says of the path (a disk that cannot be read, a mount that does not answer) says
 * nothing either way, and is said as a machine that cannot be asked is: a task made there works
 * in a worktree, and a run says what is wrong, never in the directory itself on not knowing. A
 * machine that cannot be asked (no git, no answer in time) says so; a git that says no is a
 * directory that is not in one. Git is asked in the environment every git here is given
 * (`@yuki/reposcan`'s `gitEnv`), for the host's own may name another repository (`GIT_DIR`),
 * which every directory would then seem to be in.
 */
async function isRepository(path: string, git = GIT): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "EACCES" ||
      code === "EPERM"
    )
      return false;
    throw new Error("the machine did not answer", { cause: error });
  }
  try {
    await runGit(git, ["rev-parse", "--is-inside-work-tree"], path, ASK_MS);
  } catch (error) {
    // A code that is not a number is a process that did not start (there is no git) or one that
    // was killed (the time ran out). A number is git's own answer, and it is no.
    const code = (error as { code?: unknown }).code;
    if (typeof code !== "number") throw new Error("the machine did not answer");
    return false;
  }
  return true;
}

interface TaskServices {
  schedules: HostSchedules;
  collaboration: NonNullable<ConversationToolDeps["collab"]>;
  showChat(id: string): () => void;
}

export interface TasksDeps {
  bindings: RuntimeBindings;
  hostRuntimes: HostRuntimesReader;
  engine: Engine;
  store: Store;
  wire: Wire;
  agents: Agents;
  /** The files a comment carries (`attachments.ts`): claimed by the board, told by the runner. */
  attachments: Attachments;
  /** Persistent artifacts store, projected into `BoardTaskDetail.artifacts` and exposed via MCP tools. */
  artifacts?: Artifacts | undefined;
  /** Push binary/image artifact bytes to an SSH remote machine's cache directory. */
  pushArtifactToRemote?:
    | ((
        machineId: string,
        cacheFilename: string,
        bytes: Buffer,
      ) => Promise<string | undefined>)
    | undefined;
  /** Notify conversation subscribers when a reply gains `data.artifacts`. */
  conversationChanged?: ((conversationId: string) => void) | undefined;
  projects: Pick<
    Projects,
    | "get"
    | "require"
    | "list"
    | "directory"
    | "legacyDirectories"
    | "resolveGitWorkspaces"
    | "touchMachineUsed"
    | "checkoutsOnMachine"
  >;
  conversations: Pick<Conversations, "get" | "participants" | "taskChatId">;
  /** The drafts an agent proposes, and what becomes of them (`drafts.ts`). */
  drafts: TaskDrafts;
  /**
   * The reply row an agent of a conversation is writing now, by agent and conversation: what a
   * proposal made from that chat hangs its row on, so the card is drawn in the turn that asked for
   * it (`TaskDraftData.turnMessageId`). Left out, the row stands on its own.
   */
  turnOf?:
    | ((agentId: string, conversationId: string) => string | undefined)
    | undefined;
  /** Optional host-plugin session tools (e.g. SQLite memory log plugin) merged into the session server. */
  sessionTools?: (context: {
    agentId: string;
    conversationId: string | null | (() => string | null);
    projectId?: string;
    taskId?: string;
  }) => { tools: readonly HostTool[]; instructions?: string };
  /** Resolve an authorized memory-log session pointer for a task's execution conversation without coupling `Tasks` to plugin key conventions. */
  executionMemorySession?: (
    context: {
      agentId: string;
      conversationId: string | null | (() => string | null);
      projectId?: string;
      taskId?: string;
    },
    detail: {
      projectId?: string | null | undefined;
      archivedAt?: number | null | undefined;
      executionConversationId?: string | undefined;
    },
  ) => string | undefined;
  /** The free chat that is the global Leader's door, and the agent it is with; none was chosen. */
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  chatQuestions: Pick<Engine["questions"], "pending" | "answerListed">;
  settings: Settings;
  warn: (message: string) => void;
  /** The git program the board asks whether a directory is in a work tree. */
  git?: string | undefined;
  /** Whether a directory is inside a git work tree; the machine's git is asked unless a test answers. */
  isRepository?: ((path: string) => Promise<boolean>) | undefined;
  /** False leaves the archiver's looks off, at startup and hourly; a change of the settings is then what makes it look. */
  timer?: boolean | undefined;
  /** The time the archiver reads; the machine's unless a test sets it. */
  now?: (() => number) | undefined;
  /** The sessions runs work in: the host's, each owned by its task (`sessions/index.ts`). */
  sessions: RunSessions &
    Pick<
      Sessions,
      | "refusedOf"
      | "forgetTask"
      | "letGoTask"
      | "settleTaskNativeChildren"
      | "takesImages"
      | "probeNativeFile"
      | "onTaskOutput"
      | "isDaemonHosted"
      | "isLocalBrokerOnline"
    >;
  runtimeLabel(id: string, machineId?: string | null): string;
  /** This machine, the primary: where a run of a project on it works. */
  primary: MachineRecord;
  /**
   * The machine a run works on, whoever it is: this one, or an SSH host (`machine-work.ts`). A
   * run asks it where its worktrees are made and what git says of them, and no caller decides
   * which kind of machine it has.
   */
  machineOf: MachineOf;
  /**
   * The SSH hosts, whose projects tasks work in too: asked whether a project's host is linked,
   * and how the machine a run works on stands. Left out, a task works on this machine alone.
   */
  ssh?:
    | Pick<
        SshHosts,
        | "byMachine"
        | "machineView"
        | "requireRuntimes"
        | "standing"
        | "onChange"
        | "onStopSession"
        | "worktree"
        | "noteMachine"
        | "probe"
        | "list"
        | "terminal"
        | "program"
        | "watch"
      >
    | undefined;
  /** Optional local SessionBroker client for primary-machine recovery notifications. */
  localDaemon?: Pick<LocalDaemon, "standing" | "onChange"> | undefined;
  /** The host's data directory. */
  dataDir: string;
  /** Where the worktrees and their dependency clones go: `<data dir>/worktrees` unless told otherwise. */
  worktreesDir: string;
  /** Copy the result to a free chat, in the executor’s name. */
  post: (input: {
    conversationId: string;
    agentId: string;
    taskId: string;
    text: string;
    sourceMessageId?: string | undefined;
    sourceRevision?: number | undefined;
  }) => void;
  /** False, and tasks do not run: the board alone, for a test of it. */
  runs?: boolean | undefined;
  /** Shared live pricing catalog so task usage reflects refreshes and custom prices immediately. */
  pricing?: PriceCatalog | undefined;
  /** Unified in-memory conversation drafts store (shared with `product.ts`). */
  conversationDrafts: ConversationDrafts;
  /** Optional embedded browser engine/guardrail overrides (for tests and custom launches). */
  browsers?:
    | Pick<
        TaskBrowsersDeps,
        "limits" | "managedLaunch" | "platform" | "arch" | "createLocalEngine"
      >
    | undefined;
  /** Computer use on this Mac (`computer/index.ts`); absent where the host is not on one. */
  computerUse?: ComputerUse | undefined;
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: LeaderReportBatchConfig | undefined;
  /** Optional Leader facts delta store so `get_task` advances read cursors on full reads. */
  factsDelta?: Pick<LeaderFactsDelta, "markTaskRead"> | undefined;
}

export class Tasks {
  readonly board: TaskBoard;
  readonly #offs: Array<() => void> = [];
  #disposed = false;
  #detaching?: Promise<void>;
  #services: TaskServices | undefined;
  readonly #chats: TaskChats;
  readonly #deps: TasksDeps;
  #dispatchTiers: TaskDispatchTiersConfig;
  #dispatchTiersByHost: TaskDispatchTiersByHost;
  #dispatchPrompt: string;
  readonly #sessionTools = new SessionToolServers(() => ({
    tiers: this.#advertisedTiers(),
    prompt: this.#dispatchPrompt,
  }));
  readonly #isRepository: (path: string) => Promise<boolean>;
  readonly #archiver: TaskArchiver;
  readonly #reviews: BugReviews;
  readonly #resolveReview;
  readonly #runner: TaskRunner;
  readonly #schedule: TaskSchedule;
  readonly #runs: TaskRunStore;
  /** What a proposal becomes: a draft, or, with the setting on, the task itself (`proposals.ts`). */
  readonly #proposals: TaskProposals;
  readonly #questions: TaskQuestions;
  readonly #inbox: TaskInbox;
  get inbox(): TaskInbox {
    return this.#inbox;
  }
  readonly #cleanup: WorkspaceCleanup;
  readonly #workspacePanel: TaskWorkspace;
  /** The interactive terminals of the workspaces, when this machine can open a PTY. */
  readonly #terminals: TaskTerminals;
  /** Embedded browser orchestration & multi-node routing (`browser.ts`). */
  readonly #browsers: TaskBrowsers;
  readonly #offSshBrowsers: (() => void) | undefined;
  get browsers(): TaskBrowsers {
    return this.#browsers;
  }
  /** The files a comment carries, as the board and the runner see them. */
  readonly #attachments: Attachments;
  /** Idempotent deduplication for mutating task RPCs (`clientMutationId`). */
  readonly #dedup: MutationDedup;
  /** Host-level rate and ping-pong loop guardrails for Worker-to-Worker messages. */
  readonly #messageGuard: WorkerMessageGuard;
  /** Coalescing, rate-limiting, busy-Leader deferral, and stale-run filter for Leader reports. */
  readonly #leaderReports: LeaderDelivery;

  #dispatchTiersFor(machineId?: string): TaskDispatchTiersConfig {
    return dispatchTiersForMachine(
      {
        dispatchTiers: this.#dispatchTiers,
        dispatchTiersByHost: this.#dispatchTiersByHost,
      },
      machineId,
    );
  }

  #advertisedTiers(): TaskDispatchTier[] {
    const machines = new Set<string>([this.#deps.primary.id]);
    for (const host of this.#deps.ssh?.list() ?? []) {
      machines.add(host.machineId);
    }
    for (const machineId of Object.keys(this.#dispatchTiersByHost)) {
      machines.add(machineId);
    }
    const union = new Set<TaskDispatchTier>();
    for (const machineId of machines) {
      for (const tier of configuredTiers(this.#dispatchTiersFor(machineId))) {
        union.add(tier);
      }
    }
    return TASK_DISPATCH_TIERS.filter((tier) => union.has(tier));
  }

  #workerRuntime() {
    return workerRuntime(
      this.#deps.bindings,
      this.#deps.agents,
      this.#deps.projects,
      this.#deps.primary.id,
      {
        read: (machineId) => this.#dispatchTiersFor(machineId),
        hostRuntimes: this.#deps.hostRuntimes,
      },
    );
  }

  constructor(deps: TasksDeps) {
    this.#deps = deps;
    this.#dispatchTiers = dispatchTiers(deps.settings);
    this.#dispatchTiersByHost = dispatchTiersByHost(deps.settings);
    this.#dispatchPrompt = dispatchPrompt(deps.settings);
    this.#attachments = deps.attachments;
    this.#dedup = new MutationDedup(deps.store, {
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    this.#dedup.sweep();
    this.#messageGuard = new WorkerMessageGuard(deps.now);
    const git = deps.git ?? GIT;
    this.#isRepository =
      deps.isRepository ?? ((path) => isRepository(path, git));
    const tasks = new TaskStore(deps.store, deps.warn);
    const runs = new TaskRunStore(deps.store);
    this.#runs = runs;
    this.#chats = new TaskChats(
      deps.store,
      tasks,
      deps.engine,
      deps.agents,
      deps.projects,
    );
    const ssh = deps.ssh;
    // A session ended from the SSH host's page stops the run that works in it, as the user stopped it.
    ssh?.onStopSession((sessionId) => this.#runner.sessionEnded(sessionId));
    this.#reviews = new BugReviews(deps.store);
    this.#resolveReview = reviewResolver(
      deps.bindings,
      deps.agents,
      deps.primary.id,
      {
        read: (machineId) => this.#dispatchTiersFor(machineId),
        hostRuntimes: deps.hostRuntimes,
      },
      (machineId) =>
        defaultBugReviewerForMachine(
          boardSettings(deps.settings),
          machineId,
          (agentId) => {
            const agent = deps.agents.get(agentId);
            return agent && !agent.systemRole
              ? (agent.machineId ?? deps.primary.id)
              : undefined;
          },
        ),
    );
    this.board = new TaskBoard({
      reviews: this.#reviews,
      chats: this.#chats,
      store: deps.store,
      usageBrief: (taskId, includeSubtasks) =>
        computeTaskUsageBrief(
          deps.store,
          taskId,
          includeSubtasks,
          deps.pricing,
        ),
      tasks,
      runs,
      conversations: deps.conversations,
      agents: deps.agents,
      attachments: deps.attachments,
      artifacts: deps.artifacts,
      projects: deps.projects,
      primaryMachineId: deps.primary.id,
      // Whoever is to work in a project is to run on the machine it is on (`#executorOn`).
      executorFits: (agentId, projectId) =>
        this.#executorOn(agentId, projectId),
      onCompleted: (task) => this.#onTaskCompleted(task),
      hasOpenQuestion: (taskId) => this.#questions?.waiting(taskId) !== null,
    });
    // The setting is read at each proposal, not when a session opens: turning it on or off is in
    // effect for the next one, and no chat or run has to be opened again (`archiver.ts`).
    this.#proposals = new TaskProposals({
      resolveReview: this.#resolveReview,
      board: this.board,
      drafts: deps.drafts,
      directly: () => createTasksDirectly(deps.settings),
      workspaceFor: (projectId, directoryIds) =>
        this.workspaceFor(projectId, directoryIds),
      machineForAgent: (agentId) => this.#machineForAgent(agentId),
    });
    // The worktrees of every machine, and the rules that take them away (`cleanup.ts`): what was
    // the runner's own cleanup, now on the wire, with the rules the user switches on.
    this.#cleanup = new WorkspaceCleanup({
      machines: () => this.#machines(),
      tasks: () => tasks.list(),
      projects: () => deps.projects.list(),
      directory: (id) => deps.projects.directory(id),
      running: (taskId) => this.#runner.active(taskId),
      // The runner is made below, and asked when a worktree is done being taken: a run it kept
      // waiting for that starts then.
      settled: () => this.#runner.pump(),
      hasChildren: (taskId) => tasks.hasChildren(taskId),
      letGo: (taskId) => deps.sessions.letGoTask(taskId),
      clearWorktree: (...args): boolean => tasks.clearWorktree(...args),
      settings: deps.settings,
      store: deps.store,
      localRoot: deps.worktreesDir,
      warn: deps.warn,
      onChange: () => deps.wire.pushNow("workspaces"),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    // A task's workspace as its chat's panel reads it (`task-workspace.ts`): what git says of
    // the directory its runs work in, asked of the machine that directory is on. Only the
    // comparison choice persists across requests.
    this.#workspacePanel = new TaskWorkspace({
      dataDir: deps.dataDir,
      settings: deps.settings,
      chat: (id) => {
        const chat = deps.conversations.get(id);
        return (
          chat && {
            ...chat,
            members: deps.conversations
              .participants(id)
              .map((one) => one.agentId),
          }
        );
      },
      machineForAgent: (id) => {
        const agent = deps.agents.get(id);
        return agent ? (agent.machineId ?? deps.primary.id) : undefined;
      },
      tasks: () => tasks.list(),
      projects: () => deps.projects.list(),
      machineOf: deps.machineOf,
      primaryId: deps.primary.id,
      warn: deps.warn,
    });
    // The workspaces' interactive terminals (`terminal.ts`): a person's shell in the bound
    // directory, on the machine the binding resolves to. Held whether or not a PTY can be
    // opened; the ops are declared only when one can (`register`).
    this.#terminals = new TaskTerminals({
      wire: deps.wire,
      workspace: this.#workspacePanel,
      ...(deps.ssh === undefined ? {} : { ssh: deps.ssh }),
      primaryId: deps.primary.id,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    this.#browsers = new TaskBrowsers({
      wire: deps.wire,
      workspace: this.#workspacePanel,
      attachments: deps.attachments,
      primary: { id: deps.primary.id, name: deps.primary.name },
      dataDir: deps.dataDir,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.timer === undefined ? {} : { timer: deps.timer }),
      ...(deps.browsers?.limits === undefined
        ? {}
        : { limits: deps.browsers.limits }),
      ...(deps.browsers?.managedLaunch === undefined
        ? {}
        : { managedLaunch: deps.browsers.managedLaunch }),
      ...(deps.browsers?.platform === undefined
        ? {}
        : { platform: deps.browsers.platform }),
      ...(deps.browsers?.arch === undefined
        ? {}
        : { arch: deps.browsers.arch }),
      ...(deps.browsers?.createLocalEngine === undefined
        ? {}
        : { createLocalEngine: deps.browsers.createLocalEngine }),
    });
    this.#offSshBrowsers =
      deps.ssh === undefined
        ? undefined
        : attachSshBrowserNodes(deps.ssh, this.#browsers);
    this.#runner = new TaskRunner({
      branchPrefix: (): string => branchPrefix(deps.settings),
      reviews: this.#reviews,
      store: deps.store,
      dataDir: deps.dataDir,
      chats: this.#chats,
      engine: deps.engine,
      board: this.board,
      tasks,
      // Handed the worktrees' cleanup as it is built: a finished task's worktree is the rules'
      // to take away, not this file's (`runner.ts`).
      cleanup: this.#cleanup,
      runs,
      agents: deps.agents,
      attachments: deps.attachments,
      machine: () => deps.primary,
      machineOf: deps.machineOf,
      projects: deps.projects,
      conversations: deps.conversations,
      sessions: deps.sessions,
      runtimeLabel: deps.runtimeLabel,
      waitingForQuestion: (taskId) => this.#questions.waiting(taskId) !== null,
      isFreeChat: (id) => {
        const source = deps.conversations.get(id);
        if (
          !source ||
          deps.projects.get(source.projectId)?.kind !== "agent_home"
        )
          return false;
        // Global Leader chats receive one completion notice when a task is marked `done`,
        // not a copy on every Worker `finish_task` / follow-up reply.
        return deps.globalLeader?.()?.conversationId !== id;
      },
      alreadyDelivered: (conversationId, taskId) =>
        deps.store.value(
          `SELECT 1 FROM message WHERE conversation_id = ? AND ${TASK_RESULT_SQL} LIMIT 1`,
          conversationId,
          taskId,
        ) !== undefined,
      post: deps.post,
      warn: deps.warn,
      reactToResults: () => boardSettings(deps.settings).reactToResults,
      ...(ssh === undefined
        ? {}
        : {
            ssh: {
              machineOf: (machineId) => {
                const record = ssh.byMachine(machineId);
                return record === undefined
                  ? undefined
                  : ssh.machineView(record);
              },
              standing: (machineId) => ssh.standing(machineId),
              onChange: (handler) => ssh.onChange(handler),
              note: (machineId, line) => ssh.noteMachine(machineId, line),
            },
          }),
      ...(deps.localDaemon === undefined
        ? {}
        : (() => {
            const daemon = deps.localDaemon;
            return {
              localDaemon: {
                standing: () => daemon.standing(),
                onChange: (handler: () => void) => daemon.onChange(handler),
              },
            };
          })()),
    });
    this.#schedule = new TaskSchedule(
      deps.engine,
      this.board,
      this.#reviews,
      this.#runs,
      this.#runner,
    );
    this.#inbox = new TaskInbox(deps.store, deps.now, () =>
      deps.wire.pushNow("inbox"),
    );
    this.#leaderReports = new LeaderDelivery(deps, this.board, this.#runs, () =>
      deps.wire.pushNow("inbox"),
    );
    // The questions tasks ask their user (`questions.ts`): the table, the rules that keep one
    // waiting, and what a page reads.
    this.#questions = new TaskQuestions({
      store: deps.store,
      board: this.board,
      runner: this.#runner,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      onChange: (taskId) => {
        if (taskId !== undefined)
          this.#inbox.syncTask(taskId, this.board, this.#questions);
        deps.wire.pushNow("inbox");
      },
    });
    // A computer use approval in a task's session is one of these questions: the board is what
    // carries its answer, and what says when the run that asked was stopped.
    deps.computerUse?.approvals.attachTasks({
      questions: this.#questions,
      workingRun: (taskId) => this.#runner.workingRunOf(taskId)?.id,
      runStatus: (runId) => this.#runs.get(runId)?.status,
    });
    this.#offs.push(deps.drafts.listen((event) => this.#inbox.draft(event)));
    this.#archiver = new TaskArchiver({
      board: this.board,
      questions: this.#questions,
      // The dependencies kept for the tasks after this one, taken away by the same hourly look.
      keptDeps: new DepsTidy({
        root: depsRoot(deps.worktreesDir),
        warn: deps.warn,
      }),
      settings: deps.settings,
      ...(deps.timer === undefined ? {} : { timer: deps.timer }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      warn: deps.warn,
    });
  }

  /** Resolve a task or conversation workspace binding for artifact export or inspection. */
  workspaceWhere(owner: Owner, directoryId?: string): Promise<BoundCheckout> {
    return this.#workspacePanel.where(owner, directoryId);
  }

  /**
   * Where a task works when its call did not say: a worktree when every one of its projects is a
   * git repository, the directories themselves as soon as one is not. A machine that cannot be
   * asked does not keep a task from being made: the worktree is chosen, and a run would say what
   * is wrong.
   *
   * The worktrees themselves are made by a run, when one starts, one a project.
   */
  async workspaceFor(
    projectId: string,
    directoryIds: readonly string[],
  ): Promise<TaskWorkspaceMode> {
    const project = this.#deps.projects.get(projectId);
    if (project === undefined)
      throw new Error("a project this task works in is gone");
    if (directoryIds.length === 0)
      throw new Error(
        `${project.name} works in no directory: add one to the project before working in it`,
      );
    for (const id of directoryIds) {
      const directory = this.#deps.projects.directory(id);
      if (directory === undefined)
        throw new Error("a directory this task works in is gone");
      if ((await this.workspaceIn(project, directory)) === "local")
        return "local";
    }
    return "worktree";
  }

  /** Execution machine for an agent name or id; undefined when the agent is unknown. */
  #machineForAgent(agentId: string | undefined): string | undefined {
    const resolved = resolveAssignee(agentId, this.#deps.agents);
    if (resolved === undefined) return undefined;
    return this.#deps.agents.get(resolved)?.machineId ?? this.#deps.primary.id;
  }

  /**
   * Whether a machine is this host's own (`agent-files.ts`): where a project's files are read,
   * where its worktrees are made, and the one machine that is there for as long as this host is.
   */
  #onThisHost(machineId: string | null | undefined): boolean {
    return onThisHost(this.#deps.primary.id, machineId);
  }

  /**
   * A project on an SSH host needs its host linked (`machine_offline`): the worktree of its
   * tasks is made there, and their sessions run there.
   */
  #onThisMachine(
    project: ProjectRecord | undefined,
    targetMachineId?: string | null,
  ): void {
    const machineId = targetMachineId ?? project?.machineId ?? null;
    if (machineId !== null && !this.#onThisHost(machineId))
      this.#deps.ssh?.requireRuntimes(machineId);
  }

  /**
   * Whoever is to work in a project is to run on the machine it is on
   * (`agent_other_machine`), and the project's SSH host, if it is one's, is to be linked
   * (`machine_offline`). Asked as a task is made, before anything is written.
   */
  #executorOn(
    agentId: string,
    projectId: string,
    targetMachineId?: string,
  ): void {
    this.#agentOn(agentId, projectId, targetMachineId);
    const agentMachine =
      this.#deps.agents.get(agentId)?.machineId ?? this.#deps.primary.id;
    const project = this.#deps.projects.get(projectId);
    this.#onThisMachine(
      project,
      project?.mode === "git"
        ? (targetMachineId ?? agentMachine)
        : project?.machineId,
    );
  }

  /** Whether the agent runs on the project's machine (`agent_other_machine`); nothing is said of a project or an agent that is not there, which the board speaks of. */
  #agentOn(
    agentId: string,
    projectId: string | null,
    targetMachineId?: string,
  ): void {
    const project =
      projectId === null ? undefined : this.#deps.projects.get(projectId);
    const agent = this.#deps.agents.get(agentId);
    if (project === undefined || agent === undefined) return;
    const machineId = agent.machineId ?? this.#deps.primary.id;
    if (project.mode === "git") {
      if (targetMachineId !== undefined && machineId !== targetMachineId) {
        throw agentOtherMachine(agent, targetMachineId);
      }
      if (
        this.#deps.projects.checkoutsOnMachine(project.id, machineId).length ===
        0
      ) {
        throw machineCheckoutMissing(
          project,
          machineId,
          project.repos.map((one) => one.id),
        );
      }
      return;
    }
    if (machineId !== project.machineId)
      throw agentOtherMachine(agent, machineId);
  }

  /**
   * Every executor of a batch runs on the project's machine: asked of the page's call before
   * the project's host is (so an agent of another machine's is refused as that, whatever stands).
   */
  #executorsOn(
    tasks: readonly NewTaskInput[],
    projectId: string,
    targetMachineId?: string,
  ): void {
    for (const entry of tasks) {
      const agentId = resolveAssignee(entry.assignee, this.#deps.agents);
      if (agentId === undefined) continue;
      this.#agentOn(agentId, projectId, targetMachineId);
    }
  }

  /**
   * The same for a project, as a task made from a project's page needs: on an SSH host, the
   * machine's own git is asked, through its remote program.
   */
  async workspaceIn(
    _project: ProjectRecord,
    directory: DirectoryRecord,
  ): Promise<TaskWorkspaceMode> {
    let git: boolean | undefined;
    try {
      git =
        this.#onThisHost(directory.machineId) || this.#deps.ssh === undefined
          ? await this.#isRepository(directory.path)
          : (await this.#deps.ssh.probe(directory.machineId, directory.path))
              .repository;
    } catch {
      git = undefined;
    }
    return git === false ? "local" : "worktree";
  }

  /**
   * The machines the worktrees are on, as the cleanup asks of them: this one, whose git is asked
   * here in a child process, and every SSH host, whose git its remote program asks by the same
   * rules (`apps/remote`). A host that is not linked says so, and nothing is asked of it.
   */
  #machines(): WorkspaceMachine[] {
    const git = gitHere(this.#deps.git ?? GIT);
    const root = this.#deps.worktreesDir;
    const out: WorkspaceMachine[] = [
      {
        id: this.#deps.primary.id,
        name: this.#deps.primary.name,
        online: true,
        inspect: (input) =>
          inspectWorktree(git, {
            path: input.path,
            ...(input.projectPath === undefined
              ? {}
              : { projectPath: input.projectPath }),
            ...(input.base === undefined ? {} : { base: input.base }),
          }),
        leftovers: async (claimed) => worktreeInventory(root, claimed),
        take: (input) =>
          takeAwayWorktree(git, {
            path: input.path,
            ...(input.projectPath === undefined
              ? {}
              : { projectPath: input.projectPath }),
            ...(input.branch == null ? {} : { branch: input.branch }),
            ...(input.base == null ? {} : { base: input.base }),
            ...(input.discardChanges === true ? { discardChanges: true } : {}),
            ...(input.deleteBranch === true ? { deleteBranch: true } : {}),
          }),
        // Asked of git again here, as the remote program asks on its own machine: nothing git can
        // speak of goes as plain files, whatever a moment ago said of it.
        removeDead: async (path) => {
          const read = await inspectWorktree(git, { path });
          if (read.state !== "unreadable")
            throw new Error(
              read.state === "missing"
                ? "there is no such directory"
                : "git reads this worktree: it is not removed as plain files",
            );
          await removeDeadWorktree(root, path);
        },
        unmountLayer: (path) => unmountLayer(path, root),
      },
    ];
    const ssh = this.#deps.ssh;
    if (ssh === undefined) return out;
    for (const record of ssh.list()) {
      const view = ssh.machineView(record);
      const id = view.id;
      out.push({
        id,
        name: view.name,
        online: view.status === "online",
        inspect: async (input) =>
          await ssh.worktree(id, "worktree.inspect", {
            path: input.path,
            ...(input.projectPath === undefined
              ? {}
              : { projectPath: input.projectPath }),
            ...(input.base === undefined ? {} : { base: input.base }),
          }),
        leftovers: async (claimed) =>
          ssh.worktree(id, "worktree.leftovers", { claimed: [...claimed] }),
        take: async (input) => {
          const answer = await ssh.worktree(id, "worktree.remove", {
            path: input.path,
            ...(input.projectPath === undefined
              ? {}
              : { projectPath: input.projectPath }),
            ...(input.branch == null ? {} : { branch: input.branch }),
            ...(input.base == null ? {} : { base: input.base }),
            ...(input.discardChanges === true ? { discardChanges: true } : {}),
            ...(input.deleteBranch === true ? { deleteBranch: true } : {}),
          });
          // The program's words are the rule's own (`WorktreeTaking`): kept for work not committed,
          // gone, or not there. A worktree it kept is the one way of `kept`.
          if (answer.result === "kept")
            return { result: "kept", why: "uncommitted" };
          if (answer.result === "absent") return { result: "absent" };
          if (answer.result !== "removed")
            throw new Error(`${view.name} did not take ${input.path} away`);
          return {
            result: "removed",
            branch:
              answer.branch === "deleted" || answer.branch === "kept"
                ? answer.branch
                : "none",
          };
        },
        removeDead: async (path) => {
          await ssh.worktree(id, "worktree.removeDead", { path });
        },
        unmountLayer: async (path) => {
          const program = ssh.program(id);
          if (
            program &&
            !program.hello.capabilities.includes("worktree.unmountLayer")
          ) {
            return { outcome: "skipped", reason: "upgrade" };
          }
          return await ssh.worktree(id, "worktree.unmountLayer", { path });
        },
      });
    }
    return out;
  }

  /** Validate a Worker proposal on its target project's machine and return the timeline for its draft. */
  #proposalConversation(
    taskId: string,
    agentId: string,
    targetProjectId?: string,
  ): string {
    const task = this.board.find(taskId);
    if (task === undefined) throw new Error(`no such task: ${taskId}`);
    // A project-page task has no source chat. A task dispatched from the home
    // Leader or another project must not delegate into its source's workspace.
    const source = task.conversationId
      ? this.#deps.conversations.get(task.conversationId)
      : undefined;
    const conversationId =
      source && !source.archived && source.projectId === task.projectId
        ? source.id
        : this.#deps.engine.conversations.taskChatId(taskId);
    if (!conversationId)
      throw new Error("This task has no conversation to hold a proposal.");
    resolveAssignee(agentId, this.#deps.agents);
    const agent = this.#deps.agents.get(agentId);
    if (!agent || agent.systemRole !== null)
      throw new Error("Choose an ordinary agent.");
    const { projectId, machineId } = this.board.whereTheyWork({
      parent: taskId,
      machineId: agent.machineId ?? this.#deps.primary.id,
      conversationId,
      ...(targetProjectId === undefined ? {} : { projectId: targetProjectId }),
    });
    this.#executorOn(agentId, projectId, machineId);
    return conversationId;
  }

  waitingOnUser(
    taskIds: readonly string[],
    now?: number,
  ): Map<string, { kind: string; detail: string }[]> {
    return this.#inbox.waitingOnUser(taskIds, now);
  }

  /**
   * The line the global Leader is told each turn of where the tasks stand (`ADR-0004`,
   * `standing.ts`): counts of the open tasks of every project, whoever made them and whichever
   * chat they came from, and what the person's inbox says waits on them. Counts only, so no
   * turn carries the tasks themselves: `list_tasks` lists them. An open count is not a count of
   * what needs the person; the inbox's is, and the two are said apart.
   */
  overview(now: number = this.#deps.now?.() ?? Date.now()): string {
    const store = this.#deps.store;
    const open = new Map<
      string,
      { status: string; run: string; n: number }[]
    >();
    for (const row of store.all<{
      project_id: string | null;
      status: string;
      run_status: string | null;
      n: number;
    }>(
      `SELECT t.project_id, t.status,
              (SELECT r.status FROM task_run r
                WHERE r.task_id = t.id AND r.agent_id IS NULL
                ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS run_status,
              COUNT(*) AS n
         FROM task t
        WHERE t.archived_at IS NULL AND t.status NOT IN (${FINISHED_SQL})
        GROUP BY t.project_id, t.status, run_status`,
    )) {
      const list = open.get(row.project_id ?? "") ?? [];
      list.push({
        status: row.status,
        run: row.run_status ?? "",
        n: Number(row.n),
      });
      open.set(row.project_id ?? "", list);
    }
    const inbox = new Map<string, Map<string, number>>();
    const addInbox = (
      projectId: string | null,
      kind: string,
      n: number,
    ): void => {
      const kinds = inbox.get(projectId ?? "") ?? new Map<string, number>();
      kinds.set(kind, (kinds.get(kind) ?? 0) + n);
      inbox.set(projectId ?? "", kinds);
    };
    const live =
      "i.archived = 0 AND (i.snooze_until IS NULL OR i.snooze_until <= ?)";
    for (const row of store.all<{
      project_id: string | null;
      kind: string;
      n: number;
    }>(
      `SELECT t.project_id, i.kind, COUNT(*) AS n
         FROM inbox_item i JOIN task t ON t.id = i.task_id
        WHERE ${live} AND i.kind IN ('question', 'review', 'blocked', 'failed')
        GROUP BY t.project_id, i.kind`,
      now,
    ))
      addInbox(row.project_id, row.kind, Number(row.n));
    for (const row of store.all<{
      project_id: string | null;
      kind: string;
      n: number;
    }>(
      `SELECT c.project_id, i.kind, COUNT(*) AS n
         FROM inbox_item i JOIN conversation c ON c.id = i.conversation_id
        WHERE ${live} AND i.kind IN ('draft', 'schedule') AND i.task_id IS NULL AND c.deleted_at IS NULL
        GROUP BY c.project_id, i.kind`,
      now,
    ))
      addInbox(row.project_id, row.kind, Number(row.n));

    const sum = (
      rows: { status: string; run: string; n: number }[],
      keep: (one: { status: string; run: string }) => boolean,
    ): number =>
      rows.filter((one) => keep(one)).reduce((total, one) => total + one.n, 0);
    /** One project's counts, as a clause. */
    const clause = (projectId: string): string => {
      const rows = open.get(projectId) ?? [];
      const inboxRows = [
        ...(inbox.get(projectId) ?? new Map<string, number>()),
      ];
      const total = rows.reduce((total, one) => total + one.n, 0);
      const byStatus = (status: string): number =>
        sum(rows, (one) => one.status === status);
      const running = sum(
        rows,
        (one) => one.run === "running" || one.run === "starting",
      );
      const queued = sum(rows, (one) => one.run === "queued");
      const failed = sum(
        rows,
        (one) => one.run === "failed" || one.run === "interrupted",
      );
      const statusParts = (
        [
          ["in_progress", "in progress"],
          ["in_review", "in review"],
          ["later", "later"],
          ["blocked", "blocked"],
          ["todo", "to do"],
          ["backlog", "backlog"],
        ] as const
      )
        .map(([status, label]) => {
          const n = byStatus(status);
          return n === 0 ? "" : `${label} ${n}`;
        })
        .filter((part) => part !== "");
      const runParts = (
        [
          [running, "runs under way"],
          [queued, "queued"],
          [failed, "last run failed or interrupted"],
        ] as const
      )
        .map(([n, label]) => (n === 0 ? "" : `${label} ${n}`))
        .filter((part) => part !== "");
      // What the person's inbox rows of a kind are called: one, and more than one.
      const inboxSaid = [
        ["question", "question", "questions"],
        ["draft", "draft to confirm", "drafts to confirm"],
        ["schedule", "scheduled report", "scheduled reports"],
        ["review", "awaiting acceptance", "awaiting acceptance"],
        ["blocked", "blocked", "blocked"],
        ["failed", "failed run to decide about", "failed runs to decide about"],
      ]
        .map(([kind, one, many]) => {
          const n = inboxRows.find(([it]) => it === kind)?.[1] ?? 0;
          return n === 0 ? "" : `${n} ${n === 1 ? one : many}`;
        })
        .filter((part) => part !== "");
      if (total === 0 && inboxSaid.length === 0) return "";
      const parts: string[] = [];
      if (total > 0) {
        parts.push(
          statusParts.length > 0
            ? `${total} open: ${statusParts.join(", ")}`
            : `${total} open`,
        );
      }
      if (runParts.length > 0) parts.push(runParts.join(", "));
      if (inboxSaid.length > 0)
        parts.push(`in the person's inbox: ${inboxSaid.join(", ")}`);
      return parts.join("; ");
    };
    const projects = this.#deps.projects
      .list()
      .filter((one) => one.kind === "project" && !one.archived);
    const lines = projects
      .map((one) => ({ one, said: clause(one.id) }))
      .filter((row) => row.said !== "");
    const elsewhere = [...open.keys()].filter(
      (id) => !projects.some((one) => one.id === id),
    );
    const loose = elsewhere
      .map((id) => sum(open.get(id) ?? [], () => true))
      .reduce((a, b) => a + b, 0);
    const totals = [...open.values()]
      .flat()
      .reduce((total, one) => total + one.n, 0);
    const running = [...open.values()]
      .flat()
      .filter((one) => one.run === "running" || one.run === "starting")
      .reduce((total, one) => total + one.n, 0);
    const inboxTotal = [...inbox.values()].reduce(
      (total, kinds) =>
        [...kinds.values()].reduce((sum, n) => sum + n, 0) + total,
      0,
    );
    // The door's line is said even where nothing is open: it is also what tells the global
    // Leader, in this turn, that it is one.
    const shown = lines.slice(0, 10);
    const bodyParts = shown.map((row) => `"${row.one.name}": ${row.said}`);
    if (lines.length > shown.length)
      bodyParts.push(
        `and ${lines.length - shown.length} more projects with open tasks`,
      );
    if (loose > 0) bodyParts.push(`${loose} open with no project`);
    const summaryParts: string[] = [];
    if (totals > 0) summaryParts.push(`${totals} open`);
    if (running > 0) summaryParts.push(`${running} running`);
    const inboxSummary =
      inboxTotal > 0
        ? `the person's inbox holds ${inboxTotal} row${inboxTotal === 1 ? "" : "s"} that wait${inboxTotal === 1 ? "s" : ""} on them`
        : "";
    const tail =
      bodyParts.length === 0
        ? inboxSummary === ""
          ? "nothing is open anywhere"
          : `nothing is open anywhere; ${inboxSummary}`
        : [
            summaryParts.length > 0 ? `In all: ${summaryParts.join(", ")}` : "",
            inboxSummary,
          ]
            .filter((part) => part !== "")
            .join("; ");
    return `[projects — you are the global Leader in this chat, and see every project's tasks. ${
      bodyParts.length === 0
        ? tail
        : `${bodyParts.join(" | ")}${tail === "" ? "" : `. ${tail}`}`
    }]`;
  }

  /**
   * Built-in `yuki-browser` MCP server for a non-Leader Worker or ordinary conversation session.
   * Refuses Leader sessions (`scope?.isLeader()` or global Leader door check) and task-workspace
   * isolated free chats (`policy.mcpTools === "none"`).
   */
  serveBrowserTools(
    agentId: string,
    conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      isLeader: () => boolean;
    },
  ): Promise<TaskToolServer | undefined> {
    const conversationIdOf = (): string | null =>
      scope === undefined ? conversationId : scope.chat();
    const isLeader = (): boolean => {
      if (scope?.isLeader() === true) return true;
      const door = this.#deps.globalLeader?.();
      const cid = conversationIdOf();
      return (
        door !== null &&
        door !== undefined &&
        cid !== null &&
        door.conversationId === cid
      );
    };
    if (isLeader()) return Promise.resolve(undefined);
    const currentId = conversationIdOf();
    const conversation =
      currentId === null ? undefined : this.#deps.conversations.get(currentId);
    const policy =
      conversation === undefined
        ? undefined
        : describeConversation(
            conversation,
            this.#deps.projects.get(conversation.projectId),
          );
    if (policy?.mcpTools === "none") return Promise.resolve(undefined);
    if (
      conversation === undefined &&
      (scope?.projectId === undefined || currentId !== null)
    )
      return Promise.resolve(undefined);

    const resolveOwner = (): Owner => {
      const cid = conversationIdOf();
      if (cid === null) {
        throw new Refusal(
          "no_workspace",
          "No active conversation workspace for browser tools",
        );
      }
      const chat = this.#deps.conversations.get(cid);
      if (chat === undefined) {
        throw new Refusal("no_workspace", "The conversation is gone");
      }
      const chatPolicy = describeConversation(
        chat,
        this.#deps.projects.get(chat.projectId),
      );
      if (chatPolicy.mcpTools === "none") {
        throw new Refusal(
          "browser_policy_denied",
          "Browser tools are disabled for this isolated conversation",
        );
      }
      if (chat.taskId !== undefined) return chat.taskId;
      return { conversationId: cid };
    };

    return serveBrowserMcpTools({
      browsers: this.#browsers,
      owner: resolveOwner,
      agentLabel: () => this.#deps.agents.get(agentId)?.name,
      isLeader,
    });
  }

  /**
   * Built-in `yuki-computer` MCP server for a non-Leader Worker or ordinary conversation session
   * on this machine. Refuses what `serveBrowserTools` refuses (Leader, the global Leader's door,
   * an isolated conversation) and, beyond it, a session whose agent is on another machine: the
   * helper is on this one and nowhere else. Served only while the switch is on: the helper is
   * started for a session that may use it (the session waits for its handshake, bounded by the
   * connect time), and the tools are what the handshake says; each tool handler asks again at
   * call time.
   */
  async serveComputerTools(
    agentId: string,
    _conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      isLeader: () => boolean;
      sessionId: string;
      taskId: string | null;
    },
  ): Promise<TaskToolServer | undefined> {
    const computer = this.#deps.computerUse;
    if (computer === undefined || scope === undefined) {
      return undefined;
    }
    const conversationIdOf = (): string | null => scope.chat();
    const isLeader = (): boolean => {
      if (scope.isLeader()) {
        return true;
      }
      const door = this.#deps.globalLeader?.();
      const cid = conversationIdOf();
      return (
        door !== null &&
        door !== undefined &&
        cid !== null &&
        door.conversationId === cid
      );
    };
    if (isLeader()) {
      return undefined;
    }
    const currentId = conversationIdOf();
    const conversation =
      currentId === null ? undefined : this.#deps.conversations.get(currentId);
    const policy =
      conversation === undefined
        ? undefined
        : describeConversation(
            conversation,
            this.#deps.projects.get(conversation.projectId),
          );
    if (policy?.mcpTools === "none") {
      return undefined;
    }
    if (
      conversation === undefined &&
      (scope.projectId === undefined || currentId !== null)
    ) {
      return undefined;
    }
    // The session's machine is the agent's: an agent pinned to any other has its sessions there.
    const local = (): boolean =>
      onThisHost(
        this.#deps.primary.id,
        this.#deps.agents.get(agentId)?.machineId,
      );
    if (!local()) {
      return undefined;
    }
    // Only now is the helper started: a session that came this far is one that would be served,
    // so none is started for a Leader's, an isolated conversation's, or another machine's.
    if (!(await computer.connect()) || !computer.offered()) {
      return undefined;
    }

    const resolveOwner = (): Owner => {
      const cid = conversationIdOf();
      if (cid === null) {
        throw new Refusal(
          "no_workspace",
          "No active conversation for computer use",
        );
      }
      const chat = this.#deps.conversations.get(cid);
      if (chat === undefined) {
        throw new Refusal("no_workspace", "The conversation is gone");
      }
      if (
        describeConversation(chat, this.#deps.projects.get(chat.projectId))
          .mcpTools === "none"
      ) {
        throw new Refusal(
          "computer_policy_denied",
          "Computer use is disabled for this isolated conversation",
        );
      }
      if (chat.taskId !== undefined) {
        return chat.taskId;
      }
      return { conversationId: cid };
    };
    const chatOf = (): string | null => {
      try {
        const owner = resolveOwner();
        return typeof owner === "string"
          ? (this.#deps.conversations.taskChatId(owner) ?? null)
          : owner.conversationId;
      } catch {
        return null;
      }
    };
    // The model's turn under way: a task's run, or the reply a chat is writing.
    /** The owner, or nothing when there is none to operate in now. */
    const ownerOrNull = (): Owner | undefined => {
      try {
        return resolveOwner();
      } catch {
        return undefined;
      }
    };
    const turnId = (): string | undefined => {
      const owner = ownerOrNull();
      if (owner === undefined) {
        return undefined;
      }
      return typeof owner === "string"
        ? this.#runner.workingRunOf(owner)?.id
        : this.#deps.engine.writingIn(owner.conversationId, agentId);
    };
    const session = computer.session(
      {
        sessionId: scope.sessionId,
        agentId,
        conversationId: chatOf() ?? "",
        taskId: scope.taskId,
        clientId:
          scope.taskId === null
            ? `session:${scope.sessionId}`
            : `task:${scope.taskId}:${scope.sessionId}`,
      },
      turnId,
      chatOf,
    );
    const served = await serveComputerMcpTools({
      computer,
      session,
      owner: resolveOwner,
      isLeader,
      local,
    });
    return served;
  }

  /** One OAR server per session. The conversation determines tool scope
   * on both open and reattachment, including private reviewer sessions. */
  serveConversationTools(
    agentId: string,
    conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      request: () => string | null;
    },
  ): Promise<TaskToolServer | undefined> {
    // An instance of an agent's context in a project is served once and reads the chat of the
    // turn under way each time it is asked; a chat's own session is that chat's always.
    const conversationIdOf = (): string | null =>
      scope === undefined ? conversationId : scope.chat();
    const reviewId = conversationId
      ? this.#reviews.owner(conversationId)
      : undefined;
    if (reviewId && conversationId) {
      return serveMcpTools({
        name: TOOLS_SERVER,
        tools: [
          reviewTool((result) =>
            this.#runner.submitBugReview(
              reviewId,
              conversationId,
              agentId,
              result,
            ),
          ),
        ],
      });
    }
    const conversation = this.#deps.conversations.get(conversationIdOf() ?? "");
    const policy =
      conversation === undefined
        ? undefined
        : describeConversation(
            conversation,
            this.#deps.projects.get(conversation.projectId),
          );
    // Task-workspace free chats are isolated from task/coordination MCP tools: they must never
    // steer the running task, create new tasks, or change task status.
    if (policy?.mcpTools === "none") return Promise.resolve(undefined);
    // A turn of a project's context that speaks as no chat (`Engine.speakFor`, a project that has
    // none) is served for the project; a session of no chat and no project has nothing to act for.
    if (
      !conversation &&
      (scope?.projectId === undefined || conversationIdOf() !== null)
    )
      throw new Error("The conversation is gone.");
    const taskId = conversation?.taskId;
    const toolContext = {
      agentId,
      conversationId: scope === undefined ? conversationId : () => scope.chat(),
      ...(scope?.projectId === undefined ? {} : { projectId: scope.projectId }),
      ...(taskId === undefined ? {} : { taskId }),
    };
    const extra = this.#deps.sessionTools?.(toolContext);
    const hasMemoryReadNow = (): boolean =>
      this.#deps
        .sessionTools?.(toolContext)
        ?.tools.some((tool) => tool.name === "memory_read") === true;
    const memoryLogSession = (detail: {
      projectId?: string | null | undefined;
      archivedAt?: number | null | undefined;
      executionConversationId?: string | undefined;
    }): string | undefined => {
      if (!hasMemoryReadNow()) return undefined;
      return this.#deps.executionMemorySession?.(toolContext, detail);
    };
    const shared = {
      workerRuntime: this.#workerRuntime(),
      board: this.board,
      agents: this.#deps.agents,
      projects: this.#deps.projects,
      conversations: this.#deps.conversations,
      timeline: this.#deps.engine.timeline,
      artifacts: this.#deps.artifacts,
      machineOf: this.#deps.machineOf,
      pushArtifactToRemote: this.#deps.pushArtifactToRemote,
      conversationChanged: this.#deps.conversationChanged,
      primary: this.#deps.primary,
      machineName: (machineId: string | null | undefined) =>
        this.#machineName(machineId),
      machineOnline: (machineId: string) =>
        this.#onThisHost(machineId) ||
        this.#deps.ssh?.standing(machineId) === "online",
      runtimeOnly: (id: string) => this.#deps.bindings.has(id),
      hosts: (): HostInfo[] => [
        {
          id: this.#deps.primary.id,
          name: this.#deps.primary.name,
          online: true,
        },
        ...(this.#deps.ssh?.list() ?? []).map((record) => ({
          id: record.machineId,
          name: this.#machineName(record.machineId),
          online: this.#deps.ssh?.standing(record.machineId) === "online",
        })),
      ],
      hostRuntimes: this.#deps.hostRuntimes,
      agentOf: (id: string) => this.#deps.agents.get(id),
      proposals: this.#proposals,
      memoryLogSession,
      ...(this.#deps.globalLeader === undefined
        ? {}
        : { globalLeader: this.#deps.globalLeader }),
    };
    const tools = taskId
      ? taskTools(
          {
            ...shared,
            runner: this.#runner,
            questions: this.#questions,
            messageGuard: this.#messageGuard,
            turnOrchestration: (id, runId) =>
              resolveTaskTurnOrchestration(
                {
                  store: this.#deps.store,
                  timeline: this.#deps.engine.timeline,
                  runs: this.#runs,
                  taskChatId: (tid) => this.#deps.conversations.taskChatId(tid),
                },
                id,
                runId,
              ),
            replyMessageOf: (a, c) => this.#deps.engine.writingIn(c, a),
            deliverToLeader: (input) =>
              this.#leaderReports.enqueue({ ...input, agentId }),
            proposalConversation: (id, agent, projectId) =>
              this.#proposalConversation(id, agent, projectId),
          },
          { agentId, taskId },
        )
      : conversationTools(
          {
            ...shared,
            schedules: this.#requireServices().schedules,
            now: this.#deps.now,
            runner: this.#runner,
            sessionLocator: {
              machineHome: (machineId) =>
                this.#deps.store.value<string | null>(
                  "SELECT home FROM machine WHERE id = ?",
                  machineId,
                ) ?? null,
              sessionOf: (sessionId) => this.#deps.sessions.get(sessionId),
              probeNativeFile: (sessionId) =>
                this.#deps.sessions.probeNativeFile(sessionId),
              tempSessionCount: (id) =>
                Number(
                  this.#deps.store.value(
                    "SELECT COUNT(*) FROM conversation WHERE workspace_task_id = ?",
                    id,
                  ) ?? 0,
                ),
            },
            assigneeFits: (conversationId, agentId, parentId, projectId) =>
              this.#conversationAssigneeFits(
                conversationId,
                agentId,
                parentId,
                projectId,
              ),
            inbox: this.#inbox,
            waitingOnUser: (taskIds) => this.waitingOnUser(taskIds),
            ...(this.#deps.turnOf === undefined
              ? {}
              : { turnOf: this.#deps.turnOf }),
            turnChainDepth: (a, c) =>
              resolveConversationTurnChainDepth(
                {
                  store: this.#deps.store,
                  timeline: this.#deps.engine.timeline,
                  turnOf: this.#deps.turnOf,
                },
                a,
                c,
              ),
            onLeaderReadFullTask: (detail) =>
              this.#leaderReports.onRead(detail),
            collab: this.#requireServices().collaboration,
          },
          {
            agentId,
            conversationId:
              scope === undefined ? (conversationId ?? "") : () => scope.chat(),
            ...(scope?.projectId === undefined
              ? {}
              : { projectId: scope.projectId }),
            request: () => scope?.request() ?? null,
          },
        );
    const isGlobalLeader = (): boolean =>
      leaderRole(
        {
          agentId,
          project: undefined,
          conversationId: conversationIdOf(),
        },
        this.#deps.globalLeader?.() ?? null,
      ) === "global";
    const roundBudget =
      !taskId && isGlobalLeader() && this.#deps.turnOf !== undefined
        ? new LeaderRoundBudget({
            turnId: () => {
              const currentId = conversationIdOf();
              return currentId === null
                ? undefined
                : this.#deps.turnOf?.(agentId, currentId);
            },
            waveSeq: () => {
              const currentId = conversationIdOf();
              return currentId === null
                ? undefined
                : this.#deps.engine.lookupWaveSeq(currentId, agentId);
            },
            isActive: isGlobalLeader,
          })
        : undefined;
    return this.#sessionTools.serve({
      tools,
      extra,
      roundBudget,
      worker: Boolean(taskId),
      artifacts: this.#deps.artifacts !== undefined,
    });
  }

  /** What a machine is called in a sentence: this one, or the SSH host's own name. */
  #machineName(machineId: string | null | undefined): string {
    if (machineId === null || machineId === undefined) return "another machine";
    if (this.#onThisHost(machineId)) return this.#deps.primary.name;
    const record = this.#deps.ssh?.byMachine(machineId);
    if (record === undefined) return machineId;
    return (
      record.label.trim() ||
      this.#deps.ssh?.machineView(record).name ||
      record.host ||
      machineId
    );
  }

  /**
   * Whether an agent a chat hands its work to can do it where the work would be: on the machine of
   * every project the parent (for a subtask) or the conversation works in, which is what the board
   * asks when it makes the task. Any agent will do, not only the ones in the chat; what the board
   * would refuse, this throws now, in its words, before a card or a draft is written.
   */
  #conversationAssigneeFits(
    conversationId: string,
    agentId: string,
    parentId?: string,
    projectId?: string,
  ): void {
    const conversation = this.#deps.conversations.get(conversationId);
    if (conversation === undefined)
      throw new Error(`no such conversation: ${conversationId}`);
    const place = this.board.whereTheyWork({
      conversationId,
      machineId:
        this.#deps.agents.get(agentId)?.machineId ?? this.#deps.primary.id,
      ...(parentId === undefined ? {} : { parent: parentId }),
      ...(projectId === undefined ? {} : { projectId }),
    });
    this.#executorOn(agentId, place.projectId);
  }

  /**
   * Stop starting runs, and let the ones under way end as failures that say the host restarted.
   * Resolves when nothing of the runner is going, or when its grace is over (`TaskRunner.detach`).
   */
  detach(): Promise<void> {
    this.#leaderReports.close();
    return (this.#detaching ??= this.#runner.detach());
  }

  /**
   * The runs starting or going on this machine, which a stop of the host ends (`upgrade/`
   * asks). Runs hosted in an out-of-process daemon (SSH host or local SessionBroker) with an
   * opened `nativeId` survive host restart and do not block upgrades.
   */
  localRuns(): { taskId: string; machineId: string | null }[] {
    return this.#runs
      .open()
      .filter((run) => {
        if (!this.#runner.survivesRestart(run.machineId)) return true;
        // On primary with local SessionBroker, only block during the brief pre-open `starting`
        // window (e.g. worktree creation) before `nativeId` is persisted in the broker.
        const onPrimary =
          run.machineId === null || run.machineId === this.#deps.primary.id;
        if (onPrimary && run.status === "starting") {
          const session =
            run.sessionId === null
              ? undefined
              : this.#deps.sessions.get(run.sessionId);
          return session?.nativeId == null;
        }
        return false;
      })
      .map((run) => ({ taskId: run.taskId, machineId: run.machineId }));
  }

  /**
   * Show the board and answer its actions. What it returns takes both away, and stops the
   * archiver and the runner.
   */
  /** Push updated usage to a task, all its ancestors, and the board. */
  notifyUsage(taskId: string): void {
    const wire = this.#deps.wire;
    for (const id of taskAncestorIds(this.#deps.store, taskId)) {
      wire.push(`tasks.${id}`);
    }
    wire.push("tasks");
  }

  /** Push updated usage to the board and every task target (after catalog refresh or custom price change). */
  notifyAllUsage(): void {
    const wire = this.#deps.wire;
    for (const task of this.board.list({ archived: "include" })) {
      wire.push(`tasks.${task.id}`);
    }
    wire.push("tasks");
  }

  /** Read-only facade of workspace status/diff/file for host plugins (local and SSH). */
  readOnlyWorkspace(): {
    status: (
      taskId: string,
      directoryId?: string,
    ) => ReturnType<TaskWorkspace["status"]>;
    diff: (
      taskId: string,
      path: string,
      directoryId?: string,
      committed?: string,
      from?: string,
    ) => ReturnType<TaskWorkspace["diff"]>;
    diffBatch: TaskWorkspace["diffBatch"];
    file: (
      taskId: string,
      path: string,
      directoryId?: string,
    ) => ReturnType<TaskWorkspace["file"]>;
  } {
    return {
      status: (taskId, directoryId) =>
        this.#workspacePanel.status(taskId, directoryId, false),
      diff: (taskId, path, directoryId, committed, from) =>
        this.#workspacePanel.diff(taskId, path, directoryId, committed, from),
      diffBatch: this.#workspacePanel.diffBatch.bind(this.#workspacePanel),
      file: (taskId, path, directoryId) =>
        this.#workspacePanel.file(taskId, path, directoryId),
    };
  }

  /** Read-only snapshot of workspace cleanup facts for host plugins. */
  workspacesSnapshot(): ReturnType<WorkspaceCleanup["list"]> {
    return this.#cleanup.list();
  }

  /** Push fresh LayerFS slot usage into the `workspaces` target (e.g. after `layerfs.setLimit`). */
  updateLayerSlots(
    machineId: string,
    slots: LayerMountSlots | undefined,
  ): void {
    this.#cleanup.updateLayerSlots(machineId, slots);
  }

  /** Resolve and validate the real working directory and machine for a task temporary session. */
  async workspaceLocation(
    taskId: string,
    directoryId: string | undefined,
    agent: AgentSnapshot,
  ): Promise<{ cwd: string; machineId: string; directoryId: string }> {
    const where = await this.#workspacePanel.where(taskId, directoryId);
    const agentMachineId = agent.machineId ?? this.#deps.primary.id;
    if (agentMachineId !== where.machineId)
      throw agentOtherMachine(agent, where.machineId);
    if (!where.local && this.#deps.ssh?.standing(where.machineId) !== "online")
      throw new Refusal(
        "machine_offline",
        "The machine for this workspace is offline.",
        { machineId: where.machineId },
      );
    return {
      cwd: where.path,
      machineId: where.machineId,
      directoryId: where.directoryId,
    };
  }

  #workspaceSessionView(
    chat: ConversationRecord,
    taskId: string,
  ): WorkspaceSessionInfo {
    const directoryId = chat.directoryIds[0] ?? "";
    const directory = directoryId
      ? this.#deps.projects.directory(directoryId)
      : undefined;
    const project = this.#deps.projects.get(chat.projectId);
    return {
      conversationId: chat.id,
      taskId,
      directoryId,
      machineId:
        directory?.machineId ?? project?.machineId ?? this.#deps.primary.id,
      agentId: chat.stewardId,
      name: chat.name,
      nameSource: chat.nameSource,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    };
  }

  /**
   * Create or resume an in-memory free-chat draft bound to a task's host-validated working directory.
   * Used by both `conversations.create({ workspaceTask })` and the `taskWorkspace.sessionCreate` shim.
   */
  async createWorkspaceChatDraft(input: {
    taskId: string;
    directoryId?: string | undefined;
    agentId?: string | undefined;
    name?: string | undefined;
    resumeId?: string | undefined;
  }): Promise<{ chat: ConversationRecord; draft: boolean }> {
    const {
      taskId,
      directoryId,
      agentId: requestedAgentId,
      name: requestedName,
      resumeId,
    } = input;
    const where = await this.#workspacePanel.where(taskId, directoryId);
    const task = this.board.find(taskId);
    const project = task?.projectId
      ? this.#deps.projects.get(task.projectId)
      : undefined;
    const directory = this.#deps.projects.directory(where.directoryId);
    if (!task || !project || !directory)
      throw new Refusal("no_workspace", "This workspace is unavailable");
    if (!where.local && this.#deps.ssh?.standing(where.machineId) !== "online")
      throw new Refusal(
        "machine_offline",
        "The machine for this workspace is offline.",
        { machineId: where.machineId },
      );
    const fits = (agent: AgentSnapshot | undefined): agent is AgentSnapshot => {
      if (!agent || agent.systemRole !== null) return false;
      if ((agent.machineId ?? this.#deps.primary.id) !== where.machineId)
        return false;
      if (project.kind === "agent_home" && agent.id !== project.ownerAgentId)
        return false;
      return true;
    };
    let agent: AgentSnapshot | undefined;
    if (requestedAgentId !== undefined) {
      const explicit = this.#deps.agents.require(requestedAgentId);
      if (explicit.systemRole !== null)
        throw new Refusal("unknown_agent", "Choose a regular agent.", {
          id: explicit.id,
        });
      if ((explicit.machineId ?? this.#deps.primary.id) !== where.machineId)
        throw agentOtherMachine(explicit, where.machineId);
      if (project.kind === "agent_home" && explicit.id !== project.ownerAgentId)
        throw new Refusal(
          "not_your_home",
          "only the agent whose directory this is can be in a conversation here",
        );
      agent = explicit;
    } else {
      const preferredIds = [
        executorOf(task),
        ...this.#deps.agents.list().map((one) => one.id),
      ].filter((id): id is string => typeof id === "string" && id.length > 0);
      for (const id of preferredIds) {
        const candidate = this.#deps.agents.get(id);
        if (fits(candidate)) {
          agent = candidate;
          break;
        }
      }
      if (!agent)
        throw new Refusal(
          "no_agent",
          "No available agent on this workspace's machine.",
          { machineId: where.machineId },
        );
    }
    const cleanName = requestedName?.trim();
    if (
      cleanName !== undefined &&
      (cleanName.length > 160 || cleanName.includes("\0"))
    )
      throw new Refusal("invalid_name", "Use a name of up to 160 characters");
    const conversations = this.#deps.engine.conversations;
    const drafts = this.#deps.conversationDrafts;
    if (resumeId !== undefined) {
      if (
        !/^workspace-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
          resumeId,
        )
      )
        throw new Refusal("bad_args", "Invalid workspace draft id");
      const pending = drafts.get(resumeId);
      const existing = pending?.chat ?? conversations.get(resumeId);
      if (existing) {
        const policy = describeConversation(existing, project);
        if (
          policy.workspace.kind !== "task_workspace" ||
          policy.workspace.taskId !== task.id ||
          policy.workspace.directoryId !== directory.id
        )
          throw new Refusal("no_workspace", "This workspace is unavailable");
        return { chat: existing, draft: pending !== undefined };
      }
    }
    const chat = conversations.workspaceDraft({
      taskId: task.id,
      project,
      directory,
      agent,
      ...(cleanName ? { name: cleanName } : {}),
    });
    chat.id = resumeId ?? `workspace-${chat.id}`;
    drafts.register({
      chat,
      close: this.#requireServices().showChat(chat.id),
    });
    return { chat, draft: true };
  }

  async #createWorkspaceSession(
    taskId: string,
    directoryId: string | undefined,
    requestedAgentId: string | undefined,
    requestedName: string | undefined,
    resumeId: string | undefined,
  ): Promise<WorkspaceSessionInfo> {
    const { chat, draft } = await this.createWorkspaceChatDraft({
      taskId,
      directoryId,
      agentId: requestedAgentId,
      name: requestedName,
      resumeId,
    });
    return {
      ...this.#workspaceSessionView(chat, taskId),
      ...(draft ? { draft: true } : {}),
    };
  }

  #listWorkspaceSessions(
    taskId: string,
    directoryId: string | undefined,
  ): WorkspaceSessionInfo[] {
    if (!this.board.find(taskId)) throw new Refusal("no_task", "No such task");
    return this.#deps.engine.conversations
      .workspaceSessions(taskId, directoryId)
      .map((chat) => this.#workspaceSessionView(chat, taskId));
  }

  pendingMemberStatus(
    conversation: ConversationRecord,
    agentId: string,
  ): MemberStatus | undefined {
    return this.#schedule.pendingMemberStatus(conversation, agentId);
  }

  scheduleFor(
    conversation: ConversationRecord,
  ): ConversationSchedule | undefined {
    return this.#schedule.scheduleFor(conversation);
  }

  #updateDispatch(settings: ReturnType<typeof saveBoardSettings>): void {
    const before = this.#advertisedTiers();
    const beforePrompt = this.#dispatchPrompt;
    this.#dispatchTiers = settings.dispatchTiers ?? {};
    this.#dispatchTiersByHost = settings.dispatchTiersByHost ?? {};
    this.#dispatchPrompt = settings.dispatchPrompt ?? "";
    const after = this.#advertisedTiers();
    // Candidate details never appear in the schema; tier visibility and custom guidance do.
    if (
      before.join(",") !== after.join(",") ||
      (after.length > 0 && beforePrompt !== this.#dispatchPrompt)
    ) {
      this.#sessionTools.refresh();
    }
  }

  /** Safe even if product assembly failed before or halfway through registration. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#services = undefined;
    const warn = (error: unknown) =>
      this.#deps.warn(
        `[tasks] failed to release resource: ${messageOf(error)}`,
      );
    const close = [
      () => this.#leaderReports.close(),
      () => this.#deps.conversationDrafts.dispose(),
      () => this.#terminals.dispose(),
      () => this.#offSshBrowsers?.(),
      () => {
        void this.#browsers.dispose().catch(warn);
      },
      () => this.#cleanup.stop(),
      () => this.#archiver.stop(),
      () => {
        void this.detach().catch(warn);
      },
      ...this.#offs.splice(0).reverse(),
    ];
    for (const off of close) {
      try {
        off();
      } catch (error) {
        warn(error);
      }
    }
  }

  #requireServices(): TaskServices {
    if (!this.#services) throw new Error("Tasks not registered");
    return this.#services;
  }

  register(services: TaskServices): void {
    if (this.#services || this.#disposed)
      throw new Error("Tasks already registered or disposed");
    this.#services = services;
    try {
      this.#register(services);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  #register(services: TaskServices): void {
    const offs = this.#offs;
    const { wire } = this.#deps;
    const board = this.board;
    // A parent's status is a copy of what its subtasks make: one the last process left stale is
    // made again now, before anything is shown.
    const corrected = board.reconcile();
    if (corrected.length > 0)
      this.#deps.warn(
        `[tasks] corrected the status of ${corrected.length} parent task(s) from their subtasks`,
      );
    // What the process before left going cannot be going: it ended with it. Said before anything
    // starts.
    this.#runner.recover();
    // Done and cancelled tasks left quiet are put away, now and every hour.
    this.#archiver.start();
    // The worktrees are looked at once at startup, and every hour after, as orca does: a host with
    // every rule off keeps no timer, and one told not to (`timer: false`, a test) never looks on
    // its own. (A machine's link asks for a look too, and the runner asks it — once, after the
    // last of the link's moves.) A look that fails is a line in the log: nothing here is needed
    // to run.
    if (this.#deps.timer !== false) {
      void this.#cleanup.run("startup").catch((error: unknown) => {
        this.#deps.warn(
          `[workspaces] the startup look failed: ${messageOf(error)}`,
        );
      });
      void this.#cleanup.refreshLayerSlots().catch((error: unknown) => {
        this.#deps.warn(
          `[workspaces] the startup LayerFS slot probe failed: ${messageOf(error)}`,
        );
      });
      const hourly = setInterval(
        () => {
          this.#dedup.sweep();
          // A crashed client cannot release its in-memory draft targets.
          const cutoff =
            (this.#deps.now?.() ?? Date.now()) - DRAFT_ATTACHMENT_TTL;
          this.#deps.conversationDrafts.sweep(
            cutoff,
            (id) => wire.state.watcherCount(`conversations.${id}`) > 0,
          );
          if (!anyRuleOn(this.#cleanup.settings())) return;
          void this.#cleanup.run("hourly").catch((error: unknown) => {
            this.#deps.warn(
              `[workspaces] the hourly look failed: ${messageOf(error)}`,
            );
          });
        },
        60 * 60 * 1000,
      );
      hourly.unref();
      offs.push(() => clearInterval(hourly));
      const inboxClock = setInterval(() => {
        this.#inbox.wakeDue();
      }, 30_000);
      inboxClock.unref();
      offs.push(() => clearInterval(inboxClock));
    }

    /** A task's page, from its creation (or the startup) until it is deleted. */
    const shown = new Map<string, () => void>();
    const reviews = new Map<string, () => void>();
    offs.push(() => {
      for (const off of shown.values()) off();
      shown.clear();
      for (const off of reviews.values()) off();
      reviews.clear();
    });
    const showReview = (id: string) => {
      if (reviews.has(id)) return;
      const chat = this.#reviews.row(id)?.conversation_id;
      if (chat) reviews.set(id, services.showChat(chat));
    };
    const show = (id: string, mode: "new" | "restore"): void => {
      if (shown.has(id)) return;
      const chatId = this.#chats.ensure(id, mode);
      showReview(id);
      const closeChat = chatId ? services.showChat(chatId) : undefined;
      // A failure publishing the task must not keep its chat subscribed.
      let closeTask: (() => void) | undefined;
      shown.set(id, () => {
        closeTask?.();
        closeChat?.();
        reviews.get(id)?.();
        reviews.delete(id);
      });
      closeTask = publish(wire, `tasks.${id}`, (compact) => ({
        task: () => board.detail(id)!,
        ...(chatId ? {} : { timeline: () => this.#chats.snapshot(id) }),
        ...(compact
          ? { runStarts: (): Record<string, number> => board.runStarts(id) }
          : { activity: (): TaskActivityView[] => board.activity(id) }),
        usage: () =>
          computeTaskUsage(this.#deps.store, id, true, this.#deps.pricing),
      }));
    };
    // Every task has its page, archived or not.
    for (const task of board.list({ archived: "include" }))
      show(task.id, "restore");
    for (const task of board.list({ archived: "include" }))
      this.#inbox.syncTask(task.id, this.board, this.#questions);
    this.#inbox.scanDrafts();

    const outputTracker = new TaskOutputTracker({
      emit: (event) => wire.event("tasks", TASK_OUTPUT_EVENT, event, false),
      isExecutorRun: (taskId, runId) => {
        const run = this.#runs.get(runId);
        if (
          run === undefined ||
          run.taskId !== taskId ||
          run.agentId !== null ||
          !isExecutingRunStatus(run.status) ||
          run.reported ||
          run.asked
        )
          return false;
        const task = board.find(taskId);
        return (
          task !== undefined &&
          (task.status === "in_progress" || task.status === "later")
        );
      },
      ...(this.#deps.now === undefined ? {} : { now: this.#deps.now }),
    });

    const lastTaskStatus = new Map<string, string>();
    offs.push(() => outputTracker.dispose());
    offs.push(
      this.#deps.sessions.onTaskOutput((signal) => outputTracker.note(signal)),
    );
    offs.push(
      board.onChange(({ taskId, kind }) => {
        if (kind === "created") show(taskId, "new");
        if (kind === "removed") {
          lastTaskStatus.delete(taskId);
          outputTracker.clearTask(taskId);
          this.#deps.conversationDrafts.discardForTask(taskId);
          shown.get(taskId)?.();
          shown.delete(taskId);
          this.#inbox.forget(taskId);
        } else {
          showReview(taskId);
          const current = board.find(taskId);
          const currentRun =
            current?.runId == null ? undefined : this.#runs.get(current.runId);
          if (
            current === undefined ||
            (current.status !== "in_progress" && current.status !== "later") ||
            !isExecutingRunStatus(current.runStatus) ||
            currentRun?.reported === true ||
            currentRun?.asked === true
          )
            outputTracker.clearTask(taskId);
          if (
            current !== undefined &&
            lastTaskStatus.get(taskId) !== current.status
          ) {
            lastTaskStatus.set(taskId, current.status);
            if (current.status === "in_review") {
              this.#deps.sessions.settleTaskNativeChildren(
                taskId,
                "completed",
                "no_terminal_event",
                "no_terminal_event",
              );
            } else if (current.status === "done") {
              this.#deps.sessions.settleTaskNativeChildren(
                taskId,
                "completed",
                "no_terminal_event",
                "all",
              );
            } else if (current.status === "cancelled") {
              this.#deps.sessions.settleTaskNativeChildren(
                taskId,
                "stopped",
                "no_terminal_event",
                "all",
              );
            }
          }
          this.#inbox.syncTask(taskId, this.board, this.#questions);
        }
        wire.pushNow("tasks");
        wire.pushNow("inbox");
        if (kind !== "removed") {
          wire.pushNow(`tasks.${taskId}`);
          const id = this.#chats.id(taskId);
          if (id) wire.pushNow(`conversations.${id}`);
        }
      }),
    );
    registerTaskOps(offs, this.#deps, {
      board,
      runner: this.#runner,
      runs: this.#runs,
      questions: this.#questions,
      attachments: this.#attachments,
      dedup: this.#dedup,
      archiver: this.#archiver,
      workspaceFor: this.workspaceFor.bind(this),
      resolveReview: this.#resolveReview,
      machineForAgent: this.#machineForAgent.bind(this),
      executorOn: this.#executorOn.bind(this),
      executorsOn: this.#executorsOn.bind(this),
      onThisMachine: this.#onThisMachine.bind(this),
      updateDispatch: this.#updateDispatch.bind(this),
    });
    registerWorkspaceOps(offs, this.#deps, {
      board,
      cleanup: this.#cleanup,
      workspacePanel: this.#workspacePanel,
      browsers: this.#browsers,
      terminals: this.#terminals,
      workspaceFor: this.workspaceFor.bind(this),
      createWorkspaceSession: this.#createWorkspaceSession.bind(this),
      listWorkspaceSessions: this.#listWorkspaceSessions.bind(this),
    });
    registerInboxOps(
      offs,
      this.#deps,
      board,
      this.#inbox,
      this.#questions,
      this.#deps.computerUse?.approvals,
    );

    // Runs are taken once everything a run tells is there to be told.
    if (this.#deps.runs !== false) this.#runner.attach();
  }

  /** Post one completion notice to the Global Leader chat when a task it originated is marked `done`. */
  #onTaskCompleted(task: TaskRecord): void {
    const originId = task.originConversationId;
    if (
      originId === null ||
      this.#deps.globalLeader?.()?.conversationId !== originId
    )
      return;
    const chatId = this.#chats.id(task.id);
    const parseData = (
      raw: string,
      messageId: string,
    ): Record<string, unknown> | undefined => {
      try {
        return jsonObject(raw) ?? {};
      } catch (error) {
        this.#deps.warn(
          `[tasks] task ${task.id} message ${messageId} has unreadable data: ${messageOf(error)}`,
        );
        return undefined;
      }
    };
    const selected = chatId
      ? (() => {
          const runAgentById = new Map<string, string | null>(
            this.#deps.store
              .all<{ id: string; agent_id: string | null }>(
                "SELECT id, agent_id FROM task_run WHERE task_id = ?",
                task.id,
              )
              .map((run) => [run.id, run.agent_id]),
          );
          const rows = this.#deps.store.all<{
            id: string;
            seq: number;
            revision: number;
            kind: string;
            author: string;
            agent_id: string | null;
            status: string;
            text: string;
            thinking: string;
            data: string;
          }>(
            `SELECT id, seq, revision, kind, author, agent_id, status, text, thinking, data
               FROM message
              WHERE conversation_id = ?
                AND kind = 'message'
                AND author = 'agent'
                AND status = 'done'
              ORDER BY seq DESC`,
            chatId,
          );
          const candidates: CompletionCandidate[] = [];
          for (const row of rows) {
            const data = parseData(row.data, row.id);
            if (data === undefined) continue;
            const runId = taskMessageMeta(data).taskRunId;
            candidates.push({
              id: row.id,
              seq: Number(row.seq),
              revision: Number(row.revision),
              kind: row.kind,
              author: row.author,
              agentId: row.agent_id,
              status: row.status,
              text: row.text,
              thinking: row.thinking,
              data,
              runAgentId: runId === null ? undefined : runAgentById.get(runId),
            });
          }
          return selectCompletionDelivery(candidates);
        })()
      : undefined;
    const agentId =
      selected?.agentId ?? executorOf(task) ?? task.createdBy.agentId;
    if (!agentId) return;
    const summary = selected?.summary ?? "";
    deliverCompletion(
      {
        post: this.#deps.post,
        warn: this.#deps.warn,
        alreadyDelivered: (conversationId, taskId, text, source) => {
          const lastPosted = this.#deps.store.get<{
            id: string;
            text: string;
            data: string;
          }>(
            `SELECT id, text, data FROM message
              WHERE conversation_id = ?
                AND ${TASK_RESULT_SQL}
              ORDER BY seq DESC LIMIT 1`,
            conversationId,
            taskId,
          );
          if (!lastPosted) return false;
          if (source !== undefined) {
            const postedData = parseData(lastPosted.data, lastPosted.id);
            const postedId =
              postedData && typeof postedData.sourceMessageId === "string"
                ? postedData.sourceMessageId
                : undefined;
            const postedRev =
              postedData && typeof postedData.sourceRevision === "number"
                ? postedData.sourceRevision
                : undefined;
            if (postedId !== undefined) {
              return (
                postedId === source.messageId &&
                (postedRev === undefined || postedRev === source.revision)
              );
            }
          }
          return lastPosted.text === text;
        },
      },
      task,
      agentId,
      summary,
      selected === undefined
        ? undefined
        : {
            source: selected.source,
            hasEarlierReport: selected.hasEarlierReport,
          },
    );
  }
}
