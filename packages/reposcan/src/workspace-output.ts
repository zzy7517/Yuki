import {
  type WorkspaceChangeKind,
  type WorkspaceChangeView,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";

import type { StatusEntry } from "./workspace-types";

export const CHANGES_MAX = 1000;
export const UNCOUNTED_MAX = 200;
/** List the workspace and look up individual changes with the same untracked-file policy. */
export function workspaceStatusArgs(paths?: readonly string[]): string[] {
  return [
    "status",
    "--porcelain=v1",
    "-z",
    ...(paths === undefined ? ["--branch"] : []),
    "--untracked-files=all",
    "--",
    ...(paths ?? ["."]),
  ];
}

export function rowsOf(out: string): string[] {
  const rows = out.split("\n");
  if (rows.at(-1) === "") {
    rows.pop();
  }
  return rows;
}

function linesOf(out: string): string[] {
  return out.split("\0").filter((one) => one !== "");
}

function changeOf(letters: string): WorkspaceChangeKind {
  const [index, tree] = letters;
  if (index === "?") {
    return "untracked";
  }
  if (
    index === "U" ||
    tree === "U" ||
    (index === "A" && tree === "A") ||
    (index === "D" && tree === "D")
  ) {
    return "conflicted";
  }
  const letter = index !== " " ? index : tree;
  if (letter === "A" || letter === "C") {
    return "added";
  }
  if (letter === "D") {
    return "deleted";
  }
  if (letter === "R") {
    return "renamed";
  }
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
  if (header?.startsWith("## ") === true) {
    const told = header.slice(3);
    if (told.startsWith("No commits yet on ")) {
      branch = told.slice("No commits yet on ".length).trim();
    } else if (told === "HEAD" || told.startsWith("HEAD ")) {
      branch = null;
    } else {
      branch = told.split("...")[0]?.split(" ")[0] ?? null;
    }
    first = 1;
  }
  const entries: StatusEntry[] = [];
  for (let at = first; at < records.length; at++) {
    const record = records[at];
    if (record === undefined) {
      continue;
    }
    const letters = record.slice(0, 2);
    const path = record.slice(3);
    if (path === "") {
      continue;
    }
    let from: string | null = null;
    if (letters.startsWith("R") || letters.startsWith("C")) {
      from = records[at + 1] ?? null;
      at += 1;
    }
    entries.push({
      path,
      from,
      change: changeOf(letters),
      staged: !letters.startsWith(" ") && !letters.startsWith("?"),
      ...(!letters.startsWith(" ") &&
      !letters.startsWith("?") &&
      letters[1] !== " "
        ? { unstaged: true }
        : {}),
    });
  }
  return { branch, entries };
}

export interface LineCount {
  plus: number;
  minus: number;
  truncated?: true;
}
export type LineCounts = Map<string, LineCount>;
export type Summary = NonNullable<WorkspaceStatusView["summary"]>;
type ChangePath = Pick<StatusEntry, "path" | "change">;

/** Count paths before truncation. A staged deletion and its untracked replacement share a path. */
export function summarize(
  scope: Summary["scope"],
  changes: readonly WorkspaceChangeView[],
  paths: readonly ChangePath[],
  complete: boolean,
): Summary {
  const files = paths.some((file) => file.change === "untracked")
    ? new Set(paths.map((entry) => entry.path)).size
    : paths.length;
  let plus = 0;
  let minus = 0;
  for (const file of changes) {
    plus += Math.max(0, file.plus);
    minus += Math.max(0, file.minus);
  }
  return {
    scope,
    files,
    plus,
    minus,
    complete: complete && files === paths.length,
  };
}

/** Both transports interpret the same status and numstat. Only reading new files differs. */
export async function statusChanges(
  entries: readonly StatusEntry[],
  counted: LineCounts,
  countNewFiles: (paths: string[]) => Promise<LineCounts>,
): Promise<
  Pick<WorkspaceStatusView, "changes" | "plus" | "minus" | "truncated"> & {
    summary: Summary;
  }
> {
  const isNewFile = (one: StatusEntry): boolean =>
    one.change === "untracked" ||
    (one.change === "added" && !counted.has(one.path));
  const untrackedPaths = entries
    .filter((entry) => isNewFile(entry))
    .slice(0, UNCOUNTED_MAX)
    .map((one) => one.path);

  const newLines: LineCounts =
    untrackedPaths.length > 0 ? await countNewFiles(untrackedPaths) : new Map();
  const truncated = entries.length > CHANGES_MAX;
  let complete = !truncated;
  const changes = entries.slice(0, CHANGES_MAX).map((one) => {
    const fresh = isNewFile(one);
    const lines = (fresh ? newLines : counted).get(one.path);
    if (fresh && (!lines || lines.truncated === true)) {
      complete = false;
    }
    const removed =
      one.from !== null && one.change === "renamed"
        ? counted.get(one.from)
        : lines;
    const change: WorkspaceChangeView = {
      path: one.path,
      from: one.from,
      change: one.change,
      staged: one.staged,
      plus: lines?.plus ?? 0,
      minus: removed?.minus ?? 0,
    };
    if (one.unstaged === true) {
      change.unstaged = true;
    }
    return change;
  });
  const summary = summarize("working", changes, entries, complete);
  return {
    changes,
    plus: summary.plus,
    minus: summary.minus,
    truncated,
    summary,
  };
}

/** Parse `git rev-list --left-right --count <target>...<head>` output (`<behind>\t<ahead>`). */
export function parseAheadBehind(
  out: string,
): { ahead: number; behind: number } | undefined {
  const parts = out.trim().split(/\s+/u);
  if (parts.length !== 2) {
    return undefined;
  }
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (
    !Number.isSafeInteger(behind) ||
    !Number.isSafeInteger(ahead) ||
    behind < 0 ||
    ahead < 0
  ) {
    return undefined;
  }
  return { ahead, behind };
}

export function parseNumstat(
  out: string,
): Map<string, { plus: number; minus: number }> {
  const counts = new Map<string, { plus: number; minus: number }>();
  for (const line of out.split(out.includes("\0") ? "\0" : "\n")) {
    if (line === "") {
      continue;
    }
    const cut = line.split("\t");
    if (cut.length < 3) {
      continue;
    }
    const [plus, minus, ...named] = cut;
    const path = named.join("\t");
    counts.set(path, {
      plus: plus === "-" ? -1 : Number(plus),
      minus: minus === "-" ? -1 : Number(minus),
    });
  }
  return counts;
}

type RawEntry = Pick<WorkspaceChangeView, "path" | "from" | "change">;

/** Under -z a rename occupies two path fields. Raw-only and --numstat use the same prefix. */
function parseRawPrefix(parts: readonly string[]): {
  entries: RawEntry[];
  next: number;
} {
  const entries: RawEntry[] = [];
  let next = 0;
  while (parts[next]?.startsWith(":") === true) {
    const header = parts[next++] ?? "";
    const code = header.split(" ").at(-1)?.[0];
    const from = code === "R" ? (parts[next++] ?? null) : null;
    const path = parts[next++] ?? "";
    let change: RawEntry["change"] = "modified";
    if (code === "R") {
      change = "renamed";
    } else if (code === "A") {
      change = "added";
    } else if (code === "D") {
      change = "deleted";
    }
    entries.push({ path, from, change });
  }
  return { entries, next };
}

export function parseRawAndNumstat(out: string): WorkspaceChangeView[] {
  const parts = out.split("\0");
  const prefix = parseRawPrefix(parts);
  let next = prefix.next;
  return prefix.entries.map((entry) => {
    const row = parts[next++] ?? "";
    const [plus, minus] = row.split("\t");
    if (entry.from !== null) {
      next += 2;
    }
    return {
      path: entry.path,
      from: entry.from,
      change: entry.change,
      staged: false,
      plus: plus === "-" ? -1 : Number(plus),
      minus: minus === "-" ? -1 : Number(minus),
    };
  });
}

export function parseRawEntries(
  out: string,
): Map<string, Pick<RawEntry, "change" | "from">> {
  const { entries } = parseRawPrefix(out.split("\0"));
  return new Map(
    entries.map(({ path, change, from }) => [path, { change, from }]),
  );
}
