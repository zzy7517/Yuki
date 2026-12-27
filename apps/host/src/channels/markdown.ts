/**
 * Where a fenced code block starts and ends. The splitter and the renderers
 * share this so a cut and a conversion agree on the same blocks.
 */

export interface Fence {
  /** The opening line, trimmed, such as ` ```ts `. */
  open: string;
  /** The closing run of the same fence character. */
  close: string;
  /** The info string's first word, when it is a language tag. */
  lang: string;
}

/** A line that opens a fence, or nothing when it does not. */
export function openingFence(line: string): Fence | undefined {
  const trimmed = line.trim();
  if (trimmed.length < 3) {
    return undefined;
  }
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") {
    return undefined;
  }
  let length = 0;
  while (length < trimmed.length && trimmed[length] === ch) {
    length += 1;
  }
  if (length < 3) {
    return undefined;
  }
  const info = trimmed.slice(length);
  if (ch === "`" && info.includes("`")) {
    return undefined;
  }
  const lang = info.trim().split(/\s+/u)[0] ?? "";
  return { open: trimmed, close: ch.repeat(length), lang };
}

/** Whether `line` closes `fence`. A closer is only the fence character, at least as long. */
export function closesFence(line: string, fence: Fence): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.close.length) {
    return false;
  }
  const ch = fence.close[0];
  if (ch === undefined) {
    return false;
  }
  for (const one of trimmed) {
    if (one !== ch) {
      return false;
    }
  }
  return true;
}
