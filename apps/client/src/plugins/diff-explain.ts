import type {
  DiffExplainReport,
  PluginActionView,
} from "@yuki/client-contracts";
import { uiText } from "../i18n";
import {
  cachedExplainReport,
  invokePluginAction,
  isDiffExplainReport,
  isPluginActionActive,
  rememberExplainReport,
  type ClientHost,
} from "./triggers";

const DIFF_EXPLAIN_ACTION_ID = "yuki.diff-explain:run";

export function isDiffExplainEnabled(host: ClientHost): boolean {
  return isPluginActionActive(host, DIFF_EXPLAIN_ACTION_ID);
}

/** Label override used inside the line-selection annotation slot. */
export function diffExplainSelectionLabel(
  action: PluginActionView,
): string | undefined {
  return action.id === DIFF_EXPLAIN_ACTION_ID
    ? uiText("pluginActionExplainSelection")
    : undefined;
}

/** Fetch or generate the logical-layer walkthrough for a task workspace. */
export async function ensureTaskDiffExplain(
  host: ClientHost,
  input: {
    taskId: string;
    directoryId?: string;
    committed?: string;
    force?: boolean;
  },
): Promise<DiffExplainReport | undefined> {
  if (!isDiffExplainEnabled(host)) return undefined;
  if (!input.force) {
    const existing = cachedExplainReport(host, input.taskId, input.directoryId);
    if (existing) return existing;
  }
  const result = await invokePluginAction(host, DIFF_EXPLAIN_ACTION_ID, {
    taskId: input.taskId,
    ...(input.directoryId ? { directoryId: input.directoryId } : {}),
    ...(input.committed ? { committed: input.committed } : {}),
    ...(input.force ? { force: true } : {}),
  });
  if (result && isDiffExplainReport(result.data)) {
    rememberExplainReport(host, result.data);
    return result.data;
  }
  return undefined;
}

/** Persist per-file viewed state for a logical-layer diff walkthrough. */
export async function setDiffExplainFileViewed(
  host: ClientHost,
  report: DiffExplainReport,
  path: string,
  viewed: boolean,
): Promise<void> {
  try {
    const reply = await host.call<{ viewedFiles: string[] }>(
      "diffExplain",
      "setViewed",
      {
        taskId: report.taskId,
        directoryId: report.directoryId,
        baseRef: report.baseRef,
        headSha: report.headSha,
        path,
        viewed,
      },
    );
    rememberExplainReport(host, {
      ...report,
      viewedFiles: reply.viewedFiles,
    });
  } catch {
    // Non-fatal: keep existing viewed state on error.
  }
}
