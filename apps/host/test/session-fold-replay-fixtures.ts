/*
 * Shared headless replay drivers and fake OAR Session harness for `session-fold-replay.test.ts`.
 * Never touches `~/.yuki` or external networks.
 */
import type {
  ControlOutcome,
  Event,
  EventBody,
  EventObserver,
  RawEvent,
  RawEventObserver,
  Session,
  SessionEdge,
} from "./world";
import type { TokenTotals } from "@yuki/runtimes";
import {
  type AgentMessage,
  type AssistantMessage,
  type RunBlock,
  type ToolResultMessage,
  type ViewMessageRow,
  runBlocks,
  streamDrawn,
} from "@yuki/client-contracts";
import { assert, expect } from "vitest";
import { replyOf } from "../src/conversations/reply";
import { type CommittedUsage, Fold, type RunEnd } from "../src/sessions/fold";
import { type SessionRecord, SessionStore } from "../src/sessions/store";
import type { ChargedBaseline, UsageDelta } from "../src/usage/counters";
import { PriceCatalog, parseModelsDevApi } from "../src/usage/pricing";
import { hostDatabase } from "./host-database";
import { projectRows } from "./project-rows";

export const BASE_TIME = Date.UTC(2026, 11, 20, 12, 0, 0);

export type ReplayStep =
  | { readonly kind: "user"; readonly text: string; readonly at?: number }
  | {
      readonly kind: "event";
      readonly label?: string;
      readonly body: EventBody;
      readonly sessionId?: string;
      readonly agentPath?: readonly string[];
      readonly spanId?: string;
      readonly seq?: number;
      readonly receivedAt?: number;
    }
  | {
      readonly kind: "child";
      readonly label?: string;
      readonly parent: string;
      readonly body: EventBody;
      readonly sessionId: string;
      readonly spanId?: string;
      readonly seq?: number;
      readonly receivedAt?: number;
    }
  | { readonly kind: "end"; readonly end: RunEnd };

export interface PreviewSummary {
  readonly open: boolean;
  readonly model: string | null;
  readonly content: AssistantMessage["content"] | null;
  readonly streamDrawn: boolean;
  readonly liveBlocks: readonly RunBlock[];
}

export interface StepSnapshot {
  readonly step: number;
  readonly label: string;
  readonly preview: PreviewSummary;
  readonly committedRoles: readonly AgentMessage["role"][];
  readonly committedCount: number;
  readonly requestCount: number;
  readonly extraUsageCount: number;
  readonly model: string;
}

export interface ReplayResult {
  readonly steps: readonly StepSnapshot[];
  readonly rows: readonly AgentMessage[];
  readonly requests: readonly UsageDelta[];
  readonly extraUsage: readonly CommittedUsage[];
  readonly chargedBaseline: ChargedBaseline | undefined;
  readonly charged: TokenTotals | undefined;
  readonly finalReply: ReturnType<typeof replyOf>;
  readonly finalBlocks: readonly RunBlock[];
  readonly fold: Fold;
}

export function makeEvent(
  body: EventBody,
  envelope: {
    sessionId: string;
    agentPath: readonly string[];
    seq: number;
    receivedAt: number;
    spanId?: string;
  },
): Event {
  return {
    ...body,
    sessionId: envelope.sessionId,
    agentPath: envelope.agentPath,
    seq: envelope.seq,
    receivedAt: envelope.receivedAt,
    ...(envelope.spanId === undefined ? {} : { spanId: envelope.spanId }),
  };
}

function toViewRows(rows: readonly AgentMessage[]): ViewMessageRow[] {
  return rows.map((message, index) => ({
    entryId: `e-${index + 1}`,
    seq: index + 1,
    at: message.timestamp,
    message,
  }));
}

