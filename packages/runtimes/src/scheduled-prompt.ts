import type {
  ScheduledPromptRuntime,
  ScheduledPromptSession,
  SessionEnvOverlay,
  SessionEvent,
  SessionOptions,
} from "./contracts";

const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

export interface ActiveScheduleSession {
  readonly cancel: (reason: string) => void;
  readonly abort: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

export async function stopScheduledSessions(
  sessions: Set<ActiveScheduleSession>,
): Promise<void> {
  const active = [...sessions];
  sessions.clear();
  await Promise.allSettled(
    active.map(async (session) => {
      session.cancel("Scheduled session aborted on shutdown");
      await session.abort();
      await session.dispose();
    }),
  );
}

/** The model's own name out of an agent's `runtime:modelId`. */
function modelIdOf(model: string | null): string | null {
  if (model === null) {
    return null;
  }
  const cut = model.indexOf(":");
  const stripped = (cut <= 0 ? model : model.slice(cut + 1)).trim();
  return stripped === "" ? null : stripped;
}

function formatTimeout(timeoutMs: number): string {
  return timeoutMs >= 1000
    ? `${String(Math.round(timeoutMs / 1000))}s`
    : `${String(timeoutMs)}ms`;
}

export interface ScheduledPromptOutcome {
  readonly output: string | null;
  readonly error: string | null;
  readonly nativeSessionId: string | null;
}

interface ScheduledPrompt {
  readonly prompt: string;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly runtime: ScheduledPromptRuntime | undefined;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
  readonly env?: SessionEnvOverlay | undefined;
  readonly runTimeoutMs: number | undefined;
  readonly activeSessions: Set<ActiveScheduleSession>;
  readonly stopped: () => boolean;
  readonly canStart: () => boolean;
}

// A timeout, shutdown and finally can all reach the same native session.
function cleanupFor(
  session: ScheduledPromptSession,
): Pick<ActiveScheduleSession, "abort" | "dispose"> {
  let aborting: Promise<void> | null = null;
  let disposing: Promise<void> | null = null;
  async function abort(): Promise<void> {
    try {
      await session.abort();
    } catch {
      // A dead runtime can no longer acknowledge cleanup.
    }
  }
  async function dispose(): Promise<void> {
    if (aborting) {
      await aborting;
    }
    try {
      await session.dispose();
    } catch {
      // Preserve the turn's outcome if the native process already exited.
    }
  }
  return {
    async abort() {
      aborting ??= abort();
      await aborting;
    },
    async dispose() {
      disposing ??= dispose();
      await disposing;
    },
  };
}

async function send(
  session: ScheduledPromptSession,
  prompt: string,
  finish: (error: string) => void,
): Promise<void> {
  try {
    const outcome = await session.prompt(prompt);
    if (outcome.kind === "rejected") {
      finish(`Runtime rejected prompt (${outcome.code}): ${outcome.reason}`);
    }
  } catch (error) {
    finish(error instanceof Error ? error.message : String(error));
  }
}

/** A revoked claim returns null. Its owner drops the provisional run without publishing a failure. */
export async function runScheduledPrompt(
  request: ScheduledPrompt,
): Promise<ScheduledPromptOutcome | null> {
  if (!request.canStart()) {
    return null;
  }
  if (request.stopped()) {
    return {
      output: null,
      error: "Scheduled session aborted on shutdown",
      nativeSessionId: null,
    };
  }
  const runtime = request.runtime;
  if (!runtime) {
    return {
      output: null,
      error: `Runtime '${request.runtimeId}' is not available`,
      nativeSessionId: null,
    };
  }

  let session: ScheduledPromptSession | null = null;
  let off: (() => void) | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let activeEntry: ActiveScheduleSession | null = null;
  let disposeSession: (() => Promise<void>) | null = null;
  try {
    const installation = await runtime.installation?.();
    if (!request.canStart()) {
      return null;
    }
    if (!installation || installation.kind !== "available") {
      return {
        output: null,
        error: `Runtime '${request.runtimeId}' is not installed`,
        nativeSessionId: null,
      };
    }
    if (request.stopped()) {
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId: null,
      };
    }
    const model = modelIdOf(request.model);
    const sessionOptions: SessionOptions = {
      cwd: request.cwd,
      ...(request.env && Object.keys(request.env).length > 0
        ? { env: request.env }
        : {}),
      ...(model !== null ? { model } : {}),
      ...(request.thinkingLevel !== null
        ? { effort: request.thinkingLevel }
        : {}),
      ...(request.runtimeId === "claude"
        ? { disallowedTools: ["AskUserQuestion"] }
        : {}),
    };
    session = await runtime.session(installation, sessionOptions);
    const cleanup = cleanupFor(session);
    const abortSession = cleanup.abort;
    disposeSession = cleanup.dispose;
    // Installation and session creation both yield to pause/delete requests.
    if (!request.canStart()) {
      await abortSession();
      return null;
    }
    const rootId = session.id;
    if (request.stopped()) {
      await abortSession();
      return {
        output: null,
        error: "Scheduled session aborted on shutdown",
        nativeSessionId: rootId,
      };
    }
    let textBuffer = "";
    const done = Promise.withResolvers<string | null>();
    let settled = false;
    const finish = (error: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      done.resolve(error);
    };

    activeEntry = {
      cancel: finish,
      abort: abortSession,
      dispose: disposeSession,
    };
    request.activeSessions.add(activeEntry);

    const timeoutMs = request.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timeoutTimer = setTimeout(() => {
        void abortSession();
        finish(`Scheduled session timed out after ${formatTimeout(timeoutMs)}`);
      }, timeoutMs);
      timeoutTimer.unref();
    }

    off = session.events((event: SessionEvent) => {
      if (event.sessionId !== rootId || event.agentPath.length > 0) {
        return;
      }
      if (event.kind === "text_delta") {
        if (textBuffer.length < MAX_OUTPUT_CHARS) {
          textBuffer += event.text.slice(
            0,
            MAX_OUTPUT_CHARS - textBuffer.length,
          );
        }
        return;
      }
      if (event.kind === "app_request") {
        void abortSession();
        finish("Scheduled session requested interactive input");
        return;
      }
      if (event.kind === "turn_ended") {
        if (event.outcome.kind === "completed") {
          finish(null);
        } else if (event.outcome.kind === "aborted") {
          finish("Scheduled session was aborted");
        } else {
          finish(
            event.outcome.reason ||
              `Scheduled session failed (${event.outcome.failure})`,
          );
        }
        return;
      }
      if (event.kind === "exited") {
        finish(
          typeof event.reason === "string" && event.reason !== ""
            ? `Session exited: ${event.reason}`
            : "Session exited unexpectedly",
        );
      }
    });

    // A hung prompt must not prevent timeout or shutdown from resolving done.
    void send(session, request.prompt, finish);
    const error = await done.promise;
    const trimmed = textBuffer.trim();
    return {
      output: trimmed === "" ? null : trimmed.slice(0, MAX_OUTPUT_CHARS),
      error,
      nativeSessionId: rootId,
    };
  } catch (error) {
    if (!activeEntry && !request.canStart()) {
      return null;
    }
    return {
      output: null,
      error: error instanceof Error ? error.message : String(error),
      nativeSessionId: session?.id ?? null,
    };
  } finally {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
    }
    off?.();
    if (activeEntry !== null) {
      request.activeSessions.delete(activeEntry);
    }
    await disposeSession?.();
  }
}
