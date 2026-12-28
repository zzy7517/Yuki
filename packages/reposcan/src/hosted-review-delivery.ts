import { createHash } from "node:crypto";
import { isRecord as record, isList, isOneOf } from "@yuki/json";
import type {
  WorkspaceDeliveryEvidence,
  WorkspacePullRequestDetails,
  WorkspacePullRequestView,
} from "@yuki/client-contracts";
import type { ReviewTarget } from "./hosted-review";
import { oid, reviewFields, reviewJson } from "./hosted-review-details";
import { readWorkspaceArtifactLocal } from "./workspace-artifact";
import { validWorkspacePath } from "./workspace-file";
import { isValidBranchRef } from "./remote-git";
import type {
  WorkspaceOpsDeps,
  WorkspacePullRequestDetailsReply,
} from "./workspace-types";

// The live ref and *all* open PRs must agree. Don't pick the newest from a
// badge page or use baseRefOid, which can lag the current baseRef.target (021).
const query = `query Delivery($owner:String!, $name:String!, $branch:String!, $ref:String!) {
  repository(owner:$owner, name:$name) {
    url viewerPermission isArchived defaultBranchRef { name }
    ref(qualifiedName:$ref) { ...Tip }
    open: pullRequests(headRefName:$branch, states:[OPEN], first:1) {
      totalCount nodes {
        ...Identity
        baseRef { ...Tip }
        isInMergeQueue isMergeQueueEnabled autoMergeRequest { enabledAt }
        mergeable mergeStateStatus reviewDecision
        commits(last:1) {
          nodes { commit {
            oid statusCheckRollup {
              state contexts(first:100) {
                totalCount nodes {
                  kind: __typename
                  ... on CheckRun { name status conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          } }
        }
      }
    }
    past: pullRequests(headRefName:$branch, states:[CLOSED,MERGED], first:1,
                       orderBy:{field:CREATED_AT, direction:DESC}) {
      nodes { ...Identity }
    }
  }
}
fragment Tip on Ref { prefix name target { kind: __typename oid } }
fragment Identity on PullRequest {
  number url title state isDraft headRefName isCrossRepository headRefOid baseRefName
}`;

const noChecks = { ciFailed: false, ciPassed: false, mergeReady: false };

function tip(ref: unknown, branch: string): string | null {
  if (
    record(ref) &&
    ref.name === branch &&
    ref.prefix === "refs/heads/" &&
    record(ref.target) &&
    ref.target.kind === "Commit" &&
    oid(ref.target.oid)
  ) {
    return ref.target.oid;
  }
  return null;
}

function hasResult(check: unknown, value: "SUCCESS" | "FAILURE"): boolean {
  return (
    record(check) &&
    (check.kind === "CheckRun"
      ? check.status === "COMPLETED" && check.conclusion === value
      : check.kind === "StatusContext" && check.state === value)
  );
}

function signals(
  view: WorkspacePullRequestView,
  row: Record<string, unknown>,
  remoteSha: string | null,
  active: boolean,
): { details: WorkspacePullRequestDetails; checks: typeof noChecks } | null {
  // Adapt the GraphQL connection to the same rollup read from `gh pr view`.
  const nodes = record(row.commits) ? row.commits.nodes : undefined;
  const node = isList(nodes) && nodes.length === 1 ? nodes[0] : undefined;
  const commit = record(node) && record(node.commit) ? node.commit : undefined;
  const rollup = commit?.statusCheckRollup;
  const contexts =
    record(rollup) && record(rollup.contexts) ? rollup.contexts : undefined;
  const checks = isList(contexts?.nodes) ? contexts.nodes : [];
  const details = reviewFields(
    view,
    active ? { ...row, statusCheckRollup: checks } : row,
    false,
  );
  if (
    typeof row.isDraft !== "boolean" ||
    details.baseBranch === undefined ||
    details.headSha === undefined
  ) {
    return null;
  }
  if (!active) {
    return isOneOf(view.state, ["merged", "closed"])
      ? { details, checks: noChecks }
      : null;
  }
  const baseSha = tip(row.baseRef, details.baseBranch);
  if (
    row.state !== "OPEN" ||
    baseSha === null ||
    details.headSha !== remoteSha ||
    commit?.oid !== remoteSha
  ) {
    return null;
  }
  details.baseSha = baseSha;
  if (contexts?.totalCount !== checks.length) {
    details.checksTruncated = true;
  }
  const complete =
    details.state === "open" &&
    details.checksTruncated !== true &&
    checks.length > 0;
  const ciPassed =
    complete &&
    record(rollup) &&
    rollup.state === "SUCCESS" &&
    checks.every((check) => hasResult(check, "SUCCESS"));
  return {
    details,
    checks: {
      ciFailed: complete && checks.some((check) => hasResult(check, "FAILURE")),
      ciPassed,
      mergeReady:
        ciPassed &&
        row.isInMergeQueue === false &&
        row.isMergeQueueEnabled === false &&
        row.autoMergeRequest === null &&
        row.reviewDecision === "APPROVED" &&
        row.mergeable === "MERGEABLE" &&
        row.mergeStateStatus === "CLEAN",
    },
  };
}

