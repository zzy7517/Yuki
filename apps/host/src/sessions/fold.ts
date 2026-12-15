/*
 * What a runtime did, retold in the message shapes the clients read (`AgentMessage`).
 *
 * Ported from eta's translator (`packages/eta-runtime-oar/src/translate.ts`, 0xfe-project/eta,
 * MIT; see VENDORED.md), which folds oar's events for eta's own kernel; this one keeps the rows
 * itself, because this host has no kernel.
 *
 * oar reports one fact per event: a piece of text, a tool call that started, its input, its end,
 * the turn's end, usage. A session hears runs as turns: a turn is one or more assistant messages
 * (its text, its thinking, its tool calls) and the results of those calls. So this folds the
 * runtime's facts into that shape as they arrive:
 *
 * - The first text, thought or tool call opens an assistant message; each fact after it grows the
 *   message it belongs to.
 * - The message ends when one of its tool calls comes back, when the runtime starts a message
 *   under another id, or when the turn ends. Ending it commits the row; a call's end also writes
 *   the tool-result row.
 * - Only the root agent's facts become the transcript. A runtime's own subagent works inside one
 *   of the root's tool calls, so its steps ride on that call's result as `details.children`.
 * - Usage is a running total from oar; a message costs what the total grew by since the last one.
 *   Child agent usage, session-wide `UsageReport.total` excess (subagents, sidechains, compaction),
 *   per-report `cacheWriteByTtl["1h"]`, and trailing usage arriving after the last open message has
 *   already closed are all accounted without double-counting.
 */
import type {
  CredentialProblem,
  Event,
  FailureClass,
  TokenTotals,
  ToolOutputPart,
  UsageReport,
} from "@botiverse/oar";
import type {
  AgentMessage,
  AssistantMessage,
  JsonValue,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@eta/client-contracts";

type ToolResultContent = ToolResultMessage["content"];

/** A step a runtime's subagent took inside a root call: a tool it ran, or what it said. */
export type ChildStep =
  | {
      kind: "tool";
      id: string;
      name: string;
      input?: string;
      status: "running" | "completed" | "failed";
      output?: string;
      outputTruncated?: true;
      exitCode?: number | null;
    }
  | { kind: "text"; text: string };

/**
 * What a root call's tool result carries beside its content; absent when there is nothing. Plain
 * JSON, because it is stored with the row.
 */
type ToolResultDetails = {
  exitCode?: number | null;
  children?: ChildStep[];
};

/** A subagent can run long; the log needs its shape, not every step or every byte. */
const MAX_CHILD_STEPS = 200;
const MAX_CHILD_OUTPUT = 4000;

/** What a run ended as, and why when it failed. */
export type RunEnd =
  | { status: "completed" }
  | { status: "aborted" }
  | {
      status: "failed";
      /** The runtime's own words, as they came: for the log and whoever looks further. */
      error: string;
      /** oar's class of the failure, when it was the runtime's turn that failed. */
      failure?: FailureClass | undefined;
      /** For a sign-in failure, which one it is when the runtime says. */
      credential?: CredentialProblem | undefined;
    };

/**
 * Persisted cumulative usage baseline for a session across turns, idle releases, and restarts.
 * Keeps root-agent `tokens` and session-wide `total` baselines separately so reconciling
 * `UsageReport.total` neither drops nor double-counts subagents/compaction.
 */
export interface ChargedBaseline {
  readonly root?: TokenTotals | undefined;
  readonly total?: TokenTotals | undefined;
  readonly children?: Record<string, TokenTotals>;
}

/**
 * Usage committed when no open assistant message existed to carry it (for example a Claude `result`
 * frame arriving after the final tool-calling message already closed, or a turn with only usage).
 */
export interface CommittedUsage {
  readonly model: string;
  readonly usage: Usage;
  readonly cacheReported: boolean;
  readonly cacheWrite1h: number | null;
  readonly status: "ok" | "error" | "aborted";
  readonly error?: string | undefined;
  readonly at: number;
}

export interface UsageDelta {
  model: string;
  usage: Usage;
  cacheReported: boolean;
  cacheWrite1h: number | null;
  thread: string;
  parent: string | null;
  turn: string | null;
  seq: number;
  at: number;
}

interface BilledAccumulator {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

function zeroBilled(): BilledAccumulator {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

function addBilled(acc: BilledAccumulator, usage: Usage): void {
  acc.input += usage.input;
  acc.output += usage.output;
  acc.cacheRead += usage.cacheRead;
  acc.cacheWrite += usage.cacheWrite;
  acc.reasoning += usage.reasoning ?? 0;
}

function isTokenTotals(value: unknown): value is TokenTotals {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TokenTotals).input === "number" &&
    typeof (value as TokenTotals).output === "number"
  );
}

/** Parse a persisted `session.charged_usage` JSON column back into a `ChargedBaseline`. */
export function parseChargedBaseline(raw: unknown): ChargedBaseline | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isTokenTotals(parsed)) return { root: parsed };
    if (typeof parsed !== "object" || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    const root = isTokenTotals(rec.root) ? rec.root : undefined;
    const total = isTokenTotals(rec.total) ? rec.total : undefined;
    const children = Object.fromEntries(
      Object.entries(rec.children ?? {}).filter(([, v]) => isTokenTotals(v)),
    ) as Record<string, TokenTotals>;
    if (
      root === undefined &&
      total === undefined &&
      !Object.keys(children).length
    )
      return null;
    return {
      ...(root === undefined ? {} : { root }),
      ...(Object.keys(children).length ? { children } : {}),
      ...(total === undefined ? {} : { total }),
    };
  } catch {
    return null;
  }
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Whether a cumulative token report has reset below the previous baseline (for example after
 * context compaction or switching to a fresh native session).
 *
 * Only input and output decide it. Cache read and write fall when a prefix expires, while the
 * running total keeps growing; treating that dip as a reset would count the whole context again.
 */
