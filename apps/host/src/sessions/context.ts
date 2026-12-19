/*
 * How full a model's context is, as its runtime says.
 *
 * A runtime reports it with its usage reports (`usage.context`: how many tokens the model's last
 * call held, and how many it can hold). This keeps a session's latest reading, says why there is
 * none when there is none, and hands what must outlive the process to the store, so a client
 * opened after a restart is told the same as one that watched.
 *
 * Claude Code is read twice. oar folds its reading out of the assistant frames, and a model that
 * reports its usage only with the turn's result leaves those empty (recorded: 0 tokens against a
 * 512k window). So when the report that ends a turn carries no reading, the turn's own result
 * frame is read instead: one model call's input, and the window the runtime names for the model.
 *
 * Ported from eta's session context (`packages/eta-server/src/session-context.ts`, the usage and
 * turn-end cases of `packages/eta-runtime-oar/src/translate.ts`, and
 * `packages/eta-runtime-oar/src/claude-context.ts`; 0xfe-project/eta, MIT; see VENDORED.md): what
 * is taken, what is refused, and the reasons. eta's journal is the session's row here.
 */
import { contextReason, type ContextReading } from "@eta/client-contracts";
import type { ContextUsage, RawEvent } from "@botiverse/oar";

type Reason = NonNullable<ContextReading["reason"]>;

/** Why a report says the reading is gone, as the runtime's own report says it. */
type Report = "compacted" | "model" | "inconsistent" | "missing";

/** What is kept of a reading between runs, in the session's row. */
export interface ContextSaved {
  /** The model it was read under: the runtime and its own name for the model. */
  model: string;
  used: number | null;
  window: number | null;
  observedAt: number;
  /** When the runtime last compacted the conversation, which emptied what was measured. */
  compactedAt: number | null;
  reason: Reason | null;
}

const none = (model: string, observedAt: number): ContextSaved => ({
  model,
  used: null,
  window: null,
  observedAt,
  compactedAt: null,
  reason: "missing",
});

/**
 * What is told of a reading the store kept, for the model asked for now. The run it was taken in
 * is over (the process was let go, or restarted), so it is the last one observed; one read under
 * another model says nothing about this one.
 */
