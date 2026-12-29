import type { ContextSaved } from "./context";
import type { ChargedBaseline } from "../usage/counters";

/**
 * A member uses a chat session. Naming is a separate short-lived turn. Only
 * pre-chat history without a project can still have the old task purpose.
 */
export type SessionPurpose = "chat" | "task" | "naming";

export interface SessionRecord {
  id: string;
  agentId: string;
  /**
   * The conversation whose side this session is: a free chat's, an execution chat's, or a topic
   * forked from a reply. Null for an instance of an agent's context in a project, which belongs
   * to the project and the agent and to no one chat (`projectId`).
   */
  conversationId: string | null;
  /**
   * The project whose context this session is an instance of, with `agentId`: what the agent
   * learned in the project's chats, which every one of them shares. Null for a chat's own side.
   */
  projectId: string | null;
  /** Derived from the execution conversation, or the legacy owner during import. */
  taskId: string | null;
  purpose: SessionPurpose;
  runtime: string;
  /** What the runtime calls it; null until it opens. */
  nativeId: string | null;
  /** Last runtime-verified native session file path on its execution machine, when known. */
  nativeSessionFile?: string | null;
  /** Epoch milliseconds when `nativeSessionFile` was last verified by the runtime. */
  nativeFileVerifiedAt?: number | null;
  cwd: string;
  /**
   * The id the next launch passes to the CLI. A display name the runtime
   * reported is not stored here.
   */
  model: string | null;
  modelOverride?: string | null;
  /** The side moved to another runtime session; this one is only what was said. */
  retired: boolean;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  /** How full the model's context was when the runtime last said; null until it did. */
  context: ContextSaved | null;
  /**
   * On an SSH machine's session: the machine's record its transcript stands at, so that a host
   * taking the session up again folds nothing twice. Null on this machine's.
   */
  remoteSeq: number | null;
  /**
   * The chat the turn under way speaks in, for a session that is an instance of an agent's
   * context in a project and so no chat's own: what it spends and what it changes is said of
   * that chat (`spokeIn`). Not kept in the row; null for a chat's own session.
   */
  spokeIn?: string | null;
  /**
   * Last persisted cumulative usage baseline (`{ root?, total? }`) so resuming after an idle
   * release or host restart does not re-bill historical turns.
   */
  chargedUsage?: ChargedBaseline | null;
  /**
   * The session's kept `chargedUsage` is there and could not be read: what was counted before is
   * not known, which is not nothing having been. The next turn starts the count where the runtime
   * says it stands, counting nothing of the past again. Not kept in the row.
   */
  chargedUsageUnreadable?: boolean;
  usageSeq?: number | null;
}
