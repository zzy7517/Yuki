/**
 * Shared aggregated workspace git + file operations executed directly on the machine holding the
 * checkout so both local host checkouts and SSH remote daemons answer status, single-file diff,
 * branch comparison, and multi-file batch diff from one implementation.
 */
import {
  formatComparisonSnapshot,
  type WorkspaceChangeKind,
  type WorkspaceChangeView,
  type WorkspaceComparison,
  type WorkspaceDiffHunk,
  type WorkspaceDiffLine,
  type WorkspaceDiffView,
  type WorkspacePullRequestState,
  type WorkspacePullRequestView,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { gitEnv } from "./git";
import { isValidBranchRef } from "./remote-git";
import { validWorkspacePath, workspaceFile } from "./workspace-file";

export { isValidBranchRef };

export type WorkspaceOpError =
  | "no_workspace"
  | "not_a_repository"
  | "bad_path"
  | "no_such_change"
  | "stale_comparison"
  | "file_io"
  | "git_failed";

export type WorkspaceStatusRequest = {
  readonly root: string;
  readonly scope: string;
  readonly base?: string | null;
  readonly defaultBranch?: string | null;
  readonly explicitBase?: boolean;
  readonly savedComparison?: string | null;
  readonly refreshRemote?: boolean;
};

export type WorkspaceStatusReply =
  | { readonly status: WorkspaceStatusView }
  | { readonly error: WorkspaceOpError; readonly detail?: string };

export type WorkspaceDiffRequest = {
  readonly root: string;
  readonly scope: string;
  readonly path: string;
  readonly from?: string;
  readonly base?: string | null;
  readonly defaultBranch?: string | null;
  readonly explicitBase?: boolean;
  readonly savedComparison?: string | null;
  readonly committed?: string;
};

export type WorkspaceDiffReply =
  | { readonly diff: WorkspaceDiffView }
  | { readonly error: WorkspaceOpError; readonly detail?: string };

export interface WorkspaceDiffBatchItem {
  readonly path: string;
  readonly from?: string | null;
}

export type WorkspaceDiffBatchRequest = {
  readonly root: string;
  readonly scope: string;
  readonly items: readonly WorkspaceDiffBatchItem[];
  readonly base?: string | null;
  readonly defaultBranch?: string | null;
  readonly explicitBase?: boolean;
  readonly savedComparison?: string | null;
  readonly committed?: string;
};

export type WorkspaceDiffBatchEntry =
  | { readonly ok: true; readonly diff: WorkspaceDiffView }
  | {
      readonly ok: false;
      readonly error: WorkspaceOpError;
      readonly detail?: string;
    };

export type WorkspaceDiffBatchReply =
  | {
      readonly results: Record<string, WorkspaceDiffBatchEntry>;
      readonly truncated?: boolean;
    }
  | { readonly error: WorkspaceOpError; readonly detail?: string };

export type WorkspacePullRequestRequest = {
  readonly root: string;
  readonly scope: string;
  readonly branch?: string | null;
};

export type WorkspacePullRequestReply = {
  readonly pullRequest: WorkspacePullRequestView | null;
};

export interface WorkspaceExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  stdin?: string;
}

export interface WorkspaceExecResult {
  readonly failure?: "auth" | "missing" | "failed";
  readonly ok: boolean;
  readonly stdout: string;
}

export interface WorkspaceGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly said: string;
}

export interface WorkspaceOpsDeps {
  readonly git: (
    args: readonly string[],
    cwd: string,
    what: string,
    options?: { maxStdout?: number; limitMs?: number },
  ) => Promise<WorkspaceGitResult>;
  readonly exec?: (
    command: string,
    args: readonly string[],
    cwd: string,
    options?: WorkspaceExecOptions,
  ) => Promise<WorkspaceExecResult>;
  readonly warn?: (message: string) => void;
}

export interface StatusEntry {
  readonly path: string;
  readonly from: string | null;
  readonly change: WorkspaceChangeKind;
  readonly staged: boolean;
  readonly unstaged?: boolean;
}

export const CHANGES_MAX = 1000;
export const UNCOUNTED_MAX = 200;
export const COUNT_LINES_MAX = 2000;
const COUNT_BYTES_MAX = 4 * 1024 * 1024;
const FILE_TYPE_SAMPLE_BYTES = 8192;
const COUNT_CONCURRENCY = 16;
export const LINE_CHARS_MAX = 2000;
export const DIFF_LINES_MAX = 2500;
const BATCH_ITEMS_MAX = 32;
/** Keep batch RPC payloads comfortably below `MAX_FRAME` (4 MiB). */
const BATCH_REPLY_BYTES_MAX = 2 * 1024 * 1024;
const BATCH_GIT_STDOUT_MAX = 2 * 1024 * 1024;

const REMOTE_PREFIX = "refs/remotes/";
const DIFF_FORMAT_CONFIG = [
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
] as const;
const COMPARE_DIFF_ARGS = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
] as const;

export function diffBatchKey(path: string, from?: string | null): string {
  return JSON.stringify([path, from ?? null]);
}

export function rowsOf(out: string): string[] {
  const rows = out.split("\n");
  if (rows.at(-1) === "") rows.pop();
  return rows;
}

function linesOf(out: string): string[] {
  return out.split("\0").filter((one) => one !== "");
}

function changeOf(letters: string): WorkspaceChangeKind {
  const [index, tree] = letters;
  if (index === "?") return "untracked";
  if (
    index === "U" ||
    tree === "U" ||
    (index === "A" && tree === "A") ||
    (index === "D" && tree === "D")
  )
    return "conflicted";
  const letter = index !== " " ? index : tree;
  if (letter === "A" || letter === "C") return "added";
  if (letter === "D") return "deleted";
  if (letter === "R") return "renamed";
  return "modified";
}

