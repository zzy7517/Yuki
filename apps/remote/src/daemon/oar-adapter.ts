import type {
  ApprovalDecision,
  AvailableInstallation,
  Event,
  RawEvent,
  Session,
  SessionOptions,
} from "@botiverse/oar";
import { parseRemoteProfileRef } from "./rpc";
import { machineLibrary } from "@yuki/machine-library";
import { ErrorCode, type SessionOpening } from "@yuki/remote-protocol";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { paths } from "../self";
import { badRequest, Refused, shapeOf } from "./errors";
import { makeServices, type ServiceOptions, type Services } from "./services";
import { prepareSession } from "./session-options";

type LoginCapture = ServiceOptions["login"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface OarAdapterOptions {
  readonly root: string;
  readonly build?: "host" | "remote";
  readonly withRuntimes?: string;
  readonly registry?: ServiceOptions["registry"];
  readonly loginShell?: boolean;
  readonly login?: LoginCapture;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly onEvent?: (event: ContractBDriverEvent) => void;
}

export interface ContractBDriverEvent {
  readonly sessionId: string;
  readonly nativeId: string;
  readonly seq: number;
  readonly receivedAtMs: number;
  readonly payload: Record<string, unknown>;
}

interface PendingApprovalEntry {
  readonly turnId: string;
  readonly requestId: string;
}

interface ManagedSession {
  readonly hostId: string;
  readonly runtimeId: string;
  readonly session: Session;
  closeLocalMcp: (() => Promise<void>) | undefined;
  rebindTaskMcp?: (endpoint: string) => void;
  dead: boolean;
  activeTurnId: string | null;
  goalEvent?: Extract<Event, { kind: "goal_changed" }>;
  seq: number;
  readonly pendingApprovals: Map<string, PendingApprovalEntry>;
  readonly resolvedApprovals: Set<string>;
  unsubscribeEvents: () => void;
  unsubscribeRaw: () => void;
}

export interface OarAdapter {
  readonly services: Services;
  handleRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): Promise<{ readonly disposedCount: number }>;
}

function defaultFallbackLogin(): LoginCapture {
  return {
    status: "fallback",
    shell: "",
    ms: 0,
    timedOut: false,
    changed: [],
    pathSegments: [],
    problem: "disabled for adapter",
    overlay: {},
    env: {},
  };
}

