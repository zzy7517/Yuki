import type { Event } from "@botiverse/oar";
import type {
  NativeChildCapability,
  NativeChildDetail,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
} from "@yuki/client-contracts";
import { sanitizeSecretText } from "../redact";
import {
  DEFAULT_STEP_LIMITS,
  NativeChildSteps,
  type NativeChildStepLimits,
} from "./native-child-steps";
import { clipTail } from "@yuki/host-core/text";

/** Maximum recent native children retained per parent session. */
export const MAX_NATIVE_CHILDREN = 24;

const MAX_PREVIEW_CHARS = 4096;
const MAX_LAUNCH_SUMMARY_CHARS = 280;
const MAX_PENDING_TOOL_META = 64;

export interface NativeChildLimits extends NativeChildStepLimits {
  readonly maxChildren: number;
}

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
  log: NativeChildSteps;
  sourceSeq: number;
  startedAt: number;
  updatedAt: number;
}

const address = (
  session: string,
  path: readonly string[],
  suffix?: string,
): string =>
  JSON.stringify([session, ...path, ...(suffix === undefined ? [] : [suffix])]);

function preview(text: string): string {
  return clipTail(text, MAX_PREVIEW_CHARS);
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
  if (raw === undefined || raw.trim() === "") {
    return null;
  }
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
  if (obj === null) {
    return undefined;
  }
  const prompt = trimmedString(obj.Prompt) ?? trimmedString(obj.prompt);
  const typeName =
    trimmedString(obj.TypeName) ??
    trimmedString(obj.typeName) ??
    trimmedString(obj.type);
  if (prompt === undefined && typeName === undefined) {
    return undefined;
  }
  return {
    ...(prompt === undefined ? {} : { prompt }),
    ...(typeName === undefined ? {} : { typeName }),
  };
}

function childIdOf(record: Record<string, unknown> | null): string | undefined {
  if (record === null) {
    return undefined;
  }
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
    if (part.type !== "text" || typeof part.text !== "string") {
      continue;
    }
    const match =
      /"(?:conversationId|conversation_id|childSessionId|child_session_id)"\s*:\s*"([^"\s]+)"/u.exec(
        part.text,
      );
    const id = trimmedString(match?.[1]);
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