export function readStatusOutput(out: string): {
  branch: string | null;
  entries: StatusEntry[];
} {
  const records = linesOf(out);
  let first = 0;
  let branch: string | null = null;
  const header = records[0];
  if (header?.startsWith("## ")) {
    const told = header.slice(3);
    if (told.startsWith("No commits yet on "))
      branch = told.slice("No commits yet on ".length).trim();
    else if (told === "HEAD" || told.startsWith("HEAD ")) branch = null;
    else branch = told.split("...")[0]?.split(" ")[0] ?? null;
    first = 1;
  }
  const entries: StatusEntry[] = [];
  for (let at = first; at < records.length; at++) {
    const record = records[at];
    if (record === undefined) continue;
    const letters = record.slice(0, 2);
    const path = record.slice(3);
    if (path === "") continue;
    let from: string | null = null;
    if (letters[0] === "R" || letters[0] === "C") {
      from = records[at + 1] ?? null;
      at += 1;
    }
    entries.push({
      path,
      from,
      change: changeOf(letters),
      staged: letters[0] !== " " && letters[0] !== "?",
      ...(letters[0] !== " " && letters[0] !== "?" && letters[1] !== " "
        ? { unstaged: true }
        : {}),
    });
  }
  return { branch, entries };
}

export function readDiffOutput(
  path: string,
  out: string,
): WorkspaceDiffView | undefined {
  const hunks: WorkspaceDiffHunk[] = [];
  let plus = 0;
  let minus = 0;
  let binary = false;
  let truncated = false;
  let from: string | null = null;
  let gone = false;
  let fresh = false;
  let seen = false;
  let shown = 0;
  let hunk: WorkspaceDiffHunk | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git ")) {
      seen = true;
      hunk = undefined;
      continue;
    }
    if (
      line.startsWith("Binary files ") ||
      line.startsWith("GIT binary patch")
    ) {
      binary = true;
      continue;
    }
    if (!hunk && line.startsWith("--- ")) {
      const named = line.slice(4);
      if (named === "/dev/null") fresh = true;
      else if (named.startsWith("a/") && named.slice(2) !== path)
        from = named.slice(2);
      continue;
    }
    if (!hunk && line.startsWith("+++ ")) {
      if (line.slice(4) === "/dev/null") gone = true;
      continue;
    }
    const headed = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(
      line,
    );
    if (headed !== null) {
      hunk = {
        oldStart: Number(headed[1]),
        oldLines: headed[2] === undefined ? 1 : Number(headed[2]),
        newStart: Number(headed[3]),
        newLines: headed[4] === undefined ? 1 : Number(headed[4]),
        heading: headed[5] ?? "",
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (hunk === undefined || line === "") continue;
    const kind = line.startsWith("+")
      ? "add"
      : line.startsWith("-")
        ? "del"
        : "context";
    if (kind === "context" && !line.startsWith(" ")) continue;
    if (shown >= DIFF_LINES_MAX) {
      truncated = true;
      continue;
    }
    shown += 1;
    const text = line.slice(1).replace(/\r$/, "");
    if (text.length > LINE_CHARS_MAX) truncated = true;
    if (kind === "add") plus += 1;
    else if (kind === "del") minus += 1;
    hunk.lines.push({
      kind,
      text: text.length > LINE_CHARS_MAX ? text.slice(0, LINE_CHARS_MAX) : text,
    });
  }
  if (!seen) return undefined;
  return {
    path,
    from,
    change:
      from !== null
        ? "renamed"
        : gone
          ? "deleted"
          : fresh
            ? "added"
            : "modified",
    binary,
    truncated,
    hunks,
    plus: binary ? -1 : plus,
    minus: binary ? -1 : minus,
  };
}

/** Extract the target path represented by a single `diff --git` section. */
function sectionPath(section: string): string | undefined {
  let headerLine = "";
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let renameTo: string | undefined;
  for (const line of section.split("\n")) {
    if (headerLine === "") {
      headerLine = line;
      continue;
    }
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("rename to "))
      renameTo = line.slice("rename to ".length);
    else if (line.startsWith("--- a/")) oldPath = line.slice("--- a/".length);
    else if (line.startsWith("+++ b/")) newPath = line.slice("+++ b/".length);
    else if (line === "+++ /dev/null") newPath = "/dev/null";
  }
  if (renameTo !== undefined) return renameTo;
  if (newPath !== undefined && newPath !== "/dev/null") return newPath;
  if (oldPath !== undefined) return oldPath;
  if (headerLine.startsWith("diff --git a/")) {
    const rest = headerLine.slice("diff --git a/".length);
    if ((rest.length - 3) % 2 === 0 && rest.length >= 3) {
      const mid = (rest.length - 3) / 2;
      if (
        rest.slice(mid, mid + 3) === " b/" &&
        rest.slice(0, mid) === rest.slice(mid + 3)
      )
        return rest.slice(0, mid);
    }
  }
  return undefined;
}

/** Split multi-file unified git diff stdout into one raw section per path. */
export function splitMultiDiff(out: string): Map<string, string> {
  const sections = new Map<string, string>();
  if (!out) return sections;
  const starts: number[] = [];
  let offset = 0;
  while (offset < out.length) {
    const idx =
      offset === 0 && out.startsWith("diff --git ")
        ? 0
        : out.indexOf("\ndiff --git ", offset);
    if (idx < 0) break;
    const start = idx === 0 && offset === 0 ? 0 : idx + 1;
    starts.push(start);
    offset = start + "diff --git ".length;
  }
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (start === undefined) continue;
    const end = starts[i + 1] ?? out.length;
    const chunk = out.slice(start, end);
    const key = sectionPath(chunk);
    if (key !== undefined) sections.set(key, chunk);
  }
  return sections;
}

async function checkRoot(
  root: string,
): Promise<{ ok: true; git: boolean } | { ok: false }> {
  try {
    if (!isAbsolute(root) || !(await lstat(root)).isDirectory())
      return { ok: false };
    await access(root, constants.R_OK | constants.X_OK);
  } catch {
    return { ok: false };
  }
  const git = await lstat(join(root, ".git")).then(
    (entry) => entry.isDirectory() || entry.isFile(),
    () => false,
  );
  return { ok: true, git };
}

