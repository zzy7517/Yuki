import { lstat, opendir, readFile, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { byName } from "./scan";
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

/**
 * What a fresh checkout or a build makes again, by the name of a directory anywhere on the path
 * or of the entry itself; and files nobody keeps (orca's lists, less what names a machine of
 * its own). `.env` is not among them: it is the one people lose.
 */
const REGENERABLE: ReadonlySet<string> = new Set([
  "node_modules",
  "bower_components",
  ".pnpm-store",
  ".yarn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".angular",
  ".expo",
  ".output",
  ".vite",
  ".turbo",
  ".parcel-cache",
  ".cache",
  ".nsh",
  ".tools",
  "target",
  ".gradle",
  ".dart_tool",
  "Pods",
  "vendor",
  "_build",
  ".terraform",
  "DerivedData",
  ".build",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "coverage",
  ".nyc_output",
]);
const DISPOSABLE: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  ".eslintcache",
]);
const DISPOSABLE_ENDING = [".pyc", ".pyo", ".tsbuildinfo", ".log"];

// Husky generates helpers under .husky/_/; the hooks beside it belong to the user.
const isRegenerableEntry = (
  name: string,
  parent: string | undefined,
  directory: boolean,
): boolean =>
  (directory &&
    (name === ".umi-production" || (parent === ".husky" && name === "_"))) ||
  REGENERABLE.has(name) ||
  DISPOSABLE.has(name) ||
  DISPOSABLE_ENDING.some((ending) => name.endsWith(ending));

/** A row of the listing (a directory ends in `/`): anything on its path that is made again makes it not at risk. */
const isRegenerable = (row: string): boolean =>
  row
    .split("/")
    .some((name, index, parts) =>
      isRegenerableEntry(name, parts[index - 1], index < parts.length - 1),
    );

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
  const rows = answer.stdout
    .split("\0")
    .filter((row) => row !== "" && !isRegenerable(row));
  if (rows.length === 0) {
    return { ...none, complete: true };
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
  let complete = rows.length <= MAX_ROWS;
  for (const row of rows.slice(0, MAX_ROWS)) {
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
  // `.env` first, then what lies shallowest: the names a page shows are the ones a person knows.
  const env = /(^|\/)\.env[^/]*$/u;
  atRisk.sort(
    (left, right) =>
      Number(!env.test(left)) - Number(!env.test(right)) ||
      left.split("/").length - right.split("/").length ||
      byName(left, right),
  );
  return {
    count: atRisk.length,
    samplePaths: atRisk.slice(0, AT_RISK_SAMPLE),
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
        isRegenerableEntry(child.name, basename(entry), true)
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
  if (copy === budget.real || copy.startsWith(`${budget.real}/`)) {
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
      within(readFile(file), budget),
      within(readFile(copy), budget),
    ]);
    return here !== null && there !== null && here.equals(there)
      ? "saved"
      : "unsaved";
  } catch {
    return "unknown";
  }
}

/** What a read gave, or null when the time for reading ran out first. */
async function within(
  reading: Promise<Buffer>,
  budget: Budget,
): Promise<Buffer | null> {
  const timeout = Promise.withResolvers<null>();
  const timer = setTimeout(
    () => {
      timeout.resolve(null);
    },
    Math.max(0, budget.until - Date.now()),
  );
  try {
    return await Promise.race([reading, timeout.promise]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether ignored files at risk keep a worktree: there are some, or the check did not end. */
export const keptForIgnoredFiles = (atRisk: AtRiskFiles | null): boolean =>
  atRisk !== null && (atRisk.count > 0 || !atRisk.complete);
