/*
 * Host-local session stream kernel (`createSessionKernel`) and API face
 * projection (`sealSession`) for SSH/daemon session mirrors (`ssh/session-mirror.ts`,
 * `ssh/runtimes.ts`).
 */
import { randomUUID } from "node:crypto";
import type {
  AgentStatus,
  CompactionOutcome,
  ControlAction,
  ControlOutcome,
  ControlResult,
  Cursor,
  DeliverOptions,
  DeliverResult,
  Event,
  EventObserver,
  EventsOptions,
  FailureClass,
  FrameBody,
  GoalSetOptions,
  InputOptions,
  PromptOptions,
  QueryResult,
  RawEvent,
  RawEventObserver,
  RequestBody,
  RequestDirection,
  RequestRecord,
  ResponseBody,
  ResponseRecord,
  RuntimeEventBody,
  Session,
  SessionCapabilities,
  SessionEdge,
  SessionGraph,
  SessionPlacement,
  SessionResources,
  SessionUsage,
  SteerOrQueueResult,
  TokenTotals,
  ToolOutputPart,
  TurnOutcome,
  Unsubscribe,
} from "./runtime-contracts";

export interface KernelRecordAt {
  readonly sessionId?: string;
  readonly agentPath?: readonly string[];
  readonly spanId?: string;
  readonly receivedAt?: number;
  readonly id?: string;
}

export interface SessionKernel {
  readonly sessionId: string;
  frame(body: FrameBody, at?: KernelRecordAt): RawEvent;
  request(
    direction: RequestDirection,
    body: RequestBody,
    at?: KernelRecordAt,
  ): RequestRecord;
  respond(
    requestId: string,
    body: ResponseBody,
    at?: KernelRecordAt,
  ): ResponseRecord;
  rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe;
  records(): readonly RawEvent[];
  graph(): SessionGraph;
}

export interface AdapterSessionInput {
  readonly id: string;
  readonly capabilities: SessionCapabilities;
  prompt(input: string, options?: PromptOptions): Promise<ControlResult>;
  steer?(input: string, options?: InputOptions): Promise<ControlResult>;
  queue(input: string, options?: InputOptions): Promise<ControlResult>;
  withdraw?(inputId: string): Promise<ControlResult>;
  stopTask?(taskId: string): Promise<ControlResult>;
  compact?: () => Promise<CompactionOutcome>;
  readonly goal?: {
    set(options: GoalSetOptions): Promise<ControlOutcome>;
    read(): Promise<ControlOutcome>;
    clear(): Promise<ControlOutcome>;
  };
  answerQuestion?: NonNullable<Session["answerQuestion"]>;
  abort(): Promise<ControlResult>;
  rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe;
  records(): readonly RawEvent[];
  graph(): SessionGraph;
  nativeSessionFile?: () => Promise<string | null>;
  resources?: () => Promise<SessionResources | null>;
  contextBreakdown?: NonNullable<Session["contextBreakdown"]>;
  dispose(): Promise<void>;
}

/* ---------------------------------------------------------------- graph helpers */

function withSessionNode(
  graph: SessionGraph,
  id: string,
  nodeIds?: Set<string>,
): SessionGraph {
  if (nodeIds?.has(id) === true || graph.nodes.some((node) => node.id === id)) {
    return graph;
  }
  nodeIds?.add(id);
  return { ...graph, nodes: [...graph.nodes, { id }] };
}

function derivedFrom(graph: SessionGraph, sessionId: string): Set<string> {
  const found = new Set<string>();
  const queue: string[] = [sessionId];
  while (queue.length > 0) {
    const parent = queue.shift();
    if (parent === undefined) {
      break;
    }
    for (const edge of graph.edges) {
      if (
        edge.parent === parent &&
        edge.child !== sessionId &&
        !found.has(edge.child)
      ) {
        found.add(edge.child);
        queue.push(edge.child);
      }
    }
  }
  return found;
}

function withSessionLink(
  graph: SessionGraph,
  edge: SessionEdge,
  nodeIds?: Set<string>,
): SessionGraph {
  const nodes = withSessionNode(
    withSessionNode(graph, edge.parent, nodeIds),
    edge.child,
    nodeIds,
  );
  if (
    edge.parent === edge.child ||
    nodes.edges.some(
      (known) => known.parent === edge.parent && known.child === edge.child,
    ) ||
    derivedFrom(nodes, edge.child).has(edge.parent)
  ) {
    return nodes;
  }
  return {
    ...nodes,
    edges: [
      ...nodes.edges,
      { parent: edge.parent, child: edge.child, via: edge.via },
    ],
  };
}

function withSessionRecord(
  graph: SessionGraph,
  record: RawEvent,
  nodeIds?: Set<string>,
): SessionGraph {
  let next = withSessionNode(graph, record.sessionId, nodeIds);
  if (record.kind === "frame") {
    for (const event of record.body.events) {
      if (event.kind === "session_linked") {
        next = withSessionLink(next, event, nodeIds);
      }
    }
  }
  return next;
}

/* ---------------------------------------------------------------- createSessionKernel */

function deliverRecord(observer: RawEventObserver, record: RawEvent): void {
  try {
    observer(record);
  } catch {
    // Observers are a side-tap; their failures must not disrupt the stream.
  }
}

