/**
 * User-configured quick messages (canned prompts) shared across desktop, web and mobile clients
 * via the host database and wire state push (`quickMessages.list`).
 */

/** Maximum Unicode code points allowed in a quick message title. */
export const QUICK_MESSAGE_TITLE_MAX = 80;

/** Maximum Unicode code points allowed in a quick message body. */
export const QUICK_MESSAGE_CONTENT_MAX = 16_000;

/** Maximum number of quick messages kept per host. */
export const QUICK_MESSAGE_MAX_COUNT = 200;

export interface QuickMessageView {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly position: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface QuickMessageArgs {
  list: Record<string, never>;
  create: {
    title: string;
    content: string;
  };
  update: {
    id: string;
    title?: string;
    content?: string;
  };
  delete: {
    id: string;
  };
  reorder: {
    ids: string[];
  };
}

export interface QuickMessageResults {
  list: { items: QuickMessageView[] };
  create: { item: QuickMessageView };
  update: { item: QuickMessageView };
  delete: { deleted: boolean };
  reorder: { items: QuickMessageView[] };
}

/** Collapse line breaks (`\r\n`, `\r`, `\n`) into spaces and trim outer whitespace. */
export function normalizeQuickMessageTitle(raw: string): string {
  return raw.replace(/\r\n?|\n/gu, " ").trim();
}

/** Zero-allocation Unicode code point count for quick-message length validation. */
export function quickMessageCharCount(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** Single-line collapsed preview of a quick message body for list rows and picker items. */
export function quickMessagePreview(content: string): string {
  return content.replace(/\s+/gu, " ").trim();
}

/**
 * Filter quick messages by query against title and content.
 *
 * Empty queries preserve the user's configured order. Non-empty queries match all whitespace-separated
 * terms case-insensitively and rank title matches ahead of body-only matches while keeping relative
 * user order within each tier.
 */
export function filterQuickMessages(
  items: readonly QuickMessageView[],
  query: string,
): QuickMessageView[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return [...items];

  const titleHits: QuickMessageView[] = [];
  const bodyHits: QuickMessageView[] = [];
  for (const item of items) {
    const title = item.title.toLowerCase();
    const content = item.content.toLowerCase();
    const combined = `${title}\n${content}`;
    if (!terms.every((term) => combined.includes(term))) continue;
    if (terms.every((term) => title.includes(term))) titleHits.push(item);
    else bodyHits.push(item);
  }
  return [...titleHits, ...bodyHits];
}
