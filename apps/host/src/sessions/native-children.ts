import type { Event } from "@botiverse/oar";
import type {
  NativeChildCapability,
  NativeChildDetail,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
} from "@yuki/client-contracts";
import { redactJsonValue, sanitizeSecretText } from "../redact";
import type { Row, Store } from "../store";
import { clipTail } from "../text";

/** Maximum recent native children retained per parent session. */
export const MAX_NATIVE_CHILDREN = 24;

/** Maximum public steps retained per native child. */
export const MAX_CHILD_STEPS = 200;

/** Maximum character length of a single text step. */
export const MAX_STEP_TEXT_CHARS = 8_000;

/** Maximum serialized character length of a tool call's input. */
export const MAX_TOOL_INPUT_CHARS = 4_000;

/** Maximum character length of a single tool call's output. */
export const MAX_TOOL_OUTPUT_CHARS = 4_000;

/** Maximum serialized UTF-8 byte budget for a single native child's steps payload. */
export const MAX_CHILD_TOTAL_BYTES = 128 * 1024;

const MAX_PREVIEW_CHARS = 4_096;
const MAX_LAUNCH_SUMMARY_CHARS = 280;
const MAX_PENDING_TOOL_META = 64;

export interface NativeChildLimits {
  readonly maxChildren: number;
  readonly maxSteps: number;
  readonly maxStepTextChars: number;
  readonly maxToolInputChars: number;
  readonly maxToolOutputChars: number;
  readonly maxTotalBytes: number;
}

export const DEFAULT_NATIVE_CHILD_LIMITS: NativeChildLimits = {
  maxChildren: MAX_NATIVE_CHILDREN,
  maxSteps: MAX_CHILD_STEPS,
  maxStepTextChars: MAX_STEP_TEXT_CHARS,
  maxToolInputChars: MAX_TOOL_INPUT_CHARS,
  maxToolOutputChars: MAX_TOOL_OUTPUT_CHARS,
  maxTotalBytes: MAX_CHILD_TOTAL_BYTES,
};

export interface NativeChildChange {
  readonly childKey: string;
  readonly summaryChanged: boolean;
  readonly detailChanged: boolean;
  readonly structural: boolean;
}

export interface PersistedNativeChild {
  readonly childKey: string;
  readonly parentKey: string | null;
  readonly depth: number;
  readonly name: string;
  readonly status: NativeChildView["status"];
  readonly background?: boolean | undefined;
  readonly model?: string | undefined;
  readonly runtime?: string | undefined;
  readonly capability: NativeChildCapability;
  readonly noTerminalEvent: boolean;
  readonly summary?: string | undefined;
  readonly output?: string | undefined;
  readonly rounds: number;
  readonly stepCount: number;
  readonly seq: number;
  readonly sourceSeq: number;
  readonly truncated: boolean;
  readonly truncationReasons: NativeChildTruncationReason[];
  readonly steps: NativeChildStep[];
  readonly address: string;
  readonly callAddress?: string | undefined;
  readonly startedAt: number;
  readonly updatedAt: number;
}

interface Entry {
  task: NativeChildView;
  /** True once `task.name` came from an explicit title (never clobbered by transient progress). */
  explicitName: boolean;
  address: string;
  call?: string | undefined;
  message?: string | undefined;
  terminalOutput?: boolean | undefined;
  steps: NativeChildStep[];
  rounds: number;
  seq: number;
  sourceSeq: number;
  truncationReasons: Set<NativeChildTruncationReason>;
  approxBytes: number;
  startedAt: number;
  updatedAt: number;
  /** Raw accumulated input delta string for an in-flight tool call. */
  rawToolInputs: Map<string, string>;
}

const address = (session: string, path: readonly string[], suffix?: string) =>
  JSON.stringify([session, ...path, ...(suffix === undefined ? [] : [suffix])]);

function preview(text: string): string {
  return clipTail(text, MAX_PREVIEW_CHARS);
}

export function sanitizeText(text: string): string {
  return sanitizeSecretText(text);
}

function sanitizeJsonValue(value: unknown): unknown {
  return redactJsonValue(value, { maxDepth: 8, maxArrayLength: 64 });
}

function sanitizeToolInput(
  raw: string | undefined,
  maxChars: number,
): { value: unknown; truncated: boolean } | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const cleaned = sanitizeJsonValue(parsed);
    const serialized = JSON.stringify(cleaned);
    if (serialized.length <= maxChars) {
      return { value: cleaned, truncated: false };
    }
    return {
      value: {
        input: `${serialized.slice(0, maxChars - 1)}…`,
        truncated: true,
      },
      truncated: true,
    };
  } catch {
    const cleaned = sanitizeText(raw);
    if (cleaned.length <= maxChars) {
      return { value: cleaned, truncated: false };
    }
    return {
      value: `${cleaned.slice(0, maxChars - 1)}…`,
      truncated: true,
    };
  }
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function isTerminalStatus(status: NativeChildView["status"]): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

function capabilityForRuntime(runtime: string): {
  capability: NativeChildCapability;
  noTerminalEvent: boolean;
} {
  if (runtime === "vibe" || runtime === "antigravity") {
    return { capability: "summary_only", noTerminalEvent: true };
  }
  return { capability: "live_stream", noTerminalEvent: false };
}

function parseJsonObject(
  raw: string | undefined,
): Record<string, unknown> | null {
  if (raw === undefined || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

interface AntigravityPendingInvoke {
  readonly prompt?: string;
  readonly typeName?: string;
  readonly childSessionId?: string;
}

interface AntigravityPendingManage {
  readonly action?: string;
  readonly conversationIds?: readonly string[];
}

interface AntigravityListItem {
  readonly id?: string;
  readonly role?: string;
  readonly state?: string;
}

function parseAntigravityInvokeInput(
  raw: string | undefined,
): AntigravityPendingInvoke | undefined {
  const obj = parseJsonObject(raw);
  if (obj === null) return undefined;
  const prompt = trimmedString(obj.Prompt) ?? trimmedString(obj.prompt);
  const typeName =
    trimmedString(obj.TypeName) ??
    trimmedString(obj.typeName) ??
    trimmedString(obj.type);
  if (prompt === undefined && typeName === undefined) return undefined;
  return {
    ...(prompt === undefined ? {} : { prompt }),
    ...(typeName === undefined ? {} : { typeName }),
  };
}

function childIdOf(record: Record<string, unknown> | null): string | undefined {
  if (record === null) return undefined;
  return (
    trimmedString(record.conversationId) ??
    trimmedString(record.conversation_id) ??
    trimmedString(record.childSessionId) ??
    trimmedString(record.child_session_id)
  );
}

function extractAntigravityChildId(
  content:
    | readonly { readonly type: string; readonly text?: string }[]
    | undefined,
): string | undefined {
  for (const part of content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const match =
      /"(?:conversationId|conversation_id|childSessionId|child_session_id)"\s*:\s*"([^"\s]+)"/u.exec(
        part.text,
      );
    const id = trimmedString(match?.[1]);
    if (id !== undefined) return id;
  }
  return undefined;
}

function parseAntigravityManageInput(
  raw: string | undefined,
): AntigravityPendingManage | undefined {
  const obj = parseJsonObject(raw);
  if (obj === null) return undefined;
  const action = (
    trimmedString(obj.Action) ?? trimmedString(obj.action)
  )?.toLowerCase();
  const rawIds = obj.ConversationIds ?? obj.conversationIds;
  const conversationIds = Array.isArray(rawIds)
    ? [
        ...new Set(
          rawIds.flatMap((item) => {
            const id = trimmedString(item);
            return id === undefined ? [] : [id];
          }),
        ),
      ]
    : undefined;
  if (action === undefined && conversationIds === undefined) return undefined;
  return {
    ...(action === undefined ? {} : { action }),
    ...(conversationIds === undefined ? {} : { conversationIds }),
  };
}

