import type {
  ActiveScheduleSession,
  ScheduledPromptOutcome,
} from "@yuki/runtimes";
import { errorMessage } from "@yuki/remote-protocol";
import type { Store } from "@yuki/host-core/store";
import type { AgentSnapshot, Agents } from "../agents";
import type { Sessions } from "../sessions";
import type { LocalScheduleRunRequest, ScheduleLocalDaemon } from "./execution";

const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

function formatTimeout(timeoutMs: number): string {
  return timeoutMs >= 1000
    ? `${String(Math.round(timeoutMs / 1000))}s`
    : `${String(timeoutMs)}ms`;
}

function latestSessionRowId(db: Pick<Store, "value">): number {
  const raw = db.value("SELECT COALESCE(MAX(rowid), 0) FROM session");
  return typeof raw === "number" && Number.isFinite(raw)
    ? raw
    : Number(raw ?? 0);
}

/** Read-only lookup of the naming session row just created synchronously by `Sessions.oneshot`. */
function findCreatedNamingSessionId(
  db: Pick<Store, "value">,
  afterRowId: number,
  agentId: string,
): string | null {
  const raw = db.value(
    "SELECT id FROM session WHERE rowid > ? AND agent_id = ? AND purpose = 'naming' ORDER BY rowid DESC LIMIT 1",
    afterRowId,
    agentId,
  );
  return typeof raw === "string" && raw !== "" ? raw : null;
}

function resolveBloodAgent(options: {
  readonly request: LocalScheduleRunRequest;
  readonly snapshotAgent: AgentSnapshot | undefined;
  readonly profileId: string | null;
  readonly agents: Agents;
  readonly primaryMachineId: string;
}): AgentSnapshot | null {
  const { request, snapshotAgent, profileId, agents, primaryMachineId } =
    options;
  const base =
    snapshotAgent ??
    (request.schedule.agentId !== null
      ? undefined
      : agents
          .list()
          .find(
            (entry) =>
              entry.systemRole === null &&
              (entry.machineId ?? primaryMachineId) === primaryMachineId &&
              entry.runtime === request.runtimeId,
          ));
  if (base === undefined) {
    return null;
  }
  const effectiveModel = request.model ?? base.model ?? null;
  const effectiveThinking = request.thinkingLevel ?? base.thinkingLevel ?? null;
  return {
    ...base,
    runtime: request.runtimeId,
    model: effectiveModel,
    thinkingLevel: effectiveThinking,
    profileId,
  };
}

export interface BloodScheduleDeps {
  readonly db: Pick<Store, "value">;
  readonly agents: Agents;
  readonly sessions?: Sessions | undefined;
  readonly localDaemon?: ScheduleLocalDaemon | undefined;
  readonly primaryMachineId: string;
  readonly runTimeoutMs?: number | undefined;
}

export interface BloodScheduleRunControl {
  readonly request: LocalScheduleRunRequest;
  readonly snapshotAgent: AgentSnapshot | undefined;
  readonly profileId: string | null;
  readonly activeSessions: Set<ActiveScheduleSession>;
  readonly stopped: () => boolean;
  readonly canStart: () => boolean;
  readonly revokeSignal?: AbortSignal | undefined;
  readonly onDeferredRelease?: ((released: Promise<void>) => void) | undefined;
}

interface BloodRunState {
  sessionId: string | null;
  oneshotSettled: boolean;
  askedInteractive: boolean;
  revokedBeforePrompt: boolean;
  stoppedByHost: boolean;
  timedOutWhileStarting: boolean;
  releasePromise: Promise<void> | null;
}

function createRunState(): BloodRunState {
  return {
    sessionId: null,
    oneshotSettled: false,
    askedInteractive: false,
    revokedBeforePrompt: false,
    stoppedByHost: false,
    timedOutWhileStarting: false,
    releasePromise: null,
  };
}

/**
 * Returns a Blood scheduled prompt runner when this host runs on the Blood broker and
 * Blood owns `request.runtimeId`, or `null` when the legacy OAR path should be used.
 */
