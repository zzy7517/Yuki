/*
 * Whether a page shows what the host wrote of a failure: the client's own rule, as it is in the
 * client (`apps/client/src/services/problem-text.ts`, `readable`), copied here because the
 * client's modules run only under nsh. A sentence is shown: short, on one line, no code, status
 * or stack. What a host writes on a timeline (a reply that failed, a run that ended badly) is
 * held to it in the tests, so that a page never falls back to saying only that something failed.
 */
export function reads(text: string): boolean {
  if (text.length > 240 || text.includes("\n")) {
    return false;
  }
  if (/\b(?:E[A-Z]{3,}|[A-Za-z]*Error|undefined|null|NaN)\b/u.test(text)) {
    return false;
  }
  if (
    /(?:^|\s)at\s.+:\d+|[{}[\]<>]|\bHTTP\s?\d{3}\b|\b[45]\d\d\b/u.test(text)
  ) {
    return false;
  }
  if (/[㐀-鿿]/u.test(text)) {
    return true;
  }
  // A host's own words ("disk full", "the plugin name is taken"): starting with a letter and more
  // than one word. A lone token ("boom", "EACCES") reads as a code.
  return /^\p{L}/u.test(text.trim()) && text.trim().split(/\s+/u).length >= 2;
}
