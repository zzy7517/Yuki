import type { RemoteProgram } from "../../ssh/remote";
import { parseBloodCommitBatch } from "./commit";
import type { BloodCommitAck, BloodCommitBatch, SessionStore } from "../store";

export interface BloodTurnResult {
  readonly detached?: boolean;
  readonly turnId: string;
  readonly end: NonNullable<BloodCommitBatch["end"]>;
  readonly committedRemoteSeq: number | null;
  readonly committedEntrySeq: number;
}

interface TurnWaiter {
  readonly taskRunId: string | null;
  readonly turnId: string | null;
  readonly resolve: (result: BloodTurnResult | Error) => void;
}

/** Promise ownership lives with the SQLite acknowledgement, including a retried final batch. */
export class TurnCommits {
  readonly #waiters = new Map<string, Set<TurnWaiter>>();
  readonly #failedSessions = new Map<
    string,
    {
      readonly nativeId: string;
      readonly turnId: string;
      readonly taskRunId: string | null;
      readonly timer: NodeJS.Timeout;
      flush?: PromiseWithResolvers<void>;
    }
  >();

  constructor(
    private readonly records: SessionStore,
    private readonly program: () => RemoteProgram,
    private readonly failed: (id: string) => void,
    private readonly warn?: (message: string) => void,
  ) {}

  blocked(sessionId: string): boolean {
    return this.#failedSessions.has(sessionId);
  }

  apply(
    program: RemoteProgram,
    raw: Record<string, unknown>,
    generation: number,
  ): { batch: BloodCommitBatch; ack: BloodCommitAck } | null {
    const batch = parseBloodCommitBatch(raw);
    if (!batch || (generation > 0 && batch.connGen !== generation)) {
      return null;
    }
    const { sessionId, turnId } = batch;
    // A retry can outlive the original caller. Keep its task owner with the frozen batch.
    const pending = this.#failedSessions.get(sessionId);
    let taskRunId = pending?.turnId === turnId ? pending.taskRunId : null;
    for (const watcher of this.#waiters.get(sessionId) ?? []) {
      if (
        watcher.taskRunId !== null &&
        (watcher.turnId === turnId || watcher.turnId === null)
      ) {
        taskRunId ??= watcher.taskRunId;
      }
    }
    const ack = this.records.applyCommitBatch(batch, taskRunId);
    program.notify("session.commitAck", { ...ack });
    if (!ack.ok) {
      const error = new Error(ack.error ?? "SQLite commit failed");
      this.warn?.(
        `[blood-engine] SQLite commit failed for ${sessionId}: ${error.message}`,
      );
      if (batch.final) {
        this.#retryFinal(batch, error, taskRunId);
      }
      return null;
    }
    if (batch.final) {
      this.#finishRecovery(sessionId);
    }
    return { batch, ack };
  }

  watch(
    sessionId: string,
    turnId: string | null,
    taskRunId?: string | null,
  ): { wait(): Promise<BloodTurnResult>; cancel(): void } {
    // The connection can drop before the prompt or attach RPC has returned.
    // Surface that error only if the caller actually waits for the final batch.
    const deferred = Promise.withResolvers<BloodTurnResult | Error>();
    const waiter = {
      taskRunId: taskRunId ?? null,
      turnId,
      resolve: deferred.resolve,
    };
    const list = this.#waiters.get(sessionId) ?? new Set<TurnWaiter>();
    list.add(waiter);
    this.#waiters.set(sessionId, list);
    return {
      async wait(): Promise<BloodTurnResult> {
        const result = await deferred.promise;
        if (result instanceof Error) {
          throw result;
        }
        return result;
      },
      cancel: (): void => {
        if (!list.delete(waiter)) {
          return;
        }
        if (list.size === 0 && list === this.#waiters.get(sessionId)) {
          this.#waiters.delete(sessionId);
        }
      },
    };
  }

  resolve(sessionId: string, result: BloodTurnResult): void {
    const list = this.#waiters.get(sessionId);
    if (!list) {
      return;
    }
    for (const waiter of list) {
      if (
        waiter.turnId === null ||
        result.turnId === "" ||
        waiter.turnId === result.turnId
      ) {
        list.delete(waiter);
        waiter.resolve(result);
      }
    }
    if (list.size === 0) {
      this.#waiters.delete(sessionId);
    }
  }

  close(sessionId: string, error: Error): void {
    this.#finishRecovery(sessionId, error);
    const row = this.records.get(sessionId);
    this.resolve(sessionId, {
      turnId: "",
      end: { status: "failed", error: error.message },
      committedRemoteSeq: row?.remoteSeq ?? null,
      committedEntrySeq: row?.lastSeq ?? 0,
    });
  }

  disconnect(stopping: boolean): void {
    const error = new Error("Blood broker disconnected");
    for (const [id, list] of this.#waiters) {
      const record = stopping ? this.records.get(id) : undefined;
      for (const waiter of list) {
        if (record?.purpose === "chat") {
          waiter.resolve({
            turnId: waiter.turnId ?? "",
            end: { status: "aborted" },
            detached: true,
            committedRemoteSeq: record.remoteSeq,
            committedEntrySeq: record.lastSeq,
          });
        } else {
          waiter.resolve(error);
        }
      }
      list.clear();
    }
    this.#waiters.clear();
    for (const id of this.#failedSessions.keys()) {
      this.#finishRecovery(id, error);
    }
  }

  // A serial chat cannot submit the next prompt to unstick a failed final commit.
  // Retry the broker's frozen batch once. Never resubmit the driver's input.
  #retryFinal(
    batch: BloodCommitBatch,
    commitError: Error,
    taskRunId: string | null,
  ): void {
    const { sessionId, nativeId, turnId } = batch;
    const previous = this.#failedSessions.get(sessionId);
    if (previous) {
      previous.flush?.reject(commitError);
      return;
    }
    const retry = async (): Promise<void> => {
      try {
        await this.recover(sessionId);
      } catch (error) {
        if (this.#failedSessions.get(sessionId)?.turnId !== turnId) {
          return;
        }
        this.failed(sessionId);
        const row = this.records.get(sessionId);
        this.resolve(sessionId, {
          turnId,
          end: { status: "failed", error: String(error) },
          committedRemoteSeq: row?.remoteSeq ?? null,
          committedEntrySeq: row?.lastSeq ?? 0,
        });
      }
    };
    const timer = setTimeout(() => {
      void retry();
    }, 250);
    this.#failedSessions.set(sessionId, { nativeId, turnId, timer, taskRunId });
  }

  async recover(sessionId: string): Promise<void> {
    const pending = this.#failedSessions.get(sessionId);
    if (!pending) {
      return;
    }
    if (pending.flush) {
      return pending.flush.promise;
    }
    const flush = Promise.withResolvers<void>();
    pending.flush = flush;
    const timeout = setTimeout(() => {
      flush.reject(new Error("Commit retry timed out"));
    }, 5000);
    try {
      this.program().notify("session.flushCommit", {
        sessionId: pending.nativeId,
      });
      await flush.promise;
    } finally {
      clearTimeout(timeout);
      delete pending.flush;
    }
  }

  #finishRecovery(sessionId: string, error?: Error): void {
    const pending = this.#failedSessions.get(sessionId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.#failedSessions.delete(sessionId);
    if (error) {
      pending.flush?.reject(error);
    } else {
      pending.flush?.resolve();
    }
  }
}