/** In-memory ordered record stream for mirroring a remote/daemon session. */
export function createSessionKernel(
  sessionId: string = randomUUID(),
  redact?: (record: RawEvent) => RawEvent,
): SessionKernel {
  const log: RawEvent[] = [];
  const observers = new Set<RawEventObserver>();
  const notifications: RawEvent[] = [];
  const nodeIds = new Set<string>([sessionId]);
  let graph: SessionGraph = { nodes: [{ id: sessionId }], edges: [] };
  let publishing = false;
  let seq = 0;

  const publish = (record: RawEvent): void => {
    notifications.push(record);
    if (publishing) {
      return;
    }
    publishing = true;
    try {
      for (const next of notifications) {
        for (const observer of observers) {
          deliverRecord(observer, next);
        }
      }
    } finally {
      notifications.length = 0;
      publishing = false;
    }
  };

  const append = (
    build: (envelope: {
      readonly sessionId: string;
      readonly agentPath: readonly string[];
      readonly spanId?: string;
      readonly seq: number;
      readonly receivedAt: number;
    }) => RawEvent,
    at?: KernelRecordAt,
  ): RawEvent => {
    const spanId = at?.spanId;
    const raw = build({
      sessionId: at?.sessionId ?? sessionId,
      agentPath: at?.agentPath ?? [],
      ...(spanId === undefined ? {} : { spanId }),
      seq,
      receivedAt: at?.receivedAt ?? Date.now(),
    });
    seq += 1;
    const retained = redact === undefined ? raw : redact(raw);
    log.push(retained);
    graph = withSessionRecord(graph, retained, nodeIds);
    publish(retained);
    return retained;
  };

  return {
    sessionId,
    frame: (body, at): RawEvent =>
      append((envelope) => ({ ...envelope, kind: "frame", body }), at),
    request: (direction, body, at): RequestRecord => {
      const id = at?.id ?? randomUUID();
      const fallback: RequestRecord = {
        sessionId: at?.sessionId ?? sessionId,
        agentPath: at?.agentPath ?? [],
        ...(at?.spanId === undefined ? {} : { spanId: at.spanId }),
        seq,
        receivedAt: at?.receivedAt ?? Date.now(),
        kind: "request",
        id,
        direction,
        body,
      };
      const retained = append(
        (envelope) => ({
          ...envelope,
          kind: "request",
          id,
          direction,
          body,
        }),
        at,
      );
      return retained.kind === "request" ? retained : fallback;
    },
    respond: (requestId, body, at): ResponseRecord => {
      const fallback: ResponseRecord = {
        sessionId: at?.sessionId ?? sessionId,
        agentPath: at?.agentPath ?? [],
        ...(at?.spanId === undefined ? {} : { spanId: at.spanId }),
        seq,
        receivedAt: at?.receivedAt ?? Date.now(),
        kind: "response",
        requestId,
        body,
      };
      const retained = append(
        (envelope) => ({
          ...envelope,
          kind: "response",
          requestId,
          body,
        }),
        at,
      );
      return retained.kind === "response" ? retained : fallback;
    },
    rawEvents: (observer, cursor): Unsubscribe => {
      let afterSeq = cursor?.afterSeq ?? seq - 1;
      const receive: RawEventObserver = (record) => {
        if (record.seq <= afterSeq) {
          return;
        }
        afterSeq = record.seq;
        deliverRecord(observer, record);
      };
      if (cursor !== undefined) {
        if (cursor.sessionId !== sessionId) {
          throw new Error(
            `cursor belongs to session ${cursor.sessionId}, not ${sessionId}`,
          );
        }
        const start = Math.max(0, Math.floor(cursor.afterSeq) + 1);
        for (let index = start; index < log.length; index += 1) {
          const record = log[index];
          if (record !== undefined) {
            receive(record);
          }
        }
      }
      observers.add(receive);
      return (): void => {
        observers.delete(receive);
      };
    },
    records: (): readonly RawEvent[] => log,
    graph: (): SessionGraph => graph,
  };
}

/* ---------------------------------------------------------------- flat events & legacy upgrade */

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

function toolOutputPart(block: unknown): ToolOutputPart {
  const record = asRecord(block);
  if (record?.type === "text" && typeof record.text === "string") {
    return { type: "text", text: record.text };
  }
  if (record?.type === "image") {
    const source = asRecord(record.source);
    if (
      source?.type === "base64" &&
      typeof source.data === "string" &&
      typeof source.media_type === "string"
    ) {
      return {
        type: "image",
        mediaType: source.media_type,
        data: source.data,
      };
    }
    if (
      typeof record.data === "string" &&
      typeof record.mimeType === "string"
    ) {
      return { type: "image", mediaType: record.mimeType, data: record.data };
    }
  }
  return { type: "other", value: block };
}

function contentOfLegacyOutput(output: string): readonly ToolOutputPart[] {
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [{ type: "text", text: output }];
  }
  if (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every((block) => typeof asRecord(block)?.type === "string")
  ) {
    return parsed.map((block) => toolOutputPart(block));
  }
  return [{ type: "text", text: typeof parsed === "string" ? parsed : output }];
}

function upgradeLegacyBody(event: RuntimeEventBody): RuntimeEventBody {
  if (event.kind !== "tool_call_ended" || event.content !== undefined) {
    return event;
  }
  const raw = asRecord(event);
  const output = raw?.output;
  if (typeof output !== "string") {
    return event;
  }
  return {
    kind: "tool_call_ended",
    callId: event.callId,
    content: contentOfLegacyOutput(output),
    ...(event.result === undefined ? {} : { result: event.result }),
    ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
  };
}

type KnownControl =
  | Exclude<ControlAction, "withdraw">
  | { readonly kind: "withdraw"; readonly inputId: string };

function knownControl(body: RequestBody): KnownControl | null {
  switch (body.kind) {
    case "native":
    case "open":
      return null;
    case "withdraw":
      return { kind: "withdraw", inputId: body.inputId };
    case "prompt":
    case "steer":
    case "queue":
    case "stop_task":
    case "abort":
    case "dispose":
    case "compact":
    case "goal_set":
    case "goal_read":
    case "goal_clear":
    case "configure":
      return body.kind;
    default:
      return null;
  }
}

function rememberControl(
  actions: Map<string, KnownControl>,
  record: RawEvent,
): void {
  if (record.kind === "request" && record.direction === "toRuntime") {
    const known = knownControl(record.body);
    if (known !== null) {
      actions.set(record.id, known);
    }
  }
}

function projectEvents(
  record: RawEvent,
  known: KnownControl | undefined,
): readonly Event[] {
  const envelope = {
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    seq: record.seq,
    receivedAt: record.receivedAt,
    ...(record.spanId === undefined ? {} : { spanId: record.spanId }),
  };
  switch (record.kind) {
    case "frame":
      return record.body.events.map((event) => ({
        ...upgradeLegacyBody(event),
        ...envelope,
        ...(record.body.elided === true ? { elided: true as const } : {}),
      }));
    case "request":
      if (record.direction === "toApp") {
        const type =
          record.body.kind === "native" ? record.body.type : record.body.kind;
        return [
          { kind: "app_request", requestId: record.id, type, ...envelope },
        ];
      }
      return record.body.kind === "prompt"
        ? [
            {
              kind: "turn_started",
              requestId: record.id,
              input: record.body.input,
              ...envelope,
            },
          ]
        : [];
    case "response": {
      if (record.body.kind === "released") {
        return [{ ...record.body, ...envelope }];
      }
      if (record.body.kind === "opened" || record.body.kind === "cleanup") {
        return [];
      }
      if (record.body.kind === "exited") {
        return [
          {
            kind: "exited",
            code: record.body.code,
            ...(record.body.reason === undefined
              ? {}
              : { reason: record.body.reason }),
            ...envelope,
          },
        ];
      }
      if (record.body.kind === "answered") {
        return [
          { kind: "app_answered", requestId: record.requestId, ...envelope },
        ];
      }
      if (record.body.kind === "rejected") {
        if (known === undefined) {
          return [];
        }
        return [
          {
            kind: "control_rejected",
            requestId: record.requestId,
            action: typeof known === "string" ? known : known.kind,
            code: record.body.code,
            reason: record.body.reason,
            ...envelope,
          },
        ];
      }
      if (known === undefined || typeof known === "string") {
        return [];
      }
      return [
        {
          kind: "input_withdrawn",
          requestId: record.requestId,
          inputId: known.inputId,
          ...envelope,
        },
      ];
    }
    default:
      return [];
  }
}

/* ---------------------------------------------------------------- text coalescer */

function eventTextOf(event: Event): string | null {
  if (event.kind === "text_delta") {
    return event.text;
  }
  return event.kind === "reasoning" && event.content.kind === "text"
    ? event.content.text
    : null;
}

