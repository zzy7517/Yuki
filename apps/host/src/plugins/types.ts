import type { HostTool } from "@yuki/runtimes";
import type {
  BoardTaskDetail,
  BoardTaskStatus,
  BoardTaskView,
  HostPluginCapability,
  HostPluginView,
  PluginActionContext,
  PluginActionResult,
  PluginActionScope,
  PluginActionSlotId,
  WorkspaceChangeView,
  WorkspaceDiffView,
  WorkspaceStatusView,
  WorkspaceView,
} from "@yuki/client-contracts";
import type { OpMeta } from "@yuki/host-core/pipe/types";
import type { Args } from "@yuki/host-core/wire";
import type { WorkspacePullRequestDiffReply } from "@yuki/reposcan/workspace-ops";

export type {
  HostPluginCapability,
  PluginActionView,
} from "@yuki/client-contracts";

/** Static identity and declared permissions of a Yuki host plugin. */
export interface HostPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly capabilities: readonly HostPluginCapability[];
  /** Defaults to true; set false when another settings page manages this plugin (e.g. Memory). */
  readonly toggleable?: boolean;
  /** Optional settings section identifier managing activation when `toggleable` is false. */
  readonly managedBy?: string;
}

/** Host-enforced memory visibility for an active turn or session. */
export interface SessionMemoryScope {
  /** Allowed scopes for read/search/query operations, ordered by relevance. */
  readonly scopes: readonly string[];
  /** Primary scope for writes (e.g. L0 hot cache updates). */
  readonly writeScope: string;
  /** Role of the caller, decided strictly by the host. */
  readonly role: "global_leader" | "project_chat" | "task_worker";
}

/** Static or dynamically-resolved conversation ID for a session tool context. */
export type SessionConversationId = string | null | (() => string | null);

/** Context supplied when assembling per-session MCP tools from enabled plugins. */
export interface SessionToolContext {
  readonly agentId: string;
  readonly conversationId: SessionConversationId;
  readonly projectId?: string;
  readonly taskId?: string;
  readonly memoryScope?: SessionMemoryScope;
  /** Resolve current authorized memory scope at tool invocation time. */
  readonly resolveMemoryScope?: () => SessionMemoryScope | undefined;
}

export type SessionToolProvider = (
  context: SessionToolContext,
) => readonly HostTool[];

export interface SessionToolRegistrationOptions {
  /** Concise MCP server instructions included whenever this provider contributes >= 1 tool. */
  readonly instructions?: string;
}

export interface SessionToolBundle {
  readonly tools: readonly HostTool[];
  readonly instructions: readonly string[];
}

export type PromptNoteProvider = (
  scope: SessionMemoryScope,
  query: string,
) => Promise<string> | string;

/** Lightweight read-only domain events emitted by the host for subscribed plugins. */
export type HostPluginDomainEvent =
  | {
      readonly kind: "task:status_changed";
      readonly taskId: string;
      readonly status: BoardTaskStatus;
      readonly at: number;
    }
  | {
      readonly kind: "task:updated";
      readonly taskId: string;
      readonly change: "created" | "changed" | "removed";
      readonly at: number;
    }
  | {
      readonly kind: "workspace:changed";
      readonly taskId?: string;
      readonly directoryId?: string;
      readonly at: number;
    }
  | {
      readonly kind: "conversation:message";
      readonly conversationId: string;
      readonly messageId: string;
      readonly at: number;
    };

export type DomainEventListener = (event: HostPluginDomainEvent) => void;

/** Declarative plugin action registered by an enabled host plugin. */
export interface PluginActionRegistration {
  readonly id: string;
  readonly label: string;
  readonly labelKey?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly slots: readonly PluginActionSlotId[];
  /** Host-intercepted slash command name without leading `/` (never passed to Worker CLI). */
  readonly slash?: string;
  readonly slashHint?: string;
  readonly palette?: boolean;
  readonly compact?: boolean;
  readonly scopes?: readonly PluginActionScope[];
  readonly run: (
    context: PluginActionContext,
  ) => Promise<PluginActionResult> | PluginActionResult;
}

export interface PluginProjectDoc {
  readonly path: string;
  readonly content: string;
}

