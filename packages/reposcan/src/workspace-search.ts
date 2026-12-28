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
  searchLines(lines, search.query, symbols, (row, column) => {
    const line = lines[row];
    if (line === undefined) {
      throw new Error("Invalid search row");
    }
    if (symbols && !workspaceSymbolMatch(line, search, column)) {
      return "skip";
    }
    matches.push(workspaceMatchAt(path, line, row, column, search));
    return matches.length >= limit ? "stop" : "accept";
  });
  return matches;
}
