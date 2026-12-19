import type {
  WorkspaceDiffHunk,
  WorkspaceDiffView,
  WorkspaceFileView,
} from "@eta/client-contracts";
import type { JSX, TextStyle } from "nsh";
import type { WorkspaceState } from "./workspace-state";
import {
  type ListRef,
  cleanup,
  effect,
  keymap,
  List,
  Scroll,
  signal,
  View,
} from "nsh";
import { Button, colors, grow, Label, row } from "../../components";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { countsOf } from "./workspace-tree";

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
const gutter = numberWidth * 2 + signWidth + space[8] * 3;

/** One row of a file, as it is drawn: where it is in the old and the new file, and its words. */
interface Row {
  old: number | null;
  new: number | null;
  sign: "" | "+" | "-";
  text: string;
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

/** One row: its numbers, its sign and its text, on the ground of what it did. */
function Line(props: {
  line: Row;
  testID: string;
  wrap?: boolean;
  side?: "old" | "new";
}) {
  const c = colors();
  const line = props.line;
  const added = line.sign === "+";
  const removed = line.sign === "-";
  const number = (value: number | null): JSX.Element => (
    <Label
      variant="caption"
      mono
      tone="faint"
      style={{ width: numberWidth, textAlign: "right", flexShrink: 0 }}
    >
      {value === null ? "" : String(value)}
    </Label>
  );
  return (
    <View
      testID={props.testID}
      style={{
        ...row,
        ...(props.wrap ? { flex: 1, minWidth: 0 } : {}),
        alignItems: "baseline",
        gap: space[8],
        minHeight: space[20],
        backgroundColor: added
          ? c().greenFill
          : removed
            ? c().redFill
            : undefined,
      }}
    >
      <If when={props.side !== "new"}>{number(line.old)}</If>
      <If when={props.side !== "old"}>{number(line.new)}</If>
      <Label
        variant="small"
        mono
        weight={weight.strong}
        tone={added ? "green" : removed ? "red" : "faint"}
        style={{ width: signWidth, flexShrink: 0 }}
      >
        {line.sign}
      </Label>
      <Label
        variant="small"
        mono
        tone={added ? "green" : removed ? "red" : "ink"}
        style={props.wrap ? { flex: 1, minWidth: 0 } : whole}
      >
        {line.text === "" ? " " : line.text}
      </Label>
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
 * nothing, that the list above sizes itself to. Measured once per file, so the wide rows below
 * do not widen the scroller as they come and narrow it as they go.
 */
function Ruler(props: { text: string; onWidth: (width: number) => void }) {
  return (
    <View style={{ height: 0, overflow: "hidden", flexDirection: "row" }}>
      <View
        ref={(node) => {
          void node.measure().then((size) => {
            if (size) props.onWidth(Math.ceil(size.bounds.size.width) + gutter);
          });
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

/** How wide a text is in the code's own columns: a wide character (a Han one) takes two. */
function columnsOf(text: string) {
  let columns = 0;
  for (const character of text)
    columns += (character.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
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
  const hunks = view.hunks.map((hunk) => {
    const rows = rowsOfHunk(hunk);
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
}

/** What one view and one mode draw: the rows, where each stop is among them, and the widest
 * line (the width the code needs when it does not wrap). Worked out once per view: a diff of
 * 2500 rows is worth more than once a frame, and its rows keep their identity as it scrolls. */
interface Drawing {
  count: number;
  rows: Drawn[];
  stops: number[];
  widest: string;
}

const drawings = new WeakMap<
  WorkspaceDiffView,
  { normal: Drawing; split: Drawing }
>();

function drawingOf(view: WorkspaceDiffView, split: boolean): Drawing {
  let both = drawings.get(view);
  if (!both) {
    both = { normal: draw(view, false), split: draw(view, true) };
    drawings.set(view, both);
  }
  return split ? both.split : both.normal;
}

function draw(view: WorkspaceDiffView, split: boolean): Drawing {
  const { hunks, count } = reviewRows(view, split);
  const rows: Drawn[] = [];
  const stops: number[] = [];
  let widest = "";
  let wide = 0;
  for (const hunk of hunks) {
    rows.push({ key: `h${rows.length}`, heading: hunk.heading });
    for (const pair of hunk.pairs) {
      if (pair.anchor) stops[pair.stop] = rows.length;
      const text = (split ? (pair.left ?? pair.right)! : pair.left!).text;
      const columns = columnsOf(text);
      if (columns > wide) {
        wide = columns;
        widest = text;
      }
      rows.push({ key: `r${rows.length}`, pair });
    }
  }
  return { count, rows, stops, widest };
}

/** How tall a row is before it is measured: one line of the code's small text. */
const estimated = space[20];
const splitAt = 520;

export function WorkspaceDiff(props: {
  view: WorkspaceDiffView;
  state: WorkspaceState;
}) {
  const { state, view } = props;
  const width = signal(0);
  const wide = () => width() >= splitAt;
  const mode = () =>
    wide() && state.split() ? "split" : state.wrap() ? "wrap" : "normal";
  const deleted = () =>
    view.change === "deleted" ||
    state.activeStatus()?.changes.find((one) => one.path === view.path)
      ?.change === "deleted";
  const c = colors();
  const split = () => mode() === "split";
  const wrap = () => mode() !== "normal";
  const unified = drawingOf(view, false);
  const { count } = unified;
  const current = () => Math.min(state.change(), Math.max(0, count - 1));
  const jump = signal(0);
  function go(to: number) {
    if (!count) return;
    state.change.set((to + count) % count);
    jump.update((n) => n + 1);
  }
  keymap.bind({
    f7: () => go(current() + 1),
    "shift+f7": () => go(current() - 1),
  });
  // Where the code's widest line ends, once the platform has laid it out.
  const code = signal(0);
  const place = keeper(state);
  // The row the list is made at: where the reader left this file, or the change they jump
  // to. A list draws the rows near its viewport, so one made at a row has it from the first
  // frame; a jump makes the list anew at the row it names, and a mode change (whose rows are
  // another height) at the row the reader is on.
  const at = (stop = current()) => drawingOf(view, split()).stops[stop] ?? 0;
  const opening = signal(place.start(at()));
  const made = signal(0);
  function jumpTo(stop: number) {
    opening.set(at(stop));
    made.update((n) => n + 1);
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
      <If when={view.binary}>
        <More text={uiText("workspaceFileBinary")} />
      </If>
      <If when={deleted()}>
        <More text={uiText("workspaceDeleted")} />
      </If>
      <If when={view.truncated}>
        <More text={uiText("workspaceDiffTooBig")} />
      </If>
      <If when={!view.binary && !count && !deleted() && !view.truncated}>
        <More
          text={uiText(
            state.opened()?.committed
              ? "workspaceMetadata"
              : "workspaceNoChange",
          )}
        />
      </If>
      <If when={!view.binary}>
        <View
          style={{
            ...row,
            gap: space[4],
            paddingHorizontal: space[4],
            flexShrink: 0,
          }}
        >
          <If when={count > 0}>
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
            <Label mono variant="caption">{`${current() + 1}/${count}`}</Label>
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
            <If when={wide()}>
              <Button
                size={control.md}
                tone="ghost"
                label={uiText(
                  state.split() ? "workspaceUnified" : "workspaceSplit",
                )}
                onPress={() => state.split.set(!state.split())}
              />
            </If>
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
                  view.path,
                  unified.rows.find(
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
              drawing={split() ? drawingOf(view, true) : unified}
              split={split()}
              wrap={wrap()}
              code={() => code()}
              onWidth={(width) => {
                if (width !== code()) code.set(width);
              }}
              place={place}
              opening={opening()}
              deleted={deleted}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

/**
 * A reader's place in one file: the row at the top of it, kept in the panel's state for the
 * next time the file is opened, and given to the list it is drawn in as the row it opens at.
 */
function keeper(state: WorkspaceState) {
  let list: ListRef | undefined;
  return {
    ref: (node: ListRef) => {
      list = node;
    },
    /** The row to open at: where they left, or the first of what they asked to see. */
    start(fallback: number) {
      return state.place() ?? fallback;
    },
    /** Where it came to rest: what their eyes are on, for the next time. */
    keep() {
      void list?.measureScrollPosition().then((at) => {
        if (at) state.rememberPlace(at.index);
      });
    },
  };
}

/** One view's rows in one mode: the scroller around them, its sideways range, and the list. */
function Lines(props: {
  view: WorkspaceDiffView;
  state: WorkspaceState;
  drawing: Drawing;
  split: boolean;
  wrap: boolean;
  /** The code's own width, once its widest line is laid out. */
  code: () => number;
  onWidth: (width: number) => void;
  place: ReturnType<typeof keeper>;
  /** The row it is made at: the first frame shows the reader's place, or their jump's. */
  opening: number;
  deleted: () => boolean;
}) {
  const { state, view, drawing, split, wrap, place } = props;
  const c = colors();
  const rows = () => (
    <List
      each={drawing.rows}
      keyExtractor={(row) => row.key}
      initialScrollIndex={props.opening}
      estimatedItemSize={estimated}
      testID="workspace-diff"
      ref={place.ref}
      onScrollEnd={place.keep}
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
          <Ruler text={drawing.widest} onWidth={props.onWidth} />
        </If>
      }
    >
      {(item) => {
        const one = item();
        if (one.heading !== undefined)
          return (
            <View
              style={{
                flexDirection: "row",
                backgroundColor: c().selected,
                minWidth: "100%",
              }}
            >
              <Label
                variant="caption"
                mono
                tone="muted"
                style={{
                  ...whole,
                  paddingHorizontal: space[8],
                  paddingVertical: space[2],
                }}
              >
                {one.heading}
              </Label>
            </View>
          );
        const pair = one.pair!;
        const body = (
          <View
            style={{
              ...row,
              alignItems: "stretch",
              minWidth: "100%",
            }}
          >
            <If
              when={split}
              else={
                <Line
                  line={pair.left!}
                  wrap={wrap}
                  testID={`workspace-line-${pair.index}`}
                />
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
                <If when={pair.left}>
                  {(item) => (
                    <Line
                      line={item()}
                      side="old"
                      wrap
                      testID={`workspace-left-${pair.index}`}
                    />
                  )}
                </If>
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <If when={pair.right}>
                  {(item) => (
                    <Line
                      line={item()}
                      side="new"
                      wrap
                      testID={`workspace-right-${pair.index}`}
                    />
                  )}
                </If>
              </View>
            </If>
          </View>
        );
        return (
          <View
            onPress={
              props.deleted() || view.binary
                ? undefined
                : () => {
                    state.change.set(Math.max(0, pair.stop));
                    void state.edit(view.path, pair.target);
                  }
            }
            style={{
              flexDirection: "row",
              cursor: props.deleted() ? undefined : "pointer",
            }}
            hoverStyle={{ backgroundColor: c().selected }}
          >
            {body}
          </View>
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
  state?: WorkspaceState;
}) {
  const file = props.file;
  // The code's width, once its widest line is laid out, and the words themselves.
  const code = signal(0);
  const place = keeper(props.state!);
  let widest = "";
  let wide = 0;
  for (const line of file.lines) {
    const columns = columnsOf(line);
    if (columns > wide) {
      wide = columns;
      widest = line;
    }
  }
  return (
    <Scroll horizontal style={{ ...grow, minHeight: 0 }}>
      <List
        each={file.lines}
        keyExtractor={(_, index) => String(index)}
        initialScrollIndex={place.start(0)}
        estimatedItemSize={estimated}
        testID="workspace-file"
        ref={place.ref}
        onScrollEnd={place.keep}
        style={{
          height: "100%",
          minWidth: "100%",
          ...(code() === 0 ? {} : { width: code() }),
        }}
        contentStyle={{ paddingVertical: space[4] }}
        header={
          <Ruler
            text={widest}
            onWidth={(width) => {
              if (width !== code()) code.set(width);
            }}
          />
        }
        footer={
          <If when={file.truncated}>
            <More text={uiText("workspaceFileTooBig")} />
          </If>
        }
        empty={
          <Label variant="small" tone="muted" style={{ padding: space[8] }}>
            {uiText("workspaceEmptyFile")}
          </Label>
        }
      >
        {(text, at) => (
          <Line
            line={{ old: at() + 1, new: null, sign: "", text: text() }}
            testID={`workspace-file-line-${at()}`}
          />
        )}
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
