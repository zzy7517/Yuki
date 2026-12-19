import type {
  WorkspaceDiffHunk,
  WorkspaceDiffView,
  WorkspaceFileView,
} from "@eta/client-contracts";
import { diffWordsWithSpace } from "diff";
import { Segmented } from "../../ui/tabs";
import { mix } from "../../components/palettes";
import type { JSX, TextStyle } from "nsh";
import type { WorkspacePlaceKind, WorkspaceState } from "./workspace-state";
import {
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
import { onWindows } from "../../app/platform";
import { Button, colors, focusRing, grow, Label, row } from "../../components";
import { wheelScroll } from "../../components/scroll-follow";
import { border, control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  isRowInSelection,
  lineAnnotateLabel,
  type DiffSideChoice,
} from "./workspace-annotation";
import { countsOf } from "./workspace-tree";

export type FileViewState = Pick<
  WorkspaceState,
  "opened" | "place" | "rememberPlace"
>;
export type DiffState = FileViewState &
  Pick<
    WorkspaceState,
    | "activeStatus"
    | "annotateCurrent"
    | "annotation"
    | "canAnnotateDiff"
    | "change"
    | "edit"
    | "pickDiffLine"
    | "split"
    | "wrap"
  >;

/*
 * One file's diff, and one file's words, as the workspace panel shows them: a line of the file
 * to a row, with the old and the new line numbers at its left, a row that arrived on green and
 * one that left on red. Unified rows can wrap or scroll sideways. Split rows wrap in their column.
 *
 * Both are a virtualized `List`: a file of 8000 lines and a diff of 2500 rows draw the rows near
 * the viewport and keep the ones above and below, so opening one is a frame's work and not
 * thousands, and the rows it keeps out are exactly as tall as the ones it draws. Where the code
 * does not wrap, the list is as wide as its widest line, measured once by a zero-height ruler
 * row, so the sideways scroller never changes width as rows come and go.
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

/** One row of a file, as it is drawn: where it is in the old and the new file, and its words. */
interface Row {
  old: number | null;
  new: number | null;
  sign: "" | "+" | "-";
  text: string;
  compare?: string;
  hunk?: number;
  row?: number;
}

/**
 * A hunk's rows with their line numbers counted: a row both files have moves both counts on, a
 * row that arrived only the new file's, one that left only the old file's.
 */
export function rowsOfHunk(hunk: WorkspaceDiffHunk): Row[] {
  let old = hunk.oldStart;
  let fresh = hunk.newStart;
  return hunk.lines.map((line): Row => {
    const row: Row = {
      old: line.kind === "add" ? null : old,
      new: line.kind === "del" ? null : fresh,
      sign: line.kind === "context" ? "" : line.kind === "add" ? "+" : "-",
      text: line.text,
    };
    if (line.kind !== "add") old += 1;
    if (line.kind !== "del") fresh += 1;
    return row;
  });
}

/** The `@@` line git wrote for a hunk, with the words that followed it. */
export function hunkHeading(hunk: WorkspaceDiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.heading}`;
}

/** Word comparison runs only for visible, short pairs. Keep the original string for layout and navigation. */
function inlineParts(line: Row) {
  if (!line.compare || line.text.length + line.compare.length > 2000)
    return undefined;
  const removed = line.sign === "-";
  const changes = diffWordsWithSpace(
    removed ? line.text : line.compare,
    removed ? line.compare : line.text,
    { maxEditLength: 256 },
  );
  if (
    !changes?.some((part) => !part.added && !part.removed && part.value.trim())
  )
    return undefined;
  return changes.filter((part) => (removed ? !part.added : !part.removed));
}

/** One row: its numbers, its sign and its text, on the ground of what it did. */
function Line(props: {
  line: Row;
  testID: string;
  wrap?: boolean;
  side?: "old" | "new";
  selected?: boolean;
  annotateTestID?: string;
  annotateLabel?: string;
  onAnnotate?: () => void;
  onEdit?: () => void;
}) {
  const c = colors();
  const parts = computed(() => inlineParts(props.line));
  const added = () => props.line.sign === "+";
  const removed = () => props.line.sign === "-";
  const chosen = () => Boolean(props.selected);
  const number = (value: () => number | null): JSX.Element => (
    <Label
      variant="caption"
      mono
      tone={chosen() ? "ink" : "faint"}
      style={{ width: numberWidth, textAlign: "right", flexShrink: 0 }}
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
      style={{ width: signWidth, flexShrink: 0 }}
    >
      {props.line.sign}
    </Label>
  );
  const codeLabel = (): JSX.Element => (
    <Label
      variant="small"
      mono
      style={props.wrap ? { flex: 1, minWidth: 0 } : whole}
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
        ...(props.wrap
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
          <>
            <If when={props.side !== "new"}>{number(() => props.line.old)}</If>
            <If when={props.side !== "old"}>{number(() => props.line.new)}</If>
            {signLabel()}
          </>
        }
      >
        {(onAnnotate) => (
          <View
            role="button"
            testID={props.annotateTestID}
            accessibilityLabel={props.annotateLabel ?? ""}
            accessibilityState={{ selected: chosen() }}
            onPress={() => onAnnotate()()}
            hoverStyle={{ backgroundColor: c().selected }}
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              ...row,
              alignItems: "baseline",
              gap: space[8],
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            <If when={props.side !== "new"}>{number(() => props.line.old)}</If>
            <If when={props.side !== "old"}>{number(() => props.line.new)}</If>
            {signLabel()}
          </View>
        )}
      </If>
      <If when={props.onEdit} else={codeLabel()}>
        {(onEdit) => (
          <View
            onPress={() => onEdit()()}
            hoverStyle={{ backgroundColor: c().selected }}
            style={
              props.wrap
                ? {
                    ...row,
                    alignItems: "baseline",
                    flex: 1,
                    minWidth: 0,
                    cursor: "pointer",
                  }
                : {
                    ...row,
                    alignItems: "baseline",
                    flexGrow: 1,
                    flexShrink: 0,
                    cursor: "pointer",
                  }
            }
          >
            {codeLabel()}
          </View>
        )}
      </If>
    </View>
  );
}

/** A note under what is shown: that there is more of it. */
function More(props: { text: string }) {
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
function Ruler(props: { text: string; onWidth: (width: number) => void }) {
  const report = (width: number) => props.onWidth(Math.ceil(width) + gutter);
  return (
    <View style={{ height: 0, overflow: "hidden", flexDirection: "row" }}>
      <View
        ref={(node) => {
          void node.measure().then((size) => {
            if (size) report(size.bounds.size.width);
          });
        }}
        onLayout={(event) => report(event.bounds.size.width)}
        style={{ alignSelf: "flex-start", flexDirection: "row" }}
      >
        <Label variant="small" mono style={whole}>
          {props.text}
        </Label>
      </View>
    </View>
  );
}

/** How wide a text is in the code's own columns: tabs advance to 8-column stops, CJK takes two. */
function columnsOf(text: string) {
  let columns = 0;
  for (const character of text) {
    if (character === "\t") columns += 8 - (columns % 8);
    else columns += (character.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  }
  return columns;
}

/** One pair of a diff as it is drawn: the line that left, the one that arrived, both, or neither. */
type Pair = {
  left?: Row;
  right?: Row;
  target: number;
  stop: number;
  anchor: boolean;
  index: number;
};

/** Each run of additions/deletions is one navigation stop, even inside a single Git hunk. */
export function reviewRows(view: WorkspaceDiffView, split: boolean) {
  let stop = -1;
  let index = 0;
  const hunks = view.hunks.map((hunk, hunkIndex) => {
    const rows = rowsOfHunk(hunk).map(
      (one, rowIndex): Row => ({ ...one, hunk: hunkIndex, row: rowIndex }),
    );
    const pairs: Pair[] = [];
    let next = Math.max(1, hunk.newStart);
    for (let i = 0; i < rows.length; ) {
      const first = rows[i]!;
      if (!first.sign) {
        pairs.push({
          left: first,
          right: first,
          target: first.new!,
          stop,
          anchor: false,
          index: index++,
        });
        next = first.new! + 1;
        i++;
        continue;
      }
      stop++;
      let end = i + 1;
      while (end < rows.length && rows[end]!.sign) end++;
      const block = rows.slice(i, end);
      const old = block.filter((r) => r.sign === "-");
      const fresh = block.filter((r) => r.sign === "+");
      for (let j = 0; j < Math.min(old.length, fresh.length); j++) {
        const before = old[j],
          after = fresh[j];
        if (before && after) {
          before.compare = after.text;
          after.compare = before.text;
        }
      }
      const count = split ? Math.max(old.length, fresh.length) : block.length;
      for (let j = 0; j < count; j++) {
        const left = split ? old[j] : block[j];
        const right = split ? fresh[j] : undefined;
        pairs.push({
          ...(left ? { left } : {}),
          ...(right ? { right } : {}),
          target: right?.new ?? left?.new ?? next,
          stop,
          anchor: j === 0,
          index: index++,
        });
      }
      next += fresh.length;
      i = end;
    }
    return { heading: hunkHeading(hunk), pairs };
  });
  return { hunks, count: stop + 1 };
}

/** One row the panel draws: a hunk's heading, or one pair of lines. */
interface Drawn {
  key: string;
  heading?: string;
  pair?: Pair;
  hidden?: number;
}

/** What one view and one mode draw: the rows, where each stop is among them, and the widest
 * line (the width the code needs when it does not wrap). Worked out once per view: a diff of
 * 2500 rows is worth more than once a frame, and its rows keep their identity as it scrolls. */
interface Drawing {
  count: number;
  rows: Drawn[];
  stops: number[];
  widest: string;
  folds: Map<number, number>;
}

const drawings = new WeakMap<
  WorkspaceDiffView,
  { normal?: Drawing; split?: Drawing }
>();

function drawingOf(view: WorkspaceDiffView, split: boolean): Drawing {
  let both = drawings.get(view);
  if (!both) {
    both = {};
    drawings.set(view, both);
  }
  if (split) return (both.split ??= draw(view, true));
  return (both.normal ??= draw(view, false));
}

function draw(view: WorkspaceDiffView, split: boolean): Drawing {
  const { hunks, count } = reviewRows(view, split);
  const rows: Drawn[] = [];
  const stops: number[] = [];
  let widest = "";
  let wide = 0;
  const consider = (text: string) => {
    const columns = columnsOf(text);
    if (columns > wide) {
      wide = columns;
      widest = text;
    }
  };
  for (const hunk of hunks) {
    consider(hunk.heading);
    rows.push({ key: `h${rows.length}`, heading: hunk.heading });
    for (const pair of hunk.pairs) {
      if (pair.anchor) stops[pair.stop] = rows.length;
      const text = split ? (pair.left ?? pair.right)?.text : pair.left?.text;
      if (text !== undefined) consider(text);
      rows.push({ key: `r${rows.length}`, pair });
    }
  }
  const folds = new Map<number, number>();
  for (let i = 0; i < rows.length; ) {
    if (rows[i]?.pair?.left?.sign !== "") {
      i++;
      continue;
    }
    const start = i;
    while (rows[i]?.pair?.left?.sign === "") i++;
    if (i - start < 6) continue;
    const head = rows[start - 1]?.heading !== undefined ? start : start + 2;
    const tail =
      i === rows.length || rows[i]?.heading !== undefined ? i : i - 2;
    folds.set(head, tail - head);
  }
  return { count, rows, stops, widest, folds };
}

/** Map a visible row index between unified and split drawings of the same diff. */
function mapRow(
  fromDrawing: Drawing,
  fromIndex: number,
  toDrawing: Drawing,
): number {
  if (fromDrawing.rows.length === 0 || toDrawing.rows.length === 0) return 0;
  const clamped = Math.max(0, Math.min(fromIndex, fromDrawing.rows.length - 1));
  const at = fromDrawing.rows[clamped];
  if (!at) return 0;
  if (at.heading !== undefined) {
    let ordinal = 0;
    for (let i = 0; i < clamped; i++)
      if (fromDrawing.rows[i]?.heading !== undefined) ordinal++;
    let seen = 0;
    for (let i = 0; i < toDrawing.rows.length; i++) {
      if (toDrawing.rows[i]?.heading !== undefined) {
        if (seen === ordinal) return i;
        seen++;
      }
    }
    return 0;
  }
  const pair = at.pair;
  if (!pair) return 0;
  for (let i = 0; i < toDrawing.rows.length; i++) {
    const candidate = toDrawing.rows[i]?.pair;
    if (!candidate) continue;
    if (candidate.target >= pair.target && candidate.stop >= pair.stop)
      return i;
  }
  return Math.max(0, toDrawing.rows.length - 1);
}

const widestFiles = new WeakMap<WorkspaceFileView, string>();

function widestOf(file: WorkspaceFileView): string {
  const cached = widestFiles.get(file);
  if (cached !== undefined) return cached;
  let widest = "";
  let wide = 0;
  for (const line of file.lines) {
    const columns = columnsOf(line);
    if (columns > wide) {
      wide = columns;
      widest = line;
    }
  }
  widestFiles.set(file, widest);
  return widest;
}

/** How tall a row is before it is measured: one line of the code's small text. */
const estimated = space[20];
const splitAt = 520;

export function WorkspaceDiff(props: {
  view: WorkspaceDiffView;
  state: DiffState;
}) {
  const { state } = props;
  const view = () => props.view;
  const width = signal(0);
  const wide = () => width() >= splitAt;
  const mode = () =>
    wide() && state.split() ? "split" : state.wrap() ? "wrap" : "normal";
  const deleted = () =>
    view().change === "deleted" ||
    state.activeStatus()?.changes.find((one) => one.path === view().path)
      ?.change === "deleted";
  const split = () => mode() === "split";
  const wrap = () => mode() !== "normal";
  const unified = () => drawingOf(view(), false);
  const count = () => unified().count;
  const current = () => Math.min(state.change(), Math.max(0, count() - 1));
  const jump = signal(0);
  const folded = signal(false);
  function go(to: number) {
    const total = count();
    if (!total) return;
    state.change.set((to + total) % total);
    jump.update((n) => n + 1);
  }
  keymap.bind({
    f7: () => go(current() + 1),
    "shift+f7": () => go(current() - 1),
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
  const at = (stop = current(), isSplit = split()) =>
    drawingOf(view(), isSplit).stops[stop] ?? 0;
  let lastSplit = split();
  let lastOpening = place.start(at());
  const made = signal(0);
  function jumpTo(stop: number) {
    const row = at(stop);
    lastOpening = row;
    place.mark(row);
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
      onLayout={(event) => width.set(event.bounds.size.width)}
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
            state.opened()?.committed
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
              onPress={() => go(0)}
            />
            <Button
              size={control.md}
              tone="ghost"
              label="↑"
              tooltip={uiText("workspacePrev")}
              onPress={() => go(current() - 1)}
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
              onPress={() => go(current() + 1)}
            />
            <If when={mode() !== "split"}>
              <Button
                size={control.md}
                tone="ghost"
                label={uiText(
                  state.wrap() ? "workspaceUnwrap" : "workspaceWrap",
                )}
                onPress={() => state.wrap.set(!state.wrap())}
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
                onPress={() => folded.set(!folded())}
              />
            </If>
            <If when={wide()}>
              <Segmented
                options={[
                  { value: "unified", label: uiText("workspaceUnified") },
                  { value: "split", label: uiText("workspaceSplit") },
                ]}
                value={split() ? "split" : "unified"}
                onChange={(value) => state.split.set(value === "split")}
                height={control.md}
                labelVariant="caption"
                subtle
                boldActive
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
              onPress={() => state.annotateCurrent(current(), split())}
            />
          </If>
          <If when={!deleted()}>
            <Button
              label={uiText("workspaceOpen")}
              icon="file"
              iconOnly
              tone="plain"
              size={control.md}
              iconTestID="workspace-edit"
              onPress={() =>
                void state.edit(
                  view().path,
                  unified().rows.find(
                    (row) => row.pair?.anchor && row.pair.stop === current(),
                  )?.pair?.target ?? 1,
                )
              }
            />
          </If>
        </View>
        <Each of={[mode() + "#" + made()]} key={(key) => key}>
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
                if (width !== code()) code.set(width);
              }}
              place={place}
              opening={openingFor()}
              deleted={deleted}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

/**
 * A reader's place in one file or diff: the row at the top of it, kept in the panel's state for
 * the next time the view is opened, and given to the list it is drawn in as the row it opens at.
 */
function keeper(
  state: FileViewState | undefined,
  kind: () => WorkspacePlaceKind,
) {
  let list: ListRef | undefined;
  let generation = 0;
  return {
    ref: (node: ListRef) => {
      list = node;
    },
    /** The row to open at: where they left, or the first of what they asked to see. */
    start(fallback: number) {
      return state?.place(kind()) ?? fallback;
    },
    /** Where it came to rest: what their eyes are on, for the next time. */
    keep(sourceIndex: (index: number) => number = (index) => index) {
      if (!state) return;
      const mine = generation;
      const currentKind = kind();
      void list?.measureScrollPosition().then((at) => {
        if (at && mine === generation)
          state.rememberPlace(sourceIndex(at.index), currentKind);
      });
    },
    /** Record a programmatic jump so returning to this view lands at the jump. */
    mark(row: number) {
      ++generation;
      state?.rememberPlace(row, kind());
    },
  };
}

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
}) {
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
    if (!props.folded || !folds.size) return undefined;
    const shown: Drawn[] = [];
    const source: number[] = [];
    for (let i = 0; i < rows.length; ) {
      const entry = rows[i]!;
      const hidden = folds.get(i);
      source.push(i);
      if (hidden && !expanded().has("fold-" + entry.key)) {
        shown.push({ key: "fold-" + entry.key, hidden });
        i += hidden;
      } else {
        shown.push(entry);
        i++;
      }
    }
    return { shown, source };
  });
  const start = () => {
    const indices = projection()?.source;
    return indices
      ? Math.max(
          0,
          indices.findLastIndex((i) => i <= props.opening),
        )
      : props.opening;
  };
  const rows = () => (
    <List
      each={projection()?.shown ?? props.drawing().rows}
      keyExtractor={(row) => row.key}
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
                      const canEdit = () =>
                        !props.deleted() && !props.view().binary;
                      const editAt = (targetLine: number) => {
                        state.change.set(Math.max(0, pair().stop));
                        void state.edit(props.view().path, targetLine);
                      };
                      const pickRow = (one: Row, side: DiffSideChoice) => {
                        if (one.hunk === undefined || one.row === undefined)
                          return;
                        state.pickDiffLine({
                          hunk: one.hunk,
                          row: one.row,
                          side,
                        });
                      };
                      const rowSelected = (
                        one: Row,
                        renderSide?: "old" | "new",
                      ) =>
                        one.hunk !== undefined &&
                        one.row !== undefined &&
                        isRowInSelection(
                          state.annotation()?.selection,
                          one.hunk,
                          one.row,
                          one.sign,
                          renderSide,
                        );
                      return (
                        <View
                          onPress={
                            !canAnnotate && canEdit()
                              ? () => editAt(pair().target)
                              : undefined
                          }
                          style={{
                            ...row,
                            alignItems: "stretch",
                            ...(wrap
                              ? { width: "100%" }
                              : { minWidth: "100%" }),
                            cursor:
                              !canAnnotate && canEdit() ? "pointer" : undefined,
                          }}
                          hoverStyle={
                            !canAnnotate
                              ? { backgroundColor: c().selected }
                              : undefined
                          }
                        >
                          <If
                            when={split}
                            else={
                              <If when={pair().left}>
                                {(left) => (
                                  <Line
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
                                        ? () => pickRow(left(), "auto")
                                        : undefined
                                    }
                                    onEdit={
                                      canAnnotate && canEdit()
                                        ? () => editAt(pair().target)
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
                                  <Line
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
                                        ? () => pickRow(left(), "old")
                                        : undefined
                                    }
                                    onEdit={
                                      canAnnotate && canEdit()
                                        ? () => editAt(pair().target)
                                        : undefined
                                    }
                                  />
                                )}
                              </If>
                            </View>
                            <View style={{ flex: 1, minWidth: 0 }}>
                              <If when={pair().right}>
                                {(right) => (
                                  <Line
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
                                        ? () => pickRow(right(), "new")
                                        : undefined
                                    }
                                    onEdit={
                                      canAnnotate && canEdit()
                                        ? () =>
                                            editAt(right().new ?? pair().target)
                                        : undefined
                                    }
                                  />
                                )}
                              </If>
                            </View>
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
                  onPress={() =>
                    expanded.update((current) =>
                      new Set(current).add(item().key),
                    )
                  }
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
  );
}

/**
 * One file's words, each with its line number in the old column. Given the panel's state, a
 * reader comes back to the line they left, as they do with a diff.
 */
export function WorkspaceFile(props: {
  file: WorkspaceFileView;
  state?: FileViewState;
}) {
  const file = () => props.file;
  // The code's width, once its widest line is laid out, and the words themselves.
  const code = signal(0);
  const place = keeper(props.state, () => "file");
  const citedLine = props.state?.opened()?.line;
  let listNode: ListRef | undefined;
  const glide = wheelScroll((offset, animated) =>
    listNode?.scrollToOffset({ offset, animated }),
  );
  return (
    <Scroll horizontal style={{ ...grow, minHeight: 0 }}>
      <List
        each={file().lines}
        keyExtractor={(_, index) => String(index)}
        initialScrollIndex={
          citedLine === undefined
            ? place.start(0)
            : Math.max(0, Math.min(citedLine, file().lines.length) - 1)
        }
        estimatedItemSize={estimated}
        testID="workspace-file"
        ref={(node) => {
          listNode = node;
          place.ref(node);
        }}
        scrollEventThrottle={onWindows ? 16 : undefined}
        onScroll={onWindows ? glide.onScroll : undefined}
        onScrollEnd={() => place.keep()}
        style={{
          height: "100%",
          minWidth: "100%",
          ...(code() === 0 ? {} : { width: code() }),
        }}
        contentStyle={{ paddingVertical: space[4] }}
        header={
          <Ruler
            text={widestOf(file())}
            onWidth={(width) => {
              if (width !== code()) code.set(width);
            }}
          />
        }
        footer={
          <If when={file().truncated}>
            <More text={uiText("workspaceFileTooBig")} />
          </If>
        }
        empty={
          <Label variant="small" tone="muted" style={{ padding: space[8] }}>
            {uiText("workspaceEmptyFile")}
          </Label>
        }
      >
        {(text, at) => {
          const rowView = (
            <Line
              line={{ old: at() + 1, new: null, sign: "", text: text() }}
              selected={at() + 1 === citedLine}
              testID={`workspace-file-line-${at()}`}
            />
          );
          return onWindows ? (
            <View onWheel={glide.onWheel}>{rowView}</View>
          ) : (
            rowView
          );
        }}
      </List>
    </Scroll>
  );
}

/** The `+N −M` of a diff, as its header shows them. */
export function DiffCounts(props: { view: WorkspaceDiffView }) {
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
