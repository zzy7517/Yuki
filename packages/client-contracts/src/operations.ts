/**
 * The operations: every target the host registers and the client calls, declared once.
 *
 * One list of targets and their actions, with what each reads and what it answers. The host's
 * `op()` (`apps/host/src/wire.ts`) and the client's `host.call`
 * (`apps/client/src/services/host.ts`) both take their words from here, so an action one of them
 * does not have, or an answer of a shape the other does not expect, is a compile error rather
 * than a call that fails at runtime. `test/operations.test.ts` holds this list to the host's own
 * sources.
 *
 * The names are the ones this host registers (`op(wire, <target>, <action>` in `apps/host/src`).
 * What is still to be written down, target by target:
 *
 * - Answers: `usage.refreshPricing` answers `unknown` (the host's own `RefreshResult`,
 *   `usage/pricing.ts`), and so does the reading inside `sessions.breakdown`, which is oar's
 *   shape to give.
 * - Arguments: every target is written down, so the host's reads and the client's calls are
 *   checked against this table.
 */
import type { CallFrame } from "@yuki/client-wire-proto";
import type { ArtifactArgs, ArtifactResults } from "./artifacts";
import type { BrowserHostArgs, BrowserHostResults } from "./browser";
import type { ChannelResults } from "./channels";
import type { CollaborationArgs, CollaborationResults } from "./collaboration";
import {
  COMPUTER_USE_ACTIONS,
  type ComputerUseArgs,
  type ComputerUseResults,
} from "./computer-use";
import type { SessionBreakdownResult } from "./context-usage";
import type {
  HostPluginsArgs,
  HostPluginsResults,
  MarketWatchArgs,
  MarketWatchResults,
} from "./host-plugins";
import type { McpArgs, McpResults } from "./mcp";
import type { MemoryArgs, MemoryResults } from "./memory";
import type { InboxResponse, InboxResults } from "./inbox";
import type {
  AgentArgs,
  AgentResults,
  AttachmentReadChunkArgs,
  AttachmentReadChunkResult,
  ConversationArgs,
  ConversationResults,
  ProjectArgs,
  ProjectResults,
  RelayArgs,
  RelayResults,
  SshHostResults,
  UpgradeArgs,
  UpgradeResults,
} from "./product";
import type { PlacesResults } from "./places";
import type {
  PromptShortcutArgs,
  PromptShortcutResults,
} from "./prompt-shortcuts";
import type { MachinesArgs, MachinesResults } from "./resources";
import type {
  RustAccelerationArgs,
  RustAccelerationResults,
} from "./rust-acceleration";
import type {
  RuntimeProfileArgs,
  RuntimeProfileResults,
} from "./runtime-profiles";
import type { ScheduleArgs, ScheduleResults } from "./schedules";
import type { SkillLibraryArgs, SkillLibraryResults } from "./skill-library";
import type { TaskWorkspaceArgs, TaskWorkspaceResults } from "./task-workspace";
import type {
  BoardTaskStatus,
  TaskArchivedFilter,
  TaskBoardSettings,
  TaskDraftEdits,
  TaskBugReviewSpec,
  TaskDraftTimeout,
  TaskFields,
  TaskResults,
} from "./tasks";
import type { SessionHistoryResult, SessionImage } from "./types";
import type { NativeChildDetail } from "./runtime-inventory";
import type { CustomModelPrice } from "./usage";
import type {
  SubscriptionMachine,
  SubscriptionSource,
} from "./subscription-usage";
import type {
  WorkspacesRemoveResult,
  WorkspacesRunNowResult,
  WorkspacesScanResult,
  WorkspacesSetSettingsResult,
  WorkspacesUnmountFinishedInput,
  WorkspacesUnmountFinishedResult,
} from "./workspaces";

/**
 * Every action the client may call, by target. The wire itself takes any name a plugin brings;
 * this is what this host has.
 */
