import { isRecord } from "@yuki/json";
import { ErrorCode, type Attached } from "@yuki/remote-protocol";
import { type RemoteProgram, RemoteRefusal } from "./remote";
import { Mirror } from "./session-mirror";
import { GapError, isSessionRecord } from "./session-record";

interface Replay {
  readonly program: RemoteProgram;
  readonly sessionId: string;
  readonly mirror: Mirror;
  readonly controller: AbortController;
}

export interface Replayed {
  readonly program: RemoteProgram;
  readonly mirror: Mirror;
  readonly attached: Attached;
}

function retainedStart(error: unknown): number {
  if (
    error instanceof RemoteRefusal &&
    error.remoteCode === ErrorCode.gap &&
    isRecord(error.data)
  ) {
    const { earliestSeq } = error.data;
    if (
      typeof earliestSeq === "number" &&
      Number.isSafeInteger(earliestSeq) &&
      earliestSeq > 0
    ) {
      return earliestSeq;
    }
  }
  throw error;
}

function replaced(): RemoteRefusal {
  return new RemoteRefusal(-1, "The session replay was superseded.");
}

/** Mirrors survive reconnects. Their pending requests belong to one transport
 * and one attach only, including retries at the daemon's retention boundary. */
export class SessionReplay {
  readonly #mirrors = new Map<string, Mirror>();
  readonly #pending = new Map<string, AbortController>();

  constructor(
    private readonly current: () => RemoteProgram | null,
    private readonly ended: (sessionId: string, reason: string) => void,
  ) {}

  get(id: string): Mirror | undefined {
    return this.#mirrors.get(id);
  }

  hold(id: string): Mirror {
    const mirror = this.get(id) ?? new Mirror(id);
    this.#mirrors.set(id, mirror);
    return mirror;
  }

  record({ sessionId, record, seq }: Record<string, unknown>): void {
    if (
      typeof sessionId !== "string" ||
      !isSessionRecord(record) ||
      (seq !== undefined && seq !== record.seq)
    ) {
      return;
    }
    const mirror = this.hold(sessionId);
    try {
      mirror.apply(record);
    } catch (error) {
      if (!(error instanceof GapError)) {
        throw error;
      }
      mirror.markClosed("a record came that the host cannot place");
    }
  }

  disconnect(): void {
    for (const attempt of this.#pending.values()) {
      attempt.abort();
    }
    this.#pending.clear();
  }

  dispose(): void {
    this.disconnect();
    for (const mirror of this.#mirrors.values()) {
      mirror.markClosed("machine removed");
    }
    this.#mirrors.clear();
  }

  #begin(program: RemoteProgram, sessionId: string, mirror: Mirror): Replay {
    if (this.current() !== program) {
      throw replaced();
    }
    this.#pending.get(sessionId)?.abort();
    const controller = new AbortController();
    this.#pending.set(sessionId, controller);
    this.#mirrors.set(sessionId, mirror);
    return { program, sessionId, mirror, controller };
  }

  #active({ program, sessionId, mirror, controller }: Replay): boolean {
    return (
      this.current() === program &&
      this.#pending.get(sessionId) === controller &&
      this.get(sessionId) === mirror
    );
  }

  #release(attempt: Replay): void {
    if (this.#active(attempt)) {
      this.#pending.delete(attempt.sessionId);
    }
  }

  async #attach(
    attempt: Replay,
    afterSeq: number,
    claimBridges: boolean,
  ): Promise<Attached> {
    if (!this.#active(attempt)) {
      throw replaced();
    }
    const { program, sessionId, mirror, controller } = attempt;
    const attached = await program.request(
      "session.attach",
      {
        sessionId,
        afterSeq,
        ...(claimBridges ? { claimBridges: true } : {}),
      },
      120_000,
    );
    if (!this.#active(attempt)) {
      throw replaced();
    }
    if (
      attached.sessionId !== sessionId ||
      !Number.isSafeInteger(attached.toSeq) ||
      attached.toSeq < -1
    ) {
      throw new Error("Unexpected session replay response");
    }
    await mirror.until(attached.toSeq, 30_000, controller.signal);
    if (!this.#active(attempt)) {
      throw replaced();
    }
    program.adopt(sessionId, attached.hostId, attached.dead, attached.reason);
    return attached;
  }

  async #resumeFromStart(
    attempt: Replay,
    claimBridges: boolean,
  ): Promise<Attached> {
    try {
      return await this.#attach(attempt, -1, claimBridges);
    } catch (error) {
      if (!this.#active(attempt)) {
        throw replaced();
      }
      const earliest = Math.max(
        retainedStart(error),
        attempt.mirror.lastSeq + 1,
      );
      attempt.mirror.resync(earliest);
      return this.#attach(attempt, earliest - 1, claimBridges);
    }
  }

  /** Install the replay boundary before attaching. Records precede the reply. */
  async resume(
    program: RemoteProgram,
    sessionId: string,
    claimBridges = false,
    restart = false,
  ): Promise<Replayed> {
    const old = this.get(sessionId);
    const reset =
      restart ||
      (old !== undefined && (old.closed !== null || old.gap !== null));
    const mirror = reset ? new Mirror(sessionId, 0) : this.hold(sessionId);
    const attempt = this.#begin(program, sessionId, mirror);
    if (reset) {
      program.forget(sessionId);
    }
    try {
      const attached = await this.#resumeFromStart(attempt, claimBridges);
      if (!this.#active(attempt)) {
        throw replaced();
      }
      return { program, mirror, attached };
    } catch (error) {
      if (this.#active(attempt)) {
        program.forget(sessionId);
        this.#pending.delete(sessionId);
        this.#mirrors.delete(sessionId);
      }
      throw error;
    } finally {
      this.#release(attempt);
    }
  }

  async gap(
    program: RemoteProgram,
    sessionId: string,
    earliestSeq: unknown,
  ): Promise<void> {
    if (this.current() !== program) {
      return;
    }
    const mirror = this.get(sessionId);
    if (
      !mirror ||
      typeof earliestSeq !== "number" ||
      !Number.isSafeInteger(earliestSeq) ||
      earliestSeq <= 0
    ) {
      this.ended(sessionId, "what the machine kept of it was lost");
      return;
    }
    const attempt = this.#begin(program, sessionId, mirror);
    const first = Math.max(mirror.lastSeq + 1, earliestSeq);
    try {
      mirror.resync(first);
      const attached = await this.#attach(attempt, first - 1, false);
      if (this.#active(attempt) && attached.dead) {
        this.ended(sessionId, attached.reason ?? "closed");
      }
    } catch {
      if (this.#active(attempt)) {
        this.ended(sessionId, "what the machine kept of it was lost");
      }
    } finally {
      this.#release(attempt);
    }
  }
}
