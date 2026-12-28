import type { WorkspaceOp } from "@yuki/reposcan/workspace-file";
import type {
  PullWorkspaceArtifactChunkReply,
  WorkspaceArtifactFileStat,
  WriteWorkspaceArtifactReply,
} from "@yuki/reposcan/workspace-artifact";
import type {
  WorkspaceDiffBatchReply,
  WorkspaceDiffBatchRequest,
  WorkspaceDiffReply,
  WorkspaceDiffRequest,
  WorkspacePullRequestDetailsReply,
  WorkspacePullRequestDetailsRequest,
  WorkspacePullRequestDiffReply,
  WorkspacePullRequestDiffRequest,
  WorkspacePullRequestReply,
  WorkspacePullRequestRequest,
  WorkspaceStatusReply,
  WorkspaceStatusRequest,
} from "@yuki/reposcan/workspace-ops";
/*
 * The wire protocol between the Yuki host and its remote program (`apps/remote`): what a
 * connection carries, framed for `ssh`'s stdio.
 *
 * The framing is orca's first-generation relay's (stablyai/orca, MIT, at the commit in
 * `scripts/vendor/ORCA_COMMIT`; its notice is kept whole in `scripts/vendor/orca-LICENSE`),
 * `src/main/ssh/protocol/remote-frame-protocol.ts`: a 13-byte header, `type` (one byte), `id`
 * (u32 BE), `ack` (u32 BE) and `length` (u32 BE), then the payload. A `Regular` frame carries
 * one JSON-RPC 2.0 message; a `KeepAlive` frame has no payload. orca's relay is not built any
 * more and its desktop side is Electron-bound; the format is a few lines, written out here.
 *
 * `id` is the sender's count of the frames it has sent on this connection (1, 2, 3, ...), so
 * the other end can tell whether anything went missing. `ack` is how many `session.record`
 * frames the sender has applied to its own kernel: the daemon sends records up to a window
 * past what the host has acknowledged, which is the backpressure of this protocol.
 *
 * Before the first frame the relay prints one line, the sentinel, so that the host can tell a
 * live relay from the noise a login script prints, from a relay that found no daemon, and from
 * a machine where the program could not even start.
 *
 * What the frames carry is the methods of `Methods` and the notifications of `Notifications`,
 * named once for both programs, and the refusals' codes (`ErrorCode`).
 */
import type {
  AuthStatus,
  CommandEntry,
  ContextBreakdown,
  InstallationProbeOptions,
  InstallationSnapshot,
  InventoryResult,
  ListModelsResult,
  InputOptions,
  PromptOptions,
  GoalSetOptions,
  McpToolsListChanged,
  ManualCompaction,
  PlacementRequest,
  RawEvent,
  ResumedSessionOptions,
  RuntimeBrand,
  RuntimePlatform,
  Session,
  SessionCapabilities,
  SessionCapabilityDeclaration,
  SessionOptions,
  SessionResources,
  SkillEntry,
  ToolEntry,
  McpServerEntry,
} from "@botiverse/oar";
import type {
  BrowserCloseReason,
  BrowserCommandResult,
  BrowserCursorKind,
  BrowserDownloadState,
  BrowserNodeCloseParams,
  BrowserNodeCloseReply,
  BrowserNodeCommandParams,
  BrowserNodeOpenParams,
  BrowserNodeOpenReply,
  BrowserNodeProbeParams,
  BrowserNodeProbeReply,
  BrowserNodeStreamAckParams,
  BrowserNodeStreamAckReply,
  BrowserNodeStreamAttachParams,
  BrowserNodeStreamAttachReply,
  BrowserNodeStreamDetachParams,
  BrowserNodeStreamDetachReply,
  BrowserSelectOption,
  BrowserTabState,
  LayerAction,
  LayerGuide,
  LayerStatus,
  LayerUpdateLimitResult,
  MachinePlaceOp,
  MachinePlaceReply,
  MachineResourcesView,
  NestedScan,
  RemoteScheduleRun,
  RemoteScheduleSpec,
  RustHostProbe,
  RustSessionActivation,
} from "@yuki/client-contracts";
import type {
  LayerUnmountResult,
  WorktreeInventory,
  ProjectWorkspace,
  Worktree,
  WorktreeFacts,
  WorktreeRemoval,
} from "@yuki/reposcan";
import type { ProjectFilesOp } from "@yuki/reposcan/project-files";
import type {
  RemoteMachineResourceSnapshot,
  RemoteSessionResourceEntry,
} from "./resources";

export type { RemoteMachineResourceSnapshot, RemoteSessionResourceEntry };

/** The protocol's major version: a daemon of another one is not spoken to. */
export const PROTOCOL = 1;

/** Directory name under the user's home where the remote daemon keeps its files. */
export const REMOTE_ROOT_NAME = ".yuki-remote";
/** Unix socket file name for the current protocol major version. */
export const AGENT_SOCKET_NAME = `agent-${PROTOCOL}.sock`;
/** PID file name for the current protocol major version. */
export const AGENT_PID_NAME = `agent-${PROTOCOL}.pid`;
/** Pattern matching a deployed build bundle under `versions/<sha256>.cjs`. */
export const VERSION_BUILD_RE = /\/versions\/[0-9a-f]{64}\.cjs(?:\s|$)/u;

/** What the relay prints first when it is joined to the daemon. */
export const SENTINEL = `YUKI-REMOTE v${PROTOCOL} READY\n`;
/** What it prints instead when there is no daemon to join (`<why>`: `no-daemon`, `socket`). */
export const SENTINEL_REFUSED = `YUKI-REMOTE v${PROTOCOL} REFUSED`;
/** Noise a login script may print before the sentinel. */
export const MAX_PREAMBLE = 64 * 1024;
/** How long the host waits for the sentinel. */
export const SENTINEL_MS = 15_000;
/**
 * How long an idle runtime session stays open before being released: shared between the host's
 * session manager and the remote daemon's unattended reaper.
 */
export const UNATTENDED_SESSION_MS = 10 * 60_000;
/** How long a remote daemon with no sessions and no connected host stays alive before exiting. */
export const DAEMON_IDLE_MS = 15 * 60_000;
/** Default disk WAL journal capacity per session (256 MiB). */
export const DEFAULT_JOURNAL_BYTES = 256 * 1024 * 1024;
/** Default grace window to hold MCP tool calls while the Yuki host is reconnecting/restarting. */
export const DEFAULT_MCP_HOLD_MS = 25_000;

export const HEADER = 13;
export const FrameType = { Regular: 1, Handshake: 2, KeepAlive: 9 } as const;
/**
 * The most one frame's payload may hold (orca's relay allowed 16 MiB; records are far smaller).
 * Kept as a literal so `relay` takes no runtime import from `@yuki/client-contracts`;
 * `protocol.test.ts` checks it equals `REMOTE_MAX_FRAME_BYTES`.
 */
export const MAX_FRAME = 4 * 1024 * 1024;
/**
 * Maximum raw JPEG byte budget for one `browser.frame` daemon notification (256 KiB).
 * Even after base64 expansion (~341 KiB) plus JSON-RPC envelope, a browser frame stays far
 * below `MAX_FRAME` (4 MiB) so screencast traffic never starves `session.record` frames on the
 * shared SSH stdio pipe. Kept as a literal like `MAX_FRAME`; `protocol.test.ts` checks parity
 * with `BROWSER_MAX_FRAME_BYTES`.
 */
