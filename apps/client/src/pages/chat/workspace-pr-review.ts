import {
  linkedReviewDiff,
  PULL_REQUEST_DIFF_LIMITS,
  reviewSourceLabel,
  type CodeReviewReport,
  type PullRequestDiffError,
  type PullRequestReviewResult,
  type PullRequestReviewSnapshot,
  type WorkspaceChangeView,
  type WorkspaceDiffView,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { batch, signal, type Signal } from "nsh";
import { uiText } from "../../i18n";
import {
  type ClientHost,
  isCodeReviewEnabled,
  isCodeReviewReport,
} from "../../plugins";
import { hostIdentity } from "../../services/host-storage-key";
import { fileKeyOf } from "./workspace-change-rows";
import { codeOf } from "./workspace-policy";
import type { ChangesReview } from "./workspace-review-guide";

export function canReviewPullRequests(host: ClientHost): boolean {
  return (
    host.can("codeReview.pullRequests") &&
    host.can("codeReview.reviewPullRequests") &&
    isCodeReviewEnabled(host)
  );
}

/** The tab owns the exact patches reviewed, even when changing tasks unmounts the view. */
export function createPullReview(urls: readonly string[]): PullReview {
  return {
    urls,
    snapshot: signal<PullRequestReviewSnapshot | undefined>(),
    failure: signal<string | undefined>(),
  };
}

export interface PullReview {
  urls: readonly string[];
  snapshot: Signal<PullRequestReviewSnapshot | undefined>;
  failure: Signal<string | undefined>;
}

export function pullReviewFiles(snapshot: PullRequestReviewSnapshot): {
  items: WorkspaceChangeView[];
  diffs: Map<string, WorkspaceDiffView>;
  truncated: boolean;
} {
  const items: WorkspaceChangeView[] = [];
  const diffs = new Map<string, WorkspaceDiffView>();
  for (const source of snapshot.sources) {
    for (const file of source.diffs) {
      const diff = linkedReviewDiff(source.url, file);
      const { path, from, change, plus, minus } = diff;
      items.push({ path, from, change, plus, minus, staged: false });
      diffs.set(fileKeyOf(diff), diff);
    }
  }
  return {
    items,
    diffs,
    truncated: snapshot.sources.some((source) => source.truncated),
  };
}

function failureText(error: PullRequestDiffError, url: string): string {
  const key = {
    unavailable: "reviewPrUnavailable",
    unsupported: "reviewPrUnsupported",
    changed: "reviewPrChanged",
    unlinked: "reviewPrUnlinked",
    too_large: "reviewPrTooLarge",
  } as const;
  return uiText(key[error], { pr: reviewSourceLabel(url) });
}

/** Two steps let the user read the diff immediately. The host only accepts its own snapshot ID. */
export async function startPullReview(
  host: ClientHost,
  target: WorkspaceTarget,
  selection: PullReview,
  session: Signal<ChangesReview>,
  stillOpen: () => boolean,
): Promise<void> {
  const previous = session();
  const { taskId, directoryId } = target;
  if (previous.phase === "running" || taskId === undefined) {
    return;
  }
  const address = hostIdentity(host.address());
  const running = { phase: "running" } as const;
  // A host switch invalidates the reply. The original tab still owns the wait.
  const ownsRequest = (): boolean => session() === running && stillOpen();
  const available = (): boolean =>
    address === hostIdentity(host.address()) && canReviewPullRequests(host);
  const fail = (message = uiText("reviewPrFailed"), discard = false): void => {
    if (!ownsRequest()) {
      return;
    }
    batch(() => {
      if (discard) {
        selection.snapshot.set(undefined);
      }
      const retain =
        previous.phase === "ready" &&
        previous.report.headSha === selection.snapshot()?.id;
      selection.failure.set(message);
      session.set(retain ? previous : { phase: "failed" });
    });
  };
  batch(() => {
    session.set(running);
    selection.failure.set(undefined);
  });
  const scope = { taskId, directoryId };
  try {
    if (!available()) {
      fail();
      return;
    }
    const { batchSize, timeoutMs } = PULL_REQUEST_DIFF_LIMITS;
    const batches = Math.ceil(selection.urls.length / batchSize);
    const snapshot = await host.call<PullRequestReviewResult>(
      "codeReview",
      "pullRequests",
      { ...scope, urls: selection.urls },
      { timeoutMs: Math.max(120_000, batches * timeoutMs + 10_000) },
    );
    if (!ownsRequest() || !available()) {
      fail();
      return;
    }
    if ("error" in snapshot) {
      fail(
        failureText(snapshot.error, snapshot.url),
        snapshot.error === "unlinked",
      );
      return;
    }
    if (
      snapshot.sources.length !== selection.urls.length ||
      snapshot.sources.some((source, i) => source.url !== selection.urls[i])
    ) {
      fail();
      return;
    }
    selection.snapshot.set(snapshot);
    if (!snapshot.sources.some((source) => source.diffs.length > 0)) {
      session.set({ phase: "stale" });
      return;
    }
    const { report } = await host.call<{ report: CodeReviewReport }>(
      "codeReview",
      "reviewPullRequests",
      { ...scope, snapshotId: snapshot.id },
      { timeoutMs: 120_000 },
    );
    if (
      !ownsRequest() ||
      !available() ||
      !isCodeReviewReport(report) ||
      report.taskId !== taskId ||
      (directoryId !== undefined && report.directoryId !== directoryId) ||
      report.headSha !== snapshot.id ||
      !report.baseRef.startsWith("linked-pr:")
    ) {
      fail();
      return;
    }
    const same =
      previous.phase === "ready" && previous.report.headSha === snapshot.id
        ? previous
        : undefined;
    session.set({
      phase: "ready",
      report,
      guided: same?.guided ?? true,
      read: same?.read ?? new Set(),
    });
  } catch (error) {
    const code = codeOf(error);
    fail(
      uiText("reviewPrFailed"),
      code === "stale_comparison" || code === "unknown_task",
    );
  }
}
