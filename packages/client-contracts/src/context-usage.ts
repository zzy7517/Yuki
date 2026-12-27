/** One Host observation on a member session. Spend is accounted for separately. */
export interface ContextReading {
  session: string;
  model: string;
  runId?: string | null;
  observation?: "live" | "last-observed";
  source: "oar" | "codex-last" | "acp" | "harness";
  observedAt: number;
  compactedAt: number | null;
  used: number | null;
  window: number | null;
  reason: ContextReason | null;
}

const reasons = {
  unverified: [
    "Context reading has no reliable source",
    "上下文读数缺少可靠来源",
  ],
  missing: ["No context reading reported", "尚未上报上下文读数"],
  codexLast: [
    "No reliable last-call reading and window",
    "缺少可靠的最近调用读数或窗口",
  ],
  window: ["No valid context window", "缺少有效的上下文窗口"],
  inconsistent: ["Context reading is out of range", "上下文读数超出有效范围"],
  compacted: ["Awaiting a reading after compaction", "等待压缩后的新读数"],
  model: ["Awaiting a reading for the new model", "等待新模型的读数"],
  nativeSession: [
    "Awaiting a reading for the new runtime session",
    "等待新原生会话的读数",
  ],
} as const;

type ContextReason = keyof typeof reasons;

export function contextReason(reading: ContextReading): ContextReason | null {
  if (reading.reason) {
    return Object.hasOwn(reasons, reading.reason)
      ? reading.reason
      : "unverified";
  }
  if (
    !reading.session ||
    !reading.model ||
    !Number.isFinite(reading.observedAt) ||
    !Number.isFinite(new Date(reading.observedAt).getTime()) ||
    (reading.observation !== undefined &&
      reading.observation !== "live" &&
      reading.observation !== "last-observed") ||
    !["acp", "oar", "codex-last", "harness"].includes(reading.source) ||
    ((reading.observation === "live" ||
      (reading.observation === undefined && reading.source !== "harness")) &&
      (reading.runId === undefined ||
        reading.runId === null ||
        reading.runId === ""))
  ) {
    return "unverified";
  }
  const { used, window } = reading;
  if (reading.source === "codex-last" && (used === null || window === null)) {
    return "codexLast";
  }
  if (used === null) {
    return "missing";
  }
  if (window === null || !Number.isSafeInteger(window) || window <= 0) {
    return "window";
  }
  if (!Number.isSafeInteger(used) || used < 0 || used > window) {
    return "inconsistent";
  }
  return null;
}

function formatCompactTokens(count: number): string {
  if (count >= 999_950_000) {
    return `${(count / 1_000_000_000).toFixed(1)}B`;
  }
  if (count >= 999_950) {
    return `${(count / 1_000_000).toFixed(1)}M`;
  }
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1)}K`;
  }
  return String(Math.round(count));
}

/** All member views use the same text and unrounded fill, including for an older Host. */
export function displayContext(
  reading: ContextReading | undefined,
  session: string | null | undefined,
  locale: string,
): { label: string; shortLabel: string; detail: string; fraction: number } {
  const current = reading?.session === session ? reading : undefined;
  const reason = current ? contextReason(current) : "missing";
  const zh = locale.startsWith("zh");
  if (!current || reason !== null) {
    return {
      label: "N/A",
      shortLabel: "N/A",
      detail: `N/A · ${reasons[reason ?? "missing"][zh ? 1 : 0]}`,
      fraction: 0,
    };
  }
  const used = current.used!;
  const window = current.window!;
  const fraction = used / window;
  const approx = current.source === "harness" ? (zh ? "约 " : "≈") : "";
  const percent = `${approx}${Math.round(fraction * 100)}%`;
  return {
    label: percent,
    shortLabel: percent,
    detail: `${percent} · ${formatCompactTokens(used)} / ${formatCompactTokens(window)} tokens`,
    fraction,
  };
}

interface ReportedTokens {
  value: number;
  coverage: "complete" | "partial";
}

export type MemberSpend = Record<
  "input" | "output" | "cache",
  ReportedTokens | null
>;

/**
 * How fast a member's model writes: output tokens per second of one generation, timed from its
 * first output. `estimate` is counted from the text so far, `measured` from the output the
 * provider reported once the generation ended.
 */
export interface GenerationRate {
  tokensPerSec: number;
  basis: "estimate" | "measured";
}

function compactSpend(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1)}M`;
  }
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

export function displaySpend(
  field: ReportedTokens | null | undefined,
  locale: string,
): string {
  if (!field) {
    return "—";
  }
  const value = compactSpend(field.value);
  return field.coverage === "complete"
    ? value
    : `${value} (${locale.startsWith("zh") ? "部分" : "partial"})`;
}

/** Category of context injected by Setsuna (host-side, available across all runtimes). */
export type HostContextSourceKind =
  | "instructions"
  | "rust_acceleration"
  | "mcp_servers"
  | "additional_directories"
  | "disallowed_tools"
  | "memory"
  | "leader_overview"
  | "shared_reports"
  | "briefing"
  | "attachments";

/** Whether a host context source was observed during an actual open/turn or derived from config. */
export type HostContextSourceStatus =
  | "injected"
  | "configured"
  | "not_injected";

/** One named detail row under a host-injected context source (e.g. MCP server, directory, file). */
export interface HostContextSourceDetail {
  readonly name: string;
  readonly chars?: number;
  readonly meta?: string;
}

/** One group of host-injected context sources. Character counts are NOT model billing tokens. */
export interface HostContextSourceItem {
  readonly kind: HostContextSourceKind;
  readonly status: HostContextSourceStatus;
  /** Text character length injected by Setsuna (not exact model billing tokens). */
  readonly chars?: number;
  /** Number of entries (servers, directories, tools, reports, files/images/artifacts). */
  readonly count?: number;
  /** Concise delivery mode or sub-kind (e.g. `appendSystemPrompt`, `firstTurn`, `keptOnResume`, `transfer`, `briefing`, `task_briefing`, `review_prompt`, `slash`, `leader`, `bug_review`). */
  readonly mode?: string;
  readonly items?: readonly HostContextSourceDetail[];
}

/** Host-side injected context inventory for a session, available even when dormant or non-Claude. */
export interface SessionHostContextSources {
  readonly basis: "observed" | "configured";
  readonly runtime: string;
  readonly observedAt: number;
  /** Total character count across text-bearing host-injected sources (not model billing tokens). */
  readonly totalChars: number;
  readonly sources: readonly HostContextSourceItem[];
}

/** Lifecycle and capability status of exact runtime `Session.contextBreakdown()`. */
export type RuntimeBreakdownStatus =
  | "live"
  | "cached"
  | "available"
  | "dormant"
  | "unsupported"
  | "failed";

/** Metadata describing the exact runtime breakdown layer returned by `sessions.breakdown`. */
export interface SessionRuntimeBreakdownMeta {
  readonly status: RuntimeBreakdownStatus;
  readonly live: boolean;
  readonly supported: boolean;
  readonly cached: boolean;
  readonly observedAt: number | null;
  readonly error?: string;
}

/** Full response of `sessions.breakdown` (backward-compatible with legacy `{ breakdown }` hosts). */
export interface SessionBreakdownResult {
  readonly breakdown: unknown;
  readonly hostSources?: SessionHostContextSources;
  readonly runtimeBreakdown?: SessionRuntimeBreakdownMeta;
}