export const BROWSER_FRAME_MAX_BYTES = 256 * 1024;
/**
 * Maximum unacknowledged `browser.frame` notifications in flight per `(browserId, viewerId)`
 * stream (`inFlight = 0 | 1`). Intermediate frames are dropped until the host sends
 * `browser.streamAck` for the previous sequence number. `protocol.test.ts` checks parity with
 * `@yuki/client-contracts`'s `BROWSER_STREAM_ACK_WINDOW`.
 */
export const BROWSER_STREAM_ACK_WINDOW = 1;
/** The most an incompletely read frame may leave in the decoder before the connection is bad. */
export const MAX_RETAINED = MAX_FRAME + HEADER + 1024 * 1024;
/** How often each end sends a keepalive frame, and how long without any frame ends the connection. */
export const KEEPALIVE_MS = 5000;
export const TIMEOUT_MS = 20_000;

/** JSON-RPC 2.0 error codes of this protocol (its own codes start at -32001). */
export const ErrorCode = {
  gap: -32_001,
  unknown_session: -32_002,
  unknown_bridge: -32_003,
  unknown_runtime: -32_004,
  runtime_error: -32_005,
  already_exists: -32_006,
  busy: -32_007,
  bad_request: -32_008,
  bridge_disconnected: -32_009,
  /** Embedded browser error codes (additive within `PROTOCOL = 1`). */
  unknown_browser: -32_010,
  browser_unavailable: -32_011,
  browser_policy_denied: -32_012,
  browser_control_conflict: -32_013,
  browser_limit_reached: -32_014,
  browser_timeout: -32_015,
  /** The daemon disposed a failed Leader startup before accepting any prompt. */
  leader_mcp_preload: -32_016,
} as const;

/** One method of the protocol: what it takes, what it answers, and how it may be refused. */
export interface Method<Params, Reply, Errors = never> {
  readonly params: Params;
  readonly reply: Reply;
  /** The codes it is refused with, beyond the protocol's own (`bad_request`, `gap`, `unknown_session`). */
  readonly errors: Errors;
}

/**
 * The methods the host asks of the remote program, and there is no second list of them: this one
 * names the `case`s the daemon dispatches (`daemon/daemon.ts`), what the daemon advertises as its
 * capabilities (`hello.capabilities`), and what the host calls (`ssh/remote.ts`), so a method
 * added, renamed or reshaped on one side does not compile on the other.
 *
 * A reply says what crosses and what the host reads of it, which is less than the daemon holds
 * (`daemon.status` carries its clients, its bridges and its memory; a host reads the sessions).
 * The names and the payloads are the wire: a daemon of this build answers a host of any build of
 * the same `PROTOCOL`, so an entry changes with the protocol's major version and not before.
 */