function eventWithText(event: Event, text: string): Event {
  if (event.kind === "reasoning") {
    return { ...event, content: { kind: "text", text } };
  }
  return event.kind === "text_delta" ? { ...event, text } : event;
}

function eventMessageIdOf(event: Event): string | undefined {
  return event.kind === "text_delta" || event.kind === "reasoning"
    ? event.messageId
    : undefined;
}

function sameTextLane(held: Event, next: Event): boolean {
  return (
    held.kind === next.kind &&
    held.sessionId === next.sessionId &&
    held.agentPath.length === next.agentPath.length &&
    held.agentPath.every((seg, idx) => seg === next.agentPath[idx]) &&
    (held.kind !== "text_delta" ||
      next.kind !== "text_delta" ||
      held.phase === next.phase) &&
    eventMessageIdOf(held) === eventMessageIdOf(next)
  );
}

function createTextCoalescer(
  observer: EventObserver,
  maxHoldMs?: number,
): { observe: EventObserver; cancel: () => void } {
  let held: Event | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;

  const isCancelled = (): boolean => cancelled;
  const clearHoldTimer = (): void => {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  };
  const flush = (): void => {
    clearHoldTimer();
    if (isCancelled()) {
      held = null;
      return;
    }
    if (held !== null) {
      const event = held;
      held = null;
      observer(event);
    }
  };
  const armHoldTimer = (): void => {
    if (isCancelled() || maxHoldMs === undefined) {
      return;
    }
    clearHoldTimer();
    holdTimer = setTimeout(flush, maxHoldMs);
  };

  return {
    observe: (event): void => {
      if (isCancelled()) {
        return;
      }
      const text = eventTextOf(event);
      if (text !== null) {
        const previousText = held === null ? null : eventTextOf(held);
        if (
          held !== null &&
          previousText !== null &&
          sameTextLane(held, event)
        ) {
          held = eventWithText(event, `${previousText}${text}`);
          armHoldTimer();
          return;
        }
        flush();
        if (isCancelled()) {
          return;
        }
        held = event;
        armHoldTimer();
        return;
      }
      flush();
      if (!isCancelled()) {
        observer(event);
      }
    },
    cancel: (): void => {
      cancelled = true;
      held = null;
      clearHoldTimer();
    },
  };
}

/* ---------------------------------------------------------------- usage / model projections */

const NO_TOKENS: TokenTotals = { input: 0, output: 0 };

function sumOptional(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function addTokens(previous: TokenTotals, report: TokenTotals): TokenTotals {
  const reasoning = sumOptional(previous.reasoning, report.reasoning);
  const cacheRead = sumOptional(previous.cacheRead, report.cacheRead);
  const cacheWrite = sumOptional(previous.cacheWrite, report.cacheWrite);
  return {
    input: previous.input + report.input,
    output: previous.output + report.output,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
}

function subtractTokens(
  total: TokenTotals,
  baseline: TokenTotals,
): TokenTotals {
  return {
    input: total.input - baseline.input,
    output: total.output - baseline.output,
    ...(total.reasoning === undefined
      ? {}
      : { reasoning: total.reasoning - (baseline.reasoning ?? 0) }),
    ...(total.cacheRead === undefined
      ? {}
      : { cacheRead: total.cacheRead - (baseline.cacheRead ?? 0) }),
    ...(total.cacheWrite === undefined
      ? {}
      : { cacheWrite: total.cacheWrite - (baseline.cacheWrite ?? 0) }),
  };
}

interface SessionTokenState {
  readonly agents: ReadonlyMap<
    string,
    { readonly agentPath: readonly string[]; readonly tokens: TokenTotals }
  >;
  readonly total: TokenTotals | null;
}

function sessionUsageFrom(
  byAgent: readonly {
    readonly agentPath: readonly string[];
    readonly tokens: TokenTotals;
  }[],
  reported: TokenTotals | null,
): SessionUsage {
  if (byAgent.length === 0 && reported === null) {
    return { total: null };
  }
  const attributed = byAgent.reduce<TokenTotals>(
    (sum, entry) => addTokens(sum, entry.tokens),
    NO_TOKENS,
  );
  const remainder =
    reported === null ? null : subtractTokens(reported, attributed);
  const unattributed =
    remainder !== null && (remainder.input > 0 || remainder.output > 0)
      ? remainder
      : null;
  const onlyRoot =
    byAgent.length <= 1 &&
    byAgent.every((entry) => entry.agentPath.length === 0);
  return {
    total: reported ?? attributed,
    ...(onlyRoot && unattributed === null ? {} : { byAgent }),
    ...(unattributed === null ? {} : { unattributed }),
  };
}

function usageOf(
  records: readonly RawEvent[],
  sessionId: string,
  graph: SessionGraph,
): QueryResult<SessionUsage> {
  const children = derivedFrom(graph, sessionId);
  const sessions = new Map<string, SessionTokenState>();
  let seq = -1;
  for (const record of records) {
    const related =
      record.sessionId === sessionId || children.has(record.sessionId);
    const linked =
      record.kind === "frame" &&
      record.body.events.some(
        (event) =>
          event.kind === "session_linked" &&
          children.has(event.child) &&
          (event.parent === sessionId || children.has(event.parent)),
      );
    if (related || linked) {
      seq = record.seq;
    }
    if (!related || record.kind !== "frame") {
      continue;
    }
    for (const event of record.body.events) {
      if (event.kind !== "usage") {
        continue;
      }
      const prev = sessions.get(record.sessionId);
      const agents = new Map(prev?.agents);
      if (event.usage.tokens !== undefined) {
        agents.set(JSON.stringify(record.agentPath), {
          agentPath: record.agentPath,
          tokens: event.usage.tokens,
        });
      }
      sessions.set(record.sessionId, {
        agents,
        total: event.usage.total ?? prev?.total ?? null,
      });
    }
  }
  const ofSession = (id: string): SessionUsage => {
    const state = sessions.get(id);
    return state === undefined
      ? { total: null }
      : sessionUsageFrom([...state.agents.values()], state.total);
  };
  const own = ofSession(sessionId);
  const childTotals: TokenTotals[] = [];
  for (const child of children) {
    const childTotal = ofSession(child).total;
    if (childTotal !== null) {
      childTotals.push(childTotal);
    }
  }
  const value: SessionUsage =
    own.total === null || childTotals.length === 0
      ? own
      : {
          ...own,
          withChildren: childTotals.reduce<TokenTotals>(
            (sum, tokens) => addTokens(sum, tokens),
            own.total,
          ),
        };
  return { value, seq };
}

function modelOf(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<string | null> {
  let value: string | null = null;
  let seq = -1;
  for (const record of records) {
    if (record.sessionId !== sessionId) {
      continue;
    }
    seq = record.seq;
    if (record.kind === "frame" && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === "model") {
          value = event.model;
        }
      }
    }
  }
  return { value, seq };
}

function effortOf(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<string | null> {
  let value: string | null = null;
  let seq = -1;
  for (const record of records) {
    if (record.sessionId !== sessionId) {
      continue;
    }
    seq = record.seq;
    if (record.kind === "frame" && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === "effort") {
          value = event.effort;
        }
      }
    }
  }
  return { value, seq };
}

