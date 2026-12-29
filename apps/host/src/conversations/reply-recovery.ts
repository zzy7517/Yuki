import {
  INTERRUPTED_TURN_CONTINUATION_EVENT,
  interruptedTurnContinuationId,
  planChatInterruptedContinuation,
} from "../sessions/interrupted-turn-continuation";
import { messageOf } from "@yuki/host-core/store";
import { filesOfRow } from "./briefing";
import type { EngineDeps } from "./dependencies";
import type { ConversationQuestions } from "./questions";
import type { ConversationQueue } from "./queue";
import type { TurnDestination, TurnInput } from "./reply-runs";
import type { RunOutcome } from "../sessions";
import type { ConversationSchedule, Execution } from "./execution";
import { joinedReplyOf } from "./joined-replies";
import { ENDED } from "./message-queries";
import { directRecipient, isSoloChat } from "./scope";
import { runtimeSlash } from "./slash";
import { RESTART_TEXT, type MessageRecord } from "./store";

interface RecoveryDeps
  extends Pick<
    EngineDeps,
    | "store"
    | "agents"
    | "projects"
    | "sessions"
    | "swarmLocation"
    | "machines"
    | "changed"
    | "warn"
  > {
  scheduleOf(row: MessageRecord): ConversationSchedule | undefined;
  schedule(conversationId: string, agentId: string, replyId: string): void;
  ended(replyId: string): void;
}

interface RecoveryContext
  extends Pick<EngineDeps, "timeline" | "conversations"> {
  readonly closing: boolean;
  readonly queue: ConversationQueue;
  readonly questions: ConversationQuestions;
  inSequence(
    conversationId: string,
    agentId: string,
    work: () => Promise<void>,
  ): Promise<void>;
  turn(
    work: Execution,
    input: TurnInput,
    destination: TurnDestination,
  ): Promise<RunOutcome>;
}

interface AwayReply {
  replyId: string;
  conversationId: string;
  agentId: string;
  machineId: string;
  sessionId: string;
}

type Standing = "online" | "down" | "closing";

/** Reserve each remote reply's place in its own lane while its machine connects. */
export class ReplyRecovery {
  readonly #waiting = new Map<string, PromiseWithResolvers<Standing>>();

  constructor(
    private readonly engine: RecoveryContext,
    private readonly deps: RecoveryDeps,
  ) {}

