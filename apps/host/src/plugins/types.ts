import type { HostTool } from "@botiverse/oar/mcp";
import type {
  HostPluginCapability,
  HostPluginView,
} from "@yuki/client-contracts";

export type { HostPluginCapability };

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

/** Lightweight, non-blocking host lifecycle events that plugins may observe. */
export type HostPluginEvent =
  | {
      readonly type: "turn.completed";
      readonly conversationId: string;
      readonly agentId: string;
      readonly messageId?: string;
    }
  | {
      readonly type: "task.activity";
      readonly taskId: string;
      readonly kind: string;
    };

export type HostPluginEventListener = (event: HostPluginEvent) => void;

/** Scoped API surface handed to a plugin during `activate(ctx)`. */
export interface HostPluginContext {
  readonly dataDir: string;
  hasCapability(capability: HostPluginCapability): boolean;
  /** Track any cleanup callback (such as a wire op disposer) for automatic teardown. */
  track(disposer: () => void): void;
  /** Register per-session MCP tools; requires `mcp:tools`. */
  registerSessionTools(
    provider: SessionToolProvider,
    options?: SessionToolRegistrationOptions,
  ): () => void;
  /** Register a zero-hop prompt note contributor; requires `prompt:note`. */
  registerPromptNote(provider: PromptNoteProvider): () => void;
  /** Subscribe to non-blocking host lifecycle events; requires `events:listen`. */
  onEvent(listener: HostPluginEventListener): () => void;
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
