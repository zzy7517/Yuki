/**
 * Shared text clipping helpers for host views and logs: one place for head, trimmed,
 * word-boundary, and tail truncation so rules do not drift across modules.
 */

/** Keep at most `max` leading characters, appending `…` when truncated. */
export function clip(text: string, max = 240): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Trim whitespace first, then keep at most `max` leading characters with `…`. */
export function clipTrimmed(text: string, max: number): string {
  const plain = text.trim();
  return plain.length <= max ? plain : `${plain.slice(0, max)}…`;
}

/** Collapse whitespace to single spaces, trim, and cut at a word boundary past `max / 2`. */
export function clipWords(text: string, max: number): string {
  const line = text.replaceAll(/\s+/gu, " ").trim();
  if (line.length <= max) {
    return line;
  }
  const head = line.slice(0, max);
  const space = head.lastIndexOf(" ");
  return `${space > max / 2 ? head.slice(0, space) : head}…`;
}

/** Keep the trailing characters within `max` total length, prefixing `…` when truncated. */
export function clipTail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-(max - 1))}` : text;
}