/** Read-only snapshot of a task workspace across local and SSH hosts. */
export interface PluginWorkspaceSnapshot {
  readonly taskId: string;
  readonly taskNumber: number;
  readonly taskTitle: string;
  readonly taskStatus: BoardTaskStatus;
  readonly executorAgentId: string | null;
  readonly projectId: string | null;
  readonly directoryId: string;
  readonly repoPath: string;
  readonly branch: string | null;
  readonly baseRef: string;
  readonly headSha: string;
  readonly committedSnapshot?: string;
  readonly changes: readonly WorkspaceChangeView[];
  readonly status: WorkspaceStatusView;
  readDiff(path: string, from?: string | null): Promise<WorkspaceDiffView>;
  readDiffs(
    changes: readonly WorkspaceChangeView[],
  ): Promise<readonly WorkspaceDiffView[]>;
  readProjectDocs(): Promise<readonly PluginProjectDoc[]>;
}

/** Controlled read-only workspace and board access exposed to `workspace:read` plugins. */
export interface PluginWorkspaceService {
  readPullRequestDiff(
    taskId: string,
    url: string,
    directoryId?: string,
  ): Promise<WorkspacePullRequestDiffReply>;
  readSnapshot(input: {
    taskId: string;
    directoryId?: string;
    committed?: string;
  }): Promise<PluginWorkspaceSnapshot>;
  resolveTaskId(input: {
    taskId?: string;
    conversationId?: string;
  }): Promise<string | undefined> | string | undefined;
  listTasks(): Promise<readonly BoardTaskView[]> | readonly BoardTaskView[];
  getTask(
    taskId: string,
  ): Promise<BoardTaskDetail | undefined> | BoardTaskDetail | undefined;
  listWorkspaces():
    | Promise<readonly WorkspaceView[]>
    | readonly WorkspaceView[];
}

export interface PluginReviewSessionResult {
  readonly available: boolean;
  readonly reviewerLabel: string;
  readonly reviewerModel: string | null;
  readonly text?: string;
  readonly reason?: string;
}

/** Controlled isolated read-only oneshot session runner exposed to `review:session` plugins. */
export interface PluginReviewSessionService {
  runReadOnly(input: {
    taskId?: string;
    projectId?: string;
    preferredAgentId?: string;
    excludeAgentId?: string;
    prompt: string;
    name: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PluginReviewSessionResult>;
}

/** Optional, connection-scoped replies for a live plugin operation. No broadcast or replay. */
export interface PluginWirePeer {
  readonly id: number;
  emit(name: string, data: unknown): void;
  onDrop(listener: () => void): () => void;
}

export type PluginWireOpHandler = (
  args: Args,
  peer: PluginWirePeer | undefined,
) => unknown;

/** Scoped API surface handed to a plugin during `activate(ctx)`. */
export interface HostPluginContext {
  readonly dataDir: string;
  /** One signal per activation. Revoked before any registered resource is released. */
  readonly signal: AbortSignal;
  hasCapability(capability: HostPluginCapability): boolean;
  /** Track any cleanup callback (such as a timer or db handle) for automatic teardown. */
  track(disposer: () => void): void;
  /** Register per-session MCP tools; requires `mcp:tools`. */
  registerSessionTools(
    provider: SessionToolProvider,
    options?: SessionToolRegistrationOptions,
  ): () => void;
  /** Register a zero-hop prompt note contributor; requires `prompt:note`. */
  registerPromptNote(provider: PromptNoteProvider): () => void;
  /** Register a dynamic wire operation on `target.action`; requires `wire:ops`. */
  registerWireOp(
    target: string,
    action: string,
    handler: PluginWireOpHandler,
    meta?: OpMeta,
  ): () => void;
  /** Register a declarative action (slots + Cmd/Ctrl+K + host-intercepted slash); requires `ui:actions`. */
  registerAction(action: PluginActionRegistration): () => void;
  /** Subscribe to lightweight read-only host domain events; requires `events:read`. */
  onDomainEvent(listener: DomainEventListener): () => void;
  /** Access controlled read-only local/SSH workspace diffs and board facts; requires `workspace:read`. */
  readWorkspace(): PluginWorkspaceService;
  /** Access isolated read-only second-perspective review sessions; requires `review:session`. */
  reviewSession(): PluginReviewSessionService;
  warn(line: string): void;
}

/** Lifecycle contract implemented by every Yuki host plugin. */
export interface HostPlugin {
  readonly manifest: HostPluginManifest;
  activate(context: HostPluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

/** Runtime status of a registered host plugin. */
export type HostPluginStatus = HostPluginView;
