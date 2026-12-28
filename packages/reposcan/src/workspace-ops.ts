/**
 * Shared aggregated workspace git + file operations executed directly on the machine holding the
 * checkout so both local host checkouts and SSH remote daemons answer status, single-file diff,
 * branch comparison, and multi-file batch diff from one implementation.
 */
import {
  type WorkspaceChangeView,
  type WorkspaceDiffLine,
} from "@yuki/client-contracts";
import { isValidBranchRef } from "./remote-git";
import { checkRoot, validWorkspacePath, workspaceFile } from "./workspace-file";

import type {
  WorkspaceOpError,
  WorkspaceDiffRequest,
  WorkspaceDiffReply,
  WorkspaceDiffBatchItem,
  WorkspaceDiffBatchRequest,
  WorkspaceDiffBatchEntry,
  WorkspaceDiffBatchReply,
  WorkspaceGitResult,
  WorkspaceOpsDeps,
  StatusEntry,
} from "./workspace-types";
import {
  workspaceStatusArgs,
  readStatusOutput,
  parseRawEntries,
} from "./workspace-output";
import {
  readDiffOutput,
  splitMultiDiff,
  boundedDiff,
} from "./workspace-diff-output";
import {
  COMPARE_DIFF_ARGS,
  resolveComparisonRange,
  type ComparisonRange,
} from "./workspace-comparison";

export { isValidBranchRef };
export { workspacePullRequestDiff } from "./pull-request-diff";
export {
  canonicalReviewUrl,
  defaultExec,
  detectPullRequestProvider,
  parseGhPullRequests,
  parseGlabMergeRequests,
  workspacePullRequest,
  workspacePullRequestDetails,
} from "./hosted-review";

export type * from "./workspace-types";
export * from "./workspace-output";
export {
  automaticTarget,
  parseRemoteRefs,
  selectAutomaticComparisonTarget,
} from "./workspace-comparison";
export {
  COUNT_LINES_MAX,
  countFileLinesLocal,
  workspaceStatus,
} from "./workspace-status";
export {
  DIFF_LINES_MAX,
  LINE_CHARS_MAX,
  readDiffOutput,
  splitMultiDiff,
} from "./workspace-diff-output";

const BATCH_ITEMS_MAX = 32;
/** Keep batch RPC payloads comfortably below `MAX_FRAME` (4 MiB). */
const BATCH_REPLY_BYTES_MAX = 2 * 1024 * 1024;
const BATCH_GIT_STDOUT_MAX = 2 * 1024 * 1024;

const DIFF_FORMAT_CONFIG = [
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
] as const;
export function diffBatchKey(path: string, from?: string | null): string {
  return JSON.stringify([path, from ?? null]);
}

async function untrackedFileAsDiff(
  root: string,
  scope: string,
  entry: StatusEntry,
): Promise<WorkspaceDiffReply> {
  const answer = await workspaceFile({
    op: "workspace",
    root,
    scope,
    path: entry.path,
  });
  if ("error" in answer) {
    const code: WorkspaceOpError =
      answer.error === "no_workspace" || answer.error === "bad_path"
        ? answer.error
        : "file_io";
    return { error: code };
  }
  if (!("file" in answer)) {
    return { error: "file_io" };
  }
  const read = answer.file;
  if (read.kind === "missing") {
    return { error: "no_such_change" };
  }
  if (read.kind === "binary") {
    return {
      diff: {
        path: entry.path,
        from: entry.from,
        change: entry.change,
        binary: true,
        truncated: false,
        hunks: [],
        plus: -1,
        minus: -1,
      },
    };
  }
  return {
    diff: boundedDiff({
      path: entry.path,
      from: entry.from,
      change: entry.change,
      binary: false,
      truncated: read.truncated,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: read.lines.length,
          heading: "",
          lines: read.lines.map(
            (text): WorkspaceDiffLine => ({ kind: "add", text }),
          ),
        },
      ],
      plus: read.lines.length,
      minus: 0,
    }),
  };
}

type Checkout = Pick<WorkspaceDiffRequest, "root" | "scope">;
type Failure = Extract<WorkspaceDiffReply, { error: WorkspaceOpError }>;
type Metadata = Pick<WorkspaceChangeView, "change" | "from">;

function gitFailure(reply: WorkspaceGitResult): Failure {
  return { error: "git_failed", detail: reply.said.slice(0, 300) };
}

function validItem(item: WorkspaceDiffBatchItem): boolean {
  return (
    validWorkspacePath(item.path) &&
    (item.from === undefined ||
      item.from === null ||
      validWorkspacePath(item.from))
  );
}

function pathsOf(item: WorkspaceDiffBatchItem): string[] {
  return item.from !== undefined &&
    item.from !== null &&
    item.from !== "" &&
    item.from !== item.path
    ? [item.from, item.path]
    : [item.path];
}

async function prepareComparison(
  request: WorkspaceDiffRequest | WorkspaceDiffBatchRequest,
  deps: WorkspaceOpsDeps,
): Promise<
  { range: ComparisonRange; entries: Map<string, Metadata> } | Failure
