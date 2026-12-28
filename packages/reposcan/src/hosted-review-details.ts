import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isRecord as record, parseJson } from "@yuki/json";
import type {
  WorkspacePullRequestCheck,
  WorkspacePullRequestComment,
  WorkspacePullRequestDetails,
  WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { isValidBranchRef } from "./remote-git";
import { validWorkspacePath } from "./workspace-file";
import type { WorkspaceExecResult, WorkspaceOpsDeps } from "./workspace-types";

type Row = Record<string, unknown>;
type Exec = NonNullable<WorkspaceOpsDeps["exec"]>;

/** A failed command or malformed JSON must not look like an empty PR list. */
export function reviewJson(reply: WorkspaceExecResult | string): unknown {
  if (typeof reply !== "string" && !reply.ok) {
    return undefined;
  }
  try {
    return parseJson(typeof reply === "string" ? reply : reply.stdout);
  } catch {
    return undefined;
  }
}

export function isSafeHttpUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 4096 ||
    !/^https?:\/\//u.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT/u.test(value) &&
    !value.startsWith("0001-") &&
    Number.isFinite(Date.parse(value))
  );
}

export function oid(value: unknown): value is string {
  return (
    typeof value === "string" && /^(?:[\da-f]{40}|[\da-f]{64})$/iu.test(value)
  );
}

function mergeState(
  row: Row,
  lab: boolean,
): WorkspacePullRequestDetails["mergeState"] {
  if (lab) {
    const status = row.detailed_merge_status;
    if (
      row.changes_count !== null &&
      row.changes_count !== "" &&
      (row.has_conflicts === true || status === "conflict")
    ) {
      return "conflicting";
    }
    if (
      status === "mergeable" ||
      (status === undefined && row.merge_status === "can_be_merged")
    ) {
      return "mergeable";
    }
    if (
      status === "not_approved" ||
      status === "ci_must_pass" ||
      status === "need_rebase" ||
      status === "discussions_not_resolved"
    ) {
      return "blocked";
    }
  } else {
    const status = row.mergeStateStatus;
    if (row.mergeable === "CONFLICTING" || status === "DIRTY") {
      return "conflicting";
    }
    if (status === "BLOCKED" || status === "BEHIND" || status === "DRAFT") {
      return "blocked";
    }
    if (
      status === "CLEAN" ||
      (status === undefined && row.mergeable === "MERGEABLE")
    ) {
      return "mergeable";
    }
  }
  return "unknown";
}

function checkState(
  value: unknown,
): WorkspacePullRequestCheck["state"] | undefined {
  switch (value) {
    case "SUCCESS":
    case "success":
      return "passed";
    case "NEUTRAL":
    case "SKIPPED":
    case "skipped":
      return "skipped";
    case "FAILURE":
    case "ERROR":
    case "CANCELLED":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STALE":
    case "STARTUP_FAILURE":
    case "failed":
    case "canceled":
      return "failed";
    case "PENDING":
    case "EXPECTED":
    case "QUEUED":
    case "REQUESTED":
    case "WAITING":
    case "IN_PROGRESS":
    case "created":
    case "preparing":
    case "waiting_for_resource":
    case "pending":
    case "running":
    case "scheduled":
    case "manual":
      return "pending";
    default:
      return undefined;
  }
}