export const OPERATION_ACTIONS = {
  collaboration: ["list", "cancel"],
  agents: [
    "library",
    "resolveRuntime",
    "setDefault",
    "create",
    "update",
    "delete",
    "runtimes",
    "runtimeAccount",
    "runtimeAdmin",
  ],
  artifacts: [
    "list",
    "get",
    "readText",
    "readChunk",
    "versions",
    "create",
    "createFromWidget",
    "createFromMessage",
    "updateMeta",
    "restoreVersion",
    "delete",
    "restore",
    "exportToWorkspace",
    "diff",
    "kvGet",
    "kvSet",
    "kvDelete",
    "kvClear",
    "kvList",
    "createFromTemplate",
    "readSource",
    "resource",
    "runtime",
    "page",
    "data",
    "storage",
    "comments",
    "openBrowser",
    "lan",
  ],
  attachments: ["readChunk"],
  channels: [
    "pair",
    "confirmPair",
    "rejectPair",
    "add",
    "update",
    "remove",
    "setEnabled",
  ],
  conversations: [
    "create",
    "openProjectChat",
    "discardDraft",
    "setSettings",
    "setArchiveSettings",
    "setReplySuggestions",
    "suggestReply",
    "deleteArchived",
    "regenerateName",
    "tryTitle",
    "setMemory",
    "testMemory",
    "readMemory",
    "readMemoryEvents",
    "searchMemory",
    "listMemoryCache",
    "setMemoryCache",
    "invalidateMemoryCache",
    "restoreMemoryCache",
    "update",
    "invite",
    "remove",
    "setSteward",
    "send",
    "recall",
    "editQueuedLock",
    "editQueuedUnlock",
    "editQueuedSave",
    "deliverNow",
    "stop",
    "retract",
    "commands",
    "dictation",
    "inventory",
    "resetContext",
    "ensureGlobalLeader",
    "switchProjectAgent",
    "setModelOverride",
    "switchTaskAgent",
    "setLeaderInstructions",
    "switchGlobalLeader",
    "answerAsk",
    "retry",
    "rewind",
    "read",
    "history",
    "attach",
    "unattach",
    "attachment",
  ],
  inbox: [
    "review",
    "answer",
    "markRead",
    "archive",
    "unarchive",
    "snooze",
    "wake",
    "markAllRead",
    "archiveRead",
    "archiveCompleted",
    "archiveAll",
  ],
  machines: ["resources"],
  mcp: [
    "add",
    "update",
    "remove",
    "login",
    "completeLogin",
    "logout",
    "check",
    "tools",
    "reconnect",
    "market",
  ],
  memory: [
    "overview",
    "readScope",
    "setNote",
    "removeNote",
    "restoreNote",
    "readEvents",
    "searchSessions",
    "readSession",
  ],
  places: [
    "capabilities",
    "resolve",
    "list",
    "search",
    "mkdir",
    "repos",
    "clone",
    "cancelClone",
    "remember",
    "importRecent",
  ],
  plugins: ["list", "setEnabled", "invokeAction", "runSlash"],
  projects: [
    "create",
    "add",
    "createFresh",
    "update",
    "delete",
    "createEmpty",
    "addDirectory",
    "removeDirectory",
    "reorderDirectories",
    "setPrimaryDirectory",
    "setDirectoryDefaultBranch",
    "files",
    "scanNested",
    "createGit",
    "addRepo",
    "updateRepo",
    "removeRepo",
    "listRemoteBranches",
    "discoverCheckouts",
    "bindCheckout",
    "unbindCheckout",
    "setMachineConfig",
    "convertToGit",
  ],
  prompts: ["create", "update", "delete"],
  layerfs: [
    "status",
    "guide",
    "install",
    "disable",
    "setLimit",
    "installTask",
    "installChat",
  ],
  relay: [
    "status",
    "devices",
    "configure",
    "startLocal",
    "createPairingCode",
    "revokeDevice",
  ],
  computerUse: COMPUTER_USE_ACTIONS,
  runtimeProfiles: ["create", "update", "delete"],
  rustAcceleration: [
    "status",
    "setEnabled",
    "install",
    "update",
    "rollback",
    "uninstall",
  ],
  schedules: [
    "create",
    "update",
    "pause",
    "resume",
    "delete",
    "runNow",
    "runs",
  ],
  skills: [
    "add",
    "remove",
    "read",
    "save",
    "setAgents",
    "resolve",
    "checkUpdate",
    "applyUpdate",
    "addToProject",
    "removeFromProject",
    "probe",
    "install",
    "create",
    "files",
    "readFile",
    "checkUpdates",
    "updateAll",
    "market",
  ],
  sessions: [
    "subagent",
    "exportVoyage",
    "nativeActions",
    "fork",
    "structuredOutput",
    "setGoal",
    "clearGoal",
    "resources",
    "nativeFile",
    "stopTask",
    "breakdown",
    "resync",
    "history",
    "image",
    "nativeChildDetail",
  ],
  sshHosts: [
    "add",
    "update",
    "remove",
    "connect",
    "disconnect",
    "submit",
    "details",
    "sessions",
    "stopSession",
    "test",
    "configHosts",
    "resolveConfigHost",
    "importConfig",
  ],
  /** Plan allowances a machine's own clients report; see `subscription-usage.ts`. */
  subscription: ["refresh", "setMagpie"],
  tasks: [
    "usage",
    "create",
    "createSubtask",
    "confirmDraft",
    "discardDraft",
    "update",
    "attach",
    "unattach",
    "attachment",
    "delete",
    "link",
    "setParent",
    "list",
    "archive",
    "skipBugReview",
    "interrupt",
    "rerun",
    "unarchive",
    "addDependency",
    "removeDependency",
    "setSettings",
    "workspaceFor",
  ],
  taskWorkspace: [
    "status",
    "pullRequest",
    "pullRequestDetails",
    "setComparison",
    "diff",
    "diffBatch",
    "file",
    "tree",
    "search",
    "save",
    "commit",
    "terminalOpen",
    "terminalList",
    "terminalAttach",
    "terminalInput",
    "terminalResize",
    "terminalClose",
    "sessionCreate",
    "sessionDiscard",
    "sessionList",
    "sessionHistory",
  ],
  /** The checkout the host runs from (`product.ts`): checked, brought forward, and ended. */
  upgrade: ["status", "check", "start", "cancel"],
  usage: ["refreshPricing", "setCustomPrice", "deleteCustomPrice"],
  workspaces: ["scan", "setSettings", "runNow", "remove", "unmountFinished"],
} as const;

