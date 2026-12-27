/** SQLite projection for bounded, redacted native child snapshots. */
import type {
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
} from "@yuki/client-contracts";
import {
  messageOf,
  type Row,
  type Store,
  sqlText,
  rowOf,
} from "@yuki/host-core/store";
import type { Live } from "./live";
import type { SessionStore } from "./store";
import {
  MAX_NATIVE_CHILDREN,
  NativeChildren,
  type NativeChildChange,
  type NativeChildLimits,
  type PersistedNativeChild,
} from "./native-children";

const SUMMARY_COLUMNS = `child_key, parent_key, depth, name, status, background, model, runtime,
  capability, no_terminal_event, summary, output, rounds, step_count,
  truncated, truncation_reasons, started_at, updated_at`;
const RECORD_COLUMNS = `${SUMMARY_COLUMNS}, seq, source_seq, steps_json, address, call_address`;

function parseReasons(raw: unknown): NativeChildTruncationReason[] {
  if (typeof raw !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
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
  if (typeof raw !== "string") {
    return [];
  }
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
  const rows = store.all(
    `SELECT ${SUMMARY_COLUMNS}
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
  const rows = store.all(
    `SELECT ${RECORD_COLUMNS}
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
  const row = store.get(
    `SELECT ${RECORD_COLUMNS}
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
    const excess = store.readAll(
      rowOf({ child_key: sqlText }),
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
  const rows = store.all(
    `SELECT ${RECORD_COLUMNS}
       FROM session_native_child
      WHERE session_id = ?
        AND status NOT IN ('completed', 'failed', 'stopped')${whereExtra}
      ORDER BY started_at ASC, rowid ASC`,
    sessionId,
  );
  if (rows.length === 0) {
    return [];
  }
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
  if (changes.length === 0) {
    return [];
  }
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

/** Structural changes are durable immediately. Coalesce streaming deltas by child
 * within a single session timer. Release flushes the current Live before removal. */
export class NativeChildWrites {
  readonly #pending = new Map<
    string,
    { keys: Set<string>; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly store: Store,
    private readonly records: Pick<SessionStore, "get">,
    private readonly active: ReadonlyMap<string, Live>,
    private readonly warn: (message: string) => void,
  ) {}

  changed(live: Live, change: NativeChildChange): void {
    const id = live.record.id;
    let pending = this.#pending.get(id);
    if (change.structural) {
      this.#persist(live, change.childKey);
      pending?.keys.delete(change.childKey);
      return;
    }
    if (!pending) {
      const timer = setTimeout(() => {
        const current = this.active.get(id);
        if (current) {
          this.flush(current);
        } else {
          this.forget(id);
        }
      }, 250);
      timer.unref();
      pending = { keys: new Set(), timer };
      this.#pending.set(id, pending);
    }
    pending.keys.add(change.childKey);
  }

  #persist(live: Live, key: string): void {
    const child = live.nativeChildren.persisted(key);
    if (!child || !this.records.get(live.record.id)) {
      return;
    }
    try {
      saveNativeChildRecord(this.store, live.record.id, child);
    } catch (error) {
      this.warn(`[sessions] saving native child failed: ${messageOf(error)}`);
    }
  }

  forget(id: string): void {
    const pending = this.#pending.get(id);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.#pending.delete(id);
  }

  flush(live: Live): void {
    const id = live.record.id;
    const pending = this.#pending.get(id);
    if (!pending) {
      return;
    }
    this.forget(id);
    for (const key of pending.keys) {
      this.#persist(live, key);
    }
  }

  flushAll(): void {
    for (const id of [...this.#pending.keys()]) {
      const current = this.active.get(id);
      if (current) {
        this.flush(current);
      } else {
        this.forget(id);
      }
    }
  }
}
