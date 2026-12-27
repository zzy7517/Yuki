import { expectPresent } from "../../../test/expect-present";
import {
  formatComparisonSnapshot,
  type WorkspaceDiffView,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { expect, test } from "nsh/test";
import {
  annotationBlockedText,
  annotationSendErrorText,
  defaultAnchorInDiff,
  describeDiffBaseline,
  describeSelectionSideAndLines,
  formatDiffAnnotation,
  isRowInSelection,
  isSelectionStale,
  resolveDiffSelection,
  resolveTaskAnnotationAccess,
} from "../src/pages/chat/workspace-annotation";

const sampleDiff: WorkspaceDiffView = {
  path: "src/auth/login.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  plus: 2,
  minus: 1,
  hunks: [
    {
      oldStart: 10,
      oldLines: 4,
      newStart: 14,
      newLines: 5,
      heading: "export async function login(req)",
      lines: [
        { kind: "context", text: "  const body = req.body;" },
        { kind: "del", text: "  return sign(body.user);" },
        { kind: "add", text: "  const user = await verify(body?.user);" },
        { kind: "add", text: "  return sign(user);" },
        { kind: "context", text: "}" },
      ],
    },
    {
      oldStart: 40,
      oldLines: 2,
      newStart: 45,
      newLines: 3,
      heading: "function normalize()",
      lines: [
        { kind: "context", text: "  const clean = value.trim();" },
        { kind: "add", text: "  if (!clean) return null;" },
        { kind: "context", text: "  return clean;" },
      ],
    },
  ],
};

const workingStatus: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-140",
  path: "/w/task-140",
  changes: [],
  plus: 2,
  minus: 1,
  truncated: false,
};

test("added, deleted, and context lines resolve accurate before/after sides and 1-based line numbers", () => {
  // Context row 0 in hunk 0: old 10, new 14
  const unifiedCtx = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 0, side: "auto" },
      { hunk: 0, row: 0, side: "auto" },
      workingStatus,
    ),
  );
  expect(describeSelectionSideAndLines(unifiedCtx)).toBe(
    "Context · after, line 14 (before, line 10)",
  );

  // Split left context row 0: anchored to before (old 10)
  const splitOldCtx = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 0, side: "old" },
      { hunk: 0, row: 0, side: "old" },
      workingStatus,
    ),
  );
  expect(describeSelectionSideAndLines(splitOldCtx)).toBe(
    "Context · before, line 10 (after, line 14)",
  );

  // Deleted row 1 in hunk 0: old 11, new null
  const deleted = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 1, side: "auto" },
      { hunk: 0, row: 1, side: "auto" },
      workingStatus,
    ),
  );
  expect(describeSelectionSideAndLines(deleted)).toBe("Before, line 11");
  expect(isRowInSelection(deleted, 0, 1, "-", "old")).toBe(true);
  expect(isRowInSelection(deleted, 0, 1, "-", "new")).toBe(false);

  // Added row 2 in hunk 0: old null, new 15
  const added = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 2, side: "new" },
      { hunk: 0, row: 3, side: "new" },
      workingStatus,
    ),
  );
  expect(describeSelectionSideAndLines(added)).toBe("After, lines 15-16");

  // Second hunk added row 1: new 46
  const secondHunkAdd = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 1, row: 1, side: "auto" },
      { hunk: 1, row: 1, side: "auto" },
      workingStatus,
    ),
  );
  expect(describeSelectionSideAndLines(secondHunkAdd)).toBe("After, line 46");

  // Unified mixed range across del + add (rows 1..3)
  const mixed = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 1, side: "auto" },
      { hunk: 0, row: 3, side: "auto" },
      workingStatus,
    ),
  );
  expect(describeSelectionSideAndLines(mixed)).toBe(
    "Before, line 11 / after, lines 15-16",
  );
});

test("split range selection filters out lines from the opposite side", () => {
  // Selecting rows 0..3 on the right ("new") column skips row 1 (del)
  const splitNewRange = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 0, side: "new" },
      { hunk: 0, row: 3, side: "new" },
      workingStatus,
    ),
  );
  expect(splitNewRange.selectedRows.map((r) => r.new)).toEqual([14, 15, 16]);
  expect(splitNewRange.selectedRows.some((r) => r.sign === "-")).toBe(false);
  expect(describeSelectionSideAndLines(splitNewRange)).toBe(
    "After, lines 14-16",
  );
});