> {
  // Validate the snapshot once per request, even when a large batch needs per-path reads.
  const range = await resolveComparisonRange(request, deps);
  if (!range || range.snapshot !== request.committed) {
    return { error: "stale_comparison" };
  }
  // Without an explicit rename source, inspect all raw headers to keep rename detection intact.
  const paths =
    "path" in request && request.from !== undefined && request.from !== ""
      ? pathsOf(request)
      : [];
  const raw = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      ...COMPARE_DIFF_ARGS,
      "--raw",
      "-z",
      range.base,
      range.head,
      "--",
      ...paths,
    ],
    request.root,
    "comparing branches",
  );
  if (!raw.ok) {
    return gitFailure(raw);
  }
  return { range, entries: parseRawEntries(raw.stdout) };
}

function comparisonArgs(
  range: ComparisonRange,
  paths: Iterable<string>,
): string[] {
  return [
    "--literal-pathspecs",
    "--no-replace-objects",
    ...DIFF_FORMAT_CONFIG,
    ...COMPARE_DIFF_ARGS,
    "--unified=3",
    range.base,
    range.head,
    "--",
    ...paths,
  ];
}

async function committedDiff(
  deps: WorkspaceOpsDeps,
  root: string,
  range: ComparisonRange,
  path: string,
  metadata: Metadata | undefined,
  section?: string,
): Promise<WorkspaceDiffReply> {
  if (metadata === undefined) {
    return { error: "no_such_change" };
  }
  let diff = section === undefined ? undefined : readDiffOutput(path, section);
  if (diff === undefined) {
    const paths = pathsOf({ path, from: metadata.from });
    const single = await deps.git(
      comparisonArgs(range, paths),
      root,
      "comparing branches",
    );
    if (!single.ok) {
      return gitFailure(single);
    }
    diff = readDiffOutput(path, single.stdout);
  }
  if (diff === undefined) {
    return { error: "no_such_change" };
  }
  return { diff: { ...diff, ...metadata } };
}

function workingArgs(paths: Iterable<string>): string[] {
  return [
    "--literal-pathspecs",
    ...DIFF_FORMAT_CONFIG,
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--unified=3",
    "HEAD",
    "--",
    ...paths,
  ];
}

/** A path with no HEAD patch can still be new or have staged and unstaged edits cancelling out. */
async function fromStatus(
  checkout: Checkout,
  entry: StatusEntry | undefined,
): Promise<WorkspaceDiffReply> {
  if (entry === undefined || entry.change === "deleted") {
    return { error: "no_such_change" };
  }
  if (entry.change === "added" || entry.change === "untracked") {
    const reply = await untrackedFileAsDiff(
      checkout.root,
      checkout.scope,
      entry,
    );
    return reply;
  }
  return {
    diff: {
      path: entry.path,
      from: entry.from,
      change: entry.change,
      binary: false,
      truncated: false,
      hunks: [],
      plus: 0,
      minus: 0,
    },
  };
}

