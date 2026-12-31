import { DiffView } from "shadcn-nsh/diff-view";
import { type JSX, signal } from "nsh";
import type { DiffAnnotation } from "nsh/base";
import { colors, Fonts as useFonts, monoFontFamily, textFaces } from "./theme";

export type { DiffAnnotation } from "nsh/base";

const diffMaxHeight = 420;

/** A unified patch inside a chat card, sized to its rows until it needs its own scroll. */
export function PatchPreview(props: {
  patch: string;
  file: string;
  annotations: DiffAnnotation[];
  renderAnnotation: (anchor: DiffAnnotation) => JSX.Element;
}): JSX.Element {
  const c = colors();
  const fonts = useFonts();
  const type = textFaces();
  const height = signal(diffMaxHeight);
  return (
    <DiffView
      testID="openui-patch"
      patch={props.patch}
      language={props.file}
      layout="unified"
      inline="word"
      indicators="classic"
      expandAll
      softWrap
      fontFamily={monoFontFamily(fonts())}
      fontSize={type("small").size}
      lineHeight={type("small").line}
      annotations={props.annotations}
      renderAnnotation={props.renderAnnotation}
      style={{ height: height(), width: "100%" }}
      onScroll={({ contentSize }) => {
        if (contentSize.height > 0) {
          height.set(Math.min(diffMaxHeight, Math.ceil(contentSize.height)));
        }
      }}
      styles={{
        side: { backgroundColor: c().surface },
        lineAdded: { backgroundColor: c().greenFill }, // design-value: diff line tint
        lineDeleted: { backgroundColor: c().redFill }, // design-value: diff line tint
      }}
    />
  );
}