test("context snippet keeps only immediate neighbors, marks selected lines, and escapes backtick fences", () => {
  const longHunkDiff: WorkspaceDiffView = {
    path: "docs/guide.md",
    from: "docs/old-guide.md",
    change: "renamed",
    binary: false,
    truncated: false,
    plus: 1,
    minus: 0,
    hunks: [
      {
        oldStart: 1,
        oldLines: 39,
        newStart: 1,
        newLines: 40,
        heading: "markdown section",
        lines: Array.from({ length: 40 }, (_, index) => ({
          kind: index === 20 ? ("add" as const) : ("context" as const),
          text: index === 20 ? "```ts" : `line ${index + 1}`,
        })),
      },
    ],
  };
  const selection = expectPresent(
    resolveDiffSelection(
      longHunkDiff,
      { hunk: 0, row: 20, side: "auto" },
      { hunk: 0, row: 20, side: "auto" },
      workingStatus,
    ),
  );
  // Only rows 18..22 (selected row 20 ± 2 context rows), never the whole 40-line hunk.
  expect(selection.contextRows).toHaveLength(5);
  const formatted = formatDiffAnnotation({
    view: longHunkDiff,
    repo: "portal",
    selection,
    feedback: "Close this code block.",
  });
  expect(formatted.summary).toBe(
    "portal · docs/old-guide.md → docs/guide.md · After, line 21",
  );
  expect(formatted.message).toContain(
    "Repo `portal` · `docs/old-guide.md` → `docs/guide.md` · After, line 21 · Uncommitted (HEAD → working tree, branch yuki/task-140)",
  );
  // Uses a 4-backtick fence because the selected line contains ```ts.
  expect(formatted.message).toContain("````diff");
  expect(formatted.message).toContain(">    21 + ```ts");
  expect(formatted.message).not.toContain("line 10");
  expect(formatted.message.endsWith("\n\nClose this code block.")).toBe(true);
});

test("baseline description distinguishes uncommitted branches, detached HEAD, and committed snapshots", () => {
  expect(describeDiffBaseline(workingStatus)).toBe(
    "Uncommitted (HEAD → working tree, branch yuki/task-140)",
  );
  expect(describeDiffBaseline({ ...workingStatus, branch: null })).toBe(
    "Uncommitted (HEAD → working tree)",
  );
  const committedSnapshot =
    "origin/main:5b3f1d09aa11:1234abcd9900:9f8e7d6c5544";
  const withComparison: WorkspaceStatusView = {
    ...workingStatus,
    comparison: {
      branches: ["origin/main"],
      target: "origin/main",
      custom: false,
      freshness: "cached",
      state: "ahead",
      targetOid: "5b3f1d09aa11",
      committed: {
        snapshot: committedSnapshot,
        changes: [],
        truncated: false,
      },
    },
  };
  expect(describeDiffBaseline(withComparison, committedSnapshot)).toBe(
    "Committed (base origin/main 1234abcd → yuki/task-140 9f8e7d6c)",
  );

  // Shared contract codec handles 64-char SHA-256 OIDs and rejects extra colons cleanly.
  const sha256Snapshot = formatComparisonSnapshot({
    target: "origin/main",
    oid: "a".repeat(64),
    base: `1234abcd${"b".repeat(56)}`,
    head: `9f8e7d6c${"c".repeat(56)}`,
  });
  expect(
    describeDiffBaseline(
      {
        ...workingStatus,
        comparison: {
          ...expectPresent(withComparison.comparison),
          committed: {
            snapshot: sha256Snapshot,
            changes: [],
            truncated: false,
          },
        },
      },
      sha256Snapshot,
    ),
  ).toBe("Committed (base origin/main 1234abcd → yuki/task-140 9f8e7d6c)");
  expect(
    describeDiffBaseline(withComparison, "bad:colon:1234567:89abcde:fedcba9"),
  ).toBe("Committed (base origin/main 5b3f1d09 → yuki/task-140)");
});

test("staleness check detects line edits, shifted line numbers, baseline changes, and diff load failures", () => {
  const selection = expectPresent(
    resolveDiffSelection(
      sampleDiff,
      { hunk: 0, row: 2, side: "auto" },
      { hunk: 0, row: 2, side: "auto" },
      workingStatus,
    ),
  );
  expect(
    isSelectionStale(selection, sampleDiff, workingStatus, undefined, false),
  ).toBe(false);
  // Failure reading updated diff -> stale
  expect(
    isSelectionStale(selection, sampleDiff, workingStatus, undefined, true),
  ).toBe(true);
  // Missing diff -> stale
  expect(
    isSelectionStale(selection, undefined, workingStatus, undefined, false),
  ).toBe(true);
  // Branch changed -> stale
  expect(
    isSelectionStale(
      selection,
      sampleDiff,
      { ...workingStatus, branch: "yuki/other" },
      undefined,
      false,
    ),
  ).toBe(true);
  // Line number shifted -> stale
  const shifted: WorkspaceDiffView = {
    ...sampleDiff,
    hunks: [
      {
        ...expectPresent(sampleDiff.hunks[0]),
        newStart: 20,
      },
    ],
  };
  expect(
    isSelectionStale(selection, shifted, workingStatus, undefined, false),
  ).toBe(true);
  // Unrelated change in hunk 1 leaves hunk 0 selection valid
  const hunk1Edited: WorkspaceDiffView = {
    ...sampleDiff,
    hunks: [
      expectPresent(sampleDiff.hunks[0]),
      {
        ...expectPresent(sampleDiff.hunks[1]),
        lines: [{ kind: "add", text: "  return edited();" }],
      },
    ],
  };
  expect(
    isSelectionStale(selection, hunk1Edited, workingStatus, undefined, false),
  ).toBe(false);
});

