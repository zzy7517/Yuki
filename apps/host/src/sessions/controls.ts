import type { MonitoredSessionInput } from "@yuki/remote/monitor";
import type { SessionState } from "./session-state";
import type {
  UserQuestionAnswer,
  AnswerQuestionOutcome,
  InputOrigin,
  InputImage,
  GoalSetOptions,
} from "@yuki/runtimes";
import type {
  ChatAsk,
  SessionBreakdownResult,
  TranscriptSection,
  Usage,
  NativeChildDetail,
} from "@yuki/client-contracts";
import type { HeldTurn, HeldLanding, SteerAttempt } from "./live";
import { contextReport, baselineContextSources } from "./context-report";
import { messageOf } from "@yuki/host-core/store";
import type { SessionRecord, SessionHistory } from "./store";

export class SessionControls {
  readonly #state: SessionState;

  constructor(state: SessionState) {
    this.#state = state;
  }

  /**
   * Give the runtime session holding a question the person's answer (`Session.answerQuestion`):
   * what it answered with, and the turn goes on. Null when the session is not open any more, or
   * its runtime takes no answer of the host's. A question that is already settled is the
   * runtime's own to say, in the outcome's `code` (`already_resolved`, `unknown_request`).
   */
  async answerQuestion(
    recordId: string,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome | null> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      return this.#state.blood.approvals.answerQuestion(
        record,
        requestId,
        answer,
      );
    }
    const live = this.#state.live.get(recordId);
    if (live?.session.answerQuestion === undefined) {
      return null;
    }
    const result = await live.session.answerQuestion(requestId, answer);
    return result;
  }

  /**
   * Hold text for the next turn of a session that is open (`Session.queue`). Undefined when it is not
   * open or the runtime would not take it: the caller still owns the text.
   */
  async enqueue(
    recordId: string,
    text: string,
    holdId: string,
    hooks: {
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      onAsk?: (ask: ChatAsk | null) => void;
      origin?: InputOrigin;
      /** The conversation the held turn will speak in (`TurnOptions.chat`). */
      chat?: string;
    } = {},
    images: readonly InputImage[] = [],
  ): Promise<HeldTurn | undefined> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      if (
        this.#state.blood.drivers.isRestricted(recordId) !==
        this.#state.isLeader(record)
      ) {
        return undefined;
      }
      if (hooks.chat !== undefined) {
        record.spokeIn = hooks.chat;
      }
      this.#state.tools.setTurn(record, hooks.chat ?? undefined, undefined);
      return this.#state.blood.holds.enqueue(
        record,
        text,
        holdId,
        hooks,
        images,
      );
    }
    const live = this.#state.live.get(recordId);
    if (!live || live.leader !== this.#state.isLeader(live.record)) {
      return undefined;
    }
    if (hooks.chat !== undefined) {
      live.chat = hooks.chat;
      live.record.spokeIn = hooks.chat;
    }
    // The held turn speaks in the chat it is held for, and answers no request of another agent.
    this.#state.tools.setTurn(
      live.record,
      hooks.chat ?? live.chat ?? undefined,
      undefined,
    );
    const result = await live.enqueue(text, holdId, hooks, images);
    return result;
  }

  /** Deliver a held input now. `rejected` when it is not still waiting. */
  async sendHeld(recordId: string, holdId: string): Promise<HeldLanding> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      if (
        this.#state.blood.drivers.isRestricted(recordId) !==
        this.#state.isLeader(record)
      ) {
        return "rejected";
      }
      return this.#state.blood.holds.sendHeld(record, holdId);
    }
    const live = this.#state.live.get(recordId);
    if (!live || live.leader !== this.#state.isLeader(live.record)) {
      return "rejected";
    }
    const result = await live.sendHeld(holdId);
    return result;
  }

  /** Take a held input back before its turn starts. */
  async withdrawHold(recordId: string, holdId: string): Promise<boolean> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      return this.#state.blood.holds.withdrawHold(record, holdId);
    }
    const live = this.#state.live.get(recordId);
    if (live === undefined) {
      return false;
    }
    const result = await live.withdrawHold(holdId);
    return result;
  }

  /** Stop one native task of an open session. */
  async stopTask(recordId: string, taskId: string): Promise<boolean> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      return this.#state.blood.controls.stopTask(record, taskId);
    }
    const live = this.#state.live.get(recordId);
    if (live === undefined) {
      return false;
    }
    const result = await live.stopTask(taskId);
    return result;
  }

  async breakdownReport(
    recordId: string,
    options?: { readonly includeRuntime?: boolean | undefined },
  ): Promise<SessionBreakdownResult> {
    const record = this.#state.get(recordId);
    if (!record) {
      return { breakdown: null };
    }
    const result = await contextReport(
      record,
      this.#state.live.get(recordId),
      this.#state.records,
      {
        includeRuntime: options?.includeRuntime !== false,
        now: this.#state.now,
        baseline: () =>
          baselineContextSources(
            record,
            this.#state.store,
            this.#state.options.agentOf(record.agentId),
            this.#state.tools,
          ),
      },
    );
    return result;
  }

  /** Words into the turn of this session, when one is under way and the runtime takes them. */
  async steer(
    recordId: string,
    text: string,
    images: readonly InputImage[] = [],
    origin?: InputOrigin,
    attempt?: SteerAttempt,
  ): Promise<boolean> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      if (
        this.#state.blood.drivers.isRestricted(recordId) !==
        this.#state.isLeader(record)
      ) {
        return false;
      }
      return this.#state.blood.controls.steer(record, text, images, attempt);
    }
    const live = this.#state.live.get(recordId);
    if (!live || live.leader !== this.#state.isLeader(live.record)) {
      return false;
    }
    const result = await live.steer(text, images, origin, attempt);
    return result;
  }

  /** Set the runtime's native goal. False when this session has none. */
  async setGoal(
    recordId: string,
    options: {
      objective: string;
      status?: string;
      tokenBudget?: number;
    },
  ): Promise<boolean> {
    const objective = options.objective.trim();
    if (objective === "") {
      return false;
    }
    // Preserve unknown non-empty statuses returned by newer runtimes.
    const status = (options.status?.trim() ?? "") || undefined;
    const budget = options.tokenBudget;
    const tokenBudget =
      typeof budget === "number" && Number.isInteger(budget) && budget > 0
        ? budget
        : undefined;
    const asked: GoalSetOptions = {
      objective,
      ...(status === undefined ? {} : { status }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
    };
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      return this.#state.blood.controls.setGoal(record, asked);
    }
    const goal = this.#state.live.get(recordId)?.session.goal;
    if (goal === undefined) {
      return false;
    }
    try {
      const outcome = await goal.set(asked);
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** Clear the runtime's native goal. False when this session has none. */
  async clearGoal(recordId: string): Promise<boolean> {
    const record = this.#state.records.get(recordId);
    if (
      record !== undefined &&
      this.#state.blood.ready &&
      this.#state.blood.drivers.has(recordId)
    ) {
      return this.#state.blood.controls.clearGoal(record);
    }
    const goal = this.#state.live.get(recordId)?.session.goal;
    if (goal === undefined) {
      return false;
    }
    try {
      const outcome = await goal.clear();
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** The runtime process's memory, read now. Null when it cannot be read. */
  async resources(
    recordId: string,
  ): Promise<{ rss: number; processes: number } | null> {
    const session = this.#state.live.get(recordId)?.session;
    if (session?.resources === undefined) {
      return null;
    }
    try {
      const reading = await session.resources();
      if (reading === null) {
        return null;
      }
      return { rss: reading.rss, processes: reading.processes };
    } catch {
      return null;
    }
  }

  /** Direct in-process live sessions on the primary machine for on-demand resource inspection. */
  liveLocalSessionInputs(
    primaryMachineId: string,
  ): readonly MonitoredSessionInput[] {
    const out: MonitoredSessionInput[] = [];
    for (const live of this.#state.live.values()) {
      if (live.gone) {
        continue;
      }
      const machineId =
        this.#state.options.agentOf(live.record.agentId)?.machineId ??
        primaryMachineId;
      if (machineId !== primaryMachineId) {
        continue;
      }
      // Skip sessions already hosted in the local SessionBroker so we never double-query them.
      const nativeId = live.record.nativeId;
      if (
        nativeId !== null &&
        this.#state.options.localDaemon
          ?.allRuntimes()
          .some((remote) => remote.mirrorOf(nativeId) !== undefined) === true
      ) {
        continue;
      }
      const read = live.session.resources?.bind(live.session);
      out.push({
        sessionId: live.record.nativeId ?? live.record.id,
        hostId: live.record.id,
        runtimeId: live.record.runtime,
        cwd: live.record.cwd,
        running: live.hasWork,
        startedAt: live.record.createdAt,
        shared: live.session.placement === "shared",
        ...(read === undefined ? {} : { readOarResources: read }),
      });
    }
    return out;
  }

  /** The runtime's session file, while the session is open. */
  async nativeFile(recordId: string): Promise<string | null> {
    const live = this.#state.live.get(recordId);
    if (live === undefined) {
      return null;
    }
    const expectedNativeId = live.record.nativeId;
    const path = await live.nativeFile();
    if (path !== null && path !== "" && !path.includes("\0")) {
      this.#state.records.saveNativeFile(live.record, path, expectedNativeId);
    }
    return path;
  }

  /**
   * Probe an already-open session for its runtime-verified native session file without ever
   * opening or waking a closed runtime process.
   */
  async probeNativeFile(
    recordId: string,
    timeoutMs = 5000,
  ): Promise<
    | { kind: "not_live" }
    | { kind: "unsupported" }
    | { kind: "verified"; path: string; verifiedAt: number }
    | { kind: "missing" }
    | { kind: "failed"; reason: string }
  > {
    const live = this.#state.live.get(recordId);
    if (live === undefined || live.gone) {
      return { kind: "not_live" };
    }
    if (live.session.nativeSessionFile === undefined) {
      return { kind: "unsupported" };
    }
    const expectedNativeId = live.record.nativeId;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    try {
      const path = await Promise.race([
        live.session.nativeSessionFile(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("timed out querying native session file"));
          }, timeoutMs);
          timer.unref();
        }),
      ]);
      if (typeof path !== "string" || path === "" || path.includes("\0")) {
        return { kind: "missing" };
      }
      const verifiedAt = this.#state.records.saveNativeFile(
        live.record,
        path,
        expectedNativeId,
      );
      return { kind: "verified", path, verifiedAt };
    } catch (error) {
      return { kind: "failed", reason: messageOf(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A session of an SSH machine is about to be ended from the host's page
   * (`sshHosts.stopSession`), by the machine's id of it: the turn under way in it is stopped as
   * the user stopped it, so that the session's going ends it as stopped, not as failed. The board
   * is told of the same for a task's run that works in it (`tasks/index.ts`).
   */
  stopOnMachine(nativeId: string): void {
    for (const live of this.#state.live.values()) {
      if (live.record.nativeId === nativeId) {
        void live.abort();
      }
    }
  }

  /* ---------------------------------------------------------------- what a client reads */

  /**
   * The session, shown to clients: `resync` is how a client that follows one makes sure it is a
   * target. One that was retired is not followed any more (its side moved to another), and an id
   * the host never made is an error naming it.
   */
  require(id: string): SessionRecord {
    const record = this.#state.get(id);
    if (record === undefined || record.retired) {
      throw new Error(`no session is ${id}`);
    }
    this.#state.views.show(record);
    return record;
  }

  /** The newest rows of the transcript, oldest first, and how many are before them. */
  transcript(record: SessionRecord): TranscriptSection {
    return this.#state.records.transcript(record);
  }

  /** A page of rows before `beforeSeq` (the newest when omitted), oldest first. */
  history(
    record: SessionRecord,
    beforeSeq?: number,
    limit?: number,
  ): SessionHistory {
    return this.#state.records.history(record, beforeSeq, limit);
  }

  /** A picture a view left out: the part at `index` of the message entry's content. */
  image(
    record: SessionRecord,
    entryId: string,
    index: number,
  ): { mimeType: string; data: string } | undefined {
    return this.#state.records.image(record, entryId, index);
  }

  /** What the session cost so far (evaluated live against the catalog): zero when nothing reported. */
  usage(record: SessionRecord): Usage {
    return this.#state.records.usage(record);
  }

  pushAllUsage(): void {
    this.#state.views.pushAllUsage();
  }

  nativeChildDetail(
    sessionId: string,
    childKey: string,
    afterSeq?: number,
  ): NativeChildDetail | undefined {
    return this.#state.views.nativeChildDetail(sessionId, childKey, afterSeq);
  }
}