/**
 * Parse Antigravity's `manage_subagents(Action="list")` JSON payload
 * (e.g. `You have N active subagent(s):\n[...]`). Non-JSON output is unknown (`null`).
 */
function parseAntigravitySubagentList(
  content:
    | readonly { readonly type: string; readonly text?: string }[]
    | undefined,
): { items: AntigravityListItem[]; empty: boolean } | null {
  const text = (content ?? [])
    .flatMap((part) =>
      part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n")
    .trim();
  if (text === "") return null;

  let parsed: unknown;
  const slices = [text];
  for (const [opener, closer] of [
    ["\n[", "]"],
    ["\n{", "}"],
  ] as const) {
    const start = text.indexOf(opener);
    const end = text.lastIndexOf(closer);
    if (start !== -1 && end > start + 1)
      slices.push(text.slice(start + 1, end + 1));
  }
  for (const slice of slices) {
    try {
      parsed = JSON.parse(slice);
      break;
    } catch {
      // Try next JSON slice.
    }
  }
  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === "object" &&
        Array.isArray((parsed as Record<string, unknown>).subagents)
      ? ((parsed as Record<string, unknown>).subagents as unknown[])
      : undefined;
  if (rawItems === undefined) return null;
  if (rawItems.length === 0) return { items: [], empty: true };
  const items: AntigravityListItem[] = [];
  for (const raw of rawItems) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const id = childIdOf(rec);
    const role = trimmedString(rec.role) ?? trimmedString(rec.Role);
    const state = trimmedString(rec.state) ?? trimmedString(rec.status);
    if (id !== undefined || role !== undefined || state !== undefined) {
      items.push({
        ...(id === undefined ? {} : { id }),
        ...(role === undefined ? {} : { role }),
        ...(state === undefined ? {} : { state }),
      });
    }
  }
  return items.length === 0 ? null : { items, empty: false };
}

const ANTIGRAVITY_TERMINAL_STATES: Readonly<
  Record<string, "completed" | "failed" | "stopped">
> = {
  completed: "completed",
  done: "completed",
  finished: "completed",
  idle: "completed",
  failed: "failed",
  error: "failed",
  stopped: "stopped",
  killed: "stopped",
  terminated: "stopped",
  cancelled: "stopped",
  canceled: "stopped",
  aborted: "stopped",
  unspecified: "stopped",
  unknown: "stopped",
};

function mapAntigravityListState(
  raw: string | undefined,
): "completed" | "failed" | "stopped" | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^(?:subagent_|agent_|cascade_|task_)?(?:state_|status_)/u, "");
  return ANTIGRAVITY_TERMINAL_STATES[normalized];
}

function formatAntigravitySummary(
  info: { prompt?: string; typeName?: string } | undefined,
  fallbackType: string | undefined,
  name: string,
): string | undefined {
  const rawType = info?.typeName ?? fallbackType;
  const cleanType = rawType ? sanitizeText(rawType).trim() : undefined;
  const rawPrompt = info?.prompt;
  let cleanPrompt: string | undefined;
  if (rawPrompt !== undefined) {
    const normalized = sanitizeText(rawPrompt).replace(/\s+/gu, " ").trim();
    if (normalized !== "") {
      cleanPrompt =
        normalized.length > MAX_LAUNCH_SUMMARY_CHARS
          ? `${normalized.slice(0, MAX_LAUNCH_SUMMARY_CHARS - 1)}…`
          : normalized;
    }
  }
  const typePrefix =
    cleanType !== undefined && cleanType !== "" && cleanType !== name
      ? cleanType
      : undefined;
  if (cleanPrompt !== undefined && cleanPrompt !== name) {
    return preview(
      typePrefix === undefined ? cleanPrompt : `[${typePrefix}] ${cleanPrompt}`,
    );
  }
  return typePrefix === undefined ? undefined : preview(typePrefix);
}

function parseReasons(raw: unknown): NativeChildTruncationReason[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is NativeChildTruncationReason =>
        item === "prefix_evicted" ||
        item === "session_gap" ||
        item === "step_limit" ||
        item === "size_limit",
    );
  } catch {
    return [];
  }
}

function parseSteps(raw: unknown): NativeChildStep[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as NativeChildStep[]) : [];
  } catch {
    return [];
  }
}

function viewFromRow(row: Row): NativeChildView {
  const reasons = parseReasons(row.truncation_reasons);
  const truncated = Number(row.truncated) === 1 || reasons.length > 0;
  return {
    id: String(row.child_key),
    name: String(row.name),
    status: row.status as NativeChildView["status"],
    ...(row.background === null || row.background === undefined
      ? {}
      : { background: Number(row.background) === 1 }),
    ...(typeof row.model === "string" && row.model !== ""
      ? { model: row.model }
      : {}),
    ...(typeof row.output === "string" && row.output !== ""
      ? { output: row.output }
      : {}),
    ...(typeof row.summary === "string" && row.summary !== ""
      ? { summary: row.summary }
      : {}),
    ...(typeof row.parent_key === "string" && row.parent_key !== ""
      ? { parentId: row.parent_key }
      : {}),
    depth: Number(row.depth ?? 0),
    capability:
      row.capability === "summary_only" ? "summary_only" : "live_stream",
    ...(Number(row.no_terminal_event) === 1 ? { noTerminalEvent: true } : {}),
    ...(typeof row.runtime === "string" && row.runtime !== ""
      ? { runtime: row.runtime }
      : {}),
    rounds: Math.max(1, Number(row.rounds ?? 1)),
    stepCount: Math.max(0, Number(row.step_count ?? 0)),
    ...(truncated ? { truncated: true } : {}),
    ...(reasons.length > 0 ? { truncationReasons: reasons } : {}),
    startedAt: Number(row.started_at),
    updatedAt: Number(row.updated_at),
  };
}

function persistedFromRow(row: Row): PersistedNativeChild {
  const view = viewFromRow(row);
  const steps = parseSteps(row.steps_json);
  const reasons = view.truncationReasons ?? [];
  return {
    childKey: view.id,
    parentKey: view.parentId ?? null,
    depth: view.depth ?? 0,
    name: view.name,
    status: view.status,
    ...(view.background === undefined ? {} : { background: view.background }),
    ...(view.model === undefined ? {} : { model: view.model }),
    ...(view.runtime === undefined ? {} : { runtime: view.runtime }),
    capability: view.capability ?? "live_stream",
    noTerminalEvent: view.noTerminalEvent === true,
    ...(view.summary === undefined ? {} : { summary: view.summary }),
    ...(view.output === undefined ? {} : { output: view.output }),
    rounds: view.rounds ?? 1,
    stepCount: steps.length,
    seq: Math.max(0, Number(row.seq ?? 0)),
    sourceSeq: Number(row.source_seq ?? -1),
    truncated: view.truncated === true,
    truncationReasons: reasons,
    steps,
    address: typeof row.address === "string" ? row.address : "",
    ...(typeof row.call_address === "string" && row.call_address !== ""
      ? { callAddress: row.call_address }
      : {}),
    startedAt: view.startedAt ?? 0,
    updatedAt: view.updatedAt ?? 0,
  };
}

/** Read lightweight summary rows without loading `steps_json`. */
export function loadNativeChildViews(
  store: Store,
  sessionId: string,
): NativeChildView[] {
  const rows = store.all<Row>(
    `SELECT child_key, parent_key, depth, name, status, background, model, runtime,
            capability, no_terminal_event, summary, output, rounds, step_count,
            truncated, truncation_reasons, started_at, updated_at
       FROM session_native_child
      WHERE session_id = ?
      ORDER BY started_at ASC, rowid ASC`,
    sessionId,
  );
  return rows.map(viewFromRow);
}

