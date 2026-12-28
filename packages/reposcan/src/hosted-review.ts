import { runCommand } from "./commands";
import { devNull } from "node:os";
import { gitEnv } from "./git";
import { isList, isRecord as record } from "@yuki/json";
import {
  canonicalRepoKey,
  type WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { isValidBranchRef } from "./remote-git";
import {
  describeReview,
  isSafeHttpUrl,
  reviewJson,
} from "./hosted-review-details";
import { readDelivery } from "./hosted-review-delivery";
import type {
  WorkspaceExecOptions,
  WorkspaceExecResult,
  WorkspaceOpsDeps,
  WorkspacePullRequestRequest,
  WorkspacePullRequestReply,
  WorkspacePullRequestDetailsRequest,
  WorkspacePullRequestDetailsReply,
} from "./workspace-types";

/** Pin badge lookups to the checkout's remote host and project. Never pass URL credentials to a CLI. */
export function reviewRepo(remote: string): string | undefined {
  const scp = /^git@([\w.-]+):(.+)$/u.exec(remote);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
    if (
      !["https:", "http:", "ssh:"].includes(url.protocol) ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    const path = url.pathname.replace(/\/$/u, "").replace(/\.git$/u, "");
    if (!/^(\/[\w.-]+){2,}$/u.test(path)) {
      return undefined;
    }
    return (url.protocol === "ssh:" ? url.hostname : url.host) + path;
  } catch {
    return undefined;
  }
}

const PR_CLI_TIMEOUT_MS = 5000;
const PR_CLI_MAX_BUFFER = 256 * 1024;

export async function defaultExec(
  command: string,
  args: readonly string[],
  cwd: string,
  options: WorkspaceExecOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): Promise<WorkspaceExecResult> {
  try {
    const { stdout } = await runCommand(command, args, {
      cwd,
      timeout: options.timeoutMs ?? PR_CLI_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? PR_CLI_MAX_BUFFER,
      env: {
        ...gitEnv(environment),
        GH_PROMPT_DISABLED: "1",
        GLAB_NO_PROMPT: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...(command === "git"
          ? {
              GIT_NO_LAZY_FETCH: "1",
              GIT_ALLOW_PROTOCOL: "",
              GIT_NO_REPLACE_OBJECTS: "1",
            }
          : {}),
        ...(options.previewSource !== undefined && options.previewSource !== ""
          ? {
              GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(
                options.previewSource,
              ),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: devNull,
              GIT_CONFIG_COUNT: "0",
              GIT_CONFIG_PARAMETERS: "",
              GIT_ATTR_NOSYSTEM: "1",
            }
          : {}),
      },
    });
    return { ok: true, stdout };
  } catch (error) {
    // merge-tree exits 1 with a complete conflict list. Never parse a timeout or partial output.
    if (
      options.previewSource !== undefined &&
      options.previewSource !== "" &&
      args[0] === "merge-tree" &&
      error instanceof Error &&
      "code" in error &&
      error.code === 1 &&
      "killed" in error &&
      error.killed === false &&
      "stdout" in error &&
      typeof error.stdout === "string"
    ) {
      return { ok: true, stdout: error.stdout };
    }
    return { ok: false, stdout: "" };
  }
}

/** Detect whether a Git remote URL points to GitLab or GitHub (default). */
export function detectPullRequestProvider(
  remoteUrl: string,
): "github" | "gitlab" {
  const trimmed = remoteUrl.trim();
  let host = "";
  const sshMatch = /^[^@\s]+@([^:/\s]+):/u.exec(trimmed);
  if (sshMatch?.[1] !== undefined && sshMatch[1] !== "") {
    host = sshMatch[1].toLowerCase();
  } else {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      host = trimmed.toLowerCase();
    }
  }
  return host.includes("gitlab") ? "gitlab" : "github";
}

type Exec = NonNullable<WorkspaceOpsDeps["exec"]>;
export interface ReviewTarget {
  root: string;
  repo: string;
  branch: string;
  details: boolean;
  remoteName: string;
  provider: "github" | "gitlab";
}