function serviceTierOf(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<string | null> {
  let value: string | null = null;
  let seq = -1;
  for (const record of records) {
    if (record.sessionId !== sessionId) {
      continue;
    }
    seq = record.seq;
    if (record.kind === "frame" && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === "service_tier") {
          value = event.serviceTier;
        }
      }
    }
  }
  return { value, seq };
}

function contextUsageOf(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<ReturnType<Session["contextUsage"]>["value"]> {
  let value: ReturnType<Session["contextUsage"]>["value"] = null;
  let seq = -1;
  for (const record of records) {
    if (record.sessionId !== sessionId) {
      continue;
    }
    seq = record.seq;
    if (record.kind === "frame" && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === "usage" && event.usage.context !== undefined) {
          value = event.usage.context;
        }
      }
    }
  }
  return { value, seq };
}

/* ---------------------------------------------------------------- status fold */

interface TurnStopState {
  readonly pendingAbortIds: readonly string[];
  readonly abortedOnExit: boolean;
}

interface PendingPromptState {
  readonly inputId: string;
  readonly sinceSeq: number;
  readonly requestId?: string;
  readonly stop?: TurnStopState;
}

interface CompactionInternal {
  readonly settledBy?: "native_response";
  readonly lastTurnOutcome?: TurnOutcome;
  readonly nativeTurn?: true;
  readonly spanId?: string;
  readonly compactionId?: string;
}

interface AdapterQueueInput {
  readonly requestId: string;
  readonly inputId: string;
  readonly seq: number;
  readonly accepted?: true;
}

interface AdapterQueueState {
  readonly inputs: readonly AdapterQueueInput[];
  readonly withdrawals: readonly {
    readonly requestId: string;
    readonly inputId: string;
  }[];
  readonly dispatches: readonly {
    readonly requestId: string;
    readonly inputIds: readonly string[];
    readonly seq: number;
    readonly ended?: true;
  }[];
  readonly idle?: InternalStatus;
}

type InternalStatus = AgentStatus & {
  readonly compactionState?: CompactionInternal;
  readonly adapterQueue?: AdapterQueueState;
};

function reduceTurnStop(
  previous: TurnStopState | undefined,
  record: RawEvent,
): TurnStopState | undefined {
  const pending = previous?.pendingAbortIds ?? [];
  const aborted = previous?.abortedOnExit === true;
  if (record.kind === "request" && record.direction === "toRuntime") {
    if (record.body.kind === "dispose") {
      return { pendingAbortIds: pending, abortedOnExit: true };
    }
    if (record.body.kind === "abort") {
      return {
        pendingAbortIds: [...pending, record.id],
        abortedOnExit: aborted,
      };
    }
  }
  if (
    record.kind === "response" &&
    (record.body.kind === "accepted" || record.body.kind === "rejected") &&
    pending.includes(record.requestId)
  ) {
    const remaining = pending.filter((id) => id !== record.requestId);
    const abortedOnExit = aborted || record.body.kind === "accepted";
    return remaining.length === 0 && !abortedOnExit
      ? undefined
      : { pendingAbortIds: remaining, abortedOnExit };
  }
  return previous;
}

function exitTurnOutcome(
  stop: TurnStopState | undefined,
  reason: string | undefined,
): TurnOutcome {
  return stop?.abortedOnExit === true
    ? { kind: "aborted" }
    : {
        kind: "failed",
        reason: reason ?? "runtime exited",
        failure: "runtime_exited",
      };
}

function releaseTurnOutcome(stop: TurnStopState | undefined): TurnOutcome {
  return stop?.abortedOnExit === true
    ? { kind: "aborted" }
    : {
        kind: "failed",
        reason: "session released; native work may continue",
        failure: "unknown",
      };
}

function compactionIdle(previous: InternalStatus): InternalStatus {
  const lastTurnOutcome = previous.compactionState?.lastTurnOutcome;
  return {
    kind: "idle",
    ...(lastTurnOutcome === undefined ? {} : { lastTurnOutcome }),
  };
}

function runningStatus(
  previous: InternalStatus,
  record: RawEvent,
  phase: Extract<AgentStatus, { readonly kind: "running" }>["phase"],
): InternalStatus {
  const sinceSeq = previous.kind === "running" ? previous.sinceSeq : record.seq;
  const requestId =
    previous.kind === "running" ? previous.requestId : undefined;
  return {
    kind: "running",
    sinceSeq,
    ...(requestId === undefined ? {} : { requestId }),
    ...(previous.kind === "running" && previous.stop !== undefined
      ? { stop: previous.stop }
      : {}),
    ...(previous.kind === "running" && previous.inputId !== undefined
      ? { inputId: previous.inputId }
      : {}),
    ...(previous.compactionState === undefined
      ? {}
      : { compactionState: previous.compactionState }),
    ...(previous.pendingPrompt === undefined
      ? {}
      : { pendingPrompt: previous.pendingPrompt }),
    ...(previous.kind === "running" && previous.compaction !== undefined
      ? { compaction: previous.compaction }
      : {}),
    phase:
      previous.kind === "running" && previous.compaction !== undefined
        ? "compacting"
        : phase,
    lastEventAt: record.receivedAt,
  };
}

function idleActivity(
  previous: InternalStatus,
  record: RawEvent,
): InternalStatus {
  if (previous.kind !== "idle") {
    return previous;
  }
  return {
    ...previous,
    activity: {
      since: previous.activity?.since ?? record.receivedAt,
      lastEventAt: record.receivedAt,
    },
  };
}

function contentStatus(
  previous: InternalStatus,
  record: RawEvent,
  phase: Extract<AgentStatus, { readonly kind: "running" }>["phase"],
): InternalStatus {
  return previous.kind === "running"
    ? runningStatus(previous, record, phase)
    : idleActivity(previous, record);
}

function waitingForPrompt(
  pending: PendingPromptState,
  record: RawEvent,
  keepPending: boolean,
): InternalStatus {
  return {
    kind: "running",
    sinceSeq: pending.sinceSeq,
    inputId: pending.inputId,
    ...(pending.requestId === undefined
      ? {}
      : { requestId: pending.requestId }),
    ...(pending.stop === undefined ? {} : { stop: pending.stop }),
    ...(keepPending ? { pendingPrompt: pending } : {}),
    phase: "waiting_model",
    lastEventAt: record.receivedAt,
  };
}

