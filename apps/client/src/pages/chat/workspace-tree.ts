import type {
  WorkspaceChangeKind,
  WorkspaceChangeView,
  WorkspaceTarget,
} from "@yuki/client-contracts";

/*
 * What the workspace panel (the conversation page's side panel, in a task's chat) draws from:
 * a status's files folded into a tree, and the marks it gives each. Nothing here asks the host.
 */

/** Logical identity shared by the workspace panel, caches and central tabs. */
export function workspaceTargetKey(target: WorkspaceTarget): string {
  return JSON.stringify([
    target.taskId ?? "",
    target.conversationId ?? "",
    target.directoryId ?? "",
    target.projectId ?? "",
  ]);
}

export function changeStageKey(
  item: Pick<WorkspaceChangeView, "change" | "staged" | "unstaged">,
  committed: boolean,
):
  | "workspaceBranchChanges"
  | "workspaceNew"
  | "workspaceConflict"
  | "workspaceUnstaged"
  | "workspaceBoth"
  | "workspaceStaged" {
  if (committed) {
    return "workspaceBranchChanges";
  }
  if (item.change === "untracked") {
    return "workspaceNew";
  }
  if (item.change === "conflicted") {
    return "workspaceConflict";
  }
  if (!item.staged) {
    return "workspaceUnstaged";
  }
  return item.unstaged === true ? "workspaceBoth" : "workspaceStaged";
}

/** The letter of a change, as git's own short status writes it: drawn at the file's left. */
export function changeLetter(change: WorkspaceChangeKind): string {
  switch (change) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "?";
    case "conflicted":
      return "U";
    default:
      return "M";
  }
}

/**
 * The colour of that letter, as a status column is used to reading it: a file that arrived is
 * green, one that left is red, a rename blue, and a change or a conflict amber.
 */
export function changeTone(
  change: WorkspaceChangeKind,
): "green" | "red" | "blue" | "warning" {
  switch (change) {
    case "added":
    case "untracked":
      return "green";
    case "deleted":
      return "red";
    case "renamed":
      return "blue";
    default:
      return "warning";
  }
}

/** A folder in the tree. A file is one of the `WorkspaceChangeView`s the status listed. */
export interface FolderNode<T extends { path: string } = WorkspaceChangeView> {
  kind: "folder";
  /** The last part of its path: `auth` of `src/auth`. */
  name: string;
  /** Its path from the workspace's root: `src/auth`. */
  path: string;
  /** Folders first, then files; each in a person's reading order. */
  children: TreeNode<T>[];
  /** How many changed files it holds, at any depth. */
  count: number;
}

export type TreeNode<T extends { path: string } = WorkspaceChangeView> =
  | FolderNode<T>
  | T;

/**
 * Whether a node of the tree is one of its folders. A changed file has no mark of its own that
 * says it is one, so the folder is told by what it alone has: what it holds.
 */
export function isFolder<T extends { path: string }>(
  node: TreeNode<T>,
): node is FolderNode<T> {
  return "children" in node;
}

/** Shared case-insensitive collator so `treeOf` avoids allocating one per comparison. */
const pathCollator = new Intl.Collator(undefined, { sensitivity: "base" });

function siblingName<T extends { path: string }>(node: TreeNode<T>): string {
  if (isFolder(node)) {
    return node.name;
  }
  const path = node.path;
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") {
    end -= 1;
  }
  return path.slice(path.lastIndexOf("/", end - 1) + 1, end);
}

/**
 * The changed files as a tree: a folder for every directory a changed file is in, so a file
 * `src/auth/login.ts` is under `src`, under `auth`. Folders come before files and each is sorted
 * without regard to case, so the order is the same whatever the machine's locale is.
 */
export function treeOf<T extends { path: string }>(
  changes: readonly T[],
): TreeNode<T>[] {
  const root: FolderNode<T> = {
    kind: "folder",
    name: "",
    path: "",
    children: [],
    count: 0,
  };
  const folders = new Map<string, FolderNode<T>>([["", root]]);
  for (const change of changes) {
    const raw = change.path;
    const len = raw.length;
    if (len === 0) {
      continue;
    }
    let at = root;
    let folderPath = "";
    let hasSegment = false;
    let pos = 0;
    while (pos < len) {
      while (pos < len && raw[pos] === "/") {
        pos += 1;
      }
      if (pos >= len) {
        break;
      }
      const nextSlash = raw.indexOf("/", pos);
      if (nextSlash === -1) {
        hasSegment = true;
        break;
      }
      // Check whether any non-slash segment follows this slash; trailing slashes do not create a folder for the file name.
      let probe = nextSlash + 1;
      while (probe < len && raw[probe] === "/") {
        probe += 1;
      }
      if (probe >= len) {
        hasSegment = true;
        break;
      }
      hasSegment = true;
      const segment = raw.slice(pos, nextSlash);
      folderPath = folderPath === "" ? segment : `${folderPath}/${segment}`;
      let folder = folders.get(folderPath);
      if (folder === undefined) {
        folder = {
          kind: "folder",
          name: segment,
          path: folderPath,
          children: [],
          count: 0,
        };
        folders.set(folderPath, folder);
        at.children.push(folder);
      }
      at = folder;
      pos = probe;
    }
    if (!hasSegment) {
      continue;
    }
    at.children.push(change);
  }
  const finish = (node: FolderNode<T>): number => {
    if (node.children.length > 1) {
      node.children.sort(
        (a, b) =>
          // A folder before a file (so a folder, which `isFolder` says yes to, sorts lower).
          Number(isFolder(b)) - Number(isFolder(a)) ||
          pathCollator.compare(siblingName(a), siblingName(b)) ||
          pathCollator.compare(a.path, b.path),
      );
    }
    let count = 0;
    for (const child of node.children) {
      count += isFolder(child) ? finish(child) : 1;
    }
    node.count = count;
    return count;
  };
  finish(root);
  return root.children;
}

