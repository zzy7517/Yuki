import type { TaskWorkspaceMode } from "@yuki/client-contracts";
import type { HostSchedules } from "../schedules";
import type { ConversationToolDeps } from "./conversation-tools";
import type { RuntimeBindings } from "../runtime-bindings";
import type { HostRuntimesReader } from "./discovery";
import type { Engine } from "../conversations/engine";
import type { Store } from "@yuki/host-core/store";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Agents } from "../agents";
import type { Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import type { Projects } from "../projects";
import type { Conversations } from "../conversations/store";
import type { TaskDrafts } from "./drafts";
import type { HostTool } from "@botiverse/oar/mcp";
import type { Settings } from "../settings";
import type { RunSessions } from "./conversation";
import type { Sessions } from "../sessions";
import type { MachineRecord } from "../machines";
import type { MachineOf } from "../machine-work";
import type { SshHosts } from "../ssh/hosts";
import type { LocalDaemon } from "../local-daemon";
import type { PriceCatalog } from "../usage/pricing";
import type { ConversationDrafts } from "../conversations/drafts";
import type { TaskBrowsersDeps } from "./browser";
import type { LeaderReportBatchConfig } from "./leader-report-batcher";
import type { LeaderFactsDelta } from "./leader-facts-delta";

export interface TaskServices {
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
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: LeaderReportBatchConfig | undefined;
  /** Optional Leader facts delta store so `get_task` advances read cursors on full reads. */
  factsDelta?: Pick<LeaderFactsDelta, "markTaskRead"> | undefined;
}

export type WorkspaceFor = (
  projectId: string,
  directoryIds: readonly string[],
) => Promise<TaskWorkspaceMode>;