export interface Methods extends BrowserMethods {
  /** What the daemon is (`self.ts`): asked before anything else, and what the host keeps of it. */
  readonly hello: Method<Record<string, never>, Hello>;
  readonly ping: Method<Record<string, never>, Pong>;
  /** The daemon's own account of itself: its sessions as they stand, and the runtimes it has. */
  readonly "daemon.status": Method<Record<string, never>, DaemonStatus>;
  /** On-demand machine and active-session process-tree resource snapshot. */
  readonly "machine.resources": Method<
    Record<string, never>,
    RemoteMachineResourceSnapshot
  >;
  /** Ask the daemon to go. Updates use ifIdle for an atomic check; only an explicit force can stop active sessions. */
  readonly "daemon.stop": Method<
    { readonly force?: boolean; readonly ifIdle?: boolean },
    { readonly stopping: true; readonly sessions: number },
    typeof ErrorCode.busy
  >;
  /** What a runtime is on the machine (installed, which models, whether it takes the host's tools), its CLI asked there. */
  readonly "runtime.inventory": Method<
    {
      readonly runtimeId: string;
      readonly options?: InstallationProbeOptions;
    },
    Inventory,
    typeof ErrorCode.unknown_runtime
  >;
  readonly "runtime.commands": Method<
    {
      readonly runtimeId: string;
      readonly installation: unknown;
      readonly cwd?: string;
    },
    InventoryResult<CommandEntry>,
    typeof ErrorCode.unknown_runtime
  >;
  readonly "runtime.skills": Method<
    {
      readonly runtimeId: string;
      readonly installation: unknown;
      readonly cwd?: string;
    },
    InventoryResult<SkillEntry>,
    typeof ErrorCode.unknown_runtime
  >;
  readonly "runtime.mcpServers": Method<
    {
      readonly runtimeId: string;
      readonly installation: unknown;
      readonly cwd?: string;
    },
    InventoryResult<McpServerEntry>,
    typeof ErrorCode.unknown_runtime
  >;
  readonly "runtime.dictation": Method<
    {
      runtimeId: string;
      cwd: string;
      input: import("@yuki/client-contracts").DictationInput;
    },
    import("@yuki/client-contracts").DictationReply,
    typeof ErrorCode.unknown_runtime
  >;
  readonly "runtime.tools": Method<
    {
      readonly runtimeId: string;
      readonly installation: unknown;
      readonly cwd?: string;
    },
    InventoryResult<ToolEntry>,
    typeof ErrorCode.unknown_runtime
  >;
  /** `options` is carried and not read there: the runtime's own lists take none yet. */
  readonly "runtime.models": Method<
    {
      readonly runtimeId: string;
      readonly installation: unknown;
      readonly options?: unknown;
    },
    ListModelsResult,
    typeof ErrorCode.unknown_runtime
  >;
  readonly "runtime.library": Method<
    import("@yuki/client-contracts").LibraryRequest,
    import("@yuki/client-contracts").LibraryReply
  >;
  readonly "runtime.admin": Method<
    {
      readonly runtimeId: string;
      readonly request: import("@yuki/client-contracts").RuntimeAdminRequest;
      readonly profile?: RemoteProfileRef;
      /** Optional opaque profile identity tag for local broker sessions prepared by the host. */
      readonly profileId?: string;
    },
    import("@yuki/client-contracts").RuntimeAdminResult,
    typeof ErrorCode.unknown_runtime | typeof ErrorCode.runtime_error
  >;
  readonly "runtime.profilePrepare": Method<
    {
      readonly runtimeId: string;
      readonly profileId: string;
      readonly sharedHostAssets?: boolean;
    },
    { readonly ready: true },
    typeof ErrorCode.unknown_runtime | typeof ErrorCode.runtime_error
  >;
  readonly "runtime.profileRemove": Method<
    {
      readonly runtimeId: string;
      readonly profileId: string;
      readonly force?: boolean;
    },
    {
      readonly removed: boolean;
      readonly credentialsCleared: boolean;
      readonly cleanupStatus?: "cleared" | "unverified" | "failed";
    },
    typeof ErrorCode.unknown_runtime | typeof ErrorCode.runtime_error
  >;
  /** Read redacted Magpie cards, optionally refreshing one known card. */
  readonly "runtime.magpieCards": Method<
    { readonly enabled: boolean; readonly refreshId?: string },
    | import("@yuki/runtimes").MagpieCards
    | import("@yuki/runtimes").MagpieUnread
    | null,
    typeof ErrorCode.unknown_runtime
  >;
  /**
   * One runtime's own plan allowance, read on the machine that holds its sign-in: a snapshot with
   * its pools and windows (`AccountRead` in `@yuki/runtimes`), or that this machine cannot be asked.
   * Nothing is written there, and no sign-in is renewed.
   */
  readonly "runtime.accountUsage": Method<
    {
      readonly runtimeId: string;
      readonly timeoutMs?: number;
      readonly profile?: RemoteProfileRef;
      /** Optional opaque profile identity tag for local broker sessions prepared by the host. */
      readonly profileId?: string;
    },
    import("@yuki/runtimes").AccountRead,
    typeof ErrorCode.unknown_runtime | typeof ErrorCode.runtime_error
  >;
  readonly "runtime.authStatus": Method<
    {
      readonly runtimeId: string;
      readonly installation: unknown;
      readonly options?: unknown;
    },
    AuthStatus,
    typeof ErrorCode.unknown_runtime
  >;
  /** Open a session on the machine; its first records come before the answer (the host's `ssh/runtimes.ts`). */
  readonly "session.start": Method<
    SessionOpening,
    Started,
    | typeof ErrorCode.leader_mcp_preload
    | typeof ErrorCode.gap
    | typeof ErrorCode.already_exists
    | typeof ErrorCode.unknown_runtime
    | typeof ErrorCode.runtime_error
  >;
  /** Read a session's stream again from `afterSeq`: what came since is replayed, or refused `gap`. */
  readonly "session.attach": Method<
    {
      readonly sessionId: string;
      readonly afterSeq: number;
      /** When true, the daemon waits for `mcp.claim` before flushing held bridge traffic. */
      readonly claimBridges?: boolean;
    },
    Attached,
    typeof ErrorCode.gap | typeof ErrorCode.unknown_session
  >;
  /** A control of a session there: its op says which member answers, and the answer is that op's. */
  readonly "session.control": Method<
    Control,
    ControlAnswers[ControlOp],
    | typeof ErrorCode.gap
    | typeof ErrorCode.runtime_error
    | typeof ErrorCode.unknown_session
  >;
  /** The execution machine extracts accounting fields. No paths or raw logs cross SSH. */
  readonly "session.nativeUsage": Method<
    { readonly sessionId: string; readonly profileId?: string },
    readonly import("@yuki/runtimes").NativeUsage[],
    typeof ErrorCode.unknown_session
  >;
  /** Which of the optional members the session has, and what it holds now. */
  readonly "session.members": Method<
    { readonly sessionId: string },
    MembersReply,
    typeof ErrorCode.unknown_session
  >;
  /** Read the runtime's exact context breakdown once, isolated from `session.members`. */
  readonly "session.contextBreakdown": Method<
    { readonly sessionId: string },
    { readonly breakdown: ContextBreakdown | null },
    typeof ErrorCode.unknown_session | typeof ErrorCode.runtime_error
  >;
  /** The daemon's own copy of a session's records, for the host to compare its mirror against. */
  readonly "session.records": Method<
    { readonly sessionId: string },
    { readonly sessionId: string; readonly records: readonly RawEvent[] },
    typeof ErrorCode.unknown_session
  >;
  /** One of a machine's place ops (`@yuki/places`, and the host's own `files`), answered there. */
  readonly "places.serve": Method<
    {
      readonly callId: string;
      readonly op: MachinePlaceOp | ProjectFilesOp | WorkspaceOp;
    },
    MachinePlaceReply
  >;
  /** Stop a place op that is running there (`places.cancel`). */
  readonly "places.cancel": Method<
    { readonly callId: string },
    { readonly cancelled: boolean }
  >;
  /** The repositories inside a folder of the machine, found there by the host's own scan (`@yuki/reposcan`). */
  readonly "repos.scan": Method<
    { readonly path: string },
    NestedScan,
    typeof ErrorCode.runtime_error
  >;
  /** The root of the repository a folder of the machine is in, and whether it is one. */
  readonly "repos.root": Method<
    { readonly path: string },
    { readonly root: string | null; readonly repository: boolean }
  >;
  /** Prepare the linked workspace on the same machine as the project. */
  readonly "project.workspace": Method<
    { readonly projectId: string; readonly directories: readonly string[] },
    ProjectWorkspace,
    typeof ErrorCode.runtime_error
  >;
  /** Git on the machine, for the host's own rules: what came of it, as it ended. */
  readonly "git.run": Method<
    {
      readonly args: readonly string[];
      readonly cwd: string;
      readonly limitMs?: number;
    },
    GitRun
  >;
  /** Full workspace status + branch comparison in a single round-trip on the checkout machine. */
  readonly "workspace.status": Method<
    WorkspaceStatusRequest,
    WorkspaceStatusReply
  >;
  /** Single-file working or committed diff (including untracked files) in one round-trip. */
  readonly "workspace.diff": Method<WorkspaceDiffRequest, WorkspaceDiffReply>;
  /** Multi-file batch diff bounded under `MAX_FRAME` in one round-trip. */
  readonly "workspace.diffBatch": Method<
    WorkspaceDiffBatchRequest,
    WorkspaceDiffBatchReply
  >;
  /** Non-blocking lookup of the PR/MR associated with the checkout's current branch. */
  readonly "workspace.pullRequest": Method<
    WorkspacePullRequestRequest,
    WorkspacePullRequestReply
  >;
  /** Read an explicit, task-linked PR on the machine with the hosting CLI. */
  readonly "workspace.pullRequestDiff": Method<
    WorkspacePullRequestDiffRequest,
    WorkspacePullRequestDiffReply
  >;
  /** On-demand checks and comments for the checked-out branch. */
  readonly "workspace.pullRequestDetails": Method<
    WorkspacePullRequestDetailsRequest,
    WorkspacePullRequestDetailsReply
  >;
  /** A task's worktree on the machine, made by the rules the host applies here (`@yuki/reposcan`). */
  readonly "worktree.create": Method<
    WorktreeMaking,
    Worktree,
    typeof ErrorCode.runtime_error
  >;
  /** Take a task's worktree away there, and its branch where it was asked for. */
  readonly "worktree.remove": Method<
    WorktreeTaking,
    {
      readonly result: WorktreeRemoval;
      /** A requested deletion with no usable branch or checkout returns "none". */
      readonly branch?: "deleted" | "kept" | "none";
    },
    typeof ErrorCode.runtime_error
  >;
  readonly "worktree.layerGuide": Method<
    { readonly packages: import("@yuki/reposcan").LayerPackages },
    LayerGuide,
    typeof ErrorCode.runtime_error
  >;
  readonly "worktree.layerfs": Method<
    {
      readonly action: LayerAction;
      readonly packages: import("@yuki/reposcan").LayerPackages;
    },
    LayerStatus,
    typeof ErrorCode.runtime_error
  >;
  readonly "worktree.captureSnapshot": Method<
    { readonly path: string },
    import("@yuki/reposcan").WorkspaceSnapshot,
    typeof ErrorCode.runtime_error
  >;
  readonly "worktree.verifySnapshot": Method<
    {
      readonly path: string;
      readonly snapshot: import("@yuki/reposcan").WorkspaceSnapshot;
    },
    { mutated: boolean },
    typeof ErrorCode.runtime_error
  >;
  readonly "worktree.layerLimit": Method<
    { readonly maxWorkspaces: number },
    LayerUpdateLimitResult,
    typeof ErrorCode.bad_request | typeof ErrorCode.runtime_error
  >;
  readonly "worktree.unmountLayer": Method<
    { readonly path: string; readonly root?: string },
    LayerUnmountResult,
    typeof ErrorCode.bad_request | typeof ErrorCode.runtime_error
  >;
  readonly "worktree.checkpoint": Method<
    { readonly path: string },
    { readonly saved: boolean },
    typeof ErrorCode.runtime_error
  >;
  readonly "worktree.list": Method<
    { readonly projectPath: string; readonly root?: string },
    { readonly worktrees: readonly string[] },
    typeof ErrorCode.runtime_error
  >;
  /** What a worktree holds, read before anything is done to it (`@yuki/reposcan`'s `cleanup.ts`). */
  readonly "worktree.inspect": Method<
    {
      readonly path: string;
      readonly projectPath?: string;
      readonly base?: string;
      readonly root?: string;
    },
    WorktreeFacts,
    typeof ErrorCode.runtime_error
  >;
  /** Unclaimed worktrees and optional writable layer measurements for the scan. */
  readonly "worktree.leftovers": Method<
    { readonly root?: string; readonly claimed: readonly string[] },
    WorktreeInventory,
    typeof ErrorCode.runtime_error
  >;
  /** A leftover whose repository is gone, removed as plain files: only what git cannot read. */
  readonly "worktree.removeDead": Method<
    { readonly path: string; readonly root?: string },
    { readonly removed: true },
    typeof ErrorCode.runtime_error
  >;
  /** Optional Rust cross-worktree build acceleration (huacnlee/cargo) managed on this machine. */
  readonly "rust.status": Method<
    { readonly checkLatest?: boolean },
    RustHostProbe,
    typeof ErrorCode.runtime_error
  >;
  readonly "rust.install": Method<
    { readonly version?: string },
    RustHostProbe,
    typeof ErrorCode.runtime_error
  >;
  readonly "rust.update": Method<
    { readonly version?: string },
    { readonly probe: RustHostProbe; readonly changed: boolean },
    typeof ErrorCode.runtime_error
  >;
  readonly "rust.rollback": Method<
    { readonly version?: string },
    RustHostProbe,
    typeof ErrorCode.runtime_error
  >;
  readonly "rust.uninstall": Method<
    { readonly removeCache?: boolean },
    RustHostProbe,
    typeof ErrorCode.runtime_error
  >;
  /** Independent scheduled runs persisted and executed locally on this SSH machine. */
  readonly "schedules.bind": Method<
    {
      readonly scope: string;
      readonly localIds: readonly string[];
      /** Only sent to a daemon which advertises schedules.guard. */
      readonly expectedEndpoint?: string;
    },
    { readonly bound: true; readonly endpoint?: string },
    typeof ErrorCode.bad_request
  >;
  /** Optional. An older daemon may keep running plans without supporting protected changes. */
  readonly "schedules.guard": Method<
    | {
        readonly phase: "prepare";
        readonly token: string;
        readonly operation: "pause" | "archive" | "delete";
        readonly ids: readonly string[];
        readonly profileId?: string;
      }
    | { readonly phase: "apply" | "release"; readonly token: string },
    {
      readonly token: string;
      readonly status: "ready" | "busy" | "unknown" | "applied" | "released";
    },
    typeof ErrorCode.bad_request
  >;
  readonly "schedules.sync": Method<
    { readonly schedules: readonly RemoteScheduleSpec[] },
    { readonly synced: number },
    typeof ErrorCode.bad_request
  >;
  readonly "schedules.upsert": Method<
    { readonly schedule: RemoteScheduleSpec },
    { readonly synced: true },
    typeof ErrorCode.bad_request
  >;
  readonly "schedules.delete": Method<
    { readonly id: string },
    { readonly deleted: boolean },
    typeof ErrorCode.bad_request
  >;
  readonly "schedules.runNow": Method<
    { readonly id: string },
    { readonly run: RemoteScheduleRun },
    | typeof ErrorCode.bad_request
    | typeof ErrorCode.busy
    | typeof ErrorCode.runtime_error
  >;
  readonly "schedules.pullRuns": Method<
    { readonly ackRunIds?: readonly string[] },
    {
      readonly runs: readonly RemoteScheduleRun[];
      readonly schedules: readonly RemoteScheduleSpec[];
    },
    typeof ErrorCode.bad_request
  >;
  /** Safely pull one bounded chunk of a workspace file for host artifact ingestion. */
  readonly "artifact.pullChunk": Method<
    ArtifactPullChunkRequest,
    ArtifactPullChunkReply,
    typeof ErrorCode.bad_request | typeof ErrorCode.runtime_error
  >;
  /** Safely write an exported artifact into a workspace path (atomic rename, symlink rejection). */
  readonly "artifact.writeWorkspace": Method<
    ArtifactWriteWorkspaceRequest,
    ArtifactWriteWorkspaceReply,
    typeof ErrorCode.bad_request | typeof ErrorCode.runtime_error
  >;
}