export type OperationActions = typeof OPERATION_ACTIONS;
/** A target this host registers. */
export type OperationTarget = keyof OperationActions;

/**
 * Embedded browser actions defined ahead of host registration (Wave 1 contract layer).
 *
 * `OperationArgs` and `OperationResults` already expose these actions so clients and host
 * implementations share compile-time contracts immediately. Once `apps/host` registers the
 * `op(wire, ...)` handlers, spread `BROWSER_WORKSPACE_ACTIONS` into
 * `OPERATION_ACTIONS.taskWorkspace` and add `browserHost: BROWSER_HOST_ACTIONS` to
 * `OPERATION_ACTIONS` so the host parity tests enforce them automatically.
 */
export const BROWSER_WORKSPACE_ACTIONS = [
  "browserNodes",
  "browserList",
  "browserOpen",
  "browserClose",
  "browserAttach",
  "browserDetach",
  "browserFrameAck",
  "browserNavigate",
  "browserInput",
  "browserControl",
  "browserConsole",
] as const;

export const BROWSER_HOST_ACTIONS = [
  "register",
  "unregister",
  "reply",
] as const;

export const BROWSER_OPERATION_ACTIONS = {
  taskWorkspace: BROWSER_WORKSPACE_ACTIONS,
  browserHost: BROWSER_HOST_ACTIONS,
} as const;

export type BrowserWorkspaceAction = (typeof BROWSER_WORKSPACE_ACTIONS)[number];
export type BrowserHostAction = (typeof BROWSER_HOST_ACTIONS)[number];
export type BrowserOperationActions = typeof BROWSER_OPERATION_ACTIONS;
export type BrowserOperationTarget = keyof BrowserOperationActions;

/**
 * Every action of every target, answering `unknown`: what `OperationResults` builds on, so a
 * target that forgets an action is caught where it is written rather than where it is called.
 */
type UnknownResults = {
  [T in OperationTarget]: Record<OperationActions[T][number], unknown>;
};

/**
 * What each action answers. A target whose shapes are all written points at its table; one whose
 * shapes are the host's alone says `unknown` per action.
 */
export interface OperationResults extends UnknownResults {
  agents: AgentResults;
  artifacts: ArtifactResults;
  attachments: { readChunk: AttachmentReadChunkResult };
  browserHost: BrowserHostResults;
  collaboration: CollaborationResults;
  channels: ChannelResults;
  computerUse: ComputerUseResults;
  conversations: ConversationResults;
  inbox: InboxResults;
  machines: MachinesResults;
  /** Dynamically registered by the plugin and absent from the static operation list. */
  marketWatch: MarketWatchResults;
  mcp: McpResults;
  memory: MemoryResults;
  places: PlacesResults;
  plugins: HostPluginsResults;
  projects: ProjectResults;
  prompts: PromptShortcutResults;
  layerfs: Record<LayerAction, LayerStatus> & {
    guide: LayerGuide;
    setLimit: LayerUpdateLimitResult;
    installTask: LayerTaskResult;
    installChat: LayerChatResult;
  };
  relay: RelayResults;
  runtimeProfiles: RuntimeProfileResults;
  rustAcceleration: RustAccelerationResults;
  schedules: ScheduleResults;
  sessions: {
    subagent: { id: string };
    exportVoyage: { path: string; count: number };
    nativeActions: {
      fork: boolean;
      structuredOutput: boolean;
    };
    fork: { conversationId: string; name: string; draft?: true };
    structuredOutput: { json: string };
    /** Whether the session took the goal: the runtime's own answer, and false when it has none. */
    setGoal: { set: boolean };
    clearGoal: { cleared: boolean };
    /** What the runtime's own process is using, while the session is open. */
    resources: { resources: { rss: number; processes: number } | null };
    /** The runtime's session file, while the session is open. */
    nativeFile: { path: string | null };
    stopTask: { stopped: boolean };
    /** What its context is made of: host-injected sources plus optional runtime exact breakdown. */
    breakdown: SessionBreakdownResult;
    /** The session was pushed afresh: what a client following one waits for. */
    resync: { session: string };
    history: SessionHistoryResult;
    image: SessionImage;
    nativeChildDetail: NativeChildDetail;
  };
  skills: SkillLibraryResults;
  sshHosts: SshHostResults;
  subscription: {
    /** The machine's readings as they stand after the ask, the one asked and the others kept. */
    refresh: SubscriptionMachine;
    setMagpie: SubscriptionMachine;
  };
  tasks: TaskResults;
  taskWorkspace: TaskWorkspaceResults;
  usage: {
    /** Not written down either: the host's own `RefreshResult` (`usage/pricing.ts`). */
    refreshPricing: unknown;
    setCustomPrice: CustomModelPrice;
    deleteCustomPrice: { removed: boolean };
  };
  upgrade: UpgradeResults;
  workspaces: {
    scan: WorkspacesScanResult;
    setSettings: WorkspacesSetSettingsResult;
    runNow: WorkspacesRunNowResult;
    remove: WorkspacesRemoveResult;
    unmountFinished: WorkspacesUnmountFinishedResult;
  };
}

