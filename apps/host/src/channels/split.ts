/**
 * A long reply cut into pieces a platform will take, in order, without ending
 * a piece in the middle of a code block. A fence that is still open at a cut
 * is closed on that piece and reopened on the next, with the same info string.
 *
 * The length that matters is the rendered one: Telegram's HTML is longer than
 * the markdown it came from, and the limit is on what is sent.
 */
import { closesFence, openingFence, type Fence } from "./markdown";

export function splitMarkdown(
  source: string,
  limit: number,
  render: (markdown: string) => string,
): string[] {
  const text = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (text.trim() === "") {
    return [];
  }
  const fits = (markdown: string): boolean => render(markdown).length <= limit;
  if (fits(text)) {
    return [text];
  }

  const lines = text.split("\n");
  const pieces: string[] = [];
  let buf: string[] = [];
  let fence: Fence | undefined;
  let index = 0;

  const preview = (
    rows: readonly string[],
    open: Fence | undefined,
  ): string => {
    const body = rows.join("\n");
    if (open === undefined) {
      return body;
    }
    return body === "" ? open.close : `${body}\n${open.close}`;
  };

  const emit = (rows: readonly string[], open: Fence | undefined): void => {
    if (rows.length === 0) {
      return;
    }
    if (open !== undefined && rows.length === 1 && rows[0] === open.open) {
      return;
    }
    const body = preview(rows, open);
    if (body.trim() === "") {
      return;
    }
    pieces.push(body);
  };

  const boundaries = (line: string): number[] => {
    const cuts = [0];
    for (let at = 0; at < line.length; ) {
      const point = line.codePointAt(at) ?? 0;
      at += point > 0xff_ff ? 2 : 1;
      cuts.push(at);
    }
    return cuts;
  };

  /** The longest prefix of `line`, on a code-point boundary, that still fits. */
  const longest = (line: string, ok: (prefix: string) => boolean): number => {
    const cuts = boundaries(line);
    let best = 0;
    let lo = 1;
    let hi = cuts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const at = cuts[mid] ?? 0;
      if (ok(line.slice(0, at))) {
        best = at;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  };

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const next = fence
      ? closesFence(line, fence)
        ? undefined
        : fence
      : openingFence(line);
    const candidate = [...buf, line];
    if (fits(preview(candidate, next))) {
      buf = candidate;
      fence = next;
      index += 1;
      continue;
    }
    const onlyReopen =
      fence !== undefined && buf.length === 1 && buf[0] === fence.open;
    if (buf.length > 0 && !onlyReopen) {
      const carried = fence;
      emit(buf, carried);
      buf = carried === undefined ? [] : [carried.open];
      fence = carried;
      continue;
    }
    const carried = fence;
    const base = [...buf];
    const take = longest(line, (prefix) =>
      fits(preview([...base, prefix], carried)),
    );
    const cut = take > 0 ? take : firstPoint(line);
    emit([...base, line.slice(0, cut)], carried);
    const rest = line.slice(cut);
    buf = carried === undefined ? [] : [carried.open];
    fence = carried;
    if (rest === "") {
      index += 1;
    } else {
      lines[index] = rest;
    }
  }
  emit(buf, fence);
  return pieces;
}

function firstPoint(line: string): number {
  if (line.length === 0) {
    return 0;
  }
  const point = line.codePointAt(0) ?? 0;
  return point > 0xff_ff ? 2 : 1;
}
