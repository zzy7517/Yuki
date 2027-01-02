import { expect, it, vi } from "vitest";
import { gitFileLines } from "@yuki/native";
import {
  parseNumstat,
  parseRawAndNumstat,
  parseRawEntries,
  readStatusOutput,
  statusChanges,
} from "../src/workspace-output";

it("keeps porcelain rename order, stage flags and branch headers", async () => {
  const { branch, entries } = readStatusOutput(
    "## topic...origin/main [ahead 1]\0RM 新\t🌱\0old\nname\0AA both\0 C copy\0",
  );
  expect(branch).toBe("topic");
  expect(entries).toEqual([
    {
      path: "新\t🌱",
      from: "old\nname",
      change: "renamed",
      staged: true,
      unstaged: true,
    },
    {
      path: "both",
      from: null,
      change: "conflicted",
      staged: true,
      unstaged: true,
    },
    { path: "copy", from: null, change: "added", staged: false },
  ]);
  expect(readStatusOutput("## HEAD (no branch)\0").branch).toBeNull();
  expect(readStatusOutput("## No commits yet on topic\0").branch).toBe("topic");
  const counts = parseNumstat(
    "5\t0\t新\t🌱\u00000\t8\told\nname\0-\t-\tboth\0",
  );
  const result = await statusChanges(
    entries,
    counts,
    vi
      .fn<() => Promise<Map<string, never>>>()
      .mockResolvedValue(new Map<string, never>()),
  );
  expect(result.summary).toMatchObject({ plus: 5, minus: 8, complete: false });
  expect(parseNumstat("3\t4\tnew\n").get("new")).toEqual({ plus: 3, minus: 4 });
});

it("pairs raw rename path fields with numstat before the next binary change", () => {
  const raw =
    ":100644 100644 1000000 2000000 R084\0old\0new\0:100644 000000 1000000 0000000 D\0bin\0";
  expect(parseRawEntries(raw).get("new")).toEqual({
    from: "old",
    change: "renamed",
  });
  expect(parseRawAndNumstat(`${raw}10\t11\t\0old\0new\0-\t-\tbin\0`)).toEqual([
    {
      path: "new",
      from: "old",
      change: "renamed",
      staged: false,
      plus: 10,
      minus: 11,
    },
    {
      path: "bin",
      from: null,
      change: "deleted",
      staged: false,
      plus: -1,
      minus: -1,
    },
  ]);
});

it("pairs raw copy (C) two-path records with numstat and keeps subsequent entries aligned", () => {
  const raw =
    ":100644 100644 1000000 2000000 C095\0orig.ts\0copy.ts\0:100644 100644 1000000 3000000 M\0after.ts\0";
  expect([...parseRawEntries(raw)]).toEqual([
    ["copy.ts", { from: "orig.ts", change: "added" }],
    ["after.ts", { from: null, change: "modified" }],
  ]);
  expect(
    parseRawAndNumstat(`${raw}5\t2\t\0orig.ts\0copy.ts\u00003\t1\tafter.ts\0`),
  ).toEqual([
    {
      path: "copy.ts",
      from: "orig.ts",
      change: "added",
      staged: false,
      plus: 5,
      minus: 2,
    },
    {
      path: "after.ts",
      from: null,
      change: "modified",
      staged: false,
      plus: 3,
      minus: 1,
    },
  ]);
  // NUL-delimited standalone numstat with rename/copy two-path record
  expect(parseNumstat("7\t4\t\0old.ts\0moved.ts\u00002\t0\tnext.ts\0")).toEqual(
    new Map([
      ["moved.ts", { plus: 7, minus: 4 }],
      ["next.ts", { plus: 2, minus: 0 }],
    ]),
  );
});

const count = (
  first: string,
  last: string,
  size: number,
  cap = 2000,
  limit = 4_194_304,
): unknown => {
  const state = new Uint32Array(3);
  const step = (s: string): unknown =>
    gitFileLines(Buffer.from(s), state, size, cap, limit);
  return step(first) ?? step(last) ?? step("");
};
it("counts the last line once, checks the binary sample across reads and distinguishes exact limits", () => {
  expect(count("x".repeat(8191), "\0", 8192)).toEqual({ plus: -1, minus: -1 });
  expect(count("x".repeat(8192), "\0", 8193)).toEqual({ plus: 1, minus: 0 });
  expect(count("a\n", "b\n", 4, 2)).toEqual({ plus: 2, minus: 0 });
  expect(count("a\n", "b\nx", 5, 2)).toEqual({
    plus: 2,
    minus: 0,
    truncated: true,
  });
  expect(count("a\n", "b", 4, 2, 3)).toEqual({
    plus: 2,
    minus: 0,
    truncated: true,
  });
});