export function isCounterReset(
  before: TokenTotals | undefined,
  after: TokenTotals | undefined,
): boolean {
  if (before === undefined || after === undefined) return false;
  return (
    (after.input ?? 0) < (before.input ?? 0) ||
    (after.output ?? 0) < (before.output ?? 0)
  );
}

/**
 * What the running total grew by: the usage of whatever happened in between. A runtime that has
 * not reported a total yet has said nothing (`undefined`), which is told apart from zero.
 *
 * When a runtime's cumulative counter resets (e.g. after compaction or a fresh native session),
 * `after` is treated as a fresh delta from zero rather than clamped to 0, so tokens spent after
 * compaction are never lost.
 */
export function usageBetween(
  before: TokenTotals | undefined,
  after: TokenTotals | undefined,
): Usage | undefined {
  if (after === undefined) return undefined;
  const base = isCounterReset(before, after) ? undefined : before;
  const grew = (
    key: "input" | "output" | "reasoning" | "cacheRead" | "cacheWrite",
  ): number => Math.max(0, (after[key] ?? 0) - (base?.[key] ?? 0));
  const cacheRead = grew("cacheRead");
  const cacheWrite = grew("cacheWrite");
  // oar counts cache reads and writes as part of input; the clients count them beside it.
  const input = Math.max(0, grew("input") - cacheRead - cacheWrite);
  const output = grew("output");
  return {
    ...emptyUsage(),
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(after.reasoning === undefined ? {} : { reasoning: grew("reasoning") }),
    totalTokens: input + output + cacheRead + cacheWrite,
  };
}

/** A call's arguments as an object: JSON when the runtime gave JSON, its words otherwise. */
export function argumentsOf(
  input: string | undefined,
): Record<string, JsonValue> {
  if (input === undefined || input.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(input);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, JsonValue>;
  } catch {
    // Not JSON: the runtime's words, kept as they are.
  }
  return { input };
}

