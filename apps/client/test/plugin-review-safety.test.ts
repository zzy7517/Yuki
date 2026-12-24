import type {
  CodeReviewFinding,
  CodeReviewReport,
  DiffExplainReport,
  PluginActionView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  clearSelectedReviewFindings,
  diffContainsFindingLine,
  isReviewBaselineFresh,
  isReviewFindingSelected,
  toggleReviewFindingSelected,
} from "../src/pages/chat/workspace-review-bridge";
import {
  cachedExplainReport,
  cachedReviewReport,
  matchPluginSlash,
  rememberExplainReport,
  rememberReviewReport,
  type ClientHost,
} from "../src/services/plugin-triggers";

function fakeHost(
  origin: string,
  options: {
    ops?: readonly string[];
    actions?: readonly PluginActionView[];
  } = {},
): ClientHost {
  const ops = new Set(
    options.ops ?? ["plugins.invokeAction", "plugins.runSlash"],
  );
  const actions = options.actions ?? [];
  return {
    address: () => ({ origin }),
    can: (op: string) => ops.has(op),
    list: () => actions,
  } as unknown as ClientHost;
}

const sampleDiff: WorkspaceDiffView = {
  path: "src/index.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  plus: 3,
  minus: 1,
  hunks: [
    {
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 5,
      heading: "export function greet",
      lines: [
        { kind: "context", text: "export function greet(name: string) {" },
        { kind: "del", text: "  return name;" },
        { kind: "add", text: "  return `Hello ${name}`;" },
        { kind: "context", text: "}" },
        { kind: "add", text: "export function raw(x: any) {" },
        { kind: "add", text: "  return x;" },
      ],
    },
  ],
};

const sampleFinding: CodeReviewFinding = {
  id: "f-1",
  reportId: "r-a",
  filePath: "src/index.ts",
  lineStart: 4,
  lineEnd: 4,
  side: "new",
  severity: "high",
  category: "standards",
  title: "Explicit any",
  body: "Avoid explicit any.",
  status: "open",
  createdAt: 1,
};

test("diffContainsFindingLine matches valid new/old hunk lines and rejects shifted or binary diffs", () => {
  expect(
    diffContainsFindingLine(sampleDiff, { lineStart: 4, side: "new" }),
  ).toBe(true);
  expect(
    diffContainsFindingLine(sampleDiff, { lineStart: 2, side: "old" }),
  ).toBe(true);
  // Line 99 is outside every hunk
  expect(
    diffContainsFindingLine(sampleDiff, { lineStart: 99, side: "new" }),
  ).toBe(false);
  // Deleted line 2 does not exist on the "new" side
  expect(
    diffContainsFindingLine(
      { ...sampleDiff, binary: true },
      { lineStart: 4, side: "new" },
    ),
  ).toBe(false);
});

test("isReviewBaselineFresh rejects moved HEAD, changed baseRef, and missing files", () => {
  const freshStatus: WorkspaceStatusView = {
    path: "/tmp/wt",
    branch: "yuki/task-1",
    plus: 3,
    minus: 1,
    truncated: false,
    changes: [
      {
        path: "src/index.ts",
        from: null,
        change: "modified",
        staged: false,
        unstaged: true,
        plus: 3,
        minus: 1,
      },
    ],
    comparison: {
      branches: ["origin/main"],
      target: "origin/main",
      custom: false,
      freshness: "fetched",
      state: "ahead",
      ahead: 1,
      behind: 0,
      committed: {
        snapshot: "origin/main:1111aaaa:2222bbbb:3333cccc",
        truncated: false,
        changes: [
          {
            path: "src/index.ts",
            from: null,
            change: "modified",
            staged: false,
            unstaged: false,
            plus: 3,
            minus: 1,
          },
        ],
      },
    },
  };

  // Matching committed baseline passes and returns snapshot
  expect(
    isReviewBaselineFresh(
      { baseRef: "origin/main", headSha: "3333cccc" },
      freshStatus,
      [sampleFinding],
    ),
  ).toEqual({
    fresh: true,
    committedSnapshot: "origin/main:1111aaaa:2222bbbb:3333cccc",
  });

  // Moved HEAD commit is rejected
  expect(
    isReviewBaselineFresh(
      { baseRef: "origin/main", headSha: "4444dddd" },
      freshStatus,
      [sampleFinding],
    ).fresh,
  ).toBe(false);

  // Changed baseRef is rejected
  expect(
    isReviewBaselineFresh(
      { baseRef: "origin/release", headSha: "3333cccc" },
      freshStatus,
      [sampleFinding],
    ).fresh,
  ).toBe(false);

  // Working-tree review fails if file is no longer in working changes
  expect(
    isReviewBaselineFresh(
      { baseRef: "HEAD", headSha: "3333cccc+wt:123456" },
      { ...freshStatus, changes: [] },
      [sampleFinding],
    ).fresh,
  ).toBe(false);

  // Working-tree review without committed snapshot still passes when file is present
  expect(
    isReviewBaselineFresh(
      { baseRef: "HEAD", headSha: "3333cccc+wt:123456" },
      { ...freshStatus, comparison: undefined },
      [sampleFinding],
    ).fresh,
  ).toBe(true);
});

