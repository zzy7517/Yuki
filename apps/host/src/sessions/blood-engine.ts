import type { RemoteProgram } from "../ssh/remote";
import type { RunOutcome, TurnOpen } from "./live";
import type { SessionRecord, SessionStore, BloodCommitBatch } from "./store";
import { BloodApprovals, type BloodApprovalRequest } from "./blood/approvals";
import { BloodControls, type DriverTarget } from "./blood/controls";
import { HeldInputs } from "./blood/holds";
import { TurnCommits, type BloodTurnResult } from "./blood/turn-commits";
import {
  type BloodHostProjections,
  parseBloodContextSaved,
  parseBloodNativeChildren,
} from "./blood/snapshots";
import {
  isPlainRecord,
  readNum,
  readStr,
  type BloodSessionCapabilities,
  helloConnGenOf,
  supportsBloodSessionEngine,
} from "./blood/wire";

import {
  BloodDrivers,
  isUnknownSession,
  type AcquireTaskBridge,
  type BloodSessionStartOptions,
} from "./blood/drivers";

export interface BloodPromptOptions {
  readonly turnId?: string | undefined;
  readonly goalAction?: string | undefined;
  readonly taskRunId?: string | null | undefined;
  readonly onApproval?:
    | ((req: BloodApprovalRequest) => void | Promise<void>)
    | undefined;
}

export interface BloodSessionClientDeps {
  readonly acquireTaskBridge?: AcquireTaskBridge;
  readonly records: SessionStore;
  readonly onCommitted?:
    | ((sessionId: string, batch: BloodCommitBatch) => void)
    | undefined;
  readonly onStateChange?: ((sessionId: string) => void) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}

/**
 * Host-side consumer for Blood `yuki-server broker` (`session.engineV1` + `session.commitBatchV1`).
 * Never runs TS `Fold` or turn-folding state machines; commits Blood `session.commitBatch`
 * envelopes atomically through `SessionStore.applyCommitBatch` and sends `session.commitAck`
 * ONLY after SQLite `COMMIT` succeeds.
 */
export class BloodSessionClient {
  readonly #records: SessionStore;
  readonly #onCommitted:
    | ((sessionId: string, batch: BloodCommitBatch) => void)
    | undefined;
  readonly #onStateChange: ((sessionId: string) => void) | undefined;
  readonly #warn: ((message: string) => void) | undefined;
  #projections: BloodHostProjections = {};
  #program: RemoteProgram | null = null;
  #connGen = 0;
  readonly #offs: (() => void)[] = [];
  readonly #running = new Map<string, string>();
  readonly drivers: BloodDrivers;
  readonly #disposing = new Map<string, Promise<Record<string, unknown>>>();
  readonly #starting = new Map<string, { stopped: boolean }>();

