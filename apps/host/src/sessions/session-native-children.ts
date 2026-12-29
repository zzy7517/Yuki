import type { SessionState } from "./session-state";
import type { SessionRuntimes } from "./session-runtimes";
import { rowOf, sqlText } from "@yuki/host-core/store";
import {
  saveNativeChildRecord,
  settlePersistedNativeChildren,
} from "./native-child-store";

export class SessionNativeChildren {
  readonly #state: SessionState;
  readonly #runtimes: SessionRuntimes;

  constructor(state: SessionState, runtimes: SessionRuntimes) {
    this.#state = state;
    this.#runtimes = runtimes;
    state.blood.bindHostProjections({
      onNativeChildren: (sessionId, children): void => {
        if (this.#state.records.get(sessionId) === undefined) {
          return;
        }
        for (const child of children) {
          saveNativeChildRecord(this.#state.store, sessionId, child);
        }
        this.#state.views.push(sessionId);
        this.#state.views.pushChildStreams(sessionId);
      },
      onContext: (sessionId, saved): void => {
        const record = this.#state.records.get(sessionId);
        if (record === undefined) {
          return;
        }
        this.#state.records.saveContext(record, saved);
        this.#state.views.push(sessionId);
      },
      onTitle: (sessionId, title): void => {
        const record = this.#state.records.get(sessionId);
        if (record === undefined) {
          return;
        }
        this.#state.onTitle(record, title);
      },
    });
  }

  /**
   * Settle non-terminal native subagents owned by a task's sessions when the task enters
   * `in_review`, `done`, or `cancelled`.
   */
  settleTaskNativeChildren(
    taskId: string,
    status: "completed" | "stopped",
    liveScope: "no_terminal_event" | "all" = "no_terminal_event",
    persistedScope: "no_terminal_event" | "all" = liveScope,
  ): void {
    const at = this.#state.now();
    const handled = new Set<string>();
    for (const live of this.#state.live.values()) {
      if (live.record.taskId !== taskId) {
        continue;
      }
      handled.add(live.record.id);
      live.settleNativeChildren(status, liveScope, at);
    }
    const rows = this.#state.store.readAll(
      rowOf({ id: sqlText }),
      `SELECT DISTINCT s.id
         FROM session s
         JOIN session_native_child nc ON nc.session_id = s.id
        WHERE nc.status NOT IN ('completed', 'failed', 'stopped')
          AND (
            s.task_id = ?
            OR s.conversation_id IN (SELECT id FROM conversation WHERE task_id = ?)
          )`,
      taskId,
      taskId,
    );
    for (const row of rows) {
      if (handled.has(row.id)) {
        continue;
      }
      this.settlePersisted(row.id, status, persistedScope, at);
    }
  }

  /**
   * Startup recovery for persisted native children left non-terminal by an earlier process:
   * - Always converges `no_terminal_event = 1` rows (e.g. Antigravity, Mistral Vibe) whose
   *   parent session has no active turn.
   * - Converges all non-terminal rows for sessions whose runtime process cannot have survived
   *   the host restart (local non-daemon runtimes or offline local SessionBroker).
   * - Leaves daemon-hosted `no_terminal_event = 0` sessions (e.g. Claude/Codex background
   *   work on SSH or a live local Broker) intact for `rejoinBackground`.
   */
  recoverNativeChildren(): void {
    const at = this.#state.now();
    const rows = this.#state.store.readAll(
      rowOf({ session_id: sqlText }),
      `SELECT DISTINCT session_id
         FROM session_native_child
        WHERE status NOT IN ('completed', 'failed', 'stopped')`,
    );
    for (const row of rows) {
      const sessionId = row.session_id;
      if (
        this.#state.live.has(sessionId) ||
        this.#state.blood.drivers.has(sessionId)
      ) {
        continue;
      }
      const record = this.#state.get(sessionId);
      if (record === undefined) {
        continue;
      }
      if (this.#state.records.hasActivePersistedTurn(record)) {
        continue;
      }
      const taskStatus =
        record.taskId === null
          ? undefined
          : this.#state.store.readValue(
              sqlText,
              "SELECT status FROM task WHERE id = ?",
              record.taskId,
            );
      const noTerminalStatus: "completed" | "stopped" =
        taskStatus === "in_review" || taskStatus === "done"
          ? "completed"
          : "stopped";
      this.settlePersisted(
        sessionId,
        noTerminalStatus,
        "no_terminal_event",
        at,
      );
      const agent = this.#state.options.agentOf(record.agentId);
      const machineId = agent?.machineId ?? null;
      const isPrimary = this.#runtimes.machineNamed(machineId) === null;
      const survives =
        this.#runtimes.isDaemonHosted(machineId) &&
        (!isPrimary || this.#runtimes.isLocalBrokerOnline());
      if (!survives) {
        this.settlePersisted(sessionId, "stopped", "all", at);
      }
    }
  }

  settlePersisted(
    sessionId: string,
    status: "completed" | "stopped",
    scope: "no_terminal_event" | "all",
    at = this.#state.now(),
  ): void {
    const settled = settlePersistedNativeChildren(
      this.#state.store,
      sessionId,
      status,
      { scope, at },
    );
    if (settled.length === 0) {
      return;
    }
    this.#state.views.push(sessionId);
    this.#state.views.pushChildStreams(sessionId);
  }
}
