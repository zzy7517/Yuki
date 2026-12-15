import type {
  WorkspaceDiffHunk,
  WorkspaceDiffView,
  WorkspaceFileView,
} from "@eta/client-contracts";
import type { JSX, TextStyle } from "nsh";
import { Scroll, View } from "nsh";
import { colors, Icon, Label, row } from "../../components";
import { icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { countsOf } from "./workspace-tree";

/*
 * One file's diff, and one file's words, as the workspace panel shows them: a line of the file
 * to a row, with the old and the new line numbers at its left, a row that arrived on green and
 * one that left on red. A long line runs on and the file scrolls sideways: it does not fold.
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
function Line(props: { line: Row; testID: string }) {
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
      {number(line.old)}
      {number(line.new)}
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
        style={whole}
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

/** One file's diff: each hunk under its `@@` line. */
export function WorkspaceDiff(props: { view: WorkspaceDiffView }) {
  const c = colors();
  const view = props.view;
  /** Each hunk with its `@@` line, and where its rows start among the file's. */
  const hunks = (() => {
    let first = 0;
    return view.hunks.map((hunk) => {
      const rows = rowsOfHunk(hunk);
      const drawn = { heading: hunkHeading(hunk), rows, first };
      first += rows.length;
      return drawn;
    });
  })();
  return (
    <Scroll horizontal>
      <View
        testID="workspace-diff"
        style={{ paddingVertical: space[4], minWidth: "100%" }}
      >
        <If when={view.binary}>
          <View
            style={{
              ...row,
              gap: space[8],
              alignItems: "center",
              paddingVertical: space[8],
            }}
          >
            <Icon name="file" size={icon.sm} tone="muted" />
            <Label variant="small" tone="muted">
              {uiText("workspaceFileBinary")}
            </Label>
          </View>
        </If>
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
              <Each of={hunk().rows}>
                {(line, at) => (
                  <Line
                    line={line()}
                    testID={`workspace-line-${hunk().first + at()}`}
                  />
                )}
              </Each>
            </View>
          )}
        </Each>
        <If when={view.truncated}>
          <More text={uiText("workspaceDiffTooBig")} />
        </If>
      </View>
    </Scroll>
  );
}

/** One file's words, each with its line number in the old column. */
export function WorkspaceFile(props: { file: WorkspaceFileView }) {
  const file = props.file;
  return (
    <Scroll horizontal>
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