export function runReplay(
  steps: readonly ReplayStep[],
  options: {
    runtime?: string;
    model?: string;
    sessionId?: string;
    charged?: TokenTotals | ChargedBaseline;
    unknownBefore?: boolean;
  } = {},
): ReplayResult {
  const runtime = options.runtime ?? "claude";
  const model = options.model ?? "claude-opus-5";
  const defaultSessionId = options.sessionId ?? "native-root-1";
  const fold = new Fold(
    runtime,
    model,
    options.charged,
    options.unknownBefore ?? false,
  );
  const rows: AgentMessage[] = [];
  const requests: UsageDelta[] = [];
  const extraUsage: CommittedUsage[] = [];
  const snapshots: StepSnapshot[] = [];
  let seq = 0;

  for (const [index, step] of steps.entries()) {
    let label = "";
    if (step.kind === "user") {
      label = "user";
      fold.user(step.text, step.at);
    } else if (step.kind === "end") {
      label = `end:${step.end.status}`;
      fold.end(step.end);
    } else if (step.kind === "child") {
      seq += 1;
      label = step.label ?? `child:${step.body.kind}`;
      const event = makeEvent(step.body, {
        sessionId: step.sessionId,
        agentPath: [],
        seq: step.seq ?? seq,
        receivedAt: step.receivedAt ?? BASE_TIME + seq * 10,
        ...(step.spanId === undefined ? {} : { spanId: step.spanId }),
      });
      fold.child(event, step.parent);
    } else {
      seq += 1;
      label = step.label ?? step.body.kind;
      const event = makeEvent(step.body, {
        sessionId: step.sessionId ?? defaultSessionId,
        agentPath: step.agentPath ?? [],
        seq: step.seq ?? seq,
        receivedAt: step.receivedAt ?? BASE_TIME + seq * 10,
        ...(step.spanId === undefined ? {} : { spanId: step.spanId }),
      });
      fold.see(event);
    }

    const committedNow = fold.take();
    const requestsNow = fold.takeRequests();
    const extraNow = fold.takeExtraUsage();
    rows.push(...committedNow);
    requests.push(...requestsNow);
    extraUsage.push(...extraNow);

    const streaming = fold.streaming();
    const viewRows = toViewRows(rows);
    const drawn = streamDrawn(viewRows, streaming);
    if (streaming !== undefined) {
      expect(drawn, `step ${index} (${label}) streaming timestamp`).toBe(true);
    }

    snapshots.push({
      step: index,
      label,
      preview: {
        open: streaming !== undefined,
        model: streaming?.model ?? null,
        content: streaming === undefined ? null : streaming.content,
        streamDrawn: drawn,
        liveBlocks: runBlocks(viewRows, streaming, 0),
      },
      committedRoles: committedNow.map((row) => row.role),
      committedCount: committedNow.length,
      requestCount: requestsNow.length,
      extraUsageCount: extraNow.length,
      model: fold.model,
    });
  }

  const finalViewRows = toViewRows(rows);
  return {
    steps: snapshots,
    rows,
    requests,
    extraUsage,
    chargedBaseline:
      fold.chargedBaseline === undefined
        ? undefined
        : structuredClone(fold.chargedBaseline),
    charged: fold.charged === undefined ? undefined : { ...fold.charged },
    finalReply: replyOf(rows),
    finalBlocks: runBlocks(finalViewRows, undefined, 0),
    fold,
  };
}

export function isAssistant(
  row: AgentMessage | undefined,
): row is AssistantMessage {
  return row?.role === "assistant";
}

export function isToolResult(
  row: AgentMessage | undefined,
): row is ToolResultMessage {
  return row?.role === "toolResult";
}

export function stripTimestamps(rows: readonly AgentMessage[]): unknown[] {
  return rows.map((row) => {
    const { timestamp: _ts, ...rest } = row;
    return rest;
  });
}

function controlRequestBody(
  action: "prompt" | "steer" | "queue" | "abort",
  input: string,
):
  | { readonly kind: "abort" }
  | { readonly kind: "prompt"; readonly input: string }
  | { readonly kind: "steer"; readonly input: string }
  | { readonly kind: "queue"; readonly input: string } {
  if (action === "abort") {
    return { kind: "abort" };
  }
  if (action === "prompt") {
    return { kind: "prompt", input };
  }
  if (action === "steer") {
    return { kind: "steer", input };
  }
  return { kind: "queue", input };
}