/**
 * A tool result's parts as a tool-result message's content. A part oar does not recognize stays
 * in the content as its JSON too, so the model replaying the transcript still sees it.
 */
function resultContent(
  parts: readonly ToolOutputPart[] | undefined,
): ToolResultContent {
  const content: ToolResultContent = [];
  for (const part of parts ?? []) {
    if (part.type === "text") content.push({ type: "text", text: part.text });
    else if (part.type === "image")
      content.push({
        type: "image",
        data: part.data,
        mimeType: part.mediaType,
      });
    else content.push({ type: "text", text: JSON.stringify(part) });
  }
  return content;
}

interface OpenMessage {
  message: AssistantMessage;
  /** The runtime's id for the message, once it has named one. */
  nativeId: string | undefined;
}

interface PendingCall {
  name: string;
  /** The steps the runtime's subagent took inside this call, deeper subagents flattened in. */
  children: ChildStep[];
}

interface ReportedMeta {
  readonly cache: boolean;
  readonly cacheWrite1h: number | null;
}

/**
 * One run's fold: from the prompt that opened it to the turn's end. What it commits goes to
 * `take()`; trailing usage with no open assistant message goes to `takeExtraUsage()`; the message
 * still being written is `streaming()`.
 */
export class Fold {
  readonly id = crypto.randomUUID();
  readonly #runtime: string;
  #model: string;
  /** The running root total the last message was charged up to. */
  #chargedRoot: TokenTotals | undefined;
  /** The running session-wide `UsageReport.total` last accounted up to. */
  #chargedTotal: TokenTotals | undefined;
  /** Per-subagent-path running totals charged within this turn. */
  readonly #chargedChildren = new Map<string, TokenTotals>();
  /** Latest root `UsageReport.tokens` awaiting commit. */
  #reportedRoot: TokenTotals | undefined;
  /** Latest session-wide `UsageReport.total` awaiting commit. */
  #reportedTotal: TokenTotals | undefined;
  /** Latest child-path `UsageReport.tokens` awaiting commit. */
  readonly #reportedChildren = new Map<string, TokenTotals>();
  /** Non-cumulative 1h prompt-cache write tokens reported since the last usage drain. */
  #reportedCache1h: number | null = null;
  /** Tokens already billed via root/child paths since the last `UsageReport.total` reconciliation. */
  #billedSinceTotal: BilledAccumulator = zeroBilled();
  /** Whether at least one usage commit already happened in this turn. */
  #hadUsageInTurn = false;
  #open: OpenMessage | undefined;
  readonly #pending = new Map<string, PendingCall>();
  #rows: AgentMessage[] = [];
  #extraUsage: CommittedUsage[] = [];
  #requests: UsageDelta[] = [];
  #messageUsage: UsageDelta[] = [];
  readonly #childModels = new Map<string, string>();

  takeRequests(): UsageDelta[] {
    return this.#requests.splice(0);
  }
  /**
   * The assistant messages that committed with a usage report, whether that report told the
   * cache counters apart from the rest of the input, and any 1h cache-write split.
   */
  readonly #reportedOf = new WeakMap<object, ReportedMeta>();
  /** Timestamps only move forward, so a client can tell the streamed message from a committed one. */
  #clock = 0;