function readChecks(
  details: WorkspacePullRequestDetails,
  row: Row,
  lab: boolean,
): void {
  const pipeline = row.head_pipeline ?? row.pipeline;
  const gitlabChecks =
    record(pipeline) && typeof pipeline.status === "string"
      ? [pipeline]
      : undefined;
  const entries = lab ? gitlabChecks : row.statusCheckRollup;
  if (!Array.isArray(entries)) {
    return;
  }
  details.checks = [];
  // gh limits the rollup to one page. A full page need not be the whole picture.
  if (entries.length >= 100) {
    details.checksTruncated = true;
  }
  for (const entry of entries.slice(0, 100)) {
    if (!record(entry)) {
      continue;
    }
    const name = lab
      ? (entry.name ?? "GitLab CI")
      : (entry.name ?? entry.context);
    if (typeof name !== "string" || !name.trim()) {
      continue;
    }
    const state =
      checkState(entry.state ?? entry.conclusion) ?? checkState(entry.status);
    if (state === undefined) {
      continue;
    }
    const url = lab ? entry.web_url : (entry.detailsUrl ?? entry.targetUrl);
    const start = lab ? entry.started_at : entry.startedAt;
    const end = lab
      ? entry.finished_at
      : (entry.completedAt ?? entry.createdAt);
    details.checks.push({
      name: name.trim().slice(0, 512),
      state,
      ...(isSafeHttpUrl(url) ? { url } : {}),
      ...(timestamp(start) ? { startedAt: start } : {}),
      ...(timestamp(end) ? { completedAt: end } : {}),
    });
  }
  if (entries.length !== details.checks.length) {
    details.checksTruncated = true;
  }
}

function readComments(
  details: WorkspacePullRequestDetails,
  row: Row,
  lab: boolean,
): void {
  const comments = lab ? row.notes : row.comments;
  const reviews = row.reviews;
  if (!Array.isArray(comments) && !Array.isArray(reviews)) {
    return;
  }
  const all: WorkspacePullRequestComment[] = [];
  for (const entries of [comments, reviews]) {
    if (!Array.isArray(entries)) {
      continue;
    }
    if (entries.length >= 100) {
      details.commentsTruncated = true;
    }
    for (const entry of entries) {
      if (
        !record(entry) ||
        entry.system === true ||
        typeof entry.body !== "string"
      ) {
        continue;
      }
      const body = entry.body.trim();
      if (!body) {
        continue;
      }
      const user = record(entry.author)
        ? (entry.author.login ?? entry.author.username)
        : undefined;
      const createdAt =
        entry.createdAt ?? entry.submittedAt ?? entry.created_at;
      const url = entry.url;
      if (body.length > 2000) {
        details.commentsTruncated = true;
      }
      all.push({
        author: typeof user === "string" ? user.slice(0, 128) : "",
        body: body.length > 2000 ? `${body.slice(0, 1999)}…` : body,
        ...(timestamp(createdAt) ? { createdAt } : {}),
        ...(isSafeHttpUrl(url) ? { url } : {}),
      });
    }
  }
  if (!Array.isArray(comments) && all.length === 0) {
    return;
  }
  all.sort(
    (a, b) =>
      (b.createdAt === undefined ? 0 : Date.parse(b.createdAt)) -
      (a.createdAt === undefined ? 0 : Date.parse(a.createdAt)),
  );
  if (all.length > 30) {
    details.commentsTruncated = true;
  }
  details.comments = all.slice(0, 30);
}

type Comparison = Pick<
  WorkspacePullRequestDetails,
  "behind" | "conflictFiles" | "conflictFilesTruncated"
>;
const comparisons = new WeakMap<Exec, Map<string, Comparison>>();

/** GitHub's baseRefOid can predate a push to the target, even when mergeable is current. */
async function githubBase(
  reviewUrl: string,
  branch: string,
  root: string,
  exec: Exec,
): Promise<string | undefined> {
  // readDetails has already matched this URL to the bound host, repository and PR.
  const { host, pathname } = new URL(reviewUrl);
  const repo = pathname.slice(0, pathname.lastIndexOf("/pull/"));
  const path = branch
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  const reply = await exec(
    "gh",
    ["api", "--hostname", host, `repos${repo}/git/ref/heads/${path}`],
    root,
    { timeoutMs: 3000 },
  );
  const ref = reviewJson(reply);
  if (
    record(ref) &&
    ref.ref === `refs/heads/${branch}` &&
    record(ref.object) &&
    ref.object.type === "commit" &&
    oid(ref.object.sha)
  ) {
    return ref.object.sha;
  }
  return undefined;
}