  #away(row: MessageRecord): AwayReply | undefined {
    if (
      (row.status !== "working" && row.status !== "waiting_for_input") ||
      row.agentId === null
    ) {
      return undefined;
    }
    const { agents, machines, sessions } = this.deps;
    const agent = agents.get(row.agentId);
    if (!agent) {
      return undefined;
    }
    const machineId = agent.machineId ?? machines?.primaryId;
    if (
      machineId === undefined ||
      machines?.daemonHosted?.(machineId) !== true
    ) {
      return undefined;
    }
    const sessionId = this.engine.conversations.participant(
      row.conversationId,
      row.agentId,
    )?.sessionId;
    const session =
      sessionId === null || sessionId === undefined
        ? undefined
        : sessions.get(sessionId);
    if (!session || session.retired || session.nativeId === null) {
      return undefined;
    }
    return {
      replyId: row.id,
      conversationId: row.conversationId,
      agentId: row.agentId,
      machineId,
      sessionId: session.id,
    };
  }

  /** At shutdown the scheduler owns task replies, including ones it won't restore. */
  shouldStop(row: MessageRecord): boolean {
    return (
      row.status !== "queued" && !this.deps.scheduleOf(row) && !this.#away(row)
    );
  }

  /** Classify rows in the same transaction that ends orphaned replies.
   * Only register new work after it commits, and only during startup. */
  failInterrupted(startup?: {
    away: AwayReply[];
    crashed: string[];
  }): string[] {
    return this.engine.timeline.failInterrupted(RESTART_TEXT, (row) => {
      if (row.status === "queued" && this.engine.queue.pending(row.id)) {
        return true;
      }
      const schedule = this.deps.scheduleOf(row);
      if (schedule) {
        return schedule.recovers(row);
      }
      const away = this.#away(row);
      if (away) {
        startup?.away.push(away);
        return true;
      }
      if (
        row.author === "agent" &&
        row.status === "working" &&
        typeof row.data.runFrom === "number"
      ) {
        startup?.crashed.push(row.id);
      }
      return false;
    });
  }

  recover(): void {
    const away: AwayReply[] = [];
    const crashed: string[] = [];
    const touched = this.failInterrupted({ away, crashed });
    if (touched.length > 0) {
      this.deps.changed(touched);
    }
    for (const info of away) {
      const gate =
        this.#waiting.get(info.machineId) ?? Promise.withResolvers<Standing>();
      this.#waiting.set(info.machineId, gate);
      void this.#reserve(info, gate.promise);
    }
    for (const row of this.engine.queue.replies()) {
      this.deps.schedule(row.conversation_id, row.agent_id, row.id);
    }
    for (const id of crashed) {
      this.#continue(id);
    }
  }

  async #reserve(info: AwayReply, ready: Promise<Standing>): Promise<void> {
    try {
      await this.engine.inSequence(
        info.conversationId,
        info.agentId,
        async () => {
          const standing = await ready;
          if (standing !== "closing" && !this.engine.closing) {
            await this.#rejoin(info, standing);
          }
        },
      );
    } catch (error) {
      this.deps.warn(
        `[conversations] could not rejoin chat reply ${info.replyId}: ${messageOf(error)}`,
      );
    }
  }

  rejoinMachine(machineId: string): void {
    const gate = this.#waiting.get(machineId);
    if (!gate) {
      return;
    }
    const { machines } = this.deps;
    const standing =
      machines?.standing?.(machineId) ??
      (machines?.online(machineId) === true ? "online" : "down");
    if (standing !== "trying") {
      this.#waiting.delete(machineId);
      gate.resolve(standing);
    }
  }

  close(): void {
    for (const gate of this.#waiting.values()) {
      gate.resolve("closing");
    }
    this.#waiting.clear();
  }

  async #rejoin(info: AwayReply, standing: "online" | "down"): Promise<void> {
    const { replyId, agentId, conversationId, sessionId, machineId } = info;
    const { timeline, conversations } = this.engine;
    const { sessions, projects, agents, machines } = this.deps;
    const reply = timeline.get(replyId);
    if (!reply || ENDED.has(reply.status) || reply.status === "queued") {
      return;
    }
    if (standing === "down") {
      // Loss of SSH connectivity says nothing about whether the remote process ended.
      this.#interrupt(
        replyId,
        machineId === machines?.primaryId ? "gone" : "unavailable",
      );
      return;
    }
    const conversation = conversations.get(conversationId);
    const agent = agents.get(agentId);
    const session = sessions.get(sessionId);
    if (
      !conversation ||
      !agent ||
      !session ||
      (conversation.swarmId !== undefined &&
        this.deps.swarmLocation?.(conversationId)?.cwd !== session.cwd)
    ) {
      this.#interrupt(replyId, "unavailable");
      return;
    }
    const taken = await sessions.resumeChat(session, agent, (ask) => {
      this.engine.questions.observe(conversationId, replyId, ask);
    });
    if ("gone" in taken) {
      this.#interrupt(replyId, "gone");
      return;
    }
    const direct = isSoloChat(
      conversation,
      projects.get(conversation.projectId),
      conversations.participants(conversationId).length,
    );
    await this.engine.turn(
      {
        agent,
        name: conversation.name,
        session,
        ...("live" in taken ? { live: taken.live } : {}),
        resumed: taken.outcome,
      },
      {
        prompt: "",
        images: [],
        options: { hostQuestions: direct },
        go: () =>
          !this.engine.closing && timeline.get(replyId)?.status !== "stopping",
      },
      {
        reply: timeline.get(replyId) ?? reply,
        conversation,
        agent,
        seen: undefined,
      },
    );
  }

  /** An idle daemon with no start record never accepted this prompt. */
  unsent(reply: MessageRecord): boolean {
    if (typeof reply.data.runFrom === "number" || this.deps.scheduleOf(reply)) {
      return false;
    }
    const current = this.engine.timeline.get(reply.id) ?? reply;
    if (current.status !== "stopping" && current.text !== "") {
      return false;
    }
    this.#interrupt(reply.id, "unavailable");
    return true;
  }

  /** A stop received while waiting for the daemon takes precedence over continuation. */
  #interrupt(replyId: string, reason: "gone" | "unavailable"): void {
    const { timeline, questions } = this.engine;
    const current = timeline.get(replyId);
    questions.drop(replyId);
    if (!current || ENDED.has(current.status)) {
      return;
    }
    if (current.status === "stopping") {
      timeline.transition(replyId, ["stopping"], "stopped");
    } else {
      const data = { ...current.data };
      delete data.ask;
      timeline.finish(replyId, {
        status: "failed",
        text: current.text || RESTART_TEXT,
        data: { ...data, code: "restart" },
      });
    }
    this.deps.ended(replyId);
    this.deps.changed([current.conversationId]);
    if (
      reason === "gone" &&
      current.status === "working" &&
      typeof current.data.runFrom === "number"
    ) {
      this.#continue(replyId);
    }
  }

  #continue(replyId: string): void {
    const { timeline, conversations } = this.engine;
    if (this.engine.closing) {
      return;
    }
    const reply = timeline.get(replyId);
    if (!reply || reply.agentId === null) {
      return;
    }
    const { agentId, conversationId, replyToId } = reply;
    const conversation = conversations.get(conversationId);
    const trigger = replyToId === null ? undefined : timeline.get(replyToId);
    if (!conversation || !trigger) {
      return;
    }
    const project = this.deps.projects.get(conversation.projectId);
    const participant = conversations.participant(conversationId, agentId);
    const session =
      participant?.sessionId === undefined || participant.sessionId === null
        ? undefined
        : this.deps.sessions.get(participant.sessionId);
    const direct = isSoloChat(
      conversation,
      project,
      conversations.participants(conversationId).length,
    );
    const plan = planChatInterruptedContinuation({
      interruptedReplyId: replyId,
      interruptedTriggerId: replyToId,
      interruptedByProcessEnd: true,
      hasNativeSession:
        session !== undefined && !session.retired && session.nativeId !== null,
      trigger: {
        ...trigger,
        isSlashCommand:
          direct &&
          filesOfRow(trigger).length === 0 &&
          runtimeSlash(trigger.text) !== undefined,
      },
      reply,
      conversation,
      projectArchived: !project || project.archived,
      agentAvailable:
        this.deps.agents.get(agentId) !== undefined &&
        participant !== undefined &&
        (conversation.directAgentId === undefined ||
          directRecipient(conversation) === agentId),
      continuationExists:
        timeline.get(interruptedTurnContinuationId(replyId)) !== undefined,
      hasNewerUserMessage: timeline
        .after(conversationId, trigger.seq)
        .some(
          (row) =>
            row.author === "user" &&
            row.kind === "message" &&
            joinedReplyOf(row.data, agentId) !== replyId,
        ),
      queuedCount: timeline
        .active(conversationId)
        .filter(
          (row) =>
            row.id !== replyId &&
            row.agentId === agentId &&
            row.status === "queued",
        ).length,
    });
    if (plan.kind !== "continue") {
      return;
    }
    const placed = this.deps.store.transaction(() => {
      if (timeline.get(plan.continuationId)) {
        return null;
      }
      const systemRow = timeline.append({
        id: plan.continuationId,
        conversationId,
        kind: "system",
        author: "system",
        text: plan.text,
        rootMessageId: plan.continuationId,
        data: {
          event: INTERRUPTED_TURN_CONTINUATION_EVENT,
          interruptedTurnId: plan.interruptedReplyId,
          woke: [plan.agentId],
          joined: [],
        },
      });
      return timeline.append({
        conversationId,
        kind: "message",
        author: "agent",
        agentId: plan.agentId,
        status: "queued",
        rootMessageId: systemRow.id,
        replyToId: systemRow.id,
        data: { continuationOf: plan.interruptedReplyId },
      });
    });
    if (placed) {
      this.deps.schedule(conversationId, plan.agentId, placed.id);
      this.deps.changed([conversationId]);
    }
  }
}
