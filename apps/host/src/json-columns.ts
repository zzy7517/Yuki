/*
 * Columns that hold JSON, read one way everywhere: an object of strings, or an array of
 * strings. A column that holds anything else reads as none of it — a value the caller
 * cannot tell from never-written, which is what the views show for it.
 */

/** A JSON object of strings, or none when the column holds anything else. */
export function jsonRecord(text: string): Record<string, string> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** A JSON array of strings, or none when the column holds anything else. */
export function jsonStrings(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
}

/** A JSON object column, or null when the column holds anything other than a plain object. */
export function jsonObject(text: string): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** A JSON array column, or empty when the column holds anything other than an array. */
export function jsonArray(text: string): unknown[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [];
}
