import type { SessionState } from "./session-state";
import type { SessionRuntimes } from "./session-runtimes";
import type { Live, Turn } from "./live";
import type { SessionRecord } from "./store";
import type { RemoteRuntimes } from "../ssh/runtimes";
import type { AgentMessage } from "@yuki/client-contracts";
import type { Fold, RunEnd } from "./fold";
import type { UsageDelta } from "../usage/counters";
import type { Session } from "./runtime-contracts";
import { nativeUsage } from "@yuki/runtimes";

export class SessionAccounting {
  readonly #state: SessionState;
  readonly #runtimes: SessionRuntimes;

  constructor(state: SessionState, runtimes: SessionRuntimes) {
    this.#state = state;
    this.#runtimes = runtimes;
  }

  async captureNativeFile(live: Live): Promise<void> {
    if (live.session.nativeSessionFile === undefined) {
      return;
    }
    const expectedNativeId = live.record.nativeId;
    if (expectedNativeId === null) {
      return;
    }
    const path = await live.nativeFile();
    if (path === null || path === "" || path.includes("\0")) {
      return;
    }
    try {
      this.#state.records.saveNativeFile(live.record, path, expectedNativeId);
    } catch {
      // Host may have closed while the background probe was in flight.
    }
  }

  hooks(
    record: SessionRecord,
    remote: RemoteRuntimes | null,
  ): Pick<
    ConstructorParameters<typeof Live>[0],
    "onCommit" | "onSpan" | "onEnd"
  > {
    return {
      onCommit: (
        open: Live,
        rows: AgentMessage[],
        fold: Fold,
        seq: number | null,
        requests: readonly UsageDelta[],
        runId: string | null,
      ): void => {
        this.#state.records.append(
          open.record,
          rows,
          fold,
          seq,
          requests,
          runId,
        );
      },
      onSpan: (thread: string, span: string, run: string): void => {
        this.#state.records.linkRun(record.id, thread, span, run);
      },
      onEnd: async (live: Live, turn: Turn, end: RunEnd): Promise<void> => {
        this.#state.records.finishUsage(record.id, turn.fold.id, end);
        if (record.purpose === "chat" && end.status === "completed") {
          void this.#state.monitor(
            this.#state.titles?.afterTurn(record, turn.taskRunId),
            "[naming] fallback failed",
          );
        }
        await this.captureNativeFile(live);
        await this.reconcile(record, turn.taskRunId, remote, live.session);
      },
    };
  }

  /** Idempotent on replay, including recovery when the process is gone. */
  async reconcile(
    record: SessionRecord,
    runId: string | null,
    remote: RemoteRuntimes | null,
    session?: Session,
  ): Promise<void> {
    const root = record.nativeId;
    if (record.runtime !== "codex" || root === null || root === "") {
      return;
    }
    try {
      const profileId =
        this.#state.options.agentOf(record.agentId)?.profileId ?? null;
      const localCodexHome =
        !remote &&
        profileId !== null &&
        profileId !== "" &&
        this.#state.options.runtimeProfiles
          ? await this.#state.options.runtimeProfiles.existingLocalHome(
              "codex",
              profileId,
            )
          : undefined;
      const requests = remote
        ? await remote.rpc(
            "session.nativeUsage",
            {
              sessionId: root,
              ...(profileId === null ? {} : { profileId }),
            },
            10_000,
          )
        : await nativeUsage(
            record.runtime,
            root,
            session,
            ...(localCodexHome === undefined ? [] : [localCodexHome]),
          );
      if (
        record.nativeId !== root ||
        requests.length === 0 ||
        this.#state.get(record.id)?.nativeId !== root
      ) {
        return;
      }
      if (this.#state.records.reconcile(record, requests, runId)) {
        this.#state.views.push(record.id);
      }
    } catch {
      // Old daemons and missing or rotated logs leave the live ledger usable.
      this.#state.options.warn(
        "[sessions] native usage unavailable, keeping live counts",
      );
    }
  }

  async recoverUsage(
    sessionId: string,
    runId: string | null,
    machineId: string | null,
  ): Promise<void> {
    const record = this.#state.get(sessionId);
    if (
      !record ||
      record.runtime !== "codex" ||
      this.#state.live.get(sessionId)?.running === true
    ) {
      return;
    }
    const remote = this.#runtimes.daemonFor(machineId, record.nativeId);
    await this.reconcile(record, runId, remote?.joined ? remote : null);
  }

  /** All saved entries for the in-flight turn, including its pre-restart prefix. */
  turnRows(sessionId: string, runFrom: number): AgentMessage[] {
    return this.#state.records.turnRows(sessionId, runFrom);
  }
}
