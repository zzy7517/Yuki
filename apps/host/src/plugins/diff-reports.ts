import { createHash, randomUUID } from "node:crypto";
import {
  parseComparisonSnapshot,
  type WorkspaceDiffView,
  type PluginActionContext,
} from "@yuki/client-contracts";
import { type Args, Refusal } from "@yuki/host-core/wire";
import type { PluginWorkspaceService, PluginWorkspaceSnapshot } from "./types";

export function diffReportQuery<Report>(store: {
  findReport(
    taskId: string,
    directoryId: string,
    baseRef: string,
    headSha: string,
  ): Report | null;
  latestReport(taskId: string, directoryId?: string): Report | null;
}) {
  return (args: Args): { report: Report | null } => {
    const taskId = args.string("taskId");
    const directoryId = args.optionalString("directoryId");
    const baseRef = args.optionalString("baseRef");
    const headSha = args.optionalString("headSha");
    // A miss for a complete revision must not show an unrelated, newer report.
    const report =
      directoryId !== undefined &&
      directoryId !== "" &&
      baseRef !== undefined &&
      baseRef !== "" &&
      headSha !== undefined &&
      headSha !== ""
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

export const MAX_REVIEW_FILES = 32;

/** Keep the report key and the reviewer's input on the same version of each file. */
export async function readReportSnapshot(
  workspace: PluginWorkspaceService,
  target: DiffTarget,
  path?: string,
  signal?: AbortSignal,
): Promise<{
  snapshot: PluginWorkspaceSnapshot;
  diffs?: readonly WorkspaceDiffView[];
}> {
  const snapshot = await workspace.readSnapshot(target);
  signal?.throwIfAborted();
  const { changes, headSha, committedSnapshot } = snapshot;
  const range = parseComparisonSnapshot(committedSnapshot);
  if (range) {
    // A committed range is immutable. Read it only on a review cache miss.
    return {
      snapshot: { ...snapshot, headSha: `${headSha}+base:${range.base}` },
    };
  }
  if (changes.length === 0) {
    return { snapshot, diffs: [] };
  }

  const hash = createHash("sha256");
  const diffs: WorkspaceDiffView[] = [];
  let reusable = !snapshot.status.truncated;
  for (let at = 0; at < changes.length; at += MAX_REVIEW_FILES) {
    const batch = await snapshot.readDiffs(
      changes.slice(at, at + MAX_REVIEW_FILES),
    );
    signal?.throwIfAborted();
    for (const diff of batch) {
      // Two different files may produce the same binary or clipped preview.
      if (diff.binary || diff.truncated) {
        reusable = false;
      }
      hash.update(JSON.stringify(diff));
      if (path === undefined ? at === 0 : diff.path === path) {
        diffs.push(diff);
      }
    }
  }
  const revision = reusable ? hash.digest("hex").slice(0, 16) : randomUUID();
  return {
    snapshot: { ...snapshot, headSha: `${headSha}:${revision}` },
    diffs,
  };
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
  workspace: {
    resolveTaskId(context: {
      taskId?: string;
      conversationId?: string;
    }): string | undefined;
  },
  context: PluginActionContext,
  command: "/review",
): {
  target: DiffTarget & { force: boolean };
  path: string | undefined;
} {
  const taskId = workspace.resolveTaskId(context);
  if (taskId === undefined || taskId === "") {
    throw new Refusal(
      "task_required",
      `Open a task or task workspace before running ${command}.`,
    );
  }
  const { directoryId, committed, args = "" } = context;
  const path = args.replaceAll(/(?:^|\s)--force(?=\s|$)/gu, "");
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
