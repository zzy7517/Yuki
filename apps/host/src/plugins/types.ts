import type { HostTool } from "@botiverse/oar/mcp";

/** Capabilities a host plugin declares upfront before activation. */
export type HostPluginCapability =
  | "history:read"
  | "storage:own"
  | "mcp:tools"
  | "prompt:note"
  | "wire:ops";

/** Static identity and declared permissions of a Yuki host plugin. */
export interface HostPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly capabilities: readonly HostPluginCapability[];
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

export type PromptNoteProvider = (
  scope: SessionMemoryScope,
  query: string,
) => Promise<string> | string;

/** Scoped API surface handed to a plugin during `activate(ctx)`. */
export interface HostPluginContext {
  readonly dataDir: string;
  hasCapability(capability: HostPluginCapability): boolean;
  /** Track any cleanup callback (such as a wire op disposer) for automatic teardown. */
  track(disposer: () => void): void;
  /** Register per-session MCP tools; requires `mcp:tools`. */
  registerSessionTools(provider: SessionToolProvider): () => void;
  /** Register a zero-hop prompt note contributor; requires `prompt:note`. */
  registerPromptNote(provider: PromptNoteProvider): () => void;
  warn(line: string): void;
}

/** Lifecycle contract implemented by every Yuki host plugin. */
export interface HostPlugin {
  readonly manifest: HostPluginManifest;
  activate(context: HostPluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

/** Runtime status of a registered host plugin. */
export interface HostPluginStatus {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly capabilities: readonly HostPluginCapability[];
  readonly enabled: boolean;
}
