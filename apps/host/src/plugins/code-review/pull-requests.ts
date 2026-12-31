import { createHash } from "node:crypto";
import {
  executorOf,
  linkedReviewDiff,
  MAX_TASK_PULL_REQUESTS,
  PULL_REQUEST_DIFF_LIMITS,
  reviewSourceLabel,
  type BoardTaskDetail,
  type CodeReviewReport,
  type LinkedPullRequestDiff,
  type PullRequestReviewResult,
  type PullRequestDiffError,
  type PullRequestReviewSnapshot,
} from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
import type { HostPluginContext, PluginWorkspaceService } from "../types";
import { evaluateReview } from "./evaluate";
import type { CodeReviewStore } from "./store";

// The UI displays the exact bytes the model will see, before the review finishes.
// Keep only a bounded set of recent selections; clients can never supply patch contents.
const MAX_SNAPSHOTS = 8;
const { batchSize, maxBytes } = PULL_REQUEST_DIFF_LIMITS;

type Selection = PullRequestReviewSnapshot & {
  taskId: string;
  directoryId: string;
  createdAt: number;
};

function directory(task: BoardTaskDetail, requested?: string): string {
  return requested ?? task.directoryIds?.[0] ?? task.projectId ?? "default";
}

async function checkedTask(
  workspace: PluginWorkspaceService,
  selected: Selection,
): Promise<BoardTaskDetail> {
  const task = await Promise.resolve(workspace.getTask(selected.taskId));
  if (!task) {
    throw new Refusal("unknown_task", "Unknown task");
  }
  if (
    selected.sources.some(
      (s) => task.pullRequestLinks?.includes(s.url) !== true,
    )
  ) {
    throw new Refusal(
      "pr_unlinked",
      "The linked pull requests changed. Refresh the selection.",
    );
  }
  return task;
}

async function readSelection(
  ctx: HostPluginContext,
  taskId: string,
  requested: string | undefined,
  urls: string[],
): Promise<
  | Selection
  | {
      url: string;
      error: PullRequestDiffError;
    }
> {
  if (
    urls.length === 0 ||
    urls.length > MAX_TASK_PULL_REQUESTS ||
    new Set(urls).size !== urls.length
  ) {
    throw new Refusal(
      "bad_args",
      `Select between one and ${String(MAX_TASK_PULL_REQUESTS)} distinct linked pull requests.`,
    );
  }
  const workspace = ctx.readWorkspace();
  const task = await Promise.resolve(workspace.getTask(taskId));
  if (!task) {
    throw new Refusal("unknown_task", "Unknown task");
  }
  const invalid = urls.find(
    (url) => task.pullRequestLinks?.includes(url) !== true,
  );
  if (invalid !== undefined) {
    return { url: invalid, error: "unlinked" };
  }
  const directoryId = directory(task, requested);
  const sources: LinkedPullRequestDiff[] = [];
  let bytes = 0;
  for (let i = 0; i < urls.length; i += batchSize) {
    ctx.signal.throwIfAborted();
    const batch = await Promise.all(
      urls.slice(i, i + batchSize).map(async (url) => {
        try {
          const answer = await workspace.readPullRequestDiff(
            taskId,
            url,
            requested,
          );
          if ("error" in answer) {
            return { url, error: answer.error };
          }
          if (answer.url === url) {
            return answer;
          }
        } catch {
          // Never forward CLI stderr, credentials or private checkout paths to the client.
        }
        return { url, error: "unavailable" } as const;
      }),
    );
    ctx.signal.throwIfAborted();
    for (const source of batch) {
      if ("error" in source) {
        return source;
      }
      bytes += Buffer.byteLength(JSON.stringify(source)) + 1;
      if (bytes > maxBytes) {
        return { url: source.url, error: "too_large" };
      }
      sources.push(source);
    }
  }
  const id = createHash("sha256")
    .update(JSON.stringify([taskId, directoryId, sources]))
    .digest("hex");
  const selection = { id, taskId, directoryId, sources, createdAt: Date.now() };
  await checkedTask(workspace, selection);
  return selection;
}

async function analyzeSelection(
  ctx: HostPluginContext,
  store: CodeReviewStore,
  selected: Selection,
  task: BoardTaskDetail,
): Promise<CodeReviewReport> {
  const { taskId, directoryId, sources, id: headSha } = selected;
  // The snapshot digest already covers every URL. Skip reports from the 24-finding parser.
  const baseRef = "linked-pr:v2";
  const cached = store.findReport(taskId, directoryId, baseRef, headSha, true);
  if (cached) {
    return cached;
  }
  const snapshot = {
    taskId,
    taskNumber: task.number,
    taskTitle: task.title,
    projectId: task.projectId,
    executorAgentId: executorOf(task),
    baseRef,
    headSha,
  };
  const groups = sources.map((source) => ({
    label: `${reviewSourceLabel(source.url)} (${source.baseSha}..${source.headSha})`,
    diffs: source.diffs.map((file) => linkedReviewDiff(source.url, file)),
    partial:
      source.truncated ||
      source.diffs.some((diff) => diff.truncated || diff.binary),
  }));
  const evaluation = await evaluateReview(
    ctx,
    {
      snapshot,
      diffs: groups.flatMap((group) => group.diffs),
      // A different repository's standards do not apply to this PR.
      docs: [],
      sources: groups,
    },
    groups.every((group) => !group.partial),
  );
  ctx.signal.throwIfAborted();
  await checkedTask(ctx.readWorkspace(), selected);
  return store.saveReport({
    taskId,
    directoryId,
    baseRef,
    headSha,
    ...evaluation,
  });
}

export function registerPullRequestReviews(
  ctx: HostPluginContext,
  store: CodeReviewStore,
): void {
  const recent = new Map<string, Selection>();
  const running = new Map<string, Promise<CodeReviewReport>>();
  ctx.track(() => {
    recent.clear();
    running.clear();
  });
  ctx.registerWireOp(
    "codeReview",
    "pullRequests",
    async (args): Promise<PullRequestReviewResult> => {
      const selected = await readSelection(
        ctx,
        args.string("taskId"),
        args.optionalString("directoryId"),
        args.strings("urls"),
      );
      ctx.signal.throwIfAborted();
      if ("error" in selected) {
        return selected;
      }
      recent.delete(selected.id);
      recent.set(selected.id, selected);
      if (recent.size > MAX_SNAPSHOTS) {
        const oldest = recent.keys().next();
        if (oldest.done !== true) {
          recent.delete(oldest.value);
        }
      }
      return { id: selected.id, sources: selected.sources };
    },
    { unordered: true },
  );
  ctx.registerWireOp(
    "codeReview",
    "reviewPullRequests",
    async (args) => {
      const id = args.string("snapshotId");
      const selected = recent.get(id);
      const taskId = args.string("taskId");
      const task =
        selected?.taskId === taskId
          ? await checkedTask(ctx.readWorkspace(), selected)
          : undefined;
      if (
        !selected ||
        !task ||
        Date.now() - selected.createdAt > 120_000 ||
        selected.directoryId !==
          directory(task, args.optionalString("directoryId"))
      ) {
        throw new Refusal(
          "stale_comparison",
          "Refresh the linked pull requests.",
        );
      }
      const existing = running.get(id);
      if (existing) {
        return { report: await existing };
      }
      const job = analyzeSelection(ctx, store, selected, task);
      running.set(id, job);
      try {
        return { report: await job };
      } finally {
        running.delete(id);
      }
    },
    { unordered: true },
  );
}
