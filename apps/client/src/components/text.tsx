import {
  type TextFace,
  type TextVariant,
  colors,
  fontFamily,
  readingFont,
  Fonts,
  inCompact,
  monoFontFamily,
  textFaces,
  textSmoothing,
  textStyle,
  space,
  weight,
} from "../ui";

import {
  type TextViewDocument,
  type TextViewSelectionEvent,
  TextView,
} from "nsh/base";

import { computed, Text, type JSX } from "nsh";

import { selectShown, takeShownCopies } from "../ui/shown-selection";
import {
  documentHasMermaid,
  hasMermaidFence,
  hasUnclosedMermaidFence,
  MERMAID_NODE,
  MermaidBlock,
  transformMermaidDocument,
} from "./mermaid";

import {
  githubMarker,
  mayHaveReference,
  referenceDocument,
  referenceIcon,
} from "./editor/plugins/github-references";
import { readingStyles, tableStyles } from "./editor/look";

export function Markdown(props: {
  value?: string;
  document?: TextViewDocument;
  streaming?: boolean;
  compactHeadings?: boolean;
  /** `small` text at its tight line height with `subtitle` headings, for a
   * narrow panel. */
  dense?: boolean;
  /** The body's role: `body` by default, `small` with `dense` or where the
   * density is compact. Running text takes the role's `prose` line height,
   * dense text its `line`. Where compact, headings, tables and code take the
   * body's role too, so nothing in it is larger than its text. */
  variant?: TextVariant;
  /** Compact headings (with `compactHeadings`, `dense` or a compact density):
   * role, weight and the space above and below, such as `small`/600 with 6
   * above. */
  heading?: {
    variant?: TextVariant;
    weight?: number;
    space?: number;
    after?: number;
  };
  onSelectionChange?: (event: TextViewSelectionEvent) => void;
}): JSX.Element {
  const c = colors();
  const fonts = Fonts();
  const type = textFaces();
  const compact = inCompact();
  // Its selection, for an editor that keeps the focus meanwhile (editor/shown-selection).
  const self = {};
  takeShownCopies(self);
  const code = (): { fontFamily: string } => ({
    fontFamily: monoFontFamily(fonts()),
  });
  const base =
    props.dense === true || props.compactHeadings === true
      ? { weight: weight.strong, space: 0, after: 0 }
      : { weight: compact() ? weight.strong : undefined, space: 16, after: 6 };
  const variant = (): TextVariant =>
    props.variant ?? (props.dense === true || compact() ? "small" : "body");
  const body = (): TextFace => type(variant());
  const chat = (): boolean => variant() === "reading" && props.dense !== true;
  const reading = (): boolean =>
    (variant() === "body" || variant() === "reading") && props.dense !== true;
  /** Where compact: a table's cells and a code block in the body's size, at its tight line. */
  const fit = (): Partial<ReturnType<typeof textStyle>> =>
    compact() ? textStyle(body()) : {};
  const heading = () => {
    const face = type(
      props.heading?.variant ?? (compact() ? variant() : "subtitle"),
    );
    return {
      color: c().strongInk,
      fontSize: face.size,
      lineHeight: face.line,
      fontWeight: props.heading?.weight ?? base.weight,
      marginTop: props.heading?.space ?? base.space,
      marginBottom: props.heading?.after ?? base.after,
    };
  };
  const headings = (): boolean =>
    (props.compactHeadings ?? false) || (props.dense ?? false) || compact();
  const rendered = computed(() => {
    const value = props.value ?? "";
    const diagrams = props.document
      ? documentHasMermaid(props.document)
      : hasMermaidFence(value);
    const references =
      props.streaming !== true &&
      (Boolean(props.document) || mayHaveReference(value));
    if (!diagrams && !references) {
      return props.document;
    }
    let doc =
      props.document ??
      TextView.parse(value, {
        html: false,
        streaming: props.streaming,
      });
    if (diagrams) {
      doc = transformMermaidDocument(doc, {
        incompleteLast:
          !props.document &&
          props.streaming === true &&
          hasUnclosedMermaidFence(value),
      });
    }
    return references ? referenceDocument(doc, c().referenceFill) : doc;
  });
  return (
    <TextView
      markdown={rendered() ? undefined : props.value}
      document={rendered()}
      options={{ html: false, streaming: props.streaming }}
      selectable
      onSelectionChange={(event) => {
        selectShown(self, event.text, () => event.text);
        props.onSelectionChange?.(event);
      }}
      links="open"
      renderCustom={(node) =>
        node.name === githubMarker ? (
          referenceIcon(node)
        ) : node.name === MERMAID_NODE ? (
          <MermaidBlock
            code={node.text ?? ""}
            incomplete={node.attributes?.incomplete === "true"}
          />
        ) : (
          <Text>{node.text ?? ""}</Text>
        )
      }
      styles={{
        ...(chat()
          ? readingStyles(
              c(),
              fontFamily(fonts().interface, readingFont),
              monoFontFamily(fonts()),
            )
          : {
              root: {
                fontFamily: fontFamily(fonts().interface),
                fontSize: body().size,
                lineHeight: props.dense === true ? body().line : body().prose,
                fontSmoothing: textSmoothing(),
                color: c().ink,
              },
              list: reading() ? { gap: space[8] } : undefined,
              strong: {
                color: reading() ? c().ink : c().strongInk,
                fontWeight: weight.strong,
              },
              codeBlockCode: { ...code(), ...fit() },
              code: {
                ...code(),
                color: c().ink,
                backgroundColor: c().inlineCode,
              },
              heading1: headings() ? heading() : { color: c().strongInk },
              heading2: headings() ? heading() : { color: c().strongInk },
              heading3: headings() ? heading() : { color: c().strongInk },
            }),
        paragraph: { marginTop: 0, marginBottom: 0 },
        listMarker: { color: c().muted },
        heading4: compact() ? heading() : { color: c().strongInk },
        heading5: compact() ? heading() : { color: c().strongInk },
        heading6: compact() ? heading() : { color: c().strongInk },
        ...tableStyles(c(), fit()),
        link: { color: c().blue },
      }}
      codeBlockActions={[{ id: "copy" }]}
    />
  );
}