/** Count lines of a single new/untracked file directly on local disk without spawning git grep. */
export async function countFileLinesLocal(
  root: string,
  relPath: string,
): Promise<{ plus: number; minus: number } | undefined> {
  if (!validWorkspacePath(relPath)) return undefined;
  const full = join(root, relPath);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      full,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    if (info.size === 0) return { plus: 0, minus: 0 };
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    let lines = 0;
    let lastByte = 0;
    while (totalRead < COUNT_BYTES_MAX && lines < COUNT_LINES_MAX) {
      const toRead = Math.min(chunk.length, COUNT_BYTES_MAX - totalRead);
      const { bytesRead } = await handle.read(chunk, 0, toRead, null);
      if (bytesRead <= 0) break;
      const slice = chunk.subarray(0, bytesRead);
      if (totalRead < FILE_TYPE_SAMPLE_BYTES) {
        const sampleEnd = Math.min(
          bytesRead,
          FILE_TYPE_SAMPLE_BYTES - totalRead,
        );
        if (slice.subarray(0, sampleEnd).includes(0))
          return { plus: -1, minus: -1 };
      }
      for (let i = 0; i < bytesRead; i++) {
        if (slice[i] === 0x0a) {
          lines += 1;
          if (lines >= COUNT_LINES_MAX) break;
        }
      }
      lastByte = slice[bytesRead - 1] ?? 0;
      totalRead += bytesRead;
    }
    if (totalRead > 0 && lastByte !== 0x0a && lines < COUNT_LINES_MAX) {
      lines += 1;
    }
    return { plus: lines, minus: 0 };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function countNewFilesLocal(
  root: string,
  paths: readonly string[],
): Promise<Map<string, { plus: number; minus: number }>> {
  const counts = new Map<string, { plus: number; minus: number }>();
  for (let at = 0; at < paths.length; at += COUNT_CONCURRENCY) {
    const slice = paths.slice(at, at + COUNT_CONCURRENCY);
    const measured = await Promise.all(
      slice.map(async (p) => [p, await countFileLinesLocal(root, p)] as const),
    );
    for (const [p, count] of measured) {
      if (count !== undefined) counts.set(p, count);
    }
  }
  return counts;
}

export function parseRemoteRefs(out: string): {
  refs: Map<string, string>;
  defaults: Map<string, string>;
} {
  const refs = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const row of rowsOf(out)) {
    const [ref, oid, link] = row.split("\t");
    if (!ref) continue;
    const name = ref.slice(REMOTE_PREFIX.length);
    if (link) defaults.set(name, link.slice(REMOTE_PREFIX.length));
    else if (oid && !name.endsWith("/HEAD")) refs.set(name, oid);
  }
  return { refs, defaults };
}

function isTaskBranchRefName(name: string): boolean {
  if (/^yuki\/task-\d+(?:[/-]|$)/.test(name)) return true;
  const slash = name.indexOf("/");
  return slash > 0 && /^yuki\/task-\d+(?:[/-]|$)/.test(name.slice(slash + 1));
}

export function automaticTarget(
  available: ReturnType<typeof parseRemoteRefs>,
  base: string | null | undefined,
): string | null {
  return selectAutomaticComparisonTarget(available, { base });
}

/**
 * Shared automatic comparison branch selector used by both host and remote daemon.
 * Aligns with the project's default remote branch (`defaultBranch` / `origin/HEAD` / `<remote>/HEAD`
 * / `origin/main` / `origin/master`) ahead of non-explicit recorded base hints, and never lets a
 * task branch (`yuki/task-*`) hijack the automatic baseline.
 */
export function selectAutomaticComparisonTarget(
  available: {
    readonly refs: ReadonlyMap<string, string>;
    readonly defaults: ReadonlyMap<string, string>;
  },
  options?: {
    readonly defaultBranch?: string | null | undefined;
    readonly base?: string | null | undefined;
    readonly explicitBase?: boolean | undefined;
  },
): string | null {
  const { refs, defaults } = available;
  const clean = (raw: string | null | undefined): string | undefined => {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    return trimmed.replace(/^refs\/(heads|remotes)\//, "");
  };
  const expand = (name: string | undefined): string[] => {
    if (!name) return [];
    const list = [name];
    if (refs.has(name)) return list;
    const originCandidate = "origin/" + name;
    list.push(originCandidate);
    for (const ref of refs.keys()) {
      if (ref === originCandidate) continue;
      const slash = ref.indexOf("/");
      if (slash > 0 && ref.slice(slash + 1) === name) list.push(ref);
    }
    return list;
  };
  const configuredRaw = clean(options?.defaultBranch);
  const configured =
    configuredRaw && !isTaskBranchRefName(configuredRaw)
      ? configuredRaw
      : undefined;
  const hint = clean(options?.base);
  const safeHint = hint && !isTaskBranchRefName(hint) ? hint : undefined;
  const candidates = [
    ...(options?.explicitBase && safeHint ? expand(safeHint) : []),
    ...expand(configured),
    defaults.get("origin/HEAD"),
    ...defaults.values(),
    "origin/main",
    "origin/master",
    ...[...refs.keys()].filter((name) => /^[^/]+\/(main|master)$/.test(name)),
    ...(safeHint ? expand(safeHint) : []),
  ];
  const chosen = candidates.find((name): name is string =>
    Boolean(name && refs.has(name)),
  );
  if (chosen) return chosen;
  const nonTask = [...refs.keys()].filter((name) => !isTaskBranchRefName(name));
  if (nonTask.length === 1) return nonTask[0] ?? null;
  return refs.size === 1 ? ([...refs.keys()][0] ?? null) : null;
}

/** Parse `git rev-list --left-right --count <target>...<head>` output (`<behind>\t<ahead>`). */
export function parseAheadBehind(
  out: string,
): { ahead: number; behind: number } | undefined {
  const parts = out.trim().split(/\s+/);
  if (parts.length !== 2) return undefined;
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (
    !Number.isSafeInteger(behind) ||
    !Number.isSafeInteger(ahead) ||
    behind < 0 ||
    ahead < 0
  )
    return undefined;
  return { ahead, behind };
}

export function parseNumstat(
  out: string,
): Map<string, { plus: number; minus: number }> {
  const counts = new Map<string, { plus: number; minus: number }>();
  for (const line of out.split("\n")) {
    if (line === "") continue;
    const cut = line.split("\t");
    if (cut.length < 3) continue;
    const [plus, minus, ...named] = cut;
    const path = named.join("\t");
    counts.set(path, {
      plus: plus === "-" ? -1 : Number(plus),
      minus: minus === "-" ? -1 : Number(minus),
    });
  }
  return counts;
}

export function parseRawAndNumstat(out: string): WorkspaceChangeView[] {
  const parts = out.split("\0");
  let i = 0;
  const changes: WorkspaceChangeView[] = [];
  while (parts[i]?.startsWith(":")) {
    const header = parts[i++] ?? "";
    const code = header.split(" ").at(-1)?.[0];
    const from = code === "R" ? (parts[i++] ?? null) : null;
    const path = parts[i++] ?? "";
    changes.push({
      path,
      from,
      staged: false,
      plus: 0,
      minus: 0,
      change:
        code === "R"
          ? "renamed"
          : code === "A"
            ? "added"
            : code === "D"
              ? "deleted"
              : "modified",
    });
  }
  for (const change of changes) {
    const row = parts[i++] ?? "";
    const [plus, minus] = row.split("\t");
    if (change.from !== null) i += 2;
    change.plus = plus === "-" ? -1 : Number(plus);
    change.minus = minus === "-" ? -1 : Number(minus);
  }
  return changes;
}

export function parseRawEntries(
  out: string,
): Map<string, { change: WorkspaceChangeKind; from: string | null }> {
  const parts = out.split("\0");
  let i = 0;
  const map = new Map<
    string,
    { change: WorkspaceChangeKind; from: string | null }
  >();
  while (parts[i]?.startsWith(":")) {
    const header = parts[i++] ?? "";
    const code = header.split(" ").at(-1)?.[0];
    const from = code === "R" ? (parts[i++] ?? null) : null;
    const path = parts[i++] ?? "";
    map.set(path, {
      from,
      change:
        code === "R"
          ? "renamed"
          : code === "A"
            ? "added"
            : code === "D"
              ? "deleted"
              : "modified",
    });
  }
  return map;
}

const FETCH_LIMIT_MS = 60_000;
const inFlightFetches = new Map<string, Promise<"fetched" | "failed">>();

async function fetchRemoteLocal(
  root: string,
  target: string | null,
  deps: WorkspaceOpsDeps,
): Promise<boolean> {
  const remotesReply = await deps.git(
    ["--literal-pathspecs", "--no-replace-objects", "remote"],
    root,
    "comparing branches",
  );
  if (!remotesReply.ok) throw new Error(`remote: ${remotesReply.said}`);
  const remotes = rowsOf(remotesReply.stdout).filter((name) =>
    /^[\w.][\w.-]*$/.test(name),
  );
  const remote = target
    ? remotes.find((name) => target.startsWith(name + "/"))
    : remotes.includes("origin")
      ? "origin"
      : remotes[0];
  if (!remote) return false;
  const targetBranch = target ? target.slice(remote.length + 1) : null;
  const safeBranch =
    targetBranch !== null && isValidBranchRef(targetBranch)
      ? targetBranch
      : null;
  const refspec = (branch: string) =>
    "+refs/heads/" + branch + ":" + REMOTE_PREFIX + remote + "/" + branch;
  const fetched = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      "fetch",
      "--no-tags",
      "--no-prune",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--refmap=",
      "--",
      remote,
      ...(safeBranch ? [refspec(safeBranch)] : []),
      refspec("*"),
    ],
    root,
    "comparing branches",
    { limitMs: FETCH_LIMIT_MS },
  );
  if (!fetched.ok) throw new Error(`fetch: ${fetched.said}`);
  return true;
}

