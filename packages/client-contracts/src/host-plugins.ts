import type { WorkspaceDiffHunk, WorkspaceDiffView } from "./task-workspace";

/** Capabilities a Yuki host plugin declares upfront before activation. */
export type HostPluginCapability =
  | "history:read"
  | "storage:own"
  | "mcp:tools"
  | "prompt:note"
  | "wire:ops"
  | "ui:actions"
  | "events:read"
  | "workspace:read"
  | "review:session";

/** Named UI slots where a host plugin's declarative action can render a trigger button. */
export type PluginActionSlotId =
  | "task.review_banner"
  | "changes.toolbar"
  | "diff.toolbar"
  | "inbox.toolbar"
  | "tasks.toolbar";

/** Contextual scope where a plugin action applies. */
export type PluginActionScope =
  | "task"
  | "workspace"
  | "diff"
  | "inbox"
  | "tasks";

/**
 * Declarative action registered by an enabled host plugin.
 * One definition simultaneously drives UI action slots, Cmd/Ctrl+K command palette entries,
 * narrow/phone quick pills, and host-intercepted slash commands without client JS plugins.
 */
export interface PluginActionView {
  id: string;
  pluginId: string;
  label: string;
  labelKey?: string;
  description?: string;
  icon?: string;
  slots: PluginActionSlotId[];
  /** Host-intercepted slash command name without leading `/` (never passed to Worker CLI). */
  slash?: string;
  slashHint?: string;
  /** Whether to include in Cmd/Ctrl+K command palette. */
  palette?: boolean;
  /** Render as a compact pill on narrow/phone layouts. */
  compact?: boolean;
  scopes?: PluginActionScope[];
}

/** Context passed by the client when invoking a plugin action or slash command. */
export interface PluginActionContext {
  taskId?: string;
  conversationId?: string;
  directoryId?: string;
  projectId?: string;
  path?: string;
  committed?: string;
  from?: string | null;
  hunk?: number;
  startRow?: number;
  endRow?: number;
  line?: number;
  snippet?: string;
  lineRange?: string;
  args?: string;
  agentId?: string;
  force?: boolean;
}

/** Built-in read-only presentation protocols returned by plugin actions. */
export type PluginActionResultKind =
  | "diff_annotations"
  | "report_card"
  | "notice";

export interface PluginActionResult {
  ok: boolean;
  kind: PluginActionResultKind;
  pluginId?: string;
  actionId?: string;
  title?: string;
  summary?: string;
  data?: unknown;
  uiHint?: string;
}

/* ----------------------------------------------------- yuki.code-review */

export type CodeReviewFindingSeverity = "high" | "medium" | "low" | "info";
export type CodeReviewFindingStatus = "open" | "dismissed" | "applied";

export interface CodeReviewFinding {
  id: string;
  reportId: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  side: "new" | "old";
  severity: CodeReviewFindingSeverity;
  category: string;
  title: string;
  body: string;
  suggestion?: string;
  ruleRef?: string;
  status: CodeReviewFindingStatus;
  createdAt: number;
}

/** One host batch runs in parallel. The client waits for all batches in the selection. */
export const PULL_REQUEST_DIFF_LIMITS = {
  batchSize: 3,
  timeoutMs: 35_000,
  maxBytes: 2 * 1024 * 1024,
} as const;

/** A read-only provider snapshot. Paths are relative to this PR, never to the task checkout. */
export interface LinkedPullRequestDiff {
  url: string;
  baseSha: string;
  headSha: string;
  diffs: WorkspaceDiffView[];
  truncated: boolean;
}

export type PullRequestDiffError =
  | "unavailable"
  | "unsupported"
  | "changed"
  | "unlinked"
  | "too_large";

export interface PullRequestReviewSnapshot {
  id: string;
  sources: LinkedPullRequestDiff[];
}

export type PullRequestReviewResult =
  | PullRequestReviewSnapshot
  | { error: PullRequestDiffError; url: string };