const REPO_CACHE_TTL_MS = 10 * 60_000;
const REPO_CACHE_MISS_TTL_MS = 60_000;
const REPO_CACHE_MAX = 64;
const canonicalRepos = new WeakMap<
  Exec,
  Map<string, { repo: string | null; expiresAt: number }>
>();

function repoHost(repo: string): string {
  const slash = repo.indexOf("/");
  return (slash > 0 ? repo.slice(0, slash) : repo).toLowerCase();
}

interface ReviewLink {
  host: string;
  repo: string;
  number: number;
  url: string;
  lab: boolean;
}

function parseReviewUrl(url: string, lab: boolean): ReviewLink | undefined {
  if (!isSafeHttpUrl(url)) {
    return undefined;
  }
  const parsed = new URL(url);
  if (parsed.search || parsed.hash) {
    return undefined;
  }
  const marker = lab ? "/-/merge_requests/" : "/pull/";
  const at = parsed.pathname.lastIndexOf(marker);
  if (at <= 0) {
    return undefined;
  }
  const repoPath = parsed.pathname.slice(0, at);
  const id = parsed.pathname.slice(at + marker.length);
  const validPath = lab
    ? /^(\/[\w.-]+){2,}$/u.test(repoPath)
    : /^\/[\w.-]+\/[\w.-]+$/u.test(repoPath);
  if (!validPath || !/^[1-9]\d*$/u.test(id)) {
    return undefined;
  }
  const number = Number(id);
  if (!Number.isSafeInteger(number)) {
    return undefined;
  }
  const repo = (parsed.host + repoPath).toLowerCase();
  return {
    host: parsed.host.toLowerCase(),
    repo,
    number,
    lab,
    url: `https://${repo}${marker}${number}`,
  };
}

