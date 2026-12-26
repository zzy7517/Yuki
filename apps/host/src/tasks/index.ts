/*
 * `tasks` is eager, the whole board as one list; every task is a target of its own (`tasks.<id>`)
 * with its detail and its activity, made when the task is and taken away when it is deleted. What
 * the actions do is the board's (`board.ts`), what runs a task is the runner's (`runner.ts`), and
 * this file reads the arguments and publishes. Every action here is the user's.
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
import { BugReviews, reviewTool } from "./bug-review";
import {
  dispatchToolsFor,
  reviewResolver,
  usesDefaultReviewer,
  bugReviewSpec,
  workerRuntime,
} from "./worker-runtime";
import type { HostInfo, HostRuntimesReader } from "./discovery";
import type { RuntimeBindings } from "../runtime-bindings";
import type {
  InboxResponse,
  InboxResults,
  InteractionView,
  InboxSections,
  MemberStatus,
  TaskActor,
  TaskArchivedFilter,
  TaskArgs,
  TaskDispatchTier,
  TaskDispatchTiersByHost,
  TaskDispatchTiersConfig,
  TaskDraftEdits,
  TaskFields,
  TaskResults,
  TaskWorkspaceMode,
  TaskWorkspaceResults,
  LayerMountSlots,
  WorkspaceCleanupSettings,
  WorkspaceSessionInfo,
  WorkspaceSections,
  WorkspacesRemoveResult,
  WorkspacesRunNowResult,
  WorkspacesScanResult,
  WorkspacesSetSettingsResult,
  WorkspacesUnmountFinishedResult,
} from "@yuki/client-contracts";
import {
  configuredTiers,
  defaultBugReviewerForMachine,
  dispatchTiersForMachine,
  isExecutingRunStatus,
  TASK_ARCHIVED_FILTERS,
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
import { type Agents, type AgentSnapshot, scopedModel } from "../agents";
import { onThisHost } from "../agent-files";
import { attachmentBytes, DRAFT_ATTACHMENT_TTL } from "../attachments";
import type { Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import { ARTIFACT_TOOLS_INSTRUCTIONS } from "../artifacts/tools";
import type { HostSchedules } from "../schedules";
import { SCHEDULE_TOOLS_INSTRUCTIONS } from "../schedules/tools";
import type { Engine } from "../conversations/engine";
import { describeConversation } from "../conversations/scope";
import type { ConversationDrafts } from "../conversations/drafts";
import { ReviewQueue } from "./workspace-pr-queue";
import { TaskChats } from "./chats";
import { jsonObject } from "../json-columns";
import {
  type CompletionCandidate,
  deliverCompletion,
  selectCompletionDelivery,
} from "./report";
import { workable } from "./status";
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
import type { SshHosts } from "../ssh/hosts";
import type { Row, Store } from "../store";
import type { PriceCatalog } from "../usage/pricing";
import { MutationDedup } from "../relay/devices";
import { Args, op, publish, Refusal } from "../wire";
import {
  computeTaskUsage,
  computeTaskUsageBrief,
  taskAncestorIds,
  taskTreeIds,
} from "./usage";
import {
  TaskBoard,
  type DependencyInput,
  type FieldsInput,
  type NewTaskInput,
} from "./board";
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
import { landingStatus, TaskDrafts } from "./drafts";
import { serveMcpTools, type HostTool } from "@botiverse/oar/mcp";
import {
  type ConversationToolDeps,
  conversationTools,
  DISPATCH_INSTRUCTIONS,
} from "./conversation-tools";
import { LeaderRoundBudget } from "./leader-round-budget";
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
import { registerBrowserOps } from "../pipe/browser-ops";
import { serveBrowserMcpTools } from "../mcp/browser";
import { attachSshBrowserNodes } from "../ssh/browsers";
import { ptyBackend } from "../terminal/pty";
import { TaskInbox } from "./inbox";
import { TaskQuestions } from "./questions";
import { FINISHED_SQL } from "./status";
import { executorOf, type TaskRecord, TaskStore } from "./store";
import { TaskRunStore, viewOf as runViewOf } from "./runs";
import { TaskRunner } from "./runner";
import { TaskOutputTracker } from "./output";
import type { RunSessions } from "./conversation";
import { gitHere } from "./workspace";
import { taskTools, TOOLS_SERVER } from "./tools";
import { WorkerMessageGuard } from "./worker-messages";
import {
  LeaderReportBatcher,
  type LeaderReportBatchConfig,
} from "./leader-report-batcher";

const USER: TaskActor = { kind: "user", agentId: null };

/**
 * What a `workspaces.setSettings` call changes, as sent: a field left out is one left as it is.
 * Whether a day count is one of the offered ones is `cleanup.ts`'s to say, since the same check
 * guards what a site sets.
 */
const workspaceSettingsOf = (args: Args): Partial<WorkspaceCleanupSettings> => {
  const patch: Partial<WorkspaceCleanupSettings> = {};
  const finished = args.optionalBoolean("finished");
  if (finished !== undefined) patch.finished = finished;
  const merged = args.nullableInteger("merged");
  if (merged !== undefined)
    patch.merged = merged as WorkspaceCleanupSettings["merged"];
  const idle = args.nullableInteger("idle");
  if (idle !== undefined) patch.idle = idle as WorkspaceCleanupSettings["idle"];
  const keepIgnoredFiles = args.optionalBoolean("keepIgnoredFiles");
  if (keepIgnoredFiles !== undefined) patch.keepIgnoredFiles = keepIgnoredFiles;
  const deleteMergedBranch = args.optionalBoolean("deleteMergedBranch");
  if (deleteMergedBranch !== undefined)
    patch.deleteMergedBranch = deleteMergedBranch;
  return patch;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/** `archived` as a call sends it: absent is the board without the archived tasks. */
function archivedFilterOf(value: unknown): TaskArchivedFilter | undefined {
  if (value === undefined) return undefined;
  if (!(TASK_ARCHIVED_FILTERS as readonly unknown[]).includes(value))
    throw new TypeError(
      `tasks.list: archived is ${TASK_ARCHIVED_FILTERS.join(" or ")}`,
    );
  return value as TaskArchivedFilter;
}

/** `inbox.answer`'s response, as the contract has it; a shape it does not have is refused. */
function responseOf(value: unknown): InboxResponse {
  if (!isObject(value))
    throw new TypeError("inbox.answer: response must be an object");
  if (value.kind === "none") return { kind: "none" };
  if (value.kind === "freeform") {
    if (typeof value.text !== "string")
      throw new TypeError("inbox.answer: response.text must be a string");
    return { kind: "freeform", text: value.text };
  }
  if (value.kind !== "selection")
    throw new TypeError(
      "inbox.answer: response.kind is selection, freeform or none",
    );
  const selections = value.selections;
  if (
    !Array.isArray(selections) ||
    !selections.every((one) => typeof one === "string")
  )
    throw new TypeError(
      "inbox.answer: response.selections must be a list of strings",
    );
  const comment = value.comment;
  if (comment !== undefined && typeof comment !== "string")
    throw new TypeError("inbox.answer: response.comment must be a string");
  return {
    kind: "selection",
    selections: selections as string[],
    ...(comment === undefined ? {} : { comment }),
  };
}

/** The fields a call may carry, as strings: the board says which are valid. */
function fieldsOf(args: Args<TaskFields>): FieldsInput {
  // Absent `attachments` leaves the description's files as they are; `[]` clears them.
  const attachments = args.raw("attachments");
  return {
    title: args.optionalString("title"),
    description: args.optionalString("description"),
    ...(attachments === undefined
      ? {}
      : { attachments: args.strings("attachments") }),
    status: args.optionalString("status"),
    pinned: args.optionalBoolean("pinned"),
  };
}

/** Validate that a deprecated `workspace` wire argument is either absent or a known mode string. */
function requireValidWorkspaceArg(
  where: string,
  asked: string | undefined,
): TaskWorkspaceMode | undefined {
  if (asked === undefined) return undefined;
  if (asked !== "worktree" && asked !== "local")
    throw new TypeError(
      `${where} is not configurable, got ${JSON.stringify(asked)}`,
    );
  return asked;
}

/**
 * Enforce that callers cannot override the host-determined workspace mode: Git repositories always
 * use `"worktree"` (isolated worktree / LayerFS) and non-Git directories always use `"local"`.
 * Absent is the standard path; a legacy caller sending the exact matching mode stays compatible.
 */
function requireHostWorkspace(
  where: string,
  asked: string | undefined,
  resolved: TaskWorkspaceMode,
): void {
  const mode = requireValidWorkspaceArg(where, asked);
  if (mode === undefined || mode === resolved) return;
  throw new TypeError(
    resolved === "worktree"
      ? `${where} cannot be "local"; Git repositories always use an isolated worktree`
      : `${where} cannot be "worktree"; non-Git directories always use local`,
  );
}

/**
 * What a call edits on its way to the board: the fields a draft's user may change, and who does the
 * work and which project it targets (`TaskDraftEdits`). Older clients may still send
 * `edits.workspace`; it is checked against the host-determined mode for the target directory.
 */
function draftEditsOf(args: Args): FieldsInput & {
  assignee?: string | undefined;
  modelOverride?: string | null | undefined;
  bugReview?: TaskDraftEdits["bugReview"];
  requestedWorkspace?: TaskWorkspaceMode | undefined;
  projectId?: string | undefined;
} {
  const raw = args.raw("edits");
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw))
    throw new TypeError("tasks.confirmDraft: edits must be an object");
  const edits = new Args<TaskDraftEdits>({
    op: "call",
    target: "tasks",
    action: "confirmDraft",
    args: raw,
  });
  const requestedWorkspace = requireValidWorkspaceArg(
    "tasks.confirmDraft: edits.workspace",
    edits.legacyString("workspace"),
  );
  const projectId = edits.optionalString("projectId");
  return {
    ...fieldsOf(edits),
    bugReview: raw.bugReview === null ? null : bugReviewSpec(raw.bugReview),
    assignee: edits.optionalString("assignee"),
    modelOverride: edits.nullableString("modelOverride"),
    ...(requestedWorkspace === undefined ? {} : { requestedWorkspace }),
    ...(projectId === undefined ? {} : { projectId }),
  };
}