/** Fetch remote tracking refs ahead of reading status so working and committed views stay consistent. */
async function refreshRemoteLocal(
  req: WorkspaceStatusRequest,
  saved: string | undefined,
  deps: WorkspaceOpsDeps,
): Promise<"fetched" | "failed"> {
  const key = JSON.stringify([req.root, req.scope, saved ?? null]);
  const existing = inFlightFetches.get(key);
  if (existing !== undefined) return existing;
  const running = (async (): Promise<"fetched" | "failed"> => {
    try {
      const refsReply = await deps.git(
        [
          "--literal-pathspecs",
          "--no-replace-objects",
          "for-each-ref",
          "--format=%(refname)%09%(objectname)%09%(symref)",
          REMOTE_PREFIX,
        ],
        req.root,
        "comparing branches",
      );
      if (!refsReply.ok) throw new Error(`for-each-ref: ${refsReply.said}`);
      const available = parseRemoteRefs(refsReply.stdout);
      const target =
        typeof saved === "string"
          ? saved
          : selectAutomaticComparisonTarget(available, {
              defaultBranch: req.defaultBranch,
              base: req.base,
              explicitBase: req.explicitBase,
            });
      const fetched = await fetchRemoteLocal(req.root, target, deps);
      return fetched ? "fetched" : "failed";
    } catch (error) {
      deps.warn?.(
        `[taskWorkspace] comparing branches, fetching: ${error instanceof Error ? error.message : String(error)}`,
      );
      return "failed";
    }
  })().finally(() => {
    if (inFlightFetches.get(key) === running) inFlightFetches.delete(key);
  });
  inFlightFetches.set(key, running);
  return running;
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
  if (!checked.ok) return { error: "no_workspace" };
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

  const saved = req.savedComparison ?? undefined;
  const refresh = req.refreshRemote === true;
  const prefetched = refresh
    ? await refreshRemoteLocal(req, saved, deps)
    : undefined;

  // Wave 1: all four independent git queries run concurrently on the checkout machine,
  // after any remote fetch has settled so working changes, HEAD and remote refs match.
  const [statusReply, numstatReply, refsReply, headReply] = await Promise.all([
    deps.git(
      [
        "--literal-pathspecs",
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
        "--",
        ".",
      ],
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
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
        "HEAD",
      ],
      req.root,
      "counting what changed",
    ),
    deps.git(
      [
        "--literal-pathspecs",
        "--no-replace-objects",
        "for-each-ref",
        "--format=%(refname)%09%(objectname)%09%(symref)",
        REMOTE_PREFIX,
      ],
      req.root,
      "comparing branches",
    ),
    deps.git(
      [
        "--literal-pathspecs",
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ],
      req.root,
      "reading HEAD",
    ),
  ]);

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

  let counted: Map<string, { plus: number; minus: number }>;
  if (numstatReply.ok) {
    counted = parseNumstat(numstatReply.stdout);
  } else {
    // Only an unborn branch has no HEAD. Any other failure when HEAD exists is a real error.
    if (headReply.ok || headReply.said !== "reading HEAD (exit 1)") {
      return {
        error: "git_failed",
        detail: (headReply.ok ? numstatReply.said : headReply.said).slice(
          0,
          300,
        ),
      };
    }
    counted = new Map();
  }

  const { branch, entries } = readStatusOutput(statusReply.stdout);
  const isNewFile = (one: StatusEntry) =>
    one.change === "untracked" ||
    (one.change === "added" && !counted.has(one.path));
  const untrackedPaths = entries
    .filter(isNewFile)
    .slice(0, UNCOUNTED_MAX)
    .map((one) => one.path);

  // Wave 2: count untracked files locally via fs IN PARALLEL with branch comparison resolution.
  const comparisonPromise = (async (): Promise<WorkspaceComparison> => {
    const view: WorkspaceComparison = {
      branches: [],
      target: typeof saved === "string" ? saved : null,
      custom: typeof saved === "string",
      state: "error",
      freshness: prefetched ?? "cached",
    };
    try {
      if (!refsReply.ok) throw new Error(`for-each-ref: ${refsReply.said}`);
      const available = parseRemoteRefs(refsReply.stdout);
      const pickTarget = () =>
        typeof saved === "string"
          ? saved
          : selectAutomaticComparisonTarget(available, {
              defaultBranch: req.defaultBranch,
              base: req.base,
              explicitBase: req.explicitBase,
            });
      view.target = pickTarget();
      view.branches = [...available.refs.keys()];
      const oid = view.target ? available.refs.get(view.target) : undefined;
      if (!oid) {
        view.state = "missing";
        return view;
      }
      view.targetOid = oid;
      if (!headReply.ok) {
        view.state =
          headReply.said === "reading HEAD (exit 1)" ? "unborn" : "error";
        return view;
      }
      const head = headReply.stdout.trim();
      const fork = await deps.git(
        [
          "--literal-pathspecs",
          "--no-replace-objects",
          "merge-base",
          "--all",
          oid,
          head,
        ],
        req.root,
        "finding common ancestor",
      );
      if (!fork.ok) {
        view.state =
          fork.said === "finding common ancestor (exit 1)"
            ? "unrelated"
            : "error";
        return view;
      }
      const bases = rowsOf(fork.stdout);
      if (bases.length !== 1) {
        if (bases.length > 1) view.cause = "crossed";
        return view;
      }
      const base = bases[0]!;
      const snapshot = formatComparisonSnapshot({
        target: view.target!,
        oid,
        base,
        head,
      });

      const mightBeDiverged =
        view.freshness !== "failed" &&
        Boolean(branch) &&
        branch !== view.target?.slice(view.target.indexOf("/") + 1) &&
        base !== head &&
        base !== oid;

      // Wave 3: compute committed changes, ahead/behind counts, and tree comparison in parallel.
      const [changesReply, treesReply, countsReply] = await Promise.all([
        base === head
          ? Promise.resolve({ ok: true, stdout: "", said: "" })
          : deps.git(
              [
                "--literal-pathspecs",
                "--no-replace-objects",
                ...COMPARE_DIFF_ARGS,
                "--raw",
                "--numstat",
                "-z",
                base,
                head,
                "--",
              ],
              req.root,
              "comparing branches",
            ),
        mightBeDiverged
          ? deps.git(
              [
                "--literal-pathspecs",
                "--no-replace-objects",
                "rev-parse",
                head + "^{tree}",
                oid + "^{tree}",
              ],
              req.root,
              "comparing branches",
            )
          : Promise.resolve(undefined),
        oid === head
          ? Promise.resolve({ ok: true, stdout: "0\t0", said: "" })
          : deps.git(
              [
                "--literal-pathspecs",
                "--no-replace-objects",
                "rev-list",
                "--left-right",
                "--count",
                `${oid}...${head}`,
              ],
              req.root,
              "counting commits",
            ),
      ]);
      if (!changesReply.ok) throw new Error(`diff: ${changesReply.said}`);
      const counts = countsReply.ok
        ? parseAheadBehind(countsReply.stdout)
        : undefined;
      if (counts !== undefined) {
        view.ahead = counts.ahead;
        view.behind = counts.behind;
      }
      const committedChanges =
        base === head ? [] : parseRawAndNumstat(changesReply.stdout);
      view.committed = {
        snapshot,
        changes: committedChanges.slice(0, CHANGES_MAX),
        truncated: committedChanges.length > CHANGES_MAX,
      };
      if (view.freshness === "failed") view.state = "error";
      else if (!branch) view.state = "detached";
      else if (branch === view.target?.slice(view.target.indexOf("/") + 1))
        view.state = "same";
      else if (base === head) view.state = "merged";
      else if (base === oid) view.state = "ahead";
      else {
        view.state = "diverged";
        if (committedChanges.length > 0 && treesReply) {
          if (!treesReply.ok) throw new Error(`rev-parse: ${treesReply.said}`);
          const trees = rowsOf(treesReply.stdout);
          if (trees.length === 2 && trees[0] === trees[1])
            view.state = "equivalent";
        }
      }
    } catch (error) {
      deps.warn?.(
        `[taskWorkspace] comparing branches: ${error instanceof Error ? error.message : String(error)}`,
      );
      view.state = "error";
    }
    return view;
  })();

  const [newLines, comparison] = await Promise.all([
    untrackedPaths.length > 0
      ? countNewFilesLocal(req.root, untrackedPaths)
      : Promise.resolve(new Map<string, { plus: number; minus: number }>()),
    comparisonPromise,
  ]);

  const changes: WorkspaceChangeView[] = entries.slice(0, CHANGES_MAX).map(
    (one): WorkspaceChangeView => ({
      path: one.path,
      from: one.from,
      change: one.change,
      staged: one.staged,
      ...(one.unstaged ? { unstaged: true } : {}),
      ...(isNewFile(one)
        ? (newLines.get(one.path) ?? { plus: 0, minus: 0 })
        : one.change === "renamed"
          ? {
              plus: counted.get(one.path)?.plus ?? 0,
              minus:
                one.from === null ? 0 : (counted.get(one.from)?.minus ?? 0),
            }
          : (counted.get(one.path) ?? { plus: 0, minus: 0 })),
    }),
  );
  const sum = (take: (one: WorkspaceChangeView) => number): number =>
    changes.reduce((total, one) => total + Math.max(0, take(one)), 0);

  return {
    status: {
      isGit: true,
      branch,
      path: req.root,
      changes,
      plus: sum((one) => one.plus),
      minus: sum((one) => one.minus),
      truncated: entries.length > CHANGES_MAX,
      comparison,
    },
  };
}

