/*
 * Local Yuki runtime/session-kernel helpers replacing external kernel/registry helpers
 * for Yuki-owned runtimes (such as Cursor CLI) and local registry construction.
 */
import { randomUUID } from "node:crypto";
import type {
  AdapterSession,
  AgentStatus,
  AvailableInstallation,
  ControlAction,
  ControlOutcome,
  ControlResult,
  Cursor,
  DeliverOptions,
  DeliverResult,
  EventObserver,
  EventsOptions,
  Frame,
  FrameBody,
  InputOptions,
  InventoryResult,
  LocalRuntime,
  LocalSession,
  PlacementRequest,
  PromptOptions,
  QueryResult,
  RawEvent,
  RawEventObserver,
  RecordEnvelope,
  RequestBody,
  RequestDirection,
  RequestRecord,
  ResponseBody,
  ResponseRecord,
  RunningPhase,
  RuntimeBrand,
  RuntimeInventories,
  SessionCapabilityDeclaration,
  SessionEdge,
  SessionEvent,
  SessionGraph,
  SessionOpenContext,
  SessionOptions,
  SessionPlacement,
  SessionUsage,
  SteerOrQueueResult,
  TokenTotals,
  TurnOutcome,
  Unsubscribe,
} from "./contracts";

export interface HeldInput {
  readonly inputId?: string;
}

export interface KernelAt {
  readonly sessionId?: string;
  readonly agentPath?: readonly string[];
  readonly spanId?: string;
  readonly receivedAt?: number;
  readonly id?: string;
}