export type ArtifactFileStat = WorkspaceArtifactFileStat;
export type ArtifactPullChunkReply = PullWorkspaceArtifactChunkReply;
export type ArtifactWriteWorkspaceReply = WriteWorkspaceArtifactReply;

export type ArtifactPullChunkRequest = {
  readonly root: string;
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly expectedStat?: ArtifactFileStat;
};

export type ArtifactWriteWorkspaceRequest = {
  readonly root: string;
  readonly path: string;
  readonly dataBase64: string;
  readonly overwrite?: boolean;
};

/**
 * Embedded browser RPC methods served by a remote daemon (`PROTOCOL = 1`, additive).
 *
 * Extended by `Methods` so `daemon.ts`'s exhaustive `{ [M in MethodName]: Handling }` dispatch
 * and `hello.capabilities` advertise them for backward-compatible feature detection against older
 * daemons.
 */
export interface BrowserMethods {
  /** Probe local Chrome/Chromium availability, CJK fonts, sandbox status, and optional loopback attach port. */
  readonly "browser.probe": Method<
    WirePayload<BrowserNodeProbeParams>,
    BrowserNodeProbeReply,
    typeof ErrorCode.bad_request | typeof ErrorCode.runtime_error
  >;
  /** Open a browser tab under a host-issued workspace scope on this SSH machine. */
  readonly "browser.open": Method<
    RemoteBrowserOpenParams,
    BrowserNodeOpenReply,
    | typeof ErrorCode.bad_request
    | typeof ErrorCode.browser_unavailable
    | typeof ErrorCode.browser_policy_denied
    | typeof ErrorCode.browser_limit_reached
    | typeof ErrorCode.runtime_error
  >;
  /** Close one open browser tab on this SSH machine. */
  readonly "browser.close": Method<
    WirePayload<BrowserNodeCloseParams>,
    BrowserNodeCloseReply,
    typeof ErrorCode.unknown_browser | typeof ErrorCode.runtime_error
  >;
  /** Execute one serialized CDP/input/navigation/control command on an open browser tab. */
  readonly "browser.command": Method<
    WirePayload<BrowserNodeCommandParams>,
    BrowserCommandResult,
    | typeof ErrorCode.unknown_browser
    | typeof ErrorCode.bad_request
    | typeof ErrorCode.browser_policy_denied
    | typeof ErrorCode.browser_control_conflict
    | typeof ErrorCode.browser_timeout
    | typeof ErrorCode.runtime_error
  >;
  /** Attach a viewer stream to begin ack-gated `browser.frame` delivery (`BROWSER_STREAM_ACK_WINDOW`). */
  readonly "browser.streamAttach": Method<
    WirePayload<BrowserNodeStreamAttachParams>,
    BrowserNodeStreamAttachReply,
    | typeof ErrorCode.unknown_browser
    | typeof ErrorCode.bad_request
    | typeof ErrorCode.runtime_error
  >;
  /** Detach a viewer stream; when no viewers remain, screencast stops immediately (zero encoding cost). */
  readonly "browser.streamDetach": Method<
    WirePayload<BrowserNodeStreamDetachParams>,
    BrowserNodeStreamDetachReply,
    typeof ErrorCode.unknown_browser
  >;
  /** Acknowledge delivery/rendering of `seq` for `(browserId, viewerId)` so the next frame may be sent. */
  readonly "browser.streamAck": Method<
    WirePayload<BrowserNodeStreamAckParams>,
    BrowserNodeStreamAckReply,
    typeof ErrorCode.unknown_browser | typeof ErrorCode.bad_request
  >;
}

