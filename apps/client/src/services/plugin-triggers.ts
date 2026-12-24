import type {
  CodeReviewReport,
  DiffExplainLocalResult,
  DiffExplainReport,
  PluginActionContext,
  PluginActionResult,
  PluginActionView,
  TriageReport,
} from "@yuki/client-contracts";
import { signal } from "nsh";
import { showToast } from "../components/toast";
import { uiText } from "../i18n";
import type { createHost } from "./host";
import { problemText } from "./problem-text";

export type ClientHost = ReturnType<typeof createHost>;

export interface ActivePluginReport {
  readonly title: string;
  readonly summary?: string;
  readonly result: PluginActionResult;
}

/** Currently open read-only report modal (from Cmd+K, slash commands, or Triage/Review triggers). */
export const activePluginReport = signal<ActivePluginReport | null>(null);

/** Reactive per-task caches so actions triggered from chat, banner, or Cmd+K update diff views immediately. */
const reviewReports = signal<Record<string, CodeReviewReport>>({});
const explainReports = signal<Record<string, DiffExplainReport>>({});
const triageReport = signal<TriageReport | null>(null);

export function cachedReviewReport(
  taskId: string,
): CodeReviewReport | undefined {
  return reviewReports()[taskId];
}

export function rememberReviewReport(report: CodeReviewReport): void {
  reviewReports.update((prev) => ({ ...prev, [report.taskId]: report }));
}

export function cachedExplainReport(
  taskId: string,
): DiffExplainReport | undefined {
  return explainReports()[taskId];
}

export function rememberExplainReport(report: DiffExplainReport): void {
  explainReports.update((prev) => ({ ...prev, [report.taskId]: report }));
}

export function cachedTriageReport(): TriageReport | null {
  return triageReport();
}

export function rememberTriageReport(report: TriageReport): void {
  triageReport.set(report);
}

/** Return all active plugin actions from the host when it supports `plugins.invokeAction`. */
export function pluginActionsOf(host: ClientHost): PluginActionView[] {
  if (!host.can("plugins.invokeAction")) return [];
  return host.list<PluginActionView>("plugins", "actions");
}

export function isPluginActionActive(
  host: ClientHost,
  actionId: string,
): boolean {
  return pluginActionsOf(host).some((action) => action.id === actionId);
}

/** Look up an active host-intercepted plugin slash command matching `text` (without leading `/`). */
export function matchPluginSlash(
  host: ClientHost,
  text: string,
): { action: PluginActionView; command: string } | undefined {
  if (!host.can("plugins.runSlash")) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\n")) return undefined;
  const match = /^\/([A-Za-z0-9_.:-]+)(?:\s+[\s\S]*)?$/u.exec(trimmed);
  if (!match) return undefined;
  const name = match[1]!.toLowerCase();
  const action = pluginActionsOf(host).find(
    (item) => item.slash?.toLowerCase() === name,
  );
  if (!action) return undefined;
  return { action, command: trimmed };
}

function cacheResultPayload(result: PluginActionResult): void {
  if (!result.data || typeof result.data !== "object") return;
  if (result.kind === "diff_annotations") {
    const report = result.data as CodeReviewReport;
    if (typeof report.taskId === "string" && Array.isArray(report.findings)) {
      rememberReviewReport(report);
    }
  } else if (result.kind === "diff_groups") {
    const report = result.data as DiffExplainReport;
    if (typeof report.taskId === "string" && Array.isArray(report.layers)) {
      rememberExplainReport(report);
    }
  } else if (result.uiHint === "show_triage") {
    const report = result.data as TriageReport;
    if (Array.isArray(report.candidates)) {
      rememberTriageReport(report);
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

export function isDiffExplainReport(
  value: unknown,
): value is DiffExplainReport {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as DiffExplainReport).layers) &&
    typeof (value as DiffExplainReport).taskId === "string"
  );
}

export function isTriageReport(value: unknown): value is TriageReport {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as TriageReport).candidates) &&
    typeof (value as TriageReport).scannedTasks === "number"
  );
}

export function isLocalExplainResult(
  value: unknown,
): value is DiffExplainLocalResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as DiffExplainLocalResult).explanation === "string" &&
    typeof (value as DiffExplainLocalResult).path === "string"
  );
}

/** Invoke a declarative host plugin action and update local reactive caches. */
export async function invokePluginAction(
  host: ClientHost,
  actionId: string,
  context: PluginActionContext = {},
  options: { openReport?: boolean } = {},
): Promise<PluginActionResult | undefined> {
  if (!host.can("plugins.invokeAction")) return undefined;
  try {
    const result = await host.call("plugins", "invokeAction", {
      actionId,
      context,
    });
    cacheResultPayload(result);
    if (options.openReport) {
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
  if (!host.can("plugins.runSlash")) return undefined;
  try {
    const result = await host.call("plugins", "runSlash", {
      command,
      context,
    });
    cacheResultPayload(result);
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
