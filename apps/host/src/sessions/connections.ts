import type { SessionState } from "./session-state";
import type { CommandEntry } from "@yuki/runtimes";
import type { SessionTaskOutputSignal } from "../tasks/output";
import { SessionRuntimes } from "./session-runtimes";
import { SessionAccounting } from "./accounting";
import { SessionNativeChildren } from "./session-native-children";
import type { SessionRecord } from "./store";
import type { RemoteRuntimes } from "../ssh/runtimes";
import { type LiveStart, Live } from "./live";
import {
  settlePersistedNativeChildren,
  loadNativeChildRecords,
} from "./native-child-store";

export class SessionConnections {
  readonly state: SessionState;

  readonly #knownCommands = new Map<
    string,
    { readonly commands: readonly CommandEntry[]; readonly observedAt: string }
  >();

  readonly #taskOutputListeners = new Set<
    (signal: SessionTaskOutputSignal) => void
  >();
  readonly runtimes: SessionRuntimes;
  readonly accounting: SessionAccounting;
  readonly children: SessionNativeChildren;
  constructor(state: SessionState) {
    this.state = state;
    this.runtimes = new SessionRuntimes(state);
    this.accounting = new SessionAccounting(state, this.runtimes);
    this.children = new SessionNativeChildren(state, this.runtimes);
  }

  onTaskOutput(
    listener: (signal: SessionTaskOutputSignal) => void,
  ): () => void {
    this.#taskOutputListeners.add(listener);
    return () => {
      this.#taskOutputListeners.delete(listener);
    };
  }

  makeLive(
    record: SessionRecord,
    remote: RemoteRuntimes | null,
    options: LiveStart,
  ): Live {
    if (
      options.skipBefore === undefined &&
      options.persistedNativeChildren === undefined
    ) {
      // Launching a fresh process (not reattaching to a live daemon stream):
      // any persisted non-terminal children from a prior dead process cannot still be running.
      settlePersistedNativeChildren(this.state.store, record.id, "stopped", {
        scope: "all",
        at: this.state.now(),
      });
    }
    const persistedNativeChildren =
      options.persistedNativeChildren ??
      loadNativeChildRecords(this.state.store, record.id);
    const persistedManualChildren = this.state.records.loadManualChildren(
      record.id,
    );
    const draining =
      this.state.options.localDaemon?.isDrainingRuntimes(remote) === true;
    return new Live({
      ...options,
      persistedNativeChildren,
      persistedManualChildren,
      onManualChildrenPersist: (sessionId, views) => {
        this.state.records.saveManualChildren(sessionId, views);
      },
      record,
      remote: remote !== null,
      draining,
      ...(draining ? { idleMs: 250 } : {}),
      warn: this.state.options.warn,
      ...this.accounting.hooks(record, remote),
      onChange: (open) => {
        this.state.views.push(open.record.id);
      },
      onNativeChildChange: (open, change) => {
        if (change.detailChanged) {
          this.state.views.pushChild(open.record.id, change.childKey);
        }
        this.state.childWrites.changed(open, change);
      },
      onTaskOutput: (signal) => {
        for (const listener of this.#taskOutputListeners) {
          listener(signal);
        }
      },
      onIdle: (open) => void this.state.lifecycle.release(open),
      onContext: (open, saved) => {
        this.state.records.saveContext(open.record, saved);
      },
      onTitle: this.state.onTitle,
      onCommands: (sessionRecord, commands, observedAt) => {
        this.#rememberCommands(
          remote?.machineId ?? this.state.options.primary.id,
          sessionRecord.runtime,
          sessionRecord.cwd,
          commands,
          observedAt,
        );
      },
      ...(remote === null
        ? {}
        : {
            closed: (handler) => remote.onClosed(handler),
            gapped: (handler) => remote.onGap(handler),
          }),
    });
  }

  /**
   * Executable slash commands last observed from a live session, or from the
   * bounded per-(machine, runtime, cwd) in-memory cache when the target session
   * has not opened or advertised commands yet. A live session's explicit report
   * (including `[]`) is authoritative over the cache.
   */
  async observedCommands(options: {
    sessionId?: string | null | undefined;
    machineId: string;
    runtime: string;
    cwd: string;
  }): Promise<
    | {
        readonly commands: readonly CommandEntry[];
        readonly observedAt: string;
        readonly live: boolean;
      }
    | undefined
  > {
    const { sessionId, machineId, runtime, cwd } = options;
    const { primary, localDaemon, agentOf } = this.state.options;
    // A Blood broker owns both its live reports and its directory cache. A
    // missing report (or a disconnected broker) must not revive a TS snapshot.
    if (machineId === primary.id && localDaemon?.backendKind === "blood") {
      if (!this.state.blood.ready) {
        return undefined;
      }
      try {
        return await this.state.blood.drivers.queryCommands({
          sessionId,
          runtimeId: runtime,
          cwd,
        });
      } catch {
        return undefined;
      }
    }
    const open =
      sessionId !== undefined && sessionId !== null
        ? this.state.live.get(sessionId)
        : undefined;
    if (
      open?.record.runtime === runtime &&
      open.record.cwd === cwd &&
      (agentOf(open.record.agentId)?.machineId ?? primary.id) === machineId
    ) {
      const reported = open.availableCommands;
      if (reported !== undefined) {
        return { ...reported, live: true };
      }
    }
    const cached = this.#knownCommands.get(`${machineId}\0${runtime}\0${cwd}`);
    return cached && { ...cached, live: false };
  }

  #rememberCommands(
    machineId: string,
    runtime: string,
    cwd: string,
    commands: readonly CommandEntry[],
    observedAt: string,
  ): void {
    const key = `${machineId}\0${runtime}\0${cwd}`;
    this.#knownCommands.delete(key);
    this.#knownCommands.set(key, { commands, observedAt });
    while (this.#knownCommands.size > 128) {
      const oldest = this.#knownCommands.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#knownCommands.delete(oldest);
    }
  }
}