function reduceEventStatus(
  previous: InternalStatus,
  record: RawEvent,
  event: RuntimeEventBody,
): InternalStatus {
  switch (event.kind) {
    case "input_queued": {
      if (
        previous.kind === "running" &&
        previous.compaction?.requestId === event.inputId
      ) {
        return { ...previous, lastEventAt: record.receivedAt };
      }
      const own =
        previous.kind === "running" && previous.inputId === event.inputId;
      const pendingPrompt: PendingPromptState = {
        inputId: event.inputId,
        sinceSeq: own ? previous.sinceSeq : record.seq,
        ...(own && previous.requestId !== undefined
          ? { requestId: previous.requestId }
          : {}),
        ...(own && previous.stop !== undefined ? { stop: previous.stop } : {}),
      };
      return {
        ...previous,
        pendingPrompt,
        ...(previous.kind === "running"
          ? { lastEventAt: record.receivedAt }
          : {}),
      };
    }
    case "turn_active":
      if (previous.kind === "running" && previous.compaction !== undefined) {
        if (
          event.inputId !== undefined &&
          event.inputId !== previous.compaction.requestId
        ) {
          return previous;
        }
        return event.inputId === undefined
          ? previous
          : {
              ...previous,
              compactionState: {
                ...previous.compactionState,
                nativeTurn: true,
              },
              lastEventAt: record.receivedAt,
            };
      }
      if (
        event.inputId !== undefined &&
        previous.pendingPrompt?.inputId === event.inputId
      ) {
        return waitingForPrompt(previous.pendingPrompt, record, false);
      }
      if (
        previous.pendingPrompt !== undefined &&
        (previous.kind === "idle" ||
          previous.inputId === previous.pendingPrompt.inputId)
      ) {
        return {
          kind: "running",
          sinceSeq: record.seq,
          phase: "waiting_model",
          lastEventAt: record.receivedAt,
          pendingPrompt: previous.pendingPrompt,
        };
      }
      return previous.kind === "running"
        ? { ...previous, lastEventAt: record.receivedAt }
        : runningStatus(previous, record, "waiting_model");
    case "reasoning":
      return contentStatus(previous, record, "thinking");
    case "text_delta":
      return contentStatus(previous, record, "responding");
    case "tool_call_started":
      return contentStatus(previous, record, {
        tool: event.tool,
        callId: event.callId,
      });
    case "tool_call_ended":
    case "retry":
      return contentStatus(previous, record, "waiting_model");
    case "compaction_ended":
      if (previous.compactionState?.settledBy === "native_response") {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        event.trigger !== undefined &&
        event.trigger !== "manual"
      ) {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        previous.compactionState?.compactionId !== undefined &&
        event.compactionId !== previous.compactionState.compactionId
      ) {
        return previous;
      }
      if (
        event.requestId !== undefined &&
        previous.kind === "running" &&
        previous.compaction !== undefined
      ) {
        return event.requestId === previous.compaction.requestId
          ? compactionIdle(previous)
          : previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        previous.compactionState?.nativeTurn !== true
      ) {
        return previous.compaction.started === true
          ? compactionIdle(previous)
          : previous;
      }
      return contentStatus(previous, record, "waiting_model");
    case "compaction_started":
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        previous.compactionState?.compactionId !== undefined &&
        event.compactionId !== previous.compactionState.compactionId
      ) {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        previous.compactionState?.spanId !== undefined &&
        record.spanId !== previous.compactionState.spanId
      ) {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        (event.trigger === "manual" ||
          (event.trigger === undefined &&
            (previous.compactionState?.nativeTurn === true ||
              record.spanId !== undefined)))
      ) {
        return {
          ...previous,
          compaction: { ...previous.compaction, started: true },
          compactionState: {
            ...previous.compactionState,
            ...(event.compactionId === undefined
              ? {}
              : {
                  compactionId:
                    previous.compactionState?.compactionId ??
                    event.compactionId,
                }),
            ...(record.spanId === undefined
              ? {}
              : { nativeTurn: true as const, spanId: record.spanId }),
          },
          lastEventAt: record.receivedAt,
        };
      }
      return contentStatus(previous, record, "compacting");
    case "tool_call_input_delta":
    case "tool_call_input": {
      if (previous.kind !== "running") {
        return idleActivity(previous, record);
      }
      const { phase } = previous;
      if (typeof phase === "object" && phase.callId === event.callId) {
        return {
          ...previous,
          phase:
            event.kind === "tool_call_input_delta"
              ? { tool: phase.tool, callId: phase.callId, writing: true }
              : { tool: phase.tool, callId: phase.callId },
          lastEventAt: record.receivedAt,
        };
      }
      return { ...previous, lastEventAt: record.receivedAt };
    }
    case "tool_call_progress":
      return previous.kind === "running"
        ? { ...previous, lastEventAt: record.receivedAt }
        : idleActivity(previous, record);
    case "turn_ended":
      if (previous.compactionState?.settledBy === "native_response") {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        ((event.inputId !== undefined &&
          event.inputId !== previous.compaction.requestId) ||
          (previous.compactionState?.spanId !== undefined &&
            record.spanId !== previous.compactionState.spanId))
      ) {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction !== undefined &&
        previous.compactionState?.nativeTurn !== true
      ) {
        return previous;
      }
      return previous.pendingPrompt === undefined
        ? {
            kind: "idle",
            lastTurnOutcome: event.outcome,
            ...(previous.kind === "idle" && previous.activity !== undefined
              ? { activity: previous.activity }
              : {}),
          }
        : waitingForPrompt(previous.pendingPrompt, record, true);
    case "task_started":
    case "task_updated":
    case "task_ended":
      return previous.kind === "running"
        ? { ...previous, lastEventAt: record.receivedAt }
        : previous;
    case "input_dropped": {
      if (event.requestId !== undefined) {
        return previous;
      }
      if (
        previous.kind === "running" &&
        previous.compaction?.requestId === event.inputId
      ) {
        return compactionIdle(previous);
      }
      if (previous.kind === "running" && previous.inputId === event.inputId) {
        return { kind: "idle" };
      }
      if (previous.pendingPrompt?.inputId !== event.inputId) {
        return previous;
      }
      const { pendingPrompt: _pending, ...rest } = previous;
      return rest;
    }
    case "app_request_cancelled":
    case "session_linked":
    case "user_message":
    case "input_handled":
    case "mcp_server_startup":
    case "goal_changed":
    case "usage":
    case "model":
    case "effort":
    case "service_tier":
      return previous;
    default:
      return previous;
  }
}