/**
 * What `target.action` answers. `unknown` for a target or an action this host does not have: the
 * wire carries plugins too, and a client that calls one of theirs knows its own shape.
 */
export type OperationResultOf<
  T extends string,
  A extends string,
> = T extends keyof OperationResults
  ? A extends keyof OperationResults[T]
    ? OperationResults[T][A]
    : unknown
  : unknown;

/**
 * Every action of every target reading `unknown`: what `OperationArgs` builds on, as
 * `UnknownResults` does for answers.
 */
type UnknownArgs = {
  [T in OperationTarget]: Record<OperationActions[T][number], unknown>;
};

/**
 * What each action's `args` are. Only the targets whose fields have been read against the host
 * are here; the rest say `unknown` per action, and the host checks them as it reads them.
 */
export interface OperationArgs extends UnknownArgs {
  agents: AgentArgs;
  artifacts: ArtifactArgs;
  attachments: { readChunk: AttachmentReadChunkArgs };
  browserHost: BrowserHostArgs;
  collaboration: CollaborationArgs;
  channels: ChannelArgs;
  computerUse: ComputerUseArgs;
  conversations: ConversationArgs;
  inbox: InboxArgs;
  machines: MachinesArgs;
  marketWatch: MarketWatchArgs;
  mcp: McpArgs;
  memory: MemoryArgs;
  places: PlaceArgs;
  plugins: HostPluginsArgs;
  projects: ProjectArgs;
  prompts: PromptShortcutArgs;
  layerfs: Record<LayerAction | "guide", { machineId: string }> & {
    setLimit: {
      machineId: string;
      maxWorkspaces: number;
    };
    installTask: {
      machineId: string;
      projectId?: string;
      agentId?: string;
      title: string;
      description: string;
    };
    installChat: {
      machineId: string;
      agentId?: string;
      title?: string;
      locale?: "en" | "zh";
    };
  };
  relay: RelayArgs;
  runtimeProfiles: RuntimeProfileArgs;
  rustAcceleration: RustAccelerationArgs;
  schedules: ScheduleArgs;
  sessions: SessionArgs;
  skills: SkillLibraryArgs;
  sshHosts: SshHostArgs;
  subscription: SubscriptionArgs;
  tasks: TaskArgs;
  taskWorkspace: TaskWorkspaceArgs;
  upgrade: UpgradeArgs;
  usage: UsageArgs;
  workspaces: WorkspaceArgs;
}

/**
 * What `target.action`'s `args` are. `unknown` where the shape is not written down, which is a
 * call the host checks field by field (`Args` in `apps/host/src/wire.ts`).
 */
export type OperationArgsOf<
  T extends string,
  A extends string,
> = T extends keyof OperationArgs
  ? A extends keyof OperationArgs[T]
    ? OperationArgs[T][A]
    : unknown
  : unknown;

/**
 * One call, as a client sends it: the frame with its target, an action of that target, and the
 * args the catalog has. `args` stays optional, as on the wire, for a call that takes none.
 */
export type OperationCall<T extends OperationTarget = OperationTarget> = {
  [A in OperationActions[T][number]]: Omit<
    CallFrame,
    "target" | "action" | "args"
  > & {
    target: T;
    action: A;
    args?: OperationArgsOf<T, A> | undefined;
  };
}[OperationActions[T][number]];

/** Typed call frame for embedded browser operations across `taskWorkspace` and `browserHost`. */
export type BrowserOperationCall<
  T extends BrowserOperationTarget = BrowserOperationTarget,
> = {
  [A in BrowserOperationActions[T][number]]: Omit<
    CallFrame,
    "target" | "action" | "args"
  > & {
    target: T;
    action: A;
    args: OperationArgsOf<T, A>;
  };
}[BrowserOperationActions[T][number]];

/* ------------------------------------------------------------------ tasks */

/** One task of a `tasks.create` batch: what the board reads, as a client writes it. */
export interface NewTaskInput {
  bugReview?: TaskBugReviewSpec;
  title: string;
  /** Public branch suggestion without the host's prefix. */
  branchSlug?: string;
  description?: string;
  /** Who does it: an agent's id, or its name as the user typed it. */
  assignee: string;
  modelOverride?: string;
  dependsOn?: { task: string; requireDone?: boolean }[];
  /** Earlier tasks of the batch it waits for, by index. */
  after?: number[];
  /** An earlier task of the batch it is a subtask of, by index; else the batch's parent. */
  under?: number;
  /** Where its worktree starts (`#N`, a branch or a commit); absent or empty is derived. */
  base?: string;
}