test("defaultAnchorInDiff picks the active stop's added line, or deleted line when pure deletion", () => {
  expect(defaultAnchorInDiff(sampleDiff, 0, false)).toEqual({
    hunk: 0,
    row: 2,
    side: "auto",
  });
  expect(defaultAnchorInDiff(sampleDiff, 0, true)).toEqual({
    hunk: 0,
    row: 2,
    side: "new",
  });
  const pureDelete: WorkspaceDiffView = {
    ...sampleDiff,
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 0,
        newLines: 0,
        heading: "",
        lines: [
          { kind: "del", text: "gone 1" },
          { kind: "del", text: "gone 2" },
        ],
      },
    ],
  };
  expect(defaultAnchorInDiff(pureDelete, 0, true)).toEqual({
    hunk: 0,
    row: 0,
    side: "old",
  });
});

test("task annotation access distinguishes archived, missing worker, backlog, closed, parent, offline, and busy states", () => {
  const baseTask = {
    id: "t1",
    status: "in_review" as const,
    archivedAt: null,
    executionConversationId: "exec-1",
    hasChildren: false,
    runsWithChildren: false,
  };
  const executor = { id: "ada", name: "Ada" };
  const idleMember = {
    agentId: "ada",
    status: "idle" as const,
    sessionId: "s1",
    lastSeq: 1,
  };

  expect(
    resolveTaskAnnotationAccess({
      task: baseTask,
      executor,
      conversationArchived: false,
      members: [idleMember],
      connected: true,
    }),
  ).toEqual({
    writable: true,
    taskId: "t1",
    conversationId: "exec-1",
    executorId: "ada",
    executorName: "Ada",
    workerBusy: false,
  });

  expect(
    resolveTaskAnnotationAccess({
      task: { ...baseTask, archivedAt: 100 },
      executor,
      conversationArchived: false,
      members: [idleMember],
      connected: true,
    }),
  ).toEqual({ writable: false, reason: "archived" });
  expect(annotationBlockedText("archived")).toContain("Unarchive");

  expect(
    resolveTaskAnnotationAccess({
      task: baseTask,
      executor: undefined,
      conversationArchived: false,
      members: [],
      connected: true,
    }),
  ).toEqual({ writable: false, reason: "no_worker" });
  expect(annotationBlockedText("no_worker")).toContain("no available executor");

  expect(
    resolveTaskAnnotationAccess({
      task: { ...baseTask, status: "backlog" },
      executor,
      conversationArchived: false,
      members: [idleMember],
      connected: true,
    }),
  ).toEqual({ writable: false, reason: "backlog" });

  expect(
    resolveTaskAnnotationAccess({
      task: { ...baseTask, status: "done" },
      executor,
      conversationArchived: false,
      members: [idleMember],
      connected: true,
    }),
  ).toEqual({ writable: false, reason: "closed" });

  expect(
    resolveTaskAnnotationAccess({
      task: { ...baseTask, hasChildren: true, runsWithChildren: false },
      executor,
      conversationArchived: false,
      members: [idleMember],
      connected: true,
    }),
  ).toEqual({ writable: false, reason: "parent" });

  expect(
    resolveTaskAnnotationAccess({
      task: baseTask,
      executor,
      conversationArchived: false,
      members: [{ ...idleMember, status: "working" }],
      connected: true,
    }),
  ).toMatchObject({ writable: true, workerBusy: true });

  expect(
    annotationSendErrorText(
      new WireError("server", "unavailable", { code: "task_unavailable" }),
    ),
  ).toContain("no available executor");
});

test("changed HEAD invalidates a working-tree comment even when its selected lines did not move", () => {
  const status = (head: string): WorkspaceStatusView => ({
    ...workingStatus,
    comparison: {
      branches: ["origin/main"],
      target: "origin/main",
      custom: false,
      freshness: "cached",
      state: "ahead",
      targetOid: "5b3f1d09aa11",
      committed: {
        snapshot: `origin/main:5b3f1d09aa11:1234abcd9900:${head}`,
        changes: [],
        truncated: false,
      },
    },
  });
  const point = { hunk: 0, row: 2, side: "auto" as const };
  const before = status("9f8e7d6c5544"),
    after = status("123456789abc");
  expect(describeDiffBaseline(before)).not.toBe(describeDiffBaseline(after));
  const selected = resolveDiffSelection(sampleDiff, point, point, before);
  if (!selected) {
    expect(selected).toBeDefined();
    return;
  }
  expect(isSelectionStale(selected, sampleDiff, after, undefined, false)).toBe(
    true,
  );
});
