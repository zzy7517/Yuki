/** What the script prints first: an answer comes after it, a banner before it. */
export const FENCE = "@@yuki@@";

/** The lines after the fence: what the script said, a login banner left out. */
export function afterFence(stdout: string): string[] | null {
  const lines = stdout.split("\n");
  const at = lines.indexOf(FENCE);
  return at === -1 ? null : lines.slice(at + 1).filter((line) => line !== "");
}
