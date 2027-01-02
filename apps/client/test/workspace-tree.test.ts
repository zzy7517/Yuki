import type {
  BoardTaskDetail,
  WorkspaceChangeView,
  WorkspaceDiffHunk,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { expect, test } from "nsh/test";
import { hunkHeading, rowsOfHunk } from "../src/pages/chat/workspace-diff";
import { changeRows, fileKeyOf } from "../src/pages/chat/workspace-change-rows";
import { workspaceRequests } from "../src/pages/chat/workspace-requests";
import { workspaceIconSource } from "../src/pages/chat/workspace-icons";
import {
  branchWords,
  commitFailure,
  commitShown,
  notGit,
  opensOnDiff,
  workspaceOf,
} from "../src/pages/chat/workspace-policy";
import {
  baseName,
  changeCaption,
  changeCategory,
  changeFullPath,
  changeLetter,
  changeStageKey,
  changeTone,
  countsOf,
  filterFiles,
  flattenVisibleTree,
  type FolderNode,
  groupChanges,
  isFolder,
  treeOf,
  type TreeNode,
} from "../src/pages/chat/workspace-tree";

// What the workspace panel works out on the device: the marks it gives a change, the tree it
// folds the changed files into, the line numbers of a diff, and whether a task has a workspace
// to read at all. How the panel looks is in `task-workspace.test.tsx`.

const change = (
  path: string,
  over: Partial<WorkspaceChangeView> = {},
): WorkspaceChangeView => ({
  path,
  from: null,
  change: "modified",
  staged: false,
  plus: 1,
  minus: 0,
  ...over,
});

const folder = (node: unknown): FolderNode => node as FolderNode;

/** What each node of one level is called: a folder by its name, a file by its path. */
const names = (nodes: readonly TreeNode[]): string[] =>
  nodes.map((one) => (isFolder(one) ? one.name : one.path));

test("change categories use whole path segments and common test and document names", () => {
  for (const path of [
    "apps/client/test/fixtures/view.tsx",
    String.raw`TESTS\data\README.md`,
    "lib/__tests__/setup.ts",
    "src/button.spec.tsx",
    "docs/example.test.js",
    "math/sum_test.go",
    "test_login.py",
    "LoginTests.swift",
    "login_spec.rb",
    "e2e/checkout.ts",
  ]) {
    expect(changeCategory(path)).toBe("tests");
  }
  for (const path of [
    "packages/a/docs/diagram.png",
    String.raw`doc\guide.html`,
    "README",
    "CHANGELOG.md",
    "docs/spec.md",
    "docs/test_plan.md",
    "api.test.mdx",
    "guide.MDX",
    "api.rst",
  ]) {
    expect(changeCategory(path)).toBe("docs");
  }
  for (const path of [
    "src/contest.ts",
    "docsify/config.ts",
    "latest.go",
    "src/license.ts",
    "src/readme.js",
    "package.json",
  ]) {
    expect(changeCategory(path)).toBe("code");
  }
});

test("category counts preserve Git order and use the new path while search includes the repository name", () => {
  const renamed = change("src/ui.ts", {
    from: "docs/ui.md",
    change: "renamed",
  });
  const files = [
    change("ui.md"),
    renamed,
    change("src/ui.test.ts"),
    change("src/other.ts"),
  ];
  const groups = groupChanges(files, " UI ", "tests");
  expect(groups.all).toEqual(files.slice(0, 3));
  expect(groups.code).toEqual([renamed]);
  expect(groups.docs).toEqual([files[0]]);
  expect(groups.tests).toEqual([files[2]]);
  expect(groupChanges(files, "TESTS/src", "tests").code).toEqual([
    renamed,
    files[3],
  ]);
});

test("file tree icons match names before compound and simple extensions", () => {
  const file = (path: string) => workspaceIconSource("file", path);
  const dir = (path: string) => workspaceIconSource("folder", path);
  expect(file(String.raw`apps\client\package.json`)).toBe(file("package.json"));
  expect(file("package.json")).not.toBe(file("config.json"));
  expect(file("src/main.test.ts")).toBe(file("main.spec.ts"));
  expect(file("main.test.ts")).not.toBe(file("main.ts"));
  expect(file("guide.MD")).toBe(file("README.md"));
  expect(file("guide.MD")).not.toBe(file("main.ts"));
  expect(dir("project/docs")).toBe(dir("docs"));
  expect(dir("docs")).not.toBe(dir(".github"));
  expect(dir("docs")).not.toBe(file("docs"));
});

test("unknown entries including object property names get the default icon for their kind", () => {
  for (const kind of ["folder", "file"] as const) {
    const fallback = workspaceIconSource(kind, "unrecognized");
    expect(fallback.startsWith("data:image/svg+xml")).toBe(true);
    for (const path of ["constructor", "__proto__", "entry.constructor"]) {
      expect(workspaceIconSource(kind, path)).toBe(fallback);
    }
  }
});

test("a change has git's own letter and a colour of its own", () => {
  const kinds = [
    "modified",
    "added",
    "deleted",
    "renamed",
    "untracked",
    "conflicted",
  ] as const;
  expect(kinds.map(changeLetter)).toEqual(["M", "A", "D", "R", "?", "U"]);
  // What arrived is green, what left is red, a rename blue, the rest amber.
  expect(kinds.map(changeTone)).toEqual([
    "warning",
    "green",
    "red",
    "blue",
    "green",
    "warning",
  ]);
});

test("the changed files are folded into the folders they are in, folders first", () => {
  const tree = treeOf([
    change("README.md"),
    change("src/auth/login.ts"),
    change("src/util.ts"),
    change("src/auth/session.ts"),
  ]);
  expect(names(tree)).toEqual(["src", "README.md"]);
  const src = folder(tree[0]);
  expect(src.count).toBe(3);
  expect(src.path).toBe("src");
  expect(names(src.children)).toEqual(["auth", "src/util.ts"]);
  const auth = folder(src.children[0]);
  expect(auth.count).toBe(2);
  expect(names(auth.children)).toEqual([
    "src/auth/login.ts",
    "src/auth/session.ts",
  ]);
  // Nothing changed is no tree.
  expect(treeOf([])).toEqual([]);
});

test("the files of one folder are in the same order whatever the machine's locale", () => {
  const tree = treeOf([
    change("zeta.ts"),
    change("Alpha.ts"),
    change("beta.ts"),
  ]);
  expect(names(tree)).toEqual(["Alpha.ts", "beta.ts", "zeta.ts"]);
});

test("trailing-slash entries (untracked dirs/submodules) sort alphabetically alongside sibling files", () => {
  const nested = treeOf([
    change("src/z/"),
    change("src/a/"),
    change("src/m.ts"),
  ]);
  expect(names(nested)).toEqual(["src"]);
  expect(names(folder(nested[0]).children)).toEqual([
    "src/a/",
    "src/m.ts",
    "src/z/",
  ]);

  const topLevel = treeOf([change("z/"), change("a.ts"), change("a/")]);
  expect(names(topLevel)).toEqual(["a/", "a.ts", "z/"]);

  const tieBreak = treeOf([change("src/a/"), change("src/a")]);
  expect(names(folder(tieBreak[0]).children)).toEqual(["src/a", "src/a/"]);
});

test("flattenVisibleTree skips collapsed subtrees and emits stable depth-ordered rows", () => {
  const tree = treeOf([
    change("README.md"),
    change("src/auth/login.ts"),
    change("src/auth/session.ts"),
    change("src/util.ts"),
  ]);
  const collapsed = flattenVisibleTree(tree, () => false);
  expect(collapsed.map((row) => [row.key, row.depth])).toEqual([
    ["d:src", 0],
    ["f:README.md", 0],
  ]);

  const partial = flattenVisibleTree(tree, (path) => path === "src");
  expect(partial.map((row) => [row.key, row.depth])).toEqual([
    ["d:src", 0],
    ["d:src/auth", 1],
    ["f:src/util.ts", 1],
    ["f:README.md", 0],
  ]);

  const expanded = flattenVisibleTree(tree, () => true);
  expect(expanded.map((row) => [row.key, row.depth])).toEqual([
    ["d:src", 0],
    ["d:src/auth", 1],
    ["f:src/auth/login.ts", 2],
    ["f:src/auth/session.ts", 2],
    ["f:src/util.ts", 1],
    ["f:README.md", 0],
  ]);
});

test("a name is a path's last part, and a count git did not make is a dash", () => {
  expect(baseName("src/lib/c.ts")).toBe("c.ts");
  expect(baseName("c.ts")).toBe("c.ts");
  expect(countsOf({ plus: -1, minus: -1 })).toEqual({ plus: "-", minus: "-" });
  expect(countsOf({ plus: 12, minus: 3 })).toEqual({ plus: "12", minus: "3" });
});

test("the files are narrowed by what was typed, either way round in case", () => {
  const files = ["README.md", "src/Login.ts", "src/util.ts"];
  expect(filterFiles(files, "")).toEqual(files);
  expect(filterFiles(files, "  ")).toEqual(files);
  expect(filterFiles(files, "login")).toEqual(["src/Login.ts"]);
  expect(filterFiles(files, "SRC/")).toEqual(["src/Login.ts", "src/util.ts"]);
  expect(filterFiles(files, "nope")).toEqual([]);
});

test("a hunk's rows are numbered as they are in the old and the new file", () => {
  const hunk: WorkspaceDiffHunk = {
    oldStart: 10,
    oldLines: 4,
    newStart: 10,
    newLines: 5,
    heading: "the first lines",
    lines: [
      { kind: "context", text: "keep" },
      { kind: "del", text: "old" },
      { kind: "add", text: "new a" },
      { kind: "add", text: "new b" },
      { kind: "context", text: "keep too" },
    ],
  };
  expect(rowsOfHunk(hunk)).toEqual([
    { old: 10, new: 10, sign: "", text: "keep" },
    { old: 11, new: null, sign: "-", text: "old" },
    { old: null, new: 11, sign: "+", text: "new a" },
    { old: null, new: 12, sign: "+", text: "new b" },
    { old: 12, new: 13, sign: "", text: "keep too" },
  ]);
  expect(hunkHeading(hunk)).toBe("@@ -10,4 +10,5 @@ the first lines");
});

test("a hunk of a file that just arrived numbers its rows from the first", () => {
  const rows = rowsOfHunk({
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: 2,
    heading: "",
    lines: [
      { kind: "add", text: "one" },
      { kind: "add", text: "two" },
    ],
  });
  expect(rows.map((one) => one.new)).toEqual([1, 2]);
  expect(rows.every((one) => one.old === null)).toBe(true);
});

test("a task has a workspace to read once a run made its worktree", () => {
  const place = (mode: "worktree" | "local", path: string | null) => ({
    mode,
    base: null,
    path,
    branch: null,
  });
  const at = (
    mode: "worktree" | "local",
    path: string | null,
    projectId: string | null = "p1",
  ): Pick<BoardTaskDetail, "projectId" | "workspace" | "workspaces"> => ({
    projectId,
    workspace: place(mode, path),
    // A note is in no project, so in none of their workspaces.
    workspaces: projectId === null ? [] : [{ projectId, ...place(mode, path) }],
  });
  // A worktree that a run has made.
  expect(workspaceOf(at("worktree", "/w/task-2"))).toEqual({ projectId: "p1" });
  // Not yet: the task has not started, or the cleanup took the worktree away.
  expect(workspaceOf(at("worktree", null))).toBeUndefined();
  // In `local` there is no worktree: the project's directory is the workspace.
  expect(workspaceOf(at("local", null))).toEqual({ projectId: "p1" });
  // A task with no project (a note) has none.
  expect(workspaceOf(at("local", null, null))).toBeUndefined();
  // A host older than `workspaces` tells of the one there is.
  const single = at("worktree", "/w/task-2");
  expect(workspaceOf({ ...single, workspaces: undefined })).toEqual({
    projectId: "p1",
  });
  expect(
    workspaceOf({ ...at("worktree", null), workspaces: undefined }),
  ).toBeUndefined();
});

test("a task that works in several projects reads the first worktree a run made", () => {
  const one = (projectId: string, path: string | null) => ({
    projectId,
    mode: "worktree" as const,
    base: null,
    path,
    branch: null,
  });
  const task = {
    projectId: "p1",
    workspace: one("p1", null),
    workspaces: [one("p1", null), one("p2", "/w/task-3-p2")],
  };
  expect(workspaceOf(task)).toEqual({ projectId: "p2" });
  // A host older than `workspaces` is read as the one workspace.
  expect(workspaceOf({ ...task, workspaces: undefined })).toBeUndefined();
});

// What follows from what the host says of a workspace (`workspace-policy.ts`).

const changed: WorkspaceChangeView = {
  path: "a.ts",
  from: null,
  change: "modified",
  staged: false,
  plus: 1,
  minus: 0,
};
const statusOf = (
  over: Partial<WorkspaceStatusView> = {},
): WorkspaceStatusView =>
  ({
    isGit: true,
    branch: "main",
    path: "/w",
    changes: [],
    plus: 0,
    minus: 0,
    truncated: false,
    ...over,
  }) as WorkspaceStatusView;

test("a change row names the file, and the repo when two checkouts share a path", () => {
  expect(changeCaption("rest/routers/abgroup_route.go")).toBe("rest/routers");
  expect(changeFullPath("rest/routers/abgroup_route.go")).toBe(
    "rest/routers/abgroup_route.go",
  );
  expect(changeCaption("src/login.ts", "api")).toBe("api/src");
  expect(changeCaption("README.md", "api")).toBe("api");
  expect(changeFullPath("src/login.ts", "web")).toBe("web/src/login.ts");
  expect(changeFullPath("src/login.ts", "api")).not.toBe(
    changeFullPath("src/login.ts", "web"),
  );
});

test("a plain folder is told by its status, and a host that says nothing of it is taken at that", () => {
  expect(notGit(undefined)).toBe(false);
  expect(notGit(statusOf())).toBe(false);
  expect(notGit(statusOf({ isGit: false, branch: null }))).toBe(true);
  // A host older than `isGit` answers without it.
  const { isGit: _unsaid, ...older } = statusOf();
  expect(notGit(older as WorkspaceStatusView)).toBe(false);
});

test("where the branch is named: the branch, or that there is no repository, or that it has no name", () => {
  expect(branchWords(undefined)).toBe("");
  expect(branchWords(statusOf())).toBe("main");
  expect(branchWords(statusOf({ isGit: false, branch: null }))).toBe(
    "Not a Git repository",
  );
  // A detached HEAD.
  expect(branchWords(statusOf({ branch: null }))).toBe("Unknown");
});

test("a file opens on its diff only where git lists it as changed", () => {
  const listed = statusOf({ changes: [changed] });
  expect(opensOnDiff(listed, "a.ts")).toBe(true);
  expect(opensOnDiff(listed, "b.ts")).toBe(false);
  expect(opensOnDiff(statusOf(), "a.ts")).toBe(false);
  // Were a plain folder's status to list anything, it would still open on its words.
  expect(
    opensOnDiff(statusOf({ isGit: false, changes: [changed] }), "a.ts"),
  ).toBe(false);
});

test("the commit is offered where there is a repository with something in it to commit", () => {
  const dirty = statusOf({ changes: [changed] });
  expect(commitShown(undefined)).toBe(false);
  expect(commitShown(statusOf())).toBe(false);
  expect(commitShown(dirty)).toBe(true);
  expect(commitShown({ ...dirty, isGit: false })).toBe(false);
});

test("why a commit was not made: the host's own reason in the panel's words, else what went wrong", () => {
  const refused = (code: string) =>
    new WireError("server", "git would not", { code });
  expect(commitFailure(refused("nothing_to_commit"))).toBe(
    "The commit was not made. There is nothing to commit in the workspace",
  );
  expect(commitFailure(refused("git_identity_missing"))).toBe(
    "The commit was not made. Git has no author on that machine, so set user.name and user.email there",
  );
  expect(commitFailure(refused("not_a_repository"))).toBe(
    "The commit was not made. The workspace is not a Git repository",
  );
  expect(commitFailure(new Error("the host is busy"))).toContain(
    "the host is busy",
  );
});

test("file stage gives committed and special changes priority over staging flags", () => {
  const both = change("main.ts", { staged: true, unstaged: true });
  expect(changeStageKey(both, true)).toBe("workspaceBranchChanges");
  expect(changeStageKey({ ...both, change: "untracked" }, false)).toBe(
    "workspaceNew",
  );
  expect(changeStageKey({ ...both, change: "conflicted" }, false)).toBe(
    "workspaceConflict",
  );
  expect(changeStageKey(both, false)).toBe("workspaceBoth");
  expect(changeStageKey({ ...both, unstaged: false }, false)).toBe(
    "workspaceStaged",
  );
  expect(changeStageKey({ ...both, staged: false }, false)).toBe(
    "workspaceUnstaged",
  );
});

test("a later workspace read supersedes only its own result until the panel closes", () => {
  const { status, opened, tree, invalidateAll } = workspaceRequests();
  const statusRead = status.begin();
  const fileRead = opened.begin();
  const treeRead = tree.begin();
  opened.begin();
  expect(opened.isCurrent(fileRead)).toBe(false);
  expect(status.isCurrent(statusRead)).toBe(true);
  expect(tree.isCurrent(treeRead)).toBe(true);
  expect(opened.isCurrent(undefined)).toBe(false);
  const currentFile = opened.current();
  invalidateAll();
  expect(opened.isCurrent(currentFile)).toBe(false);
  expect(status.isCurrent(statusRead)).toBe(false);
  expect(tree.isCurrent(treeRead)).toBe(false);
});

test("layers claim each file once, keep unclassified files and honor per-file folds", () => {
  const first = change("a.ts"),
    second = change("b.ts");
  const key = fileKeyOf(second);
  const hunk: WorkspaceDiffHunk = {
    oldStart: 1,
    oldLines: 6,
    newStart: 1,
    newLines: 6,
    heading: "",
    lines: Array.from({ length: 6 }, () => ({
      kind: "context",
      text: "unchanged",
    })),
  };
  const input: Parameters<typeof changeRows>[0] = {
    items: [first, second],
    collapsed: new Set([fileKeyOf(first)]),
    errors: new Map(),
    diffs: new Map([
      [key, { ...second, binary: false, truncated: false, hunks: [hunk] }],
    ]),
    folded: true,
    expandedFolds: new Set(),
    split: false,
    stopped: false,
    committed: false,
    truncated: true,
  };
  const rows = changeRows(input);
  expect(rows.map((row) => row.kind)).toEqual([
    "file-header",
    "file-spacer",
    "file-header",
    "diff-heading",
    "diff-fold",
    "truncated",
  ]);
  const fold = rows.find((row) => row.kind === "diff-fold");
  if (!fold) {
    throw new Error("missing fold");
  }
  expect(fold.hidden).toBe(6);
  const expanded = changeRows({
    ...input,
    expandedFolds: new Set([fold.foldKey]),
  });
  expect(expanded.filter((row) => row.kind === "diff-pair").length).toBe(6);
});
