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
