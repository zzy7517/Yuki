import type { MessageArtifactCitation } from "@yuki/client-contracts";
import type {
  ConversationRecord,
  MessageRecord,
  Conversations,
  Timeline,
} from "./store";
import type { ConversationSchedule } from "./execution";
import type { AgentSnapshot, Agents } from "../agents";
import type { ProjectRecord, Projects } from "../projects";
import type { ProjectWorkspace } from "@yuki/reposcan";
import type { Store } from "@yuki/host-core/store";
import type { Sessions } from "../sessions";
import type { Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import type { LeaderFactsDigest } from "../tasks/leader-facts-delta";
import type { SharedReports } from "../tasks/shared-reports";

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
  channel?: import("../channels/mark").ChannelMark | undefined;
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

export interface EngineDeps {
  /** Active host-intercepted plugin slash command names (lowercased, without `/`). */
  pluginSlashNames?: () => ReadonlySet<string>;
  memoryNote?: (
    conversationId: string,
    agentId: string,
    messageId?: string,
    options?: { fresh?: boolean },
  ) => Promise<string>;
  projectWorkspace(
    project: ProjectRecord,
    machineId?: string,
  ): Promise<ProjectWorkspace>;
  conversations: Conversations;
  timeline: Timeline;
  store: Store;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  /** The files a message carries: what it claims, and what its readers are told of them. */
  attachments: Attachments;
  /** Persistent artifacts store for expanding `@artifact` citations into turn briefings. */
  artifacts?: Artifacts | undefined;
  /** Push cited binary/image artifacts to an SSH remote machine's cache directory. */
  pushArtifactToRemote?:
    | ((
        machineId: string,
        cacheFilename: string,
        bytes: Buffer,
      ) => Promise<string | undefined>)
    | undefined;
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
  /**
   * The machines: this one, and how an SSH one stands. A message for a conversation on an SSH
   * host wakes agents there, so it is refused (`machine_offline`) while the host is not linked,
   * before it is written.
   */
  machines?:
    | {
        primaryId: string;
        online(machineId: string): boolean;
        standing?(machineId: string): "online" | "trying" | "down";
        daemonHosted?(machineId: string | null): boolean;
      }
    | undefined;
  /** The inbox moved: a direct chat is waiting on a runtime question, or no longer is. */
  onAsks?: (() => void) | undefined;
  /**
   * The global Leader's free chat, if one is bound (`ADR-0004`, `ADR-0005`): used to tell the
   * agent in that door that it coordinates across projects rather than editing repos directly.
   */
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  /** User-configured global Leader standing instructions (`leader.instructions`), injected statically via `appendSystemPrompt`. */
  leaderInstructions?: (() => string) | undefined;
  /**
   * Bounded incremental task facts delta (`tasks/leader-facts-delta.ts`) injected at the start of
   * a Leader's user-triggered turn, with cursor advancement deferred until the runtime starts the
   * turn (`commit()`).
   */
  factsDelta?:
    | ((who: {
        agentId: string;
        conversationId: string;
        projectId: string | null;
        upToSeq: number;
      }) => LeaderFactsDigest | undefined)
    | undefined;
  /**
   * The recent task reports a project shares with its agents (`tasks/shared-reports.ts`): what a
   * turn of an agent of the project is told, as reference, in front of its words.
   */
  reports?: Pick<SharedReports, "for" | "told"> | undefined;
}