export function bloodPromptRunnerFor(
  deps: BloodScheduleDeps,
  runtimeId: string,
  model: string | null,
):
  | ((
      control: BloodScheduleRunControl,
    ) => Promise<ScheduledPromptOutcome | null>)
  | null {
  const { sessions, localDaemon, primaryMachineId } = deps;
  if (
    sessions === undefined ||
    localDaemon === undefined ||
    localDaemon.backendKind !== "blood"
  ) {
    return null;
  }
  const launch = localDaemon.bloodLaunchFor(
    { id: "", runtime: runtimeId, model },
    { machineId: primaryMachineId, model },
  );
  if (launch === null) {
    return null;
  }
  return async (
    control: BloodScheduleRunControl,
  ): Promise<ScheduledPromptOutcome | null> => {
    const outcome = await runBloodScheduledPrompt({
      ...control,
      agents: deps.agents,
      db: deps.db,
      sessions,
      localDaemon,
      primaryMachineId,
      runTimeoutMs: deps.runTimeoutMs,
    });
    return outcome;
  };
}

async function runBloodScheduledPrompt(
  options: BloodScheduleRunControl & {
    readonly agents: Agents;
    readonly db: Pick<Store, "value">;
    readonly sessions: Sessions;
    readonly localDaemon: ScheduleLocalDaemon;
    readonly primaryMachineId: string;
    readonly runTimeoutMs: number | undefined;
  },
): Promise<ScheduledPromptOutcome | null> {
  const {
    request,
    snapshotAgent,
    profileId,
    agents,
    db,
    sessions,
    localDaemon,
    primaryMachineId,
    runTimeoutMs,
    activeSessions,
    stopped,
    canStart,
    revokeSignal,
    onDeferredRelease,
  } = options;

  if (!canStart()) {
    return null;
  }
  if (stopped()) {
    return {
      output: null,
      error: "Scheduled session aborted on shutdown",
      nativeSessionId: null,
    };
  }

  const agent = resolveBloodAgent({
    request,
    snapshotAgent,
    profileId,
    agents,
    primaryMachineId,
  });
  if (agent === null) {
    return {
      output: null,
      error:
        request.schedule.agentId !== null
          ? "Assigned agent is no longer available"
          : "No agent configured for this schedule",
      nativeSessionId: null,
    };
  }

  const timeoutMs =
    runTimeoutMs !== undefined &&
    runTimeoutMs > 0 &&
    Number.isFinite(runTimeoutMs)
      ? runTimeoutMs
      : DEFAULT_RUN_TIMEOUT_MS;
  const controller = new AbortController();
  const state = createRunState();
  const isAskedInteractive = (): boolean => state.askedInteractive;
  const isRevokedBeforePrompt = (): boolean => state.revokedBeforePrompt;
  const isStoppedByHost = (): boolean => state.stoppedByHost;
  let offApproval: (() => void) | undefined = undefined;
  let activeEntry: ActiveScheduleSession | null = null;
  let activeDispose: Promise<void> | null = null;

  // Never cache a no-op when `startSession` has not registered the session as managed yet.
  const disposeBloodSession = async (): Promise<void> => {
    if (activeDispose !== null) {
      await activeDispose;
      return;
    }
    if (state.sessionId === null) {
      return;
    }
    const record = sessions.get(state.sessionId);
    if (
      record === undefined ||
      !sessions.blood.ready ||
      !sessions.blood.drivers.has(state.sessionId)
    ) {
      return;
    }
    activeDispose = (async (): Promise<void> => {
      try {
        await sessions.blood.dispose(record);
      } catch {
        // Broker may already have detached or reaped the session.
      } finally {
        activeDispose = null;
      }
    })();
    await activeDispose;
  };

  const hasPromptStartedOrFinished = (): boolean => {
    if (state.oneshotSettled) {
      return true;
    }
    if (state.sessionId === null) {
      return false;
    }
    if (sessions.blood.isRunning(state.sessionId)) {
      return true;
    }
    const record = sessions.get(state.sessionId);
    return record !== undefined && record.lastSeq > 0;
  };

  const onRevoke = (): void => {
    if (!hasPromptStartedOrFinished()) {
      state.revokedBeforePrompt = true;
      controller.abort();
    }
  };
  revokeSignal?.addEventListener("abort", onRevoke, { once: true });

  const nativeIdOf = (): string | null =>
    state.sessionId === null
      ? null
      : (sessions.get(state.sessionId)?.nativeId ?? null);

  try {
    if (!sessions.blood.ready) {
      await localDaemon.ensureConnected();
    }
    if (isRevokedBeforePrompt() || !canStart()) {
      return null;
    }
    if (stopped() || isStoppedByHost()) {
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId: null,
      };
    }

    activeEntry = {
      cancel: (): void => {
        state.stoppedByHost = true;
        controller.abort();
      },
      abort: async (): Promise<void> => {
        state.stoppedByHost = true;
        controller.abort();
        if (state.sessionId !== null) {
          try {
            await sessions.stop(state.sessionId);
          } catch {
            // Session may already have finished or broker may be stopping.
          }
        }
      },
      dispose: disposeBloodSession,
    };
    activeSessions.add(activeEntry);

    const runName =
      request.runId !== undefined && request.runId !== ""
        ? `schedule:${request.schedule.id}:${request.runId}`
        : `schedule:${request.schedule.id}`;

    // `Sessions.oneshot` inserts its `purpose = 'naming'` row synchronously before yielding
    // to Blood RPC, so reading the created row id here lets us bind headless approval rejection
    // and deterministic Blood process disposal without mutating any session table.
    const afterRowId = latestSessionRowId(db);
    const oneshotPromise = sessions.oneshot(agent, {
      conversationId: null,
      cwd: request.cwd,
      prompt: request.schedule.prompt,
      name: runName,
      timeoutMs,
      signal: controller.signal,
      canStart: () => {
        const ok = canStart();
        if (!ok) {
          state.revokedBeforePrompt = true;
        }
        return ok;
      },
      onRelease: (released) => {
        state.releasePromise = released;
      },
    });
    state.sessionId = findCreatedNamingSessionId(db, afterRowId, agent.id);
    if (state.sessionId !== null) {
      const boundSessionId = state.sessionId;
      offApproval = sessions.blood.approvals.onApproval(
        boundSessionId,
        async (req): Promise<void> => {
          if (state.askedInteractive) {
            return;
          }
          state.askedInteractive = true;
          const record = sessions.get(boundSessionId);
          if (record !== undefined) {
            try {
              await sessions.blood.approvals.answerApproval(
                record,
                req.requestId,
                req.turnId,
                "cancel",
              );
            } catch {
              // Session may already be aborting.
            }
          }
          controller.abort();
          try {
            await sessions.stop(boundSessionId);
          } catch {
            // Ignore if already stopped.
          }
        },
      );
    }

    const answer = await oneshotPromise;
    state.oneshotSettled = true;
    const nativeSessionId = nativeIdOf();

    if (isAskedInteractive()) {
      return {
        output: null,
        error: "Scheduled session requested interactive input",
        nativeSessionId,
      };
    }
    if (isRevokedBeforePrompt() && answer.end.status !== "completed") {
      return null;
    }
    if (isStoppedByHost() || (stopped() && answer.end.status !== "completed")) {
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId,
      };
    }
    if (answer.timedOut) {
      if (
        state.sessionId !== null &&
        sessions.blood.isStarting(state.sessionId)
      ) {
        state.timedOutWhileStarting = true;
      }
      return {
        output: null,
        error: `Scheduled session timed out after ${formatTimeout(timeoutMs)}`,
        nativeSessionId,
      };
    }
    if (answer.end.status === "completed") {
      const trimmed = answer.text.trim();
      return {
        output: trimmed === "" ? null : trimmed.slice(0, MAX_OUTPUT_CHARS),
        error: null,
        nativeSessionId,
      };
    }
    if (answer.end.status === "aborted") {
      return {
        output: null,
        error: "Scheduled session was aborted",
        nativeSessionId,
      };
    }
    return {
      output: null,
      error: answer.end.error || "Scheduled session failed",
      nativeSessionId,
    };
  } catch (error) {
    const nativeSessionId = nativeIdOf();
    if (isAskedInteractive()) {
      return {
        output: null,
        error: "Scheduled session requested interactive input",
        nativeSessionId,
      };
    }
    if (
      isRevokedBeforePrompt() ||
      (!hasPromptStartedOrFinished() && !canStart())
    ) {
      return null;
    }
    if (isStoppedByHost() || stopped()) {
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId,
      };
    }
    return {
      output: null,
      error: errorMessage(error),
      nativeSessionId,
    };
  } finally {
    state.oneshotSettled = true;
    revokeSignal?.removeEventListener("abort", onRevoke);
    offApproval?.();
    if (activeEntry !== null) {
      activeSessions.delete(activeEntry);
    }
    if (state.timedOutWhileStarting && state.releasePromise !== null) {
      // Return promptly on timeout during `startSession`, while deferring worktree cleanup
      // and host shutdown drain until the late-settling Blood session is disposed.
      onDeferredRelease?.(state.releasePromise);
    } else {
      await disposeBloodSession();
      if (state.releasePromise !== null) {
        await state.releasePromise;
      }
    }
  }
}