  readonly approvals: BloodApprovals;
  readonly controls: BloodControls;
  readonly holds: HeldInputs;
  readonly #commits: TurnCommits;
  constructor(deps: BloodSessionClientDeps) {
    this.#records = deps.records;
    this.#onCommitted = deps.onCommitted;
    this.#onStateChange = deps.onStateChange;
    this.#warn = deps.warn;
    const program = (): RemoteProgram => this.#requireProgram();
    this.drivers = new BloodDrivers(
      deps.records,
      program,
      deps.acquireTaskBridge,
    );

    const target = (record: SessionRecord): DriverTarget | null => {
      const nativeId = this.#nativeIdOf(record);
      if (
        !this.#program ||
        nativeId === null ||
        this.drivers.get(record.id)?.nativeId !== nativeId
      ) {
        return null;
      }
      return {
        program: this.#program,
        connGen: this.#connGen,
        nativeId,
        turnId: this.#running.get(record.id),
      };
    };
    this.approvals = new BloodApprovals(
      program,
      (record) => this.#nativeIdOf(record),
      deps.onStateChange,
      deps.warn,
    );
    this.controls = new BloodControls({
      target,
      capabilitiesOf: (id): BloodSessionCapabilities | undefined =>
        this.drivers.capabilitiesOf(id),
      onStateChange: deps.onStateChange,
    });
    this.holds = new HeldInputs(
      deps.records,
      target,
      this.approvals,
      (id, tid) => {
        this.#running.set(id, tid);
      },
    );
    this.#commits = new TurnCommits(
      deps.records,
      program,
      (id) => {
        this.#running.delete(id);
        this.#onStateChange?.(id);
      },
      deps.warn,
    );
  }

  get program(): RemoteProgram | null {
    return this.#program;
  }

  get connGen(): number {
    return this.#connGen;
  }

  get ready(): boolean {
    return this.#program !== null && supportsBloodSessionEngine(this.#program);
  }

  /** Read-only projection of whether Blood reports a turn currently running for `sessionId`. */
  isRunning(sessionId: string): boolean {
    return this.#running.has(sessionId);
  }

  /** Bind Host store/view projection callbacks for Blood native children, context, and titles. */
  bindHostProjections(projections: BloodHostProjections): void {
    this.#projections = projections;
  }

  /** Whether `sessionId` is currently inside async `startSession`. */
  isStarting(sessionId: string): boolean {
    return this.#starting.has(sessionId);
  }

  /** Record a stop request arriving while `startSession` is still in flight. */
  markStopRequested(sessionId: string): void {
    const start = this.#starting.get(sessionId);
    if (start) {
      start.stopped = true;
    }
  }

  /** Attach this consumer to a `session.engineV1` Blood Broker connection. */
  attachProgram(program: RemoteProgram): void {
    if (this.#program === program) {
      return;
    }
    this.detachProgram();
    if (!supportsBloodSessionEngine(program)) {
      return;
    }
    this.#program = program;
    this.#connGen = helloConnGenOf(program);

    const listen = (
      method: string,
      handle: (id: string, params: Record<string, unknown>) => void,
    ): void => {
      this.#offs.push(
        program.on(`session.${method}`, (params) => {
          if (this.#program !== program) {
            return;
          }
          const id = readStr(params, "sessionId");
          const gen = readNum(params, "connGen");
          if (
            id === null ||
            (this.#connGen > 0 && gen !== null && gen !== this.#connGen)
          ) {
            return;
          }
          handle(id, params);
        }),
      );
    };
    listen("commitBatch", (id, params) => {
      const committed = this.#commits.apply(program, params, this.#connGen);
      if (!committed) {
        return;
      }
      const { batch, ack } = committed;
      this.drivers.bind(batch.nativeId, id);
      this.drivers.committed(id);
      if (batch.final) {
        this.controls.end(id, batch.turnId);
        this.#running.delete(id);
        this.approvals.clear(id);
      }
      this.#onCommitted?.(id, batch);
      this.#onStateChange?.(id);
      if (batch.final) {
        const end = batch.end ?? { status: "completed" };
        this.holds.committed(id, batch.turnId, end);
        this.#commits.resolve(id, {
          turnId: batch.turnId,
          end,
          committedRemoteSeq: ack.committedRemoteSeq,
          committedEntrySeq: ack.committedEntrySeq,
        });
      }
    });
    listen("heldStarted", (id, p) => {
      const holdId = readStr(p, "holdId"),
        turnId = readStr(p, "turnId");
      if (holdId === null || turnId === null) {
        return;
      }
      this.holds.started(id, holdId, turnId);
      this.#onStateChange?.(id);
    });
    listen("heldFailed", (id, p) => {
      const holdId = readStr(p, "holdId");
      if (holdId === null) {
        return;
      }
      this.holds.failed(
        id,
        holdId,
        readStr(p, "error") ?? "failed to dispatch hold",
      );
      this.#onStateChange?.(id);
    });
    listen("commandsUpdated", (id) => this.#onStateChange?.(id));
    listen("titleUpdated", (id, p) => {
      this.#projectTitle(id, p);
      this.#onStateChange?.(id);
    });
    listen("contextUpdated", (id, p) => {
      this.#projectContext(id, p.context);
      this.#onStateChange?.(id);
    });
    listen("nativeChildrenUpdated", (id, p) => {
      this.#projectNativeChildren(id, p.children);
      this.#onStateChange?.(id);
    });
    listen("goalUpdated", (id, p) => {
      this.controls.observeGoal(id, p.goal);
      this.#onStateChange?.(id);
    });
    listen("approvalRequest", (_, p) => {
      this.approvals.receive(p, this.#connGen);
    });
    listen("closed", (nativeId, p) => {
      const id = this.drivers.hostId(nativeId);
      if (id !== undefined) {
        void this.#close(
          id,
          nativeId,
          `session closed: ${readStr(p, "reason") ?? "closed"}`,
        );
      }
    });
    this.#offs.push(
      program.onEnd(() => {
        if (this.#program === program) {
          this.detachProgram();
        }
      }),
    );
  }

  async #close(id: string, nativeId: string, reason?: string): Promise<void> {
    const released = this.drivers.release(id, nativeId);
    this.controls.end(id);
    this.#commits.close(id, new Error(reason ?? "Session disposed"));
    this.#running.delete(id);
    this.approvals.clear(id);
    this.holds.close(id, {
      end:
        reason !== undefined
          ? { status: "failed", error: reason }
          : { status: "aborted" },
      rows: [],
    });
    this.#onStateChange?.(id);
    await released;
  }

  #projectTitle(id: string, p: Record<string, unknown>): void {
    const title = readStr(p, "title")?.trim();
    if (title === undefined || title === "") {
      return;
    }
    this.#projections.onTitle?.(id, title);
  }

  #projectContext(id: string, raw: unknown): void {
    const context = parseBloodContextSaved(raw);
    if (!context) {
      return;
    }
    this.#projections.onContext?.(id, context);
  }

  detachProgram(options?: { hostStopping: boolean }): void {
    for (const off of this.#offs.splice(0)) {
      off();
    }
    this.#program = null;
    this.controls.end();
    this.#connGen = 0;
    this.drivers.disconnect();
    this.#running.clear();
    this.approvals.clear();

    this.#commits.disconnect(options?.hostStopping === true);
    this.holds.disconnect(options?.hostStopping === true);
  }

  /** The task may already have been deleted from SQLite. */
  async releaseTaskSession(id: string): Promise<void> {
    const live = this.drivers.takeBridge(id);
    if (!live) {
      return;
    }
    const { bridge } = live;
    try {
      if (
        (this.#records.get(id)?.nativeId ?? live.nativeId) === live.nativeId
      ) {
        await this.dispose({ id, nativeId: live.nativeId });
      }
    } finally {
      await bridge.close();
    }
  }

  async #disposeDeadBestEffort(
    sessionId: string,
    nativeId: string | null,
  ): Promise<void> {
    if (this.#program === null) {
      return;
    }
    try {
      await this.dispose({ id: sessionId, nativeId });
    } catch {
      // Best-effort release of dead session hostId reservation on broker.
    }
  }

  /** A native context belongs to the account and role which opened it. */
  async ensureSession(
    record: SessionRecord,
    launch: BloodSessionStartOptions,
  ): Promise<void> {
    const program = this.#requireProgram();
    let resumeNativeId: string | undefined = undefined;
    // A restarted Host may have no local handle while the old driver is still alive.
    if (
      !this.drivers.has(record.id) &&
      record.nativeId !== null &&
      record.nativeId !== ""
    ) {
      let needsResumeCheck = false;
      try {
        const reattached = await this.reattach(record, {
          waitForFinal: "crashed",
        });
        if (reattached.attached.dead !== false) {
          if (reattached.finalResult !== null) {
            await reattached.finalResult;
          }
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
          needsResumeCheck = true;
        }
      } catch (error) {
        if (
          !isUnknownSession(error) ||
          this.#program !== program ||
          this.#records.get(record.id)?.nativeId !== record.nativeId
        ) {
          throw error;
        }
        if (isPlainRecord(error.data) && error.data.dead === true) {
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
        }
        needsResumeCheck = true;
      }
      if (needsResumeCheck) {
        const saved = this.#records.readPersistedContext(record.id).sources
          ?.launch;
        if (
          saved?.profileId === (launch.profile?.id ?? null) &&
          (saved.restriction === "leader") === (launch.restricted === true) &&
          saved.supportsResume === true
        ) {
          resumeNativeId = record.nativeId;
        }
      }
    }
    if (this.drivers.canReuse(record, launch)) {
      return;
    }
    if (this.drivers.has(record.id)) {
      if (this.isRunning(record.id) || this.#commits.blocked(record.id)) {
        throw new Error(
          "Cannot change account, role or model during a pending turn",
        );
      }
      const live = this.drivers.get(record.id);
      if (
        live?.profileId === (launch.profile?.id ?? null) &&
        live.restricted === (launch.restricted === true) &&
        this.drivers.capabilitiesOf(record.id)?.resume === true
      ) {
        resumeNativeId = live.nativeId;
      }
      await this.dispose(record);
      if (this.drivers.has(record.id)) {
        throw new Error("Previous session configuration is still active");
      }
    }
    await this.drivers.start(record, { ...launch, resumeNativeId });
  }

  /**
   * Production turn entry point for `Sessions.run()` when routed to a `session.engineV1`
   * Blood Broker: opens the Blood-backed ACP/OAR session if not yet managed, runs the turn
   * inside Blood `SessionEngine`, and returns the committed SQLite rows without ever touching
   * legacy TS `Live` or `Fold`.
   */
  async runTurn(
    record: SessionRecord,
    textOrPrepare:
      | string
      | (() => Promise<{
          readonly prompt: string;
          readonly contextSources?: unknown;
        }>),
    launch: BloodSessionStartOptions,
    hooks?: {
      readonly turnId?: string | undefined;
      readonly goalAction?: string | undefined;
      readonly taskRunId?: string | null | undefined;
      readonly go?: (() => boolean) | undefined;
      readonly onAsk?: TurnOpen["onAsk"];
      readonly onStart?:
        | ((start: {
            readonly runFrom: number;
            readonly sessionId: string;
            readonly contextSources?: unknown;
          }) => void)
        | undefined;
      readonly onApproval?:
        | ((req: BloodApprovalRequest) => void | Promise<void>)
        | undefined;
    },
  ): Promise<{
    readonly end: BloodTurnResult["end"];
    readonly detached?: boolean;
    readonly rows: RunOutcome["rows"];
    readonly record: SessionRecord;
  }> {
    let active = this.#records.get(record.id) ?? record;
    if (hooks?.go?.() === false) {
      return { end: { status: "aborted" }, rows: [], record: active };
    }
    if (!this.drivers.canReuse(active, launch)) {
      const start = { stopped: false };
      this.#starting.set(active.id, start);
      try {
        await this.ensureSession(active, launch);
      } finally {
        if (this.#starting.get(active.id) === start) {
          this.#starting.delete(active.id);
        }
      }
      active = this.#records.get(record.id) ?? active;
      if (start.stopped || hooks?.go?.() === false) {
        return { end: { status: "aborted" }, rows: [], record: active };
      }
    }
    let promptText = "";
    let preparedSources: unknown = undefined;
    if (typeof textOrPrepare === "function") {
      const prepared = await textOrPrepare();
      promptText = prepared.prompt;
      preparedSources = prepared.contextSources;
      if (hooks?.go?.() === false) {
        return { end: { status: "aborted" }, rows: [], record: active };
      }
    } else {
      promptText = textOrPrepare;
    }
    if (!this.drivers.canReuse(active, launch)) {
      throw new Error("Blood session changed while preparing input");
    }
    const beforeSeq = active.lastSeq;
    hooks?.onStart?.({
      runFrom: beforeSeq,
      sessionId: active.id,
      ...(preparedSources === undefined
        ? {}
        : { contextSources: preparedSources }),
    });
    let offAsk: (() => void) | undefined = undefined;
    if (hooks?.onAsk !== undefined && hooks.onApproval === undefined) {
      offAsk = this.approvals.listen(active.id, hooks.onAsk);
    }
    try {
      const result = await this.prompt(active, promptText, {
        turnId: hooks?.turnId,
        goalAction: hooks?.goalAction,
        taskRunId: hooks?.taskRunId,
        onApproval: hooks?.onApproval,
      });
      const updated = this.#records.get(record.id) ?? active;
      if (result.detached === true) {
        return { end: result.end, detached: true, rows: [], record: updated };
      }
      const rows = this.#records
        .transcript(updated)
        .messages.filter((entry) => entry.seq > beforeSeq)
        .map((entry) => entry.message);
      return {
        end: result.end,
        rows,
        record: updated,
      };
    } finally {
      offAsk?.();
      hooks?.onAsk?.(null);
    }
  }

  /** Run a prompt turn inside Blood `SessionEngine`, resolving once the final batch commits in SQLite. */
  async prompt(
    record: SessionRecord,
    text: string,
    options: BloodPromptOptions = {},
  ): Promise<BloodTurnResult> {
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(record);
    if (nativeId === null) {
      throw new Error(`Session ${record.id} has no nativeId`);
    }
    // If a prior turn's final batch rolled back in SQLite, recover and commit it BEFORE
    // starting a new turn so zero rows or billing deltas are ever overwritten (Contract A.5 / R2).
    if (this.#commits.blocked(record.id)) {
      await this.#commits.recover(record.id);
      if (this.#program !== program || this.#nativeIdOf(record) !== nativeId) {
        throw new Error("Session changed during commit recovery");
      }
    }
    this.drivers.bind(nativeId, record.id);
    const turnId =
      options.turnId !== undefined && options.turnId !== ""
        ? options.turnId
        : `blood-turn-${crypto.randomUUID()}`;
    let offApproval: (() => void) | undefined = undefined;
    if (options.onApproval !== undefined) {
      offApproval = this.approvals.onApproval(record.id, options.onApproval);
    }
    const waiter = this.#commits.watch(record.id, turnId, options.taskRunId);
    if (!this.#running.has(record.id)) {
      this.#running.set(record.id, turnId);
    }
    this.#onStateChange?.(record.id);
    try {
      const promptOpts: Record<string, unknown> = { turnId };
      const args = {
        input: text,
        options: promptOpts,
        ...(options.goalAction !== undefined
          ? { goal: { action: options.goalAction, objective: text } }
          : {}),
      };
      const reply = await program.control({
        sessionId: nativeId,
        op: "prompt",
        args,
      });
      if (reply.kind !== "accepted") {
        throw new Error(
          `Prompt refused: ${reply.code ?? reply.reason ?? reply.kind}`,
        );
      }
      return await waiter.wait();
    } catch (error) {
      waiter.cancel();
      if (
        this.#program === program &&
        this.#running.get(record.id) === turnId
      ) {
        this.#running.delete(record.id);
        this.#onStateChange?.(record.id);
      }
      throw error;
    } finally {
      offApproval?.();
    }
  }

  /** Cancel the active turn on Blood Broker (or dispose & reap the child process group). */
  async cancel(
    record: SessionRecord,
    options?: { readonly killProcessGroup?: boolean },
  ): Promise<Record<string, unknown>> {
    if (options?.killProcessGroup === true) {
      return this.dispose(record);
    }
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(record);
    if (nativeId === null) {
      throw new Error(`Session ${record.id} has no nativeId`);
    }
    const turnId =
      this.#running.get(record.id) ??
      this.approvals.pendingApprovals(record.id)[0]?.turnId;
    if (turnId === undefined) {
      return { kind: "rejected", code: "no_active_turn" };
    }
    const reply: unknown = await program.control({
      sessionId: nativeId,
      op: "abort",
      args: { turnId },
    });
    const parsed = isPlainRecord(reply) ? reply : { raw: reply };
    if (
      readStr(parsed, "kind") !== "rejected" &&
      this.#program === program &&
      this.#running.get(record.id) === turnId
    ) {
      this.approvals.clear(record.id);
      this.#onStateChange?.(record.id);
    }
    return parsed;
  }

  /** A task or conversation may already have been deleted by SQLite cascade. */
  async dispose({
    id: sessionId,
    nativeId: fallbackNativeId,
  }: {
    id: string;
    nativeId?: string | null | undefined;
  }): Promise<Record<string, unknown>> {
    const inFlight = this.#disposing.get(sessionId);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const task = this.#disposeDriver(sessionId, fallbackNativeId);
    this.#disposing.set(sessionId, task);
    try {
      return await task;
    } finally {
      this.#disposing.delete(sessionId);
    }
  }
  async #disposeDriver(
    sessionId: string,
    fallbackNativeId?: string | null,
  ): Promise<Record<string, unknown>> {
    const program = this.#requireProgram();
    const managed = this.drivers.get(sessionId);
    const persistedNativeId = this.#records.get(sessionId)?.nativeId ?? null;
    const rawNativeId =
      managed?.nativeId ?? persistedNativeId ?? fallbackNativeId ?? null;
    const nativeId =
      rawNativeId === null || rawNativeId === "" ? null : rawNativeId;
    if (nativeId === null) {
      const released = this.drivers.release(sessionId);
      this.controls.end(sessionId);
      await released;
      return { kind: "already_disposed" };
    }
    let reply: unknown = undefined;
    try {
      reply = await program.control({
        sessionId: nativeId,
        op: "dispose",
      });
    } catch (error) {
      if (isUnknownSession(error)) {
        reply = { kind: "already_disposed" };
      } else {
        throw error;
      }
    }
    const parsed = isPlainRecord(reply) ? reply : { raw: reply };
    const currentNative =
      this.drivers.get(sessionId)?.nativeId ??
      this.#records.get(sessionId)?.nativeId ??
      nativeId;
    if (
      readStr(parsed, "kind") !== "rejected" &&
      this.#program === program &&
      currentNative === nativeId
    ) {
      await this.#close(sessionId, nativeId);
    }
    return parsed;
  }

  /** Run compaction through Blood `SessionEngine` (`SessionContextState.compact_now`). */
  async compact(
    record: SessionRecord,
    launch: BloodSessionStartOptions,
    hooks?: {
      readonly go?: (() => boolean) | undefined;
      readonly onStart?:
        | ((start: { runFrom: number; sessionId: string }) => void)
        | undefined;
    },
  ): Promise<RunOutcome & { record: SessionRecord }> {
    let active = this.#records.get(record.id) ?? record;
    if (hooks?.go?.() === false) {
      return { end: { status: "aborted" }, rows: [], record: active };
    }
    if (!this.drivers.canReuse(active, launch)) {
      await this.ensureSession(active, launch);
      active = this.#records.get(record.id) ?? active;
      if (hooks?.go?.() === false) {
        return { end: { status: "aborted" }, rows: [], record: active };
      }
    }
    const program = this.#requireProgram();
    const nativeId = this.#nativeIdOf(active);
    if (nativeId === null) {
      throw new Error(`Session ${active.id} has no nativeId`);
    }
    const runFrom = active.lastSeq;
    hooks?.onStart?.({ runFrom, sessionId: active.id });
    const reply: unknown = await program.control({
      sessionId: nativeId,
      op: "compact",
    });
    const parsed = isPlainRecord(reply) ? reply : {};
    const kind = readStr(parsed, "kind");
    this.#projectContext(active.id, parsed.context);
    this.#onStateChange?.(active.id);
    const updated = this.#records.get(record.id) ?? active;
    if (kind === "compacted" || kind === "accepted") {
      return { end: { status: "completed" }, rows: [], record: updated };
    }
    return {
      end: {
        status: "failed",
        error: readStr(parsed, "reason") ?? "compact rejected",
      },
      rows: [],
      record: updated,
    };
  }

  /**
   * Reattach to an existing live or completed Blood Broker session after Host restart/disconnect,
   * starting strictly from the persisted SQLite `session.remote_seq`.
   */
  async reattach(
    record: SessionRecord,
    options?: {
      readonly taskRunId?: string | null | undefined;
      readonly waitForFinal?: "crashed" | "pending";
    },
  ): Promise<{
    readonly attached: Record<string, unknown>;
    readonly finalResult: Promise<BloodTurnResult> | null;
  }> {
    const program = this.#requireProgram();
    const persisted = this.#records.get(record.id) ?? record;
    const waiter =
      options?.waitForFinal !== undefined
        ? this.#commits.watch(persisted.id, null, options.taskRunId)
        : null;
    let attached: Record<string, unknown> = {};
    try {
      attached = await this.drivers.attach(persisted);
      if (this.#program !== program) {
        throw new Error("Connection changed during session.attach");
      }
    } catch (error) {
      waiter?.cancel();
      throw error;
    }
    // A completed or crashed turn can still owe a final commit (`pendingFinal === true`).
    // A fully settled session has no more batches to send, so waiting would block its queue.
    const idle = attached.running === false && attached.pendingFinal === false;
    const skip =
      idle || (options?.waitForFinal === "crashed" && attached.dead === false);
    if (skip) {
      waiter?.cancel();
    }
    const finalResult = skip ? null : (waiter?.wait() ?? null);
    this.controls.observeGoal(persisted.id, attached.goal);
    this.#projectTitle(persisted.id, attached);
    this.#projectContext(persisted.id, attached.context);
    if (attached.nativeChildren !== undefined) {
      this.#projectNativeChildren(persisted.id, attached.nativeChildren);
    }
    const turnId = readStr(attached, "turnId");
    if (turnId !== null && attached.running === true) {
      this.#running.set(persisted.id, turnId);
    } else {
      this.#running.delete(persisted.id);
    }

    this.approvals.restore(
      persisted.id,
      attached.pendingApprovals,
      this.#connGen,
    );
    this.#onStateChange?.(persisted.id);
    return { attached, finalResult };
  }

  #projectNativeChildren(sessionId: string, raw: unknown): void {
    const children = parseBloodNativeChildren(raw);
    if (children === null) {
      this.#warn?.(
        `[blood-engine] invalid native child snapshot for ${sessionId}, keeping previous steps`,
      );
    } else if (children.length > 0) {
      this.#projections.onNativeChildren?.(sessionId, children);
    }
  }

  async resume(
    record: SessionRecord,
    taskRunId: string | null,
    onAsk?: TurnOpen["onAsk"],
  ): Promise<
    { outcome: Promise<RunOutcome> | null } | { gone: true; why: string }
  > {
    let attached: Awaited<ReturnType<BloodSessionClient["reattach"]>> | null =
      null;
    try {
      attached = await this.reattach(record, {
        taskRunId,
        waitForFinal: "pending",
      });
    } catch (error: unknown) {
      if (isUnknownSession(error)) {
        if (isPlainRecord(error.data) && error.data.dead === true) {
          await this.#disposeDeadBestEffort(record.id, record.nativeId);
        }
        return {
          gone: true,
          why:
            taskRunId === null
              ? "The broker no longer has this chat."
              : "The broker no longer has this task.",
        };
      }
      throw error;
    }
    if (!attached.finalResult) {
      return { outcome: null };
    }
    return {
      outcome: this.#resumeReply(
        record.id,
        attached.finalResult,
        onAsk,
        attached.attached.dead !== false,
        record.nativeId,
      ),
    };
  }

  async #resumeReply(
    id: string,
    result: Promise<BloodTurnResult>,
    onAsk?: TurnOpen["onAsk"],
    disposeOnSettle = false,
    nativeId: string | null = null,
  ): Promise<RunOutcome> {
    const off = this.approvals.listen(id, onAsk, true);
    try {
      const { end, detached } = await result;
      // ReplyRuns.resume rebuilds the full transcript from the original runFrom.
      return { end, rows: [], detached: detached === true };
    } finally {
      off();
      onAsk?.(null);
      if (disposeOnSettle) {
        await this.#disposeDeadBestEffort(id, nativeId);
      }
    }
  }

  #nativeIdOf(record: Pick<SessionRecord, "id" | "nativeId">): string | null {
    const id = this.#records.get(record.id)?.nativeId ?? record.nativeId;
    return id === null || id === "" ? null : id;
  }

  #requireProgram(): RemoteProgram {
    const p = this.#program;
    if (p === null) {
      throw new Error("Blood session engine broker is not connected");
    }
    return p;
  }
}