/** A method currently dispatched by the daemon (`daemon/daemon.ts`). */
export type MethodName = keyof Methods;
/** An embedded browser RPC method (`BrowserMethods`). */
export type BrowserMethodName = keyof BrowserMethods;
/** Full protocol method catalog combining core daemon methods and embedded browser methods. */
export type ProtocolMethods = Methods & BrowserMethods;
export type ProtocolMethodName = keyof ProtocolMethods;
/** Worktree operations registered by the daemon's worktree handlers. */
export type WorktreeMethod = Extract<MethodName, `worktree.${string}`>;
/** What a method takes. */
export type ParamsOf<M extends ProtocolMethodName> =
  ProtocolMethods[M]["params"];
/** What a method answers. */
export type ReplyOf<M extends ProtocolMethodName> = ProtocolMethods[M]["reply"];

/**
 * The notifications the host sends the daemon, which nothing answers. The daemon's own
 * (`session.record`, `session.closed`, `places.event`, `mcp.write`, `browser.frame`,
 * `browser.state`, `browser.closed`, ...) flow in the reverse direction (see `DaemonNotifications`
 * for typed daemon -> host notifications).
 */
export interface Notifications {
  /** A client says what it is, as it joins: the relay of a connection, or a CLI's MCP server. */
  readonly "client.hello": {
    readonly kind: string;
    readonly pid?: number;
    readonly ppid?: number;
  };
  /** The CLI's stdio MCP server, asking for the bridge its session was opened with. */
  readonly "mcp.open": {
    readonly bridgeId: string;
    readonly pid?: number;
    readonly ppid?: number;
  };
  /** A JSON-RPC line of that server's, on its way to the host's tools (and back). */
  readonly "mcp.write": { readonly bridgeId: string; readonly data: string };
  readonly "mcp.close": { readonly bridgeId: string; readonly reason?: string };
  /** Sent by the host after registering its local MCP bridges on `session.attach`, flushing held calls. */
  readonly "mcp.claim": { readonly sessionId: string };
  /** A place op the host no longer waits for. */
  readonly "places.cancel": { readonly callId: string };
}

/** A notification of the host's: one of the names in `Notifications`. */
export type NotificationName = keyof Notifications;

export const SCHEDULE_BIND_METHOD = "schedules.bind" satisfies MethodName;
export const SCHEDULE_GUARD_METHOD = "schedules.guard" satisfies MethodName;
/** A pending claim withdrawn before prompt delivery has no completion receipt. */
export const SCHEDULE_RUN_DISCARDED = "schedules.runDiscarded";
export interface ScheduleRunDiscarded {
  readonly scope: string;
  readonly runId: string;
}
export const SCHEDULE_RUN_UPDATED = "schedules.runUpdated";
export type ScheduleRunUpdated = {
  readonly run: RemoteScheduleRun;
  /** Absent on daemons predating schedules.bind. */
  readonly scope?: string;
};

/**
 * Typed daemon -> host push notifications for embedded browser streams.
 *
 * Frame payloads obey `BROWSER_FRAME_MAX_BYTES` (256 KiB raw JPEG) and strict per-viewer
 * `BROWSER_STREAM_ACK_WINDOW` (1 frame in flight) backpressure so they never starve
 * `session.record` traffic on the shared SSH stdio stream.
 */
export interface DaemonNotifications {
  readonly "browser.frame": RemoteBrowserFrameNotification;
  readonly "browser.state": RemoteBrowserStateNotification;
  readonly "browser.selectPopup": RemoteBrowserSelectPopupNotification;
  readonly "browser.download": RemoteBrowserDownloadNotification;
  readonly "browser.closed": RemoteBrowserClosedNotification;
}

/**
 * Extended daemon -> host browser notification map including additive `"browser.opened"` for
 * SSH popup tab adoption (kept separate from `DaemonNotifications` until R3 wires host consumers).
 */
export interface ExtendedDaemonNotifications extends DaemonNotifications {
  readonly "browser.opened": RemoteBrowserOpenedNotification;
}

export const BROWSER_OPENED_NOTIFICATION = "browser.opened";

export type DaemonNotificationName = keyof DaemonNotifications;
export type DaemonNotificationParamsOf<N extends DaemonNotificationName> =
  DaemonNotifications[N];
export type ExtendedDaemonNotificationName = keyof ExtendedDaemonNotifications;
export type ExtendedDaemonNotificationParamsOf<
  N extends ExtendedDaemonNotificationName,
> = ExtendedDaemonNotifications[N];

/** Maps an interface into a plain readonly object type assignable to `Record<string, unknown>` for JSON-RPC framing. */
type WirePayload<T> = { readonly [K in keyof T]: T[K] };

/** Parameters for `browser.open` (adds host-resolved `workspaceRoot` for remote upload containment). */
export type RemoteBrowserOpenParams = WirePayload<
  BrowserNodeOpenParams & {
    /** Host-resolved workspace root on this machine used for `upload` `realpath` containment. */
    readonly workspaceRoot?: string;
  }
>;

/** Daemon -> host notification emitted when a popup tab (`window.open` / `target="_blank"`) is adopted on the remote node. */
export type RemoteBrowserOpenedNotification = WirePayload<
  BrowserNodeOpenReply & {
    readonly scope: string;
  }
>;

/** Daemon -> host notification carrying one ack-gated JPEG screencast frame. */
export type RemoteBrowserFrameNotification = WirePayload<{
  readonly browserId: string;
  readonly viewerId: string;
  readonly seq: number;
  /** Base64-encoded JPEG frame; decoded length MUST NOT exceed `BROWSER_FRAME_MAX_BYTES`. */
  readonly jpegBase64: string;
  readonly width: number;
  readonly height: number;
  readonly cursor?: BrowserCursorKind;
  readonly timestamp: number;
}>;

/** Daemon -> host notification carrying updated tab state. */
export type RemoteBrowserStateNotification = WirePayload<{
  readonly browserId: string;
  readonly state: BrowserTabState;
}>;

