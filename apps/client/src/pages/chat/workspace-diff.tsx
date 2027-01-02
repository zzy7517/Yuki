import {
  Segmented,
  Button,
  colors,
  focusRing,
  grow,
  Label,
  row,
  Selectable,
  border,
  control,
  space,
  weight,
} from "../../ui";
import type {
  CodeReviewFinding,
  WorkspaceDiffView,
  WorkspaceTarget,
  CodeReviewReport,
} from "@yuki/client-contracts";
import {
  PluginActionSlot,
  ReviewFindingCard,
  cachedReviewReport,
  diffContainsFindingLine,
  directoryIdOfTarget,
  dismissReviewFinding,
  isCodeReviewEnabled,
  isCodeReviewReport,
  isReviewFindingSelected,
  loadTaskReviewReport,
  rememberReviewReport,
  SendReviewFindingsButton,
  taskIdOfTarget,
  toggleReviewFindingSelected,
} from "../../plugins";
import { useHost } from "../../services/host";
import { shortcuts } from "../../ui/behaviors";

import { mix } from "../../ui/colors";
import {
  diffDrawingOf,
  inlineParts,
  mapRow,
  splitAt,
  type DiffDrawing,
  type DiffDrawn,
  type DiffPair,
  type DiffRow,
} from "./workspace-diff-model";
import {
  type JSX,
  type TextStyle,
  type ListRef,
  Text,
  computed,
  effect,
  keymap,
  List,
  Scroll,
  signal,
  View,
} from "nsh";
import type { WorkspacePlaceKind, WorkspaceState } from "./workspace-state";

import { onWindows, wheelScroll } from "../../ui/scroll-follow";

import { uiText } from "../../i18n";
import {
  isRowInSelection,
  lineAnnotateLabel,
  type DiffSelection,
  type DiffSideChoice,
} from "./workspace-annotation";
import { countsOf } from "./workspace-tree";

import { reviewContext } from "./workspace-review-context";

export {
  columnsOf,
  diffDrawingOf,
  hunkHeading,
  inlineParts,
  mapRow,
  reviewRows,
  rowsOfHunk,
  splitAt,
  type DiffDrawing,
  type DiffDrawn,
  type DiffPair,
  type DiffRow,
} from "./workspace-diff-model";

export type FileViewState = Pick<
  WorkspaceState,
  "opened" | "place" | "rememberPlace"
>;
export type DiffState = Pick<WorkspaceState, "place" | "rememberPlace"> &
  Pick<
    WorkspaceState,
    | "annotateCurrent"
    | "canAnnotateDiff"
    | "change"
    | "pickDiffLine"
    | "split"
    | "wrap"
  > &
  Partial<Pick<WorkspaceState, "opened" | "activeStatus" | "edit">> & {
    annotation: () => { selection: DiffSelection } | undefined;
  };

/*
 * One file's diff, as the workspace panel shows it: a line of the file to a row, with the old and
 * the new line numbers at its left, a row that arrived on green and one that left on red. Unified
 * rows can wrap or scroll sideways. Split rows wrap in their column. A file's own words are in
 * nsh's `Editor` (`workspace-code.tsx`).
 *
 * It is a virtualized `List`: a diff of 2500 rows draws the rows near the viewport and keeps the
 * ones above and below, so opening one is a frame's work and not thousands, and the rows it keeps
 * out are exactly as tall as the ones it draws. Where the code does not wrap, the list is as wide
 * as its widest line, measured once by a zero-height ruler row, so the sideways scroller never
 * changes width as rows come and go.
 */

/**
 * A text that is never squeezed: it takes the room its words need. nsh's text has no style that
 * says "do not wrap"; a row's words that may not shrink, inside the sideways scroll, is how a
 * line is kept whole here (`test/task-workspace.test.tsx` measures that it is).
 */
const whole: TextStyle = { flexShrink: 0 };

/** How much room a line number has, and the sign before the text. */
const numberWidth = 32;
const signWidth = 16;

/** What a row's numbers and sign take before its words: what a line's own width comes after. */
const gutter = border.thick + numberWidth * 2 + signWidth + space[8] * 3;
type Row = DiffRow;
type Drawn = DiffDrawn;
type Drawing = DiffDrawing;
const drawingOf = diffDrawingOf;

