import type { Engine } from "../conversations/engine";
import type { Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import type { Conversations } from "../conversations/store";
import type { TaskDrafts } from "./drafts";
import type { HostTool } from "@botiverse/oar/mcp";
import type { RunSessions } from "./task-turn";
import type { Sessions } from "../sessions";
import type { ConversationDrafts } from "../conversations/drafts";
import type { ComputerUse } from "../computer";

export interface TaskConversationHost {
  engine: Engine;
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
  /** Computer use on this Mac (`computer/index.ts`); absent where the host is not on one. */
  computerUse?: ComputerUse | undefined;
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
  /** Copy the result to a free chat, in the executor’s name. */
  post: (input: {
    conversationId: string;
    agentId: string;
    taskId: string;
    text: string;
    sourceMessageId?: string | undefined;
    sourceRevision?: number | undefined;
  }) => void;
  /** Unified in-memory conversation drafts store (shared with `product.ts`). */
  conversationDrafts: ConversationDrafts;
}