function reduceAdapterQueue(
  previous: AdapterQueueState | undefined,
  record: RawEvent,
): AdapterQueueState | undefined {
  let inputs = previous?.inputs ?? [];
  let withdrawals = previous?.withdrawals ?? [];
  let dispatches = previous?.dispatches ?? [];
  if (record.kind === "request" && record.direction === "toRuntime") {
    const body = record.body;
    if (body.kind === "queue") {
      inputs = [
        ...inputs,
        {
          requestId: record.id,
          inputId: body.inputId ?? record.id,
          seq: record.seq,
        },
      ];
    }
    if (body.kind === "withdraw") {
      withdrawals = [
        ...withdrawals,
        { requestId: record.id, inputId: body.inputId },
      ];
    }
    if (
      body.kind === "prompt" &&
      body.carries !== undefined &&
      inputs.some((input) => body.carries?.includes(input.inputId) === true)
    ) {
      dispatches = [
        ...dispatches,
        { requestId: record.id, inputIds: body.carries, seq: record.seq },
      ];
    }
    if (body.kind === "dispose") {
      return undefined;
    }
  }
  if (record.kind === "response") {
    if (record.body.kind === "exited" || record.body.kind === "released") {
      return undefined;
    }
    const dispatch = dispatches.find(
      (entry) => entry.requestId === record.requestId,
    );
    if (dispatch !== undefined && record.body.kind === "accepted") {
      inputs = inputs.filter(
        (input) => !dispatch.inputIds.includes(input.inputId),
      );
    }
    dispatches = dispatches.filter(
      (entry) => entry.requestId !== record.requestId,
    );
    const withdrawing = withdrawals.find(
      (entry) => entry.requestId === record.requestId,
    );
    if (withdrawing !== undefined && record.body.kind === "accepted") {
      inputs = inputs.filter((input) => input.inputId !== withdrawing.inputId);
    }
    withdrawals = withdrawals.filter(
      (entry) => entry.requestId !== record.requestId,
    );
    const accepted =
      record.body.kind === "accepted" && record.body.queued === "adapter";
    inputs = inputs.flatMap((input) => {
      if (input.requestId !== record.requestId) {
        return [input];
      }
      return accepted ? [{ ...input, accepted: true as const }] : [];
    });
  }
  if (record.kind === "frame") {
    for (const event of record.body.events) {
      if (event.kind === "turn_ended") {
        dispatches = dispatches.map((entry) =>
          event.inputId === undefined || entry.inputIds.includes(event.inputId)
            ? { ...entry, ended: true as const }
            : entry,
        );
      }
      if (event.kind !== "input_handled" && event.kind !== "input_dropped") {
        continue;
      }
      const dispatch = dispatches.find(
        (entry) => entry.requestId === event.requestId,
      );
      inputs = inputs.filter((input) =>
        event.requestId === undefined
          ? input.inputId !== event.inputId
          : input.requestId !== event.requestId &&
            dispatch?.inputIds.includes(input.inputId) !== true,
      );
      dispatches = dispatches.filter((entry) =>
        event.requestId === undefined
          ? event.inputId === undefined ||
            !entry.inputIds.includes(event.inputId)
          : entry.requestId !== event.requestId,
      );
    }
  }
  return inputs.length === 0 &&
    withdrawals.length === 0 &&
    dispatches.length === 0
    ? undefined
    : { inputs, withdrawals, dispatches };
}

function reduceCoreStatus(
  initial: InternalStatus,
  record: RawEvent,
  sessionId: string,
): InternalStatus {
  let previous = initial;
  if (previous.kind === "idle" && previous.released === true) {
    return previous;
  }
  const foreignSession = record.sessionId !== sessionId;
  if (
    !foreignSession &&
    record.agentPath.length === 0 &&
    record.kind === "frame" &&
    previous.kind === "running" &&
    previous.compactionState?.settledBy === "native_response" &&
    record.body.responseTo === previous.compaction?.requestId
  ) {
    return compactionIdle(previous);
  }
  if (
    foreignSession ||
    record.agentPath.length > 0 ||
    (record.kind === "frame" && record.body.events.length === 0)
  ) {
    return previous.kind === "running"
      ? { ...previous, lastEventAt: record.receivedAt }
      : previous;
  }
  if (
    previous.pendingPrompt !== undefined &&
    (previous.kind === "idle" ||
      previous.inputId === previous.pendingPrompt.inputId ||
      (record.kind === "request" && record.body.kind === "dispose") ||
      (record.kind === "response" &&
        previous.pendingPrompt.stop?.pendingAbortIds.includes(
          record.requestId,
        ) === true))
  ) {
    const { stop: priorStop, ...pendingPrompt } = previous.pendingPrompt;
    const stop = reduceTurnStop(priorStop, record);
    if (stop !== priorStop) {
      previous = {
        ...previous,
        pendingPrompt:
          stop === undefined ? pendingPrompt : { ...pendingPrompt, stop },
      };
    }
  }
  if (previous.kind === "running") {
    const { stop: priorStop, ...active } = previous;
    const stop = reduceTurnStop(priorStop, record);
    if (stop !== priorStop) {
      previous = stop === undefined ? active : { ...active, stop };
    }
  }
  switch (record.kind) {
    case "request":
      if (
        record.direction === "toRuntime" &&
        record.body.kind === "compact" &&
        previous.kind === "idle" &&
        previous.pendingPrompt === undefined
      ) {
        return {
          kind: "running",
          sinceSeq: record.seq,
          requestId: record.id,
          compaction: { requestId: record.id },
          compactionState: {
            ...(record.body.settledBy === undefined
              ? {}
              : { settledBy: record.body.settledBy }),
            ...(previous.lastTurnOutcome === undefined
              ? {}
              : { lastTurnOutcome: previous.lastTurnOutcome }),
          },
          phase: "compacting",
          lastEventAt: record.receivedAt,
        };
      }
      if (
        record.direction === "toRuntime" &&
        record.body.kind === "prompt" &&
        previous.kind === "idle" &&
        previous.pendingPrompt === undefined
      ) {
        const carriesSingle =
          record.body.carries?.length === 1
            ? record.body.carries[0]
            : undefined;
        const inputId = record.body.inputId ?? carriesSingle;
        return {
          kind: "running",
          sinceSeq: record.seq,
          requestId: record.id,
          ...(inputId === undefined ? {} : { inputId }),
          phase: "waiting_model",
          lastEventAt: record.receivedAt,
        };
      }
      return previous;
    case "response":
      if (
        record.body.kind === "accepted" &&
        record.spanId !== undefined &&
        previous.kind === "running" &&
        previous.compaction?.requestId === record.requestId
      ) {
        return {
          ...previous,
          compactionState: {
            ...previous.compactionState,
            nativeTurn: true,
            spanId: record.spanId,
          },
        };
      }
      if (record.body.kind === "released") {
        if (previous.kind === "running") {
          return {
            kind: "idle",
            released: true,
            lastTurnOutcome: releaseTurnOutcome(previous.stop),
          };
        }
        if (previous.pendingPrompt !== undefined) {
          return {
            kind: "idle",
            released: true,
            lastTurnOutcome: releaseTurnOutcome(previous.pendingPrompt.stop),
          };
        }
        return { ...previous, released: true };
      }
      if (
        record.body.kind === "rejected" &&
        previous.kind === "running" &&
        previous.requestId === record.requestId
      ) {
        return compactionIdle(previous);
      }
      if (record.body.kind === "exited" && previous.kind === "idle") {
        return {
          kind: "idle",
          ...(previous.lastTurnOutcome === undefined
            ? {}
            : { lastTurnOutcome: previous.lastTurnOutcome }),
        };
      }
      if (record.body.kind === "exited" && previous.kind === "running") {
        return {
          kind: "idle",
          lastTurnOutcome: exitTurnOutcome(previous.stop, record.body.reason),
        };
      }
      return previous;
    case "frame": {
      let status = previous;
      for (const event of record.body.events) {
        status = reduceEventStatus(status, record, event);
      }
      return status;
    }
    default:
      return previous;
  }
}

