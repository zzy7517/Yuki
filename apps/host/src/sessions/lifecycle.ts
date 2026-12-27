/** The process lease for a session is shared by direct opens, broker recovery and SSH replay. */
import type { SessionRecord } from "./store";
import { messageOf } from "@yuki/host-core/store";
import { Unavailable, type Live, type RunOutcome } from "./live";

type Attached =
  | { live: Live; outcome: Promise<RunOutcome> | null }
  | { gone: true; why: string };

export class SessionLifecycle {
  readonly #live = new Map<string, Live>();

  /** The host is going away: held inputs are begun in no session from here on, in this host. */
  #closing = false;

  readonly #opening = new Map<
    string,
    {
      record: SessionRecord;
      controller: AbortController;
      outcome: Promise<Attached>;
    }
  >();

  /** Processes being let go, by session: the next one waits for them. */
  readonly #lettingGo = new Map<string, Promise<void>>();
  constructor(
    private readonly hooks: {
      changed: (sessionId: string) => void;
      pushChildren: (sessionId: string) => void;
      flush: (live: Live) => void;
      warn: (message: string) => void;
      drain: () => void;
    },
  ) {}

  get active(): ReadonlyMap<string, Live> {
    return this.#live;
  }
  get stopping(): boolean {
    return this.#closing;
  }
  pending(id: string): boolean {
    return this.#opening.has(id);
  }

  /** Resolve an in-flight attach before deciding whether another process may start. */
  async open(
    record: SessionRecord,
    start: (signal: AbortSignal) => Promise<Live>,
  ): Promise<Live> {
    const joined = await this.#begin(record, async (signal) => {
      const live = await start(signal);
      return { live, outcome: live.rejoined };
    });
    if ("gone" in joined) {
      throw new Unavailable(joined.why);
    }
    return joined.live;
  }

  rejoin(
    record: SessionRecord,
    start: (signal: AbortSignal) => Promise<Attached>,
  ): Promise<Attached> {
    return this.#begin(record, (signal) => {
      const current = this.#live.get(record.id);
      if (current && !current.gone) {
        return Promise.resolve({ live: current, outcome: current.rejoined });
      }
      return start(signal);
    });
  }

  #begin(
    record: SessionRecord,
    start: (signal: AbortSignal) => Promise<Attached>,
  ): Promise<Attached> {
    const id = record.id;
    if (this.#closing) {
      return Promise.resolve({ gone: true, why: "The host is stopping." });
    }
    const opening = this.#opening.get(id);
    if (opening) {
      return opening.outcome;
    }
    const controller = new AbortController();
    const { signal } = controller;
    // CLI adapters need not support cancellation. Release callers immediately,
    // leaving the original operation responsible for any resources arriving late.
    const cancelled = Promise.withResolvers<Attached>();
    const cancel = (): void => {
      cancelled.resolve({ gone: true, why: signal.reason.message });
    };
    signal.addEventListener("abort", cancel, { once: true });
    const started = Promise.resolve(this.#lettingGo.get(id)).then(() => {
      signal.throwIfAborted();
      return start(signal);
    });
    const outcome = Promise.race([started, cancelled.promise]).finally(() => {
      signal.removeEventListener("abort", cancel);
      if (this.#opening.get(id)?.controller === controller) {
        this.#opening.delete(id);
      }
    });
    this.#opening.set(id, { record, controller, outcome });
    return outcome;
  }

  cancelWhere(matches: (record: SessionRecord) => boolean): void {
    for (const [id, opening] of this.#opening) {
      if (!matches(opening.record)) {
        continue;
      }
      this.#opening.delete(id);
      opening.controller.abort(
        new Unavailable(
          this.#closing ? "The host is stopping." : "The session was closed.",
        ),
      );
    }
  }

  // A fresh session persists its native id before listeners can read it.
  register(live: Live, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.#closing) {
      throw new Unavailable("The host is stopping.");
    }
    this.#live.set(live.record.id, live);
    this.hooks.changed(live.record.id);
  }
  closing(): void {
    this.#closing = true;
    this.cancelWhere(() => true);
    for (const live of this.#live.values()) {
      live.releasing();
    }
  }

  async release(live: Live): Promise<void> {
    if (this.#live.get(live.record.id) !== live) {
      return this.#lettingGo.get(live.record.id);
    }
    this.hooks.flush(live);
    this.#live.delete(live.record.id);
    const letting = this.#releaseRuntime(live);
    this.#lettingGo.set(live.record.id, letting);
    this.hooks.changed(live.record.id);
    this.hooks.pushChildren(live.record.id);
    await letting;
    if (live.draining) {
      this.hooks.drain();
    }
  }
  async #releaseRuntime(live: Live): Promise<void> {
    try {
      await live.release();
    } catch (error) {
      this.hooks.warn(
        `[sessions] letting a runtime go failed: ${messageOf(error)}`,
      );
    } finally {
      this.hooks.flush(live);
      this.#lettingGo.delete(live.record.id);
    }
  }

  detachRemote(options?: { deferToolClose?: boolean }): () => void {
    const closers: Array<() => void> = [];
    for (const live of [...this.#live.values()]) {
      if (live.remote && !live.detached && !live.gone) {
        const closeTools = this.#detach(live, options);
        if (closeTools !== undefined) {
          closers.push(closeTools);
        }
      }
    }
    return () => {
      for (const close of closers) {
        close();
      }
    };
  }

  /** Let go of a session of an SSH machine as the host stops: nothing is asked of the machine. */
  #detach(
    live: Live,
    options?: { deferToolClose?: boolean },
  ): (() => void) | undefined {
    this.hooks.flush(live);
    if (this.#live.get(live.record.id) !== live) {
      return undefined;
    }
    this.#live.delete(live.record.id);
    const closeTools = live.detach(options);
    this.hooks.changed(live.record.id);
    this.hooks.pushChildren(live.record.id);
    return closeTools;
  }

  /** Cancel outstanding starts before releasing the processes already registered. */
  async closeAll(): Promise<void> {
    this.closing();
    this.detachRemote();
    await Promise.all([
      ...this.#lettingGo.values(),
      ...[...this.#live.values()].map((live) => this.release(live)),
    ]);
  }
}