/** One read on github.com. Never send an arbitrary checkout hostname to gh. */
export async function readDelivery(
  target: ReviewTarget,
  git: WorkspaceOpsDeps["git"],
  exec: NonNullable<WorkspaceOpsDeps["exec"]>,
  match: (
    rows: readonly unknown[],
    repo: string,
  ) => WorkspacePullRequestView | null | undefined,
): Promise<WorkspacePullRequestDetailsReply | null> {
  const [host, owner, name, extra] = target.repo.split("/");
  if (
    target.provider !== "github" ||
    host !== "github.com" ||
    owner === undefined ||
    name === undefined ||
    extra !== undefined
  ) {
    return null;
  }
  const { branch } = target;
  const fields = { query, owner, name, branch, ref: `refs/heads/${branch}` };
  const args = Object.entries(fields).flatMap(([key, value]) => [
    "-f",
    `${key}=${value}`,
  ]);
  const response = await exec(
    "gh",
    ["api", "graphql", "--hostname", host, ...args],
    target.root,
    { timeoutMs: 5000 },
  );
  const parsed = reviewJson(response);
  if (
    !record(parsed) ||
    parsed.errors !== undefined ||
    !record(parsed.data) ||
    !record(parsed.data.repository)
  ) {
    return null;
  }
  const info = parsed.data.repository;
  if (
    info.isArchived !== false ||
    !isOneOf(info.viewerPermission, ["ADMIN", "WRITE", "MAINTAIN"]) ||
    typeof info.url !== "string" ||
    !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/u.test(info.url) ||
    !record(info.defaultBranchRef) ||
    typeof info.defaultBranchRef.name !== "string" ||
    !isValidBranchRef(info.defaultBranchRef.name)
  ) {
    return null;
  }
  // A rename or transfer is only accepted via the fresh repository response above.
  const repo = info.url.slice("https://".length).toLowerCase();
  const { ref, open, past } = info;
  const remoteSha = tip(ref, branch);
  if (
    (ref !== null && remoteSha === null) ||
    !record(open) ||
    !isList(open.nodes) ||
    open.totalCount !== open.nodes.length ||
    open.nodes.length > 1 ||
    !record(past) ||
    !isList(past.nodes) ||
    past.nodes.length > 1
  ) {
    return null;
  }
  const active = open.nodes.length === 1;
  const rows = active ? open.nodes : past.nodes;
  const [row] = rows;
  const view = match(rows, repo);
  const review =
    view && record(row) ? signals(view, row, remoteSha, active) : null;
  if (
    rows.length > 0 &&
    (!review ||
      review.details.url.toLowerCase() !==
        `https://${repo}/pull/${review.details.number}`)
  ) {
    return null;
  }

  const local = await deliveryWorktree(target, git);
  if (!local) {
    return null;
  }
  const { mergeReady, ...ci } = review?.checks ?? noChecks;
  const delivery: WorkspaceDeliveryEvidence = {
    ...local,
    ...ci,
    remoteName: target.remoteName,
    repo,
    remoteSha,
    defaultBranch: info.defaultBranchRef.name,
    mergeReady:
      mergeReady && local.headSha === remoteSha && local.worktree === "clean",
  };
  return { details: review?.details ?? null, delivery };
}

// Porcelain v2 records include index blob IDs and modes. The disk bytes are
// still needed for partially staged files and for untracked files.
const tracked =
  /^1 [MAD.T]{2} N\.\.\. [0-7]{6} [0-7]{6} (000000|100644|100755) ([a-f\d]+) ([a-f\d]+) (.+)$/su;

async function deliveryWorktree(
  target: ReviewTarget,
  git: WorkspaceOpsDeps["git"],
): Promise<{ headSha: string; worktree: string } | null> {
  const status = await git(
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--no-renames",
      "--no-ahead-behind",
      "--ignore-submodules=none",
      "--untracked-files=all",
    ],
    target.root,
    "checking the delivery workspace",
    { limitMs: 5000 },
  );
  if (
    !status.ok ||
    !status.stdout.endsWith("\0") ||
    status.stdout.includes("\uFFFD")
  ) {
    return null;
  }
  const records = status.stdout.slice(0, -1).split("\0");
  const headSha = records
    .find((line) => line.startsWith("# branch.oid "))
    ?.slice(13);
  if (!oid(headSha) || !records.includes(`# branch.head ${target.branch}`)) {
    return null;
  }
  const changes = records.filter((line) => !line.startsWith("# "));
  if (changes.length === 0) {
    return { headSha, worktree: "clean" };
  }
  // A partial digest cannot authorize publication. Never follow symlinks, read
  // special files, or run filters via git add/hash-object on the caller's index.
  if (changes.length > 1000) {
    return null;
  }
  let remaining = 64 * 1024 * 1024;
  const hash = createHash("sha256");
  for (const change of changes) {
    hash.update(change).update("\0");
    const match = tracked.exec(change);
    const path = change.startsWith("? ") ? change.slice(2) : match?.[4];
    if (path === undefined || !validWorkspacePath(path)) {
      return null;
    }
    if (match && (!oid(match[2]) || !oid(match[3]))) {
      return null;
    }
    if (match?.[1] === "000000") {
      continue;
    }
    const file = await readWorkspaceArtifactLocal(
      target.root,
      path,
      remaining,
    ).catch(() => null);
    if (!file) {
      return null;
    }
    remaining -= file.bytes.length;
    hash.update(String(file.bytes.length)).update("\0").update(file.bytes);
  }
  return { headSha, worktree: hash.digest("hex") };
}