/** One row: its numbers, its sign and its text, on the ground of what it did. */
export function DiffLine(props: {
  line: Row;
  testID: string;
  wrap?: boolean;
  side?: "old" | "new";
  selected?: boolean;
  annotateTestID?: string;
  annotateLabel?: string;
  onAnnotate?: () => void;
  onEdit?: () => void;
}): JSX.Element {
  const c = colors();
  const parts = computed(() => inlineParts(props.line));
  const added = (): boolean => props.line.sign === "+";
  const removed = (): boolean => props.line.sign === "-";
  const chosen = (): boolean => Boolean(props.selected);
  const number = (value: () => number | null): JSX.Element => (
    <Label
      variant="caption"
      mono
      tone={chosen() ? "ink" : "faint"}
      style={{
        width: numberWidth,
        textAlign: "right",
        flexShrink: 0,
        userSelect: "none",
      }}
    >
      {value() === null ? "" : String(value())}
    </Label>
  );
  const signLabel = (): JSX.Element => (
    <Label
      variant="small"
      mono
      weight={weight.strong}
      tone={added() ? "green" : removed() ? "red" : "faint"}
      style={{ width: signWidth, flexShrink: 0, userSelect: "none" }}
    >
      {props.line.sign}
    </Label>
  );
  const codeLabel = (): JSX.Element => (
    <Label
      variant="small"
      mono
      style={props.wrap === true ? { flex: 1, minWidth: 0 } : whole}
    >
      <If when={parts()} else={props.line.text || " "}>
        {(tokens) => (
          <Each of={tokens()} key="index">
            {(token) => (
              <Text
                style={
                  token().added || token().removed
                    ? {
                        color: added() ? c().green : c().red,
                        backgroundColor: mix(
                          added() ? c().green : c().red,
                          added() ? c().greenFill : c().redFill,
                          0.18,
                        ),
                      }
                    : undefined
                }
              >
                {token().value}
              </Text>
            )}
          </Each>
        )}
      </If>
    </Label>
  );
  return (
    <View
      testID={props.testID}
      style={{
        ...row,
        ...(props.wrap === true
          ? { flex: 1, minWidth: 0 }
          : props.onAnnotate || props.onEdit
            ? { flexGrow: 1 }
            : {}),
        alignItems: "baseline",
        gap: space[8],
        minHeight: space[20],
        borderLeftWidth: chosen() || props.line.sign ? border.thick : 0,
        paddingLeft: chosen() || props.line.sign ? 0 : border.thick,
        borderColor: chosen() ? c().blue : added() ? c().green : c().red,
        backgroundColor: chosen()
          ? c().selected
          : added()
            ? c().greenFill
            : removed()
              ? c().redFill
              : undefined,
      }}
    >
      <If
        when={props.onAnnotate}
        else={
          <If
            when={props.onEdit}
            else={
              <>
                <If when={props.side !== "new"}>
                  {number(() => props.line.old)}
                </If>
                <If when={props.side !== "old"}>
                  {number(() => props.line.new)}
                </If>
                {signLabel()}
              </>
            }
          >
            {(onEdit) => (
              <View
                role="button"
                accessibilityLabel={uiText("workspaceOpen")}
                onPress={() => {
                  onEdit()();
                }}
                hoverStyle={{ backgroundColor: c().selected }}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  ...row,
                  alignItems: "baseline",
                  gap: space[8],
                  flexShrink: 0,
                  cursor: "pointer",
                  userSelect: "none",
                }}
              >
                <If when={props.side !== "new"}>
                  {number(() => props.line.old)}
                </If>
                <If when={props.side !== "old"}>
                  {number(() => props.line.new)}
                </If>
                {signLabel()}
              </View>
            )}
          </If>
        }
      >
        {(onAnnotate) => (
          <View
            role="button"
            testID={props.annotateTestID}
            accessibilityLabel={props.annotateLabel ?? ""}
            accessibilityState={{ selected: chosen() }}
            onPress={() => {
              onAnnotate()();
            }}
            hoverStyle={{ backgroundColor: c().selected }}
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              ...row,
              alignItems: "baseline",
              gap: space[8],
              flexShrink: 0,
              cursor: "pointer",
              userSelect: "none",
            }}
          >
            <If when={props.side !== "new"}>{number(() => props.line.old)}</If>
            <If when={props.side !== "old"}>{number(() => props.line.new)}</If>
            {signLabel()}
          </View>
        )}
      </If>
      {codeLabel()}
    </View>
  );
}