function acceptedOutcome(
  sessionId: string,
  seq: number,
  requestId: string,
  action: "prompt" | "steer" | "queue" | "abort",
  input = "",
): ControlOutcome {
  const envelope = {
    sessionId,
    agentPath: [] as const,
    seq,
    receivedAt: BASE_TIME + seq,
  };
  return {
    kind: "accepted",
    seq,
    requestId,
    request: {
      ...envelope,
      kind: "request",
      id: requestId,
      direction: "toRuntime",
      body: controlRequestBody(action, input),
    },
    response: {
      ...envelope,
      kind: "response",
      requestId,
      body: { kind: "accepted" },
    },
  };
}

export interface FakeSessionController {
  readonly session: Session;
  emit(
    body: EventBody,
    opts?: {
      sessionId?: string;
      agentPath?: readonly string[];
      spanId?: string;
      seq?: number;
      receivedAt?: number;
    },
  ): Event;
  addEdge(parent: string, child: string): void;
  setAbortBehavior(behavior: "accepted" | "no_active_turn"): void;
}

export function createFakeSession(
  sessionId = "native-live-1",
): FakeSessionController {
  const retained: Event[] = [];
  const observers = new Set<EventObserver>();
  const rawObservers = new Set<RawEventObserver>();
  const edges: SessionEdge[] = [];
  let nextSeq = 0;
  let reqCounter = 0;
  let abortBehavior: "accepted" | "no_active_turn" = "accepted";

  const emit = (
    body: EventBody,
    opts: {
      sessionId?: string;
      agentPath?: readonly string[];
      spanId?: string;
      seq?: number;
      receivedAt?: number;
    } = {},
  ): Event => {
    const seq = opts.seq ?? ++nextSeq;
    if (seq > nextSeq) {
      nextSeq = seq;
    }
    const event = makeEvent(body, {
      sessionId: opts.sessionId ?? sessionId,
      agentPath: opts.agentPath ?? [],
      seq,
      receivedAt: opts.receivedAt ?? BASE_TIME + seq * 10,
      ...(opts.spanId === undefined ? {} : { spanId: opts.spanId }),
    });
    retained.push(event);
    for (const observer of observers) {
      observer(event);
    }
    return event;
  };

  const session: Session = {
    id: sessionId,
    placement: null,
    capabilities: {
      queue: { durable: false },
      attribution: "attributed",
      images: true,
    },
    prompt: async (input) =>
      acceptedOutcome(
        sessionId,
        ++nextSeq,
        `req-${++reqCounter}`,
        "prompt",
        input,
      ),
    steer: async (input) =>
      acceptedOutcome(
        sessionId,
        ++nextSeq,
        `req-${++reqCounter}`,
        "steer",
        input,
      ),
    queue: async (input) =>
      acceptedOutcome(
        sessionId,
        ++nextSeq,
        `req-${++reqCounter}`,
        "queue",
        input,
      ),
    abort: async () => {
      const seq = ++nextSeq;
      const requestId = `req-${++reqCounter}`;
      if (abortBehavior === "no_active_turn") {
        const envelope = {
          sessionId,
          agentPath: [] as const,
          seq,
          receivedAt: BASE_TIME + seq,
        };
        return {
          kind: "rejected",
          seq,
          requestId,
          code: "no_active_turn",
          reason: "no active turn",
          request: {
            ...envelope,
            kind: "request",
            id: requestId,
            direction: "toRuntime",
            body: { kind: "abort" },
          },
          response: {
            ...envelope,
            kind: "response",
            requestId,
            body: {
              kind: "rejected",
              code: "no_active_turn",
              reason: "no active turn",
            },
          },
        };
      }
      return acceptedOutcome(sessionId, seq, requestId, "abort");
    },
    events: (observer, options) => {
      const afterSeq = options?.cursor?.afterSeq;
      if (afterSeq !== undefined) {
        for (const past of retained) {
          if (past.seq > afterSeq) {
            observer(past);
          }
        }
      }
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    rawEvents: (observer: RawEventObserver) => {
      rawObservers.add(observer);
      return () => {
        rawObservers.delete(observer);
      };
    },
    records: (): readonly RawEvent[] => [],
    graph: () => ({
      nodes: [{ id: sessionId }, ...edges.map((edge) => ({ id: edge.child }))],
      edges: [...edges],
    }),
    dispose: async () => undefined,
    model: () => ({ value: null, seq: nextSeq }),
    effort: () => ({ value: null, seq: nextSeq }),
    serviceTier: () => ({ value: null, seq: nextSeq }),
    usage: () => ({ value: { total: null }, seq: nextSeq }),
    contextUsage: () => ({ value: null, seq: nextSeq }),
    status: () => ({ value: { kind: "idle" }, seq: nextSeq }),
    steerOrQueue: async (input) => {
      const result = acceptedOutcome(
        sessionId,
        ++nextSeq,
        `req-${++reqCounter}`,
        "steer",
        input,
      );
      return { landed: "steered", result };
    },
    deliver: async (input, options) => {
      const result = acceptedOutcome(
        sessionId,
        ++nextSeq,
        `req-${++reqCounter}`,
        "prompt",
        input,
      );
      return {
        landed: "prompted",
        inputId: options?.inputId ?? result.requestId,
        result,
      };
    },
  };

  return {
    session,
    emit,
    addEdge: (parent, child) => {
      edges.push({ parent, child, via: "tool_call" });
    },
    setAbortBehavior: (behavior) => {
      abortBehavior = behavior;
    },
  };
}

function testPricing(): PriceCatalog {
  return new PriceCatalog({
    catalog: parseModelsDevApi({
      anthropic: {
        models: {
          "claude-opus-5": {
            id: "claude-opus-5",
            cost: {
              input: 5,
              output: 25,
              cache_read: 0.5,
              cache_write: 6.25,
            },
          },
        },
      },
      openai: {
        models: {
          "gpt-5": {
            id: "gpt-5",
            cost: {
              input: 2,
              output: 10,
              cache_read: 0.2,
              cache_write: 2,
            },
          },
          "gpt-5-mini": {
            id: "gpt-5-mini",
            cost: {
              input: 0.5,
              output: 2,
              cache_read: 0.05,
              cache_write: 0.5,
            },
          },
        },
      },
    }),
  });
}

export function openReplayStore() {
  const database = hostDatabase("yuki-fold-replay-");
  const { db, store } = database.open();
  const pricing = testPricing();
  const sessions = new SessionStore(store, () => BASE_TIME, pricing, undefined);
  store.run(
    "INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', ?)",
    BASE_TIME,
  );
  store.run(
    "INSERT INTO agent (id, name, runtime, model, created_at, updated_at) VALUES ('agent-1', 'Ada', 'claude', 'claude:claude-opus-5', ?, ?)",
    BASE_TIME,
    BASE_TIME,
  );
  projectRows(db, {
    id: "proj-1",
    machineId: "m1",
    path: database.dir,
    name: "p1",
    at: BASE_TIME,
  });
  store.run(
    "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('conv-chat', 'proj-1', 'group', 'Chat', ?, ?)",
    BASE_TIME,
    BASE_TIME,
  );
  store.run(
    "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('conv-topic-b', 'proj-1', 'group', 'Topic B', ?, ?)",
    BASE_TIME,
    BASE_TIME,
  );
  store.run(
    "INSERT INTO task (id, project_id, number, title, status, created_at, updated_at) VALUES ('task-1', 'proj-1', 1, 'Task 1', 'in_progress', ?, ?)",
    BASE_TIME,
    BASE_TIME,
  );
  store.run(
    "INSERT INTO conversation (id, scope, project_id, task_id, kind, name, created_at, updated_at) VALUES ('conv-task', 'task', 'proj-1', 'task-1', 'group', 'Task 1', ?, ?)",
    BASE_TIME,
    BASE_TIME,
  );
  return { database, db, store, sessions };
}

export function insertReplaySession(
  sessions: SessionStore,
  overrides: Partial<SessionRecord> & { id: string },
): SessionRecord {
  const record: SessionRecord = {
    agentId: "agent-1",
    conversationId: "conv-chat",
    projectId: "proj-1",
    taskId: null,
    purpose: "chat",
    runtime: "claude",
    nativeId: "native-live-1",
    cwd: "/tmp/work",
    model: "claude-opus-5",
    retired: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    lastSeq: 0,
    context: null,
    remoteSeq: null,
    chargedUsage: null,
    usageSeq: null,
    ...overrides,
  };
  sessions.insert(record);
  const stored = sessions.get(record.id);
  assert.isDefined(
    stored,
    `Inserted replay session ${record.id} was not found`,
  );
  return stored;
}