function writeJsonLine(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Strips bearer tokens, headers, PEM keys, URL credentials, API keys, and secret KV pairs. */
export function redactAdapterSecrets(input: string): string {
  return input
    .replaceAll(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replaceAll(/:\/\/[^/\s:@"'?#]+:[^/\s@"'?#]+@/gu, "://[REDACTED]@")
    .replaceAll(
      /\b(Proxy-Authorization|Authorization|X-Api-Key|Set-Cookie|Cookie)\s*:\s*[^\r\n]+/giu,
      "$1: [REDACTED]",
    )
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replaceAll(
      /\b(?:sk-ant-|sk-proj-|sk-|github_pat_|gh[pousr]_|xox[baprs]-|AIza|AKIA|ASIA)[A-Za-z0-9._~+/=-]{6,}/gu,
      "[REDACTED]",
    )
    .replaceAll(
      /\b(proxy-authorization|authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id_token|client[_-]?secret|private[_-]?key|access_key|secret|password|passwd|token)(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|[A-Za-z0-9._~+/=-]+)/giu,
      "$1$2[REDACTED]",
    );
}

function sanitizeErrorShape(error: unknown): {
  readonly code: number;
  readonly message: string;
} {
  const shaped = shapeOf(error);
  return {
    code: shaped.code,
    message: redactAdapterSecrets(shaped.message),
  };
}

function toApprovalDecision(raw: unknown): ApprovalDecision {
  if (typeof raw === "string") {
    if (raw === "allow_once" || raw === "allow" || raw === "approve") {
      return { kind: "allow_once" };
    }
    if (raw === "reject_once" || raw === "reject" || raw === "deny") {
      return { kind: "reject" };
    }
    if (raw === "cancel") {
      return { kind: "cancel" };
    }
    return { kind: "option", optionId: raw };
  }
  if (isRecord(raw) && typeof raw.kind === "string") {
    if (raw.kind === "allow_once") {
      return { kind: "allow_once" };
    }
    if (raw.kind === "reject") {
      return {
        kind: "reject",
        ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
      };
    }
    if (raw.kind === "cancel") {
      return { kind: "cancel" };
    }
    if (raw.kind === "option" && typeof raw.optionId === "string") {
      return { kind: "option", optionId: raw.optionId };
    }
  }
  throw badRequest("Invalid approval decision");
}

function subagentSemanticsFor(
  runtimeId: string,
): "explicit" | "no_terminal_event" {
  if (
    runtimeId === "antigravity" ||
    runtimeId === "vibe" ||
    runtimeId === "mistral-vibe"
  ) {
    return "no_terminal_event";
  }
  return "explicit";
}

function parseEnvRecord(raw: unknown): SessionOptions["env"] | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const out: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || value === null) {
      out[key] = value;
    }
  }
  return out;
}

function parseSessionOptions(params: Record<string, unknown>): SessionOptions {
  const src = isRecord(params.options) ? params.options : params;
  const cwd = typeof src.cwd === "string" ? src.cwd : process.cwd();
  const env = parseEnvRecord(src.env);
  const dirs = Array.isArray(src.additionalDirectories)
    ? src.additionalDirectories.filter(
        (item): item is string => typeof item === "string",
      )
    : undefined;
  return {
    cwd,
    ...(typeof src.model === "string" ? { model: src.model } : {}),
    ...(typeof src.resume === "string" ? { resume: src.resume } : {}),
    ...(typeof src.effort === "string" ? { effort: src.effort } : {}),
    ...(typeof src.appendSystemPrompt === "string"
      ? { appendSystemPrompt: src.appendSystemPrompt }
      : {}),
    ...(dirs === undefined ? {} : { additionalDirectories: dirs }),
    ...(env === undefined ? {} : { env }),
    ...(src.approvals === "host" ? { approvals: "host" } : {}),
  };
}

function parseInstallationParam(
  raw: unknown,
): AvailableInstallation | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  if (raw.via === "bundled") {
    return { kind: "available", via: "bundled" };
  }
  if (
    raw.via === "executable" &&
    typeof raw.command === "string" &&
    raw.command !== ""
  ) {
    return {
      kind: "available",
      via: "executable",
      command: raw.command,
      ...(typeof raw.version === "string" ? { version: raw.version } : {}),
    };
  }
  return undefined;
}

function parseMcpParam(raw: unknown): SessionOpening["mcp"] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const bridges: { readonly name: string; readonly bridgeId: string }[] = [];
  for (const item of raw) {
    if (
      isRecord(item) &&
      typeof item.name === "string" &&
      typeof item.bridgeId === "string"
    ) {
      bridges.push({ name: item.name, bridgeId: item.bridgeId });
    }
  }
  return bridges;
}

function parseRustParam(
  raw: unknown,
): SessionOpening["rustAcceleration"] | undefined {
  if (!isRecord(raw) || typeof raw.enabled !== "boolean") {
    return undefined;
  }
  return {
    enabled: raw.enabled,
    ...(typeof raw.includePromptHint === "boolean"
      ? { includePromptHint: raw.includePromptHint }
      : {}),
  };
}

function normalizedCapabilities(
  runtimeId: string,
  session: Session,
  refused: Record<string, string | undefined>,
  supportsStdio: boolean,
): Record<string, unknown> {
  const mcpTransports: string[] = [];
  if (supportsStdio) {
    mcpTransports.push("stdio");
  }
  if (refused.mcpServers === undefined) {
    mcpTransports.push("http");
  }
  return {
    protocol: "oar",
    acpProtocolVersion: null,
    images: session.capabilities.images,
    steer: session.steer !== undefined,
    withdraw: session.withdraw !== undefined,
    stopTask: session.stopTask !== undefined,
    compact: session.compact !== undefined,
    answerQuestion:
      session.answerQuestion !== undefined ||
      session.answerApproval !== undefined,
    goal: session.goal !== undefined,
    resources: session.resources !== undefined,
    contextBreakdown: session.contextBreakdown !== undefined,
    nativeSessionFile: session.nativeSessionFile !== undefined,
    resume: refused.resume === undefined,
    fork: refused.fork === undefined,
    outputSchema: refused.outputSchema === undefined,
    mcpTransports,
    refusedSessionOptions: refused,
    subagentTerminalSemantics: subagentSemanticsFor(runtimeId),
  };
}

