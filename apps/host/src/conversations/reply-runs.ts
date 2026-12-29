import type { InputImage } from "@yuki/runtimes";
import type { ChatAsk } from "@yuki/client-contracts";
import type { AgentSnapshot } from "../agents";
import type {
  Live,
  RunOutcome,
  Sessions,
  StoredTurnContextSources,
  TurnOptions,
} from "../sessions";
import { laneKey } from "@yuki/host-core/store";
import { Running, type Execution } from "./execution";
import type { ConversationQuestions } from "./questions";
import type { SteerDeliveries } from "./steers";
import type {
  ConversationRecord,
  Conversations,
  MessageRecord,
  Timeline,
} from "./store";

interface PreparedPrompt {
  prompt: string;
  images: readonly InputImage[];
  contextSources?: StoredTurnContextSources | undefined;
  seen?: number | undefined;
  accepted?: (() => void) | undefined;
}

export interface TurnInput {
  prompt: string;
  images: readonly InputImage[];
  /** Delay preparation when the runtime negotiates image support on open. */
  prepare?: (live: Pick<Live, "takesImages">) => Promise<PreparedPrompt>;
  go: () => boolean;
  compact?: boolean;
  finalAnswerPrompt?: (rows: RunOutcome["rows"]) => string | undefined;
  options: TurnOptions;
  accepted?: (() => void) | undefined;
}

interface ReplyTarget {
  conversation: ConversationRecord;
  reply: MessageRecord;
  agent: AgentSnapshot;
  seen: number | undefined;
  /** Runs after registration and before the first broadcast. */
  onWorking?: (() => void) | undefined;
}

export type TurnDestination = { privateId: string } | ReplyTarget;

export interface ActiveTurn {
  work: Execution;
  running: Running;
  target: ReplyTarget | undefined;
  onAsk: ((ask: ChatAsk | null) => void) | undefined;
}

interface RunDeps {
  sessions: Sessions;
  conversations: Conversations;
  timeline: Timeline;
  changed(conversations: readonly string[]): void;
}

function deferSeen(chat: ConversationRecord): boolean {
  return (
    chat.directAgentId !== undefined &&
    chat.directAgentId !== "" &&
    chat.ownContext
  );
}

/** Runtime controls belong to the turn, even if a held input takes over
 * its lane before the preceding reply has finished saving its result. */
export class ReplyRuns {
  readonly #active = new Map<string, Running>();

  constructor(
    private readonly deps: RunDeps,
    private readonly steers: Pick<SteerDeliveries, "withdraw">,
    private readonly questions: Pick<ConversationQuestions, "observe">,
  ) {}

  current(conversationId: string, agentId: string): Running | undefined {
    return this.#active.get(laneKey(conversationId, agentId));
  }

  forReply(row: MessageRecord): Running | undefined {
    if (row.agentId === null) {
      return undefined;
    }
    const current = this.current(row.conversationId, row.agentId);
    return current?.replyId === row.id ? current : undefined;
  }