/** What the `tasks` calls read: a task by id, and the fields a change may carry. */
export interface TaskArgs {
  /** `includeSubtasks` counts the subtasks' runs in the totals too. */
  usage: { taskId: string; includeSubtasks?: boolean };
  /**
   * A batch of at least one task. `parent` and `conversationId` say where it goes, and on which
   * of their directories it works; `projectId` is read only for a task made on a project's page,
   * and `directoryIds` narrows either to those directories (a project's primary directory alone
   * when a task is made from the project's page and nothing is named).
   */
  create: {
    tasks: NewTaskInput[];
    parent?: string;
    conversationId?: string;
    projectId?: string;
    /**
     * The directories the tasks work in, the first one first, for a client older than
     * `directoryIds`: each named project stands for its own primary directory, the first one
     * first, so a project the call names is not dropped. A value that is a directory's id is read
     * as that directory.
     */
    projectIds?: string[];
    /**
     * The directories of the task's project it works in, the first one first: its cwd is the
     * first, each has a worktree of its own. Absent is the parent's, else the conversation's, else
     * the project's primary directory. Each has to be one the conversation (or the project) works
     * in (`directory_not_in_project`). A task whose project has no directory cannot be made
     * (`project_has_no_directory`).
     */
    directoryIds?: string[];
    /** Target machine for a cross-machine Git project; inferred from assignee when omitted. */
    machineId?: string;
    /** Repositories of a Git project this task works in, in order; defaults to primary repo. */
    repoIds?: string[];
    status?: BoardTaskStatus;
    /** Optional idempotency key so retries over flaky/relayed links never duplicate tasks. */
    clientMutationId?: string;
  };
  /** One child of the current execution chat. The host keeps the parent running and
   * uses its executor, model and working directories. */
  createSubtask: {
    conversationId: string;
    expectedAgentId: string;
    description: string;
    clientMutationId: string;
  };
  /** The agent's proposal becomes a task, with what the user changed in the form. */
  confirmDraft: {
    conversationId: string;
    messageId: string;
    edits?: TaskDraftEdits;
  };
  discardDraft: { conversationId: string; messageId: string };
  update: {
    taskId: string;
    /** Refuse cancellation if the unfinished descendants differ from those shown for confirmation. */
    expectedCancelledIds?: string[];
  } & TaskFields;
  /**
   * One chunk of a file on its way to the task, in the order of `index`: the protocol a
   * conversation's attachments take (`ConversationArgs["attach"]`).
   */
  attach: {
    taskId: string;
    uploadId: string;
    name: string;
    contentType?: string;
    index: number;
    last?: boolean;
    data: string;
  };
  unattach: { taskId: string; attachmentId: string };
  attachment: { taskId: string; attachmentId: string };
  delete: { taskId: string };
  /** `conversationId` null takes the task out of the conversation it is in. */
  link: { taskId: string; conversationId: string | null };
  /** `parent` null makes it a task of its own. */
  setParent: { taskId: string; parent: string | null };
  list: { archived?: TaskArchivedFilter };
  /** Refused while a run is going, unless `stopRuns` stops it first. */
  archive: { taskId: string; stopRuns?: boolean };
  skipBugReview: { taskId: string };
  interrupt: { taskId: string; runId: string };
  rerun: { taskId: string; clientMutationId?: string };
  /** One id or a list of them, and at least one. */
  unarchive: { taskId?: string; taskIds?: string[] };
  addDependency: { taskId: string; dependsOn: string; requireDone?: boolean };
  removeDependency: { taskId: string; dependsOn: string };
  /**
   * Absent fields keep their setting; what each one means is `TaskBoardSettings`. The draft
   * timeout is a setting of its own, and a call may change one of its fields alone.
   */
  setSettings: Partial<Omit<TaskBoardSettings, "draftTimeout">> & {
    draftTimeout?: Partial<TaskDraftTimeout>;
  };
  /** Where a task made here would work: its parent's or its conversation's own. */
  workspaceFor: { parent?: string; conversationId?: string };
}

/* ------------------------------------------------------------------ inbox */

/** What the `inbox` calls read. `ids` are `InteractionView.id`s. */
export interface InboxArgs {
  review: { taskId: string; id: string } & (
    | { decision: "accept"; feedback?: never }
    | { decision: "return"; feedback: string }
  );
  answer: { id: string; response: InboxResponse };
  /** `unread` also takes back a row its session already read. */
  markRead: { ids: string[]; unread?: boolean };
  archive: { ids: string[] };
  unarchive: { ids: string[] };
  /** `until` is when the rows come back, in milliseconds since the epoch. */
  snooze: { ids: string[]; until: number };
  wake: { ids: string[] };
  markAllRead: Record<string, never>;
  archiveRead: Record<string, never>;
  archiveCompleted: Record<string, never>;
  archiveAll: Record<string, never>;
}

