/** Session records and their durable transcript, runtime cursors, context and usage. */
import type { ContextBreakdown } from "@botiverse/oar";
import type {
  AgentMessage,
  ChildView,
  MemberSpend,
  TranscriptSection,
  Usage,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { charge, reconcileRequests } from "../usage/requests";
import { RETENTION_MS } from "../usage";
import { modelAskedFor } from "./model-id";
import { newId, type Row, type Store } from "../store";
import { aggregateSessionUsage } from "../usage/aggregate";
import type { PriceCatalog } from "../usage/pricing";
import {
  parseStoredBreakdown,
  parseStoredContextSources,
  type StoredLaunchContextSources,
  type StoredSessionContextSources,
  type StoredTurnContextSources,
} from "./context-sources";
import type { ContextSaved } from "./context";
import {
  type ChargedBaseline,
  type UsageDelta,
  chargedBaselineUnreadable,
  type Fold,
  parseChargedBaseline,
  type RunEnd,
} from "./fold";
import type { NativeUsage } from "@yuki/runtimes";

/** Rows of a transcript a client is sent; older ones are paged for with `sessions.history`. */
const TRANSCRIPT_WINDOW = 200;

/** A picture is sent with a transcript up to this size; past it the view fetches it. */
const INLINE_IMAGE_CHARS = 200_000;

/**
 * A member uses a chat session. Naming is a separate short-lived turn. Only
 * pre-chat history without a project can still have the old task purpose.
 */
export type SessionPurpose = "chat" | "task" | "naming";

export interface SessionRecord {
  id: string;
  agentId: string;
  /**
   * The conversation whose side this session is: a free chat's, an execution chat's, or a topic
   * forked from a reply. Null for an instance of an agent's context in a project, which belongs
   * to the project and the agent and to no one chat (`projectId`).
   */
  conversationId: string | null;
  /**
   * The project whose context this session is an instance of, with `agentId`: what the agent
   * learned in the project's chats, which every one of them shares. Null for a chat's own side.
   */
  projectId: string | null;
  /** Derived from the execution conversation, or the legacy owner during import. */
  taskId: string | null;
  purpose: SessionPurpose;
  runtime: string;
  /** What the runtime calls it; null until it opens. */
  nativeId: string | null;
  /** Last runtime-verified native session file path on its execution machine, when known. */
  nativeSessionFile?: string | null;
  /** Epoch milliseconds when `nativeSessionFile` was last verified by the runtime. */
  nativeFileVerifiedAt?: number | null;
  cwd: string;
  /**
   * The id the next launch passes to the CLI. A display name the runtime
   * reported is not stored here.
   */
  model: string | null;
  modelOverride?: string | null;
  /** The side moved to another runtime session; this one is only what was said. */
  retired: boolean;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  /** How full the model's context was when the runtime last said; null until it did. */
  context: ContextSaved | null;
  /**
   * On an SSH machine's session: the machine's record its transcript stands at, so that a host
   * taking the session up again folds nothing twice. Null on this machine's.
   */
  remoteSeq: number | null;
  /**
   * The chat the turn under way speaks in, for a session that is an instance of an agent's
   * context in a project and so no chat's own: what it spends and what it changes is said of
   * that chat (`spokeIn`). Not kept in the row; null for a chat's own session.
   */
  spokeIn?: string | null;
  /**
   * Last persisted cumulative usage baseline (`{ root?, total? }`) so resuming after an idle
   * release or host restart does not re-bill historical turns.
   */
  chargedUsage?: ChargedBaseline | null;
  /**
   * The session's kept `chargedUsage` is there and could not be read: what was counted before is
   * not known, which is not nothing having been. The next turn starts the count where the runtime
   * says it stands, counting nothing of the past again. Not kept in the row.
   */
  chargedUsageUnreadable?: boolean;
  usageSeq?: number | null;
}

const COLUMNS = `id, agent_id, conversation_id, project_id,
   CASE WHEN conversation_id IS NULL THEN task_id
     ELSE (SELECT COALESCE(c.task_id,c.bug_review_task_id) FROM conversation c WHERE c.id = session.conversation_id) END AS task_id,
   purpose, runtime, native_id, native_session_file, native_file_verified_at, cwd, model, model_override, retired, created_at, updated_at, last_seq, context_used, context_window, context_observed_at, context_model, context_compacted_at, context_reason, remote_seq, charged_usage, usage_seq`;

function recordOf(row: Row): SessionRecord {
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    conversationId: (row.conversation_id as string | null) ?? null,
    projectId: (row.project_id as string | null) ?? null,
    taskId: (row.task_id as string | null) ?? null,
    purpose: row.purpose as SessionPurpose,
    runtime: row.runtime as string,
    nativeId: (row.native_id as string | null) ?? null,
    nativeSessionFile:
      typeof row.native_session_file === "string"
        ? row.native_session_file
        : null,
    nativeFileVerifiedAt:
      row.native_file_verified_at === null ||
      row.native_file_verified_at === undefined
        ? null
        : Number(row.native_file_verified_at),
    cwd: row.cwd as string,
    model: (row.model as string | null) ?? null,
    ...(typeof row.model_override === "string"
      ? { modelOverride: row.model_override }
      : {}),
    retired: Number(row.retired) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastSeq: Number(row.last_seq),
    remoteSeq: (row.remote_seq as number | null | undefined) ?? null,
    chargedUsage: parseChargedBaseline(row.charged_usage),
    ...(chargedBaselineUnreadable(row.charged_usage)
      ? { chargedUsageUnreadable: true }
      : {}),
    usageSeq: typeof row.usage_seq === "number" ? row.usage_seq : null,
    context:
      row.context_observed_at === null || row.context_observed_at === undefined
        ? null
        : {
            model: String(row.context_model),
            used: (row.context_used as number | null) ?? null,
            window: (row.context_window as number | null) ?? null,
            observedAt: Number(row.context_observed_at),
            compactedAt: (row.context_compacted_at as number | null) ?? null,
            reason: (row.context_reason as ContextSaved["reason"]) ?? null,
          },
  };
}

