import { ReplyRuntime } from "./reply-runtime";
import { ReplyTurn, USER_ORIGIN } from "./reply-turn";
import type { ConversationState } from "./conversation-state";
import type { ConversationRecord, MessageRecord } from "./store";
import type { HeldTurn } from "../sessions";
import { laneKey, messageOf } from "@yuki/host-core/store";
import { isSoloChat } from "./scope";
import { ENDED } from "./message-queries";

export class ReplyQueue {
  readonly runtime: ReplyRuntime;
  readonly #turn: ReplyTurn;
  constructor(state: ConversationState, api: ReplyRuntime["api"]) {
    this.runtime = new ReplyRuntime(state, this.schedule.bind(this), api);
    this.#turn = new ReplyTurn(this.runtime);
  }

  /* ---------------------------------------------------------------- running */

  /**
   * Hold the user's words in the open session (`Session.queue`) so the runtime delivers them as
   * the next turn, instead of this host prompting again. Undefined when the session is not open or
   * will not hold them: the reply is prompted when the lane is free, as before.
   */
  async enqueueReply(
    conversation: ConversationRecord,
    reply: MessageRecord,
    text: string,
  ): Promise<HeldTurn | undefined> {
    if (reply.agentId === null) {
      return undefined;
    }
    const participant = this.runtime.state.deps.conversations.participant(
      conversation.id,
      reply.agentId,
    );
    if (
      participant?.sessionId === null ||
      participant?.sessionId === undefined
    ) {
      return undefined;
    }
    const agentId = reply.agentId;
    const agent = this.runtime.state.deps.agents.get(agentId);
    const trigger = this.runtime.state.deps.timeline.get(reply.replyToId ?? "");
    if (!agent || !trigger) {
      return undefined;
    }
    // A withdrawal may need to deliver its turn here. Native queueing would
    // let this newer input bypass that turn as soon as the runtime is idle.
    if (this.runtime.state.recalls.pending(laneKey(conversation.id, agentId))) {
      return undefined;
    }
    const handed = await this.runtime.briefing.filesFor(
      conversation,
      [trigger],
      agent,
      { sessionId: participant.sessionId },
    );
    const files = handed.get(trigger.id);
    if (!this.runtime.state.mayStart(reply.id)) {
      return undefined;
    }
    const input = [
      text,
      ...(files?.lines ?? []),
      ...(files?.artifactLines ?? []),
    ].join("\n");
    const images = files?.images ?? [];
    if (input.trim() === "" && images.length === 0) {
      return undefined;
    }
    const direct = isSoloChat(
      conversation,
      this.runtime.state.deps.projects.get(conversation.projectId),
      this.runtime.state.deps.conversations.participants(conversation.id)
        .length,
    );
    const held = await this.runtime.state.deps.sessions.enqueue(
      participant.sessionId,
      input,
      reply.id,
      {
        ...(direct ? { origin: USER_ORIGIN } : {}),
        chat: conversation.id,
        onStart: ({ runFrom, sessionId }) => {
          this.runtime.state.nativeHeldReplies.delete(reply.id);
          const key = laneKey(conversation.id, agentId);
          const row = this.runtime.state.deps.timeline.get(reply.id);
          if (row === undefined || row.status !== "queued") {
            void this.runtime.state.deps.sessions.stop(sessionId);
            return;
          }
          this.runtime.state.deps.timeline.setData(reply.id, {
            ...row.data,
            runFrom,
          });
          this.runtime.state.deps.timeline.transition(
            reply.id,
            ["queued"],
            "working",
          );
          this.runtime.state.deps.conversations.setSeen(
            conversation.id,
            agentId,
            trigger.seq,
          );
          this.runtime.state.access.product?.onWorking(
            this.runtime.state.deps.timeline.get(reply.id) ?? reply,
            conversation,
          );
          this.runtime.state.runs.startHeld(key, reply.id, sessionId);
          this.runtime.state.deps.changed([conversation.id]);
        },
        onAsk: (ask) => {
          this.runtime.state.questions.observe(conversation.id, reply.id, ask);
        },
      },
      images,
    );
    if (held !== undefined) {
      const current = this.runtime.state.deps.timeline.get(reply.id);
      if (
        this.runtime.state.closing ||
        current === undefined ||
        ENDED.has(current.status)
      ) {
        await this.runtime.state.deps.sessions.withdrawHold(
          participant.sessionId,
          reply.id,
        );
        return undefined;
      }
      this.runtime.state.nativeHeldReplies.add(reply.id);
    }
    return held;
  }