/** Provider-qualified file identity, including the PR even for two branches of one repo. */
export function reviewSourceLabel(url: string): string {
  return url
    .replace(/^https:\/\/(?:github\.com|gitlab\.com)\//u, "")
    .replace(/\/-\/merge_requests\/([0-9]+)$/u, "!$1")
    .replace(/\/pull\/([0-9]+)$/u, "#$1");
}

/** Keep identical paths in different repositories distinct in prompts, diff rows and findings. */
export function linkedReviewDiff(
  url: string,
  diff: WorkspaceDiffView,
): WorkspaceDiffView {
  const prefix = `${reviewSourceLabel(url)}/`;
  return {
    ...diff,
    path: prefix + diff.path,
    from: diff.from === null ? null : prefix + diff.from,
  };
}

/** One file in the suggested reading order of a whole-change review. */
export interface CodeReviewStep {
  filePath: string;
  note: string;
}

export interface CodeReviewReport {
  id: string;
  taskId: string;
  directoryId: string;
  baseRef: string;
  headSha: string;
  reviewerLabel: string;
  reviewerModel: string | null;
  summary: string;
  guide?: CodeReviewStep[];
  /** False for focused or clipped reviews. Older hosts do not declare coverage. */
  complete?: boolean;
  standardsUsed: string[];
  findings: CodeReviewFinding[];
  cached: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Runtime status of one registered host plugin as shown on the wire. */
export interface HostPluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  capabilities: HostPluginCapability[];
  enabled: boolean;
  /** False when another dedicated settings surface controls activation (e.g. Memory). */
  toggleable: boolean;
  /** Optional settings section identifier managing this plugin when `toggleable` is false. */
  managedBy?: string;
}

export interface HostPluginsArgs {
  list: Record<string, never>;
  setEnabled: { pluginId: string; enabled: boolean };
  invokeAction: { actionId: string; context?: PluginActionContext };
  runSlash: { command: string; context?: PluginActionContext };
}

export interface HostPluginsResults {
  list: { plugins: HostPluginView[]; actions?: PluginActionView[] };
  setEnabled: { plugin: HostPluginView };
  invokeAction: PluginActionResult;
  runSlash: PluginActionResult;
}

/* ---------------------------------------------------- yuki.market-watch */

export const MARKET_WATCH_LIMIT = 12;
export const MARKET_INTERVALS = ["1m", "5m", "15m", "1H", "4H", "1D"] as const;
export type MarketInterval = (typeof MARKET_INTERVALS)[number];

export function isMarketSymbol(symbol: string): boolean {
  return /^[A-Z0-9]{1,20}USDT$/u.test(symbol);
}

export interface MarketQuote {
  symbol: string;
  last: number;
  /** Rolling 24-hour return as a fraction, e.g. 0.02 for +2%. */
  change24h: number;
  high24h: number;
  low24h: number;
}

/** One connection-scoped marketWatch event named quote, with exchange time in Unix milliseconds. */
export interface MarketQuoteEvent {
  quote: MarketQuote;
  /** Time of the quote, used for ordering. */
  updatedAt: number;
  /** Exchange push time, when provided separately from the quote time. */
  sentAt?: number;
}

export interface MarketSnapshotQuote extends MarketQuote {
  /** Per-contract observation time in exchange milliseconds. */
  asOf: number;
}

export interface MarketCandle {
  /** Opening time in Unix milliseconds. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Volume in base units. */
  volume: number;
}

export interface MarketWatchArgs {
  /** Replaces the current connection's symbols. An empty list stops the stream. */
  watch: { symbols: string[] };
  symbols: Record<string, never>;
  quotes: { symbols: string[] };
  candles: { symbol: string; interval: MarketInterval };
}

export interface MarketWatchResults {
  watch: { ok: true };
  symbols: { symbols: string[] };
  /** A REST response may include quotes older than the request. Both clocks are exchange milliseconds. */
  quotes: { quotes: MarketSnapshotQuote[]; updatedAt: number };
  /** At most 80 bars, oldest first. The last bar can still be forming. */
  candles: { candles: MarketCandle[] };
}

/**
 * Match Yuki's `show_widget` tool whether reported bare (`show_widget`) or under Yuki's
 * MCP bridge (`mcp__yuki__show_widget` / `yuki__show_widget`), without accepting arbitrary
 * third-party MCP server tool names.
 */
export function isShowWidgetTool(name: string): boolean {
  return (
    name === "show_widget" ||
    name === "mcp__yuki__show_widget" ||
    name === "yuki__show_widget"
  );
}

/**
 * Match Yuki's native OpenUI Lang `render_ui` tool whether reported bare (`render_ui`)
 * or under Yuki's MCP bridge (`mcp__yuki__render_ui` / `yuki__render_ui`).
 */
export function isRenderUiTool(name: string): boolean {
  return (
    name === "render_ui" ||
    name === "mcp__yuki__render_ui" ||
    name === "yuki__render_ui"
  );
}

/** Match any Yuki inline Generative UI render tool (`render_ui` or `show_widget`). */
export function isGenerativeUiTool(name: string): boolean {
  return isRenderUiTool(name) || isShowWidgetTool(name);
}

/* -------------------------------------------------- yuki.generative-ui */

export interface GenerativeUiDiffRefRequest {
  conversationId?: string;
  taskId?: string;
  directoryId?: string;
  file: string;
  hunkIndex?: number;
  fromLine?: number;
  toLine?: number;
}

export interface GenerativeUiDiffRefResult {
  file: string;
  branch: string | null;
  baseRef: string;
  headSha: string;
  binary: boolean;
  truncated: boolean;
  plus: number;
  minus: number;
  hunks: WorkspaceDiffHunk[];
}