function reduceStatus(
  previous: InternalStatus,
  record: RawEvent,
  sessionId: string,
): InternalStatus {
  const { adapterQueue, ...core } = previous;
  const root = record.sessionId === sessionId && record.agentPath.length === 0;
  const queue = root ? reduceAdapterQueue(adapterQueue, record) : adapterQueue;
  const before = adapterQueue?.idle ?? core;
  const heldOvertake =
    root &&
    adapterQueue?.idle !== undefined &&
    record.kind === "request" &&
    record.direction === "toRuntime" &&
    record.body.kind === "prompt" &&
    !adapterQueue.inputs.some(
      (input) =>
        input.accepted === true &&
        record.body.kind === "prompt" &&
        record.body.carries?.includes(input.inputId) === true,
    );
  const coreStatus = heldOvertake
    ? before
    : reduceCoreStatus(before, record, sessionId);
  const sent =
    root && record.kind === "response" && record.body.kind === "accepted"
      ? adapterQueue?.dispatches.find(
          (entry) => entry.requestId === record.requestId,
        )
      : undefined;
  let status: InternalStatus = coreStatus;
  if (
    sent !== undefined &&
    sent.ended !== true &&
    coreStatus.pendingPrompt === undefined &&
    coreStatus.compactionState === undefined
  ) {
    const carriedInputId =
      sent.inputIds.length === 1 ? sent.inputIds[0] : undefined;
    status = {
      ...(coreStatus.kind === "running" ? coreStatus : {}),
      kind: "running",
      requestId: sent.requestId,
      ...(carriedInputId === undefined ? {} : { inputId: carriedInputId }),
      sinceSeq: coreStatus.kind === "running" ? coreStatus.sinceSeq : sent.seq,
      phase: coreStatus.kind === "running" ? coreStatus.phase : "waiting_model",
      lastEventAt: record.receivedAt,
    };
  }
  const waiting = queue?.inputs.find((input) => input.accepted === true);
  if (
    status.kind === "idle" &&
    status.released !== true &&
    waiting !== undefined
  ) {
    return {
      kind: "running",
      phase: "waiting_model",
      sinceSeq: waiting.seq,
      lastEventAt: record.receivedAt,
      adapterQueue: {
        inputs: queue?.inputs ?? [],
        withdrawals: queue?.withdrawals ?? [],
        dispatches: queue?.dispatches ?? [],
        idle: status,
      },
    };
  }
  return queue === undefined ? status : { ...status, adapterQueue: queue };
}

function publicStatusValue(state: InternalStatus): AgentStatus {
  const { compactionState: _c, adapterQueue: _q, ...value } = state;
  return value;
}

function createStatusFold(
  sessionId: string,
): (records: readonly RawEvent[]) => QueryResult<AgentStatus> {
  let state: InternalStatus = { kind: "idle" };
  let count = 0;
  let lastSeq = -1;
  return (records): QueryResult<AgentStatus> => {
    if (records.length < count) {
      state = { kind: "idle" };
      count = 0;
      lastSeq = -1;
    }
    for (; count < records.length; count += 1) {
      const record = records[count];
      if (record !== undefined) {
        state = reduceStatus(state, record, sessionId);
        lastSeq = record.seq;
      }
    }
    return { value: publicStatusValue(state), seq: lastSeq };
  };
}

/* ---------------------------------------------------------------- sealSession */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function identify(options: InputOptions = {}): InputOptions & {
  readonly inputId: string;
} {
  const inputId = options.inputId ?? randomUUID();
  if (!UUID_PATTERN.test(inputId)) {
    throw new Error("inputId must be a UUID");
  }
  return { ...options, inputId };
}

function controlOutcomeOf(result: ControlResult): ControlOutcome {
  const { request, response } = result;
  const at = { request, response, seq: request.seq, requestId: request.id };
  if (response.body.kind === "rejected") {
    const failure: FailureClass | undefined = response.body.failure;
    return {
      kind: "rejected",
      code: response.body.code,
      reason: response.body.reason,
      ...(failure === undefined ? {} : { failure }),
      ...at,
    };
  }
  if (response.body.kind === "exited" || response.body.kind === "released") {
    return {
      kind: "rejected",
      code:
        response.body.kind === "released"
          ? "session_released"
          : "runtime_exited",
      reason:
        response.body.kind === "released"
          ? "session released; native work may continue"
          : "runtime exited",
      ...at,
    };
  }
  return { kind: "accepted", ...at };
}

function sessionPlacement(
  records: readonly RawEvent[],
  sessionId: string,
): SessionPlacement | null {
  for (const record of records) {
    if (
      record.sessionId === sessionId &&
      record.agentPath.length === 0 &&
      record.kind === "response" &&
      record.body.kind === "opened"
    ) {
      return record.body.placement;
    }
  }
  return null;
}

async function awaitIdle(session: Session): Promise<void> {
  if (session.status().value.kind === "idle") {
    return;
  }
  await new Promise<void>((resolve) => {
    const off = session.events(() => {
      if (session.status().value.kind === "idle") {
        off();
        resolve();
      }
    });
    if (session.status().value.kind === "idle") {
      off();
      resolve();
    }
  });
}

async function deliverInto(
  session: Session,
  input: string,
  options: DeliverOptions & { readonly inputId: string },
): Promise<DeliverResult> {
  const {
    when = "now",
    maxWaitMs: _wait,
    merge: _merge,
    ...inputOptions
  } = options;
  let last: ControlOutcome | null = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (when === "when_idle") {
      await awaitIdle(session);
    }
    if (session.status().value.kind === "idle") {
      last = await session.prompt(input, inputOptions);
      if (last.kind === "accepted") {
        return { landed: "prompted", inputId: options.inputId, result: last };
      }
      if (last.code !== "busy") {
        return {
          landed: "rejected",
          inputId: options.inputId,
          code: last.code,
          reason: last.reason,
          ...(last.failure === undefined ? {} : { failure: last.failure }),
          result: last,
        };
      }
    }
    if (when !== "when_idle") {
      if (session.steer !== undefined) {
        const beforeStatus = session.status().value;
        const target =
          beforeStatus.kind === "running" ? beforeStatus.sinceSeq : null;
        const steered = await session.steer(input, inputOptions);
        if (steered.kind === "accepted") {
          return {
            landed: "steered",
            inputId: options.inputId,
            result: steered,
          };
        }
        const afterStatus = session.status().value;
        const running =
          afterStatus.kind === "running" ? afterStatus.sinceSeq : null;
        if (running === null || running !== target) {
          continue;
        }
        if (
          steered.code !== "unsupported" &&
          steered.code !== "no_active_turn"
        ) {
          return {
            landed: "rejected",
            inputId: options.inputId,
            code: steered.code,
            reason: steered.reason,
            ...(steered.failure === undefined
              ? {}
              : { failure: steered.failure }),
            result: steered,
          };
        }
      }
      const queued = await session.queue(input, inputOptions);
      return queued.kind === "accepted"
        ? { landed: "queued", inputId: options.inputId, result: queued }
        : {
            landed: "rejected",
            inputId: options.inputId,
            code: queued.code,
            reason: queued.reason,
            ...(queued.failure === undefined
              ? {}
              : { failure: queued.failure }),
            result: queued,
          };
    }
  }
  if (last !== null) {
    return {
      landed: "rejected",
      inputId: options.inputId,
      code: last.code,
      reason: last.reason,
      ...(last.failure === undefined ? {} : { failure: last.failure }),
      result: last,
    };
  }
  const fallback = await session.queue(input, inputOptions);
  return fallback.kind === "accepted"
    ? { landed: "queued", inputId: options.inputId, result: fallback }
    : {
        landed: "rejected",
        inputId: options.inputId,
        code: fallback.code,
        reason: fallback.reason,
        ...(fallback.failure === undefined
          ? {}
          : { failure: fallback.failure }),
        result: fallback,
      };
}