/** A string of `tasks.create`: `tasks.create: <what> must be a string`. */
function stringOf(value: unknown, what: string): string {
  if (typeof value !== "string")
    throw new TypeError(`tasks.create: ${what} must be a string`);
  return value;
}

/** `create`'s `tasks`: what each one is, as the board reads it (`NewTaskInput`). */
function newTasksOf(args: Args<TaskArgs["create"]>): NewTaskInput[] {
  const raw = args.raw("tasks");
  if (!Array.isArray(raw) || raw.length === 0)
    throw new TypeError("tasks.create: tasks must be a list of at least one");
  return raw.map((entry, i) => {
    if (!isObject(entry))
      throw new TypeError(`tasks.create: tasks[${i}] must be an object`);
    const one = new Args<NewTaskInput>({
      op: "call",
      target: "tasks",
      action: "create",
      args: entry,
    });
    const dependsOn = entry.dependsOn ?? [];
    if (!Array.isArray(dependsOn))
      throw new TypeError(`tasks.create: tasks[${i}].dependsOn must be a list`);
    return {
      bugReview: bugReviewSpec(entry.bugReview),
      title: one.string("title"),
      description: one.optionalString("description"),
      assignee: one.string("assignee"),
      modelOverride: one.optionalString("modelOverride"),
      dependsOn: dependsOn.map((edge, j): DependencyInput => {
        if (!isObject(edge) || typeof edge.task !== "string")
          throw new TypeError(
            `tasks.create: tasks[${i}].dependsOn[${j}] needs a task`,
          );
        return { task: edge.task, requireDone: edge.requireDone === true };
      }),
      after: indexesOf(entry.after, `tasks[${i}].after`),
      under: one.optionalInteger("under"),
      base:
        entry.base === undefined || entry.base === null
          ? undefined
          : stringOf(entry.base, `tasks[${i}].base`),
    };
  });
}

/** A list of batch indexes; absent is none. */
function indexesOf(value: unknown, what: string): number[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    !value.every((n) => typeof n === "number" && Number.isInteger(n))
  )
    throw new TypeError(`tasks.create: ${what} must be a list of integers`);
  return value as number[];
}

interface TasksDeps {
  latestReview?: (taskId: string, directoryId: string) => string | undefined;
  bindings: RuntimeBindings;
  hostRuntimes: HostRuntimesReader;
  engine: Engine;
  showChat: (id: string) => () => void;
  store: Store;
  wire: Wire;
  agents: Agents;
  /** The files a comment carries (`attachments.ts`): claimed by the board, told by the runner. */
  attachments: Attachments;
  /** Persistent artifacts store, projected into `BoardTaskDetail.artifacts` and exposed via MCP tools. */
  artifacts?: Artifacts | undefined;
  /** Unified host schedules service exposed to chat sessions via MCP schedule tools. */
  schedules?: (() => HostSchedules | undefined) | undefined;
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
  /** The tools for asking another agent and answering one (`collab/`), for a chat session. */
  collaboration?: ConversationToolDeps["collab"];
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
  /** Where each agent is working now, for what `list_agents` says of who is free. */
  occupied?: ConversationToolDeps["occupied"];
  /** Questions a direct chat's runtime is waiting on, shown with a task's (`conversations/engine.ts`). */
  chatQuestions?: (() => InteractionView[]) | undefined;
  /**
   * Answer one of those. Undefined when `id` is not one of them, and the task questions take it.
   */
  answerChat?:
    | ((
        id: string,
        response: InboxResponse,
      ) => Promise<
        { interaction: InteractionView; answered: boolean } | undefined
      >)
    | undefined;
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
    Partial<Pick<Sessions, "oneshot">> &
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
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: LeaderReportBatchConfig | undefined;
}

