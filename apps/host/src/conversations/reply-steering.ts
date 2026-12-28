import type { ConversationState } from "./conversation-state";
import type { ReplyBriefing } from "./reply-briefing";
import type { Running, PreparedSteer } from "./execution";
import type { MessageRecord } from "./store";
import type { SteerAttempt } from "../sessions/live";
import { messageOf } from "@yuki/host-core/store";

export interface SteeringHooks {
  readonly messageFor: ReplyBriefing["messageFor"];
  readonly trySteer: ReplySteering["trySteer"];
}

export class ReplySteering {
  readonly #state: ConversationState;
  readonly #api: Pick<ReplyBriefing, "messageFor">;

  constructor(
    state: ConversationState,
    api: Pick<ReplyBriefing, "messageFor">,
  ) {
    this.#state = state;
    this.#api = api;
  }

  /** A submitted report closes the turn to new input, even while the
   * runtime is finishing its last output. */
  joinable(conversationId: string, agentId: string): Running | undefined {
    const running = this.#state.runs.current(conversationId, agentId);
    if (!running || running.stopped) {
      return undefined;
    }
    const reply = this.#state.deps.timeline.get(running.replyId);
    // Steering a local follow-up into a mirrored reply would send it off the host.
    if (
      reply?.rootMessageId !== undefined &&
      reply.rootMessageId !== null &&
      reply.rootMessageId !== "" &&
      Boolean(this.#state.deps.timeline.get(reply.rootMessageId)?.data.channel)
    ) {
      return undefined;
    }
    if (
      reply &&
      reply.status !== "stopping" &&
      this.#state.access.scheduleOf(reply)?.acceptsInput(reply) !== false
    ) {
      return running;
    }
    return undefined;
  }

  /** Recheck the same turn after loading files. A report, stop, or new
   * turn during upload sends the input back to the caller for queueing. */
  async trySteer(
    running: Running,
    input: MessageRecord | { text: string },
    agentId: string,
    tracked = false,
  ): Promise<boolean> {
    const delivery = { sending: false };
    try {
      if (!("conversationId" in input)) {
        return await running.steer(input.text);
      }
      const current = (): boolean =>
        running === this.joinable(input.conversationId, agentId);
      return await running.steerPrepared(
        async (): Promise<PreparedSteer | undefined> => {
          if (!current()) {
            return undefined;
          }
          const conversation = this.#state.deps.conversations.require(
            input.conversationId,
          );
          const prepared = await this.#api.messageFor(
            conversation,
            agentId,
            input,
            {
              sessionId: running.sessionId,
              replyId: running.replyId,
            },
          );
          return {
            text: prepared.text,
            images: prepared.images,
            current,
            // Record an attempt only when it is about to go on the wire.
            beforeSend: tracked
              ? (): SteerAttempt | undefined => {
                  const attempt = this.#state.steers.sending(
                    input.id,
                    agentId,
                    prepared.seen,
                  );
                  delivery.sending = attempt !== undefined;
                  return attempt;
                }
              : undefined,
            accepted: () => {
              const joined = this.#state.deps.store.transaction(() => {
                if (
                  !this.#state.steers.confirm(
                    input.id,
                    agentId,
                    running.replyId,
                    tracked,
                  )
                ) {
                  return false;
                }
                this.#state.deps.conversations.setSeen(
                  conversation.id,
                  agentId,
                  prepared.seen,
                );
                return true;
              });
              if (joined) {
                this.#state.deps.changed([conversation.id]);
              }
              return joined;
            },
          };
        },
      );
    } catch (error) {
      this.#state.deps.warn(
        `[conversations] could not steer ${agentId}: ${messageOf(error)}`,
      );
      if (tracked && delivery.sending && "conversationId" in input) {
        return this.#state.steers.reconcile(input.id, agentId) === "accepted";
      }
      return false;
    }
  }

  /** Record that a board/tool comment did not steer an active turn, distinguishing it from legacy rows. */
  markNotJoined(messageId: string): void {
    const current = this.#state.deps.timeline.get(messageId);
    if (!current || current.data.joined !== undefined) {
      return;
    }
    this.#state.deps.timeline.setData(messageId, {
      ...current.data,
      joined: [],
    });
    this.#state.deps.changed([current.conversationId]);
  }
}
