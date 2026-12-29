import { directRecipient, describeConversation } from "./scope";
import type { EngineDeps } from "./dependencies";
import { ConversationAccess } from "./conversation-access";
import { SteerDeliveries } from "./steers";
import { ConversationQueue } from "./queue";
import { TurnQueue } from "./turn-queue";
import { ReplyRuns } from "./reply-runs";
import { ConversationQuestions } from "./questions";
import { QueuedEditLocks, HeldRecalls, QUEUED_EDIT_LEASE_MS } from "./recall";
import { messageOf } from "@yuki/host-core/store";

export class ConversationState {
  readonly deps: EngineDeps;
  readonly access: ConversationAccess;

  readonly elsewhere: (machineId?: string | null) => string | null;

  readonly stopGraceMs: number;

  readonly steers: SteerDeliveries;

  readonly queue: ConversationQueue;

  /** Conversations currently resetting, rewinding, or switching sessions: concurrent sends wait. */
  readonly clearing = new Map<string, Promise<void>>();

  /** Subscribers notified once a conversation lane finishes its active work and becomes idle. */
  readonly #onLaneSettled = new Set<
    (conversationId: string, agentId?: string) => void
  >();

  readonly chatTurns = new TurnQueue((conversationId, agentId) => {
    this.notifyLaneSettled(conversationId, agentId);
  });

  readonly collaborationTurns = new TurnQueue();

  /** The session of each turn that speaks for an agent outside any chat (`speakFor`), by what it answers. */
  readonly speaking = new Map<string, string>();

  /**
   * A collaboration turn writes no reply row. Track its request and optional chat until it ends.
   */
  readonly answering = new Map<
    string,
    {
      request: string;
      projectId: string;
      agentId: string;
      conversationId: string | null;
    }
  >();

  readonly runs: ReplyRuns;

  readonly questions: ConversationQuestions;

  readonly now: () => number;

  readonly editLocks: QueuedEditLocks;

  readonly nativeHeldReplies = new Set<string>();

  readonly startingReplies = new Set<string>();

  readonly lockingEdits = new Set<string>();

  closing = false;

  readonly recalls = new HeldRecalls();

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.editLocks = new QueuedEditLocks({
      now: this.now,
      leaseMs: QUEUED_EDIT_LEASE_MS,
    });
    this.queue = new ConversationQueue(deps.store);
    this.access = new ConversationAccess(deps);
    this.steers = new SteerDeliveries(
      deps.store,
      this.deps.timeline,
      this.queue,
      this.deps.conversations,
    );
    this.steers.recover();
    this.elsewhere = deps.elsewhere ?? ((): null => null);
    this.stopGraceMs = deps.stopGraceMs ?? 8000;
    this.questions = new ConversationQuestions({
      timeline: deps.timeline,
      conversations: deps.conversations,
      sessions: deps.sessions,
      sessionId: (chat, agent): string | undefined =>
        this.runs.current(chat, agent)?.sessionId,
      changed: deps.changed,
      onAsks: deps.onAsks,
      onAnswered: deps.onAskAnswered,
      taskIdOfConversation: deps.taskIdOfConversation,
    });
    this.runs = new ReplyRuns(deps, this.steers, this.questions);
  }

  /**
   * The reply row the turn under way of an agent in a chat is writing: what a tool of that turn
   * hangs on what it makes. Not a row accepted behind it (`queued`), nor one being stopped.
   */
  writingIn(conversationId: string, agentId: string): string | undefined {
    return this.deps.timeline
      .active(conversationId)
      .find(
        (row) =>
          row.author === "agent" &&
          row.agentId === agentId &&
          (row.status === "working" || row.status === "waiting_for_input"),
      )?.id;
  }

  /** Latest model response boundary in the active lane, if exposed by the runtime. */
  lookupWaveSeq(conversationId: string, agentId: string): number | undefined {
    const running = this.runs.current(conversationId, agentId);
    return running && this.deps.sessions.live(running.sessionId)?.lookupWaveSeq;
  }

  /** Whether an agent has a reply under way or accepted in this one chat. */
  busyIn(conversationId: string, agentId: string): boolean {
    return this.deps.timeline
      .active(conversationId)
      .some((row) => row.agentId === agentId && row.status !== "stopping");
  }

  /**
   * Whether a conversation lane is busy with an active turn, queued reply, stopping turn, or
   * conversation reset/switch (`clearing`). Used by non-interrupting delivery batchers.
   */
  isLaneBusy(conversationId: string, agentId: string): boolean {
    return (
      this.clearing.has(conversationId) ||
      this.chatTurns.has(conversationId, agentId) ||
      this.runs.current(conversationId, agentId) !== undefined ||
      this.deps.timeline
        .active(conversationId)
        .some((row) => row.agentId === agentId)
    );
  }

  /** Subscribe to notifications emitted when a conversation lane drains to idle. */
  onLaneSettled(
    listener: (conversationId: string, agentId?: string) => void,
  ): () => void {
    this.#onLaneSettled.add(listener);
    return () => {
      this.#onLaneSettled.delete(listener);
    };
  }

  notifyLaneSettled(conversationId: string, agentId?: string): void {
    if (this.closing || this.#onLaneSettled.size === 0) {
      return;
    }
    const listeners = [...this.#onLaneSettled];
    for (const listener of listeners) {
      try {
        listener(conversationId, agentId);
      } catch (error) {
        this.deps.warn(
          `[conversations] lane settled listener failed: ${messageOf(error)}`,
        );
      }
    }
  }

  /** Queue work behind this member's previous turn. A failure belongs to that
   * turn alone and never prevents the next one from starting. */
  readonly inSequence = this.chatTurns.run.bind(this.chatTurns);
  /** Serialize collaboration turns for the same project and agent. */
  readonly inContext = this.collaborationTurns.run.bind(
    this.collaborationTurns,
  );
  /** A reply can disappear while files upload or a remote checkout is resolved. */
  mayStart(replyId: string): boolean {
    return (
      !this.closing && this.deps.timeline.get(replyId)?.status === "queued"
    );
  }
  /** Whether `deliver()` can currently write a host system row and wake `agentId` in this chat. */
  canDeliver(conversationId: string, agentId: string): boolean {
    if (this.closing) {
      return false;
    }
    const conversation = this.deps.conversations.get(conversationId);
    const agent = this.deps.agents.get(agentId);
    if (
      conversation === undefined ||
      agent === undefined ||
      (conversation.directAgentId !== undefined &&
        directRecipient(conversation) !== agentId) ||
      conversation.archived
    ) {
      return false;
    }
    const project = this.deps.projects.get(conversation.projectId);
    return describeConversation(conversation, project).scope !== "task";
  }
}
export type ScheduleReply = (
  conversationId: string,
  agentId: string,
  replyId: string,
) => void;
