import { searchLines } from "@yuki/native";
import {
  workspaceSymbolMatch,
  workspaceMatchAt,
  type WorkspaceMatch,
  type WorkspaceSearch,
} from "@yuki/client-contracts";

/** The caller validates the request once and leaves room for one excess hit. */
export function checkoutMatches(
  path: string,
  lines: readonly string[],
  search: WorkspaceSearch,
  limit: number,
): WorkspaceMatch[] {
  const matches: WorkspaceMatch[] = [];
  const symbols = search.mode !== "text";
  // Reject lines lacking a necessary short suffix before converting to
  // UTF-16 bytes. Only the Blood matcher can accept a position. Limit the
  // copy even for dense files where the first batch may fill the result.
  const suffix = search.query.slice(Math.max(1, search.query.length - 3));
  const candidates: string[] = [];
  const rows: number[] = [];
  const flush = (): void => {
    searchLines(candidates, search.query, symbols, (index, column) => {
      const row = rows[index];
      const line = candidates[index];
      if (row === undefined || line === undefined) {
        throw new Error("Invalid search row");
      }
      if (symbols && !workspaceSymbolMatch(line, search, column)) {
        return "skip";
      }
      matches.push(workspaceMatchAt(path, line, row, column, search));
      return matches.length >= limit ? "stop" : "accept";
    });
    candidates.length = 0;
    rows.length = 0;
  };
  for (const [row, line] of lines.entries()) {
    if (
      line.length < search.query.length ||
      (suffix !== "" && !line.includes(suffix))
    ) {
      continue;
    }
    candidates.push(line);
    rows.push(row);
    if (candidates.length === 128) {
      flush();
      if (matches.length >= limit) {
        break;
      }
    }
  }
  if (candidates.length > 0) {
    flush();
  }
  return matches;
}
