import type { ConversationState, ScheduleReply } from "./conversation-state";
import { ReplyOutcomes } from "./reply-outcomes";
import { ReplyRecovery } from "./reply-recovery";
import { Mentions } from "./mentions";
import type { Execution } from "./execution";
import type { TurnInput, TurnDestination } from "./reply-runs";
import type { RunOutcome } from "../sessions";

export class ReplyTurns {
  readonly #state: ConversationState;
  readonly outcomes: ReplyOutcomes;
  readonly recovery: ReplyRecovery;
  constructor(state: ConversationState, schedule: ScheduleReply) {
    this.#state = state;
    this.outcomes = new ReplyOutcomes(state, new Mentions(state, schedule));
    const { deps } = state;
    this.recovery = new ReplyRecovery(
      {
        get closing(): boolean {
          return state.closing;
        },
        conversations: deps.conversations,
        timeline: deps.timeline,
        queue: state.queue,
        questions: state.questions,
        inSequence: state.inSequence,
        turn: this.turn.bind(this),
      },
      {
        ...deps,
        scheduleOf: state.access.scheduleOf.bind(state.access),
        schedule,
        ended: this.outcomes.ended.bind(this.outcomes),
      },
    );
  }

  /** Run one admitted turn. A private turn has controls and usage but no
   * chat row. All visible replies share the same state transitions. */
  async turn(
    work: Execution,
    input: TurnInput,
    destination: TurnDestination,
  ): Promise<RunOutcome & { failureText?: string }> {
    const turn = this.#state.runs.begin(work, destination);
    if (!turn) {
      return { end: { status: "aborted" }, rows: [] };
    }
    const { target, onAsk } = turn;
    try {
      if (target) {
        target.onWorking?.();
        this.#state.deps.changed([target.conversation.id]);
        if (!this.#state.access.scheduleFor(target.conversation)) {
          this.#state.access.product?.onWorking(
            this.#state.deps.timeline.get(target.reply.id) ?? target.reply,
            target.conversation,
          );
        }
      }
      const resumed = work.resumed;
      let outcome =
        resumed === undefined
          ? await this.#state.runs.prompt(turn, input)
          : await this.#state.runs.resume(turn, resumed, input.go);
      if (resumed === null && target && this.recovery.unsent(target.reply)) {
        return { end: { status: "aborted" }, rows: [] };
      }
      // Keep the original reply, process, stop controls and usage attribution.
      // Never open a replacement session or replay the original request.
      const live = work.live;
      if (
        input.finalAnswerPrompt &&
        outcome.end.status === "completed" &&
        live &&
        !live.gone &&
        !live.detached &&
        !live.running &&
        input.go() &&
        !this.#state.closing
      ) {
        const prompt = input.finalAnswerPrompt(outcome.rows);
        if (prompt !== undefined && prompt !== "") {
          live.watchAsk(onAsk);
          const answer = await live.prompt(
            prompt,
            undefined,
            [],
            { kind: "automation", source: "task-final-answer" },
            input.options.taskRunId,
          );
          outcome = { ...answer, rows: [...outcome.rows, ...answer.rows] };
        }
      }
      if (
        (work.live?.detached === true || outcome.detached === true) &&
        outcome.end.status === "aborted"
      ) {
        return outcome;
      }
      const failure =
        outcome.end.status === "failed"
          ? this.outcomes.failure(outcome.end, work.agent)
          : undefined;
      if (target) {
        this.outcomes.settle(
          target.reply,
          outcome,
          target.agent,
          target.conversation,
          failure,
        );
      }
      return failure ? { ...outcome, failureText: failure.text } : outcome;
    } catch (error) {
      if (target) {
        this.outcomes.failed(target.reply, error);
      }
      throw error;
    } finally {
      await this.#state.runs.finish(turn);
      if (target) {
        this.#state.deps.changed([target.conversation.id]);
      }
    }
  }

  recover(): void {
    this.recovery.recover();
  }

  rejoinMachine(machineId: string): void {
    this.recovery.rejoinMachine(machineId);
  }
}
