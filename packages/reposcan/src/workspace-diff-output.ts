import {
  type WorkspaceDiffHunk,
  type WorkspaceDiffView,
} from "@yuki/client-contracts";

export const LINE_CHARS_MAX = 2000;
export const DIFF_LINES_MAX = 2500;

// Leave space for the path, batch key, envelope and other small files in a 2 MiB batch.
// Count escaped JSON: one source byte such as U+0001 takes six bytes on the wire.
const MAX_DIFF_BYTES = 1792 * 1024;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export function boundedDiff(diff: WorkspaceDiffView): WorkspaceDiffView {
  if (jsonBytes(diff) <= MAX_DIFF_BYTES) {
    return diff;
  }
  const clipped: WorkspaceDiffView = {
    ...diff,
    truncated: true,
    hunks: [],
    plus: 0,
    minus: 0,
  };
  // Reserve room for both counts to grow as lines are added.
  let left = MAX_DIFF_BYTES - jsonBytes(clipped) - 32;
  for (const hunk of diff.hunks) {
    const next: WorkspaceDiffHunk = { ...hunk, lines: [] };
    left -= jsonBytes(next) + 1;
    if (left < 0) {
      break;
    }
    for (const line of hunk.lines) {
      left -= jsonBytes(line) + 1;
      if (left < 0) {
        break;
      }
      next.lines.push(line);
      if (line.kind === "add") {
        clipped.plus++;
      }
      if (line.kind === "del") {
        clipped.minus++;
      }
    }
    if (next.lines.length > 0) {
      clipped.hunks.push(next);
    }
    if (left < 0) {
      break;
    }
  }
  return clipped;
}

/** Git terminates an unquoted spaced path with TAB. It C-quotes controls and quotes
 * even with core.quotePath=false. Never trim spaces that belong to the name. */
