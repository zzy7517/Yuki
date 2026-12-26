import { execFile } from "node:child_process";
import { gitEnv } from "./git";
import {
  canonicalRepoKey,
  type WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { isValidBranchRef } from "./remote-git";
import type {
  WorkspaceExecOptions,
  WorkspaceExecResult,
  WorkspaceOpsDeps,
  WorkspacePullRequestRequest,
  WorkspacePullRequestReply,
} from "./workspace-ops";

/** Pin badge lookups to the checkout's remote host and project. Never pass URL credentials to a CLI. */
export function reviewRepo(remote: string): string | undefined {
  const scp = /^git@([\w.-]+):(.+)$/.exec(remote);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
    if (
      !["https:", "http:", "ssh:"].includes(url.protocol) ||
      url.search ||
      url.hash
    )
      return;
    const path = url.pathname.replace(/\/$/, "").replace(/\.git$/, "");
    if (!/^(\/[\w.-]+){2,}$/.test(path)) return;
    return (url.protocol === "ssh:" ? url.hostname : url.host) + path;
  } catch {
    return;
  }
}

const PR_CLI_TIMEOUT_MS = 5_000;
const PR_CLI_MAX_BUFFER = 256 * 1024;

export function defaultExec(
  command: string,
  args: readonly string[],
  cwd: string,
  options: WorkspaceExecOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): Promise<WorkspaceExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      {
        cwd,
        timeout: options.timeoutMs ?? PR_CLI_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? PR_CLI_MAX_BUFFER,
        windowsHide: true,
        env: {
          ...gitEnv(environment),
          GH_PROMPT_DISABLED: "1",
          GLAB_NO_PROMPT: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, stdout: "" });
          return;
        }
        resolve({
          ok: true,
          stdout: typeof stdout === "string" ? stdout : String(stdout),
        });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

function isSafeHttpUrl(url: unknown): url is string {
  return (
    typeof url === "string" &&
    (url.startsWith("https://") || url.startsWith("http://"))
  );
}

