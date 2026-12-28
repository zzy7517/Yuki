import { gitFileLines } from "@yuki/native";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { checkRoot, validWorkspacePath } from "./workspace-file";

import type {
  WorkspaceStatusRequest,
  WorkspaceStatusReply,
  WorkspaceOpsDeps,
  StatusEntry,
} from "./workspace-types";
import {
  type Summary,
  type LineCount,
  type LineCounts,
  summarize,
  workspaceStatusArgs,
  readStatusOutput,
  statusChanges,
  parseNumstat,
} from "./workspace-output";
import {
  type ComparedWorkspace,
  comparisonInputs,
  comparisonDiff,
  compareWorkspace,
  refreshRemoteLocal,
} from "./workspace-comparison";

export const COUNT_LINES_MAX = 2000;
const COUNT_BYTES_MAX = 4 * 1024 * 1024;
const COUNT_CONCURRENCY = 16;
/** Count lines of a single new/untracked file directly on local disk without spawning git grep. */
export async function countFileLinesLocal(
  root: string,
  relPath: string,
): Promise<LineCount | undefined> {
  if (!validWorkspacePath(relPath)) {
    return undefined;
  }
  const full = join(root, relPath);
  let handle: Awaited<ReturnType<typeof open>> | undefined = undefined;
  try {
    handle = await open(
      full,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile()) {
      return undefined;
    }
    if (info.size === 0) {
      return { plus: 0, minus: 0 };
    }
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const state = new Uint32Array(3);
    for (;;) {
      const toRead = Math.min(chunk.length, COUNT_BYTES_MAX - (state[0] ?? 0));
      const { bytesRead } = await handle.read(chunk, 0, toRead, null);
      const result = gitFileLines(
        chunk.subarray(0, bytesRead),
        state,
        info.size,
        COUNT_LINES_MAX,
        COUNT_BYTES_MAX,
      );
      if (result) {
        return result;
      }
    }
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function countNewFilesLocal(
  root: string,
  paths: readonly string[],
): Promise<LineCounts> {
  const counts: LineCounts = new Map();
  for (let at = 0; at < paths.length; at += COUNT_CONCURRENCY) {
    const slice = paths.slice(at, at + COUNT_CONCURRENCY);
    const measured = await Promise.all(
      slice.map(async (p) => [p, await countFileLinesLocal(root, p)] as const),
    );
    for (const [p, count] of measured) {
      if (count !== undefined) {
        counts.set(p, count);
      }
    }
  }
  return counts;
}

/** Reuse a single range when possible. Otherwise diff directly to disk: two edits can cancel. */
async function netSummary(
  deps: WorkspaceOpsDeps,
  root: string,
  working: Awaited<ReturnType<typeof statusChanges>>,
  committed: ComparedWorkspace["committed"],
  entries: readonly StatusEntry[],
): Promise<Summary> {
  const scope = committed ? "branch" : "working";
  let tracked = committed?.changes ?? [];
  const renamed = entries.some((file) => file.change === "renamed");
  if (tracked.length === 0 && !renamed) {
    return { ...working.summary, scope };
  }

  const fresh = entries.filter((file) => file.change === "untracked");
  if (fresh.length !== entries.length) {
    try {
      tracked = await comparisonDiff(deps, root, committed?.base ?? "HEAD");
    } catch (error) {
      deps.warn?.(`[taskWorkspace] branch summary: ${String(error)}`);
      return renamed
        ? { ...working.summary, complete: false }
        : working.summary;
    }
  }
  if (fresh.length === 0) {
    return summarize(scope, tracked, working.summary.complete);
  }
  const measured = working.changes.filter(
    (file) => file.change === "untracked",
  );
  return summarize(scope, [...tracked, ...measured], working.summary.complete, [
    ...tracked,
    ...fresh,
  ]);
}

/**
 * Full workspace status + branch comparison in a single call on the checkout's own machine.
 * Runs independent git queries in parallel and counts untracked file lines directly via `fs`.
 */
export async function workspaceStatus(
  req: WorkspaceStatusRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceStatusReply> {
  const checked = await checkRoot(req.root);
  if (!checked.ok) {
    return { error: "no_workspace" };
  }
  if (!checked.git) {
    return {
      status: {
        path: req.root,
        isGit: false,
        branch: null,
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      },
    };
  }

  const refresh = req.refreshRemote === true;
  const prefetched = refresh ? await refreshRemoteLocal(req, deps) : undefined;

  // Wave 1: all four independent git queries run concurrently on the checkout machine,
  // after any remote fetch has settled so working changes, HEAD and remote refs match.
  const [statusReply, numstatReply, [refsReply, headReply]] = await Promise.all(
    [
      deps.git(
        ["--literal-pathspecs", ...workspaceStatusArgs()],
        req.root,
        "reading what changed",
      ),
      deps.git(
        [
          "--literal-pathspecs",
          "-c",
          "core.quotePath=false",
          "diff",
          "--numstat",
          "-z",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--no-color",
          "HEAD",
        ],
        req.root,
        "counting what changed",
      ),
      comparisonInputs(req, deps),
    ],
  );

  if (!statusReply.ok) {
    const inside = await deps.git(
      ["--literal-pathspecs", "rev-parse", "--is-inside-work-tree"],
      req.root,
      "asking whether the workspace is a repository",
    );
    if (!inside.ok || inside.stdout.trim() !== "true") {
      return {
        status: {
          path: req.root,
          isGit: false,
          branch: null,
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        },
      };
    }
    return { error: "git_failed", detail: statusReply.said.slice(0, 300) };
  }

  let counted: LineCounts = new Map();
  if (numstatReply.ok) {
    counted = parseNumstat(numstatReply.stdout);
  } else if (headReply.ok || headReply.said !== "reading HEAD (exit 1)") {
    // Only an unborn branch has no HEAD. Any other failure when HEAD exists is a real error.
    return {
      error: "git_failed",
      detail: (headReply.ok ? numstatReply.said : headReply.said).slice(0, 300),
    };
  }

  const { branch, entries } = readStatusOutput(statusReply.stdout);
  // Wave 2: count untracked files locally via fs IN PARALLEL with branch comparison resolution.
  const [changes, { comparison, committed }] = await Promise.all([
    statusChanges(
      entries,
      counted,
      countNewFilesLocal.bind(undefined, req.root),
    ),
    compareWorkspace(
      { req, deps, refsReply, headReply },
      branch,
      prefetched ?? "cached",
    ),
  ]);

  const summary = await netSummary(deps, req.root, changes, committed, entries);

  return {
    status: {
      isGit: true,
      branch,
      path: req.root,
      ...(headReply.ok ? { headSha: headReply.stdout.trim() } : {}),
      ...changes,
      summary,
      comparison,
    },
  };
}
