import type {
  CodeReviewFinding,
  CodeReviewReport,
  PluginActionView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { test as asyncTest } from "./async-test";
import { changeRows, fileKeyOf } from "../src/pages/chat/workspace-change-rows";
import {
  createPullReview,
  pullReviewFiles,
  startPullReview,
} from "../src/pages/chat/workspace-pr-review";
import { groupChanges } from "../src/pages/chat/workspace-tree";
import {
  startChangesReview,
  type ChangesReview,
} from "../src/pages/chat/workspace-review-guide";
import {
  cachedReviewReport,
  clearSelectedReviewFindings,
  diffContainsFindingLine,
  isReviewBaselineFresh,
  isReviewFindingSelected,
  matchPluginSlash,
  rememberReviewReport,
  toggleReviewFindingSelected,
  type ClientHost,
} from "../src/plugins";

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

test("PR paths include the repository for search but use the Git path for categories", () => {
  const { items } = pullReviewFiles({
    id: "snapshot",
    sources: [
      "https://github.com/tests/api/pull/12",
      "https://gitlab.com/team/docs/web/-/merge_requests/14",
    ].map((url) => ({
      url,
      baseSha: "base",
      headSha: "head",
      truncated: false,
      diffs: [sampleDiff, { ...sampleDiff, path: "README.md" }],
    })),
  });
  const groups = groupChanges(items, "");
  expect(groups.code.map((item) => item.path)).toEqual([
    "tests/api#12/src/index.ts",
    "team/docs/web!14/src/index.ts",
  ]);
  expect(groups.docs).toHaveLength(2);
  expect(groupChanges(items, "tests/api").code).toHaveLength(1);
});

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

test("a review shows each visible finding once, even without a matching diff line", () => {
  const binary = { ...sampleDiff, path: "icon.png", binary: true, hunks: [] };
  const files = [sampleDiff, binary];
  const rows = changeRows({
    items: files.map((file) => ({ ...file, staged: false })),
    diffs: new Map(files.map((file) => [fileKeyOf(file), file])),
    findings: [
      sampleFinding,
      { ...sampleFinding, id: "outside", lineStart: 99, lineEnd: 99 },
      { ...sampleFinding, id: "dismissed", status: "dismissed" },
      { ...sampleFinding, id: "binary", filePath: binary.path },
    ],
    errors: undefined,
    stopped: false,
    collapsed: new Set(),
    expandedFolds: new Set(),
    folded: true,
    split: true,
    committed: false,
    truncated: false,
  });
  expect(
    rows.flatMap((row) =>
      row.kind === "review-finding" ? [[row.finding.id, row.fileLevel]] : [],
    ),
  ).toEqual([
    ["outside", true],
    ["f-1", false],
    ["binary", true],
  ]);
});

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

  // The merge base can move without changing HEAD or the target name.
  expect(
    isReviewBaselineFresh(
      { baseRef: "origin/main", headSha: "3333cccc+base:77777777" },
      freshStatus,
      [sampleFinding],
    ).fresh,
  ).toBe(false);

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

test("matchPluginSlash keeps direct-chat /review untouched, intercepts task-chat /review and global plugin slashes, and ignores retired diff-explain/triage actions", () => {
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
      id: "acme.custom:ping",
      pluginId: "acme.custom",
      label: "Ping",
      slots: ["inbox.toolbar", "tasks.toolbar"],
      slash: "ping",
      scopes: ["inbox", "tasks"],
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

  // Direct chat: /review is NOT hijacked; global custom slash works everywhere
  expect(
    matchPluginSlash(host, "/review", { isTaskChat: false }),
  ).toBeUndefined();
  expect(
    matchPluginSlash(host, "/ping", { isTaskChat: false })?.action.id,
  ).toBe("acme.custom:ping");

  // Task chat: /review and global custom slash match; retired plugins never match
  expect(
    matchPluginSlash(host, "/review", { isTaskChat: true })?.action.id,
  ).toBe("yuki.code-review:run");
  expect(matchPluginSlash(host, "/ping", { isTaskChat: true })?.action.id).toBe(
    "acme.custom:ping",
  );
  expect(
    matchPluginSlash(host, "/explain", { isTaskChat: true }),
  ).toBeUndefined();
  expect(
    matchPluginSlash(host, "/triage", { isTaskChat: false }),
  ).toBeUndefined();
  expect(
    matchPluginSlash(host, "/triage", { isTaskChat: true }),
  ).toBeUndefined();

  // Legacy host without plugins.runSlash never intercepts
  const legacy = fakeHost("http://127.0.0.1:4100", { ops: [], actions });
  expect(
    matchPluginSlash(legacy, "/review", { isTaskChat: true }),
  ).toBeUndefined();
});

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

function linkedReviewHost() {
  return fakeHost("http://a.invalid", {
    ops: [
      "plugins.invokeAction",
      "codeReview.pullRequests",
      "codeReview.reviewPullRequests",
    ],
    actions: [
      {
        id: "yuki.code-review:run",
        pluginId: "yuki.code-review",
        label: "Review",
        slots: ["changes.toolbar"],
      },
    ],
  });
}

const linkedTarget = {
  taskId: reportA.taskId,
  directoryId: reportA.directoryId,
};
const linkedReport = {
  report: { ...reportA, headSha: "version", baseRef: "linked-pr:example" },
};

asyncTest(
  "a failed second step keeps the last reviewed PR and its progress until a link is removed",
  async () => {
    const url = "https://github.com/team/api/pull/17";
    const selection = createPullReview([url]);
    const session = signal<ChangesReview>({ phase: "pending" });
    let version = "version";
    let failure: WireError | undefined = undefined;
    let visibleDuringReview: string | undefined = undefined;
    const host = Object.assign(linkedReviewHost(), {
      call: async (_target: string, action: string) => {
        if (action === "pullRequests") {
          return { id: version, sources: [{ url, diffs: [sampleDiff] }] };
        }
        visibleDuringReview = selection.snapshot()?.id;
        if (failure) {
          throw failure;
        }
        return linkedReport;
      },
    });
    const refresh = async () =>
      startPullReview(host, linkedTarget, selection, session, () => true);
    await refresh();
    const state = session();
    if (state.phase !== "ready") {
      throw new Error("Expected an initial PR review");
    }
    const read = { ...state, read: new Set([sampleDiff.path]) };
    session.set(read);
    version = "new-commit";
    failure = new WireError("timeout", "Timed out");
    await refresh();
    expect(visibleDuringReview).toBe("version");
    expect(session()).toBe(read);
    expect(selection.snapshot()?.id).toBe("version");
    version = "version";
    failure = new WireError("server", "Expired", { code: "stale_comparison" });
    await refresh();
    expect(session()).toBe(read);
    expect(selection.snapshot()?.id).toBe("version");
    failure = new WireError("server", "Removed", { code: "pr_unlinked" });
    await refresh();
    expect(session().phase).toBe("failed");
    expect(selection.snapshot()).toBeUndefined();
  },
);

asyncTest(
  "linked PR review waits for every batch of a full selection before starting the separate review",
  async () => {
    const urls = Array.from(
      { length: 32 },
      (_, i) => `https://github.com/team/api/pull/${i + 1}`,
    );
    const selection = createPullReview(urls);
    const session = signal<ChangesReview>({ phase: "pending" });
    const timeouts: number[] = [];
    const host = Object.assign(linkedReviewHost(), {
      call: async (
        _target: string,
        action: string,
        _args: unknown,
        options: { timeoutMs: number },
      ) => {
        timeouts.push(options.timeoutMs);
        return action === "pullRequests"
          ? {
              id: "version",
              sources: urls.map((url) => ({
                url,
                diffs: [sampleDiff],
                truncated: false,
              })),
            }
          : linkedReport;
      },
    });
    await startPullReview(host, linkedTarget, selection, session, () => true);
    expect(session().phase).toBe("ready");
    // Eleven batches can each take the full SSH request timeout.
    expect(timeouts[0]).toBeGreaterThan(11 * 35_000);
    expect(timeouts[1]).toBe(120_000);
  },
);

asyncTest(
  "linked PR review can retry after a host switch at either request, without publishing late data",
  async () => {
    const url = "https://github.com/team/api/pull/17";
    for (const interrupted of ["pullRequests", "reviewPullRequests"]) {
      const original = { origin: "http://a.invalid" };
      const address = signal(original);
      const selection = createPullReview([url]);
      const session = signal<ChangesReview>({ phase: "pending" });
      let switched = false;
      const host = Object.assign(linkedReviewHost(), {
        address,
        call: async (_target: string, action: string) => {
          if (action === interrupted && !switched) {
            switched = true;
            address.set({ origin: "http://b.invalid" });
          }
          return action === "pullRequests"
            ? {
                id: "version",
                sources: [{ url, diffs: [sampleDiff], truncated: false }],
              }
            : linkedReport;
        },
      });
      const run = async () =>
        startPullReview(host, linkedTarget, selection, session, () => true);
      await run();
      expect(switched).toBe(true);
      expect(session().phase).toBe("failed");
      if (interrupted === "pullRequests") {
        expect(selection.snapshot()).toBeUndefined();
      }
      address.set(original);
      await run();
      expect(session().phase).toBe("ready");
    }
  },
);

asyncTest(
  "late guide replies are discarded and interrupted reviews can retry",
  async () => {
    for (const change of ["disabled", "closed", "wrong directory", "stale"]) {
      const actions: PluginActionView[] = [
        {
          id: "yuki.code-review:run",
          pluginId: "yuki.code-review",
          label: "Review",
          slots: ["changes.toolbar"],
        },
      ];
      const host = Object.assign(
        fakeHost("http://guide.invalid", { actions }),
        {
          call: async () => ({
            ok: true,
            kind: "diff_annotations",
            data: { ...reportA, headSha: "HEAD+wt:abc" },
          }),
        },
      );
      const session = signal<ChangesReview>({ phase: "pending" });
      let open = true;
      const result = startChangesReview(
        host,
        session,
        {
          taskId: reportA.taskId,
          directoryId:
            change === "wrong directory" ? "dir-2" : reportA.directoryId,
        },
        {
          path: "/tmp/wt",
          branch: "topic",
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        },
        undefined,
        () => open,
      );
      expect(session().phase).toBe("running");
      if (change === "disabled") {
        actions.pop();
      } else if (change === "closed") {
        open = false;
      } else if (change === "stale") {
        session.set({ phase: "stale" });
      }
      await result;
      expect(cachedReviewReport(host, reportA.taskId)).toBeUndefined();
      if (open) {
        expect(session().phase).toBe(change === "stale" ? "stale" : "failed");
      }
    }
  },
);

test("review caches and checked finding selections are isolated per host and directory", () => {
  const hostA = fakeHost("http://host-a.local:4100");
  const hostB = fakeHost("http://host-b.local:4100");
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

  // Selection state is isolated per host
  clearSelectedReviewFindings(hostA);
  clearSelectedReviewFindings(hostB);
  toggleReviewFindingSelected(hostA, "f-1");
  expect(isReviewFindingSelected(hostA, "f-1")).toBe(true);
  expect(isReviewFindingSelected(hostB, "f-1")).toBe(false);
  clearSelectedReviewFindings(hostA);
  expect(isReviewFindingSelected(hostA, "f-1")).toBe(false);
});