  /** Wait for a held input's turn, and write it on the reply. */
  scheduleHeld(
    conversationId: string,
    agentId: string,
    replyId: string,
    held: HeldTurn,
  ): void {
    const key = laneKey(conversationId, agentId);
    void this.runtime.state.inSequence(conversationId, agentId, async () => {
      try {
        const outcome = await held.done;
        if (this.runtime.state.editLocks.consumeWithdrawal(replyId)) {
          return;
        }
        const retry = this.runtime.state.recalls.retry(key, replyId);
        if (retry && (await retry)) {
          await this.#execute(replyId);
          return;
        }
        const row = this.runtime.state.deps.timeline.get(replyId);
        if (row === undefined || ENDED.has(row.status)) {
          return;
        }
        if (outcome.detached === true && outcome.end.status === "aborted") {
          return;
        }
        if (
          this.runtime.state.closing &&
          this.runtime.state.queue.pending(replyId)
        ) {
          return;
        }
        if (outcome.end.status === "aborted" && outcome.rows.length === 0) {
          this.runtime.state.deps.timeline.transition(
            replyId,
            ["queued", "working"],
            "stopped",
          );
          return;
        }
        const agent = this.runtime.state.deps.agents.get(agentId);
        const conversation =
          this.runtime.state.deps.conversations.get(conversationId);
        if (agent === undefined || conversation === undefined) {
          return;
        }
        const trigger =
          row.replyToId !== null && row.replyToId !== ""
            ? this.runtime.state.deps.timeline.get(row.replyToId)
            : undefined;
        this.runtime.state.deps.conversations.setSeen(
          conversationId,
          agentId,
          Math.max(trigger?.seq ?? 0, row.seq),
        );
        this.runtime.turns.outcomes.settle(row, outcome, agent, conversation);
      } catch (error) {
        this.runtime.state.deps.warn(
          `[conversations] a queued turn could not be kept: ${messageOf(error)}`,
        );
      } finally {
        this.runtime.state.nativeHeldReplies.delete(replyId);
        this.runtime.state.recalls.finish(key, replyId);
        await this.runtime.state.runs.finishHeld(key, replyId);
        this.runtime.state.deps.changed([conversationId]);
      }
    });
  }

  /** Queue a reply behind whatever its member's lane is doing. */
  schedule(conversationId: string, agentId: string, replyId: string): void {
    void this.#queueReply(conversationId, agentId, replyId);
  }

  async #queueReply(
    conversationId: string,
    agentId: string,
    replyId: string,
  ): Promise<void> {
    const key = laneKey(conversationId, agentId);
    try {
      await this.runtime.state.inSequence(conversationId, agentId, async () => {
        try {
          while (this.runtime.state.clearing.has(conversationId)) {
            await this.runtime.state.clearing.get(conversationId);
          }
          const retry = this.runtime.state.recalls.retry(key, replyId);
          if (retry) {
            await retry;
          }
          await this.#execute(replyId);
        } finally {
          this.runtime.state.nativeHeldReplies.delete(replyId);
          this.runtime.state.recalls.finish(key, replyId);
        }
      });
    } catch (error) {
      this.runtime.state.deps.warn(
        `[conversations] a reply could not run: ${messageOf(error)}`,
      );
    }
  }

  async #execute(replyId: string): Promise<void> {
    const reply = this.runtime.state.deps.timeline.get(replyId);
    // Stopped before its turn, or gone with its conversation: nothing to run.
    if (reply === undefined || reply.status !== "queued") {
      return;
    }
    if (
      reply.replyToId !== null &&
      reply.replyToId !== "" &&
      this.runtime.state.editLocks.isLocked(reply.replyToId)
    ) {
      // Skip locked queued items while user edits in place so later unlocked items can run.
      this.runtime.state.editLocks.markDeferred(reply.replyToId, reply.id);
      return;
    }
    this.runtime.state.startingReplies.add(replyId);
    try {
      await this.#turn.runReply(replyId);
    } finally {
      this.runtime.state.startingReplies.delete(replyId);
    }
  }
}
