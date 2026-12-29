import type { SessionState } from "./session-state";
import type { Live } from "./live";
import { rowOf, sqlText } from "@yuki/host-core/store";
import type { SessionRecord } from "./store";

export class SessionRetirement {
  readonly #state: SessionState;

  /**
   * What a task's session is owed once the run working in it is over, by session: its agent's
   * model or runtime changed under the run (`remodel`, `retireAgent`).
   */
  readonly #owed = new Map<string, () => void>();

  /** Conversations marked for deferred idle release while a run or open is in flight. */
  readonly #deferredConversations = new Set<string>();

  /** In-flight task/chat run count per conversation (covers the `#open()` -> `prompt()` window). */
  readonly #activeRuns = new Map<string, number>();

  /** In-flight `open`/`resume` call count per conversation. */
  readonly #openingConversations = new Map<string, number>();

  constructor(state: SessionState) {
    this.#state = state;
  }

  /** Mark the start of an active run for `conversationId` (paired with `endRun`). */
  beginRun(conversationId: string): void {
    this.#activeRuns.set(
      conversationId,
      (this.#activeRuns.get(conversationId) ?? 0) + 1,
    );
  }

  /** Mark the end of an active run for `conversationId`, honoring any deferred idle release. */
  endRun(conversationId: string): void {
    const next = (this.#activeRuns.get(conversationId) ?? 0) - 1;
    if (next > 0) {
      this.#activeRuns.set(conversationId, next);
      return;
    }
    this.#activeRuns.delete(conversationId);
    if (this.#deferredConversations.has(conversationId)) {
      this.#flushDeferredConversation(conversationId);
    }
  }

  /** Mark the start of an in-flight `open`/`resume` for `conversationId` (paired with `endOpen`). */
  beginOpen(conversationId: string): void {
    this.#openingConversations.set(
      conversationId,
      (this.#openingConversations.get(conversationId) ?? 0) + 1,
    );
  }

  /** Mark the end of an in-flight `open`/`resume` for `conversationId`. */
  endOpen(
    conversationId: string,
    options?: { readonly failed?: boolean | undefined },
  ): void {
    const next = (this.#openingConversations.get(conversationId) ?? 0) - 1;
    if (next > 0) {
      this.#openingConversations.set(conversationId, next);
      return;
    }
    this.#openingConversations.delete(conversationId);
    if (
      options?.failed === true &&
      this.#deferredConversations.has(conversationId)
    ) {
      this.#flushDeferredConversation(conversationId);
    }
  }

  /** Flush any deferred idle release for `conversationId` if no run, open, or turn is active. */
  flushDeferredRelease(conversationId: string): void {
    if (this.#deferredConversations.has(conversationId)) {
      this.#flushDeferredConversation(conversationId);
    }
  }

  #hasPendingOpen(conversationId: string): boolean {
    for (const id of this.#state.records.conversationIds(conversationId)) {
      if (this.#state.lifecycle.pending(id)) {
        return true;
      }
    }
    for (const live of this.#state.live.values()) {
      if (
        live.record.conversationId === conversationId &&
        live.record.purpose === "chat" &&
        this.#state.lifecycle.pending(live.record.id)
      ) {
        return true;
      }
    }
    return false;
  }

  #flushDeferredConversation(conversationId: string): void {
    if (
      (this.#activeRuns.get(conversationId) ?? 0) > 0 ||
      (this.#openingConversations.get(conversationId) ?? 0) > 0 ||
      this.#hasPendingOpen(conversationId)
    ) {
      return;
    }
    const matching = [...this.#state.live.values()].filter(
      (one) =>
        one.record.conversationId === conversationId &&
        one.record.purpose === "chat",
    );
    if (matching.some((one) => one.running)) {
      return;
    }
    this.#deferredConversations.delete(conversationId);
    for (const one of matching) {
      void this.#state.lifecycle.release(one);
    }
  }

  /**
   * Let an agent's runtime processes go, stopping any turn under way: it is being taken away, or
   * changed in how it answers. Resolves when every one of its turns has ended. The sessions in
   * `keep` are left alone: a run is working in them.
   */
  async releaseAgent(
    agentId: string,
    keep: readonly Live[] = [],
  ): Promise<void> {
    this.#state.lifecycle.cancelWhere(
      (record) =>
        record.agentId === agentId &&
        !keep.some((live) => live.record.id === record.id),
    );
    await Promise.all(
      [...this.#state.live.values()]
        .filter((one) => one.record.agentId === agentId && !keep.includes(one))
        .map(async (one) => {
          await this.#state.lifecycle.release(one);
        }),
    );
  }

  /**
   * Release idle live CLI processes matching `(machineId, runtime, profileId)`
   * so re-login / logout takes effect on the next turn without interrupting
   * an active turn in flight.
   */
  async releaseProfile(
    machineId: string,
    runtime: string,
    profileId: string | null,
  ): Promise<void> {
    await Promise.all(
      [...this.#state.live.values()]
        .filter((one) => {
          if (one.running || one.hasWork) {
            return false;
          }
          if (one.record.runtime !== runtime) {
            return false;
          }
          if (one.profileId !== profileId) {
            return false;
          }
          const liveMachine =
            this.#state.options.agentOf(one.record.agentId)?.machineId ??
            this.#state.options.primary.id;
          return liveMachine === machineId;
        })
        .map(async (one) => {
          await this.#state.lifecycle.release(one);
        }),
    );
  }

  /**
   * Release idle chat processes for one conversation so the next turn reopens with
   * updated static instructions (`appendSystemPrompt`) without interrupting an active turn
   * or retiring the persisted native session.
   */
  async releaseIdleConversation(conversationId: string): Promise<void> {
    this.#state.lifecycle.cancelWhere(
      (record) =>
        record.conversationId === conversationId &&
        record.purpose === "chat" &&
        this.#state.live.get(record.id)?.running !== true,
    );
    await Promise.all(
      [...this.#state.live.values()]
        .filter(
          (one) =>
            one.record.conversationId === conversationId &&
            one.record.purpose === "chat" &&
            !one.running,
        )
        .map(async (one) => {
          await this.#state.lifecycle.release(one);
        }),
    );
  }

  /**
   * Release idle chat processes for one conversation immediately and defer release of any
   * currently running, opening, or active-run process until the run settles (`runOver` /
   * `endRun`), preserving the persisted SQLite session row and `nativeId` (used when switching a
   * leaf task `single -> swarm`). Never cancels an in-flight `#opening`.
   */
  async releaseConversationOnIdle(
    conversationId: string,
    options?: { readonly defer?: boolean | undefined },
  ): Promise<void> {
    const matching = [...this.#state.live.values()].filter(
      (one) =>
        one.record.conversationId === conversationId &&
        one.record.purpose === "chat",
    );
    const hasRunning = matching.some((one) => one.running);
    const hasOpening =
      (this.#openingConversations.get(conversationId) ?? 0) > 0 ||
      this.#hasPendingOpen(conversationId);
    const hasActiveRun =
      options?.defer === true ||
      (this.#activeRuns.get(conversationId) ?? 0) > 0;

    if (hasRunning || hasOpening || hasActiveRun) {
      this.#deferredConversations.add(conversationId);
      if (!hasOpening && !hasActiveRun) {
        const idle = matching.filter((one) => !one.running);
        await Promise.all(
          idle.map(async (one) => {
            await this.#state.lifecycle.release(one);
          }),
        );
      }
      return;
    }

    this.#deferredConversations.delete(conversationId);
    await Promise.all(
      matching.map(async (one) => {
        await this.#state.lifecycle.release(one);
      }),
    );
  }

  /**
   * Release any open runtime processes belonging to a soft-deleted project (shared project
   * contexts, project chats, or tasks of the project), keeping persisted session rows intact.
   */
  async releaseProject(projectId: string): Promise<void> {
    const convIds = new Set(
      this.#state.store
        .readAll(
          rowOf({ id: sqlText }),
          "SELECT id FROM conversation WHERE project_id = ?",
          projectId,
        )
        .map((row) => row.id),
    );
    const taskIds = new Set(
      this.#state.store
        .readAll(
          rowOf({ id: sqlText }),
          "SELECT id FROM task WHERE project_id = ?",
          projectId,
        )
        .map((row) => row.id),
    );
    const belongs = (record: SessionRecord): boolean =>
      record.projectId === projectId ||
      (record.conversationId !== null && convIds.has(record.conversationId)) ||
      (record.taskId !== null && taskIds.has(record.taskId));
    this.#state.lifecycle.cancelWhere(belongs);
    await Promise.all([
      ...[...this.#state.live.values()]
        .filter((one) => belongs(one.record))
        .map(async (one) => {
          await this.#state.lifecycle.release(one);
        }),
      ...(this.#state.blood.ready
        ? this.#state.blood
            .managedSessionIds()
            .map((id) => this.#state.records.get(id))
            .filter(
              (record): record is SessionRecord =>
                record !== undefined && belongs(record),
            )
            .map(async (record) => {
              await this.#state.blood.dispose(record).catch(() => {});
            })
        : []),
    ]);
  }

  /**
   * Start a conversation's sides over, each with an empty context: every session that holds one
   * is let go and retired, and each member's next wake opens a new one. What was said in them
   * stays where it is. Names the sessions that were cleared.
   */
  async clearConversation(conversationId: string): Promise<string[]> {
    this.#deferredConversations.delete(conversationId);
    this.#state.lifecycle.cancelWhere(
      (record) =>
        record.conversationId === conversationId && record.purpose === "chat",
    );
    const ids = this.#state.records.conversationIds(conversationId);
    const live = [...this.#state.live.values()].filter(
      (one) =>
        one.record.conversationId === conversationId &&
        one.record.purpose === "chat",
    );
    for (const one of live) {
      if (!ids.includes(one.record.id)) {
        ids.push(one.record.id);
      }
    }
    await Promise.all(
      live.map(async (one) => {
        await this.#state.lifecycle.release(one);
      }),
    );
    if (ids.length === 0) {
      return [];
    }
    return this.retireIdleConversation(conversationId, ids);
  }

  /** Switch an idle project entry atomically. Shared project sessions survive. */
  retireIdleConversation(
    conversationId: string,
    sessionIds?: readonly string[],
  ): string[] {
    if (sessionIds === undefined) {
      this.#deferredConversations.delete(conversationId);
    }
    this.#state.lifecycle.cancelWhere(
      (record) =>
        record.conversationId === conversationId &&
        record.purpose === "chat" &&
        (sessionIds === undefined || sessionIds.includes(record.id)),
    );
    const records = this.#state.records.retireConversation(
      conversationId,
      sessionIds,
    );
    for (const record of records) {
      const live = this.#state.live.get(record.id);
      if (live) {
        void this.#state.lifecycle.release(live);
      }
      this.#state.hide(record.id);
      this.#state.views.push(record.id);
    }
    return records.map((record) => record.id);
  }

  /**
   * Start an agent's context in a project over, every chat of the project's with it: what is
   * open for it is let go, every instance of it is retired, and each chat's member row points at
   * nothing until the agent's next turn there makes an instance. What was said in the chats
   * stays where it is. Names the instances that were cleared.
   */
  async clearContext(projectId: string, agentId: string): Promise<string[]> {
    this.#state.lifecycle.cancelWhere(
      (record) => record.projectId === projectId && record.agentId === agentId,
    );
    await Promise.all(
      [...this.#state.live.values()]
        .filter(
          (one) =>
            one.record.projectId === projectId &&
            one.record.agentId === agentId,
        )
        .map(async (one) => {
          await this.#state.lifecycle.release(one);
        }),
    );
    const records = this.#state.records.clearContext(projectId, agentId);
    for (const record of records) {
      this.#state.hide(record.id);
      this.#state.views.push(record.id);
    }
    return records.map((record) => record.id);
  }

  /**
   * The agent answers on another runtime now: every side it holds starts over on it. What the
   * old sessions said stays where it is.
   *
   * A task's session that a run is working in is left to the run: stopped now, the run would be
   * cut short, and retired now, the run's log would be gone from under it. It is retired when the
   * run is over (`runOver`).
   */
  retireAgent(agentId: string): void {
    const working = this.#workingOf(agentId);
    this.#state.lifecycle.cancelWhere(
      (record) =>
        record.agentId === agentId &&
        !working.some((one) => one.record.id === record.id),
    );
    const records = this.#state.records.retireAgent(
      agentId,
      working.map((one) => one.record.id),
    );
    for (const row of records) {
      this.#state.hide(row.id);
    }
    for (const record of records) {
      this.#state.views.push(record.id);
    }
    for (const one of working) {
      this.#owed.set(one.record.id, () => {
        this.#retire(one);
      });
    }
  }