/**
 * Thin, on-demand Node.js OAR/SDK adapter exposing Contract B JSON-RPC operations over stdio
 * by reusing `session-capabilities.ts`, `session-environment.ts`, `session-options.ts`, and
 * the single-driver `hostId` reservation rules from `session-start.ts` without duplicating SDK
 * detection, `0700` account profile isolation, env layering, or `profileEnv` non-downgrade.
 */
export async function createOarAdapter(
  options: OarAdapterOptions,
): Promise<OarAdapter> {
  const at = paths(options.root);
  let login: LoginCapture = options.login ?? defaultFallbackLogin();
  if (options.login === undefined && options.loginShell !== false) {
    const loginEnv = await import("../login-env");
    login = await loginEnv.loginShellEnvironment({ timeoutMs: 5000 });
  }

  const [oarNs, kernelNs] = await Promise.all([
    import("@botiverse/oar"),
    import("@botiverse/oar/kernel"),
  ]);

  const services = await makeServices({
    paths: at,
    login,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.withRuntimes === undefined
      ? {}
      : { withRuntimes: options.withRuntimes }),
    build: options.build ?? "host",
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    warn: () => {},
    oar: oarNs,
    kernel: kernelNs,
  });

  const library = machineLibrary(
    at.root,
    () => {},
    (services.env.HOME ?? "") || undefined,
    services.env,
  );

  const instanceView = {
    at,
    options: {
      paths: at,
      build: options.build ?? "host",
      loginShell: false,
      login,
    },
    log: (): void => {},
  };
  const machineView = { services, library, login };

  const startingHostIds = new Set<string>();
  const managed = new Map<string, ManagedSession>();
  let stopping = false;
  const isStopping = (): boolean => stopping;

  const emitEvent = (
    session: ManagedSession,
    payload: Record<string, unknown>,
  ): void => {
    const seq = ++session.seq;
    options.onEvent?.({
      sessionId: session.hostId,
      nativeId: session.session.id,
      seq,
      receivedAtMs: Date.now(),
      payload,
    });
  };

  const findManaged = (sessionId: string): ManagedSession | undefined => {
    const byHost = managed.get(sessionId);
    if (byHost !== undefined) {
      return byHost;
    }
    for (const candidate of managed.values()) {
      if (candidate.session.id === sessionId) {
        return candidate;
      }
    }
    return undefined;
  };

  const clearPendingApprovals = (session: ManagedSession): number => {
    const cleared = session.pendingApprovals.size;
    for (const reqId of session.pendingApprovals.keys()) {
      session.resolvedApprovals.add(reqId);
      emitEvent(session, { kind: "app_request_cancelled", requestId: reqId });
    }
    session.pendingApprovals.clear();
    return cleared;
  };

  const attachObservers = (
    hostId: string,
    runtimeId: string,
    session: Session,
    closeLocalMcp: (() => Promise<void>) | undefined,
  ): ManagedSession => {
    const record: ManagedSession = {
      hostId,
      runtimeId,
      session,
      closeLocalMcp,
      dead: false,
      activeTurnId: null,
      seq: 0,
      pendingApprovals: new Map(),
      resolvedApprovals: new Set(),
      unsubscribeEvents: () => {},
      unsubscribeRaw: () => {},
    };

    const handleRaw = (raw: RawEvent): void => {
      if (raw.kind === "request" && raw.direction === "toApp") {
        if (record.activeTurnId === null) {
          return;
        }
        const requestKind =
          raw.body.kind === "native" ? raw.body.type : raw.body.kind;
        record.pendingApprovals.set(raw.id, {
          turnId: record.activeTurnId,
          requestId: raw.id,
        });
        emitEvent(record, {
          kind: "app_request",
          turnId: record.activeTurnId,
          requestId: raw.id,
          requestKind,
          callId: raw.id,
          title: requestKind,
          rawPayload: redactAdapterSecrets(JSON.stringify(raw.body)),
        });
        return;
      }
      if (
        raw.kind === "response" &&
        (raw.body.kind === "exited" || raw.body.kind === "released")
      ) {
        record.dead = true;
        void Promise.allSettled([record.closeLocalMcp?.()]);
        clearPendingApprovals(record);
        emitEvent(record, {
          kind: "exited",
          code: raw.body.kind === "exited" ? (raw.body.code ?? null) : 0,
          signal: null,
          reason: raw.body.kind,
        });
      }
    };

    const handleProjected = (ev: Event): void => {
      if (ev.kind === "text_delta") {
        emitEvent(record, { kind: "text_delta", text: ev.text });
      } else if (ev.kind === "reasoning") {
        const text = ev.content.kind === "text" ? ev.content.text : "";
        if (text !== "") {
          emitEvent(record, { kind: "thinking_delta", text });
        }
      } else if (ev.kind === "tool_call_started") {
        emitEvent(record, {
          kind: "tool_call_started",
          callId: ev.callId,
          name: ev.tool,
          rawInput: ev.input ?? "",
        });
      } else if (ev.kind === "tool_call_ended") {
        const text = (ev.content ?? [])
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("\n");
        const fallback = ev.result ?? "ok";
        emitEvent(record, {
          kind: "tool_call_finished",
          callId: ev.callId,
          result: text === "" ? fallback : text,
          isError: ev.result === "failed",
        });
      } else if (ev.kind === "goal_changed") {
        record.goalEvent = ev;
      } else if (ev.kind === "turn_ended") {
        const turnId = record.activeTurnId ?? "turn";
        record.activeTurnId = null;
        clearPendingApprovals(record);
        let status = "completed";
        if (ev.outcome.kind === "aborted") {
          status = "aborted";
        } else if (ev.outcome.kind === "failed") {
          status = "failed";
        }
        const error =
          ev.outcome.kind === "failed"
            ? redactAdapterSecrets(ev.outcome.reason)
            : null;
        emitEvent(record, { kind: "turn_ended", turnId, status, error });
      }
    };

    record.unsubscribeRaw = session.rawEvents(handleRaw);
    record.unsubscribeEvents = session.events(handleProjected);
    return record;
  };

  const disposeManaged = async (
    session: ManagedSession,
    statusLabel: "aborted" | "disposed",
  ): Promise<Record<string, unknown>> => {
    const turnId = session.activeTurnId;
    const cleared = clearPendingApprovals(session);
    const alreadyDead = session.dead;
    const closeMcp = session.closeLocalMcp;
    session.closeLocalMcp = undefined;
    try {
      await session.session.dispose();
    } finally {
      session.dead = true;
      session.unsubscribeEvents();
      session.unsubscribeRaw();
      await closeMcp?.().catch(() => {});
      if (managed.get(session.hostId) === session) {
        managed.delete(session.hostId);
      }
    }
    if (turnId !== null && session.activeTurnId !== null) {
      session.activeTurnId = null;
      emitEvent(session, {
        kind: "turn_ended",
        turnId,
        status: "aborted",
        error: null,
      });
    }
    return {
      sessionId: session.hostId,
      turnId,
      status: alreadyDead ? "already_exited" : statusLabel,
      exitCode: null,
      signal: null,
      reapedPidsCount: alreadyDead ? 0 : 1,
      orphanRisk: false,
      pendingApprovalsCleared: cleared,
    };
  };

  const handleOpen = async (
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (isStopping()) {
      throw new Refused(ErrorCode.busy, "Adapter is stopping.");
    }
    const hostId = typeof params.hostId === "string" ? params.hostId : "";
    const runtimeId =
      typeof params.runtimeId === "string" ? params.runtimeId : "";
    if (hostId === "" || runtimeId === "") {
      throw badRequest("driver.open requires hostId and runtimeId");
    }
    // Single-driver lock: reserve hostId synchronously before any await (Contract B.2.2).
    const existing = managed.get(hostId);
    if (existing !== undefined && !existing.dead) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already open`,
        { sessionId: existing.session.id, runtimeId: existing.runtimeId },
      );
    }
    if (startingHostIds.has(hostId)) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already starting`,
      );
    }
    startingHostIds.add(hostId);
    try {
      // Clean up any stale dead entry before re-opening the same hostId so listeners & bridges never leak.
      if (existing !== undefined && existing.dead) {
        const oldCloseMcp = existing.closeLocalMcp;
        existing.closeLocalMcp = undefined;
        existing.unsubscribeEvents();
        existing.unsubscribeRaw();
        managed.delete(hostId);
        await oldCloseMcp?.().catch(() => {});
      }
      if (isStopping()) {
        throw new Refused(ErrorCode.busy, "Adapter is stopping.");
      }

      let installation = parseInstallationParam(params.installation);
      if (installation === undefined) {
        const rt = services.registry.get(runtimeId);
        if (rt === undefined) {
          throw new Refused(
            ErrorCode.unknown_runtime,
            `no runtime ${runtimeId} on this machine`,
          );
        }
        const probed = await rt.installation?.();
        if (isStopping()) {
          throw new Refused(ErrorCode.busy, "Adapter is stopping.");
        }
        if (probed?.kind !== "available") {
          throw new Refused(
            ErrorCode.runtime_error,
            `runtime ${runtimeId} is not available`,
          );
        }
        installation = probed;
      }

      const profile = parseRemoteProfileRef(params.profile);
      if (
        params.restricted !== undefined &&
        typeof params.restricted !== "boolean"
      ) {
        throw badRequest("Invalid Leader restriction");
      }
      const endpoint = params.taskMcpSocket;
      if (
        endpoint !== undefined &&
        (typeof endpoint !== "string" ||
          endpoint === "" ||
          params.mcp !== undefined)
      ) {
        throw badRequest("Invalid local task bridge");
      }
      const mcp = parseMcpParam(params.mcp);
      const rustAcceleration = parseRustParam(params.rustAcceleration);
      const opening: SessionOpening = {
        hostId,
        runtimeId,
        installation,
        options: parseSessionOptions(params),
        blood: { restricted: params.restricted === true },
        ...(params.placement === "auto" ||
        params.placement === "shared" ||
        params.placement === "isolated"
          ? { placement: params.placement }
          : {}),
        ...(profile === undefined ? {} : { profile }),
        ...(mcp === undefined ? {} : { mcp }),
        ...(params.runtimeLibrary === true ? { runtimeLibrary: true } : {}),
        ...(rustAcceleration === undefined ? {} : { rustAcceleration }),
      };

      const prepInput = {
        instance: instanceView,
        machine: machineView,
        params: opening,
      };
      const plan = await prepareSession(prepInput, endpoint);
      let openedSession: Session | undefined = undefined;
      try {
        if (isStopping()) {
          throw new Refused(ErrorCode.busy, "Adapter is stopping.");
        }
        const launched = await plan.open();
        openedSession = launched.session;
        if (isStopping()) {
          throw new Refused(ErrorCode.busy, "Adapter is stopping.");
        }
        const m = attachObservers(
          hostId,
          runtimeId,
          openedSession,
          plan.closeLocalMcp,
        );
        if (plan.rebindTaskMcp !== undefined) {
          m.rebindTaskMcp = plan.rebindTaskMcp;
        }
        managed.set(hostId, m);
        return {
          sessionId: hostId,
          nativeId: openedSession.id,
          capabilities: normalizedCapabilities(
            runtimeId,
            openedSession,
            plan.capabilities.refused,
            plan.capabilities.supportsStdio,
          ),
        };
      } catch (error) {
        await openedSession?.dispose().catch(() => {});
        await plan.closeLocalMcp?.().catch(() => {});
        throw error;
      }
    } finally {
      startingHostIds.delete(hostId);
    }
  };

  let closed = false;
  const close = async (): Promise<{ readonly disposedCount: number }> => {
    if (closed) {
      return { disposedCount: 0 };
    }
    closed = true;
    stopping = true;
    const all = [...managed.values()];
    await Promise.allSettled(
      all.map(async (session) => {
        await disposeManaged(session, "disposed");
      }),
    );
    await library.stop();
    services.closeAdmin();
    return { disposedCount: all.length };
  };

  const handleRequest = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (method === "driver.open") {
      return handleOpen(params);
    }
    if (method === "driver.rebindTaskMcp") {
      const session =
        typeof params.sessionId === "string"
          ? managed.get(params.sessionId)
          : undefined;
      if (
        session?.rebindTaskMcp === undefined ||
        session.dead ||
        session.session.id !== params.nativeId ||
        typeof params.taskMcpSocket !== "string" ||
        params.taskMcpSocket === ""
      ) {
        throw badRequest("Task bridge does not belong to this session");
      }
      session.rebindTaskMcp(params.taskMcpSocket);
      return { accepted: true };
    }

    if (method === "driver.prompt") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const turnId = typeof params.turnId === "string" ? params.turnId : "";
      const text = typeof params.text === "string" ? params.text : "";
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      if (turnId === "") {
        throw badRequest("driver.prompt requires turnId");
      }
      if (session.activeTurnId !== null) {
        throw badRequest(`a turn is already active on session '${sessionId}'`);
      }
      clearPendingApprovals(session);
      session.activeTurnId = turnId;
      emitEvent(session, { kind: "turn_started", turnId });
      let res: Awaited<ReturnType<Session["prompt"]>> | null = null;
      try {
        res = await session.session.prompt(text);
      } catch (error) {
        if (session.activeTurnId === turnId) {
          session.activeTurnId = null;
        }
        clearPendingApprovals(session);
        const safeMsg = redactAdapterSecrets(
          error instanceof Error ? error.message : String(error),
        );
        emitEvent(session, {
          kind: "turn_ended",
          turnId,
          status: "failed",
          error: safeMsg,
        });
        throw new Refused(ErrorCode.runtime_error, safeMsg);
      }
      if (res.kind === "rejected") {
        if (session.activeTurnId === turnId) {
          session.activeTurnId = null;
        }
        clearPendingApprovals(session);
        const safeReason = redactAdapterSecrets(res.reason);
        emitEvent(session, {
          kind: "turn_ended",
          turnId,
          status: "failed",
          error: safeReason,
        });
        throw new Refused(
          ErrorCode.runtime_error,
          `prompt rejected: ${safeReason}`,
        );
      }
      return { accepted: true, sessionId: session.hostId, turnId };
    }

    if (method === "driver.steer") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const text = typeof params.text === "string" ? params.text : "";
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      if (text === "") {
        throw badRequest("driver.steer requires non-empty text");
      }
      if (session.session.steer === undefined) {
        return {
          kind: "rejected",
          code: "unsupported",
          reason: "runtime session does not support steer",
        };
      }
      if (session.activeTurnId === null) {
        return {
          kind: "rejected",
          code: "not_running",
          reason: "no active turn to steer",
        };
      }
      try {
        const res = await session.session.steer(text);
        if (res.kind === "rejected") {
          return {
            kind: "rejected",
            code: res.code,
            reason: redactAdapterSecrets(res.reason),
          };
        }
        return {
          kind: "accepted",
          sessionId: session.hostId,
          turnId: session.activeTurnId,
        };
      } catch (error) {
        return {
          kind: "rejected",
          code: "runtime_error",
          reason: redactAdapterSecrets(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
    }

    if (method === "driver.compact") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      if (session.session.compact === undefined) {
        return {
          kind: "rejected",
          code: "unsupported",
          reason: "runtime session does not support compact",
        };
      }
      if (session.activeTurnId !== null) {
        return {
          kind: "rejected",
          code: "busy",
          reason: "cannot compact while a turn is running",
        };
      }
      try {
        const outcome = await session.session.compact();
        if (outcome.kind === "rejected") {
          return {
            kind: "rejected",
            code: outcome.code,
            reason: redactAdapterSecrets(outcome.reason),
          };
        }
        return {
          kind: outcome.kind,
          sessionId: session.hostId,
        };
      } catch (error) {
        return {
          kind: "rejected",
          code: "runtime_error",
          reason: redactAdapterSecrets(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
    }

    if (method === "driver.stopTask") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const taskId = typeof params.taskId === "string" ? params.taskId : "";
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      if (taskId === "") {
        throw badRequest("driver.stopTask requires taskId");
      }
      if (session.session.stopTask === undefined) {
        return {
          kind: "rejected",
          code: "unsupported",
          reason: "runtime session does not support stopTask",
        };
      }
      try {
        const outcome = await session.session.stopTask(taskId);
        if (outcome.kind === "rejected") {
          return {
            kind: "rejected",
            code: outcome.code,
            reason: redactAdapterSecrets(outcome.reason),
          };
        }
        return {
          kind: "accepted",
          sessionId: session.hostId,
          taskId,
        };
      } catch (error) {
        return {
          kind: "rejected",
          code: "runtime_error",
          reason: redactAdapterSecrets(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
    }

    if (
      method === "driver.goalSet" ||
      method === "driver.goalRead" ||
      method === "driver.goalClear"
    ) {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      if (session.session.goal === undefined) {
        return {
          kind: "rejected",
          code: "unsupported",
          reason: "runtime session does not support goals",
        };
      }
      try {
        const goal = session.session.goal;
        const previous = session.goalEvent;
        let outcome =
          method === "driver.goalSet"
            ? await goal.set({
                objective:
                  typeof params.objective === "string" ? params.objective : "",
                ...(typeof params.status === "string" &&
                params.status.trim() !== ""
                  ? { status: params.status.trim() }
                  : {}),
                ...(typeof params.tokenBudget === "number" &&
                Number.isInteger(params.tokenBudget) &&
                params.tokenBudget > 0
                  ? { tokenBudget: params.tokenBudget }
                  : {}),
              })
            : null;
        outcome ??=
          method === "driver.goalRead" ? await goal.read() : await goal.clear();
        if (outcome.kind === "rejected") {
          return {
            kind: "rejected",
            code: outcome.code,
            reason: redactAdapterSecrets(outcome.reason),
          };
        }
        const observed = session.goalEvent;
        if (observed === undefined || observed === previous) {
          return {
            kind: "rejected",
            code: "runtime_error",
            reason: "runtime did not report a goal snapshot",
          };
        }
        return {
          kind: "accepted",
          sessionId: session.hostId,
          ...(observed.goal === null
            ? { cleared: true }
            : { goal: observed.goal }),
        };
      } catch (error) {
        return {
          kind: "rejected",
          code: "runtime_error",
          reason: redactAdapterSecrets(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
    }

    if (method === "driver.answerApproval") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const turnId = typeof params.turnId === "string" ? params.turnId : "";
      const requestId =
        typeof params.requestId === "string" ? params.requestId : "";
      const session = findManaged(sessionId);
      if (
        session === undefined ||
        session.activeTurnId === null ||
        session.activeTurnId !== turnId
      ) {
        return {
          kind: "rejected",
          requestId,
          code: "stale_approval",
          reason: "session or turn does not match active turn",
        };
      }
      const pending = session.pendingApprovals.get(requestId);
      if (pending === undefined || pending.turnId !== turnId) {
        return {
          kind: "rejected",
          requestId,
          code: "stale_approval",
          reason: session.resolvedApprovals.has(requestId)
            ? `approval '${requestId}' was already resolved`
            : `approval '${requestId}' is not pending`,
        };
      }
      const decision = toApprovalDecision(params.decision);
      if (session.session.answerApproval === undefined) {
        return {
          kind: "rejected",
          requestId,
          code: "unsupported",
          reason: "runtime session does not support answerApproval",
        };
      }
      session.pendingApprovals.delete(requestId);
      session.resolvedApprovals.add(requestId);
      const outcome = await session.session.answerApproval(requestId, decision);
      if (outcome.kind === "rejected") {
        return {
          kind: "rejected",
          requestId,
          code:
            outcome.code === "already_resolved" ||
            outcome.code === "unknown_request"
              ? "stale_approval"
              : outcome.code,
          reason: outcome.reason,
        };
      }
      const outcomeLabel =
        decision.kind === "option" ? decision.optionId : decision.kind;
      emitEvent(session, {
        kind: "app_answered",
        requestId,
        outcome: outcomeLabel,
      });
      return { kind: "answered", requestId, outcome: outcomeLabel };
    }

    if (method === "driver.cancel") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const abortFlag = params.abort === true;
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      const turnId = session.activeTurnId;
      if (params.turnId !== undefined && params.turnId !== turnId) {
        throw badRequest("cancel does not match the active turn");
      }
      if (abortFlag) {
        return {
          kind: "accepted",
          ...(await disposeManaged(session, "aborted")),
        };
      }
      const cleared = session.pendingApprovals.size;
      const result = await session.session.abort();
      if (result.kind === "rejected") {
        throw new Refused(
          ErrorCode.runtime_error,
          redactAdapterSecrets(result.reason),
        );
      }
      if (session.activeTurnId === turnId) {
        clearPendingApprovals(session);
      }
      return {
        kind: "accepted",
        sessionId: session.hostId,
        turnId,
        status: "cancelled",
        pendingApprovalsCleared: cleared,
      };
    }

    if (method === "driver.dispose") {
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId : "";
      const session = findManaged(sessionId);
      if (session === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `unknown session '${sessionId}'`,
        );
      }
      return disposeManaged(session, "disposed");
    }

    if (method === "driver.status") {
      let pendingApprovals = 0;
      for (const s of managed.values()) {
        pendingApprovals += s.pendingApprovals.size;
      }
      return {
        activeSessions: managed.size,
        pendingApprovals,
        reservedHostIds: [...managed.keys()],
      };
    }

    if (method === "driver.shutdown") {
      const closedResult = await close();
      return { ok: true, disposedCount: closedResult.disposedCount };
    }

    throw new Refused(ErrorCode.bad_request, `unknown method '${method}'`);
  };

  return { services, handleRequest, close };
}

/** Runs the on-demand Node.js OAR adapter over line-delimited JSON-RPC 2.0 stdin/stdout. */
export async function runOarAdapterStdio(
  options: OarAdapterOptions,
): Promise<void> {
  const adapter = await createOarAdapter({
    ...options,
    onEvent: (event) => {
      writeJsonLine({
        jsonrpc: "2.0",
        method: "driver.event",
        params: event,
      });
    },
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await adapter.close();
  };

  const onSignal = (): void => {
    void (async (): Promise<void> => {
      try {
        await shutdown();
      } finally {
        process.exit(0);
      }
    })();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") {
      continue;
    }
    let msg: unknown = null;
    try {
      msg = JSON.parse(line);
    } catch {
      writeJsonLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32_700, message: "invalid JSON frame" },
      });
      continue;
    }
    if (
      !isRecord(msg) ||
      msg.jsonrpc !== "2.0" ||
      typeof msg.method !== "string"
    ) {
      writeJsonLine({
        jsonrpc: "2.0",
        id: isRecord(msg) && "id" in msg ? msg.id : null,
        error: { code: -32_600, message: "invalid JSON-RPC 2.0 request" },
      });
      continue;
    }
    const id = msg.id ?? null;
    const params = isRecord(msg.params) ? msg.params : {};
    try {
      const result = await adapter.handleRequest(msg.method, params);
      writeJsonLine({ jsonrpc: "2.0", id, result });
      if (msg.method === "driver.shutdown") {
        break;
      }
    } catch (error) {
      writeJsonLine({ jsonrpc: "2.0", id, error: sanitizeErrorShape(error) });
    }
  }
  await shutdown();
}

function parseCliArgs(argv: readonly string[]): OarAdapterOptions {
  const flag = (name: string): string | undefined => {
    const idx = argv.indexOf(name);
    return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };
  const root = flag("--root");
  if (root === undefined || root === "") {
    throw new Error("oar-adapter requires --root <dir>");
  }
  const buildRaw = flag("--build");
  const build = buildRaw === "remote" ? "remote" : "host";
  const withRuntimes = flag("--with-runtimes");
  return {
    root: resolve(root),
    build,
    ...(withRuntimes === undefined
      ? {}
      : { withRuntimes: resolve(withRuntimes) }),
    loginShell: !argv.includes("--no-login-shell"),
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isDirectEntry) {
  try {
    await runOarAdapterStdio(parseCliArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(
      `oar-adapter fatal: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