/* ------------------------------------------------------------------ usage */

/** What a usage call reads: pricing refresh or host-persisted custom model price overrides. */
export interface UsageArgs {
  refreshPricing: Record<string, never>;
  setCustomPrice: {
    provider?: string;
    model: string;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite1h?: number;
  };
  deleteCustomPrice: {
    provider?: string;
    model: string;
  };
}

/* -------------------------------------------------------------- subscription */

/**
 * What a subscription call asks: one source of one machine, or every source of it when `source`
 * is absent. `force` asks again inside the time a reading stands; the floor between two asks of
 * one source holds a forced ask off too.
 */
export interface SubscriptionArgs {
  setMagpie: { machineId: string; enabled: boolean };
  refresh: {
    machineId: string;
    source?: SubscriptionSource;
    profileId?: string;
    force?: boolean;
  };
}

/* ------------------------------------------------------------------ agents */

/** Read one remote library, optionally applying a catalog operation before taking its snapshot. */
export type LibraryRequest = {
  machineId: string;
  target: "mcp" | "skills";
  action?: string;
  input?: unknown;
};
export interface LibraryReply {
  sequence: number;
  sections: Record<string, unknown>;
  result?: unknown;
}

export type { AgentArgs };

/* ------------------------------------------------------------------ sessions */

/**
 * What a session call reads. `session` is the record the page follows; `goal` is the one the
 * session is working to, and `tokenBudget` caps what it spends on it.
 */
export interface SessionArgs {
  subagent: {
    session: string;
    action: "spawn" | "send" | "stop" | "close" | "share";
    id?: string;
    text?: string;
    turn?: number;
    runtime?: string;
  };
  exportVoyage: { session: string; confirmed: boolean };
  nativeActions: { session: string };
  fork: { session: string; name: string; messageId?: string };
  structuredOutput: { session: string; prompt: string; schema: string };
  setGoal: {
    session: string;
    objective: string;
    tokenBudget?: number;
    status?: string;
  };
  clearGoal: { session: string };
  resources: { session: string };
  /** The file the session's own program wrote, as a path a person can open. */
  nativeFile: { session: string };
  /** Stop the turn a task's run is under, in this session. */
  stopTask: { session: string; taskId: string };
  /** What the session's context is made of. Set `includeRuntime: false` to read host sources and cached snapshot without invoking the runtime. */
  breakdown: { session: string; includeRuntime?: boolean };
  /** Push the session afresh: what a page following one waits for after a restart. */
  resync: { session: string };
  history: { session: string; beforeSeq?: number; limit?: number };
  /** One picture of a message's, by index (`-1`: the first). */
  image: { session: string; entryId: string; index?: number };
  /** Read-only public detail snapshot and on-demand stream target for one native subagent. */
  nativeChildDetail: {
    session: string;
    childKey: string;
    taskId?: string;
    conversationId?: string;
    afterSeq?: number;
  };
}

/* ------------------------------------------------------------------ workspaces */

/**
 * The worktrees of every machine, and the rules that take them away: `keys` are the ones a person
 * picked out of the list. A removal takes what the rules say it may, and what the call allows it
 * to (`discardChanges`, `discardIgnoredFiles`, `deleteBranches`).
 */
export interface WorkspaceArgs {
  scan: Record<string, never>;
  /** Absent fields keep their setting; null makes one never. */
  setSettings: {
    finished?: boolean;
    merged?: number | null;
    idle?: number | null;
    keepIgnoredFiles?: boolean;
    deleteMergedBranch?: boolean;
  };
  runNow: Record<string, never>;
  remove: {
    keys: string[];
    discardChanges?: boolean;
    discardIgnoredFiles?: boolean;
    deleteBranches?: boolean;
  };
  unmountFinished: WorkspacesUnmountFinishedInput;
}

/* ------------------------------------------------------------------ places */

/** What a place call reads. `machineId` is the machine it is asked of; absent is this host's. */
export interface PlaceArgs {
  capabilities: { machineId?: string | null };
  resolve: { path: string; machineId?: string | null };
  /** `files` lists the files as well as the directories; `path` absent is the machine's home. */
  list: { path?: string; files?: boolean; machineId?: string | null };
  search: {
    query: string;
    limit?: number;
    machineId?: string | null;
  };
  /** A directory of `name` under `parent`, as a folder name the machine accepts. */
  mkdir: { parent: string; name: string; machineId?: string | null };
  /** An empty `query` is the account's own repositories. */
  repos: { query?: string; machineId?: string | null };
  /**
   * A clone into `parent`, named `name` or after the repository. `protocol` is how the account is
   * reached; absent lets git decide.
   */
  clone: {
    url: string;
    parent: string;
    name?: string;
    protocol?: "https" | "ssh";
    branch?: string;
    shallow?: boolean;
    machineId?: string | null;
  };
  cancelClone: { cloneId: string };
  /** A directory a person used: it goes first in the list of them. */
  remember: { path: string; machineId?: string | null };
  importRecent: Record<string, never>;
}