  /**
   * The agent's model changed. Its open processes are let go (when none is answering), so its
   * sides are opened again on the model; the rows say which. A task's session that a run is
   * working in is left to the run: it takes the model when the run is over (`runOver`), so the
   * task's next run opens on it.
   */
  async remodel(agentId: string, model: string | null): Promise<void> {
    const working = this.#workingOf(agentId);
    this.#state.records.remodel(
      agentId,
      model,
      working.map((one) => one.record.id),
    );
    for (const one of working) {
      this.#owed.set(one.record.id, () => {
        // The run's turn may have left the model it ran on in the row: the row says the agent's.
        this.#state.records.saveModel(one.record.id, model);
        void this.#state.lifecycle.release(one);
      });
    }
    await this.releaseAgent(agentId, working);
  }

  /**
   * The run that worked in this task's session is over. What its agent's change (of model, of
   * runtime) left for the session while the run was under way is done now.
   */
  runOver(sessionId: string): void {
    const owed = this.#owed.get(sessionId);
    if (owed !== undefined) {
      this.#owed.delete(sessionId);
      owed();
    }
    const conversationId =
      this.#state.live.get(sessionId)?.record.conversationId ??
      this.#state.records.get(sessionId)?.conversationId ??
      null;
    if (
      conversationId !== null &&
      this.#deferredConversations.has(conversationId)
    ) {
      this.#flushDeferredConversation(conversationId);
    }
  }

  /**
   * The host is going away. Stopping the turn under way makes a runtime deliver what it holds as
   * the next turn, so from here on no session begins a held input: it stays waiting, and the host
   * that starts after runs it (`Engine.recover`). Said before anything is stopped, not only when
   * the processes go, which is last.
   */
  closing(): void {
    this.#state.lifecycle.closing();
  }

  /** Background-only sessions do not have an active task_run or a working message. */
  localBackground(): SessionRecord[] {
    return [...this.#state.live.values()]
      .filter((live) => !live.remote && !live.running && live.hasWork)
      .map((live) => live.record);
  }

  async closeAll(): Promise<void> {
    this.#deferredConversations.clear();
    this.#activeRuns.clear();
    this.#openingConversations.clear();
    this.#state.childWrites.flushAll();
    const pending = [...this.#owed];
    for (const [sessionId, owed] of pending) {
      this.#owed.delete(sessionId);
      owed();
    }
    await this.#state.lifecycle.closeAll();
    await this.#state.blood.drainTaskBridges();
    this.#state.childWrites.flushAll();
    this.#state.views.closeChildStreams();
  }

  /**
   * The task is deleted, and the rows of its sessions with it. A runtime process still open for
   * one (its run ended, and the session was not idle long enough) is let go, and clients stop
   * following them: there is nothing left for them to read.
   */
  forgetTask(taskId: string): void {
    this.#state.lifecycle.cancelWhere((record) => record.taskId === taskId);
    for (const id of this.#state.views.sessionsForTask(taskId)) {
      this.#state.hide(id);
    }
    const sessions = [...this.#state.live.values()];
    for (const one of sessions) {
      if (one.record.taskId === taskId) {
        void this.#state.lifecycle.release(one);
      }
    }
  }

  /**
   * The worktree the task's sessions were working in is gone: they are let go, since a process
   * whose working directory is not there any more has nowhere to be. The rows stay, and a client
   * keeps reading them — the task itself is untouched (`tasks/cleanup.ts`).
   */
  letGoTask(taskId: string): void {
    this.#state.lifecycle.cancelWhere((record) => record.taskId === taskId);
    for (const id of this.#state.views.sessionsForTask(taskId)) {
      void this.#state.monitor(
        this.#state.blood.releaseTaskSession(id),
        "[sessions] task bridge release failed",
      );
    }
    const sessions = [...this.#state.live.values()];
    for (const one of sessions) {
      if (one.record.taskId === taskId) {
        void this.#state.lifecycle.release(one);
      }
    }
  }

  /**
   * The task's sessions of an agent that have a turn under way: a run is working in each. What is
   * done to the agent's other sessions waits for these until the run is over, since it would cut
   * the run short.
   */
  #workingOf(agentId: string): Live[] {
    return [...this.#state.live.values()].filter(
      (one) =>
        one.record.agentId === agentId &&
        one.record.taskId !== null &&
        one.running,
    );
  }

  /** Retire a session `retireAgent` left to a run: the row says so, clients stop following it, and what is open for it is let go. */
  #retire(live: Live): void {
    this.#state.records.retireMember(live.record);
    this.#state.hide(live.record.id);
    this.#state.views.push(live.record.id);
    void this.#state.lifecycle.release(live);
  }
}
