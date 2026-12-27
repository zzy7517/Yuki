import {
  type DocNode,
  DOC_NODES,
  docText,
} from "@yuki/client-contracts/composer-doc";
import type { TextPlugin } from "../plugin";

import {
  charCount,
  MAX_MESSAGE_CHARS,
} from "@yuki/client-contracts/composer-draft";
import { signal } from "nsh";
import { characterCount } from "nsh/base";

/** UTF-16 length of `docText(doc)` without allocating intermediate draft arrays or strings. */
function docUtf16Length(doc: DocNode): number {
  let length = 0;
  const walk = (node: DocNode): void => {
    switch (node.type) {
      case DOC_NODES.text:
        length += (node.text ?? "").length;
        return;
      case "hardBreak":
        length += 1;
        return;
      case DOC_NODES.paste:
        length += String(node.attrs?.text ?? "").length;
        return;
      case DOC_NODES.file:
        return;
      case DOC_NODES.mention: {
        const label = String(node.attrs?.label ?? node.attrs?.id ?? "");
        length += 1 + label.length;
        return;
      }
      default:
        for (const child of node.content ?? []) {
          walk(child);
        }
    }
  };
  const blocks = doc.content ?? [];
  for (let i = 0; i < blocks.length; i++) {
    if (i > 0) {
      length += 1;
    }
    walk(blocks[i]!);
  }
  return length;
}

/**
 * A message's length limit: over it, the place says so and does not send. Nothing is cut off —
 * the words are the user's to shorten. Folded pastes count with their text; typed text is counted
 * by the editor (`characterCount`), the whole only when that is near the limit.
 */
export function limit(
  max = MAX_MESSAGE_CHARS,
): TextPlugin & { tooLong: () => boolean } {
  const tooLong = signal(false);
  return {
    name: "limit",
    tooLong,
    editor: {
      plugins: [characterCount()],
      setup(editor) {
        const check = (): void => {
          const typedChars = editor.session.characters();
          // Every UTF-16 code unit maps to at least 0.5 Unicode code points.
          if (typedChars > max * 2) {
            tooLong.set(true);
            return;
          }
          // Without paste/mention atom nodes that carry hidden text in attrs,
          // `nodeSize` is a strict upper bound on `docText(doc).length`.
          if (
            !editor.has("pasteBlock") &&
            !editor.has("mention") &&
            editor.session.characters("nodeSize") <= max
          ) {
            tooLong.set(false);
            return;
          }
          const doc = editor.doc();
          if (docUtf16Length(doc) <= max) {
            tooLong.set(false);
            return;
          }
          tooLong.set(charCount(docText(doc)) > max);
        };
        check();
        return editor.session.on("revision", check);
      },
    },
  };
}