/** Load full persisted native child snapshots to hydrate a live session. */
export function loadNativeChildRecords(
  store: Store,
  sessionId: string,
): PersistedNativeChild[] {
  const rows = store.all<Row>(
    `SELECT child_key, parent_key, depth, name, status, background, model, runtime,
            capability, no_terminal_event, summary, output, rounds, step_count,
            seq, source_seq, truncated, truncation_reasons, steps_json,
            address, call_address, started_at, updated_at
       FROM session_native_child
      WHERE session_id = ?
      ORDER BY started_at ASC, rowid ASC`,
    sessionId,
  );
  return rows.map(persistedFromRow);
}

/** Load one persisted native child's bounded public steps from SQLite. */
export function loadNativeChildRecord(
  store: Store,
  sessionId: string,
  childKey: string,
): PersistedNativeChild | undefined {
  const row = store.get<Row>(
    `SELECT child_key, parent_key, depth, name, status, background, model, runtime,
            capability, no_terminal_event, summary, output, rounds, step_count,
            seq, source_seq, truncated, truncation_reasons, steps_json,
            address, call_address, started_at, updated_at
       FROM session_native_child
      WHERE session_id = ? AND child_key = ?`,
    sessionId,
    childKey,
  );
  return row === undefined ? undefined : persistedFromRow(row);
}

/** Persist one native child snapshot and keep total rows per session bounded. */
export function saveNativeChildRecord(
  store: Store,
  sessionId: string,
  record: PersistedNativeChild,
  maxChildren = MAX_NATIVE_CHILDREN,
): void {
  store.transaction(() => {
    store.run(
      `INSERT INTO session_native_child (
         session_id, child_key, parent_key, depth, name, status, background,
         model, runtime, capability, no_terminal_event, summary, output,
         rounds, step_count, seq, source_seq, truncated, truncation_reasons,
         steps_json, address, call_address, started_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, child_key) DO UPDATE SET
         parent_key = excluded.parent_key,
         depth = excluded.depth,
         name = excluded.name,
         status = excluded.status,
         background = excluded.background,
         model = excluded.model,
         runtime = excluded.runtime,
         capability = excluded.capability,
         no_terminal_event = excluded.no_terminal_event,
         summary = excluded.summary,
         output = excluded.output,
         rounds = excluded.rounds,
         step_count = excluded.step_count,
         seq = excluded.seq,
         source_seq = excluded.source_seq,
         truncated = excluded.truncated,
         truncation_reasons = excluded.truncation_reasons,
         steps_json = excluded.steps_json,
         address = excluded.address,
         call_address = excluded.call_address,
         started_at = excluded.started_at,
         updated_at = excluded.updated_at`,
      sessionId,
      record.childKey,
      record.parentKey,
      record.depth,
      record.name,
      record.status,
      record.background === undefined ? null : record.background ? 1 : 0,
      record.model ?? null,
      record.runtime ?? null,
      record.capability,
      record.noTerminalEvent ? 1 : 0,
      record.summary ?? null,
      record.output ?? null,
      record.rounds,
      record.stepCount,
      record.seq,
      record.sourceSeq,
      record.truncated ? 1 : 0,
      JSON.stringify(record.truncationReasons),
      JSON.stringify(record.steps),
      record.address,
      record.callAddress ?? null,
      record.startedAt,
      record.updatedAt,
    );
    const excess = store.all<{ child_key: string }>(
      `SELECT child_key
         FROM session_native_child
        WHERE session_id = ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT -1 OFFSET ?`,
      sessionId,
      maxChildren,
    );
    for (const row of excess) {
      store.run(
        "DELETE FROM session_native_child WHERE session_id = ? AND child_key = ?",
        sessionId,
        row.child_key,
      );
    }
  });
}

/**
 * Settle persisted non-terminal native children in SQLite for sessions without a live process.
 * Reuses `NativeChildren.settleActive` and `saveNativeChildRecord` as the single source of truth
 * for step budgets, truncation reasons, and schema persistence.
 */
export function settlePersistedNativeChildren(
  store: Store,
  sessionId: string,
  status: "completed" | "stopped",
  options: {
    readonly scope: "no_terminal_event" | "all";
    readonly at: number;
    readonly limits?: Partial<NativeChildLimits> | undefined;
  },
): string[] {
  const whereExtra =
    options.scope === "no_terminal_event" ? " AND no_terminal_event = 1" : "";
  const rows = store.all<Row>(
    `SELECT child_key, parent_key, depth, name, status, background, model, runtime,
            capability, no_terminal_event, summary, output, rounds, step_count,
            seq, source_seq, truncated, truncation_reasons, steps_json,
            address, call_address, started_at, updated_at
       FROM session_native_child
      WHERE session_id = ?
        AND status NOT IN ('completed', 'failed', 'stopped')${whereExtra}
      ORDER BY started_at ASC, rowid ASC`,
    sessionId,
  );
  if (rows.length === 0) return [];
  const maxChildren = Math.max(MAX_NATIVE_CHILDREN, rows.length);
  const tracker = new NativeChildren("", {
    reattaching: true,
    limits: { ...options.limits, maxChildren },
  });
  tracker.hydrate(rows.map(persistedFromRow));
  const changes = tracker.settleActive(status, {
    scope: options.scope,
    at: options.at,
  });
  if (changes.length === 0) return [];
  store.transaction(() => {
    for (const change of changes) {
      const record = tracker.persisted(change.childKey);
      if (record !== undefined) {
        saveNativeChildRecord(store, sessionId, record, maxChildren);
      }
    }
  });
  return changes.map((change) => change.childKey);
}

/** Build a `NativeChildDetail` from a persisted record when no live session is open. */
export function detailFromPersisted(
  sessionId: string,
  record: PersistedNativeChild,
  streamTarget: string,
  live: boolean,
  afterSeq?: number,
): NativeChildDetail {
  const child: NativeChildView = {
    id: record.childKey,
    name: record.name,
    status: record.status,
    ...(record.background === undefined
      ? {}
      : { background: record.background }),
    ...(record.model === undefined ? {} : { model: record.model }),
    ...(record.output === undefined ? {} : { output: record.output }),
    ...(record.summary === undefined ? {} : { summary: record.summary }),
    ...(record.parentKey === null ? {} : { parentId: record.parentKey }),
    depth: record.depth,
    capability: record.capability,
    ...(record.noTerminalEvent ? { noTerminalEvent: true } : {}),
    ...(record.runtime === undefined ? {} : { runtime: record.runtime }),
    rounds: record.rounds,
    stepCount: record.steps.length,
    ...(record.truncated ? { truncated: true } : {}),
    ...(record.truncationReasons.length > 0
      ? { truncationReasons: [...record.truncationReasons] }
      : {}),
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  };
  const steps =
    afterSeq === undefined
      ? record.steps.map((step) => ({ ...step }))
      : record.steps
          .filter((step) => step.seq > afterSeq)
          .map((step) => ({ ...step }));
  return {
    sessionId,
    childKey: record.childKey,
    child,
    seq: record.seq,
    live,
    steps,
    truncated: record.truncated,
    truncationReasons: [...record.truncationReasons],
    streamTarget,
  };
}

/** Split steps into immutable committed prefix and active streaming tail for compact wire patches. */
export function splitNativeChildSteps(
  steps: readonly NativeChildStep[],
  live: boolean,
  status: NativeChildView["status"],
): { committed: NativeChildStep[]; tail: NativeChildStep[] } {
  if (!live || status !== "running" || steps.length === 0) {
    return { committed: [...steps], tail: [] };
  }
  let splitAt = steps.length;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.kind === "tool" && step.status === "running") {
      splitAt = i;
      break;
    }
  }
  if (splitAt === steps.length && steps[steps.length - 1]?.kind === "text") {
    splitAt = steps.length - 1;
  }
  return {
    committed: steps.slice(0, splitAt),
    tail: steps.slice(splitAt),
  };
}

/**
 * The most recent native agent tasks remain observable between parent turns,
 * across multi-round Codex reopens, and across idle release / restart via SQLite.
 * Match exact paths or explicitly declared child session ids. Never infer a
 * child from assistant prose or treat a foreign thread as the root.
 */