/* ------------------------------------------------------------------ channels */

/** What a channel call reads: one platform's way into a chat. */
export interface PairRequest {
  channelId: string;
  code: string;
  senderId: string;
}

export interface ChannelArgs {
  pair: { channelId: string };
  rejectPair: PairRequest;
  confirmPair: PairRequest;
  add: {
    platform: string;
    name: string;
    token: string;
    appKey?: string;
    /** Who may write through it; empty means nobody. */
    allowedSenders: string[];
    mirror?: boolean;
    enabled?: boolean;
  } & (
    | { conversationId: string; agentId?: never }
    | { agentId: string; conversationId?: never }
  );
  /** Absent fields keep their setting; an empty `allowedSenders` list clears it. */
  update: {
    channelId: string;
    name?: string;
    conversationId?: string;
    /** Explicit repair starts fresh chats without moving history. */
    agentId?: string;
    token?: string;
    appKey?: string;
    allowedSenders?: string[];
    mirror?: boolean;
    enabled?: boolean;
  };
  remove: { channelId: string };
  setEnabled: { channelId: string; enabled: boolean };
}

/* ------------------------------------------------------------------ ssh hosts */

/**
 * What an SSH host call reads. `name` is the label a person gave it, `host` the name or address
 * ssh reaches it at; `port`, `username`, `identityFile`, `proxyCommand` and `jumpHost` are what
 * `~/.ssh/config` would have said. A field the host already has keeps its value unless the call
 * names it, and null clears one.
 */
export interface SshHostArgs {
  add: {
    name?: string;
    host?: string;
    port?: number;
    username?: string;
    identityFile?: string;
    proxyCommand?: string;
    jumpHost?: string;
  };
  update: {
    hostId: string;
    name?: string;
    host?: string;
    port?: number | null;
    username?: string | null;
    identityFile?: string | null;
    proxyCommand?: string | null;
    jumpHost?: string | null;
  };
  remove: { hostId: string };
  connect: { hostId: string };
  disconnect: { hostId: string };
  /** The answer to a question the host asked while connecting (`promptId`), or to one it asked before. */
  submit: { promptId: string; value: string | null };
  details: { hostId: string };
  sessions: { hostId: string };
  stopSession: { hostId: string; sessionId: string };
  test: { hostId: string };
  /** The hosts `~/.ssh/config` names, as this machine reads it. */
  configHosts: Record<string, never>;
  resolveConfigHost: { alias: string };
  /** Take the named ones of `~/.ssh/config` as hosts of this one, all or none. */
  importConfig: { aliases: string[] };
}

/* ------------------------------------------------------------------ providers */

/** One picture a prompt carries, by mime type, base64. */
export interface PromptImage {
  mime: string;
  dataBase64: string;
}

/** The actions this target has. One list, so the wire and the plugin cannot disagree. */
const PROVIDER_ACTIONS = [
  "save",
  "delete",
  "setNetwork",
  "setPrivateNetwork",
  "reload",
  "refresh",
  "discover",
  "check",
  "logos",
  "readBalance",
] as const;

type ProviderAction = (typeof PROVIDER_ACTIONS)[number];
interface ProviderInput {
  id: string;
  name?: string;
  kind?: import("./providers").ProviderKind;
  baseUrl: string;
  /** Write-only; provider summaries expose hasApiKey instead. */
  apiKey?: string | null;
  headers?: import("./types").ProviderHeaders | null;
  models: import("./types").EtaModelConfig[];
}
interface BalanceLine {
  currency: "CNY" | "USD";
  available: string;
}

interface MonthlyUsage {
  usedPercent: number;
  resetsAt?: string;
}

type SourceSummary =
  | {
      source: "provider";
      id: string;
      balanceRevision: string;
      value: { balance: { lines: BalanceLine[] } } | null;
    }
  | {
      source: "account";
      id: string;
      quotaRevision: string | null;
      value: { monthly: MonthlyUsage } | null;
    };

export interface SourceQuota extends MonthlyUsage {
  period: "weekly" | "monthly";
}

export type SourceSummaryUpdate =
  | Extract<SourceSummary, { source: "provider" }>
  | (Omit<Extract<SourceSummary, { source: "account" }>, "value"> & {
      value: { quota: SourceQuota } | null;
    });

export interface SourceSummariesVisit {
  visitId: string;
}

export type SourceSummaryEvent = SourceSummariesVisit & SourceSummaryUpdate;

