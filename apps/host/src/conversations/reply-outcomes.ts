import type { ConversationState } from "./conversation-state";
import type { Mentions } from "./mentions";
import { explain } from "../sessions/failure";
import type { AgentSnapshot } from "../agents";
import {
  type MessageRecord,
  type ConversationRecord,
  RESTART_TEXT,
} from "./store";
import { type RunOutcome, Unavailable } from "../sessions";
import { ENDED } from "./message-queries";
import { replyOf } from "./reply";
import { messageOf } from "@yuki/host-core/store";

export class ReplyOutcomes {
  readonly #state: ConversationState;
  readonly #mentions: Mentions;

  constructor(state: ConversationState, mentions: Mentions) {
    this.#state = state;
    this.#mentions = mentions;
  }

  failure(
    end: Parameters<typeof explain>[0],
    agent: AgentSnapshot,
  ): ReturnType<typeof explain> {
    const said = explain(
      end,
      this.#state.deps.label(agent.runtime, agent.machineId),
      this.#state.elsewhere(agent.machineId),
    );
    this.#state.deps.warn(
      `[conversations] ${agent.name} on ${agent.runtime} failed: ${said.detail}`,
    );
    return said;
  }

  /** The turn ended: the reply's row gets its words, and what it keeps of the run. */
  settle(
    reply: MessageRecord,
    outcome: RunOutcome,
    agent: AgentSnapshot,
    conversation: ConversationRecord,
    failure?: ReturnType<typeof explain>,
  ): void {
    const current = this.#state.deps.timeline.get(reply.id);
    this.#state.questions.drop(reply.id);
    // Ended by something else on the way (the host closing): what the run says then is nobody's.
    if (current === undefined || ENDED.has(current.status)) {
      return;
    }
    const base = { ...current.data };
    delete base.ask;
    const scheduler = this.#state.access.scheduleFor(conversation);
    if (!scheduler && outcome.forkPoint) {
      base.forkSession = outcome.forkPoint.session;
      base.forkAnchor = outcome.forkPoint.anchor;
    }
    // What the run did with tools, and the order of its steps, stay on the row, so the page draws
    // it after the run as it did during it.
    const kept = replyOf(outcome.rows);
    if (outcome.controlText !== undefined) {
      kept.text = outcome.controlText;
    }
    const reported = scheduler?.reported(current);
    // Activity and Leader reads use the original report in row.text. The same
    // reply carries the assistant's final Markdown at the end of its process.
    if (reported === true && kept.text && kept.text !== current.text) {
      kept.process.push({ type: "text", text: kept.text });
    }
    const activity = {
      ...(kept.activity.length === 0 ? {} : { activity: kept.activity }),
      ...(kept.process.length === 0 ? {} : { process: kept.process }),
    };
    if (reported === true) {
      this.#state.deps.timeline.finish(reply.id, {
        status: "done",
        thinking: kept.thinking,
        data: { ...base, ...activity },
      });
    } else if (this.#state.closing && outcome.end.status === "aborted") {
      this.#state.deps.timeline.finish(reply.id, {
        status: "failed",
        text: kept.text || RESTART_TEXT,
        thinking: kept.thinking,
        data: { ...base, ...activity, code: "restart" },
      });
    } else if (outcome.end.status === "failed") {
      // The row says why in a sentence a person reads; what the runtime said itself goes to
      // the log and the row's data (`sessions/failure.ts`).
      const said = failure ?? this.failure(outcome.end, agent);
      this.#state.deps.timeline.finish(reply.id, {
        status: "failed",
        text: said.text,
        thinking: kept.thinking,
        data: {
          ...base,
          ...activity,
          code: "run_failed",
          error: said.detail,
        },
      });
    } else {
      this.#state.deps.timeline.finish(reply.id, {
        status: outcome.end.status === "aborted" ? "stopped" : "done",
        text: kept.text,
        thinking: kept.thinking,
        data: { ...base, ...activity },
      });
      if (!scheduler && outcome.end.status === "completed") {
        const finished = this.#state.deps.timeline.get(reply.id) ?? reply;
        this.#mentions.wake(finished, agent, conversation);
        this.#state.access.product?.onReply(finished, conversation);
      }
    }
    this.ended(reply.id);
  }

  /** The run could not be made at all: the runtime is not there, or would not open the conversation. */
  failed(reply: MessageRecord, error: unknown): void {
    const current = this.#state.deps.timeline.get(reply.id);
    this.#state.questions.drop(reply.id);
    if (current === undefined || ENDED.has(current.status)) {
      return;
    }
    const base = { ...current.data };
    delete base.ask;
    const said = messageOf(error);
    if (this.#state.access.scheduleOf(current)?.reported(current) === true) {
      this.#state.deps.timeline.finish(reply.id, { status: "done" });
    } else if (error instanceof Unavailable) {
      this.#state.deps.timeline.finish(reply.id, {
        status: "failed",
        text: said,
        data: { ...base, code: "unavailable" },
      });
    } else {
      this.#state.deps.warn(`[conversations] a reply could not start: ${said}`);
      // The same rule as a run that failed (`sessions/failure.ts`): a sentence on the row, the
      // host's own words in the log and the row's data.
      this.#state.deps.timeline.finish(reply.id, {
        status: "failed",
        text: "The reply could not be started. Retry, and if it repeats, look at the host's log.",
        data: { ...base, code: "run_failed", error: said },
      });
    }
    this.ended(reply.id);
  }

  /** The row has reached an end. A channel takes down whatever it showed while the reply was written. */
  ended(id: string): void {
    const finished = this.#state.deps.timeline.get(id);
    if (finished !== undefined && ENDED.has(finished.status)) {
      this.#state.access.product?.onEnd(finished);
      if (
        finished.agentId !== null &&
        !this.#state.isLaneBusy(finished.conversationId, finished.agentId)
      ) {
        this.#state.notifyLaneSettled(
          finished.conversationId,
          finished.agentId,
        );
      }
    }
  }
}
