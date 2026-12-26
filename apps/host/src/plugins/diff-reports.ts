import type { PluginActionContext } from "@yuki/client-contracts";
import { type Args, Refusal } from "../wire";
import type { PluginWorkspaceService } from "./types";

export function diffReportQuery<Report>(store: {
  findReport(
    taskId: string,
    directoryId: string,
    baseRef: string,
    headSha: string,
  ): Report | null;
  latestReport(taskId: string, directoryId?: string): Report | null;
}) {
  return (args: Args) => {
    const taskId = args.string("taskId");
    const directoryId = args.optionalString("directoryId");
    const baseRef = args.optionalString("baseRef");
    const headSha = args.optionalString("headSha");
    // A miss for a complete revision must not show an unrelated, newer report.
    const report =
      directoryId && baseRef && headSha
        ? store.findReport(taskId, directoryId, baseRef, headSha)
        : store.latestReport(taskId, directoryId);
    return { report };
  };
}

export interface DiffTarget {
  taskId: string;
  directoryId?: string;
  committed?: string;
}

export function diffTarget(args: Args): DiffTarget {
  const taskId = args.string("taskId");
  const directoryId = args.optionalString("directoryId");
  const committed = args.optionalString("committed");
  return {
    taskId,
    ...(directoryId === undefined ? {} : { directoryId }),
    ...(committed === undefined ? {} : { committed }),
  };
}

export function diffAction(
  workspace: PluginWorkspaceService,
  context: PluginActionContext,
  command: "/review" | "/explain",
) {
  const taskId = workspace.resolveTaskId(context);
  if (!taskId) {
    throw new Refusal(
      "task_required",
      `Open a task or task workspace before running ${command}.`,
    );
  }
  const { directoryId, committed, args = "" } = context;
  const path = args.replace(/(?:^|\s)--force(?=\s|$)/gu, "");
  return {
    target: {
      taskId,
      ...(directoryId === undefined ? {} : { directoryId }),
      ...(committed === undefined ? {} : { committed }),
      force: context.force === true || path !== args,
    },
    path: context.path ?? (path.trim() || undefined),
  };
}