/** Only use the provider's commit pair. A stale tracking ref or a shallow history can lie. */
async function compareReview(
  details: WorkspacePullRequestDetails,
  root: string,
  exec: Exec,
): Promise<void> {
  const { headSha, baseBranch } = details;
  if (
    headSha === undefined ||
    baseBranch === undefined ||
    details.state === "merged" ||
    details.state === "closed"
  ) {
    return;
  }
  const baseSha = await githubBase(details.url, baseBranch, root, exec);
  if (baseSha === undefined) {
    return;
  }
  details.baseSha = baseSha;
  const conflicting = details.mergeState === "conflicting";
  const key = JSON.stringify([root, headSha, baseSha, conflicting]);
  const cache = comparisons.get(exec) ?? new Map<string, Comparison>();
  comparisons.set(exec, cache);
  const cached = cache.get(key);
  if (cached !== undefined) {
    Object.assign(details, structuredClone(cached));
    return;
  }
  function remember(result: Comparison): void {
    cache.set(key, structuredClone(result));
    const oldest = cache.keys().next().value;
    if (cache.size > 32 && oldest !== undefined) {
      cache.delete(oldest);
    }
    Object.assign(details, result);
  }
  const limit = { timeoutMs: 2000 };
  const info = await exec(
    "git",
    [
      "rev-parse",
      "--is-shallow-repository",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ],
    root,
    limit,
  );
  const [shallow, source, extra] = info.stdout.trimEnd().split(/\r?\n/u);
  if (
    !info.ok ||
    shallow !== "false" ||
    source === undefined ||
    !isAbsolute(source) ||
    extra !== undefined
  ) {
    return;
  }
  const count = await exec(
    "git",
    ["rev-list", "--count", `${headSha}..${baseSha}`],
    root,
    limit,
  );
  if (!count.ok || !/^\d+$/u.test(count.stdout.trim())) {
    return;
  }
  const behind = Number(count.stdout);
  if (!Number.isSafeInteger(behind)) {
    return;
  }
  details.behind = behind;
  if (!conflicting) {
    remember({ behind });
    return;
  }

  // Isolate both writes and configuration. A merge-tree inside the checkout
  // would run its custom merge drivers even with a temporary object store.
  const scratch = await mkdtemp(join(tmpdir(), "yuki-pr-"));
  const preview = { ...limit, previewSource: source };
  try {
    const format = headSha.length === 64 ? "sha256" : "sha1";
    const init = await exec(
      "git",
      ["init", "--bare", "--quiet", "--template=", `--object-format=${format}`],
      scratch,
      preview,
    );
    if (!init.ok) {
      return;
    }
    const result = await exec(
      "git",
      [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "-z",
        "--no-messages",
        headSha,
        baseSha,
      ],
      scratch,
      preview,
    );
    if (!result.ok || !result.stdout.endsWith("\0")) {
      return;
    }
    const [tree, ...files] = result.stdout.slice(0, -1).split("\0");
    if (
      oid(tree) &&
      files.length > 0 &&
      files.every((file) => validWorkspacePath(file))
    ) {
      remember({
        behind,
        conflictFiles: files.slice(0, 100),
        ...(files.length > 100 ? { conflictFilesTruncated: true } : {}),
      });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function reviewFields(
  view: WorkspacePullRequestView,
  row: Row,
  lab: boolean,
): WorkspacePullRequestDetails {
  const updatedAt = lab ? row.updated_at : row.updatedAt;
  const baseBranch = lab ? row.target_branch : row.baseRefName;
  const headSha = lab ? row.sha : row.headRefOid;
  const details: WorkspacePullRequestDetails = {
    ...view,
    mergeState: mergeState(row, lab),
    ...(timestamp(updatedAt) ? { updatedAt } : {}),
    ...(typeof baseBranch === "string" && isValidBranchRef(baseBranch)
      ? { baseBranch }
      : {}),
    ...(oid(headSha) ? { headSha } : {}),
  };
  readChecks(details, row, lab);
  return details;
}

export async function describeReview(
  view: WorkspacePullRequestView,
  row: Row,
  lab: boolean,
  root: string,
  exec: Exec,
): Promise<WorkspacePullRequestDetails> {
  const details = reviewFields(view, row, lab);
  readComments(details, row, lab);
  // GitLab's diff_refs.base_sha is a merge base, not the target branch tip.
  if (!lab) {
    await compareReview(details, root, exec).catch(() => {});
  }
  return details;
}
