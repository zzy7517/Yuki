/*
 * Local Yuki session helpers replacing small legacy runtime utilities
 * (`userQuestionOf`, `redactRecord`, `openVoyage`, `createSubagents`, `formatReport`)
 * with 100% behavioral parity.
 */
import { closeSync, openSync, writeSync } from "node:fs";
import type {
  AvailableInstallation,
  ControlOutcome,
  Event,
  RawEvent,
  Runtime,
  Session,
  SessionOptions,
  TurnOutcome,
} from "./runtime-contracts";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry;
  }
  return out;
}

function asRecordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const entry of value) {
    const rec = asRecord(entry);
    if (rec !== null) {
      out.push(rec);
    }
  }
  return out;
}

/* ---------------------------------------------------------------- userQuestionOf */

export interface UserQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface UserQuestionItem {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options?: readonly UserQuestionOption[];
  readonly multiSelect: boolean;
  readonly allowOther: boolean;
  readonly secret: boolean;
}

export interface UserQuestionPrompt {
  readonly questions: readonly UserQuestionItem[];
}

const CODEX_QUESTION = "item/tool/requestUserInput";
const MUSE_QUESTIONS: ReadonlySet<string> = new Set([
  "userInput/request",
  "userInput/requested",
]);

function nonBlankText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function claudeQuestion(
  type: string,
  body: unknown,
): Record<string, unknown> | null {
  if (type !== "can_use_tool") {
    return null;
  }
  const request = asRecord(asRecord(body)?.request);
  return request?.tool_name === "AskUserQuestion"
    ? asRecord(request.input)
    : null;
}

function questionItem(
  question: Record<string, unknown>,
  id: unknown,
  own: {
    readonly multiSelect: boolean;
    readonly allowOther: boolean;
    readonly secret: boolean;
  },
): UserQuestionItem | null {
  const words = nonBlankText(question.question);
  const key = nonBlankText(id);
  if (words === undefined || key === undefined) {
    return null;
  }
  const header = nonBlankText(question.header);
  const options: UserQuestionOption[] = [];
  for (const option of asRecordList(question.options)) {
    const label = nonBlankText(option.label);
    if (label !== undefined) {
      const description = nonBlankText(option.description);
      options.push({
        label,
        ...(description === undefined ? {} : { description }),
      });
    }
  }
  return {
    id: key,
    question: words,
    ...(header === undefined ? {} : { header }),
    ...(options.length === 0 ? {} : { options }),
    ...own,
  };
}

/**
 * Parse a runtime→app request's native body into a normalized `UserQuestionPrompt`:
 * Codex `item/tool/requestUserInput`, Claude `can_use_tool` (`AskUserQuestion`),
 * and Muse `userInput/request` / `userInput/requested`.
 */
export function userQuestionOf(
  type: string,
  body: unknown,
): UserQuestionPrompt | null {
  const claude = claudeQuestion(type, body);
  const muse = MUSE_QUESTIONS.has(type) ? asRecord(body) : null;
  const asked =
    claude ?? muse ?? (type === CODEX_QUESTION ? asRecord(body) : null);
  if (asked === null) {
    return null;
  }
  const rawQuestions = asRecordList(asked.questions);
  const read: UserQuestionItem[] = [];
  for (const question of rawQuestions) {
    let parsed: UserQuestionItem | null = null;
    if (claude !== null) {
      parsed = questionItem(question, question.question, {
        multiSelect: question.multiSelect === true,
        allowOther: true,
        secret: false,
      });
    } else if (muse !== null) {
      const selection = asRecord(question.selection);
      parsed = questionItem(question, question.id, {
        multiSelect: selection?.mode === "multiple",
        allowOther: true,
        secret: false,
      });
    } else {
      parsed = questionItem(question, question.id, {
        multiSelect: false,
        allowOther:
          question.isOther === true ||
          asRecordList(question.options).length === 0,
        secret: question.isSecret === true,
      });
    }
    if (parsed !== null) {
      read.push(parsed);
    }
  }
  const ids = new Set(read.map((question) => question.id));
  if (
    read.length === 0 ||
    read.length !== rawQuestions.length ||
    ids.size !== read.length
  ) {
    return null;
  }
  return { questions: read };
}

/* ---------------------------------------------------------------- redactRecord */

function redactNamedValues(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => {
        const record = asRecord(entry);
        return record !== null && Object.hasOwn(record, "value")
          ? {
              ...redactMcpFields(record, seen, entry),
              value: "[redacted]",
            }
          : redactMcpTree(entry, seen);
      });
    }
    const record = asRecord(value);
    return record === null
      ? value
      : Object.fromEntries(
          Object.keys(record).map((key) => [key, "[redacted]"]),
        );
  } finally {
    seen.delete(value);
  }
}