/** What the row keeps of a reading, as parameters. */
function contextOf(saved: ContextSaved | null): (string | number | null)[] {
  return saved === null
    ? [null, null, null, null, null, null]
    : [
        saved.used,
        saved.window,
        saved.observedAt,
        saved.model,
        saved.compactedAt,
        saved.reason,
      ];
}

/**
 * Where a picture is too big to ride along: its bytes are said, not sent (`sessions.image` has it).
 */
function withoutPictures<T extends { type: string }>(parts: readonly T[]): T[] {
  return parts.map((part) => {
    if (part.type !== "image") return part;
    const picture = part as T & { data: string; bytes?: number };
    return picture.data.length <= INLINE_IMAGE_CHARS
      ? part
      : ({
          ...picture,
          data: "",
          bytes: Math.floor((picture.data.length * 3) / 4),
        } as T);
  });
}

/** A message as a client is sent it. */
export function viewOf(message: AgentMessage): AgentMessage {
  if (message.role === "toolResult")
    return { ...message, content: withoutPictures(message.content) };
  if (message.role === "user" && Array.isArray(message.content))
    return { ...message, content: withoutPictures(message.content) };
  return message;
}

function viewRow(row: Row): ViewMessageRow {
  const message = JSON.parse(row.message as string) as AgentMessage;
  return {
    entryId: row.entry_id as string,
    seq: Number(row.seq),
    at: message.timestamp,
    message: viewOf(message),
  };
}

/** What `sessions.history` answers: a page of the transcript, oldest first. */
export interface SessionHistory {
  session: string;
  rows: ViewMessageRow[];
  hasMore?: boolean;
}

/** Legacy project chats that still share a `(projectId, agentId)` context record. */
const SHARED_CHATS = `SELECT c.id FROM conversation c
 WHERE c.scope = 'project' AND c.own_context = 0 AND c.deleted_at IS NULL`;

/** The tail of a statement over some sessions, leaving out the ones named: a run is working in those. */
function except(ids: readonly string[]): {
  sql: string;
  ids: readonly string[];
} {
  return {
    sql:
      ids.length === 0
        ? ""
        : ` AND id NOT IN (${ids.map(() => "?").join(", ")})`,
    ids,
  };
}

export interface ProjectTurn {
  cwd: string;
  conversationId?: string | undefined;
  marks: () => readonly {
    conversationId: string;
    sessionId: string | null;
    lastSeq: number;
    /** The last row of the chat that started the agent's context over there; nothing of the chat at or before it is what the agent knows. */
    from?: number | undefined;
  }[];
}

export class SessionStore {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #pricing: PriceCatalog;
  readonly #onUsage: ((record: SessionRecord) => void) | undefined;

  constructor(
    store: Store,
    now: () => number,
    pricing: PriceCatalog,
    onUsage: ((record: SessionRecord) => void) | undefined,
  ) {
    this.#store = store;
    this.#now = now;
    this.#pricing = pricing;
    this.#onUsage = onUsage;
  }

