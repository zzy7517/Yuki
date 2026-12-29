import type { MessageArtifactCitation } from "@yuki/client-contracts";
import type { ChannelMark } from "../channels/mark";
import type {
  ConversationRecord,
  MessageRecord,
  Conversations,
  Timeline,
} from "./store";
import type { ConversationSchedule } from "./execution";
import type { AgentSnapshot } from "../agents";
import type { TurnResources } from "./turn-resources";
import type { Store } from "@yuki/host-core/store";

export type { SwarmMemberContext, SwarmTurnLocation } from "./turn-resources";

export interface SendInput {
  /** The chat this is said in. */
  conversationId?: string;
  expectedAgentId?: string | undefined;
  text: string;
  mentions?: readonly string[] | undefined;
  /**
   * How it meets a reply in flight: `steer` (the default, ADR-0001) joins it; `queue` waits and
   * gets a reply of its own.
   */
  mode?: "queue" | "steer" | undefined;
  clientId?: string | undefined;
  blocks?: readonly (readonly [number, number])[] | undefined;
  attachments?: readonly string[] | undefined;
  /** Optional `@artifact` citations attached via the composer menu. */
  artifactRefs?: readonly MessageArtifactCitation[] | undefined;
  /**
   * Set when a chat platform wrote this message. Kept on the row so the reply that answers it
   * can be sent back to that person (`channels/`).
   */
  channel?: ChannelMark | undefined;
}

export interface ConversationProduct {
  tasks: {
    scheduleFor(
      conversation: ConversationRecord,
    ): ConversationSchedule | undefined;
    workspaceLocation(
      taskId: string,
      directoryId: string | undefined,
      agent: AgentSnapshot,
    ): Promise<{ cwd: string; machineId: string }>;
  };
  overview(who: {
    agentId: string;
    conversationId: string | null;
    projectId: string | null;
  }): string | undefined;
  onCreated(conversationId: string): void;
  onWorking(reply: MessageRecord, conversation: ConversationRecord): void;
  onReply(reply: MessageRecord, conversation: ConversationRecord): void;
  onEnd(reply: MessageRecord): void;
  onUserMessage(conversationId: string, messageId: string): void;
}

export interface EngineDeps extends TurnResources {
  /** Active host-intercepted plugin slash command names (lowercased, without `/`). */
  pluginSlashNames?: () => ReadonlySet<string>;
  conversations: Conversations;
  timeline: Timeline;
  store: Store;
  warn: (message: string) => void;
  /** What a runtime is called in a sentence (a failed reply names it), as the machine it runs on says of it. */
  label: (runtimeId: string, machineId?: string | null) => string;
  /** The machine an agent runs on, as a failed reply's sentence names it when it is not this one (`sessions/failure.ts`). */
  elsewhere?: ((machineId?: string | null) => string | null) | undefined;
  /** The conversations whose lists or timelines moved. */
  changed: (conversationIds: readonly string[]) => void;
  /** How long a closing host waits for the replies it stopped to end. */
  stopGraceMs?: number;
  now?: () => number;
  /** The inbox moved: a direct chat is waiting on a runtime question, or no longer is. */
  onAsks?: (() => void) | undefined;
  /** A native runtime question in a conversation was answered (from either chat or Inbox). */
  onAskAnswered?: ((conversationId: string) => void) | undefined;
  /** Resolve an owning task ID for conversations whose native asks route to a task (e.g. Swarm workers). */
  taskIdOfConversation?:
    | ((conversationId: string) => string | undefined)
    | undefined;
}
