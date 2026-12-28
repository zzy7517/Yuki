import { expect, it, vi } from "vitest";
import {
  workspaceMatches,
  WORKSPACE_MATCH_LIMIT,
  type WorkspaceSearch,
} from "@yuki/client-contracts";
import { checkoutMatches } from "../src/workspace-search";

it("copies only candidate lines for single-character searches", async () => {
  const lines = Array.from({ length: 2048 }, (_, i) =>
    i === 1729 ? "🌲雪" : "ordinary source line",
  );
  const scan = vi.spyOn(await import("@yuki/native"), "searchLines");
  try {
    const matches = checkoutMatches(
      "file",
      lines,
      { query: "雪", mode: "text" },
      101,
    );
    expect(matches).toEqual([
      { path: "file", line: 1730, column: 2, text: "🌲雪" },
    ]);
    expect(scan).toHaveBeenCalledTimes(1);
  } finally {
    scan.mockRestore();
  }
});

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

it("preserves source row numbers across sparse batches and suffix collisions", () => {
  const lines: string[] = Array.from({ length: 999 }, (_, i) =>
    i % 2 === 0 ? "otherId" : "skipped",
  );
  lines[997] = "🌲 userId";
  const search: WorkspaceSearch = { query: "userId", mode: "text" };
  expect(checkoutMatches("file", lines, search, 101)).toEqual([
    { path: "file", line: 998, column: 3, text: "🌲 userId" },
  ]);
});
