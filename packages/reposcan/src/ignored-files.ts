import {
  filterIgnoredFiles,
  isRegenerableIgnoredEntry,
  rankAtRiskPaths,
} from "@yuki/native";
import { lstat, opendir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { type GitRunner } from "./worktree-types";

/** Ignored files that are nowhere else: how many, a few names, and whether that is all of them. */
export interface AtRiskFiles {
  count: number;
  /** At most `AT_RISK_SAMPLE`: `.env` files first, then the shallowest. */
  samplePaths: string[];
  /** False when a budget or the time cut the check short, so there may be more. */
  complete: boolean;
}

/** Git's stdout, or null where it did not answer as asked. */
export type Ask = (
  args: readonly string[],
  cwd: string,
  what: string,
) => Promise<string | null>;

/* ---------------------------------------------------------- ignored files at risk */

/** `--directory` collapses a directory git ignores whole (`node_modules/`) into one row. */
const LIST_IGNORED = [
  "ls-files",
  "-z",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
  "--no-empty-directory",
] as const;

/** How many names of ignored files at risk are said. */
export const AT_RISK_SAMPLE = 3;
/** How many rows are looked into; past it the rest is unknown. */
const MAX_ROWS = 500;
/** How many files are read (a directory's children included), and how many bytes, all told. */
const MAX_ENTRIES = 1000;
const MAX_BYTES = 32 * 1024 * 1024;
/** A file larger than this is not read: unknown, not at risk. */
const MAX_FILE = 4 * 1024 * 1024;
/** How long the reading may take, past which the rest is unknown. */
const DEADLINE_MS = 8000;

/** saved: a copy survives the removal; unsaved: the removal loses it; unknown: a budget or the time cut the check short. */
type Verdict = "saved" | "unsaved" | "unknown";

interface Budget {
  entries: number;
  bytes: number;
  until: number;
  /** The worktree's directory as the machine spells it, for a link of the checkout's that points into it. */
  real: string;
}

/**
 * The ignored files of a worktree that its removal would lose. `checkout` is the project's, when
 * it is there: a file with an identical copy there is saved. Without one every file is at risk.
 */
export async function atRiskFiles(
  runner: GitRunner,
  input: { path: string; checkout: string | undefined },
  ask: Ask,
): Promise<AtRiskFiles> {
  const none: Pick<AtRiskFiles, "count" | "samplePaths"> = {
    count: 0,
    samplePaths: [],
  };
  const answer = await runner.ask(
    LIST_IGNORED,
    input.path,
    "could not read the worktree's ignored files (ls-files --others --ignored)",
  );
  // A listing that did not end is no proof that nothing is at risk.
  if (!answer.ok) {
    return { ...none, complete: false };
  }
  const filtered = filterIgnoredFiles(answer.stdout, MAX_ROWS);
  if (filtered.rows.length === 0) {
    return { ...none, complete: !filtered.truncated };
  }
  // The project's copy is looked for from the root of its work tree, as the rows are of the
  // worktree's: the project may be a folder of the repository.
  const top =
    input.checkout === undefined
      ? null
      : await ask(
          ["rev-parse", "--show-toplevel"],
          input.checkout,
          "could not read the project's root (rev-parse --show-toplevel)",
        );
  const main =
    input.checkout !== undefined && top !== null && top.trim() !== ""
      ? top.trim()
      : null;
  const budget: Budget = {
    entries: MAX_ENTRIES,
    bytes: MAX_BYTES,
    until: Date.now() + DEADLINE_MS,
    real: await realpath(input.path).catch(() => input.path),
  };
  const atRisk: string[] = [];
  let complete = !filtered.truncated;
  for (const row of filtered.rows) {
    if (Date.now() > budget.until) {
      complete = false;
      break;
    }
    const verdict = await verdictOf(
      join(input.path, row),
      main === null ? null : join(main, row),
      budget,
    );
    if (verdict === "unsaved") {
      atRisk.push(row);
    } else if (verdict === "unknown") {
      complete = false;
    }
  }
  return {
    count: atRisk.length,
    samplePaths: rankAtRiskPaths(atRisk, AT_RISK_SAMPLE),
    complete,
  };
}

/** What the removal does to one entry of the worktree. `main` is the project's copy, when there is a checkout to have one. */
async function verdictOf(
  entry: string,
  main: string | null,
  budget: Budget,
): Promise<Verdict> {
  budget.entries -= 1;
  if (budget.entries < 0 || Date.now() > budget.until) {
    return "unknown";
  }
  let info = undefined;
  try {
    info = await lstat(entry);
  } catch {
    // Git has just listed it: a miss is a race, and not a proof.
    return "unknown";
  }
  // A link is unlinked, and what it points at is not touched.
  if (info.isSymbolicLink()) {
    return "saved";
  }
  if (info.isDirectory()) {
    return directoryVerdict(entry, main, budget);
  }
  if (!info.isFile()) {
    return "saved";
  }
  return main === null
    ? "unsaved"
    : fileVerdict(entry, info.size, main, budget);
}

async function directoryVerdict(
  entry: string,
  main: string | null,
  budget: Budget,
): Promise<Verdict> {
  try {
    for await (const child of await opendir(entry)) {
      // A directory made again is passed over whole, wherever it lies.
      if (
        child.isDirectory() &&
        isRegenerableIgnoredEntry(child.name, basename(entry), true)
      ) {
        continue;
      }
      const verdict = await verdictOf(
        join(entry, child.name),
        main === null ? null : join(main, child.name),
        budget,
      );
      // One file the removal would lose is the directory lost.
      if (verdict !== "saved") {
        return verdict;
      }
    }
    return "saved";
  } catch {
    return "unknown";
  }
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

async function fileVerdict(
  file: string,
  size: number,
  main: string,
  budget: Budget,
): Promise<Verdict> {
  let copy = "";
  try {
    copy = await realpath(main);
  } catch (error) {
    // No such file in the checkout: lost with the worktree. Anything else is not known.
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "unsaved" : "unknown";
  }
  // A link of the checkout's into this worktree is no copy: the removal deletes what it names.
  if (isInsideDirectory(budget.real, copy)) {
    return "unsaved";
  }
  try {
    const other = await stat(copy);
    if (!other.isFile() || other.size !== size) {
      return "unsaved";
    }
    if (size > MAX_FILE || size * 2 > budget.bytes) {
      return "unknown";
    }
    budget.bytes -= size * 2;
    const [here, there] = await Promise.all([
      readWithin(file, budget),
      readWithin(copy, budget),
    ]);
    if (here === null || there === null) {
      return "unknown";
    }
    return here.equals(there) ? "saved" : "unsaved";
  } catch {
    return "unknown";
  }
}

async function readSafe(
  path: string,
  signal: AbortSignal,
): Promise<Buffer | null> {
  try {
    return await readFile(path, { signal });
  } catch {
    return null;
  }
}

/** What a read gave, or null when the read fails or the time for reading runs out first. */
async function readWithin(
  path: string,
  budget: Budget,
): Promise<Buffer | null> {
  const remaining = budget.until - Date.now();
  if (remaining <= 0) {
    return null;
  }
  const controller = new AbortController();
  const reading = readSafe(path, controller.signal);
  const timeout = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    controller.abort();
    timeout.resolve(null);
  }, remaining);
  try {
    return await Promise.race([reading, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether ignored files at risk keep a worktree: there are some, or the check did not end. */
export const keptForIgnoredFiles = (atRisk: AtRiskFiles | null): boolean =>
  atRisk !== null && (atRisk.count > 0 || !atRisk.complete);