function parseAntigravityManageInput(
  raw: string | undefined,
): AntigravityPendingManage | undefined {
  const obj = parseJsonObject(raw);
  if (obj === null) {
    return undefined;
  }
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
  if (action === undefined && conversationIds === undefined) {
    return undefined;
  }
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
  if (text === "") {
    return null;
  }

  let parsed: unknown;
  const slices = [text];
  for (const [opener, closer] of [
    ["\n[", "]"],
    ["\n{", "}"],
  ] as const) {
    const start = text.indexOf(opener);
    const end = text.lastIndexOf(closer);
    if (start !== -1 && end > start + 1) {
      slices.push(text.slice(start + 1, end + 1));
    }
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
  if (rawItems === undefined) {
    return null;
  }
  if (rawItems.length === 0) {
    return { items: [], empty: true };
  }
  const items: AntigravityListItem[] = [];
  for (const raw of rawItems) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      continue;
    }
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
  if (raw === undefined) {
    return undefined;
  }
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
  const cleanType =
    rawType !== undefined && rawType !== ""
      ? sanitizeSecretText(rawType).trim()
      : undefined;
  const rawPrompt = info?.prompt;
  let cleanPrompt: string | undefined;
  if (rawPrompt !== undefined) {
    const normalized = sanitizeSecretText(rawPrompt)
      .replaceAll(/\s+/gu, " ")
      .trim();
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

function restoredView(record: PersistedNativeChild): NativeChildView {
  return {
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
}

/** Deliver defensive copies of the same steps for live and persisted views. */
function childDetail(
  meta: NativeChildDetailMeta,
  steps: readonly NativeChildStep[],
  streamTarget: string,
  afterSeq?: number,
): NativeChildDetail {
  const visible =
    afterSeq === undefined
      ? steps
      : steps.filter((step) => step.seq > afterSeq);
  return { ...meta, streamTarget, steps: visible.map((step) => ({ ...step })) };
}

export function detailFromPersisted(
  sessionId: string,
  record: PersistedNativeChild,
  streamTarget: string,
  afterSeq?: number,
): NativeChildDetail {
  return childDetail(
    {
      sessionId,
      childKey: record.childKey,
      child: restoredView(record),
      seq: record.seq,
      live: false,
      truncated: record.truncated,
      truncationReasons: [...record.truncationReasons],
    },
    record.steps,
    streamTarget,
    afterSeq,
  );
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
    this.#limits = {
      ...DEFAULT_STEP_LIMITS,
      maxChildren: MAX_NATIVE_CHILDREN,
      ...options.limits,
    };
    this.#reattaching = options.reattaching === true;
    this.#replayFromSeq = options.replayFromSeq ?? 0;
  }

  /** Hydrate persisted children from SQLite before observing new or replayed events. */
  hydrate(records: readonly PersistedNativeChild[]): void {
    for (const rec of records) {
      this.#entries.set(rec.childKey, {
        task: restoredView(rec),
        explicitName: true,
        address: rec.address,
        call: rec.callAddress,
        log: new NativeChildSteps(this.#limits, rec),
        // Only preserve sourceSeq for replay deduplication when reattaching to the
        // exact same remote stream; a fresh local CLI launch starts OAR seq at 0.
        sourceSeq: this.#reattaching ? rec.sourceSeq : -1,
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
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
    if (entry === undefined) {
      return undefined;
    }
    return this.#toPersisted(entry);
  }

  detail(
    sessionId: string,
    childKey: string,
    streamTarget: string,
    live: boolean,
    afterSeq?: number,
  ): NativeChildDetail | undefined {
    const entry = this.#entries.get(childKey);
    if (entry === undefined) {
      return undefined;
    }
    return childDetail(
      this.#meta(sessionId, entry, live),
      entry.log.steps,
      streamTarget,
      afterSeq,
    );
  }

  #meta(sessionId: string, entry: Entry, live: boolean): NativeChildDetailMeta {
    const childKey = entry.task.id;
    return {
      sessionId,
      childKey,
      child: this.#viewOf(entry),
      seq: entry.log.seq,
      live,
      truncated: entry.log.truncationReasons.size > 0,
      truncationReasons: [...entry.log.truncationReasons],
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
        entry.log.truncate("prefix_evicted");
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
      const added = entry.log.truncate("session_gap");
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
      if (isTerminalStatus(entry.task.status)) {
        continue;
      }
      if (
        options.scope === "no_terminal_event" &&
        entry.task.noTerminalEvent !== true
      ) {
        continue;
      }
      entry.updatedAt = Math.max(entry.updatedAt, at);
      entry.log.clearToolInputs();
      entry.task.status = status;
      entry.log.appendStatus(status, at);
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
      if (event.taskType !== "agent" || event.ambient === true) {
        return [];
      }
      const parentInfo = this.#resolveParent(event, root);
      if (parentInfo === null) {
        return [];
      }

      const id = address(event.sessionId, event.agentPath, event.taskId);
      const call = address(
        event.sessionId,
        event.agentPath,
        event.toolCallId ?? event.taskId,
      );
      const explicitDescription = event.description?.trim();
      const name = preview(
        sanitizeSecretText(
          (explicitDescription ?? "") ||
            (event.nativeType ?? "") ||
            event.taskId,
        ),
      );
      const launchInfo =
        this.#runtime === "antigravity"
          ? this.#takePendingInvoke(call)
          : undefined;
      const effectiveChildSessionId =
        event.childSessionId ?? launchInfo?.childSessionId;
      const childAddress =
        effectiveChildSessionId !== undefined && effectiveChildSessionId !== ""
          ? address(effectiveChildSessionId, [])
          : call;
      const launchSummary =
        this.#runtime === "antigravity"
          ? formatAntigravitySummary(launchInfo, event.nativeType, name)
          : undefined;

      const existing = this.#entries.get(id);
      if (existing !== undefined) {
        if (
          options.fromPrefix !== true &&
          this.#reattaching &&
          event.seq <= existing.sourceSeq
        ) {
          return [];
        }
        existing.address = childAddress;
        if (event.toolCallId !== undefined && event.toolCallId !== "") {
          existing.call = call;
        }
        if (event.model !== undefined && event.model !== "") {
          existing.task.model = event.model;
        }
        if (event.background !== undefined) {
          existing.task.background = event.background;
        }
        if (explicitDescription !== undefined && explicitDescription !== "") {
          existing.task.name = name;
          existing.explicitName = true;
        }
        if (
          existing.task.summary === undefined &&
          launchSummary !== undefined
        ) {
          existing.task.summary = launchSummary;
        }
        if (parentInfo.parentId !== undefined) {
          existing.task.parentId = parentInfo.parentId;
        }
        existing.task.depth = parentInfo.depth;

        if (
          options.fromPrefix !== true &&
          isTerminalStatus(existing.task.status)
        ) {
          // Reopened as a new round under the exact same childKey without clearing previous rounds.
          existing.log.rounds += 1;
          existing.task.status = "running";
          delete existing.task.summary;
          delete existing.task.output;
          if (launchSummary !== undefined) {
            existing.task.summary = launchSummary;
          }
          existing.message = undefined;
          existing.terminalOutput = false;
          existing.log.appendStatus("running", at, undefined, event.model);
        }
        if (options.fromPrefix !== true) {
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
          ...(event.model !== undefined && event.model !== ""
            ? { model: event.model }
            : {}),
          ...(launchSummary === undefined ? {} : { summary: launchSummary }),
          ...(parentInfo.parentId === undefined
            ? {}
            : { parentId: parentInfo.parentId }),
          depth: parentInfo.depth,
          capability: cap.capability,
          ...(cap.noTerminalEvent ? { noTerminalEvent: true } : {}),
          ...(this.#runtime ? { runtime: this.#runtime } : {}),
        },
        explicitName: Boolean(explicitDescription),
        address: childAddress,
        call:
          event.toolCallId !== undefined && event.toolCallId !== ""
            ? call
            : undefined,
        log: new NativeChildSteps(this.#limits),
        sourceSeq: options.fromPrefix === true ? -1 : event.seq,
        startedAt: at,
        updatedAt: at,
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
      if (manageChanges.length > 0) {
        return manageChanges;
      }
    }

    if (!this.#entries.size) {
      return [];
    }

    if (event.kind === "task_ended" || event.kind === "task_updated") {
      const entry = this.#findTaskEntry(event);
      if (entry === undefined) {
        return [];
      }
      if (this.#reattaching && event.seq <= entry.sourceSeq) {
        return [];
      }
      this.#checkReplayGap(entry, event.seq);
      entry.sourceSeq = Math.max(entry.sourceSeq, event.seq);

      const task = entry.task;
      if (event.kind === "task_updated") {
        let reopened = false;
        if (event.status === "running" && isTerminalStatus(task.status)) {
          // Cross-round reopen: preserve all previous rounds' steps, advance round counter.
          reopened = true;
          entry.log.rounds += 1;
          delete task.output;
          delete task.summary;
          entry.message = undefined;
          entry.terminalOutput = false;
        }
        const prevStatus = task.status;
        const statusChanged =
          event.status !== undefined && event.status !== prevStatus;
        if (event.status) {
          task.status = event.status;
        }
        const backgroundChanged =
          event.background !== undefined &&
          event.background !== task.background;
        if (event.background !== undefined) {
          task.background = event.background;
        }
        // Transient progress updates (e.g. Claude `system/task_progress` "Running ...")
        // must not overwrite the stable title established at `task_started`.
        const cleanDescription = event.description?.trim();
        let nameChanged = false;
        if (
          !entry.explicitName &&
          cleanDescription !== undefined &&
          cleanDescription !== ""
        ) {
          task.name = preview(sanitizeSecretText(cleanDescription));
          entry.explicitName = true;
          nameChanged = true;
        }
        const cleanError =
          event.error !== undefined && event.error !== ""
            ? preview(sanitizeSecretText(event.error))
            : undefined;
        if (cleanError !== undefined) {
          task.summary = cleanError;
        }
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
          entry.log.appendStatus(task.status, at, cleanError);
        } else {
          entry.log.seq += 1;
        }
      } else {
        const cleanSummary =
          event.summary !== undefined && event.summary !== ""
            ? preview(sanitizeSecretText(event.summary))
            : undefined;
        // Avoid duplicating an identical terminal status transition (e.g. when both
        // `manage_subagents kill` tool_call_ended and OAR's `task_ended` fire together).
        if (
          task.status === event.status &&
          cleanSummary === undefined &&
          (event.output === undefined || event.output === "")
        ) {
          return [];
        }
        entry.updatedAt = Math.max(entry.updatedAt, at);
        entry.log.clearToolInputs();
        task.status = event.status;
        if (cleanSummary !== undefined) {
          task.summary = cleanSummary;
        }
        if (event.output !== undefined && event.output !== "") {
          const cleanOutput = sanitizeSecretText(event.output);
          task.output = preview(cleanOutput);
          entry.terminalOutput = true;
          const lastText = entry.log.lastText();
          if (lastText === undefined || lastText.text !== cleanOutput) {
            entry.log.appendText(cleanOutput, at, false);
          }
        }
        entry.log.appendStatus(event.status, at, cleanSummary);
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
        if (this.#reattaching && event.seq <= childEntry.sourceSeq) {
          return [];
        }
        this.#checkReplayGap(childEntry, event.seq);
        childEntry.sourceSeq = Math.max(childEntry.sourceSeq, event.seq);
        childEntry.updatedAt = Math.max(childEntry.updatedAt, at);
        childEntry.log.observeTool(event, at);
        const structural =
          event.kind === "tool_call_started" ||
          event.kind === "tool_call_ended";
        return [
          {
            childKey: childEntry.task.id,
            summaryChanged: structural,
            detailChanged: true,
            structural,
          },
        ];
      }
      // Fallback: parent tool call ending carries output for a non-background child.
      if (event.kind === "tool_call_ended" && event.content) {
        const call = address(event.sessionId, event.agentPath, event.callId);
        for (const entry of this.#entries.values()) {
          if (
            entry.call !== call ||
            entry.task.background === true ||
            (entry.task.output !== undefined && entry.task.output !== "")
          ) {
            continue;
          }
          if (this.#reattaching && event.seq <= entry.sourceSeq) {
            return [];
          }
          const text = event.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          if (!text) {
            return [];
          }
          const clean = sanitizeSecretText(text);
          entry.task.output = preview(clean);
          entry.sourceSeq = Math.max(entry.sourceSeq, event.seq);
          entry.updatedAt = Math.max(entry.updatedAt, at);
          if (entry.log.lastText() === undefined) {
            entry.log.appendText(clean, at, false);
          } else {
            entry.log.seq += 1;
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

    if (event.kind !== "model" && event.kind !== "text_delta") {
      return [];
    }
    const entry = this.#at(address(event.sessionId, event.agentPath));
    if (entry === undefined) {
      return [];
    }
    if (this.#reattaching && event.seq <= entry.sourceSeq) {
      return [];
    }
    this.#checkReplayGap(entry, event.seq);
    entry.sourceSeq = Math.max(entry.sourceSeq, event.seq);
    entry.updatedAt = Math.max(entry.updatedAt, at);

    if (event.kind === "model") {
      entry.task.model = event.model;
      entry.log.seq += 1;
      return [
        {
          childKey: entry.task.id,
          summaryChanged: true,
          detailChanged: true,
          structural: false,
        },
      ];
    }

    if (entry.terminalOutput === true || !event.text) {
      return [];
    }
    const cleanText = sanitizeSecretText(event.text);
    const sameMessage =
      event.messageId === undefined ||
      event.messageId === "" ||
      event.messageId === entry.message;
    const previous = sameMessage ? (entry.task.output ?? "") : "";
    if (event.messageId !== undefined && event.messageId !== "") {
      entry.message = event.messageId;
    }
    entry.task.output = preview(previous + cleanText);
    entry.log.appendText(cleanText, at, sameMessage);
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
    if (parent === undefined) {
      return null;
    }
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
    if (info !== undefined) {
      this.#pendingInvoke.delete(call);
    }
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
    if (isTerminalStatus(entry.task.status)) {
      return null;
    }
    if (this.#reattaching && eventSeq <= entry.sourceSeq) {
      return null;
    }
    this.#checkReplayGap(entry, eventSeq);
    entry.sourceSeq = Math.max(entry.sourceSeq, eventSeq);
    entry.updatedAt = Math.max(entry.updatedAt, at);
    entry.log.clearToolInputs();
    entry.task.status = status;
    entry.log.appendStatus(status, at);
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
    if (direct !== undefined) {
      return direct;
    }
    const targetAddress = address(id, []);
    for (const entry of this.#entries.values()) {
      if (entry.address === targetAddress) {
        return entry;
      }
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
        if (info !== undefined) {
          this.#rememberPendingInvoke(call, info);
        }
      } else if (this.#pendingManage.has(call)) {
        const info = parseAntigravityManageInput(event.input);
        if (info !== undefined) {
          this.#rememberManage(call, info);
        }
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
      if (event.result !== "ok") {
        return [];
      }
      if (manage.action === "kill_all") {
        const changes: NativeChildChange[] = [];
        for (const entry of this.#entries.values()) {
          const change = this.#transitionEntry(entry, "stopped", event.seq, at);
          if (change !== null) {
            changes.push(change);
          }
        }
        return changes;
      }
      if (
        manage.action === "kill" &&
        manage.conversationIds?.length !== undefined &&
        Boolean(manage.conversationIds?.length)
      ) {
        const changes: NativeChildChange[] = [];
        const touched = new Set<string>();
        for (const id of manage.conversationIds) {
          const entry = this.#findEntryByChildId(
            event.sessionId,
            event.agentPath,
            id,
          );
          if (entry === undefined || touched.has(entry.task.id)) {
            continue;
          }
          touched.add(entry.task.id);
          const change = this.#transitionEntry(entry, "stopped", event.seq, at);
          if (change !== null) {
            changes.push(change);
          }
        }
        return changes;
      }
      if (manage.action === "list") {
        const parsed = parseAntigravitySubagentList(event.content);
        if (parsed === null) {
          return [];
        }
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
          if (entry === undefined) {
            continue;
          }
          matchedKeys.add(entry.task.id);
          const terminal = mapAntigravityListState(item.state);
          if (terminal !== undefined) {
            const change = this.#transitionEntry(
              entry,
              terminal,
              event.seq,
              at,
            );
            if (change !== null) {
              changes.push(change);
            }
          }
        }
        if (parsed.empty) {
          for (const entry of this.#entries.values()) {
            if ((entry.task.depth ?? 0) !== 0) {
              continue;
            }
            const change = this.#transitionEntry(
              entry,
              "stopped",
              event.seq,
              at,
            );
            if (change !== null) {
              changes.push(change);
            }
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
    if (direct !== undefined) {
      return direct;
    }
    if (this.#runtime === "codex" || this.#runtime === "antigravity") {
      if (this.#runtime === "codex") {
        const byAddress = this.#at(address(event.sessionId, event.agentPath));
        if (byAddress !== undefined) {
          return byAddress;
        }
      }
      for (const entry of this.#entries.values()) {
        if (entry.address === address(event.taskId, [])) {
          return entry;
        }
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
      entry.log.truncate("prefix_evicted");
    }
  }

  #viewOf(entry: Entry): NativeChildView {
    const reasons = [...entry.log.truncationReasons];
    return {
      ...entry.task,
      rounds: entry.log.rounds,
      stepCount: entry.log.steps.length,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      ...(reasons.length > 0
        ? { truncated: true, truncationReasons: reasons }
        : {}),
    };
  }

  #toPersisted(entry: Entry): PersistedNativeChild {
    const view = this.#viewOf(entry);
    const reasons = [...entry.log.truncationReasons];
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
      rounds: entry.log.rounds,
      stepCount: entry.log.steps.length,
      seq: entry.log.seq,
      sourceSeq: entry.sourceSeq,
      truncated: reasons.length > 0,
      truncationReasons: reasons,
      steps: entry.log.steps.map((step) => ({ ...step })),
      address: entry.address,
      ...(entry.call === undefined ? {} : { callAddress: entry.call }),
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
    };
  }

  #at(key: string): Entry | undefined {
    for (const entry of this.#entries.values()) {
      if (entry.address === key) {
        return entry;
      }
    }
    return undefined;
  }
}
