/*
 * Open pull requests found in task worktrees: collected into a set of their own, then kept up to
 * date by asking GitHub again on a timer.
 *
 * Discovery runs `gh pr list` in each local worktree that still has a path (or against a known
 * `owner/repo` + head branch). SSH worktrees are skipped for discovery: the remote program has
 * no `gh` surface, and a remote without a token cannot list PRs — the host's own worktrees are
 * what this host can always ask; remote ones wait until they are reachable from here somehow.
 * Status of already-tracked open PRs is asked of the host's `gh` with `--repo` + number, so it
 * does not need the worktree any more.
 *
 * `gh` inherits the host process environment (proxy included when the launcher sets one), the
 * same way `packages/places` runs it. Failures are soft: a missing `gh`, a network error, or a
 * bad JSON answer is a warning and an empty result for that look, never a throw that stops the
 * host.
 */
import type {
  OpenPullRequestState,
  OpenPullRequestView,
  PullRequestSections,
  PullRequestsScanResult,
  PullRequestsScanTaskResult,
} from "@eta/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProjectRecord } from "../projects";
import type { Row, Store } from "../store";
import type { TaskRecord } from "./store";

const run = promisify(execFile);

/** How long `gh` or git has to answer one question. */
const ASK_MS = 20_000;

/** How long a closed/merged row stays before the store drops it. */
const CLOSED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** How often discovery + refresh run on their own. */
const HOURLY_MS = 60 * 60 * 1000;

interface DiscoveredPullRequest {
  repo: string;
  number: number;
  title: string;
  body: string | null;
  url: string;
  state: OpenPullRequestState;
}

interface PullRequestStatus {
  state: OpenPullRequestState;
  title: string;
  body: string | null;
  url: string;
}

/** `owner/repo#number`. */
export const pullRequestId = (repo: string, number: number): string =>
  `${repo}#${number}`;

/** Normalize GitHub's state words to the ones the store keeps. */
function normalizePrState(raw: unknown): OpenPullRequestState | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (upper === "OPEN" || upper === "MERGED" || upper === "CLOSED")
    return upper;
  return null;
}

/**
 * `owner/repo` from a git remote URL (HTTPS or SSH). Anything that is not GitHub, or cannot be
 * read, is null.
 */
export function githubRepoFromRemote(remote: string): string | null {
  const trimmed = remote.trim();
  if (trimmed === "") return null;
  const ssh = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (ssh !== null) return `${ssh[1]}/${ssh[2]}`;
  const https =
    /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (https !== null) return `${https[1]}/${https[2]}`;
  const sshUrl =
    /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshUrl !== null) return `${sshUrl[1]}/${sshUrl[2]}`;
  return null;
}

/**
 * One row of `gh pr list --json …`, as collected. `defaultRepo` fills `owner/repo` when the
 * JSON has no repository field (the usual case when `--repo` was already passed).
 */
export function parseGhPrListJson(
  stdout: string,
  defaultRepo?: string,
): DiscoveredPullRequest[] {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: DiscoveredPullRequest[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const number = row.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1)
      continue;
    const title = typeof row.title === "string" ? row.title : "";
    const url = typeof row.url === "string" ? row.url : "";
    if (url === "") continue;
    const state = normalizePrState(row.state) ?? "OPEN";
    if (state !== "OPEN") continue;
    const body =
      typeof row.body === "string" && row.body.trim() !== "" ? row.body : null;
    const fromJson =
      typeof row.repo === "string" && row.repo.includes("/")
        ? row.repo
        : typeof row.repository === "object" &&
            row.repository !== null &&
            typeof (row.repository as { nameWithOwner?: unknown })
              .nameWithOwner === "string"
          ? (row.repository as { nameWithOwner: string }).nameWithOwner
          : null;
    const repo = fromJson ?? defaultRepo ?? null;
    if (repo === null || !repo.includes("/")) continue;
    out.push({ repo, number, title, body, url, state });
  }
  return out;
}

/** `gh pr view --json state,title,body,url` for one PR. */
export function parseGhPrViewJson(stdout: string): PullRequestStatus | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const row = raw as Record<string, unknown>;
  const state = normalizePrState(row.state);
  if (state === null) return null;
  const url = typeof row.url === "string" ? row.url : "";
  if (url === "") return null;
  return {
    state,
    title: typeof row.title === "string" ? row.title : "",
    body:
      typeof row.body === "string" && row.body.trim() !== "" ? row.body : null,
    url,
  };
}