/** One flattened row of a visible file tree, ready for virtualized `<List>` rendering. */
export type VisibleTreeRow<T extends { path: string }> =
  | {
      kind: "folder";
      key: string;
      name: string;
      path: string;
      count: number;
      depth: number;
      open: boolean;
    }
  | {
      kind: "file";
      key: string;
      node: T;
      depth: number;
    };

/**
 * Flatten only expanded branches of `nodes` in display order. Collapsed folders are skipped in
 * O(1), keeping large repository trees fast to project and virtualize.
 */
export function flattenVisibleTree<T extends { path: string }>(
  nodes: readonly TreeNode<T>[],
  isExpanded: (path: string) => boolean,
): VisibleTreeRow<T>[] {
  const rows: VisibleTreeRow<T>[] = [];
  const walk = (branch: readonly TreeNode<T>[], depth: number): void => {
    for (const node of branch) {
      if (isFolder(node)) {
        const open = isExpanded(node.path);
        rows.push({
          kind: "folder",
          key: `d:${node.path}`,
          name: node.name,
          path: node.path,
          count: node.count,
          depth,
          open,
        });
        if (open) {
          walk(node.children, depth + 1);
        }
      } else {
        rows.push({
          kind: "file",
          key: `f:${node.path}`,
          node,
          depth,
        });
      }
    }
  };
  walk(nodes, 0);
  return rows;
}

/** A path's last part: `login.ts` of `src/auth/login.ts`. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The directory after the file name. A repo name leads when several checkouts are in scope. */
export function changeCaption(path: string, repo = ""): string {
  const slash = path.lastIndexOf("/");
  const dir = slash > 0 ? path.slice(0, slash) : "";
  if (!repo) {
    return dir;
  }
  return dir ? `${repo}/${dir}` : repo;
}

/** The path a row names. The repo leads when the scope has more than one checkout. */
export function changeFullPath(path: string, repo = ""): string {
  return repo ? `${repo}/${path}` : path;
}

export const changeCategories = ["code", "docs", "tests"] as const;
export type ChangeCategory = "all" | (typeof changeCategories)[number];
export type ChangeFilter = Readonly<{
  category: ChangeCategory;
  query: string;
}>;
export const allChanges: ChangeFilter = { category: "all", query: "" };
export type ChangeGroups<T> = Record<ChangeCategory, T[]>;

export function isFilteringChanges(filter: ChangeFilter): boolean {
  return filter.category !== "all" || filter.query.trim() !== "";
}

/** Use the current Git path, never the repository label or a rename's old path. */
export function changeCategory(path: string): Exclude<ChangeCategory, "all"> {
  const normalized = path.replaceAll("\\", "/");
  const name = baseName(normalized);
  // A fixture belongs to its test directory. Elsewhere, a test plan is still a document.
  if (
    /(?:^|\/)(?:tests?|specs?|__tests__|__snapshots__|__mocks__|testdata|e2e|cypress)\//iu.test(
      normalized,
    )
  ) {
    return "tests";
  }
  if (
    /\.(?:md|mdx|markdown|rst|adoc|asciidoc|txt|pdf|docx?)$/iu.test(name) ||
    /^(?:readme|changelog|contributing|license|authors|notice|copying)$/iu.test(
      name,
    )
  ) {
    return "docs";
  }
  if (
    /(?:^|[._-])(?:tests?|spec|e2e)\.|^test_|\.snap$/iu.test(name) ||
    /(?:Tests?|Spec)\.(?:java|kt|scala|swift|cs)$/u.test(name)
  ) {
    return "tests";
  }
  return /(?:^|\/)(?:docs?|documentation)\//iu.test(normalized)
    ? "docs"
    : "code";
}

/** Keep Git order and count each match once within its checkout and comparison group. */
export function groupChanges<T extends { path: string; gitPath?: string }>(
  changes: readonly T[],
  query: string,
  repo = "",
): ChangeGroups<T> {
  const words = query.trim().toLowerCase();
  const groups: ChangeGroups<T> = { all: [], code: [], docs: [], tests: [] };
  for (const change of changes) {
    if (
      words &&
      !changeFullPath(change.path, repo).toLowerCase().includes(words)
    ) {
      continue;
    }
    groups.all.push(change);
    groups[changeCategory(change.gitPath ?? change.path)].push(change);
  }
  return groups;
}

/** The lines added and taken away of one change, as a row shows them; `-` where git counts none. */
export function countsOf(change: { plus: number; minus: number }): {
  plus: string;
  minus: string;
} {
  return {
    plus: change.plus < 0 ? "-" : String(change.plus),
    minus: change.minus < 0 ? "-" : String(change.minus),
  };
}

/** The files of a tree walk (shallow ones first) that match `query`, in the walk's own order. */
export function filterFiles(files: readonly string[], query: string): string[] {
  const words = query.trim().toLowerCase();
  if (words === "") {
    return [...files];
  }
  return files.filter((one) => one.toLowerCase().includes(words));
}
