/** Same literal matching on the checkout machine and on the client's unsaved drafts. */
export interface WorkspaceSearch {
  query: string;
  mode: "text" | "definition" | "references";
}

export interface WorkspaceMatch {
  path: string;
  /** One-based line, zero-based UTF-16 column, as used by the file view and editor respectively. */
  line: number;
  column: number;
  text: string;
}

export interface WorkspaceSearchResult {
  matches: WorkspaceMatch[];
  truncated: boolean;
}

export const WORKSPACE_MATCH_LIMIT = 100;

export function validWorkspaceSearch(
  search: unknown,
): search is WorkspaceSearch {
  return (
    typeof search === "object" &&
    search !== null &&
    "query" in search &&
    "mode" in search &&
    typeof search.query === "string" &&
    search.query.trim() !== "" &&
    search.query.length <= 256 &&
    !/[\0\r\n]/u.test(search.query) &&
    (search.mode === "text" ||
      search.mode === "definition" ||
      search.mode === "references")
  );
}

const identifier = /[\p{L}\p{N}_$]/u;

/** Use the same word boundaries at the caret and when searching the checkout. */
export function workspaceNameAt(line: string, column: number): string {
  let first = column;
  let last = column;
  while (first > 0 && identifier.test(line[first - 1] ?? "")) {
    first--;
  }
  while (last < line.length && identifier.test(line[last] ?? "")) {
    last++;
  }
  const name = line.slice(first, last);
  return /^[\p{L}_$]/u.test(name) ? name : "";
}

// Common declarations, methods with bodies, and Go methods with a receiver.
function declaration(before: string, after: string): boolean {
  if (/^\s*(?:\/\/|\*|#|\/\*|import\b|export\s*\{)/u.test(before)) {
    return false;
  }
  return (
    /(?:^|\s)(?:function\s*\*?|class|interface|enum|type|struct|trait|const|let|var|def|fn|func(?:\s+\([^)]*\))?|fun|val|record|module)\s+$/u.test(
      before,
    ) ||
    (/^\s*(?:[\w$<>.[\]?]+\s+)*$/u.test(before) &&
      /^\s*\([^)]*\)\s*(?::[^={]+)?\s*\{/u.test(after)) ||
    (/^\s*$/u.test(before) && /^\s*=(?!=|>)/u.test(after))
  );
}

/** Shared Unicode boundary and declaration rules for editor and server. */
export function workspaceSymbolMatch(
  line: string,
  search: WorkspaceSearch,
  start: number,
): boolean {
  const end = start + search.query.length;
  const { mode } = search;
  return (
    !identifier.test(line[start - 1] ?? "") &&
    !identifier.test(line[end] ?? "") &&
    declaration(line.slice(0, start), line.slice(end)) ===
      (mode === "definition")
  );
}

function matchColumn(line: string, search: WorkspaceSearch): number {
  const { query, mode } = search;
  let start = line.indexOf(query);
  if (mode === "text") {
    return start;
  }
  while (start >= 0) {
    const end = start + query.length;
    if (workspaceSymbolMatch(line, search, start)) {
      return start;
    }
    start = line.indexOf(query, end);
  }
  return -1;
}

export function workspaceMatchAt(
  path: string,
  line: string,
  index: number,
  column: number,
  search: WorkspaceSearch,
): WorkspaceMatch {
  const text = line
    .slice(Math.max(0, column - 60), column + search.query.length + 100)
    .trim();
  return { path, line: index + 1, column, text };
}

/** One result per matching line, with a short excerpt around its first hit. */
export function workspaceMatches(
  path: string,
  lines: readonly string[],
  search: WorkspaceSearch,
): WorkspaceMatch[] {
  const matches: WorkspaceMatch[] = [];
  if (!validWorkspaceSearch(search)) {
    return matches;
  }
  for (const [index, line] of lines.entries()) {
    const column = matchColumn(line, search);
    if (column < 0) {
      continue;
    }
    matches.push(workspaceMatchAt(path, line, index, column, search));
    if (matches.length > WORKSPACE_MATCH_LIMIT) {
      break;
    }
  }
  return matches;
}
