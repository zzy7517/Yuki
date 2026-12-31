import {
  CodeEditor,
  type TextFace,
  colors,
  densityDefaults,
  Fonts,
  monoFontFamily,
  textFaces,
  textSmoothing,
} from "../../ui";

import type { WorkspaceFileView } from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  type ViewStyle,
  type JSX,
} from "nsh";
import {
  type EditorDecoration,
  type EditorDefinitionRequest,
  type EditorPosition,
  type EditorRef,
  type EditorStyles,
} from "nsh/base";

import { uiText } from "../../i18n";
import {
  enterCodeEditorFocus,
  leaveCodeEditorFocus,
} from "../../ui/behaviors/code-editor-scope";
import type { FileViewState } from "./workspace-diff";
import type { CodeLocation } from "./workspace-state";
import { baseName } from "./workspace-tree";

/** How many lines a text has: one more than its line breaks. */
function linesOf(text: string): number {
  let lines = 1;
  for (
    let at = text.indexOf("\n");
    at !== -1;
    at = text.indexOf("\n", at + 1)
  ) {
    lines++;
  }
  return lines;
}

/**
 * A file's words in nsh's `Editor`: each line with its number, coloured as its language is
 * written, and where the file can be written the keys of a code editor. Read-only, it is the
 * preview and the disk's copy in a comparison; writable, the panel's editor.
 *
 * The text is the panel's and the editor's own at once: what a reader types is reported at once
 * (`onChange`, the whole text) and comes straight back as `value`, which the editor recognises
 * and leaves alone, so the caret, the scroll and the undo history outlive every re-render. A
 * text the panel sets from elsewhere (the disk's, after a reload) is not an edit of this
 * editor's: it is shown in an editor made anew, where undo cannot bring back what was given up,
 * and the reader is where they were in the file.
 */
