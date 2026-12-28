import type {
  CodeReviewFinding,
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

export type ReviewRow =
  | {
      key: string;
      kind: "review-finding";
      finding: CodeReviewFinding;
      fileLevel: boolean;
    }
  | {
      key: string;
      kind: "review-step";
      note: string;
      index: number;
    }
  | {
      key: string;
      kind: "review-read";
      item: WorkspaceChangeView;
    };

export function reviewRow(entry: WaterfallRow): ReviewRow | undefined {
  return entry.kind === "review-finding" ||
    entry.kind === "review-step" ||
    entry.kind === "review-read"
    ? entry
    : undefined;
}

export type WaterfallRow =
  | ReviewRow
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
  findings?: readonly CodeReviewFinding[] | undefined;
  guide?: ReadonlyMap<string, string> | undefined;
  items: readonly WorkspaceChangeView[];
  collapsed: ReadonlySet<string>;
  diffs: ReadonlyMap<string, WorkspaceDiffView>;
  errors: ReadonlyMap<string, unknown> | undefined;
  stopped: boolean;
  folded: boolean;
  expandedFolds: ReadonlySet<string>;
  split: boolean;
  committed: boolean;
  truncated: boolean;
}

// Index once across the review. Negative line numbers refer to the old side.
type Anchors = Map<number, CodeReviewFinding[]>;

function findingAnchors(
  findings: readonly CodeReviewFinding[],
): Map<string, Anchors> {
  const files = new Map<string, Anchors>();
  for (const finding of findings) {
    if (finding.status === "dismissed") {
      continue;
    }
    const anchors =
      files.get(finding.filePath) ?? new Map<number, CodeReviewFinding[]>();
    const line =
      finding.side === "old" ? -finding.lineStart : finding.lineStart;
    const issues = anchors.get(line) ?? [];
    issues.push(finding);
    anchors.set(line, issues);
    files.set(finding.filePath, anchors);
  }
  return files;
}

function findingRow(finding: CodeReviewFinding, fileLevel: boolean): ReviewRow {
  return {
    key: `finding:${finding.id}`,
    kind: "review-finding",
    finding,
    fileLevel,
  };
}

/** Fold offsets refer to the complete drawing, including hunk headings. */
function appendDiffLines(
  list: WaterfallRow[],
  input: ChangeRowsInput,
  item: WorkspaceChangeView,
  fileKey: string,
  view: WorkspaceDiffView,
  deleted: boolean,
  anchors: Anchors,
): void {
  const { split, folded, expandedFolds } = input;
  const drawing = diffDrawingOf(view, split);
  function appendFindings(line: number): void {
    const findings = anchors.get(line);
    if (findings) {
      for (const finding of findings) {
        list.push(findingRow(finding, false));
      }
      anchors.delete(line);
    }
  }
  if (!drawing.count && !deleted && !view.truncated && !drawing.rows.length) {
    list.push({
      key: `notice:${fileKey}:empty`,
      kind: "file-notice",
      fileKey,
      text: uiText(
        input.committed || view.change === "renamed"
          ? "workspaceMetadata"
          : "workspaceNoChange",
      ),
    });
  }
  for (let i = 0; i < drawing.rows.length; ) {
    const entry = drawing.rows[i]!;
    const hidden = folded ? drawing.folds.get(i) : undefined;
    const foldKey = `${fileKey}:fold-${entry.key}`;
    if (
      hidden !== undefined &&
      Boolean(hidden) &&
      !expandedFolds.has(foldKey) &&
      !(
        anchors.size > 0 &&
        drawing.rows
          .slice(i, i + hidden)
          .some(
            ({ pair }) =>
              anchors.has(-(pair?.left?.old ?? 0)) ||
              anchors.has(pair?.left?.new ?? 0),
          )
      )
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
      if (anchors.size > 0) {
        appendFindings(-(entry.pair.left?.old ?? 0));
        appendFindings(entry.pair.right?.new ?? entry.pair.left?.new ?? 0);
      }
    }
    i++;
  }
}

function appendFileBody(
  list: WaterfallRow[],
  input: ChangeRowsInput,
  item: WorkspaceChangeView,
  fileKey: string,
  findings: Anchors | undefined,
): void {
  const error = input.errors?.get(fileKey);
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
  const anchors =
    item.path === view.path && findings
      ? findings
      : new Map<number, CodeReviewFinding[]>();
  const start = list.length;
  if (!view.binary) {
    appendDiffLines(list, input, item, fileKey, view, deleted, anchors);
  }
  // A rename or a missing hunk can leave a finding without a visible line.
  if (anchors.size > 0) {
    const unmatched = [...anchors.values()].flat();
    list.splice(
      start,
      0,
      ...unmatched.map((finding) => findingRow(finding, true)),
    );
  }
}

/** Stable row keys also drive jump-to-file and keep expanded folds across redraws. */
export function changeRows(input: ChangeRowsInput): WaterfallRow[] {
  const list: WaterfallRow[] = [];
  const findings = findingAnchors(input.findings ?? []);
  for (const [i, item] of input.items.entries()) {
    const fileKey = fileKeyOf(item);
    const collapsed = input.collapsed.has(fileKey);
    const note = input.guide?.get(item.path);
    if (note !== undefined && note !== "") {
      list.push({
        key: `step:${fileKey}`,
        kind: "review-step",
        note,
        index: i,
      });
    }
    list.push({
      key: `header:${fileKey}`,
      kind: "file-header",
      fileKey,
      item,
      collapsed,
    });
    if (!collapsed) {
      appendFileBody(list, input, item, fileKey, findings.get(item.path));
      if (
        input.guide &&
        input.diffs.has(fileKey) &&
        input.errors?.has(fileKey) !== true
      ) {
        list.push({ key: `read:${fileKey}`, kind: "review-read", item });
      }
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
