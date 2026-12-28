import { expect, it } from "vitest";
import {
  workspaceMatches,
  WORKSPACE_MATCH_LIMIT,
  type WorkspaceSearch,
} from "@yuki/client-contracts";
import { checkoutMatches } from "../src/workspace-search";

it("matches editor drafts across Unicode, declaration, and reference boundaries", () => {
  const lines = [
    "",
    "import { run }",
    "function run() {}",
    "const runner = run()",
    "run = run + 1",
    "class 雪 {}",
    "🌲雪.雪()",
    "func (o Obj) run() {}",
    "// run",
    "a.b(a.b)",
    "aaaab",
    `${"xrun ".repeat(200)}run()`,
    "run ".repeat(200),
    "字run字",
    "\uD800run",
  ];
  for (const query of ["run", "雪", "a.b", "aab", "🌲", "\uD800", "unknown"]) {
    for (const mode of ["text", "definition", "references"] as const) {
      const search: WorkspaceSearch = { query, mode };
      expect(
        checkoutMatches("file", lines, search, WORKSPACE_MATCH_LIMIT + 1),
      ).toEqual(workspaceMatches("file", lines, search));
    }
  }
});
it("stops after the first excess line even with many matches on a line", () => {
  const lines = Array.from({ length: 8000 }, () => "x ".repeat(250));
  expect(
    checkoutMatches("file", lines, { query: "x", mode: "text" }, 101).at(-1)
      ?.line,
  ).toBe(101);
  expect(
    checkoutMatches("file", lines, { query: "x", mode: "references" }, 2).map(
      (hit) => hit.line,
    ),
  ).toEqual([1, 2]);
});
