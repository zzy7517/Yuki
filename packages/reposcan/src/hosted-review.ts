import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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

export type HostedReviewRequest = {
  root: string;
  repo: string;
  branch: string;
  create?: { base: string; title: string; body: string; draft: boolean };
};

export type HostedReviewReply =
  | { pullRequest: WorkspacePullRequestView | null }
  | {
      error: "gh_auth" | "gh_missing" | "pr_lookup_failed" | "pr_create_failed";
    };

/** Pin list/create to the same host and project as the push. Never pass URL credentials to a CLI. */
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
      (error, stdout, stderr) => {
        if (error) {
          const failure =
            error.code === "ENOENT"
              ? "missing"
              : /auth login|not logged in|authentication|HTTP 401|bad credentials/i.test(
                    stderr,
                  )
                ? "auth"
                : "failed";
          resolve({ ok: false, stdout: "", failure });
          return;
        }
        resolve({
          ok: true,
          stdout: typeof stdout === "string" ? stdout : String(stdout),
        });
      },
    );
    // A CLI may exit before consuming stdin (e.g. missing authentication).
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.stdin);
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
type Target = Pick<HostedReviewRequest, "root" | "repo" | "branch">;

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

const OPEN_LIMIT = 100;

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

// undefined is an invalid response. Only null is evidence of absence.
function parseReviewRows(
  rows: readonly unknown[],
  lab: boolean,
  target?: Target,
  strict = false,
): WorkspacePullRequestView | null | undefined {
  let open: WorkspacePullRequestView | null = null;
  let merged: WorkspacePullRequestView | null = null;
  for (const row of rows) {
    if (!record(row)) {
      if (strict) return;
      continue;
    }
    const number = lab ? row.iid : row.number;
    const url = lab ? row.web_url : row.url;
    if (
      !positive(number) ||
      !isSafeHttpUrl(url) ||
      (target &&
        (reviewNumber(url, target.repo, lab) !== number ||
          (lab ? row.source_branch : row.headRefName) !== target.branch))
    ) {
      if (strict) return;
      continue;
    }
    if (target) {
      const local = sameProject(row, lab);
      if (local === undefined && strict) return;
      if (!local) continue;
    }
    const state = typeof row.state === "string" ? row.state.toLowerCase() : "";
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const item = { number, url, ...(title ? { title } : {}) };
    if (state === "open" || (lab && state === "opened")) {
      // Never bind or retry an ambiguous write using the CLI's sort order.
      if (strict && open) return;
      const draft = lab
        ? row.draft === true || row.work_in_progress === true
        : row.isDraft === true;
      if (!open || number > open.number)
        open = { ...item, state: draft ? "draft" : "open" };
    } else if (strict) return;
    else if (state === "merged" && (!merged || number > merged.number))
      merged = { ...item, state: "merged" };
  }
  if (strict && rows.length >= OPEN_LIMIT) return;
  return open ?? merged;
}

function parseReviews(
  raw: string,
  lab: boolean,
  target?: Target,
  strict = false,
): WorkspacePullRequestView | null | undefined {
  const rows = parseJsonRows(raw);
  return rows ? parseReviewRows(rows, lab, target, strict) : undefined;
}

export function parseGhPullRequests(raw: string) {
  return parseReviews(raw, false) ?? null;
}

export function parseGlabMergeRequests(raw: string) {
  return parseReviews(raw, true) ?? null;
}

function failure(
  result: WorkspaceExecResult,
  creating: boolean,
): HostedReviewReply {
  if (result.failure === "auth") return { error: "gh_auth" };
  if (result.failure === "missing") return { error: "gh_missing" };
  return { error: creating ? "pr_create_failed" : "pr_lookup_failed" };
}

async function listReviews(
  target: Target,
  exec: Exec,
  mode: "badge" | "open",
): Promise<HostedReviewReply> {
  const { root, branch } = target;
  const repo = cachedGithubRepo(exec, target.repo) ?? target.repo;
  const effective = repo === target.repo ? target : { ...target, repo };
  const strict = mode === "open";
  const args = [
    "pr",
    "list",
    "--head=" + branch,
    "--state",
    strict ? "open" : "all",
    "--limit",
    strict ? String(OPEN_LIMIT) : "5",
    "--json",
    "number,url,state,isDraft,title,isCrossRepository,headRefName",
    "--repo",
    repo,
  ];
  const result = await exec("gh", args, root, {
    timeoutMs: strict ? 15_000 : PR_CLI_TIMEOUT_MS,
  });
  if (!result.ok) return failure(result, false);
  const rows = parseJsonRows(result.stdout);
  if (!rows) return { error: "pr_lookup_failed" };
  let pullRequest = parseReviewRows(rows, false, effective, strict);
  if (!pullRequest && hasRedirectCandidate(rows, repo)) {
    const canonical = await resolveGithubRepo(root, repo, exec);
    if (canonical) {
      pullRequest = parseReviewRows(
        rows,
        false,
        { ...effective, repo: canonical },
        strict,
      );
    }
  }
  return pullRequest === undefined
    ? { error: "pr_lookup_failed" }
    : { pullRequest };
}