function gitPath(value: string): string {
  const path = value.replace(/\t$/u, "");
  if (!path.startsWith('"') || !path.endsWith('"')) {
    return path;
  }
  const escapes: Record<string, string> = {
    a: "\u0007",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  };
  return path
    .slice(1, -1)
    .replaceAll(/\\([abfnrtv"\\]|[0-7]{3})/gu, (_all, escaped: string) =>
      escaped.length === 3
        ? String.fromCodePoint(Number.parseInt(escaped, 8))
        : (escapes[escaped] ?? escaped),
    );
}

export function readDiffOutput(
  path: string,
  out: string,
  format: "git" | "patch" = "git",
): WorkspaceDiffView | undefined {
  const hunks: WorkspaceDiffHunk[] = [];
  let plus = 0;
  let minus = 0;
  let binary = false;
  let truncated = false;
  let from: string | null = null;
  let gone = false;
  let fresh = false;
  let seen = format === "patch";
  let shown = 0;
  let hunk: WorkspaceDiffHunk | undefined = undefined;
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
      const named = gitPath(line.slice(4));
      if (named === "/dev/null") {
        fresh = true;
      } else if (named.startsWith("a/") && named.slice(2) !== path) {
        from = named.slice(2);
      }
      continue;
    }
    if (!hunk && line.startsWith("+++ ")) {
      if (line.slice(4) === "/dev/null") {
        gone = true;
      }
      continue;
    }
    const headed = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/u.exec(
      line,
    );
    if (headed !== null) {
      if (shown >= DIFF_LINES_MAX) {
        truncated = true;
        break;
      }
      const heading = headed[5] ?? "";
      if (heading.length > LINE_CHARS_MAX) {
        truncated = true;
      }
      hunk = {
        oldStart: Number(headed[1]),
        oldLines: headed[2] === undefined ? 1 : Number(headed[2]),
        newStart: Number(headed[3]),
        newLines: headed[4] === undefined ? 1 : Number(headed[4]),
        heading: heading.slice(0, LINE_CHARS_MAX),
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (hunk === undefined || line === "") {
      continue;
    }
    let kind: "add" | "del" | "context" = "context";
    if (line.startsWith("+")) {
      kind = "add";
    } else if (line.startsWith("-")) {
      kind = "del";
    }
    if (kind === "context" && !line.startsWith(" ")) {
      continue;
    }
    if (shown >= DIFF_LINES_MAX) {
      truncated = true;
      break;
    }
    shown += 1;
    const text = line.slice(1).replace(/\r$/u, "");
    if (text.length > LINE_CHARS_MAX) {
      truncated = true;
    }
    if (kind === "add") {
      plus += 1;
    } else if (kind === "del") {
      minus += 1;
    }
    hunk.lines.push({
      kind,
      text: text.length > LINE_CHARS_MAX ? text.slice(0, LINE_CHARS_MAX) : text,
    });
  }
  if (!seen) {
    return undefined;
  }
  let change: WorkspaceDiffView["change"] = "modified";
  if (from !== null) {
    change = "renamed";
  } else if (gone) {
    change = "deleted";
  } else if (fresh) {
    change = "added";
  }
  return boundedDiff({
    path,
    from,
    change,
    binary,
    truncated,
    hunks,
    plus: binary ? -1 : plus,
    minus: binary ? -1 : minus,
  });
}

/** Extract the target path represented by a single `diff --git` section. */
function sectionPath(section: string): string | undefined {
  let headerLine = "";
  let oldPath: string | undefined = undefined;
  let newPath: string | undefined = undefined;
  let renameTo: string | undefined = undefined;
  for (const line of section.split("\n")) {
    if (headerLine === "") {
      headerLine = line;
      continue;
    }
    if (line.startsWith("@@ ")) {
      break;
    }
    if (line.startsWith("rename to ")) {
      renameTo = gitPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      const source = gitPath(line.slice(4));
      if (source.startsWith("a/")) {
        oldPath = source.slice(2);
      }
    } else if (line.startsWith("+++ ")) {
      const target = gitPath(line.slice(4));
      if (target.startsWith("b/")) {
        newPath = target.slice(2);
      }
    }
  }
  if (renameTo !== undefined) {
    return renameTo;
  }
  if (newPath !== undefined) {
    return newPath;
  }
  if (oldPath !== undefined) {
    return oldPath;
  }
  // Binary and mode-only changes have no --- / +++ lines.
  if (headerLine.startsWith('diff --git "a/')) {
    const start = headerLine.lastIndexOf(' "b/');
    if (start > 0) {
      return gitPath(headerLine.slice(start + 1)).slice(2);
    }
  }
  if (headerLine.startsWith("diff --git a/")) {
    const rest = headerLine.slice("diff --git a/".length);
    if ((rest.length - 3) % 2 === 0 && rest.length >= 3) {
      const mid = (rest.length - 3) / 2;
      if (
        rest.slice(mid, mid + 3) === " b/" &&
        rest.slice(0, mid) === rest.slice(mid + 3)
      ) {
        return rest.slice(0, mid);
      }
    }
  }
  return undefined;
}

/** Split multi-file unified git diff stdout into one raw section per path. */
export function splitMultiDiff(out: string): Map<string, string> {
  const sections = new Map<string, string>();
  if (!out) {
    return sections;
  }
  const starts: number[] = [];
  let offset = 0;
  while (offset < out.length) {
    const idx =
      offset === 0 && out.startsWith("diff --git ")
        ? 0
        : out.indexOf("\ndiff --git ", offset);
    if (idx < 0) {
      break;
    }
    const start = idx === 0 && offset === 0 ? 0 : idx + 1;
    starts.push(start);
    offset = start + "diff --git ".length;
  }
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (start === undefined) {
      continue;
    }
    const end = starts[i + 1] ?? out.length;
    const chunk = out.slice(start, end);
    const key = sectionPath(chunk);
    if (key !== undefined) {
      sections.set(key, chunk);
    }
  }
  return sections;
}