/** A note under what is shown: that there is more of it. */
function More(props: { text: string }): JSX.Element {
  return (
    <Label
      variant="caption"
      tone="muted"
      style={{ padding: space[8], ...whole }}
    >
      {props.text}
    </Label>
  );
}

/**
 * The code's width, as the platform lays its widest line out: a row of no height, cut to
 * nothing, that the list above sizes itself to. Measured once per file (and re-measured if the
 * file updates), so the wide rows below do not widen the scroller as they come and narrow it as
 * they go.
 */
function Ruler(props: {
  text: string;
  onWidth: (width: number) => void;
}): JSX.Element {
  const report = (width: number): void => {
    props.onWidth(Math.ceil(width) + gutter);
  };
  return (
    <View style={{ height: 0, overflow: "hidden", flexDirection: "row" }}>
      <View
        ref={(node) => {
          void node.measure().then((size) => {
            if (size) {
              report(size.bounds.size.width);
            }
          });
        }}
        onLayout={(event) => {
          report(event.bounds.size.width);
        }}
        style={{ alignSelf: "flex-start", flexDirection: "row" }}
      >
        <Label variant="small" mono style={whole}>
          {props.text}
        </Label>
      </View>
    </View>
  );
}

/** How tall a row is before it is measured: one line of the code's small text. */
const estimated = space[20];

