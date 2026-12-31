/** NSH 0.11.1 headless matches a link against its attributed span, including
 * each padding attachment and its word joiner. Native selectors can see the
 * visible text alone. Match the exact filename in either representation. */
export function inlineCodeLink(path: string): string {
  const literal = path.replaceAll(/[.*+?^${}()|[\]\\/]/gu, String.raw`\$&`);
  return `text:/^(?:\\uFFFC\\u2060${literal}\\u2060\\uFFFC|${literal})$/`;
}