export interface SessionKernel {
  readonly sessionId: string;
  opened(context: SessionOpenContext): void;
  frame(body: FrameBody, at?: KernelAt): Frame;
  request(
    direction: RequestDirection,
    body: RequestBody,
    at?: KernelAt,
  ): RequestRecord;
  respond(requestId: string, body: ResponseBody, at?: KernelAt): ResponseRecord;
  control<B extends RequestBody>(
    body: B,
    decide: (
      issued: RequestRecord & { readonly body: B },
    ) => ResponseBody | Promise<ResponseBody>,
    at?: KernelAt,
  ): Promise<ControlResult>;
  dispose(
    release: (issued: RequestRecord) => Promise<void> | void,
    afterExit?: () => Promise<void> | void,
  ): Promise<void>;
  processExited(code: number | null, reason?: string): void;
  unreachable(): {
    readonly kind: "rejected";
    readonly code: "runtime_exited" | "disposed" | "session_released";
    readonly reason: string;
  } | null;
  rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe;
  records(): readonly RawEvent[];
  graph(): SessionGraph;
  link(edge: SessionEdge): {
    readonly kind: "session_linked";
    readonly parent: string;
    readonly child: string;
    readonly via: "tool_call";
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function identify(
  options: InputOptions = {},
): InputOptions & { readonly inputId: string } {
  const inputId = options.inputId ?? randomUUID();
  if (!UUID_RE.test(inputId)) {
    throw new Error("inputId must be a UUID");
  }
  return { ...options, inputId };
}

function emptyInputRefusal(body: RequestBody): {
  readonly kind: "rejected";
  readonly code: "unsupported";
  readonly reason: string;
} | null {
  if (
    (body.kind === "prompt" ||
      body.kind === "steer" ||
      body.kind === "queue") &&
    body.input === "" &&
    (body.images === undefined || body.images.length === 0)
  ) {
    return {
      kind: "rejected",
      code: "unsupported",
      reason: "input must contain text or at least one image",
    };
  }
  return null;
}

async function settleDecision<B extends RequestBody>(
  decide: (
    issued: RequestRecord & { readonly body: B },
  ) => ResponseBody | Promise<ResponseBody>,
  issued: RequestRecord & { readonly body: B },
): Promise<ResponseBody> {
  try {
    return await decide(issued);
  } catch (error) {
    return {
      kind: "rejected",
      code: "error",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function deliverRecord(observer: RawEventObserver, record: RawEvent): void {
  try {
    observer(record);
  } catch {
    // Observers are side-taps; their errors never disrupt the session stream.
  }
}

function deliverEvent(observer: EventObserver, event: SessionEvent): void {
  try {
    observer(event);
  } catch {
    // Observers are side-taps; their errors never disrupt the session stream.
  }
}

function withGraphLinks(
  graph: SessionGraph,
  record: RawEvent,
  nodeIds: Set<string>,
): SessionGraph {
  if (record.kind !== "frame") {
    return graph;
  }
  let nextNodes: { readonly id: string }[] | null = null;
  let nextEdges: SessionEdge[] | null = null;
  for (const ev of record.body.events) {
    if (ev.kind !== "session_linked") {
      continue;
    }
    if (!nodeIds.has(ev.parent)) {
      nodeIds.add(ev.parent);
      nextNodes ??= [...graph.nodes];
      nextNodes.push({ id: ev.parent });
    }
    if (!nodeIds.has(ev.child)) {
      nodeIds.add(ev.child);
      nextNodes ??= [...graph.nodes];
      nextNodes.push({ id: ev.child });
    }
    const existingEdges = nextEdges ?? graph.edges;
    const exists = existingEdges.some(
      (edge) => edge.parent === ev.parent && edge.child === ev.child,
    );
    if (!exists) {
      nextEdges ??= [...graph.edges];
      nextEdges.push({ parent: ev.parent, child: ev.child, via: ev.via });
    }
  }
  if (nextNodes === null && nextEdges === null) {
    return graph;
  }
  return {
    nodes: nextNodes ?? graph.nodes,
    edges: nextEdges ?? graph.edges,
  };
}

/** Remove all held entries for `inputId`, or reject with `not_queued`. */
export function withdrawHeld(held: HeldInput[], inputId: string): ResponseBody {
  const before = held.length;
  for (let index = held.length - 1; index >= 0; index -= 1) {
    if (held[index]?.inputId === inputId) {
      held.splice(index, 1);
    }
  }
  return held.length < before
    ? { kind: "accepted" }
    : {
        kind: "rejected",
        code: "not_queued",
        reason: "no held input with this inputId is waiting",
      };
}

/** Ordered, cursor-replayable record kernel backing local Yuki runtime sessions. */
export function createSessionKernel(
  sessionId: string = randomUUID(),
): SessionKernel {
  const log: RawEvent[] = [];
  const observers = new Set<RawEventObserver>();
  const notifications: RawEvent[] = [];
  let publishing = false;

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

  const nodeIds = new Set<string>([sessionId]);
  let graph: SessionGraph = { nodes: [{ id: sessionId }], edges: [] };
  let seq = 0;
  let exited = false;
  let released = false;
  let opened = false;
  let disposing = false;
  let disposal: Promise<void> | undefined = undefined;
  let disposeId = "";

  const append = <T extends RawEvent>(
    build: (envelope: RecordEnvelope) => T,
    at?: KernelAt,
  ): T => {
    const spanId = at?.spanId;
    const record = build({
      sessionId: at?.sessionId ?? sessionId,
      agentPath: at?.agentPath ?? [],
      ...(spanId === undefined ? {} : { spanId }),
      seq,
      receivedAt: at?.receivedAt ?? Date.now(),
    });
    seq += 1;
    log.push(record);
    graph = withGraphLinks(graph, record, nodeIds);
    const root =
      record.sessionId === sessionId && record.agentPath.length === 0;
    if (root && record.kind === "response" && record.body.kind === "released") {
      released = true;
    }
    if (root && record.kind === "response" && record.body.kind === "exited") {
      exited = true;
    }
    if (
      root &&
      record.kind === "request" &&
      record.direction === "toRuntime" &&
      record.body.kind === "dispose"
    ) {
      disposing = true;
    }
    publish(record);
    return record;
  };

  const unreachable: SessionKernel["unreachable"] = () => {
    if (exited) {
      return {
        kind: "rejected",
        code: "runtime_exited",
        reason: "runtime exited",
      };
    }
    if (disposing) {
      return {
        kind: "rejected",
        code: "disposed",
        reason: "session disposed",
      };
    }
    return released
      ? {
          kind: "rejected",
          code: "session_released",
          reason: "session released; its runtime process may still be running",
        }
      : null;
  };

  const request: SessionKernel["request"] = (direction, body, at) =>
    append(
      (envelope) => ({
        ...envelope,
        kind: "request",
        id: at?.id ?? randomUUID(),
        direction,
        body,
      }),
      at,
    );

  const respond: SessionKernel["respond"] = (requestId, body, at) =>
    append(
      (envelope) => ({
        ...envelope,
        kind: "response",
        requestId,
        body,
      }),
      at,
    );

  return {
    sessionId,
    opened(context: SessionOpenContext): void {
      if (opened) {
        throw new Error("Session placement was already recorded");
      }
      if (seq !== 0) {
        throw new Error("Session opening must precede all native records");
      }
      opened = true;
      const issued = request("toRuntime", {
        kind: "open",
        placement: context.requested,
      });
      respond(issued.id, { kind: "opened", placement: context.placement });
    },
    frame(body: FrameBody, at?: KernelAt): Frame {
      return append((envelope) => ({ ...envelope, kind: "frame", body }), at);
    },
    request,
    respond,
    async control<B extends RequestBody>(
      body: B,
      decide: (
        issued: RequestRecord & { readonly body: B },
      ) => ResponseBody | Promise<ResponseBody>,
      at?: KernelAt,
    ): Promise<ControlResult> {
      const blocked = unreachable();
      const issued = request("toRuntime", body, at);
      const decided =
        blocked ??
        unreachable() ??
        emptyInputRefusal(body) ??
        (await settleDecision(decide, { ...issued, body }));
      return { request: issued, response: respond(issued.id, decided, at) };
    },
    async dispose(
      release: (issued: RequestRecord) => Promise<void> | void,
      afterExit?: () => Promise<void> | void,
    ): Promise<void> {
      if (disposal !== undefined) {
        await disposal;
        return;
      }
      const completion = Promise.withResolvers<void>();
      disposal = completion.promise;
      const issued = request("toRuntime", { kind: "dispose" });
      try {
        if (exited) {
          respond(issued.id, { kind: "accepted" });
          await afterExit?.();
        } else {
          disposeId = issued.id;
          await release(issued);
        }
        completion.resolve();
      } catch (error) {
        if (unreachable()?.code !== "runtime_exited") {
          respond(issued.id, {
            kind: "rejected",
            code: "error",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        disposal = undefined;
        completion.reject(error);
      } finally {
        disposeId = "";
      }
      await completion.promise;
    },
    processExited(code: number | null, reason?: string): void {
      if (!exited) {
        respond(disposeId, {
          kind: "exited",
          code,
          ...(reason === undefined ? {} : { reason }),
        });
      }
    },
    unreachable,
    rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe {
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
        for (const record of log) {
          if (record.seq > cursor.afterSeq) {
            receive(record);
          }
        }
      }
      observers.add(receive);
      return (): void => {
        observers.delete(receive);
      };
    },
    records(): readonly RawEvent[] {
      return [...log];
    },
    graph(): SessionGraph {
      return graph;
    },
    link(edge: SessionEdge) {
      return {
        kind: "session_linked" as const,
        parent: edge.parent,
        child: edge.child,
        via: edge.via,
      };
    },
  };
}

function controlOutcomeOf(result: ControlResult): ControlOutcome {
  const { request, response } = result;
  const at = { request, response, seq: request.seq, requestId: request.id };
  if (response.body.kind === "rejected") {
    const { failure } = response.body;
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

function controlActionOf(body: RequestBody): ControlAction | null {
  if (body.kind === "open" || body.kind === "native") {
    return null;
  }
  return body.kind;
}

function envelopeOf(record: RawEvent): RecordEnvelope {
  return {
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    ...(record.spanId === undefined ? {} : { spanId: record.spanId }),
    seq: record.seq,
    receivedAt: record.receivedAt,
  };
}

function projectRecord(
  record: RawEvent,
  requests: Map<string, RequestRecord>,
): SessionEvent[] {
  const env = envelopeOf(record);
  if (record.kind === "frame") {
    return record.body.events.map((body) => ({
      ...body,
      ...env,
      ...(record.body.elided === true ? { elided: true as const } : {}),
    }));
  }
  if (record.kind === "request") {
    requests.set(record.id, record);
    if (record.direction === "toRuntime" && record.body.kind === "prompt") {
      return [
        {
          kind: "turn_started",
          requestId: record.id,
          input: record.body.input,
          ...env,
        },
      ];
    }
    if (record.direction === "toApp") {
      return [
        {
          kind: "app_request",
          requestId: record.id,
          type:
            record.body.kind === "native" ? record.body.type : record.body.kind,
          ...env,
        },
      ];
    }
    return [];
  }
  const { body } = record;
  if (body.kind === "exited") {
    return [
      {
        kind: "exited",
        code: body.code,
        ...(body.reason === undefined ? {} : { reason: body.reason }),
        ...env,
      },
    ];
  }
  if (body.kind === "released") {
    return [{ ...body, ...env }];
  }
  if (body.kind === "answered") {
    return [{ kind: "app_answered", requestId: record.requestId, ...env }];
  }
  const matching = requests.get(record.requestId);
  if (matching === undefined || matching.direction !== "toRuntime") {
    return [];
  }
  if (body.kind === "accepted" && matching.body.kind === "withdraw") {
    return [
      {
        kind: "input_withdrawn",
        requestId: record.requestId,
        inputId: matching.body.inputId,
        ...env,
      },
    ];
  }
  if (body.kind === "rejected") {
    const action = controlActionOf(matching.body);
    if (action !== null) {
      return [
        {
          kind: "control_rejected",
          requestId: record.requestId,
          action,
          code: body.code,
          reason: body.reason,
          ...env,
        },
      ];
    }
  }
  return [];
}

function sessionPlacementOf(session: AdapterSession): SessionPlacement | null {
  for (const record of session.records()) {
    if (
      record.sessionId === session.id &&
      record.agentPath.length === 0 &&
      record.kind === "response" &&
      record.body.kind === "opened"
    ) {
      return record.body.placement;
    }
  }
  return null;
}

interface ActivityWindow {
  readonly since: number;
  readonly lastEventAt: number;
}

function noteActivity(
  current: ActivityWindow | null,
  at: number,
): ActivityWindow {
  return {
    since: current?.since ?? at,
    lastEventAt: at,
  };
}

function nextToolInputPhase(
  phase: RunningPhase,
  callId: string,
  writing: boolean,
): RunningPhase {
  if (typeof phase !== "object" || phase.callId !== callId) {
    return phase;
  }
  return writing
    ? { tool: phase.tool, callId: phase.callId, writing: true }
    : { tool: phase.tool, callId: phase.callId };
}

function foldStatus(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<AgentStatus> {
  let seq = -1;
  let running = false;
  let sinceSeq = 0;
  let requestId: string | null = null;
  let inputId: string | null = null;
  let phase: RunningPhase = "waiting_model";
  let lastEventAt = 0;
  let lastTurnOutcome: TurnOutcome | null = null;
  let activity: ActivityWindow | null = null;
  let released = false;
  let abortAccepted = false;
  const pendingAbortIds = new Set<string>();

  for (const record of records) {
    seq = record.seq;
    if (released) {
      continue;
    }
    const isRoot =
      record.sessionId === sessionId && record.agentPath.length === 0;
    if (!isRoot) {
      if (running) {
        lastEventAt = record.receivedAt;
      }
      continue;
    }
    if (record.kind === "request") {
      if (record.direction === "toRuntime") {
        if (record.body.kind === "prompt" && !running) {
          running = true;
          sinceSeq = record.seq;
          requestId = record.id;
          inputId =
            record.body.inputId ??
            (record.body.carries?.length === 1
              ? (record.body.carries[0] ?? null)
              : null);
          phase = "waiting_model";
          lastEventAt = record.receivedAt;
          activity = null;
          abortAccepted = false;
          pendingAbortIds.clear();
        } else if (record.body.kind === "abort" && running) {
          pendingAbortIds.add(record.id);
        } else if (record.body.kind === "dispose" && running) {
          abortAccepted = true;
        }
      }
      continue;
    }
    if (record.kind === "response") {
      if (
        record.body.kind === "accepted" &&
        pendingAbortIds.delete(record.requestId)
      ) {
        abortAccepted = true;
      } else if (record.body.kind === "rejected") {
        pendingAbortIds.delete(record.requestId);
        if (running && requestId === record.requestId) {
          running = false;
          requestId = null;
          inputId = null;
          abortAccepted = false;
          pendingAbortIds.clear();
        }
      } else if (record.body.kind === "released") {
        if (running) {
          lastTurnOutcome = abortAccepted
            ? { kind: "aborted" }
            : {
                kind: "failed",
                failure: "runtime_exited",
                reason: "session released",
              };
        }
        running = false;
        requestId = null;
        inputId = null;
        released = true;
      } else if (record.body.kind === "exited") {
        if (running) {
          lastTurnOutcome = abortAccepted
            ? { kind: "aborted" }
            : {
                kind: "failed",
                failure: "runtime_exited",
                reason: record.body.reason ?? "runtime exited",
              };
        }
        running = false;
        requestId = null;
        inputId = null;
        activity = null;
      }
      continue;
    }
    if (record.body.events.length === 0) {
      if (running) {
        lastEventAt = record.receivedAt;
      }
      continue;
    }
    for (const ev of record.body.events) {
      if (ev.kind === "turn_active") {
        if (!running) {
          running = true;
          sinceSeq = record.seq;
          requestId = null;
          inputId = ev.inputId ?? null;
          phase = "waiting_model";
          activity = null;
          abortAccepted = false;
          pendingAbortIds.clear();
        }
        lastEventAt = record.receivedAt;
      } else if (ev.kind === "reasoning") {
        if (running) {
          phase = "thinking";
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (ev.kind === "text_delta") {
        if (running) {
          phase = "responding";
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (ev.kind === "compaction_started") {
        if (running) {
          phase = "compacting";
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (ev.kind === "tool_call_started") {
        if (running) {
          phase = { tool: ev.tool, callId: ev.callId };
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (
        ev.kind === "tool_call_ended" ||
        ev.kind === "retry" ||
        ev.kind === "compaction_ended"
      ) {
        if (running) {
          phase = "waiting_model";
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (
        ev.kind === "tool_call_input_delta" ||
        ev.kind === "tool_call_input"
      ) {
        if (running) {
          phase = nextToolInputPhase(
            phase,
            ev.callId,
            ev.kind === "tool_call_input_delta",
          );
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (ev.kind === "tool_call_progress") {
        if (running) {
          lastEventAt = record.receivedAt;
        } else {
          activity = noteActivity(activity, record.receivedAt);
        }
      } else if (
        ev.kind === "task_started" ||
        ev.kind === "task_updated" ||
        ev.kind === "task_ended"
      ) {
        if (running) {
          lastEventAt = record.receivedAt;
        }
      } else if (ev.kind === "turn_ended") {
        running = false;
        requestId = null;
        inputId = null;
        abortAccepted = false;
        pendingAbortIds.clear();
        lastTurnOutcome = ev.outcome;
      }
    }
  }

  if (running) {
    return {
      seq,
      value: {
        kind: "running",
        sinceSeq,
        ...(requestId === null ? {} : { requestId }),
        ...(inputId === null ? {} : { inputId }),
        phase,
        lastEventAt,
      },
    };
  }
  return {
    seq,
    value: {
      kind: "idle",
      ...(lastTurnOutcome === null ? {} : { lastTurnOutcome }),
      ...(released ? { released: true as const } : {}),
      ...(activity === null ? {} : { activity }),
    },
  };
}

function foldLatestString(
  records: readonly RawEvent[],
  sessionId: string,
  pick: (record: Frame) => string | null | undefined,
): QueryResult<string | null> {
  let seq = -1;
  let value: string | null = null;
  for (const record of records) {
    seq = record.seq;
    if (
      record.kind === "frame" &&
      record.sessionId === sessionId &&
      record.agentPath.length === 0
    ) {
      const next = pick(record);
      if (next !== undefined) {
        value = next;
      }
    }
  }
  return { value, seq };
}

function foldUsage(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<SessionUsage> {
  let seq = -1;
  let total: TokenTotals | null = null;
  for (const record of records) {
    seq = record.seq;
    if (
      record.kind !== "frame" ||
      record.sessionId !== sessionId ||
      record.agentPath.length > 0
    ) {
      continue;
    }
    for (const ev of record.body.events) {
      if (ev.kind === "usage") {
        const next = ev.usage.total ?? ev.usage.tokens;
        if (next !== undefined) {
          total = next;
        }
      }
    }
  }
  return { value: { total }, seq };
}

function foldContextUsage(
  records: readonly RawEvent[],
  sessionId: string,
): QueryResult<{
  readonly tokens: number | null;
  readonly contextWindow: number | null;
  readonly percent: number | null;
} | null> {
  let seq = -1;
  let value: {
    readonly tokens: number | null;
    readonly contextWindow: number | null;
    readonly percent: number | null;
  } | null = null;
  for (const record of records) {
    seq = record.seq;
    if (
      record.kind !== "frame" ||
      record.sessionId !== sessionId ||
      record.agentPath.length > 0
    ) {
      continue;
    }
    for (const ev of record.body.events) {
      if (ev.kind === "usage" && ev.usage.context !== undefined) {
        value = ev.usage.context;
      }
    }
  }
  return { value, seq };
}

/** Seal an `AdapterSession` into the full `LocalSession` API face. */
export function sealSession(adapterSession: AdapterSession): LocalSession {
  const prompt = async (
    input: string,
    options?: PromptOptions,
  ): Promise<ControlOutcome> =>
    controlOutcomeOf(
      await adapterSession.prompt(input, { ...options, ...identify(options) }),
    );

  const adapterSteer = adapterSession.steer?.bind(adapterSession);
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
    controlOutcomeOf(await adapterSession.queue(input, identify(options)));

  const adapterWithdraw = adapterSession.withdraw?.bind(adapterSession);
  const withdraw =
    adapterWithdraw === undefined
      ? undefined
      : async (inputId: string): Promise<ControlOutcome> =>
          controlOutcomeOf(await adapterWithdraw(inputId));

  const adapterStopTask = adapterSession.stopTask?.bind(adapterSession);
  const stopTask =
    adapterStopTask === undefined
      ? undefined
      : async (taskId: string): Promise<ControlOutcome> =>
          controlOutcomeOf(await adapterStopTask(taskId));

  const adapterConfigure = adapterSession.configure?.bind(adapterSession);
  const configure =
    adapterConfigure === undefined
      ? undefined
      : async (
          configuration: Parameters<
            NonNullable<AdapterSession["configure"]>
          >[0],
        ): Promise<ControlOutcome> =>
          controlOutcomeOf(await adapterConfigure({ ...configuration }));

  const abort = async (): Promise<ControlOutcome> =>
    controlOutcomeOf(await adapterSession.abort());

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

  const nativeSessionFile =
    adapterSession.nativeSessionFile?.bind(adapterSession);
  const contextBreakdown =
    adapterSession.contextBreakdown?.bind(adapterSession);

  const sealed: LocalSession = {
    id: adapterSession.id,
    capabilities: adapterSession.capabilities,
    placement: sessionPlacementOf(adapterSession),
    prompt,
    ...(steer === undefined ? {} : { steer }),
    queue,
    ...(withdraw === undefined ? {} : { withdraw }),
    ...(stopTask === undefined ? {} : { stopTask }),
    ...(configure === undefined ? {} : { configure }),
    abort,
    rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe {
      return adapterSession.rawEvents(observer, cursor);
    },
    records(): readonly RawEvent[] {
      return adapterSession.records();
    },
    graph(): SessionGraph {
      return adapterSession.graph();
    },
    ...(nativeSessionFile === undefined ? {} : { nativeSessionFile }),
    ...(contextBreakdown === undefined ? {} : { contextBreakdown }),
    async dispose(): Promise<void> {
      await adapterSession.dispose();
    },
    events(observer: EventObserver, options: EventsOptions = {}): Unsubscribe {
      const requests = new Map<string, RequestRecord>();
      for (const past of adapterSession.records()) {
        if (past.kind === "request") {
          requests.set(past.id, past);
        }
      }
      return adapterSession.rawEvents((record) => {
        for (const event of projectRecord(record, requests)) {
          deliverEvent(observer, event);
        }
      }, options.cursor);
    },
    model(): QueryResult<string | null> {
      return foldLatestString(
        adapterSession.records(),
        adapterSession.id,
        (frame) => {
          let found: string | null = null;
          for (const ev of frame.body.events) {
            if (ev.kind === "model") {
              found = ev.model;
            }
          }
          return found ?? undefined;
        },
      );
    },
    effort(): QueryResult<string | null> {
      return foldLatestString(
        adapterSession.records(),
        adapterSession.id,
        (frame) => {
          let found: { readonly value: string | null } | null = null;
          for (const ev of frame.body.events) {
            if (ev.kind === "effort") {
              found = { value: ev.effort };
            }
          }
          return found === null ? undefined : found.value;
        },
      );
    },
    serviceTier(): QueryResult<string | null> {
      return foldLatestString(
        adapterSession.records(),
        adapterSession.id,
        (frame) => {
          let found: string | null = null;
          for (const ev of frame.body.events) {
            if (ev.kind === "service_tier") {
              found = ev.serviceTier;
            }
          }
          return found ?? undefined;
        },
      );
    },
    usage(): QueryResult<SessionUsage> {
      return foldUsage(adapterSession.records(), adapterSession.id);
    },
    contextUsage() {
      return foldContextUsage(adapterSession.records(), adapterSession.id);
    },
    status(): QueryResult<AgentStatus> {
      return foldStatus(adapterSession.records(), adapterSession.id);
    },
    steerOrQueue,
    async deliver(
      input: string,
      options: DeliverOptions = {},
    ): Promise<DeliverResult> {
      const when = options.when ?? "now";
      if (
        options.when === "interrupt" &&
        (!Number.isFinite(options.maxWaitMs) || options.maxWaitMs < 0)
      ) {
        throw new RangeError("interrupt maxWaitMs must be finite and >= 0");
      }
      const identified = identify({
        ...(options.inputId === undefined ? {} : { inputId: options.inputId }),
        ...(options.images === undefined ? {} : { images: options.images }),
        ...(options.origin === undefined ? {} : { origin: options.origin }),
      });

      const waitUntilIdle = async (): Promise<void> => {
        if (sealed.status().value.kind === "idle") {
          return;
        }
        await new Promise<void>((resolve) => {
          let done = false;
          let off: Unsubscribe | null = null;
          const check = (): void => {
            if (!done && sealed.status().value.kind === "idle") {
              done = true;
              off?.();
              resolve();
            }
          };
          off = sealed.rawEvents(() => {
            check();
          });
          check();
        });
      };

      const rejected = (outcome: ControlOutcome): DeliverResult =>
        outcome.kind === "rejected"
          ? {
              landed: "rejected",
              inputId: identified.inputId,
              code: outcome.code,
              reason: outcome.reason,
              ...(outcome.failure === undefined
                ? {}
                : { failure: outcome.failure }),
              result: outcome,
            }
          : {
              landed: "rejected",
              inputId: identified.inputId,
              code: "unsupported",
              reason: "accepted",
              result: outcome,
            };

      const maxAttempts = 4;
      let last: ControlOutcome | null = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (when === "when_idle") {
          await waitUntilIdle();
        }
        if (sealed.status().value.kind === "idle") {
          last = await prompt(input, identified);
          if (last.kind === "accepted") {
            return {
              landed: "prompted",
              inputId: identified.inputId,
              result: last,
            };
          }
          if (last.code !== "busy") {
            return rejected(last);
          }
        }
        if (when === "when_idle") {
          continue;
        }
        if (when === "interrupt" && steer === undefined) {
          const aborted = await abort();
          if (
            aborted.kind === "rejected" &&
            aborted.code !== "no_active_turn"
          ) {
            return rejected(aborted);
          }
          await waitUntilIdle();
          continue;
        }
        if (when !== "after_turn" && steer !== undefined) {
          const beforeStatus = sealed.status().value;
          const targetSince =
            beforeStatus.kind === "running" ? beforeStatus.sinceSeq : null;
          const steered = await steer(input, identified);
          if (steered.kind === "accepted") {
            return {
              landed: "steered",
              inputId: identified.inputId,
              result: steered,
            };
          }
          const afterStatus = sealed.status().value;
          const runningSince =
            afterStatus.kind === "running" ? afterStatus.sinceSeq : null;
          if (runningSince === null || runningSince !== targetSince) {
            continue;
          }
          if (
            steered.code !== "unsupported" &&
            steered.code !== "no_active_turn"
          ) {
            return rejected(steered);
          }
        }
        const queued = await queue(input, identified);
        return queued.kind === "accepted"
          ? { landed: "queued", inputId: identified.inputId, result: queued }
          : rejected(queued);
      }

      return last === null
        ? {
            landed: "rejected",
            inputId: identified.inputId,
            code: "busy",
            reason: "the session kept changing state; nothing was delivered",
          }
        : rejected(last);
    },
  };
  return sealed;
}

async function unsupportedInventory(): Promise<InventoryResult<never>> {
  await Promise.resolve();
  return {
    kind: "unsupported",
    code: "transport_unavailable",
    reason: "The selected runtime interface does not expose this inventory",
  };
}

export interface LocalRuntimePlacementOptions {
  readonly execution?: "process" | "in_process";
}

export type LocalRuntimeDefinition = Omit<
  LocalRuntime,
  | keyof RuntimeInventories
  | "brand"
  | "execution"
  | "placement"
  | "withPlacement"
> &
  Partial<RuntimeInventories> & {
    readonly brand?: RuntimeBrand;
  };

export type DefinedLocalRuntime<T> = Omit<
  T,
  | "session"
  | "execution"
  | "placement"
  | "withPlacement"
  | "sessionCapabilities"
> &
  LocalRuntime & {
    readonly sessionCapabilities: NonNullable<
      LocalRuntime["sessionCapabilities"]
    >;
  };

function mergeStaticCapabilities(
  statics: Pick<LocalRuntime, "refusedSessionOptions" | "manualCompaction">,
  declared: SessionCapabilityDeclaration,
): SessionCapabilityDeclaration {
  const refused = {
    ...statics.refusedSessionOptions,
    ...declared.refusedSessionOptions,
  };
  const manualCompaction =
    declared.manualCompaction ?? statics.manualCompaction;
  return {
    ...declared,
    ...(Object.keys(refused).length === 0
      ? {}
      : { refusedSessionOptions: refused }),
    ...(manualCompaction === undefined ? {} : { manualCompaction }),
  };
}

/** Define a local Yuki runtime with static capability merging and placement context. */
export function defineRuntime<const T extends LocalRuntimeDefinition>(
  runtime: T,
  options: LocalRuntimePlacementOptions = {},
): DefinedLocalRuntime<T> {
  const execution = options.execution ?? null;
  const placementFor = (requested: PlacementRequest): SessionPlacement => {
    if (execution === "in_process") {
      return "in_process";
    }
    return requested === "shared" ? "shared" : "isolated";
  };

  const create = (requested: PlacementRequest): DefinedLocalRuntime<T> => {
    const built: DefinedLocalRuntime<T> = {
      skills: unsupportedInventory,
      commands: unsupportedInventory,
      mcpServers: unsupportedInventory,
      tools: unsupportedInventory,
      ...runtime,
      brand: runtime.brand ?? { name: runtime.id, icon: null },
      placement: requested,
      execution,
      withPlacement: create,
      sessionCapabilities(
        this: LocalRuntime | undefined,
        installation: AvailableInstallation,
      ): SessionCapabilityDeclaration {
        return mergeStaticCapabilities(
          this ?? runtime,
          runtime.sessionCapabilities?.(installation) ?? {},
        );
      },
      async session(
        installation: AvailableInstallation,
        sessionOptions: SessionOptions,
        context?: SessionOpenContext,
      ): Promise<LocalSession> {
        const effectiveContext: SessionOpenContext = context ?? {
          requested,
          placement: placementFor(requested),
        };
        const opened = await runtime.session(
          installation,
          sessionOptions,
          effectiveContext,
        );
        return opened;
      },
    };
    return built;
  };
  return create("auto");
}

/** Local runtime registry rejecting duplicate ids at construction time. */
export function createRuntimeRegistry<T extends { readonly id: string }>(
  runtimes: readonly T[],
): {
  get(id: string): T | undefined;
  require(id: string): T;
  list(): readonly T[];
} {
  const indexed = new Map<string, T>();
  for (const runtime of runtimes) {
    if (indexed.has(runtime.id)) {
      throw new Error(`duplicate runtime id: ${runtime.id}`);
    }
    indexed.set(runtime.id, runtime);
  }
  return {
    get(id: string): T | undefined {
      return indexed.get(id);
    },
    require(id: string): T {
      const runtime = indexed.get(id);
      if (runtime === undefined) {
        throw new Error(`unknown runtime: ${id}`);
      }
      return runtime;
    },
    list(): readonly T[] {
      return [...indexed.values()];
    },
  };
}