/** Derive the full `Session` API face over a mirrored/adapter session. */
export function sealSession(adapter: AdapterSessionInput): Session {
  const prompt = async (
    input: string,
    options?: PromptOptions,
  ): Promise<ControlOutcome> =>
    controlOutcomeOf(
      await adapter.prompt(input, { ...options, ...identify(options) }),
    );
  const adapterSteer = adapter.steer?.bind(adapter);
  const steer =
    adapterSteer === undefined
      ? undefined
      : async (
          input: string,
          options?: InputOptions,
        ): Promise<ControlOutcome> =>
          controlOutcomeOf(await adapterSteer(input, identify(options)));
  const queue = async (
    input: string,
    options?: InputOptions,
  ): Promise<ControlOutcome> =>
    controlOutcomeOf(await adapter.queue(input, identify(options)));
  const adapterWithdraw = adapter.withdraw?.bind(adapter);
  const withdraw =
    adapterWithdraw === undefined
      ? undefined
      : async (inputId: string): Promise<ControlOutcome> =>
          controlOutcomeOf(await adapterWithdraw(inputId));
  const adapterStopTask = adapter.stopTask?.bind(adapter);
  const stopTask =
    adapterStopTask === undefined
      ? undefined
      : async (taskId: string): Promise<ControlOutcome> =>
          controlOutcomeOf(await adapterStopTask(taskId));
  const abort = async (): Promise<ControlOutcome> =>
    controlOutcomeOf(await adapter.abort());
  const steerOrQueue = async (
    input: string,
    options?: InputOptions,
  ): Promise<SteerOrQueueResult> => {
    const identified = identify(options);
    if (steer !== undefined) {
      const steered = await steer(input, identified);
      if (steered.kind === "accepted") {
        return { landed: "steered", result: steered };
      }
    }
    const queued = await queue(input, identified);
    return queued.kind === "accepted"
      ? { landed: "queued", result: queued }
      : {
          landed: "rejected",
          code: queued.code,
          reason: queued.reason,
          ...(queued.failure === undefined ? {} : { failure: queued.failure }),
          result: queued,
        };
  };
  const statusFold = createStatusFold(adapter.id);

  const sealed: Session = {
    id: adapter.id,
    capabilities: adapter.capabilities,
    placement: sessionPlacement(adapter.records(), adapter.id),
    ...(adapter.goal === undefined ? {} : { goal: adapter.goal }),
    ...(adapter.compact === undefined ? {} : { compact: adapter.compact }),
    ...(adapter.answerQuestion === undefined
      ? {}
      : { answerQuestion: adapter.answerQuestion }),
    ...(adapter.resources === undefined
      ? {}
      : { resources: adapter.resources }),
    ...(adapter.contextBreakdown === undefined
      ? {}
      : { contextBreakdown: adapter.contextBreakdown }),
    ...(adapter.nativeSessionFile === undefined
      ? {}
      : { nativeSessionFile: adapter.nativeSessionFile }),
    prompt,
    ...(steer === undefined ? {} : { steer }),
    queue,
    ...(withdraw === undefined ? {} : { withdraw }),
    ...(stopTask === undefined ? {} : { stopTask }),
    abort,
    rawEvents: (observer, cursor): Unsubscribe =>
      adapter.rawEvents(observer, cursor),
    records: (): readonly RawEvent[] => adapter.records(),
    graph: (): SessionGraph => adapter.graph(),
    dispose: async (): Promise<void> => {
      await adapter.dispose();
    },
    events: (
      observer: EventObserver,
      options: EventsOptions = {},
    ): Unsubscribe => {
      const subscribe = (emit: EventObserver): Unsubscribe => {
        const { cursor } = options;
        if (cursor !== undefined && cursor.sessionId !== adapter.id) {
          throw new Error(
            `cursor belongs to session ${cursor.sessionId}, not ${adapter.id}`,
          );
        }
        const afterSeq =
          cursor?.afterSeq ?? adapter.records().at(-1)?.seq ?? -1;
        const actions = new Map<string, KnownControl>();
        return adapter.rawEvents(
          (record) => {
            rememberControl(actions, record);
            if (record.seq > afterSeq) {
              for (const event of projectEvents(
                record,
                record.kind === "response"
                  ? actions.get(record.requestId)
                  : undefined,
              )) {
                emit(event);
              }
            }
            if (record.kind === "response") {
              actions.delete(record.requestId);
            }
          },
          { sessionId: adapter.id, afterSeq: -1 },
        );
      };
      const coalesce = options.coalesceText ?? false;
      if (coalesce === false) {
        return subscribe(observer);
      }
      const coalescer = createTextCoalescer(
        observer,
        coalesce === true ? undefined : coalesce.maxHoldMs,
      );
      try {
        const unsubscribe = subscribe(coalescer.observe);
        return (): void => {
          coalescer.cancel();
          unsubscribe();
        };
      } catch (error) {
        coalescer.cancel();
        throw error;
      }
    },
    model: (): QueryResult<string | null> =>
      modelOf(adapter.records(), adapter.id),
    effort: (): QueryResult<string | null> =>
      effortOf(adapter.records(), adapter.id),
    serviceTier: (): QueryResult<string | null> =>
      serviceTierOf(adapter.records(), adapter.id),
    usage: (): QueryResult<SessionUsage> =>
      usageOf(adapter.records(), adapter.id, adapter.graph()),
    contextUsage: (): QueryResult<
      ReturnType<Session["contextUsage"]>["value"]
    > => contextUsageOf(adapter.records(), adapter.id),
    status: (): QueryResult<AgentStatus> => statusFold(adapter.records()),
    steerOrQueue,
    deliver: async (input, options = {}): Promise<DeliverResult> => {
      const result = await deliverInto(sealed, input, {
        ...options,
        inputId: identify(options).inputId,
      });
      return result;
    },
  };
  return sealed;
}
