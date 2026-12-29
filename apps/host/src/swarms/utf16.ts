/**
 * UTF-16 string helpers matching Alma's code-unit accounting without ever
 * splitting a surrogate pair.
 */

/** ECMAScript whitespace & line terminators (same set as Go Alma's `jsS`). */
export const JS_WHITESPACE_CLASS = String.raw`\t\n\v\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF`;

const JS_WS_EDGE_RE = new RegExp(
  `^[${JS_WHITESPACE_CLASS}]+|[${JS_WHITESPACE_CLASS}]+$`,
  "gu",
);

const JS_WS_RUN_RE = new RegExp(`[${JS_WHITESPACE_CLASS}]+`, "gu");

/** Count UTF-16 code units (BMP = 1, supplementary code points = 2). */
export function len16(value: string): number {
  return value.length;
}

/**
 * Return the longest prefix of `value` whose UTF-16 length is at most
 * `maxUnits`, never splitting a surrogate pair.
 */
export function slice16(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) {
    return "";
  }
  if (value.length <= maxUnits) {
    return value;
  }
  let end = 0;
  while (end < value.length) {
    const codePoint = value.codePointAt(end);
    if (codePoint === undefined) {
      break;
    }
    const width = codePoint >= 0x1_00_00 ? 2 : 1;
    if (end + width > maxUnits) {
      break;
    }
    end += width;
  }
  return value.slice(0, end);
}

/**
 * Truncate `value` to at most `maxUnits` UTF-16 code units, appending `"…"`
 * (U+2026, 1 UTF-16 unit) whenever truncation occurs.
 */
export function truncate16(value: string, maxUnits: number): string {
  if (maxUnits <= 0) {
    return "";
  }
  if (len16(value) <= maxUnits) {
    return value;
  }
  if (maxUnits === 1) {
    return "…";
  }
  return `${slice16(value, maxUnits - 1)}…`;
}

/** Trim leading and trailing JavaScript whitespace characters. */
export function trimJS(value: string): string {
  return value.replaceAll(JS_WS_EDGE_RE, "");
}

/** Collapse runs of JavaScript whitespace to a single space, trim, and clip. */
export function clipLine(value: string, maxUnits: number): string {
  const collapsed = trimJS(value.replaceAll(JS_WS_RUN_RE, " "));
  return truncate16(collapsed, maxUnits);
}