/**
 * Apply a status look to one tracked PR. Merged/closed leave the open list; the row may stay
 * with the new state for a short history.
 */
export function applyPullRequestStatus(
  held: OpenPullRequestView,
  status: PullRequestStatus,
  now: number,
): OpenPullRequestView {
  return {
    ...held,
    title: status.title || held.title,
    body: status.body,
    url: status.url || held.url,
    state: status.state,
    checkedAt: now,
  };
}

/** Drop closed/merged rows older than `CLOSED_KEEP_MS`. */
export function pruneClosedPullRequests(
  rows: readonly OpenPullRequestView[],
  now: number,
): OpenPullRequestView[] {
  return rows.filter(
    (one) => one.state === "OPEN" || now - one.checkedAt < CLOSED_KEEP_MS,
  );
}

/** Only open rows, newest discovery first. */
export function openPullRequestsOnly(
  rows: readonly OpenPullRequestView[],
): OpenPullRequestView[] {
  return rows
    .filter((one) => one.state === "OPEN")
    .sort((a, b) => b.discoveredAt - a.discoveredAt || b.number - a.number);
}

/* ------------------------------------------------------------------ running gh / git */

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  missing?: boolean;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

/** Environment `gh` and git run in: the host's own, so a launcher-set proxy reaches GitHub. */
const commandEnv = (): NodeJS.ProcessEnv => ({ ...process.env });

