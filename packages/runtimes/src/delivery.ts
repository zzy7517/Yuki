import { randomUUID } from "node:crypto";
import type {
  ControlOutcome,
  DeliverMergeInput,
  DeliverMergeResult,
  DeliverOptions,
  DeliverResult,
  InputOptions,
  LocalSession,
  RawEvent,
  RejectionCode,
  RequestRecord,
} from "./contracts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type Identified = InputOptions & { readonly inputId: string };
type Refusal = Extract<ControlOutcome, { kind: "rejected" }>;
type Interrupt = Extract<DeliverOptions, { when: "interrupt" }>;

export function identify(options: InputOptions = {}): Identified {
  const inputId = options.inputId ?? randomUUID();
  if (!UUID.test(inputId)) {
    throw new Error("inputId must be a UUID");
  }
  return { ...options, inputId };
}

function refused(
  inputId: string,
  result: Refusal,
): Extract<DeliverResult, { landed: "rejected" }> {
  return {
    landed: "rejected",
    inputId,
    code: result.code,
    reason: result.reason,
    result,
    ...(result.failure === undefined ? {} : { failure: result.failure }),
  };
}

function running(session: LocalSession): number | null {
  const status = session.status().value;
  return status.kind === "running" ? status.sinceSeq : null;
}

async function waitForIdle(session: LocalSession): Promise<void> {
  if (running(session) === null) {
    return;
  }
  const idle = Promise.withResolvers<void>();
  const off = session.rawEvents(() => {
    if (running(session) === null) {
      idle.resolve();
    }
  });
  try {
    if (running(session) !== null) {
      await idle.promise;
    }
  } finally {
    off();
  }
}

const interrupts = new WeakMap<LocalSession, InterruptBatch>();

/** Keep the same identity across prompt, steer and queue races, including SSH mirrors. */
export async function deliverInto(
  session: LocalSession,
  input: string,
  options: DeliverOptions = {},
): Promise<DeliverResult> {
  const { when = "now", maxWaitMs: _wait, merge, ...rest } = options;
  if (
    options.when === "interrupt" &&
    (!Number.isFinite(options.maxWaitMs) ||
      options.maxWaitMs < 0 ||
      options.maxWaitMs > 2_147_483_647)
  ) {
    throw new RangeError(
      "interrupt maxWaitMs must fit a non-negative timer delay",
    );
  }
  const identified = identify(rest);
  const { inputId } = identified;
  let last: Refusal | undefined = undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (when === "when_idle") {
      await waitForIdle(session);
    }
    const pending = interrupts.get(session);
    if (pending !== undefined) {
      if (options.when === "interrupt" && pending.accepting) {
        return pending.join(input, identified, options.maxWaitMs);
      }
      await pending.done;
      return deliverInto(session, input, { ...options, inputId });
    }
    if (running(session) === null) {
      const prompt = await session.prompt(input, identified);
      if (prompt.kind === "accepted") {
        return { landed: "prompted", inputId, result: prompt };
      }
      if (prompt.code !== "busy") {
        return refused(inputId, prompt);
      }
      last = prompt;
      if (interrupts.has(session)) {
        continue;
      }
    }
    if (when === "when_idle") {
      continue;
    }
    if (options.when === "interrupt" && session.steer === undefined) {
      if (session.withdraw === undefined) {
        return {
          landed: "rejected",
          inputId,
          code: "unsupported",
          reason: "interrupt requires queue withdrawal",
          undeliveredInputIds: [inputId],
        };
      }
      const batch = new InterruptBatch(
        session,
        session.withdraw.bind(session),
        merge,
      );
      interrupts.set(session, batch);
      return batch.join(input, identified, options.maxWaitMs);
    }
    if (when !== "after_turn" && session.steer !== undefined) {
      const turn = running(session);
      const steer = await session.steer(input, identified);
      if (steer.kind === "accepted") {
        return { landed: "steered", inputId, result: steer };
      }
      if (turn === null || running(session) !== turn) {
        continue;
      }
      if (steer.code !== "unsupported" && steer.code !== "no_active_turn") {
        return refused(inputId, steer);
      }
    }
    const queued = await session.queue(input, identified);
    return queued.kind === "accepted"
      ? { landed: "queued", inputId, result: queued }
      : refused(inputId, queued);
  }
  return last === undefined
    ? {
        landed: "rejected",
        inputId,
        code: "busy",
        reason: "session changed during delivery",
      }
    : refused(inputId, last);
}