async function resolveComparisonRange(
  root: string,
  baseHint: string | null | undefined,
  defaultBranch: string | null | undefined,
  explicitBase: boolean | undefined,
  saved: string | null | undefined,
  deps: WorkspaceOpsDeps,
): Promise<
  | { readonly head: string; readonly base: string; readonly snapshot: string }
  | undefined
> {
  const [refsReply, headReply] = await Promise.all([
    deps.git(
      [
        "--literal-pathspecs",
        "--no-replace-objects",
        "for-each-ref",
        "--format=%(refname)%09%(objectname)%09%(symref)",
        REMOTE_PREFIX,
      ],
      root,
      "comparing branches",
    ),
    deps.git(
      [
        "--literal-pathspecs",
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ],
      root,
      "reading HEAD",
    ),
  ]);
  if (!refsReply.ok || !headReply.ok) return undefined;
  const available = parseRemoteRefs(refsReply.stdout);
  const target =
    typeof saved === "string"
      ? saved
      : selectAutomaticComparisonTarget(available, {
          defaultBranch,
          base: baseHint,
          explicitBase,
        });
  const oid = target ? available.refs.get(target) : undefined;
  if (!oid || !target) return undefined;
  const head = headReply.stdout.trim();
  const fork = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      "merge-base",
      "--all",
      oid,
      head,
    ],
    root,
    "finding common ancestor",
  );
  if (!fork.ok) return undefined;
  const bases = rowsOf(fork.stdout);
  if (bases.length !== 1) return undefined;
  const base = bases[0]!;
  return {
    head,
    base,
    snapshot: formatComparisonSnapshot({ target, oid, base, head }),
  };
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
  if (!("file" in answer)) return { error: "file_io" };
  const read = answer.file;
  if (read.kind === "missing") return { error: "no_such_change" };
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
    diff: {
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
    },
  };
}