function redactMcpFields(
  record: Record<string, unknown>,
  seen: WeakSet<object>,
  original?: unknown,
): Record<string, unknown> {
  const ref =
    typeof original === "object" && original !== null ? original : null;
  if (ref !== null) {
    if (seen.has(ref)) {
      return { circular: "[circular]" };
    }
    seen.add(ref);
  }
  try {
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => {
        if (key === "env" || key === "headers" || key === "http_headers") {
          return [key, redactNamedValues(value, seen)];
        }
        if (key === "bearer_token" || key === "bearerToken") {
          return [key, value === null ? null : "[redacted]"];
        }
        return [key, redactMcpTree(value, seen)];
      }),
    );
  } finally {
    if (ref !== null) {
      seen.delete(ref);
    }
  }
}

function redactMcpTree(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[circular]";
  }
  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((entry) => redactMcpTree(entry, seen));
    } finally {
      seen.delete(value);
    }
  }
  const record = asRecord(value);
  return record === null ? value : redactMcpFields(record, seen, value);
}

function redactCredentialNotification(
  method: string,
  params: Record<string, unknown>,
  original: unknown,
): Record<string, unknown> {
  const seen = new WeakSet<object>();
  const afterGrok =
    method.startsWith("_x.ai/mcp/") ||
    method.startsWith("_x.ai/mcp_initialized")
      ? redactMcpFields(params, seen, original)
      : params;
  if (
    method === "_codebuddy.ai/authUrl" &&
    typeof afterGrok.authUrl === "string"
  ) {
    return { ...afterGrok, authUrl: "[redacted]" };
  }
  return afterGrok;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Pure, idempotent credential redaction for stored `RawEvent` records
 * (Grok MCP server env/headers/tokens and CodeBuddy auth URLs).
 */
export function redactRecord(record: RawEvent): RawEvent {
  if (record.kind !== "frame") {
    return record;
  }
  const native = asRecord(record.body.native);
  if (native === null) {
    return record;
  }
  const redacted = redactCredentialNotification(
    record.body.type,
    native,
    record.body.native,
  );
  if (redacted === native || sameJsonValue(redacted, record.body.native)) {
    return record;
  }
  return { ...record, body: { ...record.body, native: redacted } };
}

/* ---------------------------------------------------------------- openVoyage */

export const VOYAGE_FORMAT = "oar-voyage/3";

export interface VoyageHeader {
  readonly runtime: string;
  readonly model?: string;
  readonly effort?: string;
  readonly serviceTier?: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly startedAt: number;
  readonly recorder: string;
}

export interface VoyageRecorder {
  record(record: RawEvent): void;
  end(reason: string): void;
}

/** Synchronous fd-backed JSONL recorder in the `oar-voyage/3` format. */
export function openVoyage(path: string, header: VoyageHeader): VoyageRecorder {
  const fd = openSync(path, "w");
  let closed = false;
  const write = (line: string): void => {
    writeSync(fd, `${line}\n`);
  };
  try {
    write(
      JSON.stringify({
        kind: "header",
        format: VOYAGE_FORMAT,
        runtime: header.runtime,
        ...(header.model === undefined ? {} : { model: header.model }),
        ...(header.effort === undefined ? {} : { effort: header.effort }),
        ...(header.serviceTier === undefined
          ? {}
          : { serviceTier: header.serviceTier }),
        cwd: header.cwd,
        sessionId: header.sessionId,
        startedAt: header.startedAt,
        recorder: header.recorder,
      }),
    );
  } catch (error) {
    closed = true;
    closeSync(fd);
    throw error;
  }
  return {
    record(record: RawEvent): void {
      if (closed) {
        return;
      }
      write(JSON.stringify({ kind: "record", record }));
    },
    end(reason: string): void {
      if (closed) {
        return;
      }
      closed = true;
      try {
        write(JSON.stringify({ kind: "end", at: Date.now(), reason }));
      } finally {
        closeSync(fd);
      }
    },
  };
}

/* ---------------------------------------------------------------- subagents */

const SUBAGENT_DEPTH_ENV = "OAR_SUBAGENT_DEPTH";

export type SubagentState = "idle" | "running" | "closed";

export interface SubagentInfo {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly state: SubagentState;
  readonly turns: number;
}

export interface SubagentReport {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly turn: number;
  readonly outcome: TurnOutcome;
  readonly text: string;
  readonly endedAt: number;
}

export type SubagentSendResult =
  | {
      readonly kind: "accepted";
      readonly landed: "prompted" | "steered" | "queued";
    }
  | {
      readonly kind: "rejected";
      readonly code: string;
      readonly reason: string;
    };

export interface Subagent {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly session: Session;
  info(): SubagentInfo;
  send(message: string): Promise<SubagentSendResult>;
  interrupt(): Promise<ControlOutcome>;
  close(): Promise<void>;
}

export type SubagentSpawnResult =
  | { readonly kind: "spawned"; readonly agent: Subagent }
  | {
      readonly kind: "refused";
      readonly code:
        | "closed"
        | "unknown_runtime"
        | "depth_limit"
        | "running_limit"
        | "not_installed"
        | "open_failed"
        | "rejected";
      readonly reason: string;
    };

export interface SubagentSpawnOptions {
  readonly runtime: string;
  readonly task: string;
  readonly name?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly serviceTier?: string;
  readonly resume?: string;
  readonly env?: Readonly<Record<string, string | null>>;
}

export interface SubagentTaskNotification {
  readonly kind: "task_started" | "task_updated" | "task_ended";
  readonly taskId: string;
  readonly at: number;
}

export interface Subagents {
  spawn(options: SubagentSpawnOptions): Promise<SubagentSpawnResult>;
  onReport(handler: (report: SubagentReport) => void): () => void;
  onTask(observer: (event: SubagentTaskNotification) => void): () => void;
  close(): Promise<void>;
}

export interface CreateSubagentsOptions {
  readonly cwd?: string;
  readonly maxRunning?: number;
  readonly maxDepth?: number;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly runtimes: { get(id: string): Runtime | undefined };
}

function hostDepth(): number {
  const depth = Number(process.env[SUBAGENT_DEPTH_ENV] ?? "0");
  return Number.isInteger(depth) && depth >= 0 ? depth : 0;
}

function formatOutcome(outcome: TurnOutcome): string {
  switch (outcome.kind) {
    case "completed":
      return "completed";
    case "aborted":
      return "aborted";
    case "failed":
      return `failed: ${outcome.reason}`;
    default:
      return "failed";
  }
}

/** Format a subagent report for delivery into a parent session. */
export function formatReport(report: SubagentReport): string {
  const outcome = formatOutcome(report.outcome);
  const who =
    report.name === undefined || report.name === report.id
      ? report.id
      : `${report.id} (${report.name})`;
  return `[subagent ${who} on ${report.runtime}, turn ${String(report.turn)}: ${outcome}; session ${report.sessionId}]\n${report.text}`;
}

async function probeInstallation(
  runtime: Runtime,
): Promise<AvailableInstallation | string> {
  if (runtime.installation === undefined) {
    return `${runtime.id} exposes no installation probe`;
  }
  const installation = await runtime.installation();
  if (installation.kind === "available") {
    return installation;
  }
  return `${runtime.id} is ${installation.kind === "not_found" ? "not installed" : `unsupported: ${installation.reason}`}`;
}

async function openChildSession(
  runtime: Runtime,
  installation: AvailableInstallation,
  options: SessionOptions,
): Promise<Session | string> {
  try {
    return await runtime.session(installation, options);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function steerOrQueueSubagent(
  session: Session,
  message: string,
): Promise<SubagentSendResult> {
  const result = await session.steerOrQueue(message);
  return result.landed === "rejected"
    ? { kind: "rejected", code: result.code, reason: result.reason }
    : { kind: "accepted", landed: result.landed };
}

function createSubagentInstance(
  identity: {
    readonly id: string;
    readonly name?: string;
    readonly runtime: string;
  },
  session: Session,
  hooks: {
    readonly report: (report: SubagentReport) => void;
    readonly task: (
      event: Omit<SubagentTaskNotification, "at">,
      status?: string,
    ) => void;
    readonly reserveRun: () => (() => void) | null;
  },
): Subagent {
  let state: SubagentState = "idle";
  let closing = false;
  let closingPromise: Promise<void> | null = null;
  const runReservations = new Set<() => void>();
  const releaseReservations = (): void => {
    for (const release of runReservations) {
      release();
    }
    runReservations.clear();
  };
  let turns = 0;
  let text = "";
  let unsubscribe: (() => void) | null = null;

  const ended = (outcome: TurnOutcome, at: number): void => {
    turns += 1;
    if (state === "running") {
      state = "idle";
    }
    const report: SubagentReport = {
      id: identity.id,
      ...(identity.name === undefined ? {} : { name: identity.name }),
      runtime: identity.runtime,
      sessionId: session.id,
      turn: turns,
      outcome,
      text,
      endedAt: at,
    };
    text = "";
    hooks.report(report);
    hooks.task({ kind: "task_ended", taskId: identity.id });
  };

  const shut = (): void => {
    if (state === "closed") {
      return;
    }
    releaseReservations();
    unsubscribe?.();
    state = "closed";
  };

  const observe = (event: Event): void => {
    if (
      state === "closed" ||
      event.sessionId !== session.id ||
      event.agentPath.length > 0
    ) {
      return;
    }
    if (event.kind === "turn_ended") {
      ended(event.outcome, event.receivedAt);
      return;
    }
    if (event.kind === "released") {
      if (state === "running") {
        const status = session.status().value;
        ended(
          status.kind === "idle" && status.lastTurnOutcome !== undefined
            ? status.lastTurnOutcome
            : { kind: "aborted" },
          event.receivedAt,
        );
      }
      shut();
      return;
    }
    if (event.kind === "exited") {
      if (!closing) {
        if (state === "running") {
          ended(
            {
              kind: "failed",
              reason: `the runtime exited (${String(event.code)})`,
              failure: "runtime_exited",
            },
            event.receivedAt,
          );
        }
        shut();
      }
      return;
    }
    if (event.kind === "control_rejected") {
      if (state === "running" && session.status().value.kind === "idle") {
        state = "idle";
        hooks.task({ kind: "task_updated", taskId: identity.id });
      }
      return;
    }
    if (
      state === "idle" &&
      !closing &&
      session.status().value.kind === "running"
    ) {
      state = "running";
      releaseReservations();
      hooks.task({ kind: "task_updated", taskId: identity.id }, "running");
    }
    if (event.kind === "text_delta") {
      text += event.text;
    }
  };

  unsubscribe = session.events(observe);

  return {
    id: identity.id,
    ...(identity.name === undefined ? {} : { name: identity.name }),
    runtime: identity.runtime,
    session,
    info: (): SubagentInfo => ({
      id: identity.id,
      ...(identity.name === undefined ? {} : { name: identity.name }),
      runtime: identity.runtime,
      sessionId: session.id,
      state,
      turns,
    }),
    send: async (message: string): Promise<SubagentSendResult> => {
      if (state === "closed" || closing) {
        return {
          kind: "rejected",
          code: "closed",
          reason: `${identity.id} is closed`,
        };
      }
      if (session.status().value.kind !== "idle") {
        return steerOrQueueSubagent(session, message);
      }
      const release = hooks.reserveRun();
      if (release === null) {
        return {
          kind: "rejected",
          code: "running_limit",
          reason: "the running limit is reached; wait for a subagent to finish",
        };
      }
      runReservations.add(release);
      try {
        const outcome = await session.prompt(message);
        if (outcome.kind === "accepted") {
          return { kind: "accepted", landed: "prompted" };
        }
        if (outcome.code === "busy") {
          return await steerOrQueueSubagent(session, message);
        }
        return { kind: "rejected", code: outcome.code, reason: outcome.reason };
      } finally {
        runReservations.delete(release);
        release();
      }
    },
    interrupt: async (): Promise<ControlOutcome> => {
      const outcome = await session.abort();
      return outcome;
    },
    close: async (): Promise<void> => {
      if (closingPromise === null) {
        closing = true;
        closingPromise = (async (): Promise<void> => {
          const openTurn = state === "running" ? turns : null;
          await session.dispose();
          if (openTurn !== null && turns === openTurn) {
            ended({ kind: "aborted" }, Date.now());
          }
          shut();
        })();
      }
      await closingPromise;
    },
  };
}

/** Local subagent manager matching the legacy subagent crew contract. */
export function createSubagents(options: CreateSubagentsOptions): Subagents {
  const maxRunning = options.maxRunning ?? 4;
  const maxDepth = options.maxDepth ?? 1;
  const agents = new Map<string, Subagent>();
  const taskObservers = new Set<(event: SubagentTaskNotification) => void>();
  const inFlight = new Set<Promise<SubagentSpawnResult>>();
  const reportHandlers = new Set<(report: SubagentReport) => void>();
  let starting = 0;
  let closed = false;

  const running = (): number =>
    starting +
    [...agents.values()].filter((agent) => agent.info().state === "running")
      .length;

  const emitTask = (body: Omit<SubagentTaskNotification, "at">): void => {
    const notification: SubagentTaskNotification = { ...body, at: Date.now() };
    for (const observer of taskObservers) {
      try {
        observer(notification);
      } catch {
        // An observer's failure must not block other observers.
      }
    }
  };

  const received = (report: SubagentReport): void => {
    for (const handler of reportHandlers) {
      try {
        handler(report);
      } catch {
        // An observer's failure must not block other handlers.
      }
    }
  };

  const freeId = (spawn: SubagentSpawnOptions): string => {
    const base = spawn.name ?? spawn.runtime;
    if (spawn.name !== undefined && !agents.has(base)) {
      return base;
    }
    let n = 1;
    while (agents.has(`${base}-${String(n)}`)) {
      n += 1;
    }
    return `${base}-${String(n)}`;
  };

  const reserveSlot = (): (() => void) | null => {
    if (running() >= maxRunning) {
      return null;
    }
    starting += 1;
    let held = true;
    return (): void => {
      if (held) {
        held = false;
        starting -= 1;
      }
    };
  };

  const spawnOne = async (
    spawn: SubagentSpawnOptions,
    runtime: Runtime,
  ): Promise<SubagentSpawnResult> => {
    starting += 1;
    let counted = true;
    const release = (): void => {
      if (counted) {
        counted = false;
        starting -= 1;
      }
    };
    try {
      const installation = await probeInstallation(runtime);
      if (typeof installation === "string") {
        return { kind: "refused", code: "not_installed", reason: installation };
      }
      const cwd = spawn.cwd ?? options.cwd ?? process.cwd();
      const session = await openChildSession(runtime, installation, {
        cwd,
        ...(spawn.model === undefined ? {} : { model: spawn.model }),
        ...(spawn.effort === undefined ? {} : { effort: spawn.effort }),
        ...(spawn.serviceTier === undefined
          ? {}
          : { serviceTier: spawn.serviceTier }),
        ...(spawn.resume === undefined ? {} : { resume: spawn.resume }),
        env: {
          ...options.env,
          ...spawn.env,
          [SUBAGENT_DEPTH_ENV]: String(hostDepth() + 1),
        },
      });
      if (typeof session === "string") {
        return { kind: "refused", code: "open_failed", reason: session };
      }
      if (closed) {
        await session.dispose();
        return {
          kind: "refused",
          code: "closed",
          reason: "the subagents were closed while this one opened",
        };
      }
      const id = freeId(spawn);
      const agent = createSubagentInstance(
        {
          id,
          runtime: runtime.id,
          ...(spawn.name === undefined ? {} : { name: spawn.name }),
        },
        session,
        {
          report: received,
          task: (event, status) => {
            if (event.kind === "task_updated" && status === "running") {
              release();
            }
            emitTask(event);
          },
          reserveRun: reserveSlot,
        },
      );
      agents.set(id, agent);
      emitTask({ kind: "task_started", taskId: id });
      const outcome = await session.prompt(spawn.task);
      release();
      if (outcome.kind === "rejected") {
        await agent.close();
        agents.delete(agent.id);
        return { kind: "refused", code: "rejected", reason: outcome.reason };
      }
      return { kind: "spawned", agent };
    } finally {
      release();
    }
  };

  return {
    spawn: async (spawn): Promise<SubagentSpawnResult> => {
      if (closed) {
        return {
          kind: "refused",
          code: "closed",
          reason: "the subagents are closed",
        };
      }
      const runtime = options.runtimes.get(spawn.runtime);
      if (runtime === undefined) {
        return {
          kind: "refused",
          code: "unknown_runtime",
          reason: `unknown runtime: ${spawn.runtime}`,
        };
      }
      const envRefused = runtime.refusedSessionOptions?.env;
      if (envRefused !== undefined) {
        return {
          kind: "refused",
          code: "open_failed",
          reason: `${spawn.runtime} cannot be a subagent: ${envRefused}`,
        };
      }
      if (hostDepth() + 1 > maxDepth) {
        return {
          kind: "refused",
          code: "depth_limit",
          reason: `subagents nest at most ${String(maxDepth)} deep; do this task yourself`,
        };
      }
      if (running() >= maxRunning) {
        return {
          kind: "refused",
          code: "running_limit",
          reason: `${String(maxRunning)} subagents are already running; wait for one to finish rather than retrying`,
        };
      }
      const pending = spawnOne(spawn, runtime);
      inFlight.add(pending);
      try {
        return await pending;
      } finally {
        inFlight.delete(pending);
      }
    },
    onReport: (handler): (() => void) => {
      reportHandlers.add(handler);
      return (): void => {
        reportHandlers.delete(handler);
      };
    },
    onTask: (observer): (() => void) => {
      taskObservers.add(observer);
      return (): void => {
        taskObservers.delete(observer);
      };
    },
    close: async (): Promise<void> => {
      closed = true;
      await Promise.allSettled(inFlight);
      await Promise.all(
        [...agents.values()].map(async (agent) => {
          await agent.close();
        }),
      );
    },
  };
}
