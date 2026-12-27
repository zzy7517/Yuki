import type {
  WorkspaceChangeView,
  WorkspaceDiffView,
} from "@yuki/client-contracts";
import { uiText } from "../../i18n";
import { diffDrawingOf, type DiffPair } from "./workspace-diff-model";

export function fileKeyOf(
  item: Pick<WorkspaceChangeView, "path" | "from">,
): string {
  return JSON.stringify([item.path, item.from]);
}

export type WaterfallRow =
  | {
      key: string;
      kind: "file-header";
      fileKey: string;
      item: WorkspaceChangeView;
      collapsed: boolean;
    }
  | {
      key: string;
      kind: "file-loading";
      fileKey: string;
    }
  | {
      key: string;
      kind: "file-error";
      fileKey: string;
      item: WorkspaceChangeView;
      error: unknown;
    }
  | {
      key: string;
      kind: "file-notice";
      fileKey: string;
      text: string;
    }
  | {
      key: string;
      kind: "diff-heading";
      fileKey: string;
      heading: string;
    }
  | {
      key: string;
      kind: "diff-fold";
      fileKey: string;
      foldKey: string;
      hidden: number;
    }
  | {
      key: string;
      kind: "diff-pair";
      fileKey: string;
      item: WorkspaceChangeView;
      pair: DiffPair;
      deleted: boolean;
      binary: boolean;
      split: boolean;
    }
  | {
      key: string;
      kind: "file-spacer";
      fileKey: string;
    }
  | {
      key: string;
      kind: "truncated";
    };

interface ChangeRowsInput {
  items: readonly WorkspaceChangeView[];
  collapsed: ReadonlySet<string>;
  diffs: ReadonlyMap<string, WorkspaceDiffView>;
  errors: ReadonlyMap<string, unknown>;
  stopped: boolean;
  folded: boolean;
  expandedFolds: ReadonlySet<string>;
  split: boolean;
  committed: boolean;
  truncated: boolean;
}

/** Fold offsets refer to the complete drawing, including hunk headings. */
function appendDiffLines(
  list: WaterfallRow[],
  input: ChangeRowsInput,
  item: WorkspaceChangeView,
  fileKey: string,
  view: WorkspaceDiffView,
  deleted: boolean,
): void {
  const { split, folded, expandedFolds } = input;
  const drawing = diffDrawingOf(view, split);
  if (!drawing.count && !deleted && !view.truncated && !drawing.rows.length) {
    list.push({
      key: `notice:${fileKey}:empty`,
      kind: "file-notice",
      fileKey,
      text: uiText(input.committed ? "workspaceMetadata" : "workspaceNoChange"),
    });
  }
  for (let i = 0; i < drawing.rows.length; ) {
    const entry = drawing.rows[i]!;
    const hidden = folded ? drawing.folds.get(i) : undefined;
    const foldKey = `${fileKey}:fold-${entry.key}`;
    if (
      hidden !== undefined &&
      Boolean(hidden) &&
      !expandedFolds.has(foldKey)
    ) {
      list.push({
        key: `fold:${foldKey}`,
        kind: "diff-fold",
        fileKey,
        foldKey,
        hidden,
      });
      i += hidden;
      continue;
    }
    if (entry.heading !== undefined) {
      list.push({
        key: `heading:${fileKey}:${entry.key}`,
        kind: "diff-heading",
        fileKey,
        heading: entry.heading,
      });
    } else if (entry.pair) {
      list.push({
        key: `pair:${fileKey}:${entry.key}:${split ? "s" : "u"}`,
        kind: "diff-pair",
        fileKey,
        item,
        pair: entry.pair,
        deleted,
        binary: view.binary,
        split,
      });
    }
    i++;
  }
}

function appendFileBody(
  list: WaterfallRow[],
  input: ChangeRowsInput,
  item: WorkspaceChangeView,
  fileKey: string,
): void {
  const error = input.errors.get(fileKey);
  if (error !== undefined) {
    list.push({
      key: `error:${fileKey}`,
      kind: "file-error",
      fileKey,
      item,
      error,
    });
    return;
  }
  const view = input.diffs.get(fileKey);
  if (!view) {
    if (!input.stopped) {
      list.push({ key: `loading:${fileKey}`, kind: "file-loading", fileKey });
    }
    return;
  }
  const deleted = view.change === "deleted" || item.change === "deleted";
  const notice = (reason: string, text: string): number =>
    list.push({
      key: `notice:${fileKey}:${reason}`,
      kind: "file-notice",
      fileKey,
      text,
    });
  if (view.binary) {
    notice("binary", uiText("workspaceFileBinary"));
  }
  if (deleted) {
    notice("deleted", uiText("workspaceDeleted"));
  }
  if (view.truncated) {
    notice("truncated", uiText("workspaceDiffTooBig"));
  }
  if (!view.binary) {
    appendDiffLines(list, input, item, fileKey, view, deleted);
  }
}

/** Stable row keys also drive jump-to-file and keep expanded folds across redraws. */
export function changeRows(input: ChangeRowsInput): WaterfallRow[] {
  const list: WaterfallRow[] = [];
  for (const [i, item] of input.items.entries()) {
    const fileKey = fileKeyOf(item);
    const collapsed = input.collapsed.has(fileKey);
    list.push({
      key: `header:${fileKey}`,
      kind: "file-header",
      fileKey,
      item,
      collapsed,
    });
    if (!collapsed) {
      appendFileBody(list, input, item, fileKey);
    }
    if (i + 1 < input.items.length) {
      list.push({ key: `spacer:${fileKey}`, kind: "file-spacer", fileKey });
    }
  }
  if (input.truncated) {
    list.push({ key: "truncated", kind: "truncated" });
  }
  return list;
}