/** Single-file working or committed diff executed in 1 RPC on the checkout machine. */
export async function workspaceDiff(
  req: WorkspaceDiffRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffReply> {
  if (!validWorkspacePath(req.path)) return { error: "bad_path" };
  if (req.from !== undefined && !validWorkspacePath(req.from))
    return { error: "bad_path" };
  const checked = await checkRoot(req.root);
  if (!checked.ok) return { error: "no_workspace" };
  if (!checked.git) return { error: "not_a_repository" };

  if (req.committed !== undefined) {
    const range = await resolveComparisonRange(
      req.root,
      req.base,
      req.defaultBranch,
      req.explicitBase,
      req.savedComparison,
      deps,
    );
    if (!range || range.snapshot !== req.committed)
      return { error: "stale_comparison" };
    // Tree-level `--raw` (no `--numstat`) avoids diffing every unrelated file in the range.
    const rawArgs = [
      "--literal-pathspecs",
      "--no-replace-objects",
      ...COMPARE_DIFF_ARGS,
      "--raw",
      "-z",
      range.base,
      range.head,
      "--",
      ...(req.from ? [req.from, req.path] : []),
    ];
    const rawReply = await deps.git(rawArgs, req.root, "comparing branches");
    if (!rawReply.ok)
      return { error: "git_failed", detail: rawReply.said.slice(0, 300) };
    const entry = parseRawEntries(rawReply.stdout).get(req.path);
    if (!entry) return { error: "no_such_change" };
    const diffReply = await deps.git(
      [
        "--literal-pathspecs",
        "--no-replace-objects",
        ...DIFF_FORMAT_CONFIG,
        ...COMPARE_DIFF_ARGS,
        "--unified=3",
        range.base,
        range.head,
        "--",
        ...(entry.from ? [entry.from] : []),
        req.path,
      ],
      req.root,
      "comparing branches",
    );
    if (!diffReply.ok)
      return { error: "git_failed", detail: diffReply.said.slice(0, 300) };
    const diff = readDiffOutput(req.path, diffReply.stdout);
    if (!diff) return { error: "no_such_change" };
    return { diff: { ...diff, change: entry.change, from: entry.from } };
  }

  const headReply = await deps.git(
    [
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
      ...(req.from !== undefined && req.from !== "" && req.from !== req.path
        ? [req.from]
        : []),
      req.path,
    ],
    req.root,
    "reading the file's diff",
  );
  if (headReply.ok) {
    const parsed = readDiffOutput(req.path, headReply.stdout);
    if (parsed !== undefined) return { diff: parsed };
  } else {
    const hasHead = await deps.git(
      ["--literal-pathspecs", "rev-parse", "--verify", "HEAD"],
      req.root,
      "checking the diff base",
    );
    if (hasHead.ok)
      return { error: "git_failed", detail: headReply.said.slice(0, 300) };
  }

  const statusReply = await deps.git(
    ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--", req.path],
    req.root,
    "reading the file's status",
  );
  const entry = statusReply.ok
    ? readStatusOutput(statusReply.stdout).entries.find(
        (one) => one.path === req.path,
      )
    : undefined;
  if (entry === undefined || entry.change === "deleted") {
    const inside = await deps.git(
      ["--literal-pathspecs", "rev-parse", "--is-inside-work-tree"],
      req.root,
      "asking whether the workspace is a repository",
    );
    if (!inside.ok || inside.stdout.trim() !== "true")
      return { error: "not_a_repository" };
    return { error: "no_such_change" };
  }
  if (entry.change !== "added" && entry.change !== "untracked") {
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
  return await untrackedFileAsDiff(req.root, req.scope, entry);
}

/** Multi-file batch diff in a single RPC on the checkout machine, bounded under `MAX_FRAME`. */
export async function workspaceDiffBatch(
  req: WorkspaceDiffBatchRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceDiffBatchReply> {
  const checked = await checkRoot(req.root);
  if (!checked.ok) return { error: "no_workspace" };
  if (!checked.git) return { error: "not_a_repository" };
  const items = req.items.slice(0, BATCH_ITEMS_MAX);
  if (items.length === 0) return { results: {} };

  const results: Record<string, WorkspaceDiffBatchEntry> = {};
  let approxBytes = 64;
  let truncated = req.items.length > BATCH_ITEMS_MAX;

  const tryRecord = (key: string, entry: WorkspaceDiffBatchEntry): boolean => {
    const cost = Buffer.byteLength(JSON.stringify(entry)) + key.length + 8;
    if (
      Object.keys(results).length > 0 &&
      approxBytes + cost > BATCH_REPLY_BYTES_MAX
    ) {
      truncated = true;
      return false;
    }
    results[key] = entry;
    approxBytes += cost;
    return true;
  };

  const validItems: {
    readonly key: string;
    readonly path: string;
    readonly from: string | null;
  }[] = [];
  for (const item of items) {
    const key = diffBatchKey(item.path, item.from);
    if (
      !validWorkspacePath(item.path) ||
      (item.from != null && !validWorkspacePath(item.from))
    ) {
      tryRecord(key, { ok: false, error: "bad_path" });
      continue;
    }
    validItems.push({ key, path: item.path, from: item.from ?? null });
  }
  if (validItems.length === 0)
    return { results, ...(truncated ? { truncated: true } : {}) };

  if (req.committed !== undefined) {
    const range = await resolveComparisonRange(
      req.root,
      req.base,
      req.defaultBranch,
      req.explicitBase,
      req.savedComparison,
      deps,
    );
    if (!range || range.snapshot !== req.committed)
      return { error: "stale_comparison" };
    const rawReply = await deps.git(
      [
        "--literal-pathspecs",
        "--no-replace-objects",
        ...COMPARE_DIFF_ARGS,
        "--raw",
        "-z",
        range.base,
        range.head,
        "--",
      ],
      req.root,
      "comparing branches",
    );
    if (!rawReply.ok)
      return { error: "git_failed", detail: rawReply.said.slice(0, 300) };
    const rawEntries = parseRawEntries(rawReply.stdout);
    const pathspecs = new Set<string>();
    for (const item of validItems) {
      const meta = rawEntries.get(item.path);
      if (!meta) continue;
      pathspecs.add(item.path);
      if (meta.from) pathspecs.add(meta.from);
    }
    let sections = new Map<string, string>();
    let batchFailed = false;
    if (pathspecs.size > 0) {
      const diffReply = await deps.git(
        [
          "--literal-pathspecs",
          "--no-replace-objects",
          ...DIFF_FORMAT_CONFIG,
          ...COMPARE_DIFF_ARGS,
          "--unified=3",
          range.base,
          range.head,
          "--",
          ...pathspecs,
        ],
        req.root,
        "comparing branches",
        { maxStdout: BATCH_GIT_STDOUT_MAX },
      );
      if (diffReply.ok) sections = splitMultiDiff(diffReply.stdout);
      else batchFailed = true;
    }

    for (const item of validItems) {
      const meta = rawEntries.get(item.path);
      if (!meta) {
        if (!tryRecord(item.key, { ok: false, error: "no_such_change" })) break;
        continue;
      }
      let parsed: WorkspaceDiffView | undefined;
      if (!batchFailed) {
        const raw = sections.get(item.path);
        if (raw !== undefined) parsed = readDiffOutput(item.path, raw);
      }
      if (parsed === undefined) {
        const single = await deps.git(
          [
            "--literal-pathspecs",
            "--no-replace-objects",
            ...DIFF_FORMAT_CONFIG,
            ...COMPARE_DIFF_ARGS,
            "--unified=3",
            range.base,
            range.head,
            "--",
            ...(meta.from ? [meta.from] : []),
            item.path,
          ],
          req.root,
          "comparing branches",
        );
        if (!single.ok) {
          if (
            !tryRecord(item.key, {
              ok: false,
              error: "git_failed",
              detail: single.said.slice(0, 300),
            })
          )
            break;
          continue;
        }
        parsed = readDiffOutput(item.path, single.stdout);
      }
      if (!parsed) {
        if (!tryRecord(item.key, { ok: false, error: "no_such_change" })) break;
        continue;
      }
      if (
        !tryRecord(item.key, {
          ok: true,
          diff: { ...parsed, change: meta.change, from: meta.from },
        })
      )
        break;
    }
    return { results, ...(truncated ? { truncated: true } : {}) };
  }

  // Uncommitted batch: one multi-path `git diff HEAD`, then one batched `git status` + local file
  // reads for any untracked / added / partially staged paths.
  const pathspecs = new Set<string>();
  for (const item of validItems) {
    pathspecs.add(item.path);
    if (item.from && item.from !== item.path) pathspecs.add(item.from);
  }
  const headReply = await deps.git(
    [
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
      ...pathspecs,
    ],
    req.root,
    "reading the files' diff",
    { maxStdout: BATCH_GIT_STDOUT_MAX },
  );

  const sections = headReply.ok
    ? splitMultiDiff(headReply.stdout)
    : new Map<string, string>();
  const unresolved: typeof validItems = [];
  let budgetHit = false;

  for (const item of validItems) {
    if (headReply.ok) {
      const fromChunk =
        item.from && item.from !== item.path
          ? sections.get(item.from)
          : undefined;
      const pathChunk = sections.get(item.path);
      const combined = [fromChunk, pathChunk].filter(Boolean).join("\n");
      if (combined !== "") {
        const parsed = readDiffOutput(item.path, combined);
        if (parsed !== undefined) {
          if (!tryRecord(item.key, { ok: true, diff: parsed })) {
            budgetHit = true;
            break;
          }
          continue;
        }
      }
    }
    unresolved.push(item);
  }

  if (!budgetHit && unresolved.length > 0) {
    // If multi-file git diff overflowed stdout or failed while HEAD exists, resolve each individually
    // locally so large files never starve small ones.
    const statusReply = await deps.git(
      [
        "--literal-pathspecs",
        "status",
        "--porcelain=v1",
        "-z",
        "--",
        ...unresolved.map((one) => one.path),
      ],
      req.root,
      "reading the files' status",
    );
    const entriesByPath = new Map<string, StatusEntry>();
    if (statusReply.ok) {
      for (const entry of readStatusOutput(statusReply.stdout).entries) {
        entriesByPath.set(entry.path, entry);
      }
    }
    for (const item of unresolved) {
      // If batch diff failed (e.g. stdout > 2 MiB), try single-file diff first before status fallback.
      if (!headReply.ok) {
        const single = await workspaceDiff(
          {
            root: req.root,
            scope: req.scope,
            path: item.path,
            ...(item.from ? { from: item.from } : {}),
          },
          deps,
        );
        const entry: WorkspaceDiffBatchEntry =
          "diff" in single
            ? { ok: true, diff: single.diff }
            : {
                ok: false,
                error: single.error,
                ...(single.detail === undefined
                  ? {}
                  : { detail: single.detail }),
              };
        if (!tryRecord(item.key, entry)) break;
        continue;
      }
      const statusEntry = entriesByPath.get(item.path);
      if (statusEntry === undefined || statusEntry.change === "deleted") {
        if (!tryRecord(item.key, { ok: false, error: "no_such_change" })) break;
        continue;
      }
      if (
        statusEntry.change !== "added" &&
        statusEntry.change !== "untracked"
      ) {
        if (
          !tryRecord(item.key, {
            ok: true,
            diff: {
              path: statusEntry.path,
              from: statusEntry.from,
              change: statusEntry.change,
              binary: false,
              truncated: false,
              hunks: [],
              plus: 0,
              minus: 0,
            },
          })
        )
          break;
        continue;
      }
      const asDiff = await untrackedFileAsDiff(
        req.root,
        req.scope,
        statusEntry,
      );
      const entry: WorkspaceDiffBatchEntry =
        "diff" in asDiff
          ? { ok: true, diff: asDiff.diff }
          : {
              ok: false,
              error: asDiff.error,
              ...(asDiff.detail === undefined ? {} : { detail: asDiff.detail }),
            };
      if (!tryRecord(item.key, entry)) break;
    }
  }

  return { results, ...(truncated ? { truncated: true } : {}) };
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
    // A CLI may exit before consuming stdin (e.g. old glab, missing authentication).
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

function selectPullRequest(
  candidates: readonly WorkspacePullRequestView[],
): WorkspacePullRequestView | null {
  let bestOpen: WorkspacePullRequestView | null = null;
  let bestMerged: WorkspacePullRequestView | null = null;
  for (const item of candidates) {
    if (item.state === "open" || item.state === "draft") {
      if (!bestOpen || item.number > bestOpen.number) bestOpen = item;
    } else if (item.state === "merged") {
      if (!bestMerged || item.number > bestMerged.number) bestMerged = item;
    }
  }
  return bestOpen ?? bestMerged;
}

/** Parse `gh pr list --json number,url,state,isDraft,title` output safely. */
export function parseGhPullRequests(
  raw: string,
): WorkspacePullRequestView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const items: WorkspacePullRequestView[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const num = row.number;
    if (typeof num !== "number" || !Number.isInteger(num) || num <= 0) continue;
    if (!isSafeHttpUrl(row.url)) continue;
    const rawState =
      typeof row.state === "string" ? row.state.toUpperCase() : "";
    let state: WorkspacePullRequestState | undefined;
    if (rawState === "OPEN") {
      state = row.isDraft === true ? "draft" : "open";
    } else if (rawState === "MERGED") {
      state = "merged";
    } else if (rawState === "CLOSED") {
      state = "closed";
    }
    if (!state) continue;
    const title =
      typeof row.title === "string" && row.title.trim() !== ""
        ? row.title.trim()
        : undefined;
    items.push({
      number: num,
      url: row.url,
      state,
      ...(title !== undefined ? { title } : {}),
    });
  }
  return selectPullRequest(items);
}

/** Parse `glab mr list -F json` output safely. */
export function parseGlabMergeRequests(
  raw: string,
): WorkspacePullRequestView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const items: WorkspacePullRequestView[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const num = row.iid;
    if (typeof num !== "number" || !Number.isInteger(num) || num <= 0) continue;
    if (!isSafeHttpUrl(row.web_url)) continue;
    const rawState =
      typeof row.state === "string" ? row.state.toLowerCase() : "";
    let state: WorkspacePullRequestState | undefined;
    if (rawState === "opened" || rawState === "open") {
      state =
        row.draft === true || row.work_in_progress === true ? "draft" : "open";
    } else if (rawState === "merged") {
      state = "merged";
    } else if (rawState === "closed") {
      state = "closed";
    }
    if (!state) continue;
    const title =
      typeof row.title === "string" && row.title.trim() !== ""
        ? row.title.trim()
        : undefined;
    items.push({
      number: num,
      url: row.web_url,
      state,
      ...(title !== undefined ? { title } : {}),
    });
  }
  return selectPullRequest(items);
}

/**
 * Best-effort, non-throwing lookup of the PR/MR associated with the checkout's current branch.
 * Degrades silently to `{ pullRequest: null }` when no remote exists, CLI is unavailable/unauthenticated,
 * or the query times out.
 */
export async function workspacePullRequest(
  req: WorkspacePullRequestRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspacePullRequestReply> {
  let branch =
    typeof req.branch === "string" && isValidBranchRef(req.branch.trim())
      ? req.branch.trim()
      : "";
  if (!branch) {
    const head = await deps.git(
      ["symbolic-ref", "--short", "HEAD"],
      req.root,
      "reading current branch",
      { limitMs: 3_000 },
    );
    if (!head.ok) return { pullRequest: null };
    branch = head.stdout.trim();
    if (!branch || !isValidBranchRef(branch)) return { pullRequest: null };
  }

  let remoteUrl = "";
  const origin = await deps.git(
    ["config", "--get", "remote.origin.url"],
    req.root,
    "reading origin remote url",
    { limitMs: 3_000 },
  );
  if (origin.ok && origin.stdout.trim() !== "") {
    remoteUrl = origin.stdout.trim();
  } else {
    const remotes = await deps.git(["remote"], req.root, "listing remotes", {
      limitMs: 3_000,
    });
    const first = remotes.ok
      ? (remotes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) ?? "")
      : "";
    if (!first) return { pullRequest: null };
    const fallback = await deps.git(
      ["config", "--get", `remote.${first}.url`],
      req.root,
      "reading remote url",
      { limitMs: 3_000 },
    );
    if (!fallback.ok || fallback.stdout.trim() === "")
      return { pullRequest: null };
    remoteUrl = fallback.stdout.trim();
  }

  const runExec = deps.exec ?? defaultExec;
  // Avoid spurious PR matches on default branches (e.g. fork PRs targeting main/master).
  if (branch === "main" || branch === "master") {
    return { pullRequest: null };
  }
  const provider = detectPullRequestProvider(remoteUrl);
  if (provider === "gitlab") {
    const res = await runExec(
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
      ],
      req.root,
      { timeoutMs: PR_CLI_TIMEOUT_MS, maxBuffer: PR_CLI_MAX_BUFFER },
    );
    if (!res.ok) return { pullRequest: null };
    return { pullRequest: parseGlabMergeRequests(res.stdout) };
  }

  const res = await runExec(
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
      "number,url,state,isDraft,title",
    ],
    req.root,
    { timeoutMs: PR_CLI_TIMEOUT_MS, maxBuffer: PR_CLI_MAX_BUFFER },
  );
  if (!res.ok) return { pullRequest: null };
  return { pullRequest: parseGhPullRequests(res.stdout) };
}