test("matchPluginSlash keeps direct-chat /review untouched while intercepting task-chat /review, /explain, and global /triage", () => {
  const actions: PluginActionView[] = [
    {
      id: "yuki.code-review:run",
      pluginId: "yuki.code-review",
      label: "Review",
      slots: ["diff.toolbar"],
      slash: "review",
      scopes: ["task", "workspace", "diff"],
    },
    {
      id: "yuki.diff-explain:run",
      pluginId: "yuki.diff-explain",
      label: "Explain",
      slots: ["changes.toolbar"],
      slash: "explain",
      scopes: ["task", "workspace", "diff"],
    },
    {
      id: "yuki.triage:run",
      pluginId: "yuki.triage",
      label: "Triage",
      slots: ["inbox.toolbar", "tasks.toolbar"],
      slash: "triage",
      scopes: ["inbox", "tasks"],
    },
  ];
  const host = fakeHost("http://127.0.0.1:4100", { actions });

  // Direct chat: /review and /explain are NOT hijacked; /triage works everywhere
  expect(
    matchPluginSlash(host, "/review", { isTaskChat: false }),
  ).toBeUndefined();
  expect(
    matchPluginSlash(host, "/explain", { isTaskChat: false }),
  ).toBeUndefined();
  expect(
    matchPluginSlash(host, "/triage", { isTaskChat: false })?.action.id,
  ).toBe("yuki.triage:run");

  // Task chat: all three plugin slashes match
  expect(
    matchPluginSlash(host, "/review", { isTaskChat: true })?.action.id,
  ).toBe("yuki.code-review:run");
  expect(
    matchPluginSlash(host, "/explain", { isTaskChat: true })?.action.id,
  ).toBe("yuki.diff-explain:run");
  expect(
    matchPluginSlash(host, "/triage", { isTaskChat: true })?.action.id,
  ).toBe("yuki.triage:run");

  // Legacy host without plugins.runSlash never intercepts
  const legacy = fakeHost("http://127.0.0.1:4100", { ops: [], actions });
  expect(
    matchPluginSlash(legacy, "/review", { isTaskChat: true }),
  ).toBeUndefined();
});

test("review/explain caches and checked finding selections are isolated per host and directory", () => {
  const hostA = fakeHost("http://host-a.local:4100");
  const hostB = fakeHost("http://host-b.local:4100");

  const reportA: CodeReviewReport = {
    id: "r-a",
    taskId: "task-1",
    directoryId: "dir-1",
    baseRef: "origin/main",
    headSha: "aaa111",
    reviewerLabel: "Reviewer A",
    reviewerModel: "codex",
    summary: "A",
    standardsUsed: [],
    createdAt: 1,
    updatedAt: 1,
    cached: false,
    findings: [sampleFinding],
  };
  const reportADir2: CodeReviewReport = {
    ...reportA,
    id: "r-a-2",
    directoryId: "dir-2",
    summary: "A dir 2",
  };
  rememberReviewReport(hostA, reportA);
  rememberReviewReport(hostA, reportADir2);

  expect(cachedReviewReport(hostA, "task-1", "dir-1")?.id).toBe("r-a");
  expect(cachedReviewReport(hostA, "task-1", "dir-2")?.id).toBe("r-a-2");
  expect(cachedReviewReport(hostB, "task-1", "dir-1")).toBeUndefined();

  const explainA: DiffExplainReport = {
    id: "e-a",
    taskId: "task-1",
    directoryId: "dir-1",
    baseRef: "origin/main",
    headSha: "aaa111",
    overview: "Overview",
    layers: [],
    viewedFiles: ["src/index.ts"],
    createdAt: 1,
    updatedAt: 1,
    cached: false,
  };
  rememberExplainReport(hostA, explainA);
  expect(cachedExplainReport(hostA, "task-1", "dir-1")?.overview).toBe(
    "Overview",
  );
  expect(cachedExplainReport(hostB, "task-1", "dir-1")).toBeUndefined();

  // Selection state is isolated per host
  clearSelectedReviewFindings(hostA);
  clearSelectedReviewFindings(hostB);
  toggleReviewFindingSelected(hostA, "f-1");
  expect(isReviewFindingSelected(hostA, "f-1")).toBe(true);
  expect(isReviewFindingSelected(hostB, "f-1")).toBe(false);
  clearSelectedReviewFindings(hostA);
  expect(isReviewFindingSelected(hostA, "f-1")).toBe(false);
});