  #register(
    replyId: string,
    sessionId: string,
    started: boolean,
    key?: string,
  ): Running {
    const running = new Running(this.deps.sessions, replyId, sessionId, {
      started,
      withdraw: (id): void => {
        this.steers.withdraw(id);
      },
    });
    if (key !== undefined) {
      const previous = this.#active.get(key);
      if (previous) {
        void previous.finish();
      }
      this.#active.set(key, running);
    }
    return running;
  }

  begin(work: Execution, destination: TurnDestination): ActiveTurn | undefined {
    const { session, agent } = work;
    const target = "reply" in destination ? destination : undefined;
    const replyId =
      "reply" in destination ? destination.reply.id : destination.privateId;
    const resumed = work.resumed !== undefined;
    if (target) {
      // A stopped queued prompt must never start. A reattached runtime is
      // already running, so it must be drained even if a stop is pending.
      if (
        !this.deps.timeline.transition(replyId, ["queued"], "working") &&
        !resumed
      ) {
        return undefined;
      }
      const { conversation, seen } = target;
      this.deps.conversations.attachSession(
        conversation.id,
        agent.id,
        session.id,
      );
      if (seen !== undefined && (!deferSeen(conversation) || resumed)) {
        this.deps.conversations.setSeen(conversation.id, agent.id, seen);
      }
    }
    const key = target && laneKey(target.conversation.id, agent.id);
    const running = this.#register(replyId, session.id, resumed, key);
    work.active = running;
    return {
      work,
      running,
      target,
      onAsk: target
        ? (ask) => {
            this.questions.observe(target.conversation.id, replyId, ask);
          }
        : undefined,
    };
  }

  startHeld(key: string, replyId: string, sessionId: string): void {
    this.#register(replyId, sessionId, true, key);
  }

  async #release(running: Running, key?: string): Promise<void> {
    if (key !== undefined && this.#active.get(key) === running) {
      this.#active.delete(key);
    }
    await running.finish();
  }

  async finish({ work, running, target }: ActiveTurn): Promise<void> {
    if (work.active === running) {
      work.active = undefined;
    }
    await this.#release(
      running,
      target && laneKey(target.conversation.id, work.agent.id),
    );
  }

  async finishHeld(key: string, replyId: string): Promise<void> {
    const current = this.#active.get(key);
    if (current?.replyId === replyId) {
      await this.#release(current, key);
    }
  }

  /** A daemon only replays events after its last persisted cursor. Rebuild the
   * full reply from the stored turn, including events before the restart. */
  async resume(
    turn: ActiveTurn,
    resumed: Promise<RunOutcome> | null,
    go: () => boolean,
  ): Promise<RunOutcome> {
    const { work, target, running, onAsk } = turn;
    work.live?.watchAsk(onAsk);
    if (resumed && !go()) {
      running.stop();
    }
    work.resumed = undefined;
    const outcome: RunOutcome = resumed
      ? await resumed
      : { end: { status: "completed" }, rows: [] };
    const from = target?.reply.data.runFrom;
    if (typeof from === "number") {
      return {
        ...outcome,
        rows: this.deps.sessions.turnRows(work.session.id, from),
      };
    }
    return outcome;
  }

  /** Keep prompt acceptance, history cursors and the steer gate tied to
   * the actual session that took the input, which can change during open. */
  async prompt(turn: ActiveTurn, input: TurnInput): Promise<RunOutcome> {
    const { sessions, conversations, timeline } = this.deps;
    const { work, target, running, onAsk } = turn;
    const { session, agent, name } = work;
    let seen = target?.seen;
    let accepted = input.accepted;
    const prepare = input.prepare;
    const prompt = prepare
      ? async (live: Pick<Live, "takesImages">): Promise<PreparedPrompt> => {
          const built = await prepare(live);
          accepted = built.accepted ?? accepted;
          if (built.seen !== undefined) {
            seen = built.seen;
            if (target && !deferSeen(target.conversation)) {
              conversations.setSeen(target.conversation.id, agent.id, seen);
            }
          }
          return built;
        }
      : input.prompt;
    const hooks = {
      go: input.go,
      images: input.images,
      ...input.options,
      ...(onAsk && { onAsk }),
      onStart: ({
        sessionId,
        runFrom,
      }: {
        sessionId: string;
        runFrom: number;
      }): void => {
        running.sessionId = sessionId;
        accepted?.();
        const opened = sessions.live(sessionId);
        if (opened) {
          work.live = opened;
          work.session = opened.record;
        }
        work.onStart?.(work.session);
        if (target) {
          if (seen !== undefined && deferSeen(target.conversation)) {
            conversations.setSeen(target.conversation.id, agent.id, seen);
          }
          const row = timeline.get(running.replyId);
          if (row) {
            conversations.attachSession(
              row.conversationId,
              agent.id,
              sessionId,
            );
            timeline.setData(row.id, { ...row.data, runFrom });
            this.deps.changed([row.conversationId]);
          }
        }
        running.markStarted(sessionId);
      },
    };
    const result = await (input.compact === true
      ? sessions.compact(session, agent, input.prompt, name, hooks)
      : sessions.run(session, agent, prompt, name, hooks));
    work.session = result.record;
    return result;
  }
}
