import {
  parseComparisonSnapshot,
  type CodeReviewReport,
  type PluginActionContext,
  type PluginActionResult,
  type PluginActionView,
} from "@yuki/client-contracts";
import { isRecord, isList } from "@yuki/json";
import { signal } from "nsh";
import { showToast } from "../components/toast";
import { uiText } from "../i18n";
import type { createHost } from "../services/host";
import { hostIdentity } from "../services/host-storage-key";
import { problemText } from "../services/problem-text";

export type ClientHost = ReturnType<typeof createHost>;

export interface ActivePluginReport {
  readonly title: string;
  readonly summary?: string;
  readonly result: PluginActionResult;
}

const MAX_CACHED_REPORTS = 48;
export const CODE_REVIEW_ACTION_ID = "yuki.code-review:run";
// The independent review alone has a 60 s budget, in addition to reading the diff.
const REVIEW_TIMEOUT_MS = 120_000;

/** Built-in plugins removed from newer releases; hidden even when advertised by an older host. */
export const RETIRED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "yuki.pixel-office",
  "yuki.diff-explain",
  "yuki.triage",
]);

/** Currently open read-only report modal (from Cmd+K, slash commands, or plugin action triggers). */
export const activePluginReport = signal<ActivePluginReport | null>(null);

/**
 * Keep the working and committed reports independently for each host, task and directory.
 */
const reviewReports = signal<Record<string, CodeReviewReport>>({});

function hostKey(host: ClientHost): string {
  return hostIdentity(host.address()) ?? "default";
}

function scopeKey(
  host: ClientHost,
  taskId: string,
  directoryId?: string,
): string {
  return `${hostKey(host)}\0${taskId}\0${directoryId ?? ""}`;
}

function withBoundedEntry<T>(
  prev: Record<string, T>,
  key: string,
  value: T,
): Record<string, T> {
  const entries = Object.entries(prev).filter(([k]) => k !== key);
  entries.push([key, value]);
  while (entries.length > MAX_CACHED_REPORTS) {
    entries.shift();
  }
  return Object.fromEntries(entries);
}

export function matchesReviewSnapshot(
  report: Pick<CodeReviewReport, "headSha" | "baseRef">,
  committed: string | null,
): boolean {
  if (committed === null || committed === "") {
    return report.headSha.includes("+wt:");
  }
  const range = parseComparisonSnapshot(committed);
  return Boolean(
    range &&
      range.target === report.baseRef &&
      (report.headSha === `${range.head}+base:${range.base}` ||
        report.headSha === range.head),
  );
}

/** Unscoped task banners use the latest report. Diff views pass null for working changes. */
export function cachedReviewReport(
  host: ClientHost,
  taskId: string,
  directoryId?: string,
  committed?: string | null,
): CodeReviewReport | undefined {
  const prefix =
    directoryId !== undefined && directoryId !== ""
      ? `${scopeKey(host, taskId, directoryId)}\0`
      : scopeKey(host, taskId);
  return Object.entries(reviewReports()).findLast(
    ([key, report]) =>
      key.startsWith(prefix) &&
      (committed === undefined || matchesReviewSnapshot(report, committed)),
  )?.[1];
}

export function rememberReviewReport(
  host: ClientHost,
  report: CodeReviewReport,
): void {
  const scope = scopeKey(host, report.taskId, report.directoryId);
  const key = `${scope}\0${report.headSha.includes("+wt:") ? "working" : "committed"}`;
  reviewReports.update((prev) => withBoundedEntry(prev, key, report));
}

/** Return all active plugin actions from the host when it supports `plugins.invokeAction`. */
export function pluginActionsOf(host: ClientHost): PluginActionView[] {
  if (!host.can("plugins.invokeAction")) {
    return [];
  }
  return host
    .list<PluginActionView>("plugins", "actions")
    .filter((action) => !RETIRED_PLUGIN_IDS.has(action.pluginId));
}

export function isPluginActionActive(
  host: ClientHost,
  actionId: string,
): boolean {
  return pluginActionsOf(host).some((action) => action.id === actionId);
}