export class Tasks {
  readonly board: TaskBoard;
  readonly #chats: TaskChats;
  readonly #deps: TasksDeps;
  #dispatchTiers: TaskDispatchTiersConfig;
  #dispatchTiersByHost: TaskDispatchTiersByHost;
  #dispatchPrompt: string;
  readonly #refreshTools = new Set<() => void>();
  readonly #isRepository: (path: string) => Promise<boolean>;
  readonly #archiver: TaskArchiver;
  readonly #reviews: BugReviews;
  readonly #resolveReview;
  readonly #runner: TaskRunner;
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
  readonly #reviewQueue: ReviewQueue;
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
  readonly #leaderReports: LeaderReportBatcher;
  readonly #offLeaderSettled: () => void;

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
      clearWorktree: (taskId, directoryId) =>
        tasks.clearWorktree(taskId, directoryId),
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
      reviewContext: (id, where) => {
        const task = tasks.get(id);
        const context = {
          title: task?.title ?? "",
          description: task?.description ?? "",
        };
        if (
          !task ||
          !this.#dispatchTiersFor(where.machineId).simple?.length ||
          !deps.sessions.oneshot
        )
          return context;
        const chat = this.#chats.id(id);
        const report = chat
          ? deps.store.get<{ text: string }>(
              `SELECT text FROM message
            WHERE conversation_id = ? AND kind = 'message' AND author = 'agent'
              AND status = 'done' AND json_valid(data)
              AND json_extract(data, '$.taskReport') = 1
              AND coalesce(json_extract(data, '$.taskRole'), 'executor') = 'executor'
            ORDER BY seq DESC LIMIT 1`,
              chat,
            )?.text
          : undefined;
        return {
          ...context,
          report: report ?? "",
          review: deps.latestReview?.(id, where.directoryId) ?? "",
          generate: async (prompt: string) => {
            const selection = await this.#workerRuntime()(
              { tier: "simple" },
              task.projectId,
              executorOf(task) ?? "",
              undefined,
              where.machineId,
            );
            if (!selection) return;
            const agent = deps.agents.require(selection.id);
            if ((agent.machineId ?? deps.primary.id) !== where.machineId)
              return;
            const result = await deps.sessions.oneshot?.(agent, {
              restricted: true,
              conversationId: null,
              cwd: where.path,
              prompt,
              name: "Pull request",
              timeoutMs: 30_000,
            });
            return result?.end.status === "completed" && !result.timedOut
              ? result.text
              : undefined;
          },
        };
      },
      tasks: () => tasks.list(),
      projects: () => deps.projects.list(),
      machineOf: deps.machineOf,
      primaryId: deps.primary.id,
      warn: deps.warn,
    });
    this.#reviewQueue = new ReviewQueue(deps.engine, this.#workspacePanel);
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
        Number(
          deps.store.value<number>(
            `SELECT COUNT(*) FROM message
              WHERE conversation_id = ?
                AND json_extract(data, '$.event') = 'task_result'
                AND json_extract(data, '$.taskId') = ?`,
            conversationId,
            taskId,
          ) ?? 0,
        ) > 0,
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
    this.#inbox = new TaskInbox(deps.store, deps.now, () =>
      deps.wire.pushNow("inbox"),
    );
    this.#leaderReports = new LeaderReportBatcher({
      ...(deps.leaderReportBatch?.batchWindowMs === undefined
        ? {}
        : { batchWindowMs: deps.leaderReportBatch.batchWindowMs }),
      ...(deps.leaderReportBatch?.rateLimitWindowMs === undefined
        ? {}
        : { rateLimitWindowMs: deps.leaderReportBatch.rateLimitWindowMs }),
      ...(deps.leaderReportBatch?.rateLimitMax === undefined
        ? {}
        : { rateLimitMax: deps.leaderReportBatch.rateLimitMax }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      resolveTarget: () => deps.globalLeader?.() ?? null,
      isBusy: (target) =>
        deps.engine.isLaneBusy(target.conversationId, target.agentId),
      isStale: (item) => {
        const source = this.board.find(item.taskId);
        if (
          source === undefined ||
          source.archivedAt !== null ||
          source.status === "cancelled"
        )
          return true;
        const executorRuns = this.#runs
          .ofTask(item.taskId)
          .filter((run) => run.role === "executor");
        const index = executorRuns.findIndex((run) => run.id === item.runId);
        if (index === -1) return true;
        return executorRuns
          .slice(index + 1)
          .some((run) => run.startedAt !== null);
      },
      deliver: (target, payload) => {
        const delivered = deps.engine.deliver(
          target.conversationId,
          target.agentId,
          payload,
        );
        return delivered === undefined
          ? undefined
          : { id: delivered.row.id, createdAt: delivered.row.createdAt };
      },
      onDelivered: (delivered, target, items) => {
        const seenTaskReports = new Map<string, number>();
        for (const item of items) {
          if (item.report === undefined) continue;
          const source = this.board.find(item.taskId);
          if (!source) continue;
          const count = seenTaskReports.get(item.taskId) ?? 0;
          seenTaskReports.set(item.taskId, count + 1);
          const id =
            count === 0
              ? `report:${item.taskId}:${delivered.id}`
              : `report:${item.taskId}:${delivered.id}:${count}`;
          this.#inbox.note({
            id,
            sourceId: id,
            kind: "comment",
            taskId: item.taskId,
            title: source.title,
            number: source.number,
            detail: item.report,
            status: source.status,
            actorAgentId: item.agentId,
            conversationId: target.conversationId,
            messageId: delivered.id,
            at: delivered.createdAt,
          });
        }
      },
      warn: deps.warn,
    });
    this.#offLeaderSettled = deps.engine.onLaneSettled((conversationId) => {
      this.#leaderReports.notifySettled(conversationId);
    });
    // The questions tasks ask their user (`questions.ts`): the table, the rules that keep one
    // waiting, and what a page reads.
    this.#questions = new TaskQuestions({
      store: deps.store,
      board: this.board,
      runner: this.#runner,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      onChange: (taskId) => {
        if (taskId !== undefined) this.#syncInbox(taskId);
        deps.wire.pushNow("inbox");
      },
    });
    deps.drafts.listen((event) => this.#inbox.draft(event));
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

  /** Return the existing confirmation result when a draft row has already been turned into a card. */
  #confirmedDraftResult(
    conversationId: string,
    messageId: string,
  ): TaskResults["confirmDraft"] | undefined {
    const already = this.#deps.drafts.madeBy(conversationId, messageId);
    if (already === undefined) return undefined;
    const made = this.board.detail(already.taskId);
    if (made === undefined)
      throw new Refusal(
        "unknown_task",
        `the task this draft made is gone: ${already.taskId}`,
        { id: already.taskId },
      );
    return { task: made, message: already.row };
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

  /** A task a call names, before anything is read or written: a refusal when there is none. */
  #knownTask(taskId: string): void {
    if (this.board.find(taskId) === undefined)
      throw new Refusal("unknown_task", `no task is ${taskId}`, { id: taskId });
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

  /** What a task's timeline means for its inbox row, and tell whoever is looking. */
  #syncInbox(taskId: string): void {
    const task = this.board.detail(taskId);
    if (task === undefined) {
      this.#inbox.forget(taskId);
      return;
    }
    const waiting = this.#questions.waiting(taskId);
    const reviewRuns = new Set(
      task.runs.filter((run) => run.role === "bug_review").map((r) => r.id),
    );
    this.#inbox.sync({
      id: task.id,
      number: task.number,
      title: task.title,
      status: task.status,
      archived: task.archivedAt != null,
      plan: task.status === "in_review" && this.board.isPlan(taskId),
      conversationId: task.conversationId,
      executorAgentId: executorOf(task),
      question: waiting,
      activities: this.board
        .inboxActivities(taskId)
        .filter((entry) => !entry.runId || !reviewRuns.has(entry.runId))
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          runId: entry.runId,
          actor: entry.actor.kind,
          agentId: entry.actor.agentId,
          body: entry.body,
          data: entry.data,
          commentKind: entry.commentKind,
          at: entry.createdAt,
        })),
    });
  }

  /** Drafts already waiting when the host starts. Later ones arrive through `drafts.listen`. */
  #scanDrafts(): void {
    const rows = this.#deps.store.all<{
      id: string;
      conversation_id: string;
      text: string;
      data: string;
      created_at: number;
    }>(
      "SELECT id, conversation_id, text, data, created_at FROM message WHERE kind = 'task_draft'",
    );
    for (const row of rows) {
      let title = row.text;
      let discarded = false;
      try {
        const data = JSON.parse(row.data) as {
          title?: string;
          discarded?: boolean;
        };
        if (typeof data.title === "string" && data.title !== "")
          title = data.title;
        discarded = data.discarded === true;
      } catch {
        // A draft whose data is not JSON still takes a row, under its text.
      }
      this.#inbox.draft({
        messageId: row.id,
        conversationId: row.conversation_id,
        title,
        at: row.created_at,
        discarded,
      });
    }
  }

  /**
   * What the person's inbox says waits on them, by task: a question, an acceptance, why a task is
   * blocked, a run to decide about. For the lines a task list says. Read only: no snooze is woken
   * and no row is marked.
   */
  waitingOnUser(
    taskIds: readonly string[],
    now: number = this.#deps.now?.() ?? Date.now(),
  ): Map<string, { kind: string; detail: string }[]> {
    const waiting = new Map<string, { kind: string; detail: string }[]>();
    const ids = [...new Set(taskIds)];
    // A list's page is small; the join is still written for any number of ids.
    for (let at = 0; at < ids.length; at += 400) {
      const page = ids.slice(at, at + 400);
      const rows = this.#deps.store.all<{
        task_id: string;
        kind: string;
        detail: string;
      }>(
        `SELECT i.task_id, i.kind, i.detail
           FROM inbox_item i
          WHERE i.archived = 0
            AND (i.snooze_until IS NULL OR i.snooze_until <= ?)
            AND i.kind IN ('question', 'review', 'blocked', 'failed')
            AND i.task_id IN (${page.map(() => "?").join(", ")})
          ORDER BY i.surfaced_at DESC, i.rowid DESC`,
        now,
        ...page,
      );
      for (const row of rows) {
        const listed = waiting.get(row.task_id) ?? [];
        listed.push({ kind: row.kind, detail: row.detail });
        waiting.set(row.task_id, listed);
      }
    }
    return waiting;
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
        WHERE ${live} AND i.kind IN ('draft', 'schedule') AND i.task_id IS NULL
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
      ...(this.#deps.occupied === undefined
        ? {}
        : { occupied: this.#deps.occupied }),
    };
    const tools = taskId
      ? taskTools(
          {
            ...shared,
            runner: this.#runner,
            reviewQueue: this.#reviewQueue,
            questions: this.#questions,
            messageGuard: this.#messageGuard,
            replyMessageOf: (a, c) => this.#deps.engine.writingIn(c, a),
            deliverToLeader: (input) => {
              const door = this.#deps.globalLeader?.();
              if (door === null || door === undefined)
                throw new Error(
                  "No global Leader is configured; use ask_user or finish_task instead.",
                );
              if (
                !this.#deps.engine.canDeliver(door.conversationId, door.agentId)
              )
                throw new Error(
                  "The global Leader chat is unavailable; use ask_user or finish_task instead.",
                );
              this.#leaderReports.enqueue(door, {
                ...input,
                agentId,
              });
            },
            proposalConversation: (id, agent, projectId) =>
              this.#proposalConversation(id, agent, projectId),
          },
          { agentId, taskId },
        )
      : conversationTools(
          {
            ...shared,
            schedules: this.#deps.schedules?.(),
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
            ...(this.#deps.collaboration === undefined
              ? {}
              : { collab: this.#deps.collaboration }),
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
    const builtInNames = new Set(tools.map((tool) => tool.name));
    const pluginTools =
      extra?.tools.filter((tool) => !builtInNames.has(tool.name)) ?? [];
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
            isActive: isGlobalLeader,
          })
        : undefined;
    const tiers = this.#advertisedTiers();
    const initialKey = tiers.join(",");
    const initialPrompt = this.#dispatchPrompt;
    const allTools = (
      enabled: readonly TaskDispatchTier[],
      prompt: string,
    ): readonly HostTool[] => {
      const combined: HostTool[] = [
        ...dispatchToolsFor(tools, enabled, prompt),
        ...pluginTools,
      ];
      return roundBudget === undefined
        ? combined
        : roundBudget.wrapTools(combined);
    };
    const instructionsParts = [
      ...(taskId
        ? this.#deps.artifacts !== undefined
          ? [ARTIFACT_TOOLS_INSTRUCTIONS]
          : []
        : [
            DISPATCH_INSTRUCTIONS,
            ...(builtInNames.has("manage_schedule")
              ? [SCHEDULE_TOOLS_INSTRUCTIONS]
              : []),
          ]),
      ...(tiers.length > 0 && builtInNames.has("draft_task")
        ? [
            initialPrompt
              ? `When the current tool schema offers tier, choose by task difficulty for automatic Worker selection. Tier guidance: ${initialPrompt}`
              : "When the current tool schema offers tier, choose by task difficulty for automatic Worker selection.",
          ]
        : []),
      ...(extra?.instructions ? [extra.instructions] : []),
    ];
    return serveMcpTools({
      name: TOOLS_SERVER,
      tools: allTools(tiers, initialPrompt),
      ...(instructionsParts.length === 0
        ? {}
        : { instructions: instructionsParts.join("\n\n") }),
    }).then((served) => {
      if (!builtInNames.has("draft_task")) {
        return served;
      }
      const refresh = (): void => {
        served.setTools(
          allTools(this.#advertisedTiers(), this.#dispatchPrompt),
        );
      };
      // Settings may have changed while the HTTP server was opening.
      if (
        initialKey !== this.#advertisedTiers().join(",") ||
        initialPrompt !== this.#dispatchPrompt
      ) {
        refresh();
      }
      this.#refreshTools.add(refresh);
      return {
        server: served.server,
        close: async () => {
          this.#refreshTools.delete(refresh);
          await served.close();
        },
      };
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
    return this.#runner.detach();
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

  /** The task scheduler owns the worktree and the MCP report. A message must
   * wake that session exactly once, never a second session in the project root. */
  #requireExecutor(taskId: string) {
    const task = this.board.detail(taskId);
    if (
      !task ||
      (!workable(task.status) && task.status !== "later") ||
      task.archivedAt ||
      (task.children?.length && !task.runsWithChildren) ||
      !task.executionConversationId ||
      !this.#deps.engine.conversations.require(task.executionConversationId)
        .stewardId
    )
      throw new Refusal(
        "task_unavailable",
        "This task has no available executor.",
      );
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
      file: (taskId, path, directoryId) =>
        this.#workspacePanel.file(taskId, path, directoryId),
    };
  }

  /** Read-only snapshot of workspace cleanup facts for host plugins such as `yuki.triage`. */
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
      close: this.#deps.showChat(chat.id),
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

  /** Report `queued` on the execution chat member while an executor run waits
   * to start, without persisting a premature reply row in `message`. */
  pendingMemberStatus(
    conversation: ConversationRecord,
    agentId: string,
  ): MemberStatus | undefined {
    if (!conversation.taskId || conversation.stewardId !== agentId)
      return undefined;
    const open = this.#runs
      .openOf(conversation.taskId)
      .find(
        (run) =>
          run.agentId === null &&
          (run.status === "queued" || run.status === "starting"),
      );
    return open ? "queued" : undefined;
  }

  /** Bind board rules to the execution conversation only. The source
   * chat remains independent even when it dispatches several tasks. */
  scheduleFor(
    conversation: ConversationRecord,
  ): ConversationSchedule | undefined {
    const { stewardId, id: conversationId } = conversation;
    const reviewId =
      conversation.scope === "task" && !conversation.taskId
        ? this.#reviews.owner(conversation.id)
        : undefined;
    const taskId = conversation.taskId ?? reviewId;
    if (!taskId) return;
    return {
      owner: { kind: "task", id: taskId },
      mentions: (requested) => {
        if (requested.some((id) => id !== stewardId))
          throw new Refusal(
            "task_executor_only",
            "Only the task executor can answer here.",
          );
        return [];
      },
      record: (write) => {
        if (reviewId)
          throw new Refusal(
            "task_executor_only",
            "Send messages to the main task.",
          );
        this.#requireExecutor(taskId);
        const message = this.board.recordMessage(taskId, USER, write);
        if (message.data.delivery !== "queue")
          this.#runner.preemptReview(taskId);
        return message;
      },
      pump: () => this.#runner.pump(),
      stop: (reply) => {
        const runId = taskMessageMeta(reply.data).taskRunId;
        if (runId !== null) this.#runner.interrupt(taskId, runId);
      },
      reported: (reply) => taskMessageMeta(reply.data).taskReport,
      recovers: (reply) => {
        const runId = taskMessageMeta(reply.data).taskRunId;
        return runId !== null && this.#runs.isOpen(taskId, runId);
      },
      stopPending: async () => {
        const beforeSeq =
          this.#deps.engine.conversations.get(conversationId)?.lastSeq ?? 0;
        const interruptedIds: string[] = [];
        for (const run of this.#runs.openOf(taskId)) {
          if (
            run.agentId === null &&
            (run.status === "queued" || run.status === "starting")
          ) {
            this.#runner.interrupt(taskId, run.id);
            interruptedIds.push(run.id);
          }
        }
        if (interruptedIds.length > 0) {
          await Promise.all(
            interruptedIds.map((runId) => this.#runner.settled(runId)),
          );
        }
        return this.#deps.engine.timeline
          .after(conversationId, beforeSeq)
          .filter((row) => row.author === "agent" && row.status === "stopped");
      },
      busy: () => this.#runs.openOf(taskId).some((run) => run.agentId === null),
      retried: (failed) => {
        const failedRunId = taskMessageMeta(failed.data).taskRunId;
        if (failedRunId === null) return false;
        const runs = this.#runs
          .ofTask(taskId)
          .filter((run) => run.agentId === null);
        const at = runs.findIndex((run) => run.id === failedRunId);
        return at >= 0 && at < runs.length - 1;
      },
      retry: (failed, source) => {
        if (reviewId)
          throw new Refusal("task_executor_only", "Retry the main task.");
        this.#requireExecutor(taskId);
        const meta = taskMessageMeta(failed.data);
        if (meta.taskRunId === null)
          throw new Refusal("task_unavailable", "The task is unavailable.");
        const inputs =
          meta.inputIds.length > 0
            ? meta.inputIds.map((id) => {
                const row = this.#deps.engine.timeline.get(id);
                if (
                  !row ||
                  row.conversationId !== conversationId ||
                  row.kind !== "message"
                )
                  throw new Refusal(
                    "unknown_message",
                    "An input of this turn is missing.",
                  );
                return row;
              })
            : [source];

        this.#runner.rerun(taskId, inputs);
      },
    };
  }

  register(): () => void {
    const { wire } = this.#deps;
    const board = this.board;
    // Old clients send the owning project. Follow the saved cwd even after a primary
    // change. An explicit secondary project still has to pass the panel's scope checks.
    const panelDirectory = (args: Args) => {
      const requested = args.optionalString("directoryId");
      const legacy = args.optionalString("projectId");
      if (requested !== undefined || legacy === undefined) return requested;
      const owner = workspaceOwner(args);
      const projectId =
        typeof owner === "string"
          ? board.find(owner)?.projectId
          : this.#deps.conversations.get(owner.conversationId)?.projectId;
      if (legacy === projectId) return undefined;
      const primary = this.#deps.projects.get(legacy)?.directories[0];
      if (!primary)
        throw new Refusal("no_workspace", "This workspace is unavailable");
      return primary.id;
    };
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
    let hourly: ReturnType<typeof setInterval> | undefined;
    let inboxClock: ReturnType<typeof setInterval> | undefined;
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
      hourly = setInterval(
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
      inboxClock = setInterval(() => {
        this.#inbox.wakeDue();
      }, 30_000);
      inboxClock.unref();
    }

    /** A task's page, from its creation (or the startup) until it is deleted. */
    const shown = new Map<string, () => void>();
    const reviews = new Map<string, () => void>();
    const showReview = (id: string) => {
      if (reviews.has(id)) return;
      const chat = this.#reviews.row(id)?.conversation_id;
      if (chat) reviews.set(id, this.#deps.showChat(chat));
    };
    const show = (id: string, mode: "new" | "restore"): void => {
      if (shown.has(id)) return;
      const chatId = this.#chats.ensure(id, mode);
      showReview(id);
      const closeChat = chatId ? this.#deps.showChat(chatId) : undefined;
      const closeTask = publish(wire, `tasks.${id}`, {
        task: () => board.detail(id)!,
        ...(chatId ? {} : { timeline: () => this.#chats.snapshot(id) }),
        activity: () => board.activity(id),
        usage: () =>
          computeTaskUsage(this.#deps.store, id, true, this.#deps.pricing),
      });
      shown.set(id, () => {
        closeTask();
        closeChat?.();
        reviews.get(id)?.();
        reviews.delete(id);
      });
    };
    // Every task has its page, archived or not.
    for (const task of board.list({ archived: "include" }))
      show(task.id, "restore");
    for (const task of board.list({ archived: "include" }))
      this.#syncInbox(task.id);
    this.#scanDrafts();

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
    const offs = [
      this.#deps.sessions.onTaskOutput((signal) => outputTracker.note(signal)),
      () => outputTracker.dispose(),
      publish(
        wire,
        "tasks",
        {
          list: () => board.list(),
          archived: () => board.list({ archived: "only" }),
          settings: () => boardSettings(this.#deps.settings),
        },
        { eager: true },
      ),
      // The questions the tasks ask their user, in one place (`questions.ts`): what waits for an
      // answer, and what became of the ones that were answered. Eager, so a client draws the
      // count from `hello`. Nothing asks for approval here, so that section is empty for good.
      publish(
        wire,
        "inbox",
        {
          list: (): InboxSections["list"] => [
            ...(this.#deps.chatQuestions?.() ?? []),
            ...this.#questions.list(),
          ],
          reviews: (): InboxSections["reviews"] => this.#inbox.reviews(),
          approvals: (): InboxSections["approvals"] => ({ tools: [] }),
          items: (): InboxSections["items"] => {
            const items = this.#inbox.list("all");
            const taskViews = new Map(
              board.list({ usage: false }).map((t) => [t.id, t]),
            );
            return items.map((item) => {
              if (
                item.kind === "draft" &&
                !item.archived &&
                item.messageId &&
                item.conversationId
              ) {
                const proposal = this.#deps.drafts.pending(
                  item.conversationId,
                  item.messageId,
                );
                const chat = this.#deps.conversations.get(item.conversationId);
                if (
                  proposal &&
                  chat &&
                  !chat.archived &&
                  typeof proposal.data.description === "string"
                )
                  return {
                    ...item,
                    draft: proposal.data,
                    actorAgentId: proposal.row.agentId,
                    ...(chat.taskId ? { draftTaskId: chat.taskId } : {}),
                  };
              }
              if (!item.taskId) return item;
              const task = taskViews.get(item.taskId);
              if (!task) return item;
              if (item.report)
                return { ...item, title: task.title, status: task.status };
              const nextAction =
                item.kind === "question"
                  ? "answer_question"
                  : item.kind === "failed"
                    ? "fix_failure"
                    : item.kind === "review"
                      ? "review"
                      : item.kind === "blocked"
                        ? "unblock"
                        : task.nextAction;
              return {
                ...item,
                pinned: task.pinned === true,
                downstreamBlockCount: task.downstreamBlockCount ?? 0,
                ...(nextAction === undefined ? {} : { nextAction }),
              };
            });
          },
        },
        { eager: true },
      ),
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
          this.#syncInbox(taskId);
        }
        wire.pushNow("tasks");
        wire.pushNow("inbox");
        if (kind !== "removed") {
          wire.pushNow(`tasks.${taskId}`);
          const id = this.#chats.id(taskId);
          if (id) wire.pushNow(`conversations.${id}`);
        }
      }),
      () => {
        for (const off of shown.values()) off();
        shown.clear();
      },

      op(
        wire,
        "tasks",
        "usage",
        async (args): Promise<TaskResults["usage"]> => {
          const taskId = args.string("taskId");
          const includeSubtasks =
            args.optionalBoolean("includeSubtasks") ?? false;
          if (board.detail(taskId) === undefined) {
            throw new Refusal("unknown_task", `no task is ${taskId}`, {
              id: taskId,
            });
          }
          // Explicit history requests may recover late native records. The board's
          // reactive reads remain synchronous and never initiate filesystem I/O.
          for (const id of taskTreeIds(
            this.#deps.store,
            taskId,
            includeSubtasks,
          )) {
            const sessions = this.#deps.store.all<{
              session_id: string;
              machine_id: string | null;
            }>(
              "SELECT DISTINCT session_id,machine_id FROM task_run WHERE task_id=? AND session_id IS NOT NULL",
              id,
            );
            for (const run of sessions)
              await this.#deps.sessions.recoverUsage?.(
                run.session_id,
                null,
                run.machine_id,
              );
          }
          return {
            usage: computeTaskUsage(
              this.#deps.store,
              taskId,
              includeSubtasks,
              this.#deps.pricing,
            ),
          };
        },
      ),

      op(
        wire,
        "tasks",
        "create",
        async (args): Promise<TaskResults["create"]> => {
          const clientMutationId = args.optionalString("clientMutationId");
          return await this.#dedup.runAsync(
            clientMutationId,
            "tasks.create",
            {
              tasks: args.raw("tasks"),
              projectId: args.optionalString("projectId"),
              directoryIds: args.raw("directoryIds"),
              projectIds: args.raw("projectIds"),
              machineId: args.optionalString("machineId"),
              repoIds: args.raw("repoIds"),
              conversationId: args.optionalString("conversationId"),
              parent: args.optionalString("parent"),
              status: args.optionalString("status"),
              workspace: args.legacyString("workspace"),
            },
            async () => {
              const tasks = newTasksOf(args);
              const parent = args.optionalString("parent");
              const conversationId = args.optionalString("conversationId");
              const asked = requireValidWorkspaceArg(
                "tasks.create: workspace",
                args.legacyString("workspace"),
              );
              // A task made from a project's page belongs to the project it names; under a parent or
              // in a project chat the project is theirs. A free chat supplies only the source.
              const named = args.optionalString("projectId");
              const project =
                named === undefined
                  ? undefined
                  : this.#deps.projects.get(named);
              if (named !== undefined && project === undefined)
                throw new Refusal("unknown_project", `no project is ${named}`, {
                  id: named,
                });
              const source =
                conversationId && this.#deps.conversations.get(conversationId);
              const free =
                source &&
                this.#deps.projects.get(source.projectId)?.kind ===
                  "agent_home";
              if (
                parent === undefined &&
                ((free && !project) ||
                  project?.kind === "agent_home" ||
                  project?.archived)
              )
                throw new Refusal(
                  "project_required",
                  "Choose an active code project on the agent's machine. The free chat stays the source.",
                );
              const owns =
                project !== undefined &&
                parent === undefined &&
                (conversationId === undefined || free);
              const askedDirectories = args.strings("directoryIds");
              const legacy = args.strings("projectIds");
              const askedMachineId = args.optionalString("machineId");
              const askedRepoIds = args.strings("repoIds");
              const inferredMachineId =
                askedMachineId ?? this.#machineForAgent(tasks[0]?.assignee);
              const places = board.whereTheyWork({
                parent,
                conversationId,
                projectId: owns ? named : undefined,
                directoryIds: askedDirectories.length
                  ? askedDirectories
                  : this.#deps.projects
                      .legacyDirectories(legacy)
                      .map((one) => one.id),
                machineId: inferredMachineId,
                ...(askedRepoIds.length > 0 ? { repoIds: askedRepoIds } : {}),
              });
              for (const task of tasks)
                if (task.bugReview)
                  task.review = await this.#resolveReview(
                    task.bugReview,
                    task.assignee,
                    task.modelOverride,
                  );
              this.#executorsOn(tasks, places.projectId, places.machineId);
              this.#onThisMachine(
                this.#deps.projects.get(places.projectId),
                places.machineId,
              );
              const workspace = await this.workspaceFor(
                places.projectId,
                places.directoryIds,
              );
              requireHostWorkspace("tasks.create: workspace", asked, workspace);
              return {
                tasks: board.make(
                  {
                    tasks,
                    parent,
                    conversationId,
                    ...(owns ? { projectId: project.id } : {}),
                    directoryIds: places.directoryIds,
                    machineId: places.machineId,
                    ...(askedRepoIds.length > 0
                      ? { repoIds: askedRepoIds }
                      : {}),
                    status: args.optionalString("status"),
                    workspace,
                  },
                  USER,
                ),
              };
            },
          );
        },
      ),

      // An agent's proposal becomes a task: the call is the user pressing "Confirm", and the
      // board still makes it as the user's (`board.make`), in the proposing agent's name. A
      // second confirm of the same row returns the same task, since a second click must not make
      // a second one; a row already discarded is refused (`drafts.ts`).
      op(
        wire,
        "tasks",
        "confirmDraft",
        async (args): Promise<TaskResults["confirmDraft"]> => {
          const conversationId = args.string("conversationId");
          const messageId = args.string("messageId");
          const edits = draftEditsOf(args);
          // A click that arrived twice confirms the same row again: it returns the task the first
          // one made, rather than a second task from one proposal.
          const already = this.#confirmedDraftResult(conversationId, messageId);
          if (already !== undefined) return already;
          const { row, data } = this.#deps.drafts.require(
            conversationId,
            messageId,
          );
          // Who does it: the user's own choice in the form, else the draft's, else the agent that
          // proposed it, which does the work itself.
          const assignee = edits.assignee ?? data.assignee ?? row.agentId ?? "";
          if (assignee === "")
            throw new Refusal(
              "draft_no_executor",
              "this draft names no executor",
              {
                id: messageId,
              },
            );
          const targetProjectId = edits.projectId ?? data.projectId;
          const checkTargetProject = (parentId: string | undefined): void => {
            if (targetProjectId !== undefined) {
              const targetProject = this.#deps.projects.get(targetProjectId);
              if (targetProject === undefined)
                throw new Refusal(
                  "unknown_project",
                  `no project is ${targetProjectId}`,
                  { id: targetProjectId },
                );
              if (targetProject.kind === "agent_home" || targetProject.archived)
                throw new Refusal(
                  "invalid_project",
                  "Choose an active code project outside the agent home directory.",
                  { id: targetProjectId },
                );
            } else if (parentId === undefined) {
              const conv = this.#deps.conversations.get(conversationId);
              const first =
                conv === undefined
                  ? undefined
                  : this.#deps.projects.get(conv.projectId);
              if (first?.kind === "agent_home")
                throw new Refusal(
                  "project_required",
                  "this chat is not bound to a project; choose a target project before creating a task",
                  { id: messageId },
                );
            }
          };
          checkTargetProject(data.parentId);
          const inferredMachineId = this.#machineForAgent(assignee);
          const places = this.board.whereTheyWork({
            ...(data.parentId === undefined ? {} : { parent: data.parentId }),
            conversationId,
            ...(targetProjectId === undefined
              ? {}
              : { projectId: targetProjectId }),
            machineId: inferredMachineId,
          });
          const workspace = await this.workspaceFor(
            places.projectId,
            places.directoryIds,
          );
          requireHostWorkspace(
            "tasks.confirmDraft: edits.workspace",
            edits.requestedWorkspace,
            workspace,
          );
          // Re-check after awaiting directory probing so concurrent clicks never duplicate the task
          // and a project archived in the meantime cannot accept a new task.
          const spec =
            edits.bugReview === undefined ? data.bugReview : edits.bugReview;
          const review = spec
            ? await this.#resolveReview(
                spec,
                assignee,
                edits.modelOverride === undefined && assignee === data.assignee
                  ? data.modelOverride
                  : (edits.modelOverride ?? undefined),
                {
                  frozen: data.bugReviewDispatch,
                  taskTier: data.dispatch?.tier,
                  keepChoice:
                    !!data.bugReview && usesDefaultReviewer(data.bugReview),
                },
              )
            : undefined;
          const raceMade = this.#confirmedDraftResult(
            conversationId,
            messageId,
          );
          if (raceMade !== undefined) return raceMade;
          const latest = this.#deps.drafts.require(conversationId, messageId);
          checkTargetProject(latest.data.parentId);
          const [task] = this.board.make(
            {
              tasks: [
                {
                  review,
                  title: edits.title ?? latest.data.title,
                  description: edits.description ?? latest.data.description,
                  dispatch: latest.data.dispatch,
                  assignee,
                  modelOverride:
                    edits.modelOverride === undefined
                      ? assignee === latest.data.assignee
                        ? latest.data.modelOverride
                        : undefined
                      : (edits.modelOverride ?? undefined),
                  ...(latest.data.base === undefined
                    ? {}
                    : { base: latest.data.base }),
                  ...(latest.data.dependsOn === undefined
                    ? {}
                    : {
                        dependsOn: latest.data.dependsOn.map(
                          (edge): DependencyInput => ({
                            task: edge.taskId,
                            requireDone: edge.requireDone,
                          }),
                        ),
                      }),
                },
              ],
              conversationId,
              ...(latest.data.parentId === undefined
                ? {}
                : {
                    parent: latest.data.parentId,
                    delegated: latest.data.delegated,
                  }),
              ...(targetProjectId === undefined
                ? {}
                : { projectId: targetProjectId }),
              // A task starts in todo or backlog; the draft says which, and the user may say.
              status: landingStatus(
                latest.data,
                edits.status === "backlog" || edits.status === "todo"
                  ? edits.status
                  : undefined,
              ),
              workspace,
              ...(latest.row.agentId === null
                ? {}
                : { madeBy: latest.row.agentId }),
            },
            USER,
          );
          if (task === undefined)
            throw new Refusal("draft_no_task", "the draft made no task", {
              id: messageId,
            });
          const message = this.#deps.drafts.confirmed(latest.row, task);
          wire.pushNow(`conversations.${conversationId}`);
          return { task, message };
        },
      ),

      // The user said no: the row stays on the timeline, saying it makes no task.
      op(wire, "tasks", "discardDraft", (args): TaskResults["discardDraft"] => {
        const conversationId = args.string("conversationId");
        const messageId = args.string("messageId");
        const { row } = this.#deps.drafts.require(conversationId, messageId);
        const message = this.#deps.drafts.discarded(row);
        wire.pushNow(`conversations.${conversationId}`);
        return { message };
      }),

      op(wire, "conversations", "switchTaskAgent", (args) => {
        const id = args.string("conversationId");
        const previous = args.string("previousAgentId");
        const next = args.string("agentId");
        const { engine, agents, projects, store } = this.#deps;
        const chat = engine.conversations.require(id);
        const task = chat.taskId ? board.find(chat.taskId) : undefined;
        const project = task?.projectId
          ? projects.get(task.projectId)
          : undefined;
        if (
          !task ||
          !project ||
          project.kind !== "project" ||
          project.archived ||
          chat.archived ||
          task.archivedAt ||
          board.isPlan(task.id) ||
          project.id !== chat.projectId
        )
          throw new Refusal(
            "task_unavailable",
            "Choose a task with an executor.",
          );
        if (executorOf(task) !== previous || chat.stewardId !== previous)
          throw new Refusal(
            "leader_changed",
            "The executor changed. Select the agent again.",
          );
        if (
          this.#runs.openOf(task.id).length ||
          engine.timeline.active(id).length ||
          this.#questions.waiting(task.id) ||
          engine.queue.inputs(id, null).length
        )
          throw new Refusal(
            "leader_busy",
            "Finish the pending work before switching agents.",
          );
        if (agents.require(next).systemRole)
          throw new Refusal("unknown_agent", "Choose a project agent.");
        const override = args.nullableString("modelOverride");
        if (previous !== next || override !== undefined) {
          const model = scopedModel(agents.require(next), override);
          this.#executorOn(next, project.id, task.machineId ?? undefined);
          store.transaction(() => {
            store.run(
              "UPDATE task SET assignee_agent = ?, model_override = ?, updated_at = ? WHERE id = ?",
              next,
              model ?? null,
              this.#deps.now?.() ?? Date.now(),
              task.id,
            );
            if (previous !== next)
              engine.conversations.switchProjectAgent(id, next);
          });
          wire.pushNow("tasks");
          wire.pushNow(`tasks.${task.id}`);
          wire.pushNow(`conversations.${id}`);
        }
        return { taskId: task.id };
      }),

      op(wire, "tasks", "update", (args): TaskResults["update"] => ({
        task: board.update(
          args.string("taskId"),
          {
            ...fieldsOf(args),
            ...(args.raw("expectedCancelledIds") === undefined
              ? {}
              : { expectedCancelledIds: args.strings("expectedCancelledIds") }),
          },
          USER,
        ),
      })),

      /*
       * A comment's files arrive a chunk at a time, as a message's do (`attachments.ts`): the task
       * is asked for first, so a file is never uploaded for a task that is not there.
       */
      op(wire, "tasks", "attach", async (args) => {
        const taskId = args.string("taskId");
        this.#knownTask(taskId);
        return {
          attachment: await this.#attachments.put(
            { kind: "task", id: taskId },
            {
              uploadId: args.string("uploadId"),
              name: args.string("name"),
              contentType: args.optionalString("contentType"),
              index: args.integer("index"),
              last: args.optionalBoolean("last"),
              data: args.string("data"),
            },
          ),
        };
      }),
      op(wire, "tasks", "unattach", async (args) => {
        const taskId = args.string("taskId");
        this.#knownTask(taskId);
        return {
          removed: await this.#attachments.drop(
            { kind: "task", id: taskId },
            args.string("attachmentId"),
          ),
        };
      }),
      op(
        wire,
        "tasks",
        "attachment",
        async (args) => {
          this.#knownTask(args.string("taskId"));
          const file = await this.#attachments.read(
            args.string("attachmentId"),
          );
          if (file === undefined)
            throw new Refusal("not_found", "there is no such file");
          return {
            contentType: file.attachment.contentType,
            data: (await attachmentBytes(file.path)).toString("base64"),
          };
        },
        { unordered: true },
      ),

      op(wire, "tasks", "delete", (args): TaskResults["delete"] => {
        const taskId = args.string("taskId");
        board.remove(taskId);
        // The task's sessions went with it: what is still open for one is let go, and clients
        // stop following them.
        this.#deps.sessions.forgetTask(taskId);
        return { taskId };
      }),

      op(wire, "tasks", "link", (args): TaskResults["link"] => {
        const conversationId = args.nullableString("conversationId");
        if (conversationId === undefined)
          throw new Error("tasks.link needs conversationId (or null)");
        return {
          task: board.link(args.string("taskId"), conversationId, USER),
        };
      }),

      op(wire, "tasks", "setParent", (args): TaskResults["setParent"] => {
        const parent = args.nullableString("parent");
        if (parent === undefined)
          throw new Error("tasks.setParent needs parent (or null)");
        return { task: board.setParent(args.string("taskId"), parent, USER) };
      }),

      op(wire, "tasks", "list", (args): TaskResults["list"] => ({
        tasks: board.list({ archived: archivedFilterOf(args.raw("archived")) }),
      })),

      // A task with a run that has not ended is refused unless `stopRuns` is set, which stops
      // them first.
      op(wire, "tasks", "archive", (args): TaskResults["archive"] => ({
        task: board.archive(args.string("taskId"), USER, {
          stopRuns: args.optionalBoolean("stopRuns"),
        }),
      })),

      // Stop a run: one that waits never starts, and one that works is told to stop.
      op(
        wire,
        "tasks",
        "skipBugReview",
        async (args): Promise<TaskResults["skipBugReview"]> => ({
          task: await this.#runner.skipBugReview(args.string("taskId")),
        }),
      ),
      op(wire, "tasks", "interrupt", (args): TaskResults["interrupt"] => ({
        task: this.#runner.interrupt(
          args.string("taskId"),
          args.string("runId"),
        ),
      })),

      // A new run, in a session that remembers nothing, on the worktree the task already has.
      op(wire, "tasks", "rerun", (args): TaskResults["rerun"] => {
        const taskId = args.string("taskId");
        return this.#dedup.runSync(
          args.optionalString("clientMutationId"),
          "tasks.rerun",
          { taskId },
          () => {
            const { task, run } = this.#runner.rerun(taskId);
            // A fresh session does not keep waiting on the question the previous run asked.
            this.#questions.cancelPendingOf(
              task.id,
              "the task was started over",
            );
            return { task, run: runViewOf(run) };
          },
        );
      }),

      op(wire, "tasks", "unarchive", (args): TaskResults["unarchive"] => {
        const one = args.optionalString("taskId");
        const ids = [
          ...(one === undefined ? [] : [one]),
          ...args.strings("taskIds"),
        ];
        if (ids.length === 0)
          throw new Error("tasks.unarchive needs taskId or taskIds");
        return { tasks: board.unarchive(ids, USER) };
      }),

      op(
        wire,
        "tasks",
        "addDependency",
        (args): TaskResults["addDependency"] => ({
          task: board.addDependency(
            args.string("taskId"),
            args.string("dependsOn"),
            { requireDone: args.optionalBoolean("requireDone") },
            USER,
          ),
        }),
      ),

      op(
        wire,
        "tasks",
        "removeDependency",
        (args): TaskResults["removeDependency"] => ({
          task: board.removeDependency(
            args.string("taskId"),
            args.string("dependsOn"),
            USER,
          ),
        }),
      ),

      op(wire, "tasks", "setSettings", (args): TaskResults["setSettings"] => {
        const before = this.#advertisedTiers();
        const beforePrompt = this.#dispatchPrompt;
        const settings = saveBoardSettings(
          this.#deps.settings,
          this.#deps.agents,
          {
            defaultBugReviewer: args.raw("defaultBugReviewer"),
            defaultBugReviewerByHost: args.raw("defaultBugReviewerByHost"),
            archiveAfterDays: args.raw("archiveAfterDays"),
            reactToResults: args.raw("reactToResults"),
            autoAnswerAsks: args.raw("autoAnswerAsks"),
            createTasksDirectly: args.raw("createTasksDirectly"),
            draftTimeout: args.raw("draftTimeout"),
            dispatchTiers: args.raw("dispatchTiers"),
            dispatchTiersByHost: args.raw("dispatchTiersByHost"),
            dispatchPrompt: args.raw("dispatchPrompt"),
          },
          this.#deps.primary.id,
        );
        if (
          args.raw("dispatchTiers") !== undefined ||
          args.raw("dispatchTiersByHost") !== undefined ||
          args.raw("dispatchPrompt") !== undefined
        ) {
          this.#dispatchTiers = settings.dispatchTiers ?? {};
          this.#dispatchTiersByHost = settings.dispatchTiersByHost ?? {};
          this.#dispatchPrompt = settings.dispatchPrompt ?? "";
          const after = this.#advertisedTiers();
          // Candidate details never appear in the schema; tier visibility and custom guidance do.
          if (
            before.join(",") !== after.join(",") ||
            (after.length > 0 && beforePrompt !== this.#dispatchPrompt)
          ) {
            for (const refresh of this.#refreshTools) {
              refresh();
            }
          }
        }
        wire.pushNow("tasks");
        // What is due under the new setting is put away now, not at the next hour: the archive
        // says so itself on the board and on each timeline.
        this.#archiver.sweep();
        return { settings };
      }),

      op(
        wire,
        "tasks",
        "workspaceFor",
        async (args): Promise<TaskResults["workspaceFor"]> => {
          const parent = args.optionalString("parent");
          if (parent !== undefined && parent.trim() !== "") {
            const task = board.find(parent);
            if (task?.projectId && task.workspaces.length > 0) {
              return {
                mode: await this.workspaceFor(
                  task.projectId,
                  task.workspaces.map((one) => one.directoryId),
                ),
              };
            }
            return { mode: board.workspaceOf(parent) };
          }
          const conversationId = args.optionalString("conversationId");
          if (conversationId === undefined)
            throw new TypeError(
              "tasks.workspaceFor needs a parent or a conversationId",
            );
          const conversation = this.#deps.conversations.get(conversationId);
          if (conversation === undefined)
            throw new Error("this conversation is gone");
          return {
            mode: await this.workspaceFor(
              conversation.projectId,
              conversation.directoryIds,
            ),
          };
        },
      ),

      // The worktrees of every machine and the rules that take them away (`cleanup.ts`). Eager, so
      // a page draws the list and the settings from `hello`; what a worktree holds is asked by a
      // scan (`workspaces.scan`), which pushes the list as each machine answers.
      publish(
        wire,
        "workspaces",
        {
          list: (): WorkspaceSections["list"] => this.#cleanup.list(),
          settings: (): WorkspaceSections["settings"] =>
            this.#cleanup.settings(),
          report: (): WorkspaceSections["report"] => this.#cleanup.report(),
        },
        { eager: true },
      ),

      op(
        wire,
        "workspaces",
        "scan",
        (): Promise<WorkspacesScanResult> => this.#cleanup.scan(),
      ),

      op(
        wire,
        "workspaces",
        "setSettings",
        (args): WorkspacesSetSettingsResult => {
          const settings = this.#cleanup.setSettings(workspaceSettingsOf(args));
          wire.pushNow("workspaces");
          return { settings };
        },
      ),

      op(
        wire,
        "workspaces",
        "runNow",
        (): Promise<WorkspacesRunNowResult> => this.#cleanup.runNow(),
      ),

      // The worktrees the user picked out of the list: each is read again, and judged again,
      // before it goes (`cleanup.ts`).
      op(
        wire,
        "workspaces",
        "remove",
        (args): Promise<WorkspacesRemoveResult> =>
          this.#cleanup.remove(args.strings("keys"), {
            ...(args.optionalBoolean("discardChanges") === true
              ? { discardChanges: true }
              : {}),
            ...(args.optionalBoolean("discardIgnoredFiles") === true
              ? { discardIgnoredFiles: true }
              : {}),
            ...(args.optionalBoolean("deleteBranches") === true
              ? { deleteBranches: true }
              : {}),
          }),
      ),

      // Safely checkpoint and unmount finished tasks' LayerFS mounts without deleting snapshots.
      op(
        wire,
        "workspaces",
        "unmountFinished",
        (args): Promise<WorkspacesUnmountFinishedResult> =>
          this.#cleanup.unmountFinished(args.optionalString("machineId")),
      ),

      // A task's workspace as its chat's panel reads it (`task-workspace.ts`): the branch and
      // the changes, one file's diff, one file's words, the files walked, and a commit.
      // Read-only lookups are unordered so slow SSH reads never stall other calls on the socket.
      op(
        wire,
        "taskWorkspace",
        "status",
        (args): Promise<TaskWorkspaceResults["status"]> =>
          this.#workspacePanel.status(
            workspaceOwner(args),
            panelDirectory(args),
            args.optionalBoolean("refreshRemote"),
          ),
        { unordered: true },
      ),

      op(
        wire,
        "taskWorkspace",
        "pullRequestProgress",
        async (args) => {
          const taskId = args.string("taskId");
          const directory = panelDirectory(args);
          const progress = await this.#workspacePanel.pullRequestProgress(
            taskId,
            directory,
          );
          return progress.stage
            ? progress
            : (this.#reviewQueue.pending(
                taskId,
                directory,
                args.optionalString("branch"),
              ) ?? progress);
        },
        { unordered: true },
      ),
      op(
        wire,
        "taskWorkspace",
        "queuePullRequest",
        (args) => {
          const taskId = args.string("taskId");
          this.#requireExecutor(taskId);
          return this.#reviewQueue.enqueue(
            taskId,
            panelDirectory(args),
            args.string("branch"),
            args.string("expectedAgentId"),
            args.optionalBoolean("draft") ?? false,
            args.optionalString("previewVersion"),
            args.optionalString("locale"),
          );
        },
        { unordered: true },
      ),
      op(
        wire,
        "taskWorkspace",
        "push",
        (args) =>
          this.#workspacePanel.push(
            args.string("taskId"),
            panelDirectory(args),
            args.optionalString("branch"),
          ),
        { unordered: true },
      ),
      op(
        wire,
        "taskWorkspace",
        "previewPullRequest",
        (args) =>
          this.#workspacePanel.previewPullRequest(
            args.string("taskId"),
            panelDirectory(args),
            {
              branch: args.optionalString("branch"),
              base: args.optionalString("base"),
            },
            args.optionalBoolean("scopeOnly"),
          ),
        { unordered: true },
      ),
      op(
        wire,
        "taskWorkspace",
        "createPullRequest",
        (args) =>
          this.#workspacePanel.createPullRequest(
            args.string("taskId"),
            panelDirectory(args),
            {
              branch: args.optionalString("branch"),
              base: args.optionalString("base"),
              title: args.optionalString("title"),
              body: args.optionalString("body"),
              draft: args.optionalBoolean("draft"),
              previewVersion: args.optionalString("previewVersion"),
              autoCommit: args.optionalBoolean("autoCommit"),
            },
          ),
        { unordered: true },
      ),
      op(
        wire,
        "taskWorkspace",
        "pullRequest",
        (args): Promise<TaskWorkspaceResults["pullRequest"]> => {
          const branch = args.optionalString("branch");
          const refresh = args.optionalBoolean("refresh");
          return this.#workspacePanel.pullRequest(
            workspaceOwner(args),
            panelDirectory(args),
            {
              ...(branch !== undefined ? { branch } : {}),
              ...(refresh !== undefined ? { refresh } : {}),
            },
          );
        },
        { unordered: true },
      ),

      op(wire, "taskWorkspace", "setComparison", (args) =>
        this.#workspacePanel.setComparison(
          workspaceOwner(args),
          panelDirectory(args),
          args.optionalString("branch"),
        ),
      ),

      op(
        wire,
        "taskWorkspace",
        "syncBranch",
        (args): Promise<TaskWorkspaceResults["syncBranch"]> => {
          const strategy = args.string("strategy");
          if (strategy !== "rebase" && strategy !== "merge") {
            throw new Refusal(
              "bad_args",
              "strategy must be 'rebase' or 'merge'",
            );
          }
          return this.#workspacePanel.syncBranch(
            workspaceOwner(args),
            strategy,
            {
              directoryId: panelDirectory(args),
              target: args.optionalString("target"),
              fetchRemote: args.optionalBoolean("fetchRemote"),
            },
          );
        },
      ),

      op(
        wire,
        "taskWorkspace",
        "diff",
        (args): Promise<TaskWorkspaceResults["diff"]> =>
          this.#workspacePanel.diff(
            workspaceOwner(args),
            args.string("path"),
            args.optionalString("from"),
            panelDirectory(args),
            args.optionalString("committed"),
          ),
        { unordered: true },
      ),

      op(
        wire,
        "taskWorkspace",
        "diffBatch",
        (args): Promise<TaskWorkspaceResults["diffBatch"]> => {
          const rawValue = args.raw("items");
          if (!Array.isArray(rawValue))
            throw new Refusal("bad_args", "items must be an array");
          const items = rawValue.flatMap((one: unknown) => {
            if (typeof one !== "object" || one === null) return [];
            const record = one as Record<string, unknown>;
            if (typeof record.path !== "string") return [];
            return [
              {
                path: record.path,
                ...(typeof record.from === "string"
                  ? { from: record.from }
                  : {}),
              },
            ];
          });
          return this.#workspacePanel.diffBatch(
            workspaceOwner(args),
            items,
            panelDirectory(args),
            args.optionalString("committed"),
          );
        },
        { unordered: true },
      ),

      op(
        wire,
        "taskWorkspace",
        "file",
        (args): Promise<TaskWorkspaceResults["file"]> =>
          this.#workspacePanel.file(
            workspaceOwner(args),
            args.string("path"),
            panelDirectory(args),
            args.optionalBoolean("image"),
          ),
        { unordered: true },
      ),

      op(
        wire,
        "taskWorkspace",
        "tree",
        (args): Promise<TaskWorkspaceResults["tree"]> =>
          this.#workspacePanel.tree(workspaceOwner(args), panelDirectory(args)),
        { unordered: true },
      ),

      op(wire, "taskWorkspace", "save", (args) => {
        const text = args.optionalString("text");
        if (text === undefined) throw new Refusal("bad_args", "Missing text");
        return this.#workspacePanel.save(
          workspaceOwner(args),
          args.string("path"),
          args.string("version"),
          text,
          panelDirectory(args),
        );
      }),
      op(
        wire,
        "taskWorkspace",
        "commit",
        (args): Promise<TaskWorkspaceResults["commit"]> =>
          this.#workspacePanel.commit(
            args.string("taskId"),
            args.string("message"),
            panelDirectory(args),
          ),
      ),

      // The workspaces' interactive terminals (`terminal.ts`): a person at a keyboard, not a
      // session tool. Declared only when this machine can open a PTY (`pty.ts`); a host that
      // cannot declares nothing, and the client draws no terminal entry. Every op names the
      // workspace like the panel's others — the host resolves the machine and the directory —
      // and is unordered, so a key does not wait behind the calls around it.
      ...(ptyBackend()
        ? [
            op(
              wire,
              "taskWorkspace",
              "terminalOpen",
              (args): Promise<TaskWorkspaceResults["terminalOpen"]> =>
                this.#terminals.open(
                  workspaceOwner(args),
                  panelDirectory(args),
                  args.optionalInteger("cols"),
                  args.optionalInteger("rows"),
                ),
              { unordered: true },
            ),
            op(
              wire,
              "taskWorkspace",
              "terminalList",
              (args): Promise<TaskWorkspaceResults["terminalList"]> =>
                this.#terminals.list(
                  workspaceOwner(args),
                  panelDirectory(args),
                ),
              { unordered: true },
            ),
            op(
              wire,
              "taskWorkspace",
              "terminalAttach",
              (args): Promise<TaskWorkspaceResults["terminalAttach"]> =>
                this.#terminals.attach(
                  workspaceOwner(args),
                  panelDirectory(args),
                  args.string("terminalId"),
                ),
              { unordered: true },
            ),
            op(
              wire,
              "taskWorkspace",
              "terminalInput",
              (args): Promise<TaskWorkspaceResults["terminalInput"]> =>
                this.#terminals.input(
                  workspaceOwner(args),
                  panelDirectory(args),
                  args.string("terminalId"),
                  args.optionalString("data") ?? "",
                ),
              { unordered: true },
            ),
            op(
              wire,
              "taskWorkspace",
              "terminalResize",
              (args): Promise<TaskWorkspaceResults["terminalResize"]> =>
                this.#terminals.resize(
                  workspaceOwner(args),
                  panelDirectory(args),
                  args.string("terminalId"),
                  args.integer("cols"),
                  args.integer("rows"),
                ),
              { unordered: true },
            ),
            op(
              wire,
              "taskWorkspace",
              "terminalClose",
              (args): Promise<TaskWorkspaceResults["terminalClose"]> =>
                this.#terminals.close(
                  workspaceOwner(args),
                  panelDirectory(args),
                  args.string("terminalId"),
                ),
              { unordered: true },
            ),
          ]
        : []),

      // Embedded workspace browser ops (`taskWorkspace.browser*` and `browserHost.*`).
      registerBrowserOps(wire, this.#browsers),

      // Independent temporary sessions in a task's real working directory.
      op(
        wire,
        "taskWorkspace",
        "sessionCreate",
        async (args): Promise<TaskWorkspaceResults["sessionCreate"]> => ({
          session: await this.#createWorkspaceSession(
            args.string("taskId"),
            panelDirectory(args),
            args.optionalString("agentId"),
            args.optionalString("name"),
            args.optionalString("resumeId"),
          ),
        }),
      ),
      op(wire, "taskWorkspace", "sessionDiscard", (args) => ({
        discarded: this.#deps.conversationDrafts.discard(
          args.string("conversationId"),
          { taskId: args.string("taskId") },
        ),
      })),
      // Thin compatibility shim for older clients: reads persisted task-workspace free chats
      // via `workspace_directory_id` (no longer `conversation_directory`), excluding deleted rows.
      op(
        wire,
        "taskWorkspace",
        "sessionHistory",
        (): TaskWorkspaceResults["sessionHistory"] => ({
          sessions: this.#deps.store.all<WorkspaceSessionInfo & Row>(
            `SELECT c.id AS conversationId, c.workspace_task_id AS taskId,
                  d.id AS directoryId, d.machine_id AS machineId, c.steward_id AS agentId,
                  c.name, c.name_source AS nameSource, c.created_at AS createdAt,
                  c.updated_at AS updatedAt
             FROM conversation c
             JOIN directory d ON d.id = c.workspace_directory_id
            WHERE c.workspace_task_id IS NOT NULL AND c.archived = 0 AND c.deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = c.id AND m.author = 'user')
            ORDER BY c.updated_at DESC, c.rowid DESC`,
          ),
        }),
      ),
      op(
        wire,
        "taskWorkspace",
        "sessionList",
        (args): TaskWorkspaceResults["sessionList"] => ({
          sessions: this.#listWorkspaceSessions(
            args.string("taskId"),
            panelDirectory(args),
          ),
        }),
      ),

      // The user answers a question a task's executor asked. What it means for the task and for
      // the run that asked is `questions.ts`; answering one that is over changes nothing, says so.
      op(
        wire,
        "inbox",
        "answer",
        async (args): Promise<InboxResults["answer"]> => {
          const id = args.string("id");
          const response = responseOf(args.raw("response"));
          const chat = await this.#deps.answerChat?.(id, response);
          if (chat !== undefined) return chat;
          return await this.#questions.answer(id, response);
        },
      ),
      op(
        wire,
        "inbox",
        "review",
        async (args): Promise<InboxResults["review"]> => {
          const taskId = args.string("taskId");
          const id = args.string("id");
          const task = board.find(taskId);
          if (
            !task ||
            task.id !== taskId ||
            task.archivedAt != null ||
            task.status !== "in_review" ||
            (task.projectId !== null &&
              !this.#deps.projects
                .list()
                .some((p) => p.id === task.projectId && !p.archived)) ||
            this.#inbox.review(taskId)?.id !== id
          )
            throw new Refusal(
              "expired",
              "This delivery is no longer awaiting review.",
            );
          const decision = args.string("decision");
          if (decision === "accept")
            board.update(taskId, { status: "done" }, USER);
          else if (decision === "return") {
            const feedback = args.string("feedback").trim();
            if (!feedback) throw new Error("Describe the changes needed.");
            await board.returnForChanges(taskId, feedback, USER);
          } else throw new Error("Expected accept or return.");
          return { taskId };
        },
      ),
      op(wire, "inbox", "markRead", (args): InboxResults["markRead"] => ({
        ids: this.#inbox.markRead(
          args.strings("ids"),
          args.optionalBoolean("unread") === true,
        ),
      })),
      op(wire, "inbox", "archive", (args): InboxResults["archive"] => ({
        ids: this.#inbox.archive(args.strings("ids")),
      })),
      op(wire, "inbox", "unarchive", (args): InboxResults["unarchive"] => ({
        ids: this.#inbox.unarchive(args.strings("ids")),
      })),
      op(wire, "inbox", "snooze", (args): InboxResults["snooze"] => ({
        ids: this.#inbox.snooze(args.strings("ids"), args.integer("until")),
      })),
      op(wire, "inbox", "wake", (args): InboxResults["wake"] => ({
        ids: this.#inbox.wake(args.strings("ids")),
      })),
      op(wire, "inbox", "markAllRead", (): InboxResults["markAllRead"] => ({
        ids: this.#inbox.markAllRead(),
      })),
      op(wire, "inbox", "archiveRead", (): InboxResults["archiveRead"] => ({
        ids: this.#inbox.archiveRead(),
      })),
      op(
        wire,
        "inbox",
        "archiveCompleted",
        (): InboxResults["archiveCompleted"] => ({
          ids: this.#inbox.archiveCompleted(),
        }),
      ),
      op(wire, "inbox", "archiveAll", (): InboxResults["archiveAll"] => ({
        ids: this.#inbox.archiveAll(),
      })),
    ];

    // Runs are taken once everything a run tells is there to be told.
    if (this.#deps.runs !== false) this.#runner.attach();

    return () => {
      if (hourly !== undefined) clearInterval(hourly);
      if (inboxClock !== undefined) clearInterval(inboxClock);
      this.#leaderReports.close();
      this.#offLeaderSettled();
      this.#deps.conversationDrafts.dispose();
      this.#terminals.dispose();
      this.#offSshBrowsers?.();
      void this.#browsers.dispose();
      this.#cleanup.stop();
      this.#archiver.stop();
      this.#runner.detach();
      for (const off of offs.reverse()) off();
    };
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
                AND json_extract(data, '$.event') = 'task_result'
                AND json_extract(data, '$.taskId') = ?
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

function workspaceOwner(args: Args) {
  const task = args.optionalString("taskId");
  const conversationId = args.optionalString("conversationId");
  if (task && conversationId === undefined) return task;
  if (conversationId && task === undefined) return { conversationId };
  throw new Refusal("bad_args", "Specify one task or conversation");
}