interface ProviderArgs {
  readBalance: { id: string; refresh?: boolean };
  save: { revision: string; provider: ProviderInput };
  delete: { revision: string; id: string };
  setNetwork: { revision: string } & import("./types").NetworkConfig;
  /**
   * Replace the private-network list and switch. A new entry that is not valid refuses the whole
   * save (`invalid_private_network: <reason> <entry>`); one already in the file is kept as it is.
   */
  setPrivateNetwork: { revision: string; allow: string[]; loopback: boolean };
  reload: Record<string, never>;
  /**
   * List the models a saved provider serves now, with models.dev's facts where its endpoint is an
   * official one. The facts of configured models are brought up to date; nothing is added.
   */
  refresh: { id: string };
  /** Check saved providers (one, or all when `id` is absent): their model list is the probe. */
  check: { id?: string };
  /** The models.dev logo of each source asked about, by the key the caller gave it. */
  logos: { sources: ProviderLogoRequest[] };
  /**
   * Preview unsaved connection values: the model list, with models.dev's facts where the endpoint
   * is an official one. Never writes configuration.
   */
  discover: {
    id?: string;
    revision?: string;
    kind: import("./providers").ProviderKind;
    baseUrl: string;
    apiKey?: string | null;
    headers?: import("./types").ProviderHeaders | null;
  };
}
/** What `providers.discover` answers: the models to offer, and the ones listed but not usable. */
export interface ProviderDiscoverResult {
  models: import("./types").EtaModelConfig[];
  unsupported?: import("./types").UnsupportedModel[];
}
/**
 * What `providers.refresh` answers: every model the provider lists now (configured or not), the
 * ones listed but not usable, and the configured ids its catalog stopped listing (models.dev only).
 */
export interface ProviderRefreshResult extends ProviderDiscoverResult {
  revision: string;
  delisted?: string[];
}
/**
 * One source whose logo is wanted: a models.dev provider id when the caller knows it (a gateway
 * connector), else the base URL, which is matched against the `api` of each models.dev entry.
 */
export interface ProviderLogoRequest {
  key: string;
  id?: string;
  baseUrl?: string;
}
/** What `providers.logos` answers: the SVG of every source that has one, by its key. */
export interface ProviderLogosResult {
  logos: Record<string, string>;
}
/** What `providers.check` answers: the check of every provider it looked at, by id. */
export interface ProviderCheckResult {
  checks: Record<string, import("./types").ProviderCheck>;
}
export type ProviderCall = {
  [A in ProviderAction]: Omit<CallFrame, "target" | "action" | "args"> & {
    target: "providers";
    action: A;
    args: ProviderArgs[A];
  };
}[ProviderAction];

/** An existing or newly queued installation, a missing choice, or a request to recheck status. */
export type LayerTaskResult =
  | { kind: "task"; taskId: string; created: boolean }
  | { kind: "project"; choices: { id: string; name: string }[] }
  | { kind: "worker"; projectId: string }
  | { kind: "changed" };

/** An existing or newly started installation chat, a missing agent choice, or a status change. */
export type LayerChatResult =
  | { kind: "chat"; conversationId: string; created: boolean }
  | { kind: "agent" }
  | { kind: "changed" };

/** Per execution machine. Only future workspace allocation follows this setting. */
export type LayerAction = "status" | "install" | "disable";
export type LayerStatus =
  | "automatic"
  | "enabled"
  | "disabled"
  | "available"
  | "installable"
  | "installing"
  | "unsupported"
  | "needsFuse"
  | "noPackage"
  | "locked"
  | "verifyFailed"
  | "checksumFailed"
  | "downloadFailed"
  | "offline"
  | "upgrade"
  | "failed";

/** Read-only checks on the Worker machine. The client owns all copyable commands. */
export interface LayerChecks {
  system: string;
  manager?: "apt" | "dnf";
  block?: "platform" | "user" | "disk";
  device?: boolean;
  helper?: "ready" | "permissions" | "missing";
}
/** Supported per-daemon workspace mount capacity bounds for LayerFS v2. */
export const LAYERFS_MIN_WORKSPACES = 1;
export const LAYERFS_MAX_WORKSPACES = 256;
export const LAYERFS_DEFAULT_WORKSPACES = 16;

/** Live host-sandbox LayerFS mount slot usage and limit on one machine. */
export interface LayerMountSlots {
  mountedCount: number;
  maxWorkspaces: number;
  daemonRunning: boolean;
}

/** Result of updating a machine's LayerFS max workspaces limit. */
export type LayerUpdateLimitResult =
  | {
      ok: true;
      maxWorkspaces: number;
      slots?: LayerMountSlots;
    }
  | {
      ok: false;
      reason:
        | "invalid"
        | "inUse"
        | "unavailable"
        | "offline"
        | "upgrade"
        | "failed";
      detail?: string;
      slots?: LayerMountSlots;
    };

/** Allocated SQLite file blocks on one machine, across all its projects. */
export interface LayerStorage {
  sharedBytes: number;
  overlays?: { count: number; bytes: number };
}
export interface LayerGuide {
  status: LayerStatus;
  checks?: LayerChecks & {
    installed: boolean;
    storage?: LayerStorage;
    slots?: LayerMountSlots;
  };
  installDir?: string;
  buildDir?: string;
}