async function workingDiff(
  checkout: Checkout,
  item: WorkspaceDiffBatchItem,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffReply> {
  const { root } = checkout;
  const patch = await deps.git(
    workingArgs(pathsOf(item)),
    root,
    "reading the file's diff",
  );
  if (patch.ok) {
    const parsed = readDiffOutput(item.path, patch.stdout);
    if (parsed !== undefined) {
      return { diff: parsed };
    }
  } else {
    const head = await deps.git(
      ["--literal-pathspecs", "rev-parse", "--verify", "HEAD"],
      root,
      "checking the diff base",
    );
    if (head.ok) {
      return gitFailure(patch);
    }
  }
  const status = await deps.git(
    ["--literal-pathspecs", ...workspaceStatusArgs([item.path])],
    root,
    "reading the file's status",
  );
  if (!status.ok) {
    return gitFailure(status);
  }
  const entry = readStatusOutput(status.stdout).entries.find(
    (one) => one.path === item.path,
  );
  if (entry === undefined || entry.change === "deleted") {
    const inside = await deps.git(
      ["--literal-pathspecs", "rev-parse", "--is-inside-work-tree"],
      root,
      "asking whether the workspace is a repository",
    );
    if (!inside.ok || inside.stdout.trim() !== "true") {
      return { error: "not_a_repository" };
    }
  }
  return fromStatus(checkout, entry);
}

/** Single-file working or committed diff executed in one RPC on the checkout machine. */
export async function workspaceDiff(
  req: WorkspaceDiffRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffReply> {
  if (!validItem(req)) {
    return { error: "bad_path" };
  }
  const checked = await checkRoot(req.root);
  if (!checked.ok) {
    return { error: "no_workspace" };
  }
  if (!checked.git) {
    return { error: "not_a_repository" };
  }
  if (req.committed === undefined) {
    return workingDiff(req, req, deps);
  }
  const prepared = await prepareComparison(req, deps);
  if ("error" in prepared) {
    return prepared;
  }
  return committedDiff(
    deps,
    req.root,
    prepared.range,
    req.path,
    prepared.entries.get(req.path),
  );
}

/** Bound the encoded batch including the first item, escaped path keys and delimiters. */
class DiffBatch {
  readonly #results: Record<string, WorkspaceDiffBatchEntry> = {};
  #remaining = BATCH_REPLY_BYTES_MAX - 64;
  #truncated = false;
  readonly items: WorkspaceDiffBatchItem[] = [];

  constructor(requested: readonly WorkspaceDiffBatchItem[]) {
    this.#truncated = requested.length > BATCH_ITEMS_MAX;
    const seen = new Set<string>();
    for (const item of requested.slice(0, BATCH_ITEMS_MAX)) {
      const key = diffBatchKey(item.path, item.from);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (validItem(item)) {
        this.items.push(item);
      } else {
        this.record(item, { error: "bad_path" });
      }
    }
  }

  record(item: WorkspaceDiffBatchItem, reply: WorkspaceDiffReply): boolean {
    const key = diffBatchKey(item.path, item.from);
    const entry: WorkspaceDiffBatchEntry =
      "diff" in reply
        ? { ok: true, diff: reply.diff }
        : { ok: false, ...reply };
    const cost =
      Buffer.byteLength(JSON.stringify(key)) +
      Buffer.byteLength(JSON.stringify(entry)) +
      2;
    if (cost > this.#remaining) {
      this.#truncated = true;
      return false;
    }
    this.#results[key] = entry;
    this.#remaining -= cost;
    return true;
  }

  reply(): WorkspaceDiffBatchReply {
    return {
      results: this.#results,
      ...(this.#truncated ? { truncated: true } : {}),
    };
  }
}

async function committedBatch(
  request: WorkspaceDiffBatchRequest,
  batch: DiffBatch,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffBatchReply> {
  const prepared = await prepareComparison(request, deps);
  if ("error" in prepared) {
    return prepared;
  }
  const { range, entries } = prepared;
  const paths = new Set<string>();
  for (const { path } of batch.items) {
    const metadata = entries.get(path);
    if (!metadata) {
      continue;
    }
    paths.add(path);
    if (metadata.from !== null && metadata.from !== "") {
      paths.add(metadata.from);
    }
  }
  let sections = new Map<string, string>();
  if (paths.size > 0) {
    const patch = await deps.git(
      comparisonArgs(range, paths),
      request.root,
      "comparing branches",
      { maxStdout: BATCH_GIT_STDOUT_MAX },
    );
    if (patch.ok) {
      sections = splitMultiDiff(patch.stdout);
    }
  }
  for (const item of batch.items) {
    const reply = await committedDiff(
      deps,
      request.root,
      range,
      item.path,
      entries.get(item.path),
      sections.get(item.path),
    );
    if (!batch.record(item, reply)) {
      break;
    }
  }
  return batch.reply();
}

async function workingBatch(
  checkout: Checkout,
  batch: DiffBatch,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffBatchReply> {
  const paths = new Set(batch.items.flatMap(pathsOf));
  const patch = await deps.git(
    workingArgs(paths),
    checkout.root,
    "reading the files' diff",
    { maxStdout: BATCH_GIT_STDOUT_MAX },
  );
  if (!patch.ok) {
    // One large file can exceed the shared stdout cap. Retry separately on the same machine.
    for (const item of batch.items) {
      if (!batch.record(item, await workingDiff(checkout, item, deps))) {
        break;
      }
    }
    return batch.reply();
  }
  const sections = splitMultiDiff(patch.stdout);
  const unresolved: WorkspaceDiffBatchItem[] = [];
  for (const item of batch.items) {
    const combined = pathsOf(item)
      .map((path) => sections.get(path))
      .filter(Boolean)
      .join("\n");
    const diff =
      combined === "" ? undefined : readDiffOutput(item.path, combined);
    if (diff === undefined) {
      unresolved.push(item);
    } else if (!batch.record(item, { diff })) {
      return batch.reply();
    }
  }
  if (unresolved.length === 0) {
    return batch.reply();
  }
  const status = await deps.git(
    [
      "--literal-pathspecs",
      ...workspaceStatusArgs(unresolved.map((one) => one.path)),
    ],
    checkout.root,
    "reading the files' status",
  );
  const entries = new Map<string, StatusEntry>();
  if (status.ok) {
    for (const entry of readStatusOutput(status.stdout).entries) {
      entries.set(entry.path, entry);
    }
  }
  for (const item of unresolved) {
    const reply = status.ok
      ? await fromStatus(checkout, entries.get(item.path))
      : gitFailure(status);
    if (!batch.record(item, reply)) {
      break;
    }
  }
  return batch.reply();
}

/** Multi-file batch diff in one RPC, bounded under the remote frame limit. */
export async function workspaceDiffBatch(
  req: WorkspaceDiffBatchRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffBatchReply> {
  const checked = await checkRoot(req.root);
  if (!checked.ok) {
    return { error: "no_workspace" };
  }
  if (!checked.git) {
    return { error: "not_a_repository" };
  }
  const batch = new DiffBatch(req.items);
  if (batch.items.length === 0) {
    return batch.reply();
  }
  return req.committed === undefined
    ? workingBatch(req, batch, deps)
    : committedBatch(req, batch, deps);
}