/** Whether a plugin action is scoped exclusively to task/workspace/diff contexts. */
export function isTaskOnlyPluginAction(action: PluginActionView): boolean {
  const scopes = action.scopes;
  if (!scopes || scopes.length === 0) {
    return false;
  }
  return !scopes.includes("inbox") && !scopes.includes("tasks");
}

/**
 * Look up an active host-intercepted plugin slash command matching `text`.
 * Task-only plugin slashes (`/review`) only intercept inside task chats so
 * ordinary direct chats keep native runtime slash commands intact.
 */
export function matchPluginSlash(
  host: ClientHost,
  text: string,
  options: { isTaskChat?: boolean } = {},
): { action: PluginActionView; command: string } | undefined {
  if (!host.can("plugins.runSlash")) {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\n")) {
    return undefined;
  }
  const match = /^\/([A-Za-z0-9_.:-]+)(?:\s+[\s\S]*)?$/u.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const matchedName = match[1];
  if (matchedName === "") {
    return undefined;
  }
  const name = matchedName.toLowerCase();
  const action = pluginActionsOf(host).find(
    (item) =>
      item.slash?.toLowerCase() === name &&
      (options.isTaskChat === true || !isTaskOnlyPluginAction(item)),
  );
  if (!action) {
    return undefined;
  }
  return { action, command: trimmed };
}

function cacheResultPayload(
  host: ClientHost,
  result: PluginActionResult,
): void {
  if (result.kind === "diff_annotations" && isCodeReviewReport(result.data)) {
    rememberReviewReport(host, result.data);
  }
}

export function isCodeReviewReport(value: unknown): value is CodeReviewReport {
  return (
    isRecord(value) &&
    isList(value.findings) &&
    typeof value.headSha === "string" &&
    typeof value.directoryId === "string" &&
    typeof value.taskId === "string"
  );
}

/** Invoke a declarative host plugin action and update host-scoped reactive caches. */
export async function invokePluginAction(
  host: ClientHost,
  actionId: string,
  context: PluginActionContext = {},
  options: {
    openReport?: boolean;
    /** Reject obsolete replies before publishing them to other views. */
    accept?: (result: PluginActionResult) => boolean;
  } = {},
): Promise<PluginActionResult | undefined> {
  if (!host.can("plugins.invokeAction")) {
    return undefined;
  }
  try {
    const result = await host.call(
      "plugins",
      "invokeAction",
      {
        actionId,
        context,
      },
      actionId === CODE_REVIEW_ACTION_ID
        ? { timeoutMs: REVIEW_TIMEOUT_MS }
        : undefined,
    );
    if (options.accept && !options.accept(result)) {
      return undefined;
    }
    cacheResultPayload(host, result);
    if (options.openReport === true) {
      activePluginReport.set({
        title: result.title ?? uiText("pluginReportTitle"),
        ...(result.summary === undefined ? {} : { summary: result.summary }),
        result,
      });
    }
    return result;
  } catch (error) {
    showToast({
      title: uiText("pluginActionFailed"),
      body: problemText(error),
      tone: "red",
    });
    return undefined;
  }
}

/** Execute a host-intercepted plugin slash command (never sent to Worker CLI). */
export async function invokePluginSlash(
  host: ClientHost,
  command: string,
  context: PluginActionContext = {},
): Promise<PluginActionResult | undefined> {
  if (!host.can("plugins.runSlash")) {
    return undefined;
  }
  try {
    const slashName = command
      .trim()
      .replace(/^\/+/u, "")
      .split(/\s+/u)[0]
      ?.toLowerCase();
    const isReviewSlash = slashName === "review";
    const result = await host.call(
      "plugins",
      "runSlash",
      {
        command,
        context,
      },
      isReviewSlash ? { timeoutMs: REVIEW_TIMEOUT_MS } : undefined,
    );
    cacheResultPayload(host, result);
    activePluginReport.set({
      title: result.title ?? uiText("pluginReportTitle"),
      ...(result.summary === undefined ? {} : { summary: result.summary }),
      result,
    });
    return result;
  } catch (error) {
    showToast({
      title: uiText("pluginActionFailed"),
      body: problemText(error),
      tone: "red",
    });
    return undefined;
  }
}