export function restored(
  saved: ContextSaved | null,
  model: string,
  now: number,
): ContextSaved {
  if (saved === null) {
    return none(model, now);
  }
  if (saved.model !== model) {
    return {
      ...none(model, now),
      compactedAt: saved.compactedAt,
      reason: "model",
    };
  }
  return {
    ...saved,
    reason:
      saved.reason === null
        ? null
        : (contextReason({
            session: "",
            source: "oar",
            ...saved,
            runId: null,
            observation: "last-observed",
          }) ?? "unverified"),
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** What a turn's result frame says its one model call held, and how much the model can hold. */
function resultReading(
  result: Record<string, unknown>,
  model: string,
): { used: number; window: number } | undefined {
  if (result.subtype !== "success" || result.num_turns !== 1) {
    return;
  }
  // The native result.usage covers this turn's main loop. OAR's usage.tokens folds results into
  // a running total, and its input already includes cache.
  const usage = object(result.usage);
  const input = count(usage?.input_tokens);
  const read = count(usage?.cache_read_input_tokens);
  const write = count(usage?.cache_creation_input_tokens);
  if (input === undefined || read === undefined || write === undefined) {
    return;
  }
  const modelUsage = object(object(result.modelUsage)?.[model]);
  const window = count(modelUsage?.contextWindow);
  const used = input + read + write;
  if (
    window === undefined ||
    !Number.isSafeInteger(used) ||
    used <= 0 ||
    used > window
  ) {
    return;
  }
  return { used, window };
}

/** Evidence from the root Claude Code turn, kept only until its result frame is read. */
class TurnResult {
  #model: string | undefined;
  /** A call, a compaction or another model came between the turn's start and its result. */
  #crossedBoundary = false;
  #result:
    | {
        seq: number;
        model: string | undefined;
        reading: ReturnType<typeof resultReading>;
      }
    | undefined;

  /** One of the runtime's frames, as oar keeps it (`Session.rawEvents`). */
  see(record: RawEvent): void {
    if (record.kind !== "frame" || record.agentPath.length > 0) {
      return;
    }
    if (
      record.body.events.some(
        (event) =>
          event.kind === "tool_call_started" ||
          event.kind === "compaction_started" ||
          event.kind === "compaction_ended",
      )
    ) {
      this.#crossedBoundary = true;
    }
    const frame = object(record.body.native);
    if (frame?.type === "assistant") {
      const model = object(frame.message)?.model;
      if (
        typeof model === "string" &&
        model.length > 0 &&
        model !== "<synthetic>"
      ) {
        if (this.#model !== undefined && this.#model !== model) {
          this.#crossedBoundary = true;
        }
        this.#model = model;
      }
    } else if (frame?.type === "result") {
      const model = this.#model;
      this.#result = {
        seq: record.seq,
        model,
        reading:
          model !== undefined && !this.#crossedBoundary
            ? resultReading(frame, model)
            : undefined,
      };
      this.#model = undefined;
      this.#crossedBoundary = false;
    }
  }

  reset(): void {
    this.#model = undefined;
    this.#crossedBoundary = false;
    this.#result = undefined;
  }

  result(seq: number):
    | {
        seq: number;
        model: string | undefined;
        reading: ReturnType<typeof resultReading>;
      }
    | undefined {
    return this.#result?.seq === seq ? this.#result : undefined;
  }
}

/**
 * One session's context reading. Reports are taken only while a run is under way (a report is
 * the runtime's word on that run), the latest reading is kept for the store, and a reading read
 * under another model, or before a compaction, is not shown as the current one.
 */
export class SessionContext {
  readonly #session: string;
  readonly #runtime: string;
  readonly #modelOf: () => string;
  readonly #save: (saved: ContextSaved) => void;
  readonly #now: () => number;
  /** Codex reports no window until its turn ends; its running input is not a reading then. */
  readonly #codex: boolean;
  /** Claude Code's turn, read from its frames: its reports carry no tokens, its result does. */
  readonly #turn: TurnResult | undefined;
  /** Claude Code's last report, which may be the one that ends its turn. */
  #reported: { seq: number; reading: boolean } | undefined;
  /** A turn's end told before the frame that ended it was read (see `ended`). */
  #waiting: { seq: number; at: number } | undefined;
  /** The run under way; null between runs. */
  #active: string | null = null;
  /** The reading was taken in the run under way: it is live, not the last one observed. */
  #live = false;
  /** The model the run's first report named: a report under any other is not this run's. */
  #runModel: string | undefined;
  /** No report older than this is the runtime's word on what is under way. */
  #latestReportAt = 0;
  #reading: ContextSaved;
  #unsaved = false;

  constructor(options: {
    session: string;
    runtime: string;
    /** The model that answers now: the runtime and its own name for the model. */
    model: () => string;
    /** What the store kept of the reading; null when the session was never read. */
    saved?: ContextSaved | null;
    save: (saved: ContextSaved) => void;
    now?: () => number;
  }) {
    this.#session = options.session;
    this.#runtime = options.runtime;
    this.#modelOf = options.model;
    this.#save = options.save;
    this.#now = options.now ?? Date.now;
    this.#codex = options.runtime === "codex";
    this.#turn = options.runtime === "claude" ? new TurnResult() : undefined;
    this.#reading = restored(
      options.saved ?? null,
      options.model(),
      this.#now(),
    );
    // A session never read takes its first report whenever it comes.
    this.#latestReportAt =
      this.#reading.reason === "missing" ? 0 : this.#reading.observedAt;
  }

  /** What a client is told: the reading, and whether it is being watched or was the last one seen. */
  reading(): ContextReading {
    return {
      session: this.#session,
      source: "oar",
      ...this.#reading,
      runId: this.#active,
      observation: this.#live ? "live" : "last-observed",
    };
  }

  /** A run began, with the runtime having taken its words: its reports are this run's until it ends. */
  start(runId: string): void {
    this.#active = runId;
    this.#runModel = undefined;
    this.#live = false;
    this.#waiting = undefined;
    this.#turn?.reset();
    this.#reported = undefined;
  }

  /** The run ended: its last reading is kept, as the last one observed. */
  end(): void {
    if (this.#active === null) {
      return;
    }
    this.#active = null;
    this.#live = false;
    // A turn's end still waiting for the frame that ended it (`ended`) keeps what it saw: the
    // frame is still to come, and settles it then.
    if (this.#waiting === undefined) {
      this.#turn?.reset();
      this.#reported = undefined;
    }
    this.#keep();
  }

  /** One of the runtime's own frames (the root agent's), before the events oar read out of it. */
  frame(record: RawEvent): void {
    this.#turn?.see(record);
    // The turn's end was told first, for want of the frame that ended it.
    const waiting = this.#waiting;
    if (
      waiting === undefined ||
      this.#turn?.result(waiting.seq) === undefined
    ) {
      return;
    }
    this.#waiting = undefined;
    const afterEnd = this.#active === null;
    this.#settled(waiting.seq, waiting.at, true, afterEnd);
    // The run is over: nobody else keeps what the frame said, or says it is the last reading.
    if (afterEnd) {
      this.#live = false;
      this.#keep();
    }
  }

  /** The run's turn ended as the runtime ended it; its record is `seq`. */
  ended(seq: number, at: number, completed: boolean): void {
    const report = this.#reported?.seq === seq ? this.#reported : undefined;
    const result = this.#turn?.result(seq);
    if (
      completed &&
      report !== undefined &&
      !report.reading &&
      result === undefined
    ) {
      // The report that ended the turn carries no reading, and the frame that would has not been
      // read yet: it may still come (the two are not read in a fixed order).
      this.#waiting = { seq, at };
      return;
    }
    this.#waiting = undefined;
    this.#settled(seq, at, completed, false);
  }

  /**
   * The turn is over and its record is read whole: the reading is the report's, else the result's.
   * `afterEnd`: read once the run was over (the frame came late).
   */
  #settled(
    seq: number,
    at: number,
    completed: boolean,
    afterEnd: boolean,
  ): void {
    const result = this.#turn?.result(seq);
    const report = this.#reported?.seq === seq ? this.#reported : undefined;
    // Only a turn that ended as the runtime said it would says what its context held.
    if (
      (result !== undefined || report !== undefined) &&
      !report?.reading &&
      completed
    ) {
      const reading = result?.reading;
      if (
        reading !== undefined &&
        result?.model !== undefined &&
        `${this.#runtime}:${result.model}` === this.#modelOf()
      ) {
        this.#report(
          reading.used,
          reading.window,
          at,
          undefined,
          undefined,
          afterEnd,
        );
      } else {
        this.#report(null, null, at, "missing", undefined, afterEnd);
      }
    }
    this.#turn?.reset();
    this.#reported = undefined;
  }

  /** A usage report came, with the record `seq`: it may say how full the context is. */
  sample(context: ContextUsage | undefined, at: number, seq: number): void {
    const tokens = context?.tokens ?? null;
    const reading = context !== undefined && tokens !== null && tokens !== 0;
    if (this.#turn !== undefined) {
      this.#reported = { seq, reading };
    }
    // Claude Code: a report with no tokens is no reading; the turn's result may be.
    if (context === undefined || (this.#turn !== undefined && !reading)) {
      return;
    }
    const { contextWindow, percent } = context;
    // Without last, OAR leaves the Codex window null and only has cumulative input.
    const used = this.#codex && contextWindow === null ? null : tokens;
    const inconsistent =
      percent !== null &&
      used !== null &&
      contextWindow !== null &&
      contextWindow > 0 &&
      Math.round(percent) !== Math.round((100 * used) / contextWindow);
    this.#report(
      used,
      contextWindow,
      at,
      inconsistent ? "inconsistent" : undefined,
    );
  }

  /** The runtime compacted the conversation, or began to: what was read measured what is gone. */
  compacted(at: number, completed: boolean): void {
    this.#report(null, null, at, "compacted", completed ? at : undefined);
  }

  /** The runtime named another model: what was read says nothing about this one. */
  remodel(at: number): void {
    this.#report(null, null, at, "model");
  }

  #report(
    used: number | null,
    window: number | null,
    at: number,
    reason?: Report,
    compactedAt?: number,
    afterEnd = false,
  ): void {
    // A report is the runtime's word on a run; after the run, only the frame that ended it still is.
    if ((this.#active === null && !afterEnd) || at < this.#latestReportAt) {
      return;
    }
    const model = this.#modelOf();
    // A report under a model that is neither the one this run first named nor the one named now
    // belongs to neither.
    if (
      this.#runModel !== undefined &&
      model !== this.#runModel &&
      reason !== "model"
    ) {
      return;
    }
    this.#latestReportAt = at;
    this.#runModel = model;
    const reading = this.#reading;
    // An empty report carries no replacement for a compatible observation.
    if (
      reason === undefined &&
      reading.reason === null &&
      reading.model === model &&
      (used === null || window === null) &&
      (used === null || used === reading.used) &&
      (window === null || window === reading.window)
    ) {
      return;
    }
    const next: ContextSaved = {
      ...reading,
      used,
      window,
      observedAt: at,
      ...(compactedAt === undefined ? {} : { compactedAt }),
      reason: reason ?? null,
    };
    const why = this.#reasonOf(next);
    if (why === null) {
      this.#put(next);
    } else if (why === "compacted" || why === "model") {
      this.#invalidate(why, at, compactedAt);
    } else if (
      why === "inconsistent" ||
      (reading.reason !== "compacted" &&
        reading.reason !== "model" &&
        reading.reason !== "nativeSession")
    ) {
      this.#put({ ...next, reason: why });
    }
  }

  /** What the contract's own rule says is wrong with a reading, as it would stand in this run. */
  #reasonOf(saved: ContextSaved): Reason | null {
    return contextReason({
      session: this.#session,
      source: "oar",
      ...saved,
      runId: this.#active,
      observation: this.#active === null ? "last-observed" : "live",
    });
  }

  /** The reading is gone, and why; kept at once, as a boundary must outlive what comes next. */
  #invalidate(reason: Reason, at: number, compactedAt?: number): void {
    this.#reading = {
      ...none(this.#modelOf(), at),
      compactedAt: compactedAt ?? this.#reading.compactedAt,
      reason,
    };
    this.#unsaved = false;
    this.#save(this.#reading);
  }

  #put(next: ContextSaved): void {
    const now = this.#reading;
    // Said again as it already stood: nothing moved, and nothing is written.
    if (
      now.model === next.model &&
      now.used === next.used &&
      now.window === next.window &&
      now.observedAt === next.observedAt &&
      now.compactedAt === next.compactedAt &&
      now.reason === next.reason
    ) {
      return;
    }
    this.#reading = next;
    this.#live = true;
    this.#unsaved = true;
  }

  #keep(): void {
    if (!this.#unsaved) {
      return;
    }
    this.#unsaved = false;
    this.#save(this.#reading);
  }
}
