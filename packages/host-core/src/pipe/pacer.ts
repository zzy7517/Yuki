/**
 * The frame budget: how often a target's state may reach one socket.
 *
 * Without this, every event in a run pushes a state frame, and a streaming turn pushes one per
 * token — each of them a fresh look at the whole view. Measured on streaming sessions,
 * that put 42MB/s on the wire to one tab, and the tab spent its main thread re-reconciling a
 * view in which one character had moved.
 *
 * So a push does not send. It *marks*, and the frame that goes out is the newest state at the
 * moment the floor allows one — with the floor paid for by size: a frame of N bytes buys
 * `N / targetBytesPerSecond` milliseconds of quiet. The result is that the wire carries a
 * bounded number of bytes per second no matter how long the session is or how fast it streams,
 * and the client always gets the *latest* state rather than a queue of stale ones.
 *
 * Three properties are worth naming:
 *
 * - **The floor is dynamic.** Which session the user is looking at changes while it runs, so
 *   `minIntervalMs()` is read at publish time: the session in front streams tightly, the ones
 *   behind settle for a few updates a second.
 * - **The last state always lands.** A trailing timer means the frame that says "the run
 *   ended" cannot be dropped just because the floor was not up yet.
 * - **Nothing is lost.** Coalescing drops *intermediate* frames; the state each of them carried
 *   is a projection of the same source, and the one that goes out is the newest.
 */
import type { ServerFrame } from "@yuki/client-wire-proto";

interface PacerOptions {
  /** The floor between two frames for this socket, read at publish time. */
  minIntervalMs: () => number;
  /** The wire budget, in bytes per second. A frame of N bytes buys `N / this` ms of quiet. */
  targetBytesPerSecond?: number;
  /** Ask the sender what this socket is owed, and account for it. `undefined` = nothing. */
  next: () =>
    | { frame: ServerFrame; bytes: number; commit?: () => void }
    | undefined;
  /** Put the frame on the socket. */
  deliver: (frame: ServerFrame) => void;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  unschedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

/** 4MB/s: a long transcript's patch is tens of KB, which buys tens of milliseconds. */
const DEFAULT_BYTES_PER_SECOND = 4_000_000;

/** One socket's budget for one target. */
export class FramePacer {
  private readonly options: PacerOptions;
  private readonly now: () => number;
  private pending: "mark" | "flush" | undefined;
  private nextAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private publishing = false;

  constructor(options: PacerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  /** The state moved. Send now if the floor is up, otherwise coalesce into the next frame. */
  mark(): void {
    if (this.disposed) {
      return;
    }
    this.pending ??= "mark";
    this.publish();
  }

  /**
   * Send without waiting for the floor — a user did something, a run ended, a client just
   * attached. Still one frame: everything coalesced so far rides out together.
   */
  flush(): void {
    if (this.disposed) {
      return;
    }
    this.pending = "flush";
    this.publish();
  }

  /** Forget the accumulated quiet: the next frame goes out as soon as there is one. */
  relax(): void {
    this.nextAt = 0;
  }

  /**
   * Account for a frame this pacer did not send — the snapshot a new subscriber gets, which
   * goes out immediately because the alternative is an empty panel. A big snapshot buys its
   * quiet like any other frame; otherwise the floor restarts at zero and the client that just
   * arrived collects a burst.
   */
  spent(bytes: number): void {
    const budget =
      this.options.targetBytesPerSecond ?? DEFAULT_BYTES_PER_SECOND;
    this.nextAt =
      this.now() +
      Math.max(this.options.minIntervalMs(), (bytes * 1000) / budget);
  }

  dispose(): void {
    this.clearTimer();
    this.pending = undefined;
    this.disposed = true;
  }

  private publish(): void {
    // A synchronous sink can mark this socket again. Compute that diff only
    // after the frame already in the sink has committed its baseline.
    if (this.publishing) {
      return;
    }
    this.publishing = true;
    try {
      while (this.pending !== undefined) {
        const wait = this.nextAt - this.now();
        if (this.pending === "mark" && wait > 0) {
          this.arm(wait);
          return;
        }
        this.clearTimer();
        this.pending = undefined;
        let owed: ReturnType<PacerOptions["next"]> = undefined;
        try {
          owed = this.options.next();
        } catch {
          // Failed projection or encoding leaves the subscription's baseline intact.
          if (!this.disposed) {
            this.pending = "mark";
            this.arm(this.options.minIntervalMs());
          }
          return;
        }
        if (owed === undefined || this.disposed) {
          continue;
        }
        this.spent(owed.bytes);
        this.options.deliver(owed.frame);
        owed.commit?.();
      }
    } finally {
      this.publishing = false;
    }
  }

  private arm(ms: number): void {
    if (this.timer !== undefined) {
      return;
    }
    const schedule = this.options.schedule ?? setTimeout;
    this.timer = schedule(() => {
      this.timer = undefined;
      this.publish();
    }, ms);
  }

  private clearTimer(): void {
    const timer = this.timer;
    this.timer = undefined;
    if (timer === undefined) {
      return;
    }
    const unschedule = this.options.unschedule ?? clearTimeout;
    unschedule(timer);
  }
}

/** How often a target streams state updates under pacing. */
export const BACKGROUND_INTERVAL_MS = 600;
