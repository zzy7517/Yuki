import { posix } from "node:path";

/** What the script prints first: an answer comes after it, a banner before it. */
export const FENCE = "@@yuki@@";

/** The lines after the fence: what the script said, a login banner left out. */
export function afterFence(stdout: string): string[] | null {
  const lines = stdout.split("\n");
  const at = lines.indexOf(FENCE);
  return at === -1 ? null : lines.slice(at + 1).filter((line) => line !== "");
}

export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 32 || code === 127)) {
      return true;
    }
  }
  return false;
}

/** Limit every path reported by a login shell before it enters another command. */
export function isReportedPath(raw: string): boolean {
  return (
    raw.length <= 4096 && posix.isAbsolute(raw) && !hasControlCharacters(raw)
  );
}
