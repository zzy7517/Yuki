import type {
  CodeReviewReport,
  PluginActionContext,
  PluginActionResult,
  PluginActionView,
} from "@yuki/client-contracts";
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

/** Built-in plugins removed from newer releases; hidden even when advertised by an older host. */
export const RETIRED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "yuki.pixel-office",
  "yuki.diff-explain",
  "yuki.triage",
]);

/** Currently open read-only report modal (from Cmd+K, slash commands, or plugin action triggers). */
export const activePluginReport = signal<ActivePluginReport | null>(null);

/**
 * Reactive cache isolated by `(hostIdentity, taskId, directoryId)` so switching hosts
 * or multi-directory task workspaces can never leak stale findings.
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

export function cachedReviewReport(
  host: ClientHost,
  taskId: string,
  directoryId?: string,
): CodeReviewReport | undefined {
  const map = reviewReports();
  const exact = map[scopeKey(host, taskId, directoryId)];
  if (exact) {
    return exact;
  }
  if (directoryId !== undefined && directoryId !== "") {
    return map[scopeKey(host, taskId, "")];
  }
  const prefix = `${hostKey(host)}\0${taskId}\0`;
  for (const [k, value] of Object.entries(map)) {
    if (k.startsWith(prefix)) {
      return value;
    }
  }
  return undefined;
}

export function rememberReviewReport(
  host: ClientHost,
  report: CodeReviewReport,
): void {
  const key = scopeKey(host, report.taskId, report.directoryId);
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
  const name = match[1]!.toLowerCase();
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
  if (!result.data || typeof result.data !== "object") {
    return;
  }
  if (result.kind === "diff_annotations") {
    const report = result.data as CodeReviewReport;
    if (typeof report.taskId === "string" && Array.isArray(report.findings)) {
      rememberReviewReport(host, report);
    }
  }
}

export function isCodeReviewReport(value: unknown): value is CodeReviewReport {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as CodeReviewReport).findings) &&
    typeof (value as CodeReviewReport).taskId === "string"
  );
}

/** Invoke a declarative host plugin action and update host-scoped reactive caches. */
export async function invokePluginAction(
  host: ClientHost,
  actionId: string,
  context: PluginActionContext = {},
  options: { openReport?: boolean } = {},
): Promise<PluginActionResult | undefined> {
  if (!host.can("plugins.invokeAction")) {
    return undefined;
  }
  try {
    const result = await host.call("plugins", "invokeAction", {
      actionId,
      context,
    });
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
    const result = await host.call("plugins", "runSlash", {
      command,
      context,
    });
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
