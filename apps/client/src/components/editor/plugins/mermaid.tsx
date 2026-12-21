import type { TextPlugin } from "../plugin";
import {
  hasMermaidFence,
  hasUnclosedMermaidFence,
  MERMAID_NODE,
  MermaidBlock,
  transformMermaidDocument,
} from "../../mermaid";

/**
 * View-only plugin that renders fenced `mermaid` blocks as diagrams while
 * preserving raw Markdown storage and leaving all other code blocks unchanged.
 */
export function mermaid(): TextPlugin {
  return {
    name: "mermaid",
    view: {
      shown: (context) => ({
        touches: ({ markdown }) => hasMermaidFence(markdown),
        document: (document, source) =>
          transformMermaidDocument(document, {
            incompleteLast:
              context.streaming === true &&
              !!source &&
              hasUnclosedMermaidFence(source.markdown),
          }),
        renderCustom: {
          [MERMAID_NODE]: (node) => (
            <MermaidBlock
              code={node.text ?? ""}
              incomplete={node.attributes?.incomplete === "true"}
            />
          ),
        },
      }),
    },
  };
}