export function WorkspaceCode(props: {
  file: WorkspaceFileView;
  /** Whether the reader can change the text. */
  editable: boolean;
  /** The text, which the panel keeps. */
  value: () => string;
  onChange?: (text: string) => void;
  /** What a screen reader calls the editor. */
  label?: string;
  testID?: string;
  /** Keeps where the reader last was in this file, for their return. */
  state?: FileViewState;
  /** The line (from 1) a reference named: the editor opens on it and marks it. */
  line?: number;
  position?: () => CodeLocation | undefined;
  active?: (() => boolean) | undefined;
  onEditorFocus?: (focused: boolean) => void;
  onCaret?: (point: EditorPosition) => void;
  onDefinition?: ((point: EditorPosition) => void) | undefined;
  /** The editor takes the focus when it is made. */
  autoFocus?: boolean;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const fonts = Fonts();
  const density = densityDefaults();
  const face = (): TextFace => textFaces()(density().text);
  const text = computed(props.value);
  // The cited line, from 0. A reference may name a line the file no longer has, and for a line
  // past the end the editor keeps its place and logs a warning.
  const named = props.line;
  const initial =
    named !== undefined && named >= 1
      ? Math.min(named, linesOf(text())) - 1
      : undefined;
  const cited = signal(initial);
  const marks = computed((): EditorDecoration[] => {
    const line = cited();
    return line === undefined
      ? []
      : [
          {
            range: {
              start: { line, column: 0 },
              end: { line, column: 0 },
            },
            lineStyle: { backgroundColor: c().selected },
          },
        ];
  });
  /** How many editors were made here: the first shows the text it opened on, each one after
   * it a text the panel set from elsewhere. */
  const made = signal(0);
  /** What the editor was last given or reported. The panel setting another is what makes the
   * next one. */
  let known = text();
  let editor: EditorRef | undefined;
  let focused = false;
  let alive = true;
  cleanup(() => {
    alive = false;
    if (focused) {
      focused = false;
      leaveCodeEditorFocus();
    }
  });
  effect(() => {
    const now = text();
    if (now === known) {
      return;
    }
    known = now;
    made.update((count) => count + 1);
  });
  function reveal(ref: EditorRef, location: CodeLocation): void {
    const lines = untracked(text).split("\n");
    const line = Math.min(location.line, lines.length) - 1;
    const point = {
      line,
      column: Math.min(location.column, lines[line]?.length ?? 0),
    };
    cited.set(line);
    ref.setSelections([{ anchor: point, head: point }]);
    ref.revealPosition(point, true);
    if (!props.active || untracked(props.active)) {
      ref.focus();
    }
  }
  effect(() => {
    const location = props.position?.();
    if (editor && location) {
      reveal(editor, location);
    }
  });
  const opened = (ref: EditorRef): void => {
    const replaced = made() > 0;
    // A view opens on the line a reference named, else where the reader last was in this file.
    // Under a text set from elsewhere they keep that place and not the caret: it was in words
    // that are gone.
    const back = props.state?.place("file");
    const last = linesOf(text()) - 1;
    const location = props.position?.();
    if (!replaced && location) {
      reveal(ref, location);
    } else if (!replaced && initial !== undefined) {
      ref.goToLine(initial);
      if (props.autoFocus === true) {
        ref.focus();
      }
    } else if (back !== undefined && back > 0) {
      ref.goToLine(Math.min(back, last));
    }
    if (replaced && focused) {
      ref.focus();
    }
  };
  // The neutral parts take the palette's colours; the syntax colours are the editor's own,
  // light or dark as the app is.
  const look = computed(
    (): EditorStyles => ({
      line: { color: c().ink, fontSmoothing: textSmoothing() },
      lineNumber: { color: c().faint },
      activeLineNumber: { color: c().ink },
      activeLine: { backgroundColor: c().selectedSoft },
      caret: { backgroundColor: c().ink },
      placeholder: { color: c().faint },
    }),
  );
  return (
    <Each of={[made()]}>
      {() => (
        <CodeEditor
          ref={(ref: EditorRef | null) => {
            if (ref === null || ref === editor) {
              return;
            }
            editor = ref;
            opened(ref);
          }}
          testID={props.testID}
          accessibilityLabel={props.label}
          value={text()}
          readOnly={!props.editable}
          onValueChange={(value) => {
            known = value;
            props.onChange?.(value);
          }}
          onSelectionChange={({ selections }) => {
            const point = selections.at(-1)?.head;
            if (point) {
              props.onCaret?.(point);
            }
          }}
          onDefinitionRequest={
            props.onDefinition
              ? (event: EditorDefinitionRequest): void => {
                  if (event.trigger === "hover") {
                    // Only an explicit jump searches the workspace.
                    editor?.presentDefinitionLink(event.id, event.range);
                  } else if (event.trigger === "press") {
                    // Keyboard jumps, including F12, follow the device's shortcut settings.
                    props.onDefinition?.(event.position);
                  }
                }
              : undefined
          }
          onScroll={({ offset, size }) => {
            if (!props.state) {
              return;
            }
            const version = made();
            const box = editor?.caretBounds();
            if (!box) {
              return;
            }
            // The row that, put in the middle of the view, shows the reader the same lines
            // again: what the next visit, and a replaced text, open on.
            void box.then((caret) => {
              if (!caret || !alive || version !== made()) {
                return;
              }
              props.state?.rememberPlace(
                Math.round(
                  (offset.y + (size.height - caret.bounds.size.height) / 2) /
                    caret.bounds.size.height,
                ),
                "file",
              );
            });
          }}
          onFocus={() => {
            if (!focused) {
              focused = true;
              props.onEditorFocus?.(true);
              enterCodeEditorFocus();
            }
          }}
          onBlur={() => {
            if (focused) {
              focused = false;
              props.onEditorFocus?.(false);
              leaveCodeEditorFocus();
            }
          }}
          language={baseName(props.file.path)}
          // A file is read to its last line, not past it: a short one stays put under the
          // wheel, where the editor's own way lets a whole screen of nothing be scrolled in
          // under it.
          scrollBeyondLastLine={false}
          fontFamily={monoFontFamily(fonts())}
          fontSize={face().size}
          lineHeight={face().line}
          placeholder={uiText("workspaceEmptyFile")}
          decorations={marks()}
          styles={look()}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            borderWidth: 0,
            borderRadius: 0,
            boxShadow: "none",
            ...props.style,
          }}
        />
      )}
    </Each>
  );
}