export function WorkspaceDiff(props: {
  view: WorkspaceDiffView;
  state: DiffState;
  active?: () => boolean;
  reviewTarget?: WorkspaceTarget;
}): JSX.Element {
  const { state } = props;
  const host = useHost();
  const c = colors();
  const view = (): WorkspaceDiffView => props.view;
  const reviewTaskId = (): string | undefined =>
    taskIdOfTarget(props.reviewTarget);
  const reviewDirId = (): string | undefined =>
    directoryIdOfTarget(props.reviewTarget);
  const reviewEnabled = (): boolean =>
    reviewTaskId() !== undefined && isCodeReviewEnabled(host);

  effect(() => {
    const taskId = reviewTaskId();
    if (taskId === undefined || taskId === "" || !reviewEnabled()) {
      return;
    }
    if (cachedReviewReport(host, taskId, reviewDirId())) {
      return;
    }
    void loadTaskReviewReport(host, taskId, reviewDirId());
  });

  const fileReviewReport = (): CodeReviewReport | undefined => {
    const taskId = reviewTaskId();
    return taskId !== undefined && taskId !== "" && reviewEnabled()
      ? cachedReviewReport(
          host,
          taskId,
          reviewDirId(),
          state.opened?.()?.committed ?? null,
        )
      : undefined;
  };
  const fileFindings = computed<CodeReviewFinding[]>(() => {
    const report = fileReviewReport();
    if (!report) {
      return [];
    }
    return report.findings.filter(
      (f) => f.filePath === view().path && f.status !== "dismissed",
    );
  });
  const inlineFindings = computed<CodeReviewFinding[]>(() => {
    const currentView = view();
    return fileFindings().filter((f) =>
      diffContainsFindingLine(currentView, f),
    );
  });
  const unmatchedFindings = computed<CodeReviewFinding[]>(() => {
    const currentView = view();
    return fileFindings().filter(
      (f) => !diffContainsFindingLine(currentView, f),
    );
  });
  const checkedFileFindings = computed<CodeReviewFinding[]>(() =>
    fileFindings().filter(
      (f) => f.status === "open" && isReviewFindingSelected(host, f.id),
    ),
  );
  const width = signal(0);
  const wide = (): boolean => width() >= splitAt;
  const mode = (): "normal" | "wrap" | "split" =>
    wide() && state.split() ? "split" : state.wrap() ? "wrap" : "normal";
  const deleted = (): boolean =>
    view().change === "deleted" ||
    state.activeStatus?.()?.changes.find((one) => one.path === view().path)
      ?.change === "deleted";
  const split = (): boolean => mode() === "split";
  const wrap = (): boolean => mode() !== "normal";
  const unified = (): DiffDrawing => drawingOf(view(), false);
  const count = (): number => unified().count;
  const current = (): number =>
    Math.min(state.change(), Math.max(0, count() - 1));
  const jump = signal(0);
  const folded = signal(false);
  function go(to: number): void {
    const total = count();
    if (!total) {
      return;
    }
    state.change.set((to + total) % total);
    jump.update((n) => n + 1);
  }
  keymap.bind({
    [shortcuts.diffNext]: () => {
      if (props.active && !props.active()) {
        return;
      }
      go(current() + 1);
    },
    [shortcuts.diffPrev]: () => {
      if (props.active && !props.active()) {
        return;
      }
      go(current() - 1);
    },
  });
  // Where the code's widest line ends, once the platform has laid it out.
  const code = signal(0);
  const kindOf = (isSplit: boolean): WorkspacePlaceKind =>
    isSplit ? "diff-split" : "diff";
  const place = keeper(state, () => kindOf(split()));
  // The row the list is made at: where the reader left this file, or the change they jump
  // to. A list draws the rows near its viewport, so one made at a row has it from the first
  // frame; a jump makes the list anew at the row it names, and a mode change (whose rows are
  // another height) preserves the row the reader is currently on.
  const at = (stop = current(), isSplit = split()): number =>
    drawingOf(view(), isSplit).stops[stop] ?? 0;
  let lastSplit = split();
  let lastOpening = place.start(at());
  const made = signal(0);
  function jumpTo(stop: number): void {
    const entry = at(stop);
    lastOpening = entry;
    place.mark(entry);
    made.update((n) => n + 1);
  }
  function openingFor(): number {
    const nowSplit = split();
    if (nowSplit !== lastSplit) {
      const prevRow = state.place(kindOf(lastSplit)) ?? lastOpening;
      const mapped = mapRow(
        drawingOf(view(), lastSplit),
        prevRow,
        drawingOf(view(), nowSplit),
      );
      lastSplit = nowSplit;
      lastOpening = mapped;
      place.mark(mapped);
      return mapped;
    }
    const start = place.start(at());
    lastOpening = start;
    return start;
  }
  // A jump makes the list anew at the row it names. The first run is the one that made it,
  // which opened it on the row the reader left, not on their change.
  let mounted = false;
  effect(() => {
    jump();
    if (!mounted) {
      mounted = true;
      return;
    }
    jumpTo(current());
  });
  return (
    <View
      style={{ ...grow, minHeight: 0 }}
      onLayout={(event) => {
        width.set(event.bounds.size.width);
      }}
    >
      <If when={view().binary}>
        <More text={uiText("workspaceFileBinary")} />
      </If>
      <If when={deleted()}>
        <More text={uiText("workspaceDeleted")} />
      </If>
      <If when={view().truncated}>
        <More text={uiText("workspaceDiffTooBig")} />
      </If>
      <If when={!view().binary && !count() && !deleted() && !view().truncated}>
        <More
          text={uiText(
            (state.opened?.()?.committed ?? "") !== ""
              ? "workspaceMetadata"
              : "workspaceNoChange",
          )}
        />
      </If>
      <If when={!view().binary}>
        <View
          style={{
            ...row,
            gap: space[4],
            flexWrap: "wrap",
            paddingHorizontal: space[4],
            paddingVertical: space[4],
            flexShrink: 0,
          }}
        >
          <If when={count() > 0}>
            <Button
              size={control.md}
              tone="ghost"
              label={uiText("workspaceFirst")}
              onPress={() => {
                go(0);
              }}
            />
            <Button
              size={control.md}
              tone="ghost"
              label="↑"
              tooltip={uiText("workspacePrev")}
              onPress={() => {
                go(current() - 1);
              }}
            />
            <Label
              mono
              variant="caption"
            >{`${current() + 1}/${count()}`}</Label>
            <Button
              size={control.md}
              tone="ghost"
              label="↓"
              tooltip={uiText("workspaceNext")}
              onPress={() => {
                go(current() + 1);
              }}
            />
            <If when={mode() !== "split"}>
              <Button
                size={control.md}
                tone="ghost"
                label={uiText(
                  state.wrap() ? "workspaceUnwrap" : "workspaceWrap",
                )}
                onPress={() => {
                  state.wrap.set(!state.wrap());
                }}
              />
            </If>
            <If when={unified().folds.size > 0}>
              <Button
                size={control.md}
                tone="ghost"
                icon={folded() ? "expandAll" : "collapseAll"}
                iconOnly
                label={uiText(
                  folded() ? "workspaceShowContext" : "workspaceFoldContext",
                )}
                tooltip={uiText(
                  folded() ? "workspaceShowContext" : "workspaceFoldContext",
                )}
                onPress={() => {
                  folded.set(!folded());
                }}
              />
            </If>
            <If when={wide()}>
              <Segmented
                options={[
                  { value: "unified", label: uiText("workspaceUnified") },
                  { value: "split", label: uiText("workspaceSplit") },
                ]}
                value={split() ? "split" : "unified"}
                onChange={(value) => {
                  state.split.set(value === "split");
                }}
                height={control.md}
                subtle
              />
            </If>
          </If>
          <If
            when={
              state.canAnnotateDiff() &&
              unified().rows.some((entry) => entry.pair !== undefined)
            }
          >
            <Button
              label={uiText("workspaceAnnotate")}
              icon="chat"
              tone={state.annotation() ? "plain" : "ghost"}
              size={control.md}
              iconTestID="workspace-annotate-current"
              onPress={() => {
                state.annotateCurrent(current(), split());
              }}
            />
          </If>
          <If when={reviewEnabled()}>
            <PluginActionSlot
              slot="diff.toolbar"
              compact
              tone="ghost"
              context={() => ({
                ...reviewContext(
                  reviewTaskId(),
                  reviewDirId(),
                  state.opened?.()?.committed,
                ),
                path: view().path,
              })}
              onResult={(result) => {
                if (isCodeReviewReport(result.data)) {
                  rememberReviewReport(host, result.data);
                }
              }}
            />
          </If>
          <If when={!deleted() && state.edit !== undefined}>
            <Button
              label={uiText("workspaceOpen")}
              icon="file"
              iconOnly
              tone="plain"
              size={control.md}
              iconTestID="workspace-edit"
              onPress={() =>
                void state.edit?.(
                  view().path,
                  unified().rows.find(
                    (entry) =>
                      entry.pair?.anchor === true &&
                      entry.pair.stop === current(),
                  )?.pair?.target ?? 1,
                )
              }
            />
          </If>
        </View>
        <If when={checkedFileFindings().length > 0}>
          <View
            testID="diff-review-send-bar"
            style={{
              ...row,
              alignItems: "center",
              justifyContent: "space-between",
              gap: space[8],
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              borderTopWidth: border.hair,
              borderBottomWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().surface,
              flexShrink: 0,
            }}
          >
            <Label variant="caption" tone="mutedInk">
              {uiText("reviewBannerFindings", {
                count: checkedFileFindings().length,
              })}
            </Label>
            <SendReviewFindingsButton
              target={props.reviewTarget}
              report={fileReviewReport()}
              findings={checkedFileFindings()}
            />
          </View>
        </If>
        <If when={unmatchedFindings().length > 0}>
          <View
            testID="diff-review-file-findings"
            style={{
              paddingHorizontal: space[8],
              paddingVertical: space[4],
              gap: space[4],
              borderBottomWidth: border.hair,
              borderColor: c().border,
              flexShrink: 0,
            }}
          >
            <Each of={unmatchedFindings()} key={(f) => f.id}>
              {(finding) => (
                <ReviewFindingCard
                  finding={finding()}
                  selected={isReviewFindingSelected(host, finding().id)}
                  onToggle={() => {
                    toggleReviewFindingSelected(host, finding().id);
                  }}
                  onDismiss={() => {
                    const report = fileReviewReport();
                    if (report) {
                      void dismissReviewFinding(host, report, finding().id);
                    }
                  }}
                />
              )}
            </Each>
          </View>
        </If>
        <Each of={[`${mode()}#${made()}`]} key={(key) => key}>
          {() => (
            <Lines
              view={view}
              state={state}
              drawing={() => (split() ? drawingOf(view(), true) : unified())}
              split={split()}
              wrap={wrap()}
              folded={folded()}
              code={() => code()}
              onWidth={(width) => {
                if (width !== code()) {
                  code.set(width);
                }
              }}
              place={place}
              opening={openingFor()}
              deleted={deleted}
              findings={inlineFindings}
              isFindingSelected={(id) => isReviewFindingSelected(host, id)}
              onToggleFinding={(id) => {
                toggleReviewFindingSelected(host, id);
              }}
              onDismissFinding={(finding) => {
                const report = fileReviewReport();
                if (report) {
                  void dismissReviewFinding(host, report, finding.id);
                }
              }}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

/**
 * A reader's place in a diff: the row at the top of it, kept in the panel's state for the next
 * time the view is opened, and given to the list it is drawn in as the row it opens at.
 */
function keeper(
  state: Pick<WorkspaceState, "place" | "rememberPlace"> | undefined,
  kind: () => WorkspacePlaceKind,
) {
  let list: ListRef | undefined;
  let generation = 0;
  return {
    ref: (node: ListRef) => {
      list = node;
    },
    /** The row to open at: where they left, or the first of what they asked to see. */
    start(fallback: number): number {
      return state?.place(kind()) ?? fallback;
    },
    /** Where it came to rest: what their eyes are on, for the next time. */
    keep(
      sourceIndex: (index: number) => number = (index): number => index,
    ): void {
      if (!state) {
        return;
      }
      const mine = generation;
      const currentKind = kind();
      void list?.measureScrollPosition().then((at) => {
        if (at && mine === generation) {
          state.rememberPlace(sourceIndex(at.index), currentKind);
        }
      });
    },
    /** Record a programmatic jump so returning to this view lands at the jump. */
    mark(entry: number): void {
      ++generation;
      state?.rememberPlace(entry, kind());
    },
  };
}

const EMPTY_FINDINGS: readonly CodeReviewFinding[] = [];

/** One view's rows in one mode: the scroller around them, its sideways range, and the list. */
function Lines(props: {
  view: () => WorkspaceDiffView;
  state: DiffState;
  drawing: () => Drawing;
  split: boolean;
  wrap: boolean;
  folded: boolean;
  /** The code's own width, once its widest line is laid out. */
  code: () => number;
  onWidth: (width: number) => void;
  place: ReturnType<typeof keeper>;
  /** The row it is made at: the first frame shows the reader's place, or their jump's. */
  opening: number;
  deleted: () => boolean;
  findings?: () => readonly CodeReviewFinding[];
  isFindingSelected?: (id: string) => boolean;
  onToggleFinding?: (id: string) => void;
  onDismissFinding?: (finding: CodeReviewFinding) => void;
}): JSX.Element {
  const { state, split, wrap, place } = props;
  const c = colors();
  let listNode: ListRef | undefined;
  const glide = wheelScroll((offset, animated) =>
    listNode?.scrollToOffset({ offset, animated }),
  );
  // Stored positions always refer to the full drawing, including rows currently folded.
  const expanded = signal(new Set<string>());
  effect(() => {
    props.folded;
    props.view();
    expanded.set(new Set<string>());
  });
  const projection = computed(() => {
    const { rows, folds } = props.drawing();
    if (!props.folded || folds.size === 0) {
      return;
    }
    const shown: Drawn[] = [];
    const source: number[] = [];
    for (let i = 0; i < rows.length; ) {
      const entry = rows[i]!;
      const hidden = folds.get(i);
      source.push(i);
      if (
        hidden !== undefined &&
        Boolean(hidden) &&
        !expanded().has(`fold-${entry.key}`)
      ) {
        shown.push({ key: `fold-${entry.key}`, hidden });
        i += hidden;
      } else {
        shown.push(entry);
        i++;
      }
    }
    return { shown, source };
  });
  const findingsIndex = computed(() => {
    const list = props.findings?.() ?? EMPTY_FINDINGS;
    const oldLines = new Map<number, CodeReviewFinding[]>();
    const newLines = new Map<number, CodeReviewFinding[]>();
    for (const finding of list) {
      const target = finding.side === "old" ? oldLines : newLines;
      const bucket = target.get(finding.lineStart);
      if (bucket === undefined) {
        target.set(finding.lineStart, [finding]);
      } else {
        bucket.push(finding);
      }
    }
    return { list, oldLines, newLines };
  });
  const start = (): number => {
    const indices = projection()?.source;
    return indices
      ? Math.max(
          0,
          indices.findLastIndex((i) => i <= props.opening),
        )
      : props.opening;
  };
  const rows = (): JSX.Element => (
    <List
      each={projection()?.shown ?? props.drawing().rows}
      keyExtractor={(entry) => entry.key}
      initialScrollIndex={start()}
      estimatedItemSize={estimated}
      testID="workspace-diff"
      ref={(node) => {
        listNode = node;
        place.ref(node);
      }}
      scrollEventThrottle={onWindows ? 16 : undefined}
      onScroll={onWindows ? glide.onScroll : undefined}
      onScrollEnd={() => {
        const source = projection()?.source;
        place.keep((index) => source?.[index] ?? index);
      }}
      style={
        wrap
          ? { ...grow, minHeight: 0 }
          : {
              height: "100%",
              minWidth: "100%",
              ...(props.code() === 0 ? {} : { width: props.code() }),
            }
      }
      contentStyle={{ paddingVertical: space[4] }}
      header={
        <If when={!wrap}>
          <Ruler text={props.drawing().widest} onWidth={props.onWidth} />
        </If>
      }
    >
      {(item) => {
        const rowView = (
          <If
            when={item().heading !== undefined}
            else={
              <If
                when={item().hidden}
                else={
                  <If when={item().pair}>
                    {(pair) => {
                      const canAnnotate = state.canAnnotateDiff();
                      const canEdit = (): boolean =>
                        state.edit !== undefined &&
                        !props.deleted() &&
                        !props.view().binary;
                      const editAt = (targetLine: number): void => {
                        state.change.set(Math.max(0, pair().stop));
                        void state.edit?.(props.view().path, targetLine);
                      };
                      const pickRow = (
                        one: Row,
                        side: DiffSideChoice,
                      ): void => {
                        if (one.hunk === undefined || one.row === undefined) {
                          return;
                        }
                        state.pickDiffLine({
                          hunk: one.hunk,
                          row: one.row,
                          side,
                        });
                      };
                      const rowSelected = (
                        one: Row,
                        renderSide?: "old" | "new",
                      ): boolean =>
                        one.hunk !== undefined &&
                        one.row !== undefined &&
                        isRowInSelection(
                          state.annotation()?.selection,
                          one.hunk,
                          one.row,
                          one.sign,
                          renderSide,
                        );
                      const rowFindings = (): readonly CodeReviewFinding[] => {
                        const index = findingsIndex();
                        if (index.list.length === 0) {
                          return EMPTY_FINDINGS;
                        }
                        const newLine = split
                          ? (pair().right?.new ?? null)
                          : (pair().left?.new ?? null);
                        const oldLine = pair().left?.old ?? null;
                        const oldMatches =
                          oldLine !== null
                            ? index.oldLines.get(oldLine)
                            : undefined;
                        const newMatches =
                          newLine !== null
                            ? index.newLines.get(newLine)
                            : undefined;
                        if (
                          oldMatches === undefined &&
                          newMatches === undefined
                        ) {
                          return EMPTY_FINDINGS;
                        }
                        if (oldMatches === undefined) {
                          return newMatches ?? EMPTY_FINDINGS;
                        }
                        if (newMatches === undefined) {
                          return oldMatches;
                        }
                        return index.list.filter((f) =>
                          f.side === "old"
                            ? f.lineStart === oldLine
                            : f.lineStart === newLine,
                        );
                      };
                      return (
                        <View
                          style={{
                            ...(wrap
                              ? { width: "100%" }
                              : { minWidth: "100%" }),
                          }}
                        >
                          <View
                            style={{
                              ...row,
                              alignItems: "stretch",
                              ...(wrap
                                ? { width: "100%" }
                                : { minWidth: "100%" }),
                            }}
                          >
                            <If
                              when={split}
                              else={
                                <If when={pair().left}>
                                  {(left) => (
                                    <DiffLine
                                      line={left()}
                                      wrap={wrap}
                                      testID={`workspace-line-${pair().index}`}
                                      selected={rowSelected(left())}
                                      annotateTestID={
                                        canAnnotate
                                          ? `workspace-annotate-${pair().index}`
                                          : undefined
                                      }
                                      annotateLabel={
                                        canAnnotate
                                          ? lineAnnotateLabel(left())
                                          : undefined
                                      }
                                      onAnnotate={
                                        canAnnotate
                                          ? (): void => {
                                              pickRow(left(), "auto");
                                            }
                                          : undefined
                                      }
                                      onEdit={
                                        canEdit()
                                          ? (): void => {
                                              editAt(pair().target);
                                            }
                                          : undefined
                                      }
                                    />
                                  )}
                                </If>
                              }
                            >
                              <View
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  borderRightWidth: 1,
                                  borderColor: c().border,
                                }}
                              >
                                <If when={pair().left}>
                                  {(left) => (
                                    <DiffLine
                                      line={left()}
                                      side="old"
                                      wrap
                                      testID={`workspace-left-${pair().index}`}
                                      selected={rowSelected(left(), "old")}
                                      annotateTestID={
                                        canAnnotate
                                          ? `workspace-annotate-left-${pair().index}`
                                          : undefined
                                      }
                                      annotateLabel={
                                        canAnnotate
                                          ? lineAnnotateLabel(left(), "old")
                                          : undefined
                                      }
                                      onAnnotate={
                                        canAnnotate
                                          ? (): void => {
                                              pickRow(left(), "old");
                                            }
                                          : undefined
                                      }
                                      onEdit={
                                        canEdit()
                                          ? (): void => {
                                              editAt(pair().target);
                                            }
                                          : undefined
                                      }
                                    />
                                  )}
                                </If>
                              </View>
                              <View style={{ flex: 1, minWidth: 0 }}>
                                <If when={pair().right}>
                                  {(right) => (
                                    <DiffLine
                                      line={right()}
                                      side="new"
                                      wrap
                                      testID={`workspace-right-${pair().index}`}
                                      selected={rowSelected(right(), "new")}
                                      annotateTestID={
                                        canAnnotate
                                          ? `workspace-annotate-right-${pair().index}`
                                          : undefined
                                      }
                                      annotateLabel={
                                        canAnnotate
                                          ? lineAnnotateLabel(right(), "new")
                                          : undefined
                                      }
                                      onAnnotate={
                                        canAnnotate
                                          ? (): void => {
                                              pickRow(right(), "new");
                                            }
                                          : undefined
                                      }
                                      onEdit={
                                        canEdit()
                                          ? (): void => {
                                              editAt(
                                                right().new ?? pair().target,
                                              );
                                            }
                                          : undefined
                                      }
                                    />
                                  )}
                                </If>
                              </View>
                            </If>
                          </View>
                          <If when={rowFindings().length > 0}>
                            <Each of={rowFindings()} key={(f) => f.id}>
                              {(finding) => (
                                <ReviewFindingCard
                                  finding={finding()}
                                  selected={
                                    props.isFindingSelected?.(finding().id) ??
                                    false
                                  }
                                  onToggle={() =>
                                    props.onToggleFinding?.(finding().id)
                                  }
                                  onDismiss={() =>
                                    props.onDismissFinding?.(finding())
                                  }
                                />
                              )}
                            </Each>
                          </If>
                        </View>
                      );
                    }}
                  </If>
                }
              >
                <Button
                  label={uiText("workspaceExpandLines", {
                    count: item().hidden ?? 0,
                  })}
                  icon="expandAll"
                  size={control.md}
                  tone="ghost"
                  labelVariant="caption"
                  onPress={() => {
                    expanded.update((current) =>
                      new Set(current).add(item().key),
                    );
                  }}
                />
              </If>
            }
          >
            <View
              style={{
                flexDirection: "row",
                backgroundColor: c().surface,
                minWidth: "100%",
              }}
            >
              <Label
                variant="caption"
                mono
                tone="muted"
                style={{
                  ...(wrap ? { flex: 1, minWidth: 0 } : whole),
                  paddingHorizontal: space[8],
                  paddingVertical: space[2],
                }}
              >
                {item().heading ?? ""}
              </Label>
            </View>
          </If>
        );
        return onWindows ? (
          <View onWheel={glide.onWheel}>{rowView}</View>
        ) : (
          rowView
        );
      }}
    </List>
  );
  // A gesture over a line must reach the vertical scroller first, including when
  // the horizontal range is zero. Let the outer viewport handle wide code.
  return (
    <Selectable style={{ ...grow, minHeight: 0 }}>
      <If
        when={wrap}
        else={
          <Scroll horizontal style={{ ...grow, minHeight: 0 }}>
            {rows()}
          </Scroll>
        }
      >
        {rows()}
      </If>
    </Selectable>
  );
}

/** The `+N −M` of a diff, as its header shows them. */
export function DiffCounts(props: { view: WorkspaceDiffView }): JSX.Element {
  const counts = countsOf(props.view);
  return (
    <View style={{ ...row, gap: space[8], flexShrink: 0 }}>
      <If when={!props.view.binary}>
        <Label variant="small" mono weight={weight.strong} tone="green">
          {`+${counts.plus}`}
        </Label>
        <Label variant="small" mono weight={weight.strong} tone="red">
          {`−${counts.minus}`}
        </Label>
      </If>
    </View>
  );
}
