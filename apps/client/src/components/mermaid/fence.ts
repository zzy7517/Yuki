import type { TextViewBlock, TextViewDocument } from "nsh/base";

export const MERMAID_NODE = "mermaid";

const MERMAID_FENCE_RE = /^ {0,3}(?:`{3,}|~{3,})[ \t]*mermaid(?:\s|$)/imu;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/u;

/** Fast cheap check for whether Markdown contains a Mermaid fenced code block. */
export function hasMermaidFence(markdown: string): boolean {
  return MERMAID_FENCE_RE.test(markdown);
}

/**
 * Whether `markdown` currently ends inside an unclosed Mermaid fenced code block
 * (e.g. while an assistant reply is still streaming).
 */
export function hasUnclosedMermaidFence(markdown: string): boolean {
  if (!hasMermaidFence(markdown)) {
    return false;
  }
  const lines = markdown.split(/\r?\n/u);
  let openFence: { char: string; length: number; mermaid: boolean } | undefined;
  for (const line of lines) {
    if (!openFence) {
      const match = FENCE_OPEN_RE.exec(line);
      if (!match) {
        continue;
      }
      const marker = match[1]!;
      const info = match[2]!.trim();
      // Backtick fences cannot contain backticks in their info string (CommonMark §4.5).
      if (marker.startsWith("`") && info.includes("`")) {
        continue;
      }
      const language = info.split(/\s+/u)[0]?.toLowerCase() ?? "";
      openFence = {
        char: marker[0]!,
        length: marker.length,
        mermaid: language === "mermaid",
      };
      continue;
    }
    const trimmed = line.trim();
    if (
      trimmed.startsWith(openFence.char.repeat(openFence.length)) &&
      /^[`~]+$/u.test(trimmed) &&
      trimmed[0] === openFence.char
    ) {
      openFence = undefined;
    }
  }
  return openFence?.mermaid === true;
}

function isMermaidCodeBlock(block: TextViewBlock): boolean {
  return (
    block.type === "codeBlock" &&
    block.language?.trim().toLowerCase() === "mermaid"
  );
}

/** Whether `document` contains any `mermaid` fenced code blocks. */
export function documentHasMermaid(document: TextViewDocument): boolean {
  const walk = (blocks: readonly TextViewBlock[]): boolean =>
    blocks.some((block) => {
      if (isMermaidCodeBlock(block)) {
        return true;
      }
      switch (block.type) {
        case "blockquote":
        case "details":
          return walk(block.children);
        case "list":
          return block.items.some((item) => walk(item.children));
        default:
          return false;
      }
    });
  return (
    walk(document.blocks) ||
    (document.footnotes?.some((note) => walk(note.children)) ?? false)
  );
}

/**
 * Replace `mermaid` code blocks in `document` with custom `mermaid` nodes while
 * leaving all other code blocks and Markdown structures untouched.
 */
export function transformMermaidDocument(
  document: TextViewDocument,
  options?: { incompleteLast?: boolean },
): TextViewDocument {
  if (!documentHasMermaid(document)) {
    return document;
  }
  let totalMermaid = 0;
  const count = (blocks: readonly TextViewBlock[]): void => {
    for (const block of blocks) {
      if (isMermaidCodeBlock(block)) {
        totalMermaid++;
      } else if (block.type === "blockquote" || block.type === "details") {
        count(block.children);
      } else if (block.type === "list") {
        for (const item of block.items) count(item.children);
      }
    }
  };
  count(document.blocks);
  if (document.footnotes) {
    for (const note of document.footnotes) count(note.children);
  }

  let seen = 0;
  const walk = (blocks: readonly TextViewBlock[]): TextViewBlock[] =>
    blocks.map((block): TextViewBlock => {
      if (block.type === "codeBlock" && isMermaidCodeBlock(block)) {
        seen++;
        const incomplete =
          options?.incompleteLast === true && seen === totalMermaid;
        return {
          type: "custom",
          name: MERMAID_NODE,
          text: block.code,
          attributes: {
            ...(block.meta !== undefined && block.meta !== ""
              ? { meta: block.meta }
              : {}),
            ...(incomplete ? { incomplete: "true" } : {}),
          },
        };
      }
      switch (block.type) {
        case "blockquote":
          return { ...block, children: walk(block.children) };
        case "details":
          return { ...block, children: walk(block.children) };
        case "list":
          return {
            ...block,
            items: block.items.map((item) => ({
              ...item,
              children: walk(item.children),
            })),
          };
        default:
          return block;
      }
    });

  return {
    ...document,
    blocks: walk(document.blocks),
    ...(document.footnotes
      ? {
          footnotes: document.footnotes.map((note) => ({
            ...note,
            children: walk(note.children),
          })),
        }
      : {}),
  };
}
