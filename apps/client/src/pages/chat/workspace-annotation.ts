import type {
  BoardTaskStatus,
  MemberView,
  WorkspaceDiffHunk,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { uiText } from "../../i18n";
import type { RefusalNames } from "../../services/machine-refusal";
import { problemText } from "../../services/problem-text";
import { activeReply } from "./member-status";

/** Which side of a diff the user selected: Unified (`auto`) or a specific Split column (`old` / `new`). */
export type DiffSideChoice = "auto" | "old" | "new";

/** Coordinate of one diff row inside `WorkspaceDiffView.hunks`. */
export interface DiffLinePointer {
  hunk: number;
  row: number;
  side: DiffSideChoice;
}

/** Numbered diff row captured when the user selects lines. */
export interface DiffLineSnapshot {
  hunk: number;
  row: number;
  old: number | null;
  new: number | null;
  sign: "" | "+" | "-";
  text: string;
}

/** Resolved selection and minimal surrounding hunk context for a diff annotation. */
export interface DiffSelection {
  hunk: number;
  startRow: number;
  endRow: number;
  side: DiffSideChoice;
  heading: string;
  selectedRows: DiffLineSnapshot[];
  contextRows: (DiffLineSnapshot & { selected: boolean })[];
  baselineToken: string;
  baselineLabel: string;
}

export type TaskAnnotationBlockedReason =
  | "loading"
  | "archived"
  | "no_worker"
  | "backlog"
  | "closed"
  | "parent"
  | "offline";

export type TaskAnnotationAccess =
  | {
      writable: true;
      taskId: string;
      conversationId: string;
      executorId: string;
      executorName: string;
      workerBusy: boolean;
    }
  | {
      writable: false;
      reason: TaskAnnotationBlockedReason;
    };

/** Context lines kept immediately before and after the selected range within the same hunk. */
const CONTEXT_RADIUS = 2;

/** Maximum selected rows rendered in the snippet before eliding the middle. */
const SELECTED_SNIPPET_MAX = 24;

const SNAPSHOT_PARTS =
  /^(.+):([0-9a-f]{7,40}):([0-9a-f]{7,40}):([0-9a-f]{7,40})$/iu;

function signOfKind(kind: "context" | "add" | "del"): "" | "+" | "-" {
  if (kind === "context") {
    return "";
  }
  return kind === "add" ? "+" : "-";
}

function numberHunkRows(
  hunk: WorkspaceDiffHunk,
  hunkIndex: number,
): DiffLineSnapshot[] {
  let old = hunk.oldStart;
  let fresh = hunk.newStart;
  return hunk.lines.map((line, rowIndex): DiffLineSnapshot => {
    const snap: DiffLineSnapshot = {
      hunk: hunkIndex,
      row: rowIndex,
      old: line.kind === "add" ? null : old,
      new: line.kind === "del" ? null : fresh,
      sign: signOfKind(line.kind),
      text: line.text,
    };
    if (line.kind !== "add") {
      old += 1;
    }
    if (line.kind !== "del") {
      fresh += 1;
    }
    return snap;
  });
}

function formatHunkHeader(hunk: WorkspaceDiffHunk): string {
  const suffix = hunk.heading !== "" ? ` ${hunk.heading}` : "";
  return `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@${suffix}`;
}

function rowMatchesSide(row: DiffLineSnapshot, side: DiffSideChoice): boolean {
  if (side === "old") {
    return row.old !== null;
  }
  if (side === "new") {
    return row.new !== null;
  }
  return true;
}

/** Whether two pointers in the same hunk can form a contiguous range selection. */
export function compatibleSelectionSides(
  a: DiffSideChoice,
  b: DiffSideChoice,
): boolean {
  if (a === "auto" || b === "auto") {
    return true;
  }
  return a === b;
}

/** Fingerprint of the diff's comparison baseline so branch, commit, or target changes mark selections stale. */
export function diffBaselineToken(
  status: WorkspaceStatusView | undefined,
  committed?: string,
): string {
  const isCommitted = committed !== undefined && committed !== "";
  return JSON.stringify([
    committed ?? null,
    status?.branch ?? null,
    status?.comparison?.target ?? null,
    status?.comparison?.targetOid ?? null,
    isCommitted
      ? (status?.comparison?.committed?.snapshot ?? null)
      : (parseSnapshot(status?.comparison?.committed?.snapshot)?.head ?? null),
    status?.path ?? null,
  ]);
}

function parseSnapshot(snapshot: string | undefined):
  | {
      target: string;
      targetOid: string;
      base: string;
      head: string;
    }
  | undefined {
  if (snapshot === undefined || snapshot === "") {
    return undefined;
  }
  const match = SNAPSHOT_PARTS.exec(snapshot);
  if (match === null) {
    return undefined;
  }
  const target = match.at(1);
  const targetOid = match.at(2);
  const base = match.at(3);
  const head = match.at(4);
  if (
    target === undefined ||
    targetOid === undefined ||
    base === undefined ||
    head === undefined
  ) {
    return undefined;
  }
  return { target, targetOid, base, head };
}

/** Human-readable description of the diff's version and comparison baseline. */
export function describeDiffBaseline(
  status: WorkspaceStatusView | undefined,
  committed?: string,
): string {
  const parsed = parseSnapshot(
    committed ?? status?.comparison?.committed?.snapshot,
  );
  const branch = status?.branch ?? null;
  if (committed !== undefined && committed !== "") {
    const target = parsed?.target ?? status?.comparison?.target ?? committed;
    const targetOid = status?.comparison?.targetOid;
    let baseRev = target;
    if (parsed !== undefined) {
      baseRev = `${target} ${parsed.base.slice(0, 8)}`;
    } else if (targetOid !== undefined && targetOid !== "") {
      baseRev = `${target} ${targetOid.slice(0, 8)}`;
    }
    const headShort = parsed?.head.slice(0, 8);
    const headRev =
      branch !== null && headShort !== undefined
        ? `${branch} ${headShort}`
        : (branch ?? headShort ?? "");
    return headRev !== ""
      ? uiText("workspaceBaselineCommittedRange", {
          base: baseRev,
          head: headRev,
        })
      : uiText("workspaceBaselineCommittedTarget", { base: baseRev });
  }
  const headLabel =
    parsed !== undefined ? `HEAD ${parsed.head.slice(0, 8)}` : "HEAD";
  return branch !== null
    ? uiText("workspaceBaselineWorkingBranch", {
        head: headLabel,
        branch,
      })
    : uiText("workspaceBaselineWorkingDetached", { head: headLabel });
}

/** Resolve a start/end pointer pair into exact line numbers and minimal surrounding context. */
export function resolveDiffSelection(
  view: WorkspaceDiffView,
  start: DiffLinePointer,
  end: DiffLinePointer,
  status: WorkspaceStatusView | undefined,
  committed?: string,
): DiffSelection | undefined {
  if (view.binary) {
    return undefined;
  }
  const effectiveEnd =
    start.hunk === end.hunk && compatibleSelectionSides(start.side, end.side)
      ? end
      : start;
  const hunk = view.hunks.at(start.hunk);
  if (hunk === undefined || start.hunk < 0) {
    return undefined;
  }
  const rows = numberHunkRows(hunk, start.hunk);
  const lo = Math.max(0, Math.min(start.row, effectiveEnd.row));
  const hi = Math.min(rows.length - 1, Math.max(start.row, effectiveEnd.row));
  if (rows.length === 0 || lo > hi) {
    return undefined;
  }
  const side: DiffSideChoice =
    start.side !== "auto" ? start.side : effectiveEnd.side;
  const selectedRows = rows
    .slice(lo, hi + 1)
    .filter((row) => rowMatchesSide(row, side));
  if (selectedRows.length === 0) {
    return undefined;
  }
  const ctxStart = Math.max(0, lo - CONTEXT_RADIUS);
  const ctxEnd = Math.min(rows.length - 1, hi + CONTEXT_RADIUS);
  const selectedIndices = new Set(selectedRows.map((row) => row.row));
  const contextRows = rows.slice(ctxStart, ctxEnd + 1).map((row) => ({
    hunk: row.hunk,
    row: row.row,
    old: row.old,
    new: row.new,
    sign: row.sign,
    text: row.text,
    selected: selectedIndices.has(row.row),
  }));
  return {
    hunk: start.hunk,
    startRow: lo,
    endRow: hi,
    side,
    heading: formatHunkHeader(hunk),
    selectedRows,
    contextRows,
    baselineToken: diffBaselineToken(status, committed),
    baselineLabel: describeDiffBaseline(status, committed),
  };
}

/** Fast check for whether a rendered diff cell belongs to the active selection. */
export function isRowInSelection(
  selection: DiffSelection | undefined,
  hunk: number,
  row: number,
  sign: "" | "+" | "-",
  renderSide?: "old" | "new",
): boolean {
  if (
    selection === undefined ||
    selection.hunk !== hunk ||
    row < selection.startRow ||
    row > selection.endRow
  ) {
    return false;
  }
  if (selection.side === "old") {
    return sign !== "+" && renderSide !== "new";
  }
  if (selection.side === "new") {
    return sign !== "-" && renderSide !== "old";
  }
  if (renderSide === "old") {
    return sign === "-";
  }
  if (renderSide === "new") {
    return sign !== "-";
  }
  return true;
}

/** Detect whether the underlying diff or comparison baseline changed since `selection` was captured. */
export function isSelectionStale(
  selection: DiffSelection,
  currentView: WorkspaceDiffView | undefined,
  currentStatus: WorkspaceStatusView | undefined,
  currentCommitted: string | undefined,
  hasFailure: boolean,
): boolean {
  if (hasFailure || currentView === undefined || currentView.binary) {
    return true;
  }
  if (
    diffBaselineToken(currentStatus, currentCommitted) !==
    selection.baselineToken
  ) {
    return true;
  }
  const hunk =
    selection.hunk >= 0 ? currentView.hunks.at(selection.hunk) : undefined;
  if (hunk === undefined) {
    return true;
  }
  const currentRows = numberHunkRows(hunk, selection.hunk);
  for (const expected of selection.contextRows) {
    const actual = expected.row >= 0 ? currentRows.at(expected.row) : undefined;
    if (
      actual === undefined ||
      actual.old !== expected.old ||
      actual.new !== expected.new ||
      actual.sign !== expected.sign ||
      actual.text !== expected.text
    ) {
      return true;
    }
  }
  return false;
}

function formatLineSpan(numbers: readonly number[]): string {
  const first = numbers.at(0);
  const last = numbers.at(-1);
  if (first === undefined || last === undefined) {
    return "";
  }
  return first === last
    ? uiText("workspaceLineSingle", { line: first })
    : uiText("workspaceLineRange", { start: first, end: last });
}

/** Describe the selected side (`before` / `after` / `context`) and 1-based line numbers. */
export function describeSelectionSideAndLines(
  selection: DiffSelection,
): string {
  const rows = selection.selectedRows;
  const oldNums = rows.flatMap((row) => (row.old !== null ? [row.old] : []));
  const newNums = rows.flatMap((row) => (row.new !== null ? [row.new] : []));
  const allContext = rows.every((row) => row.sign === "");
  if (allContext && oldNums.length > 0 && newNums.length > 0) {
    const before = formatLineSpan(oldNums);
    const after = formatLineSpan(newNums);
    return selection.side === "old"
      ? uiText("workspaceDiffSideContextBefore", { before, after })
      : uiText("workspaceDiffSideContextAfter", { after, before });
  }
  if (selection.side === "old" && oldNums.length > 0) {
    return uiText("workspaceDiffSideBefore", {
      lines: formatLineSpan(oldNums),
    });
  }
  if (selection.side === "new" && newNums.length > 0) {
    return uiText("workspaceDiffSideAfter", {
      lines: formatLineSpan(newNums),
    });
  }
  if (oldNums.length > 0 && newNums.length === 0) {
    return uiText("workspaceDiffSideBefore", {
      lines: formatLineSpan(oldNums),
    });
  }
  if (newNums.length > 0 && oldNums.length === 0) {
    return uiText("workspaceDiffSideAfter", {
      lines: formatLineSpan(newNums),
    });
  }
  return uiText("workspaceDiffSideMixed", {
    before: formatLineSpan(oldNums),
    after: formatLineSpan(newNums),
  });
}

function fenceFor(text: string): string {
  let longest = 2;
  const matches = text.match(/`+/gu);
  if (matches !== null) {
    for (const run of matches) {
      if (run.length > longest) {
        longest = run.length;
      }
    }
  }
  return "`".repeat(longest + 1);
}

function formatSnippetLines(selection: DiffSelection): string {
  const rows = selection.contextRows;
  let displayed = rows;
  let elidedMiddle = false;
  const half = Math.floor(SELECTED_SNIPPET_MAX / 2);
  if (rows.length > SELECTED_SNIPPET_MAX + CONTEXT_RADIUS * 2) {
    const headCount = half + CONTEXT_RADIUS;
    const tailCount = SELECTED_SNIPPET_MAX - half + CONTEXT_RADIUS;
    displayed = [...rows.slice(0, headCount), ...rows.slice(-tailCount)];
    elidedMiddle = true;
  }
  const oldWidth = Math.max(
    1,
    ...displayed.map((row) => (row.old === null ? 0 : String(row.old).length)),
  );
  const newWidth = Math.max(
    1,
    ...displayed.map((row) => (row.new === null ? 0 : String(row.new).length)),
  );
  const formatOne = (row: DiffLineSnapshot & { selected: boolean }): string => {
    const marker = row.selected ? ">" : " ";
    const oldText = (row.old === null ? "" : String(row.old)).padStart(
      oldWidth,
      " ",
    );
    const newText = (row.new === null ? "" : String(row.new)).padStart(
      newWidth,
      " ",
    );
    const sign = row.sign === "" ? " " : row.sign;
    return `${marker} ${oldText} ${newText} ${sign} ${row.text}`;
  };
  if (!elidedMiddle) {
    return [selection.heading, ...displayed.map((row) => formatOne(row))].join(
      "\n",
    );
  }
  const splitAt = half + CONTEXT_RADIUS;
  return [
    selection.heading,
    ...displayed.slice(0, splitAt).map((row) => formatOne(row)),
    "  …",
    ...displayed.slice(splitAt).map((row) => formatOne(row)),
  ].join("\n");
}

function formatPathLabel(view: WorkspaceDiffView): string {
  return view.from !== null && view.from !== "" && view.from !== view.path
    ? `\`${view.from}\` → \`${view.path}\``
    : `\`${view.path}\``;
}

function plainPathLabel(view: WorkspaceDiffView): string {
  return view.from !== null && view.from !== "" && view.from !== view.path
    ? `${view.from} → ${view.path}`
    : view.path;
}

/** Build the compact UI summary and the editable Markdown message sent to the task executor. */
export function formatDiffAnnotation(input: {
  view: WorkspaceDiffView;
  repo: string;
  selection: DiffSelection;
  feedback: string;
}): { summary: string; message: string } {
  const { view, repo, selection, feedback } = input;
  const sideAndLines = describeSelectionSideAndLines(selection);
  const summaryParts = [
    ...(repo !== "" ? [repo] : []),
    plainPathLabel(view),
    sideAndLines,
  ];
  const headerParts = [
    ...(repo !== ""
      ? [uiText("workspaceRepoTag", { repo: `\`${repo}\`` })]
      : []),
    formatPathLabel(view),
    sideAndLines,
    selection.baselineLabel,
  ];
  const snippet = formatSnippetLines(selection);
  const fence = fenceFor(snippet);
  const trimmed = feedback.trim();
  const body = `${headerParts.join(" · ")}\n${fence}diff\n${snippet}\n${fence}`;
  return {
    summary: summaryParts.join(" · "),
    message: trimmed !== "" ? `${body}\n\n${trimmed}` : body,
  };
}

function firstAddedInRange(
  rows: readonly { kind: "context" | "add" | "del" }[],
  start: number,
  end: number,
): number {
  for (let k = start; k < end; k += 1) {
    if (rows.at(k)?.kind === "add") {
      return k;
    }
  }
  return -1;
}

/** Pick the anchor row of the active change stop (or first row of the diff) for the toolbar button. */
export function defaultAnchorInDiff(
  view: WorkspaceDiffView,
  stopIndex: number,
  split: boolean,
): DiffLinePointer | undefined {
  if (view.binary || view.hunks.length === 0) {
    return undefined;
  }
  let stop = -1;
  for (let h = 0; h < view.hunks.length; h += 1) {
    const hunk = view.hunks.at(h);
    if (hunk === undefined) {
      continue;
    }
    const rows = hunk.lines;
    for (let r = 0; r < rows.length; ) {
      const first = rows.at(r);
      if (first === undefined) {
        break;
      }
      if (first.kind === "context") {
        r += 1;
        continue;
      }
      stop += 1;
      let end = r + 1;
      while (end < rows.length && rows.at(end)?.kind !== "context") {
        end += 1;
      }
      if (stop === stopIndex) {
        const firstAdd = firstAddedInRange(rows, r, end);
        if (firstAdd !== -1) {
          return {
            hunk: h,
            row: firstAdd,
            side: split ? "new" : "auto",
          };
        }
        return {
          hunk: h,
          row: r,
          side: split ? "old" : "auto",
        };
      }
      r = end;
    }
  }
  const firstHunk = view.hunks.at(0);
  if (firstHunk === undefined || firstHunk.lines.length === 0) {
    return undefined;
  }
  return {
    hunk: 0,
    row: 0,
    side: split ? "new" : "auto",
  };
}

/** Accessible label for a diff row's gutter button. */
export function lineAnnotateLabel(
  row: { old: number | null; new: number | null; sign: "" | "+" | "-" },
  side?: "old" | "new",
): string {
  if (row.sign === "+" && row.new !== null) {
    return uiText("workspaceAnnotateAdded", { line: row.new });
  }
  if (row.sign === "-" && row.old !== null) {
    return uiText("workspaceAnnotateDeleted", { line: row.old });
  }
  if (side === "old" && row.old !== null) {
    return uiText("workspaceAnnotateBefore", { line: row.old });
  }
  if (side === "new" && row.new !== null) {
    return uiText("workspaceAnnotateAfter", { line: row.new });
  }
  return uiText("workspaceAnnotateLine", { line: row.new ?? row.old ?? 1 });
}

function isClosedTaskStatus(status: BoardTaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

/** Determine whether the bound task can currently receive diff feedback and who answers it. */
export function resolveTaskAnnotationAccess(input: {
  task:
    | {
        id: string;
        status: BoardTaskStatus;
        archivedAt?: number | null | undefined;
        executionConversationId?: string | null | undefined;
        hasChildren?: boolean | undefined;
        runsWithChildren?: boolean | undefined;
      }
    | undefined;
  executor: { id: string; name: string } | undefined;
  conversationArchived: boolean;
  members: readonly MemberView[] | undefined;
  connected: boolean;
}): TaskAnnotationAccess {
  const { task, executor, conversationArchived, members, connected } = input;
  if (task === undefined) {
    return { writable: false, reason: "loading" };
  }
  const archived =
    (task.archivedAt !== undefined && task.archivedAt !== null) ||
    conversationArchived;
  if (archived) {
    return { writable: false, reason: "archived" };
  }
  if (task.hasChildren === true && task.runsWithChildren !== true) {
    return { writable: false, reason: "parent" };
  }
  if (task.status === "backlog") {
    return { writable: false, reason: "backlog" };
  }
  if (isClosedTaskStatus(task.status)) {
    return { writable: false, reason: "closed" };
  }
  if (
    task.executionConversationId === undefined ||
    task.executionConversationId === null ||
    task.executionConversationId === "" ||
    executor === undefined ||
    (members !== undefined && members.length === 0)
  ) {
    return { writable: false, reason: "no_worker" };
  }
  if (!connected) {
    return { writable: false, reason: "offline" };
  }
  const workerBusy = (members ?? []).some(
    (member) => member.agentId === executor.id && activeReply(member.status),
  );
  return {
    writable: true,
    taskId: task.id,
    conversationId: task.executionConversationId,
    executorId: executor.id,
    executorName: executor.name,
    workerBusy,
  };
}

/** User-facing explanation when sending feedback is blocked by task or connection state. */
export function annotationBlockedText(
  reason: TaskAnnotationBlockedReason,
): string {
  const keys: Record<
    TaskAnnotationBlockedReason,
    Parameters<typeof uiText>[0]
  > = {
    loading: "loadingTask",
    archived: "workspaceAnnotateArchived",
    no_worker: "workspaceAnnotateNoWorker",
    backlog: "workspaceAnnotateBacklog",
    closed: "workspaceAnnotateClosed",
    parent: "workspaceAnnotateParent",
    offline: "problemOffline",
  };
  return uiText(keys[reason]);
}

/** User-facing error when `conversations.send` fails at confirmation time. */
export function annotationSendErrorText(
  problem: unknown,
  names: RefusalNames = {},
): string {
  if (
    problem instanceof WireError &&
    problem.problem?.code === "task_unavailable"
  ) {
    return uiText("workspaceAnnotateNoWorker");
  }
  return problemText(problem, names);
}