  get(id: string): SessionRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM session WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  instancesOf(projectId: string, agentId: string): SessionRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE project_id = ? AND agent_id = ? AND purpose = 'chat' AND retired = 0 ORDER BY created_at, id`,
        projectId,
        agentId,
      )
      .map(recordOf);
  }

  contextOf(projectId: string, agentId: string): SessionRecord | undefined {
    const id = this.currentId(projectId, agentId);
    const record = id === undefined ? undefined : this.get(id);
    return record === undefined || record.retired ? undefined : record;
  }

  of(agentId: string, conversationId: string): SessionRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM session WHERE agent_id = ? AND conversation_id = ? AND purpose = 'chat' AND retired = 0
       ORDER BY id IS (SELECT p.session_id FROM participant p WHERE p.agent_id = session.agent_id AND p.conversation_id = session.conversation_id) DESC, created_at DESC, rowid DESC LIMIT 1`,
      agentId,
      conversationId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  markTold(sessionId: string, conversationId: string, seq: number): void {
    this.#store.run(
      "INSERT INTO session_seen (session_id, conversation_id, last_seq) VALUES (?, ?, ?) ON CONFLICT (session_id, conversation_id) DO UPDATE SET last_seq = excluded.last_seq",
      sessionId,
      conversationId,
      seq,
    );
    this.#store.run(
      "UPDATE participant SET last_seq = ? WHERE session_id = ? AND conversation_id = ? AND last_seq < ?",
      seq,
      sessionId,
      conversationId,
      seq,
    );
  }

  transcript(record: SessionRecord): TranscriptSection {
    const rows = this.#rows(record.id, undefined, TRANSCRIPT_WINDOW + 1);
    const hasMore = rows.length > TRANSCRIPT_WINDOW;
    const kept = (hasMore ? rows.slice(0, -1) : rows).map(viewRow).reverse();
    return {
      messages: kept,
      ...(hasMore ? { messagesBefore: (kept[0]?.seq ?? 1) - 1 } : {}),
    };
  }

  history(
    record: SessionRecord,
    beforeSeq?: number,
    limit?: number,
  ): SessionHistory {
    const size = Math.min(Math.max(limit ?? 100, 1), 500);
    const rows = this.#rows(record.id, beforeSeq, size + 1);
    const hasMore = rows.length > size;
    return {
      session: record.id,
      rows: (hasMore ? rows.slice(0, -1) : rows).map(viewRow).reverse(),
      ...(hasMore ? { hasMore: true } : {}),
    };
  }

  image(
    record: SessionRecord,
    entryId: string,
    index: number,
  ): { mimeType: string; data: string } | undefined {
    const row = this.#store.get<Row>(
      "SELECT message FROM session_entry WHERE session_id = ? AND entry_id = ?",
      record.id,
      entryId,
    );
    if (row === undefined) return undefined;
    const message = JSON.parse(row.message as string) as AgentMessage;
    const content =
      message.role === "user" || message.role === "toolResult"
        ? message.content
        : undefined;
    if (!Array.isArray(content)) return undefined;
    const part = content[index] as
      | { type?: string; mimeType?: string; data?: string }
      | undefined;
    return part?.type === "image" &&
      typeof part.mimeType === "string" &&
      typeof part.data === "string"
      ? { mimeType: part.mimeType, data: part.data }
      : undefined;
  }

  usage(record: SessionRecord): Usage {
    return aggregateSessionUsage(
      this.#store,
      record.id,
      this.#pricing,
    ).toSessionUsage();
  }

  spend(record: SessionRecord): MemberSpend {
    return aggregateSessionUsage(
      this.#store,
      record.id,
      this.#pricing,
    ).toMemberSpend();
  }

  turnRows(sessionId: string, runFrom: number): AgentMessage[] {
    return this.#store
      .all<{ message: string }>(
        "SELECT message FROM session_entry WHERE session_id = ? AND seq > ? ORDER BY seq",
        sessionId,
        runFrom,
      )
      .map((row) => JSON.parse(row.message) as AgentMessage);
  }

  claimTaskTitle(id: string, runId: string): boolean {
    return (
      this.#store.run(
        `UPDATE session SET title_attempted = 1
       WHERE id = ? AND retired = 0 AND session_title IS NULL AND title_attempted = 0
         AND EXISTS (SELECT 1 FROM task_run WHERE id = ? AND session_id = session.id AND agent_id IS NULL)`,
        id,
        runId,
      ).changes > 0
    );
  }

  loadManualChildren(sessionId: string): ChildView[] {
    const rows = this.#store.all<{
      id: string;
      runtime: string;
      task: string;
      state: string;
      report_json: string | null;
    }>(
      "SELECT id, runtime, task, state, report_json FROM session_manual_child WHERE session_id = ? ORDER BY updated_at ASC",
      sessionId,
    );
    return rows.map((row) => {
      let report: ChildView["report"];
      if (row.report_json !== null) {
        try {
          report = JSON.parse(row.report_json) as ChildView["report"];
        } catch {
          report = undefined;
        }
      }
      return {
        id: row.id,
        runtime: row.runtime,
        task: row.task,
        state: row.state as ChildView["state"],
        ...(report === undefined ? {} : { report }),
      };
    });
  }

  saveManualChildren(sessionId: string, views: readonly ChildView[]): void {
    const now = this.#now();
    this.#store.transaction(() => {
      this.#store.run(
        "DELETE FROM session_manual_child WHERE session_id = ?",
        sessionId,
      );
      for (const view of views) {
        this.#store.run(
          `INSERT INTO session_manual_child (id, session_id, runtime, task, state, report_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          view.id,
          sessionId,
          view.runtime,
          view.task,
          view.state,
          view.report === undefined ? null : JSON.stringify(view.report),
          now,
        );
      }
    });
  }

  /* ---------------------------------------------------------------- the store */

  insert(record: SessionRecord): void {
    this.#store.run(
      "INSERT INTO session (id, agent_id, conversation_id, project_id, purpose, runtime, native_id, cwd, model, retired, created_at, updated_at, last_seq, context_used, context_window, context_observed_at, context_model, context_compacted_at, context_reason, remote_seq, charged_usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      record.id,
      record.agentId,
      record.conversationId,
      record.projectId,
      record.purpose,
      record.runtime,
      record.nativeId,
      record.cwd,
      record.model,
      record.retired ? 1 : 0,
      record.createdAt,
      record.updatedAt,
      record.lastSeq,
      ...contextOf(record.context),
      record.remoteSeq,
      record.chargedUsage == null ? null : JSON.stringify(record.chargedUsage),
    );
  }

  /** Keep what a reading was, with the session: it is told the same after a restart. */
  saveContext(record: SessionRecord, saved: ContextSaved): void {
    record.context = saved;
    this.#store.run(
      "UPDATE session SET context_used = ?, context_window = ?, context_observed_at = ?, context_model = ?, context_compacted_at = ?, context_reason = ? WHERE id = ?",
      ...contextOf(saved),
      record.id,
    );
  }

  saveNativeFile(
    record: SessionRecord,
    path: string,
    expectedNativeId: string | null = record.nativeId,
  ): number {
    const verifiedAt = this.#now();
    if (expectedNativeId === null || record.nativeId !== expectedNativeId)
      return verifiedAt;
    const changed = this.#store.run(
      "UPDATE session SET native_session_file = ?, native_file_verified_at = ? WHERE id = ? AND native_id = ?",
      path,
      verifiedAt,
      record.id,
      expectedNativeId,
    ).changes;
    if (changed > 0) {
      record.nativeSessionFile = path;
      record.nativeFileVerifiedAt = verifiedAt;
    }
    return verifiedAt;
  }

  /** Commit the transcript and the independently drained request deltas atomically. */
  append(
    record: SessionRecord,
    rows: readonly AgentMessage[],
    fold: Fold,
    remoteSeq: number | null,
    requests: readonly UsageDelta[],
    taskRunId: string | null,
  ): void {
    const now = this.#now();
    let usageWritten = false;
    this.#store.transaction(() => {
      let seq = record.lastSeq;
      for (const row of rows) {
        this.#store.run(
          "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
          record.id,
          ++seq,
          newId(),
          JSON.stringify(row),
          row.timestamp,
        );
        if (row.role === "assistant") this.#noteModel(record, row);
      }
      for (const [i, delta] of requests.entries()) {
        usageWritten =
          charge(this.#store, this.#pricing, record, {
            ...delta,
            source: delta.aggregate ? "delta" : "live",
            key: [fold.id, delta.seq, i].join(":"),
            runId: taskRunId,
          }) > 0 || usageWritten;
      }
      if (requests.length) {
        record.usageSeq = requests.at(-1)!.seq;
        this.#store.run(
          "UPDATE session SET usage_seq=? WHERE id=?",
          record.usageSeq,
          record.id,
        );
      }
      const nextBaseline = fold.chargedBaseline ?? null;
      const serializedBaseline =
        nextBaseline === null ? null : JSON.stringify(nextBaseline);
      // On an SSH machine's session, where its stream stands too: a host taking the session up
      // again folds nothing twice. Persist `charged_usage` so a resumed session keeps its baseline.
      this.#store.run(
        "UPDATE session SET last_seq = ?, updated_at = ?, remote_seq = COALESCE(?, remote_seq), charged_usage = COALESCE(?, charged_usage) WHERE id = ?",
        seq,
        now,
        remoteSeq,
        serializedBaseline,
        record.id,
      );
      record.lastSeq = seq;
      record.updatedAt = now;
      if (remoteSeq !== null) record.remoteSeq = remoteSeq;
      if (nextBaseline !== null) record.chargedUsage = nextBaseline;
    });
    if (usageWritten) this.#onUsage?.(record);
  }

  readPersistedContext(recordId: string): {
    sources: StoredSessionContextSources | null;
    breakdown: ContextBreakdown | null;
    breakdownAt: number | null;
  } {
    const row = this.#store.get<{
      context_sources_json: string | null;
      context_breakdown_json: string | null;
      context_breakdown_at: number | null;
    }>(
      "SELECT context_sources_json, context_breakdown_json, context_breakdown_at FROM session WHERE id = ?",
      recordId,
    );
    if (row === undefined) {
      return { sources: null, breakdown: null, breakdownAt: null };
    }
    return {
      sources: parseStoredContextSources(row.context_sources_json),
      breakdown: parseStoredBreakdown(row.context_breakdown_json),
      breakdownAt:
        typeof row.context_breakdown_at === "number"
          ? row.context_breakdown_at
          : null,
    };
  }

  #saveLaunchContextSources(
    recordId: string,
    launch: StoredLaunchContextSources,
  ): void {
    const prev = this.readPersistedContext(recordId).sources;
    const next: StoredSessionContextSources = {
      ...(prev?.lastTurn === undefined ? {} : { lastTurn: prev.lastTurn }),
      launch,
    };
    this.#store.run(
      "UPDATE session SET context_sources_json = ? WHERE id = ?",
      JSON.stringify(next),
      recordId,
    );
  }

  saveTurnContextSources(
    recordId: string,
    lastTurn: StoredTurnContextSources,
  ): void {
    const prev = this.readPersistedContext(recordId).sources;
    const next: StoredSessionContextSources = {
      ...(prev?.launch === undefined ? {} : { launch: prev.launch }),
      lastTurn,
    };
    this.#store.run(
      "UPDATE session SET context_sources_json = ? WHERE id = ?",
      JSON.stringify(next),
      recordId,
    );
  }

  saveBreakdownSnapshot(
    recordId: string,
    breakdown: ContextBreakdown,
    observedAt: number,
  ): void {
    this.#store.run(
      "UPDATE session SET context_breakdown_json = ?, context_breakdown_at = ? WHERE id = ?",
      JSON.stringify(breakdown),
      observedAt,
      recordId,
    );
  }

  hasActivePersistedTurn(record: SessionRecord): boolean {
    if (
      this.#store.value(
        "SELECT 1 FROM task_run WHERE session_id = ? AND status IN ('starting', 'running') LIMIT 1",
        record.id,
      ) !== undefined
    ) {
      return true;
    }
    if (
      this.#store.value(
        "SELECT 1 FROM participant p JOIN message m ON m.conversation_id = p.conversation_id AND m.agent_id = p.agent_id WHERE p.session_id = ? AND m.author = 'agent' AND m.status IN ('working', 'waiting_for_input') LIMIT 1",
        record.id,
      ) !== undefined
    ) {
      return true;
    }
    if (
      record.conversationId !== null &&
      this.#store.value(
        "SELECT 1 FROM message WHERE conversation_id = ? AND agent_id = ? AND author = 'agent' AND status IN ('working', 'waiting_for_input') LIMIT 1",
        record.conversationId,
        record.agentId,
      ) !== undefined
    ) {
      return true;
    }
    return false;
  }

  #rows(
    sessionId: string,
    beforeSeq: number | undefined,
    limit: number,
  ): Row[] {
    return beforeSeq === undefined
      ? this.#store.all<Row>(
          "SELECT seq, entry_id, message FROM session_entry WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
          sessionId,
          limit,
        )
      : this.#store.all<Row>(
          "SELECT seq, entry_id, message FROM session_entry WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
          sessionId,
          beforeSeq,
          limit,
        );
  }

  #noteModel(
    record: SessionRecord,
    message: Extract<AgentMessage, { role: "assistant" }>,
  ): void {
    const reported = modelAskedFor(message.model);
    if (reported !== null && record.model !== reported) {
      // An id the CLI named, kept for the next launch. A display name is not:
      // passing "Grok 4.7 256K High" back as `--model` is what Cursor refuses.
      record.model = reported;
      this.#store.run(
        "UPDATE session SET model = ? WHERE id = ?",
        reported,
        record.id,
      );
    }
  }

  restore(): SessionRecord[] {
    this.#store.run(
      "UPDATE session SET retired = 1, updated_at = ? WHERE purpose = 'naming' AND retired = 0",
      this.#now(),
    );
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE retired = 0 AND purpose != 'naming'`,
      )
      .map(recordOf);
  }

  projectChats(projectId: string, agentId: string): SessionRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE project_id = ? AND agent_id = ? AND purpose = 'chat' AND retired = 0`,
        projectId,
        agentId,
      )
      .map(recordOf);
  }

  currentId(projectId: string, agentId: string) {
    return this.#store.value<string>(
      "SELECT session_id FROM agent_context WHERE project_id = ? AND agent_id = ?",
      projectId,
      agentId,
    );
  }
  seen(id: string, conversationId: string) {
    return (
      this.#store.value<number>(
        "SELECT last_seq FROM session_seen WHERE session_id = ? AND conversation_id = ?",
        id,
        conversationId,
      ) ?? 0
    );
  }
  /** Carry each chat's read mark across project context switches in the same transaction. */
  activateInstance(
    record: SessionRecord,
    isNew: boolean,
    current: SessionRecord | undefined,
    input: ProjectTurn,
  ) {
    const carried = new Map<string, { from: number; upTo: number }>();
    this.#store.transaction(() => {
      if (isNew) this.insert(record);
      const marks = input.marks();
      // What the instance leaving was shown each chat stays with it, for a turn that goes back.
      if (current !== undefined)
        for (const mark of marks)
          if (mark.sessionId === current.id)
            this.#store.run(
              "INSERT INTO session_seen (session_id, conversation_id, last_seq) VALUES (?, ?, ?) ON CONFLICT (session_id, conversation_id) DO UPDATE SET last_seq = excluded.last_seq",
              current.id,
              mark.conversationId,
              mark.lastSeq,
            );
      for (const mark of marks) {
        const told = this.seen(record.id, mark.conversationId);
        // How far this instance was shown the chat, and no further back than where the agent's
        // context starts in it.
        const shown = Math.max(told, mark.from ?? 0);
        this.#store.run(
          "UPDATE participant SET session_id = ?, last_seq = ? WHERE conversation_id = ? AND agent_id = ?",
          record.id,
          shown,
          mark.conversationId,
          record.agentId,
        );
        // The context went on in that chat without this instance: what it got to there is handed
        // over by the caller.
        if (mark.lastSeq > shown)
          carried.set(mark.conversationId, { from: shown, upTo: mark.lastSeq });
      }
      this.#store.run(
        "INSERT INTO agent_context (project_id, agent_id, session_id) VALUES (?, ?, ?) ON CONFLICT (project_id, agent_id) DO UPDATE SET session_id = excluded.session_id",
        record.projectId,
        record.agentId,
        record.id,
      );
    });

    return carried;
  }

  saveDirectory(id: string, cwd: string): void {
    this.#store.run("UPDATE session SET cwd = ? WHERE id = ?", cwd, id);
  }

  insertForMember(record: SessionRecord): void {
    this.#store.transaction(() => {
      this.insert(record);
      // A fresh session replaces the previous one only for this member.
      this.#store.run(
        "UPDATE participant SET session_id = ?, last_seq = 0 WHERE conversation_id = ? AND agent_id = ?",
        record.id,
        record.conversationId,
        record.agentId,
      );
    });
  }

  commitHandoff(
    record: SessionRecord,
    conversationId: string,
    commit: (id: string) => void,
  ): string[] {
    return this.#store.transaction(() => {
      commit(record.id);
      // Only retire the private sessions. Project-wide sessions may still
      // serve other topics and never have a conversation_id.
      const rows = this.#store.all<Row>(
        "UPDATE session SET retired = 1, updated_at = ? WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0 RETURNING id",
        this.#now(),
        conversationId,
      );
      this.#store.run("UPDATE session SET retired = 0 WHERE id = ?", record.id);
      return rows.map((row) => String(row.id));
    });
  }

  saveModelOverride(record: SessionRecord): void {
    this.#store.run(
      "UPDATE session SET model = ?, model_override = ? WHERE id = ?",
      record.model,
      record.modelOverride ?? null,
      record.id,
    );
  }

  checkRemoteCursor(record: SessionRecord, ringLastSeq: number): void {
    // Guard against stale `remote_seq` left over from a previous daemon process whose ring had
    // higher sequence numbers than the newly opened daemon session, and persist the healed reset.
    if (record.remoteSeq !== null && record.remoteSeq > ringLastSeq) {
      record.remoteSeq = null;
      this.#store.run(
        "UPDATE session SET remote_seq = NULL WHERE id = ?",
        record.id,
      );
    }
  }

  conversationIds(conversationId: string): string[] {
    const ids = this.#store
      .all<{ id: string }>(
        "SELECT id FROM session WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0",
        conversationId,
      )
      .map((row) => row.id);

    return ids;
  }

  retireConversation(
    conversationId: string,
    sessionIds?: readonly string[],
  ): SessionRecord[] {
    if (sessionIds !== undefined && sessionIds.length === 0) return [];
    const records = (
      sessionIds === undefined
        ? this.#store.all<Row>(
            `SELECT ${COLUMNS} FROM session WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0`,
            conversationId,
          )
        : this.#store.all<Row>(
            `SELECT ${COLUMNS} FROM session WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0 AND id IN (${sessionIds.map(() => "?").join(", ")})`,
            conversationId,
            ...sessionIds,
          )
    ).map(recordOf);
    const retiring = records.map((record) => record.id);
    const placeholders = retiring.map(() => "?").join(", ");
    this.#store.transaction(() => {
      if (retiring.length > 0) {
        this.#store.run(
          `UPDATE session SET retired = 1, updated_at = ? WHERE id IN (${placeholders}) AND retired = 0`,
          this.#now(),
          ...retiring,
        );
      }
      if (sessionIds === undefined) {
        this.#store.run(
          "UPDATE participant SET session_id = NULL WHERE conversation_id = ?",
          conversationId,
        );
      } else if (retiring.length > 0) {
        this.#store.run(
          `UPDATE participant SET session_id = NULL WHERE conversation_id = ? AND session_id IN (${placeholders})`,
          conversationId,
          ...retiring,
        );
      }
    });

    return records;
  }

  clearContext(projectId: string, agentId: string): SessionRecord[] {
    const records = this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE project_id = ? AND agent_id = ? AND retired = 0`,
        projectId,
        agentId,
      )
      .map(recordOf);
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE session SET retired = 1, updated_at = ? WHERE project_id = ? AND agent_id = ? AND retired = 0",
        this.#now(),
        projectId,
        agentId,
      );
      this.#store.run(
        "DELETE FROM agent_context WHERE project_id = ? AND agent_id = ?",
        projectId,
        agentId,
      );
      this.#store.run(
        `UPDATE participant SET session_id = NULL
          WHERE agent_id = ? AND session_id IS NOT NULL AND conversation_id IN (${SHARED_CHATS} AND c.project_id = ?)`,
        agentId,
        projectId,
      );
    });

    return records;
  }

  retireAgent(agentId: string, working: readonly string[]): SessionRecord[] {
    const { sql, ids } = except(working);
    const records = this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE agent_id = ? AND retired = 0${sql}`,
        agentId,
        ...ids,
      )
      .map(recordOf);
    this.#store.transaction(() => {
      this.#store.run(
        `UPDATE session SET retired = 1, updated_at = ? WHERE agent_id = ? AND retired = 0${sql}`,
        this.#now(),
        agentId,
        ...ids,
      );
      // The next wake makes a session on the new runtime and points the member at it. Its mark
      // goes back to the start with it: the new runtime's session was told nothing of what was
      // said here, so the member is shown the conversation again, its own replies among it.
      this.#store.run(
        `UPDATE participant SET session_id = NULL, last_seq = 0
          WHERE agent_id = ? AND conversation_id NOT IN (${SHARED_CHATS})`,
        agentId,
      );
      // In a project whose chats share the agent's context there is no session to point at until
      // its next turn makes one. The mark stays: it is how far the agent was shown that chat, and
      // the instance made next is told that much of the other chats as background.
      this.#store.transaction(() => {
        this.#store.run(
          `UPDATE participant SET session_id = NULL
            WHERE agent_id = ? AND session_id IS NOT NULL AND conversation_id IN (${SHARED_CHATS})`,
          agentId,
        );
        this.#store.run(
          "DELETE FROM agent_context WHERE agent_id = ?",
          agentId,
        );
      });
    });

    return records;
  }

  remodel(
    agentId: string,
    model: string | null,
    working: readonly string[],
  ): void {
    const { sql, ids } = except(working);
    this.#store.run(
      `UPDATE session SET model = ? WHERE agent_id = ? AND retired = 0${sql}`,
      model,
      agentId,
      ...ids,
    );
  }

  saveModel(id: string, model: string | null): void {
    this.#store.run("UPDATE session SET model = ? WHERE id = ?", model, id);
  }

  retireMember(record: SessionRecord): void {
    const { conversationId, agentId } = record;
    this.#store.transaction(() => {
      this.retire(record.id);
      // A run's session is its task's, not a conversation's; one that was a member's side after
      // all takes its mark back to the start as `retireAgent` does for the sides it retires
      // itself, so the member is told the conversation again. Only while the member still points
      // here: a session it was moved on to since is not this one's to undo.
      if (conversationId !== null)
        this.#store.run(
          "UPDATE participant SET session_id = NULL, last_seq = 0 WHERE conversation_id = ? AND agent_id = ? AND session_id = ?",
          conversationId,
          agentId,
          record.id,
        );
    });
  }

  /** Publish the in-memory launch only when the stream and its options both committed. */
  saveLaunch(
    record: SessionRecord,
    nativeId: string,
    remoteSeq: number | null,
    launch: Omit<StoredLaunchContextSources, "observedAt">,
  ): void {
    const next = { ...record, usageSeq: null };
    if (next.runtime === "codex") next.chargedUsage = null;
    this.#store.transaction(() => {
      this.#saveStream(next, nativeId, remoteSeq);
      this.#saveLaunchContextSources(next.id, {
        ...launch,
        observedAt: next.updatedAt,
      });
    });
    Object.assign(record, next);
  }

  #saveStream(
    record: SessionRecord,
    nativeId: string,
    openRemoteSeq: number | null,
  ): void {
    // What the runtime calls it is how the conversation is continued next time.
    // Also align `remote_seq` with the newly opened daemon stream so a stale cursor from an
    // earlier disposed daemon process can never hide events of the new stream on restart.
    const nativeChanged =
      record.nativeId !== null && record.nativeId !== nativeId;
    record.nativeId = nativeId;
    record.remoteSeq = openRemoteSeq;
    if (nativeChanged) {
      record.nativeSessionFile = null;
      record.nativeFileVerifiedAt = null;
    }
    record.updatedAt = this.#now();
    const { changes } = this.#store.run(
      "UPDATE session SET native_id = ?, native_session_file = CASE WHEN ? THEN NULL ELSE native_session_file END, native_file_verified_at = CASE WHEN ? THEN NULL ELSE native_file_verified_at END, context_breakdown_json = CASE WHEN ? THEN NULL ELSE context_breakdown_json END, context_breakdown_at = CASE WHEN ? THEN NULL ELSE context_breakdown_at END, updated_at = ?, remote_seq = ?, usage_seq=NULL, charged_usage=CASE WHEN runtime='codex' THEN NULL ELSE charged_usage END WHERE id = ?",
      nativeId,
      nativeChanged ? 1 : 0,
      nativeChanged ? 1 : 0,
      nativeChanged ? 1 : 0,
      nativeChanged ? 1 : 0,
      record.updatedAt,
      openRemoteSeq,
      record.id,
    );
    if (!changes) throw new Error("Session removed during launch");
  }

  replace(record: SessionRecord): SessionRecord {
    const now = this.#now();
    const next: SessionRecord = {
      ...record,
      id: newId(),
      // What the runtime's new conversation will be told, and for which chat, is not yet known.
      spokeIn: null,
      nativeId: null,
      nativeSessionFile: null,
      nativeFileVerifiedAt: null,
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE session SET retired = 1, updated_at = ? WHERE id = ?",
        now,
        record.id,
      );
      this.insert(next);
      // The member keeps the new session, and its mark goes back to the start: this one was told
      // nothing of what was said before it, so its next wake is shown the conversation again.
      if (record.conversationId !== null)
        this.#store.run(
          "UPDATE participant SET session_id = ?, last_seq = 0 WHERE conversation_id = ? AND agent_id = ?",
          next.id,
          record.conversationId,
          record.agentId,
        );
      // The instance of a context moves the same way: it is the context's current one now, and
      // every chat of the project's mark on the agent starts over with it.
      if (record.projectId !== null) {
        this.#store.run(
          "UPDATE agent_context SET session_id = ? WHERE session_id = ?",
          next.id,
          record.id,
        );
        this.#store.run(
          "UPDATE participant SET session_id = ?, last_seq = 0 WHERE agent_id = ? AND session_id = ?",
          next.id,
          record.agentId,
          record.id,
        );
      }
    });

    return next;
  }

  linkRun(id: string, thread: string, span: string, run: string): void {
    this.#store.run(
      "INSERT OR IGNORE INTO usage_turn(session_id,thread_id,turn_id,task_run_id) VALUES(?,?,?,?)",
      id,
      thread,
      span,
      run,
    );
  }

  finishUsage(id: string, foldId: string, end: RunEnd): void {
    if (end.status !== "completed") {
      this.#store.run(
        "UPDATE usage SET status=?,error=? WHERE id=(SELECT max(id) FROM usage WHERE session_id=? AND request_key LIKE ?)",
        end.status === "failed" ? "error" : "aborted",
        end.status === "failed" ? end.error : null,
        id,
        foldId + ":%",
      );
    }
  }

  reconcile(
    record: SessionRecord,
    requests: readonly NativeUsage[],
    runId: string | null,
  ): boolean {
    const cutoff = this.#now() - RETENTION_MS;
    if (
      reconcileRequests(
        this.#store,
        this.#pricing,
        record,
        requests.filter((r) => r.at >= cutoff),
        runId,
      )
    ) {
      this.#onUsage?.(record);
      return true;
    }

    return false;
  }

  setTaskSessionTitle(
    record: SessionRecord,
    title: string,
    source: "session" | "model",
  ): boolean {
    const { changes } = this.#store.run(
      `UPDATE session SET session_title = ? WHERE id = ? AND retired = 0 AND session_title IS NOT ?
       AND (session_title IS NULL OR ? = 'session')`,
      title,
      record.id,
      title,
      source,
    );

    return changes > 0;
  }

  retire(id: string): void {
    this.#store.run(
      "UPDATE session SET retired = 1, updated_at = ? WHERE id = ?",
      this.#now(),
      id,
    );
  }
}