function combine(inputs: readonly DeliverMergeInput[]): DeliverMergeResult {
  const images = inputs.flatMap((i) => i.images ?? []);
  return {
    input: inputs.map((i) => i.input).join("\n\n"),
    ...(images.length > 0 ? { images } : {}),
  };
}

interface Held {
  readonly seq: number;
  readonly input: DeliverMergeInput;
}
type Withdrawal = Held & { readonly outcome: ControlOutcome | Error };
type BatchResult =
  | Omit<Extract<DeliverResult, { landed: "rejected" }>, "inputId">
  | {
      readonly landed: "prompted";
      readonly result: ControlOutcome;
      readonly mergedInputIds: string[];
    };

/** Only lives for one interrupt. The adapter owns queued messages until withdrawal succeeds. */
class InterruptBatch {
  readonly #finished = Promise.withResolvers<void>();
  readonly done = this.#finished.promise;
  readonly #end = Promise.withResolvers<void>();
  readonly #tools = new Set<string>();
  readonly #requests = new Map<string, RequestRecord>();
  readonly #held = new Map<string, Held>();
  readonly #taken: Promise<Withdrawal>[] = [];
  readonly #off: () => void;
  readonly #since: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #deadline = Infinity;
  #closed: RejectionCode | undefined;
  #ended = false;
  #pending = 0;
  #accepted = false;
  readonly #dispatched = new Set<string>();
  #result: BatchResult | undefined;
  accepting = true;