  /**
   * @param charged the total (or full baseline) charged before this run: usage is counted from the session's opening
   */
  constructor(
    runtime: string,
    model: string,
    charged: TokenTotals | ChargedBaseline | undefined,
  ) {
    this.#runtime = runtime;
    this.#model = model;
    if (charged !== undefined) {
      if (isTokenTotals(charged)) {
        this.#chargedRoot = charged;
      } else {
        this.#chargedRoot = charged.root;
        this.#chargedTotal = charged.total;
        for (const [path, tokens] of Object.entries(charged.children ?? {}))
          this.#chargedChildren.set(path, tokens);
      }
    }
    // If prior turns only reported root `tokens` (never session `total`), remember that those
    // root tokens were already billed so a later `total` frame only adds the unattributed excess.
    if (this.#chargedRoot !== undefined && this.#chargedTotal === undefined) {
      const prior = usageBetween(undefined, this.#chargedRoot);
      if (prior !== undefined) addBilled(this.#billedSinceTotal, prior);
    }
  }

  /** The model in effect, as the runtime last reported it (or as it was asked for). */
  get model(): string {
    return this.#model;
  }

  /**
   * The root total charged so far (or session total when only `total` was ever reported), for
   * callers that inspect or pass a single `TokenTotals`.
   */
  get charged(): TokenTotals | undefined {
    return this.#chargedRoot ?? this.#chargedTotal;
  }

  /** Full persisted baseline (root + session total) for the next turn or after a restart. */
  get chargedBaseline(): ChargedBaseline | undefined {
    if (
      this.#chargedRoot === undefined &&
      this.#chargedTotal === undefined &&
      !this.#chargedChildren.size
    )
      return undefined;
    return {
      ...(this.#chargedRoot === undefined ? {} : { root: this.#chargedRoot }),
      ...(this.#chargedChildren.size
        ? { children: Object.fromEntries(this.#chargedChildren) }
        : {}),
      ...(this.#chargedTotal === undefined
        ? {}
        : { total: this.#chargedTotal }),
    };
  }

  /** The assistant message being written, by reference: the same object for as long as it is. */
  get open(): AssistantMessage | undefined {
    return this.#open?.message;
  }

  /** Whether a committed assistant message came with a usage report, so its `usage` is a fact and not a zero. */
  reported(message: AgentMessage): boolean {
    return this.#reportedOf.has(message);
  }

  /**
   * Whether a message that reported usage told the cache counters apart: then its cache numbers
   * are facts, and not a runtime that counts cache reads as part of the input and says no more.
   */
  reportedCache(message: AgentMessage): boolean {
    return this.#reportedOf.get(message)?.cache === true;
  }

  /** The 1-hour cache-write portion of `message.usage.cacheWrite`, or null when TTL was not split. */
  cacheWrite1h(message: AgentMessage): number | null {
    return this.#reportedOf.get(message)?.cacheWrite1h ?? null;
  }

  /** The rows committed since the last `take()`. */
  take(): AgentMessage[] {
    const rows = this.#rows;
    this.#rows = [];
    return rows;
  }

  /** Trailing/unattached usage committed without an open assistant message since the last call. */
  takeExtraUsage(): CommittedUsage[] {
    const extra = this.#extraUsage;
    this.#extraUsage = [];
    return extra;
  }

  /** The assistant message being written, while one is. */
  streaming(): AssistantMessage | undefined {
    const open = this.#open;
    return open === undefined ? undefined : structuredClone(open.message);
  }

  /** The run took words the user put into it (a steer). */
  user(text: string, at = this.#stamp()): UserMessage {
    const message: UserMessage = { role: "user", content: text, timestamp: at };
    this.#rows.push(message);
    return message;
  }

  see(event: Event): void {
    if (event.agentPath.length > 0) {
      if (event.kind === "model")
        this.#childModels.set(JSON.stringify(event.agentPath), event.model);
      else if (event.kind === "usage") {
        this.#recordUsageEvent(event);
      } else {
        this.#seeChild(event);
      }
      return;
    }
    switch (event.kind) {
      case "text_delta":
        this.#text(event.text, event.messageId);
        break;
      case "reasoning":
        if (event.content.kind === "text")
          this.#thinking(event.content.text, event.messageId);
        else if (event.content.kind === "redacted")
          this.#thinking("", event.messageId, true);
        break;
      case "tool_call_started":
        this.#callStarted(event.callId, event.tool, event.input);
        break;
      case "tool_call_input":
        this.#callInput(event.callId, event.input);
        break;
      case "tool_call_ended":
        this.#callEnded(
          event.callId,
          event.content,
          event.result === "failed",
          event.exitCode,
        );
        break;
      case "usage":
        this.#recordUsageEvent(event);
        break;
      case "model":
        this.#model = event.model;
        break;
      default:
        break;
    }
  }

  /**
   * The run's turn ended: the message in flight ends with it. Any usage reported after the last
   * open message already closed (such as Claude's final `result` frame or subagent/compaction
   * excess) is flushed via `takeExtraUsage()`. A call that never came back gets a result that says
   * so, or the transcript would hold a call nobody answered.
   */
  end(end: RunEnd): void {
    const stopReason: AssistantMessage["stopReason"] =
      end.status === "aborted"
        ? "aborted"
        : end.status === "failed"
          ? "error"
          : "stop";
    const errorMessage = end.status === "failed" ? end.error : undefined;
    this.#close(stopReason, errorMessage);
    // Flush any usage that arrived when `#open` was undefined (e.g. turn tail / `result` frame
    // after the final tool call closed, or a turn that emitted only usage).
    const trailing = this.#takeUsage();
    if (trailing !== undefined) {
      const hasNonZero =
        trailing.usage.totalTokens > 0 || (trailing.usage.reasoning ?? 0) > 0;
      if (hasNonZero || !this.#hadUsageInTurn) {
        this.#hadUsageInTurn = true;
        this.#extraUsage.push({
          model: this.#model,
          usage: trailing.usage,
          cacheReported: trailing.cache,
          cacheWrite1h: trailing.cacheWrite1h,
          status:
            end.status === "failed"
              ? "error"
              : end.status === "aborted"
                ? "aborted"
                : "ok",
          ...(errorMessage === undefined ? {} : { error: errorMessage }),
          at: this.#stamp(),
        });
      }
    }
    for (const [callId, call] of [...this.#pending]) {
      this.#result(
        callId,
        call,
        [
          {
            type: "text",
            text:
              end.status === "aborted"
                ? "The call was stopped with the turn."
                : end.status === "failed"
                  ? "The call ended with the failed turn."
                  : "The runtime reported no result for this call.",
          },
        ],
        true,
        {},
      );
    }
  }

  #stamp(): number {
    this.#clock = Math.max(Date.now(), this.#clock + 1);
    return this.#clock;
  }

  /** Derived Codex sessions have their own counters and turn lifecycle. */
  child(event: Event, parent: string): void {
    if (event.kind === "model")
      this.#childModels.set(event.sessionId, event.model);
    if (event.kind === "usage") this.#recordUsageEvent(event, parent);
  }

  #recordUsageEvent(
    event: Extract<Event, { kind: "usage" }>,
    parent?: string,
  ): void {
    const report = event.usage;
    const agentPath = parent ? [event.sessionId] : event.agentPath;
    if (report.tokens !== undefined) {
      if (agentPath.length === 0) {
        this.#reportedRoot = report.tokens;
      } else {
        this.#reportedChildren.set(JSON.stringify(agentPath), report.tokens);
      }
    }
    if (report.total !== undefined) {
      this.#reportedTotal = report.total;
    }
    if (report.cacheWriteByTtl !== undefined) {
      const oneHour = report.cacheWriteByTtl["1h"];
      const add =
        typeof oneHour === "number" && Number.isFinite(oneHour) && oneHour > 0
          ? oneHour
          : 0;
      this.#reportedCache1h = (this.#reportedCache1h ?? 0) + add;
    }
    const part = this.#delta();
    if (!part) return;
    const childKey = JSON.stringify(agentPath);
    const child = agentPath.length > 0;
    const delta: UsageDelta = {
      model:
        this.#childModels.get(parent ? event.sessionId : childKey) ??
        this.#model,
      usage: part.usage,
      cacheReported: part.cache,
      cacheWrite1h: part.cacheWrite1h,
      thread: parent || !child ? event.sessionId : childKey,
      parent: parent ?? (child ? event.sessionId : null),
      turn: event.spanId ?? null,
      seq: event.seq,
      at: event.receivedAt,
    };
    this.#messageUsage.push(delta);
    if (delta.usage.totalTokens > 0) this.#requests.push(delta);
  }

  // The transcript can span many observations. Only the transcript consumes
  // this sum. The ledger takes each delta with its original model and path.
  #takeUsage() {
    if (!this.#messageUsage.length) return;
    const usage = emptyUsage();
    let cache = false;
    let cacheWrite1h: number | null = null;
    for (const part of this.#messageUsage.splice(0)) {
      const u = part.usage;
      usage.input += u.input;
      usage.output += u.output;
      usage.cacheRead += u.cacheRead;
      usage.cacheWrite += u.cacheWrite;
      usage.totalTokens += u.totalTokens;
      if (u.reasoning !== undefined)
        usage.reasoning = (usage.reasoning ?? 0) + u.reasoning;
      cache ||= part.cacheReported;
      if (part.cacheWrite1h !== null)
        cacheWrite1h = (cacheWrite1h ?? 0) + part.cacheWrite1h;
    }
    return { usage, cache, cacheWrite1h };
  }

  #delta():
    | { usage: Usage; cache: boolean; cacheWrite1h: number | null }
    | undefined {
    const hasRoot = this.#reportedRoot !== undefined;
    const hasTotal = this.#reportedTotal !== undefined;
    const hasChildren = this.#reportedChildren.size > 0;
    if (!hasRoot && !hasTotal && !hasChildren) {
      this.#reportedCache1h = null;
      return undefined;
    }

    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let reasoning = 0;
    let hasReasoning = false;
    let cache = false;

    const addPart = (delta: Usage): void => {
      input += delta.input;
      output += delta.output;
      cacheRead += delta.cacheRead;
      cacheWrite += delta.cacheWrite;
      if (delta.reasoning !== undefined) {
        reasoning += delta.reasoning;
        hasReasoning = true;
      }
    };

    // 1. Root agent running total delta.
    if (this.#reportedRoot !== undefined) {
      const report = this.#reportedRoot;
      this.#reportedRoot = undefined;
      if (report.cacheRead !== undefined || report.cacheWrite !== undefined)
        cache = true;
      const reset = isCounterReset(this.#chargedRoot, report);
      if (reset && this.#chargedTotal === undefined) {
        this.#billedSinceTotal = zeroBilled();
      }
      const delta = usageBetween(this.#chargedRoot, report)!;
      this.#chargedRoot = reset
        ? { ...report }
        : { ...this.#chargedRoot, ...report };
      addPart(delta);
      addBilled(this.#billedSinceTotal, delta);
    }

    // 2. Child agent-path running total deltas (subagents reporting their own tokens).
    if (this.#reportedChildren.size > 0) {
      for (const [pathKey, report] of this.#reportedChildren) {
        if (report.cacheRead !== undefined || report.cacheWrite !== undefined)
          cache = true;
        const prev = this.#chargedChildren.get(pathKey);
        const reset = isCounterReset(prev, report);
        const delta = usageBetween(prev, report)!;
        this.#chargedChildren.set(
          pathKey,
          reset ? { ...report } : { ...prev, ...report },
        );
        addPart(delta);
        addBilled(this.#billedSinceTotal, delta);
      }
      this.#reportedChildren.clear();
    }

    // 3. Session-wide `UsageReport.total` reconciliation: add only the unattributed excess
    // beyond what root + child paths already billed since the last `total` baseline.
    if (this.#reportedTotal !== undefined) {
      const report = this.#reportedTotal;
      this.#reportedTotal = undefined;
      if (report.cacheRead !== undefined || report.cacheWrite !== undefined)
        cache = true;
      const reset = isCounterReset(this.#chargedTotal, report);
      const totalDelta = usageBetween(this.#chargedTotal, report)!;
      this.#chargedTotal = reset
        ? { ...report }
        : { ...this.#chargedTotal, ...report };

      const excessInput = Math.max(
        0,
        totalDelta.input - this.#billedSinceTotal.input,
      );
      const excessOutput = Math.max(
        0,
        totalDelta.output - this.#billedSinceTotal.output,
      );
      const excessCacheRead = Math.max(
        0,
        totalDelta.cacheRead - this.#billedSinceTotal.cacheRead,
      );
      const excessCacheWrite = Math.max(
        0,
        totalDelta.cacheWrite - this.#billedSinceTotal.cacheWrite,
      );
      input += excessInput;
      output += excessOutput;
      cacheRead += excessCacheRead;
      cacheWrite += excessCacheWrite;
      if (totalDelta.reasoning !== undefined) {
        const excessReasoning = Math.max(
          0,
          totalDelta.reasoning - this.#billedSinceTotal.reasoning,
        );
        reasoning += excessReasoning;
        hasReasoning = true;
      }
      this.#billedSinceTotal = zeroBilled();
    }

    const raw1h = this.#reportedCache1h;
    this.#reportedCache1h = null;
    const cacheWrite1h =
      raw1h === null ? null : Math.min(Math.max(0, raw1h), cacheWrite);

    const usage: Usage = {
      ...emptyUsage(),
      input,
      output,
      cacheRead,
      cacheWrite,
      ...(hasReasoning ? { reasoning } : {}),
      totalTokens: input + output + cacheRead + cacheWrite,
    };
    return { usage, cache, cacheWrite1h };
  }

  #ensure(nativeId: string | undefined): OpenMessage {
    const open = this.#open;
    if (open !== undefined) {
      // A message under another id is the runtime's next message, not more of this one.
      if (
        nativeId === undefined ||
        open.nativeId === undefined ||
        open.nativeId === nativeId
      ) {
        open.nativeId ??= nativeId;
        return open;
      }
      this.#close("stop");
    }
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: `oar-${this.#runtime}`,
      provider: this.#runtime,
      model: this.#model,
      usage: emptyUsage(),
      stopReason: "stop",
      timestamp: this.#stamp(),
    };
    this.#open = { message, nativeId };
    return this.#open;
  }

  #text(text: string, nativeId: string | undefined): void {
    const open = this.#ensure(nativeId);
    const blocks = open.message.content;
    const last = blocks[blocks.length - 1];
    if (last?.type !== "text") blocks.push({ type: "text", text: "" });
    (blocks[blocks.length - 1] as TextContent).text += text;
  }

  #thinking(
    text: string,
    nativeId: string | undefined,
    redacted = false,
  ): void {
    const open = this.#ensure(nativeId);
    const blocks = open.message.content;
    const last = blocks[blocks.length - 1];
    if (last?.type !== "thinking" || redacted)
      blocks.push({
        type: "thinking",
        thinking: "",
        ...(redacted ? { redacted: true } : {}),
      });
    (blocks[blocks.length - 1] as ThinkingContent).thinking += text;
  }

  #callStarted(callId: string, tool: string, input: string | undefined): void {
    const open = this.#ensure(undefined);
    open.message.content.push({
      type: "toolCall",
      id: callId,
      name: tool,
      arguments: argumentsOf(input),
    });
    this.#pending.set(callId, { name: tool, children: [] });
  }

  #callIndex(callId: string): number {
    return (
      this.#open?.message.content.findIndex(
        (block) => block.type === "toolCall" && block.id === callId,
      ) ?? -1
    );
  }

  /** The whole input once the runtime has it, in place of the fragments it started with. */
  #callInput(callId: string, input: string): void {
    const index = this.#callIndex(callId);
    const open = this.#open;
    if (open === undefined || index < 0) return;
    (open.message.content[index] as ToolCall).arguments = argumentsOf(input);
  }

  #callEnded(
    callId: string,
    said: readonly ToolOutputPart[] | undefined,
    failed: boolean,
    exitCode: number | null | undefined,
  ): void {
    // The call came back: the message that made it is over.
    if (this.#callIndex(callId) >= 0) this.#close("toolUse");
    const call = this.#pending.get(callId);
    if (call === undefined) return;
    this.#result(callId, call, resultContent(said), failed, {
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }

  #result(
    callId: string,
    call: PendingCall,
    content: ToolResultContent,
    isError: boolean,
    reported: ToolResultDetails,
  ): void {
    this.#pending.delete(callId);
    const details: ToolResultDetails = {
      ...reported,
      ...(call.children.length === 0 ? {} : { children: call.children }),
    };
    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: callId,
      toolName: call.name,
      content,
      ...(Object.keys(details).length === 0 ? {} : { details }),
      isError,
      timestamp: this.#stamp(),
    };
    this.#rows.push(result);
  }

  /** A subagent's fact, kept as a step of the root call it works inside. */
  #seeChild(event: Event): void {
    const parent = event.agentPath[0];
    const call = parent === undefined ? undefined : this.#pending.get(parent);
    if (call === undefined) return;
    const steps = call.children;
    const add = (step: ChildStep): void => {
      if (steps.length < MAX_CHILD_STEPS) steps.push(step);
    };
    const toolStep = (
      id: string,
    ): Extract<ChildStep, { kind: "tool" }> | undefined => {
      for (let at = steps.length - 1; at >= 0; at--) {
        const step = steps[at];
        if (step?.kind === "tool" && step.id === id) return step;
      }
      return undefined;
    };
    switch (event.kind) {
      case "tool_call_started":
        add({
          kind: "tool",
          id: event.callId,
          name: event.tool,
          ...(event.input === undefined ? {} : { input: event.input }),
          status: "running",
        });
        break;
      case "tool_call_input": {
        const step = toolStep(event.callId);
        if (step !== undefined) step.input = event.input;
        break;
      }
      case "tool_call_input_delta": {
        const step = toolStep(event.callId);
        if (step !== undefined)
          step.input = `${step.input ?? ""}${event.delta}`;
        break;
      }
      case "tool_call_ended": {
        const step = toolStep(event.callId);
        if (step === undefined) break;
        step.status = event.result === "failed" ? "failed" : "completed";
        const output = (event.content ?? [])
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        if (output.length > MAX_CHILD_OUTPUT) {
          step.output = output.slice(0, MAX_CHILD_OUTPUT);
          step.outputTruncated = true;
        } else if (output !== "") step.output = output;
        if (event.exitCode !== undefined) step.exitCode = event.exitCode;
        break;
      }
      case "text_delta": {
        const last = steps[steps.length - 1];
        if (last?.kind === "text") last.text += event.text;
        else add({ kind: "text", text: event.text });
        break;
      }
      default:
        break;
    }
  }

  #close(
    stopReason: AssistantMessage["stopReason"],
    errorMessage?: string,
  ): void {
    const open = this.#open;
    if (open === undefined) return;
    this.#open = undefined;
    const message = open.message;
    message.model = this.#model;
    message.stopReason =
      stopReason === "stop" &&
      message.content.some((block) => block.type === "toolCall")
        ? "toolUse"
        : stopReason;
    if (errorMessage !== undefined) message.errorMessage = errorMessage;
    const reported = this.#takeUsage();
    if (reported !== undefined) {
      this.#hadUsageInTurn = true;
      message.usage = reported.usage;
      this.#reportedOf.set(message, {
        cache: reported.cache,
        cacheWrite1h: reported.cacheWrite1h,
      });
    }
    this.#rows.push(message);
  }
}