/** Daemon -> host notification emitted when a `<select>` popup opens on a remote browser tab. */
export type RemoteBrowserSelectPopupNotification = WirePayload<{
  readonly browserId: string;
  readonly popupId: string;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly multiple: boolean;
  readonly options: readonly BrowserSelectOption[];
}>;

/** Daemon -> host notification emitted when an isolated download starts, completes, or cancels. */
export type RemoteBrowserDownloadNotification = WirePayload<{
  readonly browserId: string;
  readonly downloadId: string;
  readonly filename: string;
  readonly url?: string;
  readonly state: BrowserDownloadState;
  readonly receivedBytes?: number;
  readonly totalBytes?: number;
  readonly message?: string;
}>;

/** Daemon -> host notification emitted when a remote browser tab terminates. */
export type RemoteBrowserClosedNotification = WirePayload<{
  readonly browserId: string;
  readonly reason: BrowserCloseReason;
  readonly message?: string;
}>;

/** What the daemon says of itself, and what the host keeps of it (`RemoteProgram.hello`). */
export interface Hello {
  readonly name: string;
  readonly version: string;
  readonly protocol: number;
  readonly oar: string;
  readonly node: string;
  readonly execPath: string;
  readonly bundle: string;
  readonly sha256: string;
  readonly platform: string;
  readonly arch: string;
  readonly libc: string | null;
  readonly pid: number;
  /** The methods this build answers: `Methods`' names, as the daemon dispatches them. */
  readonly capabilities: readonly string[];
  readonly runtimes: readonly string[];
  /** How the CLIs' environment was taken from the login shell, and whether it was. */
  readonly loginShell: {
    readonly status: string;
    readonly shell: string;
    readonly ms: number;
    readonly timedOut: boolean;
    readonly problem?: string;
    readonly pathSegments: number;
  };
  readonly idleMs: number;
  readonly unattendedMs: number;
  readonly retainBytes: number;
  readonly home: string;
  /** Latest low-frequency CPU / memory / disk snapshot for this machine (additive in PROTOCOL 1). */
  readonly resources?: MachineResourcesView;
  /** The daemon's own process, as it started (`self.ts`, `ownProcess`). */
  readonly own: Record<string, unknown>;
}

/** What `ping` answers: that the daemon is there, and how long it has been. */
export interface Pong {
  readonly pong: number;
  readonly pid: number;
  readonly uptimeMs: number;
}

/** A session the daemon has, as `daemon.status` says of it. */
export interface RemoteSessionStatus {
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly live: boolean;
  /** A turn or background work under way in it, as the runtime there says (not said by a daemon of an earlier build). */
  readonly running?: boolean;
  /** Native tasks can outlive the parent reply and need their own observer after restart. */
  readonly nativeWork?: boolean;
  /** Reported together with nativeWork, so a new host need not infer the role. */
  readonly restricted?: boolean;
  /** Number of unresolved `toApp` interactive requests (questions/approvals) waiting on this session. */
  readonly pendingRequests?: number;
  /** Whether it said what no host has read yet: kept on the machine until one does (the same builds say it). */
  readonly unread?: boolean;
  readonly reason: string | null;
  readonly startedAt?: number;
  readonly ageMs: number;
}

/** A connection the daemon has now: a host's, or a CLI's MCP server (`daemon.ts`, `status()`). */
export interface RemoteClientStatus {
  readonly id: number;
  readonly kind: "host" | "shim";
}

/** The daemon's own account of itself (`daemon.status`), of which the host reads the sessions. */
export interface DaemonStatus {
  readonly sessions: readonly RemoteSessionStatus[];
  readonly clients: readonly RemoteClientStatus[];
  readonly runtimes: readonly string[];
}

/** What `session.start` and `session.attach` say a session has: the face over it is derived from this. */
export interface Members {
  readonly steer: boolean;
  readonly withdraw: boolean;
  readonly stopTask: boolean;
  readonly compact: boolean;
  /**
   * The daemon's control op `compact` exists. Older daemons advertise `compact` from the session
   * member and reject the op, so a host calls it only when this is set.
   */
  readonly compactControl?: boolean;
  readonly answerQuestion: boolean;
  /** The session was opened with native goals. */
  readonly goal?: boolean;
  /** The daemon's control ops `goalSet`, `goalRead` and `goalClear` exist. */
  readonly goalControl?: boolean;
  readonly resources: boolean;
  readonly contextBreakdown: boolean;
  readonly nativeSessionFile: boolean;
  readonly lastModelRequest: boolean;
}

/** What `session.start` answers: what the session is, as the machine opened it. */
export interface Started {
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly capabilities: SessionCapabilities;
  readonly placement: Session["placement"];
  readonly members: Members;
  readonly lastSeq: number;
  /** Whether Rust build acceleration actually took effect on this execution machine. */
  readonly rustAcceleration?: RustSessionActivation;
}

/** Error data carried by `session.start` (`ErrorCode.already_exists`) when a live session for `hostId` already exists. */
export interface SessionAlreadyExistsData {
  readonly sessionId: string;
  /** Whether the live session was launched in restricted Leader mode (`isLeaderLaunch`). */
  readonly restricted?: boolean;
  readonly runtimeId?: string;
  readonly cwd?: string | null;
  /** Isolated account profile id bound to the live session (null for host default). */
  readonly profileId?: string | null;
}

/** What `session.attach` answers: the same of a session the host takes up again, and how far its records were replayed. */
export interface Attached {
  /** Preserve the launch settings used to decide whether the process can be reused. */
  readonly additionalDirectories?: readonly string[];
  readonly rustSignature?: string;
  /** Isolated account profile id bound to the live session (absent for host default). */
  readonly profileId?: string | null;
  /** Outstanding tasks that predate the retained stream. Never transcript or usage. */
  readonly nativeWorkPrefix?: readonly Extract<
    import("@botiverse/oar").Event,
    { kind: "task_started" | "task_updated" }
  >[];
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly capabilities: SessionCapabilities;
  readonly placement: Session["placement"];
  readonly members: Members;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly replayed: number;
  readonly dead: boolean;
  readonly reason: string | null;
  /** Whether the root session currently has an active turn or pending prompt (excludes background subagents). */
  readonly running?: boolean;
  /** The host's tools the session was opened with, by bridge: served again by a host that takes the session up. */
  readonly bridges: readonly {
    readonly bridgeId: string;
    readonly name: string;
  }[];
  /** Unresolved `toApp` interactive requests (user questions / approvals) waiting for a host answer. */
  readonly pendingRequests?: readonly RawEvent[];
}