/** Strip browser suffixes, but reject credentials and paths rewritten by URL parsing. */
export function linkedReview(raw: string): ReviewLink | undefined {
  if (raw.length > 4096) {
    return undefined;
  }
  const url = raw
    .trim()
    .replace(/[?#].*$/u, "")
    .replace(/\/$/u, "")
    .toLowerCase();
  const lab = url.includes("/-/merge_requests/");
  const review = parseReviewUrl(url, lab);
  return review?.url === url &&
    review.host !== (lab ? "github.com" : "gitlab.com")
    ? review
    : undefined;
}

export function canonicalReviewUrl(raw: string): string | undefined {
  return linkedReview(raw)?.url;
}

function reviewNumber(
  url: string,
  repo: string,
  lab: boolean,
): number | undefined {
  const parsed = parseReviewUrl(url, lab);
  return parsed?.repo === repo.toLowerCase() ? parsed.number : undefined;
}

function cachedGithubRepo(exec: Exec, repo: string): string | undefined {
  const entry = canonicalRepos.get(exec)?.get(repo.toLowerCase());
  return entry &&
    entry.expiresAt > Date.now() &&
    entry.repo !== null &&
    entry.repo !== ""
    ? entry.repo
    : undefined;
}

/** Confirm a same-host GitHub rename/transfer via `gh repo view`, cached per `exec`. */
async function resolveGithubRepo(
  root: string,
  repo: string,
  exec: Exec,
): Promise<string | undefined> {
  const key = repo.toLowerCase();
  let cache = canonicalRepos.get(exec);
  const cached = cache?.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.repo ?? undefined;
  }
  const reply = await exec(
    "gh",
    ["repo", "view", repo, "--json", "url"],
    root,
    {
      timeoutMs: PR_CLI_TIMEOUT_MS,
    },
  );
  const data = reviewJson(reply);
  const candidate =
    record(data) && typeof data.url === "string"
      ? reviewRepo(data.url)
      : undefined;
  const resolved =
    candidate !== undefined &&
    candidate !== "" &&
    repoHost(candidate) === repoHost(repo) &&
    candidate.toLowerCase() !== key
      ? candidate
      : undefined;
  if (!cache) {
    cache = new Map();
    canonicalRepos.set(exec, cache);
  }
  cache.delete(key);
  cache.set(key, {
    repo: resolved ?? null,
    expiresAt:
      Date.now() +
      (resolved !== undefined && resolved !== ""
        ? REPO_CACHE_TTL_MS
        : REPO_CACHE_MISS_TTL_MS),
  });
  if (cache.size > REPO_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  return resolved;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function sameProject(
  row: Record<string, unknown>,
  lab: boolean,
): boolean | undefined {
  if (!lab) {
    return typeof row.isCrossRepository === "boolean"
      ? !row.isCrossRepository
      : undefined;
  }
  if (positive(row.source_project_id) && positive(row.target_project_id)) {
    return row.source_project_id === row.target_project_id;
  }
  return undefined;
}

function hasRedirectCandidate(rows: readonly unknown[], repo: string): boolean {
  const host = repoHost(repo);
  const expected = repo.toLowerCase();
  let otherSameHost = false;
  for (const row of rows) {
    if (!record(row) || typeof row.url !== "string") {
      continue;
    }
    const parsed = parseReviewUrl(row.url, false);
    if (!parsed || parsed.host !== host) {
      continue;
    }
    if (parsed.repo === expected) {
      return false;
    }
    otherSameHost = true;
  }
  return otherSameHost;
}

function parseReviewRows(
  rows: readonly unknown[],
  lab: boolean,
  target?: ReviewTarget | ReviewLink,
): WorkspacePullRequestView | null | undefined {
  const includeClosed =
    target !== undefined && ("url" in target || target.details);
  let open: WorkspacePullRequestView | null = null;
  let past: WorkspacePullRequestView | null = null;
  let invalid = false;
  for (const row of rows) {
    if (!record(row)) {
      invalid = true;
      continue;
    }
    const number = lab ? row.iid : row.number;
    const url = lab ? row.web_url : row.url;
    if (!positive(number) || !isSafeHttpUrl(url)) {
      invalid = true;
      continue;
    }
    if (target && "url" in target) {
      if (number !== target.number || url.toLowerCase() !== target.url) {
        return undefined;
      }
    } else if (target) {
      const source = lab ? row.source_branch : row.headRefName;
      const same = sameProject(row, lab);
      if (
        same === false ||
        (typeof source === "string" && source !== target.branch)
      ) {
        continue;
      }
      if (
        same === undefined ||
        source !== target.branch ||
        reviewNumber(url, target.repo, lab) !== number
      ) {
        invalid = true;
        continue;
      }
    }
    const state = typeof row.state === "string" ? row.state.toLowerCase() : "";
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const item = { number, url, ...(title ? { title } : {}) };
    if (state === "open" || (lab && state === "opened")) {
      const draft = lab
        ? row.draft === true || row.work_in_progress === true
        : row.isDraft === true;
      if (!open || number > open.number) {
        open = { ...item, state: draft ? "draft" : "open" };
      }
    } else if (state === "merged" || state === "closed") {
      if (
        (state === "merged" || includeClosed) &&
        (!past || number > past.number)
      ) {
        past = { ...item, state };
      }
    } else {
      invalid = true;
    }
  }
  return open ?? past ?? (invalid ? undefined : null);
}

function parseReviews(
  raw: string,
  lab: boolean,
): WorkspacePullRequestView | null {
  const rows = reviewJson(raw);
  return isList(rows) ? (parseReviewRows(rows, lab) ?? null) : null;
}

export function parseGhPullRequests(
  raw: string,
): WorkspacePullRequestView | null {
  return parseReviews(raw, false);
}

export function parseGlabMergeRequests(
  raw: string,
): WorkspacePullRequestView | null {
  return parseReviews(raw, true);
}

const badgeFields =
  "number,url,state,isDraft,title,isCrossRepository,headRefName";

async function listGhPullRequest(
  target: ReviewTarget,
  exec: Exec,
): Promise<WorkspacePullRequestView | null | undefined> {
  const { root, branch } = target;
  const repo = cachedGithubRepo(exec, target.repo) ?? target.repo;
  const effective = repo === target.repo ? target : { ...target, repo };
  const result = await exec(
    "gh",
    [
      "pr",
      "list",
      `--head=${branch}`,
      "--state",
      "all",
      "--limit",
      "5",
      "--json",
      badgeFields,
      "--repo",
      repo,
    ],
    root,
    { timeoutMs: PR_CLI_TIMEOUT_MS },
  );
  const rows = reviewJson(result);
  if (!isList(rows)) {
    return undefined;
  }
  let pullRequest = parseReviewRows(rows, false, effective);
  if (!pullRequest && hasRedirectCandidate(rows, repo)) {
    const canonical = await resolveGithubRepo(root, repo, exec);
    if (canonical !== undefined && canonical !== "") {
      pullRequest = parseReviewRows(rows, false, {
        ...effective,
        repo: canonical,
      });
    }
  }
  return pullRequest;
}

/** A missing checkout or branch returns null. Read failures return undefined. */
async function reviewTarget(
  req: WorkspacePullRequestRequest & { readonly delivery?: boolean },
  deps: WorkspaceOpsDeps,
  details = false,
): Promise<ReviewTarget | null | undefined> {
  const { root, remoteName } = req;
  const git = async (...args: string[]): Promise<string | undefined> => {
    const result = await deps.git(
      args,
      root,
      "resolving the workspace branch and remote",
      { limitMs: 3000 },
    );
    return result.ok ? result.stdout.trim() : undefined;
  };
  const branch =
    (req.branch?.trim() ?? "") || (await git("branch", "--show-current"));
  if (
    branch === undefined ||
    branch === "" ||
    !isValidBranchRef(branch) ||
    (!details && (branch === "main" || branch === "master")) ||
    (remoteName !== undefined && !isValidBranchRef(remoteName))
  ) {
    return null;
  }
  // A push can expand to all pushurls. Validate both complete URL lists
  // before and after a delivery lookup, even for a named remote.
  const delivery = req.delivery === true;
  const urls = async (
    name: string,
  ): Promise<[string | undefined, string | undefined]> => {
    if (!delivery) {
      return [await git("remote", "get-url", name), undefined];
    }
    return Promise.all([
      git("remote", "get-url", "--all", name),
      git("remote", "get-url", "--push", "--all", name),
    ]);
  };
  let remote = remoteName ?? "origin";
  let [url, push] = await urls(remote);
  // Legacy callers with no selected remote can still use a single non-origin remote.
  if ((url === undefined || url === "") && remoteName === undefined) {
    const only = await git("remote");
    if (only === "") {
      return null;
    }
    if (only !== undefined && isValidBranchRef(only)) {
      remote = only;
      [url, push] = await urls(remote);
    }
  }
  if (url === undefined || url === "") {
    return undefined;
  }
  const repo = reviewRepo(url);
  const key = canonicalRepoKey(url);
  // Git treats owner/repo as a local path. Require actual remote URLs on both sides.
  if (
    repo === undefined ||
    repo === "" ||
    ((req.canonicalKey ?? "") !== "" && key !== req.canonicalKey) ||
    (delivery &&
      (key !== repo.toLowerCase() ||
        push === undefined ||
        reviewRepo(push)?.toLowerCase() !== key ||
        canonicalRepoKey(push) !== key))
  ) {
    return undefined;
  }
  return {
    root,
    repo,
    branch,
    details,
    remoteName: remote,
    provider: detectPullRequestProvider(url),
  };
}

async function findReview(
  target: ReviewTarget,
  exec: Exec,
): Promise<WorkspacePullRequestView | null | undefined> {
  const { root, repo, branch } = target;
  if (target.provider === "gitlab") {
    const reply = await exec(
      "glab",
      [
        "mr",
        "list",
        `--source-branch=${branch}`,
        "--all",
        "--per-page",
        "5",
        "-F",
        "json",
        "--repo",
        `https://${repo}`,
      ],
      root,
      { timeoutMs: PR_CLI_TIMEOUT_MS },
    );
    const rows = reviewJson(reply);
    return isList(rows) ? parseReviewRows(rows, true, target) : undefined;
  }
  return listGhPullRequest(target, exec);
}

/** The background badge never fetches discussion, checks or Git comparisons. */
export async function workspacePullRequest(
  req: WorkspacePullRequestRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspacePullRequestReply> {
  const exec = deps.exec ?? defaultExec;
  if (req.linkedUrl !== undefined) {
    const link = linkedReview(req.linkedUrl);
    // Only query known providers on the checkout machine. Other hosts remain links.
    if (
      req.branch !== undefined ||
      !link ||
      (link.host !== "github.com" && link.host !== "gitlab.com") ||
      !(await reviewTarget(req, deps, true))
    ) {
      return { pullRequest: null };
    }
    const row = await viewReview(req.root, exec, link, false);
    return { pullRequest: parseReviewRows([row], link.lab, link) ?? null };
  }
  const target = await reviewTarget(req, deps);
  return {
    pullRequest: target ? ((await findReview(target, exec)) ?? null) : null,
  };
}

/** A checkout can change while the provider is answering, even if its PR is still valid. */
export async function workspacePullRequestDetails(
  req: WorkspacePullRequestDetailsRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspacePullRequestDetailsReply> {
  const checkBranch = async (): Promise<
    WorkspacePullRequestDetailsReply | undefined
  > => {
    const current = await deps.git(
      ["branch", "--show-current"],
      req.root,
      "checking the reviewed branch",
      { limitMs: 3000 },
    );
    if (!current.ok) {
      return unavailable;
    }
    if (current.stdout.trim() !== req.branch) {
      return { details: null, error: "branch_changed" };
    }
    return undefined;
  };
  const before = await checkBranch();
  if (before) {
    return before;
  }
  if (!req.branch) {
    return { details: null };
  }
  const reply = await readDetails(req, deps);
  return (await checkBranch()) ?? reply;
}

const unavailable = { details: null, error: "unavailable" } as const;

/** Query only the selected review. Recheck its identity in case it changed after the list. */
async function readDetails(
  req: WorkspacePullRequestDetailsRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspacePullRequestDetailsReply> {
  const { root } = req;
  const target = await reviewTarget(req, deps, true);
  if (!target) {
    return target === null && req.delivery !== true
      ? { details: null }
      : unavailable;
  }
  const exec = deps.exec ?? defaultExec;
  if (req.delivery === true) {
    const result = await readDelivery(target, deps.git, exec, (rows, repo) =>
      parseReviewRows(rows, false, { ...target, repo }),
    );
    if (!result) {
      return unavailable;
    }
    const current = await reviewTarget(
      { ...req, remoteName: target.remoteName },
      deps,
      true,
    );
    return current?.repo.toLowerCase() === target.repo.toLowerCase()
      ? result
      : unavailable;
  }
  const review = await findReview(target, exec);
  if (review === undefined) {
    return unavailable;
  }
  if (review === null) {
    return { details: null };
  }
  const lab = target.provider === "gitlab";
  const link = parseReviewUrl(review.url, lab);
  if (!link) {
    return unavailable;
  }
  const row = await viewReview(root, exec, link, true);
  if (!record(row)) {
    return unavailable;
  }
  const view = parseReviewRows([row], lab, { ...target, repo: link.repo });
  if (!view || view.number !== review.number) {
    return unavailable;
  }
  return { details: await describeReview(view, row, lab, root, exec) };
}

async function viewReview(
  root: string,
  exec: Exec,
  link: ReviewLink,
  details: boolean,
): Promise<unknown> {
  const { repo, lab } = link;
  const number = String(link.number);
  const fields = details
    ? `${
        badgeFields
      },updatedAt,baseRefName,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,comments,reviews`
    : badgeFields;
  const result = await exec(
    lab ? "glab" : "gh",
    lab
      ? ["mr", "view", number, "--output", "json", "--repo", `https://${repo}`]
      : ["pr", "view", number, "--json", fields, "--repo", repo],
    root,
    {
      timeoutMs: PR_CLI_TIMEOUT_MS,
      maxBuffer: details ? 2 * 1024 * 1024 : PR_CLI_MAX_BUFFER,
    },
  );
  return reviewJson(result);
}