const nodeCommandRunner: CommandRunner = async (
  command,
  args,
  options = {},
) => {
  try {
    const result = await run(command, [...args], {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? ASK_MS,
      env: options.env ?? commandEnv(),
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      code: 0,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
    };
  } catch (error) {
    const err = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      killed?: boolean;
    };
    if (err.code === "ENOENT")
      return { code: 127, stdout: "", stderr: "", missing: true };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
};

/* ------------------------------------------------------------------ store */

interface PrRow extends Row {
  id: string;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  url: string;
  state: string;
  discovered_at: number;
  checked_at: number;
}

const viewOf = (row: PrRow): OpenPullRequestView => ({
  id: row.id,
  repo: row.repo,
  number: Number(row.number),
  title: row.title,
  body: row.body,
  url: row.url,
  state: (normalizePrState(row.state) ?? "CLOSED") as OpenPullRequestState,
  discoveredAt: Number(row.discovered_at),
  checkedAt: Number(row.checked_at),
});

/* ------------------------------------------------------------------ the tracker */

interface OpenPullRequestsDeps {
  store: Store;
  /** Every task, archived or not: a worktree path is what discovery asks. */
  tasks: () => readonly TaskRecord[];
  projects: () => readonly ProjectRecord[];
  /** This host's machine id: only worktrees on it are discovered with local `gh`. */
  primaryMachineId: string;
  onChange?: (() => void) | undefined;
  now?: (() => number) | undefined;
  warn?: ((message: string) => void) | undefined;
  /** Tests inject a runner; the host uses the machine's `gh`/`git`. */
  run?: CommandRunner | undefined;
}

export class OpenPullRequests {
  readonly #deps: OpenPullRequestsDeps;
  readonly #run: CommandRunner;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  #scanning = false;
  #lastScanAt: number | null = null;
  #lastRefreshAt: number | null = null;
  #hourly: ReturnType<typeof setInterval> | undefined;

  constructor(deps: OpenPullRequestsDeps) {
    this.#deps = deps;
    this.#run = deps.run ?? nodeCommandRunner;
    this.#now = deps.now ?? (() => Date.now());
    this.#warn = deps.warn ?? (() => undefined);
  }

  /** Start the hourly discovery + refresh; a host told not to (`timer: false`) never calls this. */
  start(): void {
    if (this.#hourly !== undefined) return;
    void this.scan().catch((error: unknown) => {
      this.#warn(
        `[pullRequests] the startup look failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    this.#hourly = setInterval(() => {
      void this.scan().catch((error: unknown) => {
        this.#warn(
          `[pullRequests] the hourly look failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, HOURLY_MS);
    this.#hourly.unref();
  }

  stop(): void {
    if (this.#hourly !== undefined) {
      clearInterval(this.#hourly);
      this.#hourly = undefined;
    }
  }

  list(): OpenPullRequestView[] {
    return openPullRequestsOnly(this.#all());
  }

  report(): PullRequestSections["report"] {
    return {
      scanning: this.#scanning,
      lastScanAt: this.#lastScanAt,
      lastRefreshAt: this.#lastRefreshAt,
    };
  }

  /**
   * Discover open PRs from every local task worktree, then refresh the state of every tracked
   * open one. Soft: each look that fails is logged and skipped.
   */
  async scan(): Promise<PullRequestsScanResult> {
    if (this.#scanning) {
      for (let waited = 0; waited < 60_000 && this.#scanning; waited += 100)
        await new Promise((resolve) => setTimeout(resolve, 100));
      return { looked: 0, discovered: 0, refreshed: 0 };
    }
    this.#scanning = true;
    this.#deps.onChange?.();
    let looked = 0;
    let discovered = 0;
    let refreshed = 0;
    try {
      const discovery = await this.#discover(undefined);
      looked = discovery.looked;
      discovered = discovery.discovered;
      this.#lastScanAt = this.#now();
      this.#deps.onChange?.();
      refreshed = await this.#refreshOpen();
      this.#lastRefreshAt = this.#now();
      this.#prune();
    } finally {
      this.#scanning = false;
      this.#deps.onChange?.();
    }
    return { looked, discovered, refreshed };
  }

  /** Discover open PRs for one task's local worktrees (what opening a task's page asks for). */
  async scanTask(taskId: string): Promise<PullRequestsScanTaskResult> {
    const result = await this.#discover(taskId);
    this.#deps.onChange?.();
    return result;
  }

  #all(): OpenPullRequestView[] {
    return this.#deps.store
      .all<PrRow>(
        "SELECT id, repo, number, title, body, url, state, discovered_at, checked_at FROM open_pull_request",
      )
      .map(viewOf);
  }

  #writeAll(rows: readonly OpenPullRequestView[]): void {
    this.#deps.store.transaction(() => {
      this.#deps.store.run("DELETE FROM open_pull_request");
      for (const one of rows) {
        this.#deps.store.run(
          `INSERT INTO open_pull_request
            (id, repo, number, title, body, url, state, discovered_at, checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          one.id,
          one.repo,
          one.number,
          one.title,
          one.body,
          one.url,
          one.state,
          one.discoveredAt,
          one.checkedAt,
        );
      }
    });
  }

  #upsert(found: readonly DiscoveredPullRequest[]): number {
    const now = this.#now();
    const known = new Set(this.#all().map((one) => one.id));
    let discovered = 0;
    for (const one of found) {
      if (one.state !== "OPEN") continue;
      const id = pullRequestId(one.repo, one.number);
      const fresh = !known.has(id);
      // One row. A refresh updating some other PR, or a scan that just inserted one, is not rewritten.
      this.#deps.store.run(
        `INSERT INTO open_pull_request
           (id, repo, number, title, body, url, state, discovered_at, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           body = excluded.body,
           url = excluded.url,
           state = 'OPEN',
           checked_at = excluded.checked_at`,
        id,
        one.repo,
        one.number,
        one.title,
        one.body,
        one.url,
        now,
        now,
      );
      if (fresh) {
        known.add(id);
        discovered += 1;
      }
    }
    return discovered;
  }

  /** One tracked row, brought up to date. A scan that found a new PR while this ran is left in place. */
  #update(one: OpenPullRequestView): void {
    this.#deps.store.run(
      `UPDATE open_pull_request
          SET title = ?, body = ?, url = ?, state = ?, checked_at = ?
        WHERE id = ?`,
      one.title,
      one.body,
      one.url,
      one.state,
      one.checkedAt,
      one.id,
    );
  }

  #prune(): void {
    const all = this.#all();
    const next = pruneClosedPullRequests(all, this.#now());
    if (next.length !== all.length) this.#writeAll(next);
  }

  /**
   * Worktrees to ask: every task (or one), with a path, on this host's machine. SSH projects are
   * left out — see the file header.
   */
  #targets(taskId: string | undefined): {
    path: string;
    branch: string | null;
  }[] {
    // The directory a worktree is of, by its id, with the project it belongs to.
    const directories = new Map(
      this.#deps
        .projects()
        .flatMap((project) =>
          project.directories.map(
            (directory) => [directory.id, { project, directory }] as const,
          ),
        ),
    );
    const out: { path: string; branch: string | null }[] = [];
    const seen = new Set<string>();
    for (const task of this.#deps.tasks()) {
      if (taskId !== undefined && task.id !== taskId) continue;
      for (const workspace of task.workspaces) {
        if (workspace.path === null) continue;
        const found = directories.get(workspace.directoryId);
        if (found === undefined) continue;
        if (found.directory.machineId !== this.#deps.primaryMachineId) {
          // SSH (or another machine): no remote `gh` op yet; skip rather than fail the scan.
          continue;
        }
        if (seen.has(workspace.path)) continue;
        seen.add(workspace.path);
        out.push({ path: workspace.path, branch: workspace.branch });
      }
    }
    return out;
  }

  async #discover(
    taskId: string | undefined,
  ): Promise<{ looked: number; discovered: number }> {
    const targets = this.#targets(taskId);
    const found: DiscoveredPullRequest[] = [];
    for (const one of targets) {
      const listed = await this.#listOpenInWorktree(one.path, one.branch);
      found.push(...listed);
    }
    const discovered = this.#upsert(found);
    return { looked: targets.length, discovered };
  }

  async #listOpenInWorktree(
    path: string,
    branch: string | null,
  ): Promise<DiscoveredPullRequest[]> {
    const git = { cwd: path, env: gitEnv(process.env) };
    const remote = await this.#run("git", ["remote", "get-url", "origin"], git);
    if (remote.missing === true) {
      this.#warn(`[pullRequests] git is not on PATH; skipped ${path}`);
      return [];
    }
    if (remote.code !== 0) {
      this.#warn(
        `[pullRequests] could not read origin in ${path}: ${remote.stderr.trim() || remote.code}`,
      );
      return [];
    }
    const repo = githubRepoFromRemote(remote.stdout.split("\n")[0] ?? "");
    if (repo === null) {
      this.#warn(
        `[pullRequests] origin in ${path} is not a GitHub remote; skipped`,
      );
      return [];
    }
    let head = branch;
    if (head === null || head === "") {
      const named = await this.#run(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        git,
      );
      if (named.code === 0) {
        const name = named.stdout.trim();
        if (name !== "" && name !== "HEAD") head = name;
      }
    }
    const args = [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--json",
      "number,title,body,url,state",
      "--limit",
      "20",
    ];
    if (head !== null && head !== "") {
      args.push("--head", head);
    }
    const listed = await this.#run("gh", args, { cwd: path });
    if (listed.missing === true) {
      this.#warn(`[pullRequests] gh is not on PATH; skipped ${path}`);
      return [];
    }
    if (listed.code !== 0) {
      this.#warn(
        `[pullRequests] gh pr list failed in ${path}: ${listed.stderr.trim() || listed.code}`,
      );
      return [];
    }
    return parseGhPrListJson(listed.stdout, repo);
  }

  async #refreshOpen(): Promise<number> {
    const open = this.#all().filter((one) => one.state === "OPEN");
    if (open.length === 0) return 0;
    const now = this.#now();
    let refreshed = 0;
    for (const one of open) {
      const viewed = await this.#run("gh", [
        "pr",
        "view",
        String(one.number),
        "--repo",
        one.repo,
        "--json",
        "state,title,body,url",
      ]);
      if (viewed.missing === true) {
        this.#warn(`[pullRequests] gh is not on PATH; refresh stopped`);
        break;
      }
      if (viewed.code !== 0) {
        this.#warn(
          `[pullRequests] gh pr view ${one.id} failed: ${viewed.stderr.trim() || viewed.code}`,
        );
        continue;
      }
      const status = parseGhPrViewJson(viewed.stdout);
      if (status === null) {
        this.#warn(`[pullRequests] gh pr view ${one.id} returned bad JSON`);
        continue;
      }
      this.#update(applyPullRequestStatus(one, status, now));
      refreshed += 1;
    }
    return refreshed;
  }
}