/** What `session.members` answers. */
export interface MembersReply {
  readonly resources?: SessionResources | { readonly error: string } | null;
  /** Legacy daemons only; newer daemons serve this via `session.contextBreakdown`. */
  readonly contextBreakdown?:
    | ContextBreakdown
    | { readonly error: string }
    | null;
  readonly nativeSessionFile?: string | { readonly error: string } | null;
  readonly model: unknown;
  readonly effort: unknown;
  readonly usage: unknown;
  readonly contextUsage: unknown;
  readonly status: unknown;
  readonly dead: boolean;
  readonly reason: string | null;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

/**
 * What a control that writes a request and a response on the stream answers: the outcome's words,
 * and the id of the request record the host reads its pair from in its mirror. The records
 * themselves stay on the machine (they are its stream, which the host mirrors).
 */
export interface ToldOutcome {
  readonly kind: "accepted" | "rejected";
  readonly seq: number;
  /** The request record's id; absent where the runtime wrote no request (a `dispose` of a session that had none). */
  readonly requestId?: string;
  readonly code?: string;
  readonly reason?: string;
  readonly failure?: unknown;
}

/** What `compact` answers: which way the compaction went, and why where it did not. */
export interface Compacted {
  readonly kind: Awaited<ReturnType<NonNullable<Session["compact"]>>>["kind"];
  readonly code?: string;
  readonly reason?: string;
}

/** What answering the question a session is held on says (`Session["answerQuestion"]`). */
export type AnswerOutcome = Awaited<
  ReturnType<NonNullable<Session["answerQuestion"]>>
>;

type TextArgs<Options> = {
  readonly input: string;
  readonly options?: Options | undefined;
};
type NoArgs = Record<string, never>;

/** Operation-specific payloads of session.control. The wire uses value for both kinds of id. */
interface Controls {
  readonly prompt: Method<TextArgs<PromptOptions>, ToldOutcome>;
  readonly steer: Method<TextArgs<InputOptions>, ToldOutcome>;
  readonly queue: Method<TextArgs<InputOptions>, ToldOutcome>;
  readonly withdraw: Method<{ readonly value: string }, ToldOutcome>;
  readonly stopTask: Method<{ readonly value: string }, ToldOutcome>;
  readonly abort: Method<NoArgs, ToldOutcome>;
  readonly dispose: Method<NoArgs, ToldOutcome>;
  readonly goalSet: Method<{ readonly options: GoalSetOptions }, ToldOutcome>;
  readonly goalRead: Method<NoArgs, ToldOutcome>;
  readonly goalClear: Method<NoArgs, ToldOutcome>;
  readonly compact: Method<NoArgs, Compacted>;
  readonly answerQuestion: Method<
    {
      readonly requestId: string;
      readonly answer: Parameters<NonNullable<Session["answerQuestion"]>>[1];
    },
    AnswerOutcome
  >;
}

export type ControlOp = keyof Controls;
export type ControlArgs = { readonly [O in ControlOp]: Controls[O]["params"] };
export type ControlAnswers = {
  readonly [O in ControlOp]: Controls[O]["reply"];
};

export type ControlCommand<O extends ControlOp> = {
  [K in O]: { readonly op: K } & (ControlArgs[K] extends NoArgs
    ? { readonly args?: NoArgs }
    : { readonly args: ControlArgs[K] });
}[O];

/** A repeated clientOperationId must carry the same fingerprint of the op and its arguments. */
export type ControlCall<O extends ControlOp> = ControlCommand<O> & {
  readonly sessionId: string;
  readonly clientOperationId?: string;
  readonly payloadFingerprint?: string;
};

export type Control = ControlCall<ControlOp>;

/** Opaque isolated profile reference sent over remote daemon RPC (no paths or credentials). */
export interface RemoteProfileRef {
  readonly id: string;
  readonly sharedHostAssets?: boolean;
}

/** What `session.start` takes: a session for one of the host's, on one of the machine's runtimes. */
export type SessionOpening = {
  readonly rustSignature?: string;
  readonly runtimeLibrary?: boolean;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly placement?: "auto" | "shared" | "isolated";
  /** Isolated account profile to resolve on the execution machine. */
  readonly profile?: RemoteProfileRef;
  /** Optional opaque profile identity tag for local broker sessions prepared by the host. */
  readonly profileId?: string;
  /** What the runtime is there, as `runtime.inventory` said of it. */
  readonly installation: unknown;
  readonly options?: SessionOptions;
  /** The host's tools the session needs, by bridge: each becomes an MCP server the CLI starts there (`mcp-shim.ts`). */
  readonly mcp?: readonly {
    readonly name: string;
    readonly bridgeId: string;
  }[];
  /** Ask the execution machine to resolve and inject its private huacnlee/cargo env for this session. */
  readonly rustAcceleration?: {
    readonly enabled: boolean;
    readonly includePromptHint?: boolean;
  };
};

/** What `worktree.create` takes: a task's worktree, under the machine's root unless one is named. */
export type WorktreeMaking = {
  readonly branchName?: string;
  readonly reservedBranches?: readonly string[];
  readonly baseTaskNumber?: number;
  readonly projectPath: string;
  readonly projectId: string;
  readonly number: number;
  readonly root?: string;
  /** The branch (or commit) it starts at; absent resolves the default remote branch (or HEAD). */
  readonly base?: string;
  /** Project-configured default branch name, preferred when `base` is omitted. */
  readonly defaultBranch?: string;
  /** The remote bound to this machine's checkout, if any. */
  readonly remoteName?: string;
  /** The branch an earlier run of the task made its worktree on, where it was there and is gone. */
  readonly known?: string;
  /** False for a project after the task's first: its directory is `task-<N>-<mark>`. */
  readonly primary?: boolean;
  /** A checkout an earlier run left, used while it is still there. */
  readonly place?: string;
};

/** What `worktree.remove` takes: which worktree, and how much of it goes. */
export type WorktreeTaking = {
  readonly path: string;
  readonly projectPath?: string;
  readonly branch?: string;
  readonly base?: string;
  readonly discardChanges?: boolean;
  readonly deleteBranch?: boolean;
  readonly root?: string;
};

/** What the machine's runtime is, as `runtime.inventory` asks it there (its CLI's own `--version` runs there, not here). */
export interface Inventory {
  readonly id: string;
  readonly brand: RuntimeBrand;
  readonly execution: "process" | "in_process" | null;
  readonly placement: PlacementRequest;
  readonly minVersion?: string;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
  readonly installation: InstallationSnapshot | undefined;
  readonly refusedSessionOptions?: Record<string, string>;
  readonly resumedSessionOptions?: ResumedSessionOptions;
  readonly mcpToolsListChanged?: McpToolsListChanged;
  readonly manualCompaction?: ManualCompaction;
  readonly capabilities?: SessionCapabilityDeclaration;
  readonly has: {
    readonly listModels: boolean;
    readonly authStatus: boolean;
    readonly install: boolean;
    readonly login: boolean;
  };
}

/** What `git.run` answers: what git said, as it ended. */
export interface GitRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** More was said than one answer holds: what came is kept, cut. */
  readonly tooMuch: boolean;
  readonly missing: boolean;
  readonly ms: number;
}

export interface Frame {
  readonly type: number;
  readonly id: number;
  readonly ack: number;
  readonly payload: Buffer;
}

export type JsonRpcId = number | string | null;
export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}
export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcResponse
  | JsonRpcNotification;

export function encodeFrame(
  type: number,
  id: number,
  ack: number,
  payload: Buffer | string,
): Buffer {
  const body =
    typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  if (body.length > MAX_FRAME) {
    throw new Error(`frame too large: ${body.length} > ${MAX_FRAME}`);
  }
  const header = Buffer.alloc(HEADER);
  header[0] = type;
  header.writeUInt32BE(id >>> 0, 1);
  header.writeUInt32BE(ack >>> 0, 5);
  header.writeUInt32BE(body.length, 9);
  return Buffer.concat([header, body]);
}