  constructor(
    private readonly session: LocalSession,
    private readonly withdraw: NonNullable<LocalSession["withdraw"]>,
    private readonly merge: NonNullable<Interrupt["merge"]> = combine,
  ) {
    const { value, seq } = session.status();
    this.#since = value.kind === "running" ? value.sinceSeq : seq + 1;
    if (value.kind === "running" && typeof value.phase === "object") {
      this.#tools.add(value.phase.callId);
    }
    for (const record of session.records()) {
      this.#observe(record);
    }
    this.#off = session.rawEvents((record) => {
      this.#observe(record);
      if (
        this.accepting &&
        this.#accepted &&
        (this.#ended || this.#tools.size === 0)
      ) {
        this.#collect();
      }
    });
  }

  #accept(request: RequestRecord): void {
    const { body } = request;
    if (body.kind === "queue" && body.inputId !== undefined) {
      const { kind: _kind, ...input } = body;
      this.#held.set(body.inputId, {
        seq: request.seq,
        input: { ...input, inputId: body.inputId },
      });
    } else if (body.kind === "prompt" || body.kind === "withdraw") {
      if (body.inputId !== undefined) {
        this.#held.delete(body.inputId);
      }
      if (body.kind === "prompt") {
        for (const id of body.carries ?? []) {
          this.#held.delete(id);
        }
      }
    }
  }

  #observe(record: RawEvent): void {
    if (record.sessionId !== this.session.id || record.agentPath.length > 0) {
      return;
    }
    if (record.kind === "request" && record.direction === "toRuntime") {
      if (record.body.kind === "dispose") {
        this.#closed = "disposed";
      }
      this.#requests.set(record.id, record);
    }
    if (record.kind === "response") {
      if (record.body.kind === "exited") {
        this.#closed = "runtime_exited";
      }
      if (record.body.kind === "released") {
        this.#closed = "session_released";
      }
      const request = this.#requests.get(record.requestId);
      this.#requests.delete(record.requestId);
      if (record.body.kind === "accepted" && request !== undefined) {
        this.#accept(request);
      }
    }
    if (record.kind === "frame" && record.seq >= this.#since) {
      for (const event of record.body.events) {
        if (event.kind === "tool_call_started") {
          this.#tools.add(event.callId);
        }
        if (event.kind === "tool_call_ended") {
          this.#tools.delete(event.callId);
        }
        if (event.kind === "turn_ended") {
          this.#ended = true;
        }
      }
    }
    if (this.#closed !== undefined) {
      this.#ended = true;
    }
    if (this.#ended) {
      this.#end.resolve();
    }
  }

  async join(
    input: string,
    options: Identified,
    wait: number,
  ): Promise<DeliverResult> {
    const { inputId } = options;
    this.#deadline = Math.min(this.#deadline, performance.now() + wait);
    this.#pending++;
    let queued: ControlOutcome | undefined = undefined;
    try {
      queued = await this.session.queue(input, options);
      if (queued.kind === "rejected") {
        return { ...refused(inputId, queued), undeliveredInputIds: [inputId] };
      }
      this.#accepted = true;
    } finally {
      this.#pending--;
      if (this.#pending === 0 && !this.#accepted) {
        this.#finish();
      } else if (this.#accepted) {
        clearTimeout(this.#timer);
        const remaining = this.#deadline - performance.now();
        if (
          !this.accepting ||
          this.#ended ||
          this.#tools.size === 0 ||
          remaining <= 0
        ) {
          this.#collect();
        } else {
          this.#timer = setTimeout(() => {
            this.#collect();
          }, remaining);
        }
      }
    }
    await this.done;
    const result = this.#result;
    if (
      result !== undefined &&
      !this.#dispatched.has(inputId) &&
      (result.landed === "rejected" || result.mergedInputIds.includes(inputId))
    ) {
      return { ...result, inputId };
    }
    return { landed: "queued", inputId, result: queued };
  }

  #hasEnded(): boolean {
    return this.#ended;
  }

  #finish(): void {
    clearTimeout(this.#timer);
    this.#off();
    interrupts.delete(this.session);
    this.#finished.resolve();
  }

  async #take(entry: Held): Promise<Withdrawal> {
    try {
      return { ...entry, outcome: await this.withdraw(entry.input.inputId) };
    } catch (error) {
      return {
        ...entry,
        outcome: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  #collect(): void {
    this.accepting = false;
    clearTimeout(this.#timer);
    // Take ownership synchronously before a natural turn end drains the adapter's queue.
    for (const [id, entry] of this.#held) {
      this.#held.delete(id);
      this.#taken.push(this.#take(entry));
    }
    if (this.#pending === 0) {
      void this.#send();
    }
  }

  async #send(): Promise<void> {
    const inputs: DeliverMergeInput[] = [];
    const ids: string[] = [];
    const reject = (
      code: RejectionCode,
      reason: string,
      result?: Refusal,
    ): void => {
      this.#result = {
        landed: "rejected",
        code,
        reason,
        undeliveredInputIds: ids,
        ...(result === undefined ? {} : { result }),
        ...(result?.failure === undefined ? {} : { failure: result.failure }),
      };
    };
    try {
      const taken = await Promise.all(this.#taken);
      let failure: Refusal | Error | undefined = undefined;
      for (const { input, outcome } of taken.toSorted(
        (a, b) => a.seq - b.seq,
      )) {
        if (outcome instanceof Error) {
          failure ??= outcome;
          continue;
        }
        if (outcome.kind === "rejected") {
          if (outcome.code === "not_queued") {
            this.#dispatched.add(input.inputId);
            continue;
          }
          failure ??= outcome;
          if (this.#closed === undefined) {
            continue;
          }
        }
        inputs.push(input);
        ids.push(input.inputId);
      }
      if (failure instanceof Error) {
        reject("error", failure.message);
        return;
      }
      if (failure !== undefined) {
        reject(failure.code, failure.reason, failure);
        return;
      }
      if (inputs.length === 0) {
        return;
      }
      if (!this.#ended && running(this.session) !== this.#since) {
        this.#ended = true;
      }
      if (!this.#ended) {
        const abort = await this.session.abort();
        if (!this.#hasEnded() && abort.kind === "rejected") {
          reject(abort.code, abort.reason, abort);
          return;
        }
        await this.#end.promise;
      }
      if (this.#closed !== undefined) {
        reject(this.#closed, "session closed during interrupt");
        return;
      }
      const merged = this.merge(inputs);
      const result = await this.session.prompt(merged.input, {
        carries: ids,
        ...(merged.images === undefined ? {} : { images: merged.images }),
      });
      if (result.kind === "rejected") {
        reject(result.code, result.reason, result);
        return;
      }
      this.#result = { landed: "prompted", mergedInputIds: ids, result };
    } catch (error) {
      reject("error", error instanceof Error ? error.message : String(error));
    } finally {
      this.#finish();
    }
  }
}