/** Detect whether a Git remote URL points to GitLab or GitHub (default). */
export function detectPullRequestProvider(
  remoteUrl: string,
): "github" | "gitlab" {
  const trimmed = remoteUrl.trim();
  let host = "";
  const sshMatch = /^[^@\s]+@([^:/\s]+):/.exec(trimmed);
  if (sshMatch?.[1]) {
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
type Target = { root: string; repo: string; branch: string };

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

function parseReviewUrl(url: string, lab: boolean) {
  if (!isSafeHttpUrl(url)) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.search || parsed.hash) return;
  const marker = lab ? "/-/merge_requests/" : "/pull/";
  const at = parsed.pathname.lastIndexOf(marker);
  if (at <= 0) return;
  const repoPath = parsed.pathname.slice(0, at);
  const id = parsed.pathname.slice(at + marker.length);
  const validPath = lab
    ? /^(\/[\w.-]+){2,}$/.test(repoPath)
    : /^\/[\w.-]+\/[\w.-]+$/.test(repoPath);
  if (!validPath || !/^[1-9]\d*$/.test(id)) return;
  const number = Number(id);
  if (!Number.isSafeInteger(number)) return;
  return {
    host: parsed.host.toLowerCase(),
    repo: (parsed.host + repoPath).toLowerCase(),
    number,
  };
}

function reviewNumber(url: string, repo: string, lab: boolean) {
  const parsed = parseReviewUrl(url, lab);
  return parsed?.repo === repo.toLowerCase() ? parsed.number : undefined;
}

function cachedGithubRepo(exec: Exec, repo: string): string | undefined {
  const entry = canonicalRepos.get(exec)?.get(repo.toLowerCase());
  return entry && entry.expiresAt > Date.now() && entry.repo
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
  if (cached && cached.expiresAt > Date.now()) return cached.repo ?? undefined;
  const reply = await exec(
    "gh",
    ["repo", "view", repo, "--json", "url"],
    root,
    {
      timeoutMs: PR_CLI_TIMEOUT_MS,
    },
  );
  let resolved: string | undefined;
  if (reply.ok) {
    try {
      const data: unknown = JSON.parse(reply.stdout);
      const candidate =
        record(data) && typeof data.url === "string"
          ? reviewRepo(data.url)
          : undefined;
      if (
        candidate &&
        repoHost(candidate) === repoHost(repo) &&
        candidate.toLowerCase() !== key
      ) {
        resolved = candidate;
      }
    } catch {
      resolved = undefined;
    }
  }
  if (!cache) {
    cache = new Map();
    canonicalRepos.set(exec, cache);
  }
  cache.delete(key);
  cache.set(key, {
    repo: resolved ?? null,
    expiresAt:
      Date.now() + (resolved ? REPO_CACHE_TTL_MS : REPO_CACHE_MISS_TTL_MS),
  });
  if (cache.size > REPO_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return resolved;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameProject(row: Record<string, unknown>, lab: boolean) {
  if (!lab)
    return typeof row.isCrossRepository === "boolean"
      ? !row.isCrossRepository
      : undefined;
  if (positive(row.source_project_id) && positive(row.target_project_id))
    return row.source_project_id === row.target_project_id;
  return undefined;
}

function parseJsonRows(raw: string): unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function hasRedirectCandidate(rows: readonly unknown[], repo: string): boolean {
  const host = repoHost(repo);
  const expected = repo.toLowerCase();
  let otherSameHost = false;
  for (const row of rows) {
    if (!record(row) || typeof row.url !== "string") continue;
    const parsed = parseReviewUrl(row.url, false);
    if (!parsed || parsed.host !== host) continue;
    if (parsed.repo === expected) return false;
    otherSameHost = true;
  }
  return otherSameHost;
}

function parseReviewRows(
  rows: readonly unknown[],
  lab: boolean,
  target?: Target,
): WorkspacePullRequestView | null {
  let open: WorkspacePullRequestView | null = null;
  let merged: WorkspacePullRequestView | null = null;
  for (const row of rows) {
    if (!record(row)) continue;
    const number = lab ? row.iid : row.number;
    const url = lab ? row.web_url : row.url;
    if (
      !positive(number) ||
      !isSafeHttpUrl(url) ||
      (target &&
        (reviewNumber(url, target.repo, lab) !== number ||
          (lab ? row.source_branch : row.headRefName) !== target.branch))
    )
      continue;
    if (target && !sameProject(row, lab)) continue;
    const state = typeof row.state === "string" ? row.state.toLowerCase() : "";
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const item = { number, url, ...(title ? { title } : {}) };
    if (state === "open" || (lab && state === "opened")) {
      const draft = lab
        ? row.draft === true || row.work_in_progress === true
        : row.isDraft === true;
      if (!open || number > open.number)
        open = { ...item, state: draft ? "draft" : "open" };
    } else if (state === "merged" && (!merged || number > merged.number))
      merged = { ...item, state: "merged" };
  }
  return open ?? merged;
}

function parseReviews(
  raw: string,
  lab: boolean,
  target?: Target,
): WorkspacePullRequestView | null {
  const rows = parseJsonRows(raw);
  return rows ? parseReviewRows(rows, lab, target) : null;
}

export function parseGhPullRequests(raw: string) {
  return parseReviews(raw, false);
}

export function parseGlabMergeRequests(raw: string) {
  return parseReviews(raw, true);
}

async function listGhPullRequest(
  target: Target,
  exec: Exec,
): Promise<WorkspacePullRequestView | null> {
  const { root, branch } = target;
  const repo = cachedGithubRepo(exec, target.repo) ?? target.repo;
  const effective = repo === target.repo ? target : { ...target, repo };
  const result = await exec(
    "gh",
    [
      "pr",
      "list",
      "--head=" + branch,
      "--state",
      "all",
      "--limit",
      "5",
      "--json",
      "number,url,state,isDraft,title,isCrossRepository,headRefName",
      "--repo",
      repo,
    ],
    root,
    { timeoutMs: PR_CLI_TIMEOUT_MS },
  );
  if (!result.ok) return null;
  const rows = parseJsonRows(result.stdout);
  if (!rows) return null;
  let pullRequest = parseReviewRows(rows, false, effective);
  if (!pullRequest && hasRedirectCandidate(rows, repo)) {
    const canonical = await resolveGithubRepo(root, repo, exec);
    if (canonical) {
      pullRequest = parseReviewRows(rows, false, {
        ...effective,
        repo: canonical,
      });
    }
  }
  return pullRequest;
}

/** Read-only PR/MR status lookup; shows open/draft/merged reviews and degrades silently on errors. */
export async function workspacePullRequest(
  req: WorkspacePullRequestRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspacePullRequestReply> {
  const empty = { pullRequest: null };
  const { root, remoteName } = req;
  const git = async (...args: string[]) => {
    const result = await deps.git(
      args,
      root,
      "resolving the workspace branch and remote",
      { limitMs: 3000 },
    );
    return result.ok ? result.stdout.trim() : "";
  };
  const branch = req.branch?.trim() || (await git("branch", "--show-current"));
  if (
    !isValidBranchRef(branch) ||
    branch === "main" ||
    branch === "master" ||
    (remoteName !== undefined && !isValidBranchRef(remoteName))
  )
    return empty;
  let url = await git("remote", "get-url", remoteName ?? "origin");
  // Legacy callers with no selected remote can still use a single non-origin remote.
  if (!url && remoteName === undefined) {
    const only = await git("remote");
    if (isValidBranchRef(only)) url = await git("remote", "get-url", only);
  }
  const repo = reviewRepo(url);
  if (!repo || (req.canonicalKey && canonicalRepoKey(url) !== req.canonicalKey))
    return empty;
  const target = { root, repo, branch };
  const exec = deps.exec ?? defaultExec;
  if (detectPullRequestProvider(url) === "gitlab") {
    const reply = await exec(
      "glab",
      [
        "mr",
        "list",
        "--source-branch=" + branch,
        "--all",
        "--per-page",
        "5",
        "-F",
        "json",
        "--repo",
        "https://" + repo,
      ],
      root,
      { timeoutMs: PR_CLI_TIMEOUT_MS },
    );
    return {
      pullRequest: reply.ok ? parseReviews(reply.stdout, true, target) : null,
    };
  }
  return { pullRequest: await listGhPullRequest(target, exec) };
}