export class NativeChildren {
  readonly #entries = new Map<string, Entry>();
  readonly #pendingInvoke = new Map<string, AntigravityPendingInvoke>();
  readonly #pendingManage = new Map<string, AntigravityPendingManage>();
  readonly #runtime: string;
  readonly #limits: NativeChildLimits;
  readonly #reattaching: boolean;
  readonly #replayFromSeq: number;

  constructor(
    runtime = "",
    options: {
      limits?: Partial<NativeChildLimits> | undefined;
      reattaching?: boolean | undefined;
      replayFromSeq?: number | undefined;
    } = {},
  ) {
    this.#runtime = runtime;
    this.#limits = { ...DEFAULT_NATIVE_CHILD_LIMITS, ...options.limits };
    this.#reattaching = options.reattaching === true;
    this.#replayFromSeq = options.replayFromSeq ?? 0;
  }

  /** Hydrate persisted children from SQLite before observing new or replayed events. */
  hydrate(records: readonly PersistedNativeChild[]): void {
    for (const rec of records) {
      const reasons = new Set<NativeChildTruncationReason>(
        rec.truncationReasons,
      );
      const task: NativeChildView = {
        id: rec.childKey,
        name: rec.name,
        status: rec.status,
        ...(rec.background === undefined ? {} : { background: rec.background }),
        ...(rec.model === undefined ? {} : { model: rec.model }),
        ...(rec.output === undefined ? {} : { output: rec.output }),
        ...(rec.summary === undefined ? {} : { summary: rec.summary }),
        ...(rec.parentKey === null ? {} : { parentId: rec.parentKey }),
        depth: rec.depth,
        capability: rec.capability,
        ...(rec.noTerminalEvent ? { noTerminalEvent: true } : {}),
        ...(rec.runtime === undefined ? {} : { runtime: rec.runtime }),
        rounds: rec.rounds,
        stepCount: rec.steps.length,
        ...(rec.truncated || reasons.size > 0 ? { truncated: true } : {}),
        ...(reasons.size > 0 ? { truncationReasons: [...reasons] } : {}),
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
      };
      this.#entries.set(rec.childKey, {
        task,
        explicitName: true,
        address: rec.address,
        call: rec.callAddress,
        steps: rec.steps.map((step) => ({ ...step })),
        rounds: rec.rounds,
        seq: rec.seq,
        // Only preserve sourceSeq for replay deduplication when reattaching to the
        // exact same remote stream; a fresh local CLI launch starts OAR seq at 0.
        sourceSeq: this.#reattaching ? rec.sourceSeq : -1,
        truncationReasons: reasons,
        approxBytes: utf8Bytes(rec.steps),
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
        rawToolInputs: new Map(),
      });
    }
    while (this.#entries.size > this.#limits.maxChildren) {
      this.#entries.delete(this.#entries.keys().next().value!);
    }
  }

  view(): NativeChildView[] {
    return Array.from(this.#entries.values(), (entry) => this.#viewOf(entry));
  }

  has(childKey: string): boolean {
    return this.#entries.has(childKey);
  }

  persisted(childKey: string): PersistedNativeChild | undefined {
    const entry = this.#entries.get(childKey);
    if (entry === undefined) return undefined;
    return this.#toPersisted(entry);
  }

  allPersisted(): PersistedNativeChild[] {
    return Array.from(this.#entries.values(), (entry) =>
      this.#toPersisted(entry),
    );
  }

  detail(
    sessionId: string,
    childKey: string,
    streamTarget: string,
    live: boolean,
    afterSeq?: number,
  ): NativeChildDetail | undefined {
    const entry = this.#entries.get(childKey);
    if (entry === undefined) return undefined;
    const child = this.#viewOf(entry);
    const steps =
      afterSeq === undefined
        ? entry.steps.map((step) => ({ ...step }))
        : entry.steps
            .filter((step) => step.seq > afterSeq)
            .map((step) => ({ ...step }));
    return {
      sessionId,
      childKey,
      child,
      seq: entry.seq,
      live,
      steps,
      truncated: entry.truncationReasons.size > 0,
      truncationReasons: [...entry.truncationReasons],
      streamTarget,
    };
  }

  meta(
    sessionId: string,
    childKey: string,
    live: boolean,
  ): NativeChildDetailMeta | undefined {
    const entry = this.#entries.get(childKey);
    if (entry === undefined) return undefined;
    return {
      sessionId,
      childKey,
      child: this.#viewOf(entry),
      seq: entry.seq,
      live,
      truncated: entry.truncationReasons.size > 0,
      truncationReasons: [...entry.truncationReasons],
    };
  }

  /** Seed an active child whose start record fell out of the remote daemon's ring buffer. */
  seePrefix(event: Event, root: string): NativeChildChange | null {
    const existed =
      event.kind === "task_started"
        ? this.#entries.get(
            address(event.sessionId, event.agentPath, event.taskId),
          )
        : undefined;
    const change = this.observe(event, root, { fromPrefix: true });
    const entry =
      event.kind === "task_started"
        ? this.#entries.get(
            address(event.sessionId, event.agentPath, event.taskId),
          )
        : undefined;
    if (entry !== undefined) {
      // Mark prefix_evicted if we had not persisted continuously up to replayFromSeq - 1.
      const hadContinuousHistory =
        existed !== undefined &&
        this.#replayFromSeq > 0 &&
        existed.sourceSeq >= this.#replayFromSeq - 1;
      if (!hadContinuousHistory) {
        this.#addTruncation(entry, "prefix_evicted");
        return {
          childKey: entry.task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: true,
        };
      }
    }
    return change;
  }

  /** Mark children after a remote daemon `session.gap` notification. */
  markGap(): NativeChildChange[] {
    const changes: NativeChildChange[] = [];
    for (const entry of this.#entries.values()) {
      const added = this.#addTruncation(entry, "session_gap");
      if (added) {
        changes.push({
          childKey: entry.task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: true,
        });
      }
    }
    return changes;
  }

  /**
   * Settle active non-terminal children at a parent turn or process boundary.
   * - `scope: "no_terminal_event"` only settles runtimes that omit child completion events
   *   (e.g. Antigravity, Mistral Vibe), preserving genuine background subagents (Claude/Codex).
   * - `scope: "all"` settles every non-terminal child when the owning process has exited or closed.
   */
  settleActive(
    status: "completed" | "stopped",
    options: {
      readonly scope: "no_terminal_event" | "all";
      readonly at?: number | undefined;
    },
  ): NativeChildChange[] {
    const at = options.at ?? Date.now();
    const changes: NativeChildChange[] = [];
    for (const entry of this.#entries.values()) {
      if (isTerminalStatus(entry.task.status)) continue;
      if (
        options.scope === "no_terminal_event" &&
        entry.task.noTerminalEvent !== true
      ) {
        continue;
      }
      entry.updatedAt = Math.max(entry.updatedAt, at);
      entry.rawToolInputs.clear();
      entry.task.status = status;
      this.#appendStatus(entry, status, at);
      changes.push({
        childKey: entry.task.id,
        summaryChanged: true,
        detailChanged: true,
        structural: true,
      });
    }
    return changes;
  }

  see(event: Event, root: string): boolean {
    return this.observeAll(event, root).length > 0;
  }

  observe(
    event: Event,
    root: string,
    options: { fromPrefix?: boolean } = {},
  ): NativeChildChange | null {
    return this.observeAll(event, root, options)[0] ?? null;
  }

  observeAll(
    event: Event,
    root: string,
    options: { fromPrefix?: boolean } = {},
  ): NativeChildChange[] {
    const at = event.receivedAt || Date.now();
    if (event.kind === "task_started") {
      if (event.taskType !== "agent" || event.ambient) return [];
      const parentInfo = this.#resolveParent(event, root);
      if (parentInfo === null) return [];

      const id = address(event.sessionId, event.agentPath, event.taskId);
      const call = address(
        event.sessionId,
        event.agentPath,
        event.toolCallId ?? event.taskId,
      );
      const explicitDescription = event.description?.trim();
      const name = preview(
        sanitizeText(explicitDescription || event.nativeType || event.taskId),
      );
      const launchInfo =
        this.#runtime === "antigravity"
          ? this.#takePendingInvoke(call)
          : undefined;
      const effectiveChildSessionId =
        event.childSessionId ?? launchInfo?.childSessionId;
      const childAddress = effectiveChildSessionId
        ? address(effectiveChildSessionId, [])
        : call;
      const launchSummary =
        this.#runtime === "antigravity"
          ? formatAntigravitySummary(launchInfo, event.nativeType, name)
          : undefined;

      const existing = this.#entries.get(id);
      if (existing !== undefined) {
        if (
          !options.fromPrefix &&
          this.#reattaching &&
          event.seq <= existing.sourceSeq
        ) {
          return [];
        }
        existing.address = childAddress;
        if (event.toolCallId) existing.call = call;
        if (event.model) existing.task.model = event.model;
        if (event.background !== undefined)
          existing.task.background = event.background;
        if (explicitDescription) {
          existing.task.name = name;
          existing.explicitName = true;
        }
        if (existing.task.summary === undefined && launchSummary !== undefined)
          existing.task.summary = launchSummary;
        if (parentInfo.parentId !== undefined)
          existing.task.parentId = parentInfo.parentId;
        existing.task.depth = parentInfo.depth;

        if (!options.fromPrefix && isTerminalStatus(existing.task.status)) {
          // Reopened as a new round under the exact same childKey without clearing previous rounds.
          existing.rounds += 1;
          existing.task.rounds = existing.rounds;
          existing.task.status = "running";
          delete existing.task.summary;
          delete existing.task.output;
          if (launchSummary !== undefined)
            existing.task.summary = launchSummary;
          existing.message = undefined;
          existing.terminalOutput = false;
          this.#appendStatus(existing, "running", at, undefined, event.model);
        }
        if (!options.fromPrefix) {
          existing.sourceSeq = Math.max(existing.sourceSeq, event.seq);
        }
        existing.updatedAt = Math.max(existing.updatedAt, at);
        return [
          {
            childKey: id,
            summaryChanged: true,
            detailChanged: true,
            structural: true,
          },
        ];
      }

      const cap = capabilityForRuntime(this.#runtime);
      const entry: Entry = {
        task: {
          id,
          name,
          status: "running",
          ...(event.background === undefined
            ? {}
            : { background: event.background }),
          ...(event.model ? { model: event.model } : {}),
          ...(launchSummary === undefined ? {} : { summary: launchSummary }),
          ...(parentInfo.parentId === undefined
            ? {}
            : { parentId: parentInfo.parentId }),
          depth: parentInfo.depth,
          capability: cap.capability,
          ...(cap.noTerminalEvent ? { noTerminalEvent: true } : {}),
          ...(this.#runtime ? { runtime: this.#runtime } : {}),
          rounds: 1,
          stepCount: 0,
          startedAt: at,
          updatedAt: at,
        },
        explicitName: Boolean(explicitDescription),
        address: childAddress,
        call: event.toolCallId ? call : undefined,
        steps: [],
        rounds: 1,
        seq: 1,
        sourceSeq: options.fromPrefix ? -1 : event.seq,
        truncationReasons: new Set(),
        approxBytes: 2,
        startedAt: at,
        updatedAt: at,
        rawToolInputs: new Map(),
      };
      this.#entries.set(id, entry);
      if (this.#entries.size > this.#limits.maxChildren) {
        this.#entries.delete(this.#entries.keys().next().value!);
      }
      return [
        {
          childKey: id,
          summaryChanged: true,
          detailChanged: true,
          structural: true,
        },
      ];
    }

    if (
      this.#runtime === "antigravity" &&
      event.sessionId === root &&
      event.agentPath.length === 0 &&
      (event.kind === "tool_call_started" ||
        event.kind === "tool_call_input" ||
        event.kind === "tool_call_ended")
    ) {
      const manageChanges = this.#observeAntigravityParentTool(event, at);
      if (manageChanges.length > 0) return manageChanges;
    }

    if (!this.#entries.size) return [];

    if (event.kind === "task_ended" || event.kind === "task_updated") {
      const entry = this.#findTaskEntry(event);
      if (entry === undefined) return [];
      if (this.#reattaching && event.seq <= entry.sourceSeq) return [];
      this.#checkReplayGap(entry, event.seq);
      entry.sourceSeq = Math.max(entry.sourceSeq, event.seq);

      const task = entry.task;
      if (event.kind === "task_updated") {
        let reopened = false;
        if (event.status === "running" && isTerminalStatus(task.status)) {
          // Cross-round reopen: preserve all previous rounds' steps, advance round counter.
          reopened = true;
          entry.rounds += 1;
          task.rounds = entry.rounds;
          delete task.output;
          delete task.summary;
          entry.message = undefined;
          entry.terminalOutput = false;
        }
        const prevStatus = task.status;
        const statusChanged =
          event.status !== undefined && event.status !== prevStatus;
        if (event.status) task.status = event.status;
        const backgroundChanged =
          event.background !== undefined &&
          event.background !== task.background;
        if (event.background !== undefined) task.background = event.background;
        // Transient progress updates (e.g. Claude `system/task_progress` "Running ...")
        // must not overwrite the stable title established at `task_started`.
        const cleanDescription = event.description?.trim();
        let nameChanged = false;
        if (!entry.explicitName && cleanDescription) {
          task.name = preview(sanitizeText(cleanDescription));
          entry.explicitName = true;
          nameChanged = true;
        }
        const cleanError = event.error
          ? preview(sanitizeText(event.error))
          : undefined;
        if (cleanError !== undefined) task.summary = cleanError;
        if (
          !reopened &&
          !statusChanged &&
          !backgroundChanged &&
          !nameChanged &&
          cleanError === undefined
        ) {
          return [];
        }
        entry.updatedAt = Math.max(entry.updatedAt, at);
        if (reopened || statusChanged || cleanError !== undefined) {
          this.#appendStatus(entry, task.status, at, cleanError);
        } else {
          entry.seq += 1;
        }
      } else {
        const cleanSummary = event.summary
          ? preview(sanitizeText(event.summary))
          : undefined;
        // Avoid duplicating an identical terminal status transition (e.g. when both
        // `manage_subagents kill` tool_call_ended and OAR's `task_ended` fire together).
        if (
          task.status === event.status &&
          cleanSummary === undefined &&
          !event.output
        ) {
          return [];
        }
        entry.updatedAt = Math.max(entry.updatedAt, at);
        entry.rawToolInputs.clear();
        task.status = event.status;
        if (cleanSummary !== undefined) task.summary = cleanSummary;
        if (event.output) {
          const cleanOutput = sanitizeText(event.output);
          task.output = preview(cleanOutput);
          entry.terminalOutput = true;
          const lastText = this.#lastTextStepInRound(entry);
          if (lastText === undefined || lastText.text !== cleanOutput) {
            this.#appendTextStep(entry, cleanOutput, at, false);
          }
        }
        this.#appendStatus(entry, event.status, at, cleanSummary);
      }
      return [
        {
          childKey: task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: true,
        },
      ];
    }

    // Tool calls executed BY a native child (Claude agentPath or Codex child session).
    if (
      event.kind === "tool_call_started" ||
      event.kind === "tool_call_input" ||
      event.kind === "tool_call_input_delta" ||
      event.kind === "tool_call_ended"
    ) {
      const childEntry = this.#at(address(event.sessionId, event.agentPath));
      if (childEntry !== undefined) {
        if (this.#reattaching && event.seq <= childEntry.sourceSeq) return [];
        this.#checkReplayGap(childEntry, event.seq);
        childEntry.sourceSeq = Math.max(childEntry.sourceSeq, event.seq);
        childEntry.updatedAt = Math.max(childEntry.updatedAt, at);
        return [this.#applyChildToolEvent(childEntry, event, at)];
      }
      // Fallback: parent tool call ending carries output for a non-background child.
      if (event.kind === "tool_call_ended" && event.content) {
        const call = address(event.sessionId, event.agentPath, event.callId);
        for (const entry of this.#entries.values()) {
          if (entry.call !== call || entry.task.background || entry.task.output)
            continue;
          if (this.#reattaching && event.seq <= entry.sourceSeq) return [];
          const text = event.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          if (!text) return [];
          const clean = sanitizeText(text);
          entry.task.output = preview(clean);
          entry.sourceSeq = Math.max(entry.sourceSeq, event.seq);
          entry.updatedAt = Math.max(entry.updatedAt, at);
          if (this.#lastTextStepInRound(entry) === undefined) {
            this.#appendTextStep(entry, clean, at, false);
          } else {
            entry.seq += 1;
          }
          return [
            {
              childKey: entry.task.id,
              summaryChanged: true,
              detailChanged: true,
              structural: true,
            },
          ];
        }
      }
      return [];
    }

    if (event.kind !== "model" && event.kind !== "text_delta") return [];
    const entry = this.#at(address(event.sessionId, event.agentPath));
    if (entry === undefined) return [];
    if (this.#reattaching && event.seq <= entry.sourceSeq) return [];
    this.#checkReplayGap(entry, event.seq);
    entry.sourceSeq = Math.max(entry.sourceSeq, event.seq);
    entry.updatedAt = Math.max(entry.updatedAt, at);

    if (event.kind === "model") {
      entry.task.model = event.model;
      entry.seq += 1;
      return [
        {
          childKey: entry.task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: false,
        },
      ];
    }

    if (entry.terminalOutput || !event.text) return [];
    const cleanText = sanitizeText(event.text);
    const sameMessage = !event.messageId || event.messageId === entry.message;
    const previous = sameMessage ? (entry.task.output ?? "") : "";
    if (event.messageId) entry.message = event.messageId;
    entry.task.output = preview(previous + cleanText);
    this.#appendTextStep(entry, cleanText, at, sameMessage);
    return [
      {
        childKey: entry.task.id,
        summaryChanged: true,
        detailChanged: true,
        structural: false,
      },
    ];
  }

  #resolveParent(
    event: Extract<Event, { kind: "task_started" }>,
    root: string,
  ): { parentId: string | undefined; depth: number } | null {
    if (event.sessionId === root) {
      if (event.agentPath.length === 0) {
        return { parentId: undefined, depth: 0 };
      }
      const parent = this.#at(address(event.sessionId, event.agentPath));
      if (parent !== undefined) {
        return {
          parentId: parent.task.id,
          depth: (parent.task.depth ?? 0) + 1,
        };
      }
      return { parentId: undefined, depth: event.agentPath.length };
    }
    const parent =
      this.#at(address(event.sessionId, event.agentPath)) ??
      this.#at(address(event.sessionId, []));
    if (parent === undefined) return null;
    return {
      parentId: parent.task.id,
      depth: (parent.task.depth ?? 0) + 1,
    };
  }

  #rememberPendingInvoke(call: string, info: AntigravityPendingInvoke): void {
    const existing = this.#pendingInvoke.get(call);
    this.#pendingInvoke.delete(call);
    this.#pendingInvoke.set(call, { ...existing, ...info });
    while (this.#pendingInvoke.size > MAX_PENDING_TOOL_META) {
      this.#pendingInvoke.delete(this.#pendingInvoke.keys().next().value!);
    }
  }

  #takePendingInvoke(call: string): AntigravityPendingInvoke | undefined {
    const info = this.#pendingInvoke.get(call);
    if (info !== undefined) this.#pendingInvoke.delete(call);
    return info;
  }

  #rememberManage(call: string, info: AntigravityPendingManage): void {
    const existing = this.#pendingManage.get(call);
    this.#pendingManage.delete(call);
    this.#pendingManage.set(call, {
      ...(existing?.action === undefined ? {} : { action: existing.action }),
      ...(existing?.conversationIds === undefined
        ? {}
        : { conversationIds: existing.conversationIds }),
      ...info,
    });
    while (this.#pendingManage.size > MAX_PENDING_TOOL_META) {
      this.#pendingManage.delete(this.#pendingManage.keys().next().value!);
    }
  }

  #transitionEntry(
    entry: Entry,
    status: "completed" | "failed" | "stopped",
    eventSeq: number,
    at: number,
  ): NativeChildChange | null {
    if (isTerminalStatus(entry.task.status)) return null;
    if (this.#reattaching && eventSeq <= entry.sourceSeq) return null;
    this.#checkReplayGap(entry, eventSeq);
    entry.sourceSeq = Math.max(entry.sourceSeq, eventSeq);
    entry.updatedAt = Math.max(entry.updatedAt, at);
    entry.rawToolInputs.clear();
    entry.task.status = status;
    this.#appendStatus(entry, status, at);
    return {
      childKey: entry.task.id,
      summaryChanged: true,
      detailChanged: true,
      structural: true,
    };
  }

  #findEntryByChildId(
    sessionId: string,
    agentPath: readonly string[],
    id: string,
  ): Entry | undefined {
    const direct = this.#entries.get(address(sessionId, agentPath, id));
    if (direct !== undefined) return direct;
    const targetAddress = address(id, []);
    for (const entry of this.#entries.values()) {
      if (entry.address === targetAddress) return entry;
    }
    return undefined;
  }

  #observeAntigravityParentTool(
    event: Extract<
      Event,
      { kind: "tool_call_started" | "tool_call_input" | "tool_call_ended" }
    >,
    at: number,
  ): NativeChildChange[] {
    const call = address(event.sessionId, event.agentPath, event.callId);
    if (event.kind === "tool_call_started") {
      if (event.tool === "invoke_subagent") {
        const info = parseAntigravityInvokeInput(event.input);
        this.#rememberPendingInvoke(call, info ?? {});
      } else if (event.tool === "manage_subagents") {
        const info = parseAntigravityManageInput(event.input);
        this.#rememberManage(call, info ?? {});
      }
      return [];
    }
    if (event.kind === "tool_call_input") {
      if (this.#pendingInvoke.has(call)) {
        const info = parseAntigravityInvokeInput(event.input);
        if (info !== undefined) this.#rememberPendingInvoke(call, info);
      } else if (this.#pendingManage.has(call)) {
        const info = parseAntigravityManageInput(event.input);
        if (info !== undefined) this.#rememberManage(call, info);
      }
      return [];
    }
    if (this.#pendingInvoke.has(call)) {
      if (event.result === "failed") {
        this.#pendingInvoke.delete(call);
      } else {
        const childSessionId = extractAntigravityChildId(event.content);
        if (childSessionId !== undefined) {
          this.#rememberPendingInvoke(call, { childSessionId });
        }
      }
    } else if (event.result === "ok") {
      const childSessionId = extractAntigravityChildId(event.content);
      if (childSessionId !== undefined) {
        for (const entry of this.#entries.values()) {
          if (entry.call === call && entry.address === call) {
            entry.address = address(childSessionId, []);
            break;
          }
        }
      }
    }
    const manage = this.#pendingManage.get(call);
    if (manage !== undefined) {
      this.#pendingManage.delete(call);
      if (event.result !== "ok") return [];
      if (manage.action === "kill_all") {
        const changes: NativeChildChange[] = [];
        for (const entry of this.#entries.values()) {
          const change = this.#transitionEntry(entry, "stopped", event.seq, at);
          if (change !== null) changes.push(change);
        }
        return changes;
      }
      if (manage.action === "kill" && manage.conversationIds?.length) {
        const changes: NativeChildChange[] = [];
        const touched = new Set<string>();
        for (const id of manage.conversationIds) {
          const entry = this.#findEntryByChildId(
            event.sessionId,
            event.agentPath,
            id,
          );
          if (entry === undefined || touched.has(entry.task.id)) continue;
          touched.add(entry.task.id);
          const change = this.#transitionEntry(entry, "stopped", event.seq, at);
          if (change !== null) changes.push(change);
        }
        return changes;
      }
      if (manage.action === "list") {
        const parsed = parseAntigravitySubagentList(event.content);
        if (parsed === null) return [];
        const changes: NativeChildChange[] = [];
        const matchedKeys = new Set<string>();
        for (const item of parsed.items) {
          let entry =
            item.id === undefined
              ? undefined
              : this.#findEntryByChildId(
                  event.sessionId,
                  event.agentPath,
                  item.id,
                );
          if (entry === undefined && item.role !== undefined) {
            const opaqueMatches = [...this.#entries.values()].filter(
              (candidate) =>
                !matchedKeys.has(candidate.task.id) &&
                candidate.task.name === item.role &&
                candidate.call !== undefined &&
                candidate.address === candidate.call,
            );
            if (opaqueMatches.length === 1) {
              entry = opaqueMatches[0];
              if (entry !== undefined && item.id !== undefined) {
                entry.address = address(item.id, []);
              }
            }
          }
          if (entry === undefined) continue;
          matchedKeys.add(entry.task.id);
          const terminal = mapAntigravityListState(item.state);
          if (terminal !== undefined) {
            const change = this.#transitionEntry(
              entry,
              terminal,
              event.seq,
              at,
            );
            if (change !== null) changes.push(change);
          }
        }
        if (parsed.empty) {
          for (const entry of this.#entries.values()) {
            if ((entry.task.depth ?? 0) !== 0) continue;
            const change = this.#transitionEntry(
              entry,
              "stopped",
              event.seq,
              at,
            );
            if (change !== null) changes.push(change);
          }
        }
        return changes;
      }
    }
    return [];
  }

  #findTaskEntry(
    event: Extract<Event, { kind: "task_updated" | "task_ended" }>,
  ): Entry | undefined {
    const direct = this.#entries.get(
      address(event.sessionId, event.agentPath, event.taskId),
    );
    if (direct !== undefined) return direct;
    if (this.#runtime === "codex" || this.#runtime === "antigravity") {
      if (this.#runtime === "codex") {
        const byAddress = this.#at(address(event.sessionId, event.agentPath));
        if (byAddress !== undefined) return byAddress;
      }
      for (const entry of this.#entries.values()) {
        if (entry.address === address(event.taskId, [])) return entry;
      }
    }
    return undefined;
  }

  #checkReplayGap(entry: Entry, eventSeq: number): void {
    if (
      this.#reattaching &&
      this.#replayFromSeq > 0 &&
      entry.sourceSeq >= 0 &&
      entry.sourceSeq < this.#replayFromSeq - 1 &&
      eventSeq >= this.#replayFromSeq
    ) {
      this.#addTruncation(entry, "prefix_evicted");
    }
  }

  #addTruncation(entry: Entry, reason: NativeChildTruncationReason): boolean {
    if (entry.truncationReasons.has(reason)) return false;
    entry.truncationReasons.add(reason);
    entry.task.truncated = true;
    entry.task.truncationReasons = [...entry.truncationReasons];
    entry.seq += 1;
    return true;
  }

  #tryPushStep(entry: Entry, step: NativeChildStep): boolean {
    if (entry.steps.length >= this.#limits.maxSteps) {
      this.#addTruncation(entry, "step_limit");
      return false;
    }
    const cost = utf8Bytes(step) + 1;
    if (entry.approxBytes + cost > this.#limits.maxTotalBytes) {
      this.#addTruncation(entry, "size_limit");
      return false;
    }
    entry.steps.push(step);
    entry.approxBytes += cost;
    entry.task.stepCount = entry.steps.length;
    return true;
  }

  #appendStatus(
    entry: Entry,
    status: NativeChildView["status"],
    at: number,
    summary?: string,
    model?: string,
  ): void {
    entry.seq += 1;
    const step: Extract<NativeChildStep, { kind: "status" }> = {
      seq: entry.seq,
      round: entry.rounds,
      at,
      kind: "status",
      status,
      ...(summary ? { summary } : {}),
      ...(model ? { model } : {}),
    };
    this.#tryPushStep(entry, step);
  }

  #lastTextStepInRound(
    entry: Entry,
  ): Extract<NativeChildStep, { kind: "text" }> | undefined {
    const last = entry.steps[entry.steps.length - 1];
    if (last?.kind === "text" && last.round === entry.rounds) return last;
    return undefined;
  }

  #appendTextStep(
    entry: Entry,
    text: string,
    at: number,
    mergeWithLast: boolean,
  ): void {
    const last = mergeWithLast ? this.#lastTextStepInRound(entry) : undefined;
    if (last !== undefined) {
      const beforeBytes = utf8Bytes(last);
      const remainingChars = Math.max(
        0,
        this.#limits.maxStepTextChars - last.text.length,
      );
      const remainingBytes = Math.max(
        0,
        this.#limits.maxTotalBytes - entry.approxBytes,
      );
      if (remainingChars === 0 || remainingBytes <= 4) {
        const hitBudget = remainingBytes <= 4;
        if (!last.truncated) {
          last.truncated = true;
          entry.seq += 1;
          last.seq = entry.seq;
          const afterBytes = utf8Bytes(last);
          entry.approxBytes += Math.max(0, afterBytes - beforeBytes);
        }
        if (hitBudget) this.#addTruncation(entry, "size_limit");
        return;
      }
      let slice =
        text.length > remainingChars ? text.slice(0, remainingChars) : text;
      const clippedByStep = text.length > remainingChars;
      let clippedByBudget = false;
      while (
        slice.length > 0 &&
        Buffer.byteLength(slice, "utf8") > remainingBytes
      ) {
        slice = slice.slice(0, Math.floor(slice.length / 2));
        clippedByBudget = true;
      }
      const clipped = clippedByStep || clippedByBudget;
      if (slice.length > 0 || (clipped && !last.truncated)) {
        last.text += slice;
        if (clipped) last.truncated = true;
        entry.seq += 1;
        last.seq = entry.seq;
        const afterBytes = utf8Bytes(last);
        entry.approxBytes += Math.max(0, afterBytes - beforeBytes);
      }
      if (clippedByBudget) this.#addTruncation(entry, "size_limit");
      return;
    }

    let body = text;
    let clippedByStep = false;
    let clippedByBudget = false;
    if (body.length > this.#limits.maxStepTextChars) {
      body = body.slice(0, this.#limits.maxStepTextChars);
      clippedByStep = true;
    }
    const remainingBytes = Math.max(
      0,
      this.#limits.maxTotalBytes - entry.approxBytes - 96,
    );
    if (remainingBytes <= 0) {
      this.#addTruncation(entry, "size_limit");
      return;
    }
    while (
      body.length > 0 &&
      Buffer.byteLength(body, "utf8") > remainingBytes
    ) {
      body = body.slice(0, Math.floor(body.length / 2));
      clippedByBudget = true;
    }
    if (body.length === 0) {
      this.#addTruncation(entry, "size_limit");
      return;
    }
    const clipped = clippedByStep || clippedByBudget;
    entry.seq += 1;
    const step: Extract<NativeChildStep, { kind: "text" }> = {
      seq: entry.seq,
      round: entry.rounds,
      at,
      kind: "text",
      text: body,
      ...(clipped ? { truncated: true } : {}),
    };
    const pushed = this.#tryPushStep(entry, step);
    if (pushed && clippedByBudget) this.#addTruncation(entry, "size_limit");
  }

  #findToolStep(
    entry: Entry,
    callId: string,
  ): Extract<NativeChildStep, { kind: "tool" }> | undefined {
    for (let i = entry.steps.length - 1; i >= 0; i--) {
      const step = entry.steps[i]!;
      if (
        step.kind === "tool" &&
        step.callId === callId &&
        step.round === entry.rounds
      ) {
        return step;
      }
    }
    return undefined;
  }

  #applyChildToolEvent(
    entry: Entry,
    event: Extract<
      Event,
      {
        kind:
          | "tool_call_started"
          | "tool_call_input"
          | "tool_call_input_delta"
          | "tool_call_ended";
      }
    >,
    at: number,
  ): NativeChildChange {
    switch (event.kind) {
      case "tool_call_started": {
        if (event.input !== undefined) {
          entry.rawToolInputs.set(event.callId, event.input);
        }
        const sanitized = sanitizeToolInput(
          event.input,
          this.#limits.maxToolInputChars,
        );
        entry.seq += 1;
        const step: Extract<NativeChildStep, { kind: "tool" }> = {
          seq: entry.seq,
          round: entry.rounds,
          at,
          kind: "tool",
          callId: event.callId,
          name: event.tool,
          ...(sanitized === undefined ? {} : { input: sanitized.value }),
          status: "running",
        };
        this.#tryPushStep(entry, step);
        return {
          childKey: entry.task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: true,
        };
      }
      case "tool_call_input": {
        const cappedRaw =
          event.input.length > this.#limits.maxToolInputChars * 2
            ? event.input.slice(0, this.#limits.maxToolInputChars * 2)
            : event.input;
        entry.rawToolInputs.set(event.callId, cappedRaw);
        const step = this.#findToolStep(entry, event.callId);
        if (step !== undefined) {
          this.#applyToolInput(entry, step, event.input);
        }
        return {
          childKey: entry.task.id,
          summaryChanged: false,
          detailChanged: true,
          structural: false,
        };
      }
      case "tool_call_input_delta": {
        const prevRaw = entry.rawToolInputs.get(event.callId) ?? "";
        const nextRaw =
          prevRaw.length >= this.#limits.maxToolInputChars * 2
            ? prevRaw
            : prevRaw + event.delta;
        entry.rawToolInputs.set(event.callId, nextRaw);
        const step = this.#findToolStep(entry, event.callId);
        if (step !== undefined) {
          this.#applyToolInput(entry, step, nextRaw);
        }
        return {
          childKey: entry.task.id,
          summaryChanged: false,
          detailChanged: true,
          structural: false,
        };
      }
      case "tool_call_ended": {
        entry.rawToolInputs.delete(event.callId);
        let step = this.#findToolStep(entry, event.callId);
        const beforeBytes = step === undefined ? 0 : utf8Bytes(step);
        const rawOutput = (event.content ?? [])
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        let output = rawOutput === "" ? "" : sanitizeText(rawOutput);
        let outputTruncated = false;
        let hitTotalBudget = false;
        if (output.length > this.#limits.maxToolOutputChars) {
          output = output.slice(0, this.#limits.maxToolOutputChars);
          outputTruncated = true;
        }
        const remainingBytes = Math.max(
          0,
          this.#limits.maxTotalBytes - (entry.approxBytes - beforeBytes) - 256,
        );
        if (
          output.length > 0 &&
          Buffer.byteLength(output, "utf8") > remainingBytes
        ) {
          outputTruncated = true;
          hitTotalBudget = true;
          while (
            output.length > 0 &&
            Buffer.byteLength(output, "utf8") > remainingBytes
          ) {
            output = output.slice(0, Math.floor(output.length / 2));
          }
        }
        const status: "completed" | "failed" =
          event.result === "failed" ? "failed" : "completed";
        if (step === undefined) {
          entry.seq += 1;
          step = {
            seq: entry.seq,
            round: entry.rounds,
            at,
            kind: "tool",
            callId: event.callId,
            name: event.callId,
            status,
            ...(output !== "" ? { output } : {}),
            ...(outputTruncated ? { outputTruncated: true } : {}),
            ...(event.exitCode === undefined
              ? {}
              : { exitCode: event.exitCode }),
          };
          this.#tryPushStep(entry, step);
        } else {
          step.status = status;
          if (output !== "") step.output = output;
          if (outputTruncated) step.outputTruncated = true;
          if (event.exitCode !== undefined) step.exitCode = event.exitCode;
          entry.seq += 1;
          step.seq = entry.seq;
          const afterBytes = utf8Bytes(step);
          entry.approxBytes = Math.max(
            0,
            entry.approxBytes + (afterBytes - beforeBytes),
          );
        }
        if (hitTotalBudget) this.#addTruncation(entry, "size_limit");
        return {
          childKey: entry.task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: true,
        };
      }
    }
  }

  #applyToolInput(
    entry: Entry,
    step: Extract<NativeChildStep, { kind: "tool" }>,
    rawInput: string,
  ): void {
    const beforeBytes = utf8Bytes(step);
    const baseBytes = Math.max(0, entry.approxBytes - beforeBytes);
    const sanitized = sanitizeToolInput(
      rawInput,
      this.#limits.maxToolInputChars,
    );
    let hitTotalBudget = false;
    if (sanitized !== undefined) {
      const candidate: Extract<NativeChildStep, { kind: "tool" }> = {
        ...step,
        input: sanitized.value,
      };
      if (baseBytes + utf8Bytes(candidate) <= this.#limits.maxTotalBytes) {
        step.input = sanitized.value;
      } else {
        hitTotalBudget = true;
        const serialized =
          typeof sanitized.value === "string"
            ? sanitized.value
            : JSON.stringify(sanitized.value);
        let clipped = serialized;
        while (
          clipped.length > 0 &&
          baseBytes +
            utf8Bytes({
              ...step,
              input: { input: `${clipped}…`, truncated: true },
            }) >
            this.#limits.maxTotalBytes
        ) {
          clipped = clipped.slice(0, Math.floor(clipped.length / 2));
        }
        if (clipped.length > 0) {
          step.input = { input: `${clipped}…`, truncated: true };
        }
      }
    }
    entry.seq += 1;
    step.seq = entry.seq;
    entry.approxBytes = Math.max(0, baseBytes + utf8Bytes(step));
    if (hitTotalBudget) this.#addTruncation(entry, "size_limit");
  }

  #viewOf(entry: Entry): NativeChildView {
    const reasons = [...entry.truncationReasons];
    return {
      ...entry.task,
      rounds: entry.rounds,
      stepCount: entry.steps.length,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      ...(reasons.length > 0
        ? { truncated: true, truncationReasons: reasons }
        : {}),
    };
  }

  #toPersisted(entry: Entry): PersistedNativeChild {
    const view = this.#viewOf(entry);
    const reasons = [...entry.truncationReasons];
    return {
      childKey: view.id,
      parentKey: view.parentId ?? null,
      depth: view.depth ?? 0,
      name: view.name,
      status: view.status,
      ...(view.background === undefined ? {} : { background: view.background }),
      ...(view.model === undefined ? {} : { model: view.model }),
      ...(view.runtime === undefined ? {} : { runtime: view.runtime }),
      capability: view.capability ?? "live_stream",
      noTerminalEvent: view.noTerminalEvent === true,
      ...(view.summary === undefined ? {} : { summary: view.summary }),
      ...(view.output === undefined ? {} : { output: view.output }),
      rounds: entry.rounds,
      stepCount: entry.steps.length,
      seq: entry.seq,
      sourceSeq: entry.sourceSeq,
      truncated: reasons.length > 0,
      truncationReasons: reasons,
      steps: entry.steps.map((step) => ({ ...step })),
      address: entry.address,
      ...(entry.call === undefined ? {} : { callAddress: entry.call }),
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
    };
  }

  #at(key: string): Entry | undefined {
    for (const entry of this.#entries.values()) {
      if (entry.address === key) return entry;
    }
    return undefined;
  }
}