export function encodeJson(
  message: JsonRpcMessage,
  id: number,
  ack: number,
): Buffer {
  return encodeFrame(FrameType.Regular, id, ack, JSON.stringify(message));
}

/** Check the envelope here; the receiving method owns validation of its parameters. */
function isRpcMessage(raw: unknown): raw is JsonRpcMessage {
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("jsonrpc" in raw) ||
    raw.jsonrpc !== "2.0"
  ) {
    return false;
  }
  if ("id" in raw && typeof raw.id !== "number") {
    return false;
  }
  if ("method" in raw) {
    return typeof raw.method === "string";
  }
  if (!("id" in raw)) {
    return false;
  }
  if (!("error" in raw) || raw.error === undefined) {
    return true;
  }
  const error = raw.error;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "number" &&
    "message" in error &&
    typeof error.message === "string"
  );
}

/** One frame's payload as a message; what is not JSON-RPC 2.0 throws. */
export function parseJson(payload: Buffer): JsonRpcMessage {
  const message: unknown = JSON.parse(payload.toString("utf8"));
  if (!isRpcMessage(message)) {
    throw new Error("not JSON-RPC 2.0: invalid envelope");
  }
  return message;
}

/** Whether a frame carries a JSON-RPC payload (Regular or Handshake). */
export function isJsonFrame(frame: Pick<Frame, "type">): boolean {
  return frame.type === FrameType.Regular || frame.type === FrameType.Handshake;
}

/** Drain every complete frame available from `chunk` out of `decoder`. */
export function decodeAllFrames(decoder: FrameDecoder, chunk: Buffer): Frame[] {
  const frames = [...decoder.feed(chunk)];
  while (decoder.hasPending) {
    frames.push(...decoder.flush());
  }
  return frames;
}

interface FrameDecoderOptions {
  /** Called when the decoder has more complete frames than it hands out in one feed(). */
  pause?: () => void;
  resume?: () => void;
  /** Complete frames handed out per feed() before pausing, so one connection cannot monopolize the loop. */
  maxFramesPerTurn?: number;
}

/**
 * Incremental reader of the framing. Synchronous: `feed()` returns every complete frame in
 * order. Past `maxFramesPerTurn` the frames left stay buffered and `pause()` is called once;
 * the caller goes on with `flush()`, which hands out the rest and calls `resume()` when drained.
 * A frame announcing more than `MAX_FRAME` bytes, or more than `MAX_RETAINED` bytes held, is an
 * error: the connection is not usable and must be reopened.
 */
export class FrameDecoder {
  #buffer: Buffer = Buffer.alloc(0);
  #paused = false;
  readonly maxFramesPerTurn: number;
  readonly #pause: (() => void) | undefined;
  readonly #resume: (() => void) | undefined;
  constructor(options: FrameDecoderOptions = {}) {
    this.maxFramesPerTurn = options.maxFramesPerTurn ?? 256;
    this.#pause = options.pause;
    this.#resume = options.resume;
  }

  /** Bytes held right now. */
  get buffered(): number {
    return this.#buffer.length;
  }

  reset(): void {
    this.#buffer = Buffer.alloc(0);
    this.#paused = false;
  }

  feed(chunk: Buffer): Frame[] {
    if (chunk.length > 0) {
      this.#buffer =
        this.#buffer.length === 0
          ? chunk
          : Buffer.concat([this.#buffer, chunk]);
    }
    if (this.#buffer.length > MAX_RETAINED) {
      throw new Error(
        `frame decoder retained-input limit exceeded: ${this.#buffer.length}`,
      );
    }
    return this.take();
  }

  /** Hand out frames left buffered by an earlier `feed()`. */
  flush(): Frame[] {
    const frames = this.take();
    if (this.#paused && this.#buffer.length < HEADER) {
      this.#paused = false;
      this.#resume?.();
    }
    return frames;
  }

  /** A complete frame is waiting: the caller should keep flushing. */
  get hasPending(): boolean {
    return (
      this.#buffer.length >= HEADER &&
      this.#buffer.length >= HEADER + (this.#buffer.readUInt32BE(9) ?? 0)
    );
  }

  take(): Frame[] {
    const frames: Frame[] = [];
    while (this.#buffer.length >= HEADER) {
      const length = this.#buffer.readUInt32BE(9) ?? 0;
      if (length > MAX_FRAME) {
        throw new Error(`frame payload too large: ${length}`);
      }
      if (this.#buffer.length < HEADER + length) {
        break;
      }
      const type = this.#buffer[0] ?? 0;
      const id = this.#buffer.readUInt32BE(1) ?? 0;
      const ack = this.#buffer.readUInt32BE(5) ?? 0;
      const payload = Buffer.from(
        this.#buffer.subarray(HEADER, HEADER + length),
      );
      this.#buffer = this.#buffer.subarray(HEADER + length);
      frames.push({ type, id, ack, payload });
      if (
        frames.length >= this.maxFramesPerTurn &&
        this.#buffer.length >= HEADER
      ) {
        if (!this.#paused) {
          this.#paused = true;
          this.#pause?.();
        }
        break;
      }
    }
    return frames;
  }
}

/** What came of reading for the sentinel. */
type SentinelRead =
  | { readonly kind: "ready"; readonly rest: Buffer; readonly preamble: string }
  | { readonly kind: "waiting" }
  | {
      readonly kind: "refused";
      readonly line: string;
      readonly preamble: string;
    };

/**
 * Reads the first lines for the sentinel, or what was said instead. What a login script prints
 * to stdout before it is stepped over and kept for the Details (bounded: a stream of noise with
 * no sentinel in it is a refusal); the relay's own refusal line is one too, with its why.
 */
export class SentinelReader {
  #buffer = Buffer.alloc(0);
  #done = false;
  /** What was printed before the sentinel, a line each, for the Details. */
  preamble = "";

  get done(): boolean {
    return this.#done;
  }

  feed(chunk: Buffer): SentinelRead {
    if (this.#done) {
      return { kind: "ready", rest: chunk, preamble: "" };
    }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const cut = this.#buffer.indexOf(0x0a);
      if (cut === -1) {
        if (this.#buffer.length + this.preamble.length > MAX_PREAMBLE) {
          this.#done = true;
          return {
            kind: "refused",
            line: "",
            preamble: `${this.preamble}(no sentinel within ${MAX_PREAMBLE} bytes)\n`,
          };
        }
        return { kind: "waiting" };
      }
      const line = this.#buffer
        .subarray(0, cut)
        .toString("utf8")
        .replace(/\r$/u, "");
      const rest = this.#buffer.subarray(cut + 1);
      if (line === SENTINEL.trim()) {
        this.#done = true;
        return { kind: "ready", rest, preamble: this.preamble };
      }
      if (line.startsWith(SENTINEL_REFUSED)) {
        this.#done = true;
        return {
          kind: "refused",
          line: line.slice(SENTINEL_REFUSED.length).trim(),
          preamble: this.preamble,
        };
      }
      this.preamble = `${this.preamble}${line}\n`;
      this.#buffer = rest;
      if (this.preamble.length > MAX_PREAMBLE) {
        this.#done = true;
        return {
          kind: "refused",
          line: "",
          preamble: `${this.preamble}(no sentinel within ${MAX_PREAMBLE} bytes)\n`,
        };
      }
    }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