/** The passive badge also shows merged reviews and silently degrades on errors. */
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
  // Keep the existing read-only MR badge separate from the GitHub write path.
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
      canCreate: false,
      pullRequest: reply.ok
        ? (parseReviews(reply.stdout, true, target) ?? null)
        : null,
    };
  }
  const result = await listReviews(target, exec, "badge");
  return "error" in result ? empty : result;
}

export async function hostedReview(
  req: HostedReviewRequest,
  exec: Exec = defaultExec,
): Promise<HostedReviewReply> {
  const { repo, branch, root, create } = req;
  if (
    reviewRepo("https://" + repo) !== repo ||
    !isValidBranchRef(branch) ||
    detectPullRequestProvider("https://" + repo) !== "github"
  )
    return { error: "pr_lookup_failed" };
  if (!create) return listReviews(req, exec, "open");
  if (
    !isValidBranchRef(create.base) ||
    create.base === branch ||
    !create.title.trim()
  )
    return { error: "pr_create_failed" };
  const effectiveRepo = cachedGithubRepo(exec, repo) ?? repo;
  const args = [
    "pr",
    "create",
    "--base",
    create.base,
    "--head",
    branch,
    "--body-file",
    "-",
    "--title",
    create.title,
    "--repo",
    effectiveRepo,
  ];
  if (create.draft) args.push("--draft");
  const result = await exec("gh", args, root, {
    timeoutMs: 45_000,
    stdin: create.body,
  });
  if (!result.ok) return failure(result, true);
  const tokens = result.stdout.split(/\s+/);
  const match = (targetRepo: string) => {
    for (const url of tokens) {
      const number = reviewNumber(url, targetRepo, false);
      if (number) return { url, number };
    }
    return undefined;
  };
  let found = match(effectiveRepo);
  if (
    !found &&
    tokens.some(
      (t) => parseReviewUrl(t, false)?.host === repoHost(effectiveRepo),
    )
  ) {
    const canonical = await resolveGithubRepo(root, effectiveRepo, exec);
    if (canonical) found = match(canonical);
  }
  if (found) {
    return {
      pullRequest: {
        number: found.number,
        url: found.url,
        title: create.title,
        state: create.draft ? "draft" : "open",
      },
    };
  }
  return { error: "pr_create_failed" };
}

/** Resolve only regular blobs in an immutable tree. Git cannot descend through a
 * symlink blob, and cat-file reads the object id, never a checkout path. */
export async function reviewTemplate(
  git: (args: string[]) => Promise<string>,
  tree: string,
): Promise<string> {
  const paths = [".github/", "", "docs/"].flatMap((prefix) =>
    ["pull_request_template.md", "PULL_REQUEST_TEMPLATE.md"].map(
      (name) => prefix + name,
    ),
  );
  const entries = (
    await git(["ls-tree", "--full-tree", "-l", "-z", tree, "--", ...paths])
  ).split("\0");
  for (const path of paths) {
    const entry = entries.find((line) => line.endsWith("\t" + path));
    const match = /^100(?:644|755) blob ([a-f0-9]+)\s+(\d+)\t/.exec(
      entry ?? "",
    );
    if (!match?.[1] || Number(match[2]) > 32_768) continue;
    const template = await git(["cat-file", "blob", match[1]]);
    if (!template.includes("\0") && template.trim()) return template.trim();
  }
  return "";
}

/** Predict commitAll's tree, including untracked files, Git filters, modes and
 * symlinks. Neither the index nor new blobs belong in the user's repo on preview. */
export async function reviewTree(
  root: string,
  git = "git",
  environment = process.env,
): Promise<string> {
  const env = gitEnv(environment);
  const run = async (...args: string[]) =>
    (
      await promisify(execFile)(git, ["--no-replace-objects", ...args], {
        cwd: root,
        env,
        timeout: 30_000,
        windowsHide: true,
      })
    ).stdout.trimEnd();
  const path = (name: string) =>
    run("rev-parse", "--path-format=absolute", "--git-path", name);
  const [index, objects] = await Promise.all([path("index"), path("objects")]);
  const dir = await mkdtemp(join(tmpdir(), "yuki-review-"));
  try {
    env.GIT_INDEX_FILE = join(dir, "index");
    env.GIT_OBJECT_DIRECTORY = join(dir, "objects");
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects);
    await mkdir(env.GIT_OBJECT_DIRECTORY);
    await copyFile(index, env.GIT_INDEX_FILE);
    // Preview must not fire a repository's post-index-change hook.
    await run("-c", "core.hooksPath=" + dir, "add", "-A");
    return await run("-c", "core.hooksPath=" + dir, "write-tree");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
