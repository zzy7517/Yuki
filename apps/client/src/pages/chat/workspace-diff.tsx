import type {
  WorkspaceDiffHunk,
  WorkspaceDiffView,
  WorkspaceFileView,
} from "@eta/client-contracts";
import type { JSX, TextStyle } from "nsh";
import type { WorkspaceState } from "./workspace-state";
import {
  type ViewRef,
  type ScrollRef,
  keymap,
  signal,
  effect,
  cleanup,
  Scroll,
  View,
} from "nsh";
import {
  Button,
  colors,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { countsOf } from "./workspace-tree";

/*
 * One file's diff, and one file's words, as the workspace panel shows them: a line of the file
 * to a row, with the old and the new line numbers at its left, a row that arrived on green and
 * one that left on red. Unified rows can wrap or scroll sideways. Split rows wrap in their column.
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
    if (line.kind !== "add") {
      old += 1;
    }
    if (line.kind !== "del") {
      fresh += 1;
    }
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
}): JSX.Element {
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

/** Each run of additions/deletions is one navigation stop, even inside a single Git hunk. */
export function reviewRows(
  view: WorkspaceDiffView,
  split: boolean,
): {
  hunks: {
    heading: string;
    pairs: {
      left?: Row;
      right?: Row;
      target: number;
      stop: number;
      anchor: boolean;
      index: number;
    }[];
  }[];
  count: number;
} {
  type Pair = {
    left?: Row;
    right?: Row;
    target: number;
    stop: number;
    anchor: boolean;
    index: number;
  };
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
      while (end < rows.length && rows[end]!.sign) {
        end++;
      }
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

const splitAt = 520;

export function WorkspaceDiff(props: {
  view: WorkspaceDiffView;
  state: WorkspaceState;
}): JSX.Element {
  const { state, view } = props;
  const c = colors();
  const width = signal(0);
  const wide = (): boolean => width() >= splitAt;
  const mode = (): "normal" | "wrap" | "split" =>
    wide() && state.split() ? "split" : state.wrap() ? "wrap" : "normal";
  const deleted = (): boolean =>
    view.change === "deleted" ||
    state.activeStatus()?.changes.find((one) => one.path === view.path)
      ?.change === "deleted";
  const unified = reviewRows(view, false);
  const { count } = unified;
  const current = (): number =>
    Math.min(state.change(), Math.max(0, count - 1));
  const jump = signal(0);
  function go(to: number): void {
    if (!count) {
      return;
    }
    state.change.set((to + count) % count);
    jump.update((n) => n + 1);
  }
  keymap.bind({
    f7: () => go(current() + 1),
    "shift+f7": () => go(current() - 1),
  });
  function Rows(options: { mode: string }): JSX.Element {
    const split = options.mode === "split";
    const wrap = options.mode !== "normal";
    const { hunks } = split ? reviewRows(view, true) : unified;
    let scroll: ScrollRef | undefined;
    let origin: ViewRef | undefined;
    const marks = new Map<number, ViewRef>();
    let turn = 0;
    async function reveal(): Promise<void> {
      const mine = ++turn;
      const mark = marks.get(current());
      if (!origin || !scroll || !mark) {
        return;
      }
      const [start, at] = await Promise.all([origin.measure(), mark.measure()]);
      if (mine === turn && start && at) {
        scroll.scrollTo({
          y: Math.max(0, at.pagePosition.y - start.pagePosition.y - space[40]),
          animated: false,
        });
      }
    }
    effect(() => {
      jump();
      const timer = setTimeout(() => void reveal(), 0);
      cleanup(() => {
        ++turn;
        clearTimeout(timer);
      });
    });
    const body = (): JSX.Element => (
      <View
        ref={(node) => {
          origin = node;
        }}
        testID="workspace-diff"
        style={{
          paddingVertical: space[4],
          minWidth: "100%",
          ...(wrap ? { width: "100%" } : {}),
        }}
      >
        <Each of={hunks}>
          {(hunk) => (
            <View>
              <Label
                variant="caption"
                mono
                tone="muted"
                style={{
                  ...whole,
                  paddingHorizontal: space[8],
                  paddingVertical: space[2],
                  backgroundColor: c().selected,
                }}
              >
                {hunk().heading}
              </Label>
              <Each of={hunk().pairs}>
                {(pair) => (
                  <View
                    ref={(node) => {
                      if (pair().anchor) {
                        marks.set(pair().stop, node);
                      }
                    }}
                    onPress={
                      deleted() || view.binary
                        ? undefined
                        : (): void => {
                            state.change.set(Math.max(0, pair().stop));
                            void state.edit(view.path, pair().target);
                          }
                    }
                    style={{
                      ...row,
                      alignItems: "stretch",
                      cursor: deleted() ? undefined : "pointer",
                    }}
                    hoverStyle={{ backgroundColor: c().selected }}
                  >
                    <If
                      when={split}
                      else={
                        <Line
                          line={pair().left!}
                          wrap={wrap}
                          testID={`workspace-line-${pair().index}`}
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
                        <If when={pair().left}>
                          {(item) => (
                            <Line
                              line={item()}
                              side="old"
                              wrap
                              testID={`workspace-left-${pair().index}`}
                            />
                          )}
                        </If>
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <If when={pair().right}>
                          {(item) => (
                            <Line
                              line={item()}
                              side="new"
                              wrap
                              testID={`workspace-right-${pair().index}`}
                            />
                          )}
                        </If>
                      </View>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    );
    // A gesture over a line must reach the vertical scroller first, including when
    // the horizontal range is zero. Let the outer viewport handle wide code.
    const vertical = (): JSX.Element => (
      <SmoothScroll
        ref={(node) => {
          scroll = node;
        }}
        style={{ minWidth: "100%", height: "100%" }}
      >
        {body()}
      </SmoothScroll>
    );
    return (
      <If
        when={wrap}
        else={
          <Scroll horizontal style={{ ...grow, minHeight: 0 }}>
            {vertical()}
          </Scroll>
        }
      >
        <SmoothScroll
          ref={(node) => {
            scroll = node;
          }}
          style={{ ...grow, minHeight: 0 }}
        >
          {body()}
        </SmoothScroll>
      </If>
    );
  }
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
                  unified.hunks
                    .flatMap((h) => h.pairs)
                    .find((p) => p.anchor && p.stop === current())?.target ?? 1,
                )
              }
            />
          </If>
        </View>
        <Each of={[mode()]} key={(key) => key}>
          {(key) => <Rows mode={key()} />}
        </Each>
      </If>
    </View>
  );
}

/** One file's words, each with its line number in the old column. */
export function WorkspaceFile(props: { file: WorkspaceFileView }): JSX.Element {
  const file = props.file;
  return (
    <Scroll horizontal style={{ ...grow, minHeight: 0 }}>
      <SmoothScroll style={{ minWidth: "100%", height: "100%" }}>
        <View
          testID="workspace-file"
          style={{ paddingVertical: space[4], minWidth: "100%" }}
        >
          <If when={file.kind === "text" && file.lines.length === 0}>
            <Label variant="small" tone="muted" style={{ padding: space[8] }}>
              {uiText("workspaceEmptyFile")}
            </Label>
          </If>
          <Each of={file.lines}>
            {(text, at) => (
              <Line
                line={{ old: at() + 1, new: null, sign: "", text: text() }}
                testID={`workspace-file-line-${at()}`}
              />
            )}
          </Each>
          <If when={file.truncated}>
            <More text={uiText("workspaceFileTooBig")} />
          </If>
        </View>
      </SmoothScroll>
    </Scroll>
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
