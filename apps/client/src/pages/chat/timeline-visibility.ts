import { context } from "nsh";

/** Number of rows above and below the visible viewport to keep pre-warmed. */
export const VIEWPORT_PREWARM_BUFFER = 1;
/** Number of tail rows activated on initial bottom-anchored mount before `<List>` reports viewable items. */
export const INITIAL_TAIL_WINDOW = 3;
/** Number of rows around a saved reading anchor activated before `<List>` reports viewable items. */
export const INITIAL_ANCHOR_RADIUS = 2;

export interface TimelineRowVisibilityValue {
  /**
   * Whether `messageId` is currently visible or within the pre-warm buffer around the viewport.
   * Defaults to `true` outside `ConversationTimeline` (e.g. standalone previews and unit fixtures).
   */
  isNearViewport: (messageId: string) => boolean;
}

export const TimelineRowVisibility = context<TimelineRowVisibilityValue>({
  isNearViewport: () => true,
});

/**
 * Compute the set of row ids currently near the timeline viewport, or `null` when all rows
 * should be treated as eligible (fallback when the list host never emits `onViewableItemsChange`).
 */
export function computeNearViewportIds(input: {
  rowIds: readonly string[];
  visibleIds: ReadonlySet<string> | undefined;
  fallbackAll: boolean;
  anchorId?: string | undefined;
}): ReadonlySet<string> | null {
  const { rowIds, visibleIds, fallbackAll, anchorId } = input;
  if (visibleIds !== undefined) {
    if (visibleIds.size === 0) {
      return visibleIds;
    }
    const near = new Set<string>();
    for (let i = 0; i < rowIds.length; i += 1) {
      const id = rowIds[i]!;
      if (!visibleIds.has(id)) {
        continue;
      }
      const from = Math.max(0, i - VIEWPORT_PREWARM_BUFFER);
      const to = Math.min(rowIds.length - 1, i + VIEWPORT_PREWARM_BUFFER);
      for (let j = from; j <= to; j += 1) {
        near.add(rowIds[j]!);
      }
    }
    return near;
  }
  if (fallbackAll) {
    return null;
  }
  const near = new Set<string>();
  if (anchorId !== undefined && anchorId !== "") {
    const anchorIdx = rowIds.indexOf(anchorId);
    if (anchorIdx >= 0) {
      const from = Math.max(0, anchorIdx - INITIAL_ANCHOR_RADIUS);
      const to = Math.min(rowIds.length - 1, anchorIdx + INITIAL_ANCHOR_RADIUS);
      for (let i = from; i <= to; i += 1) {
        near.add(rowIds[i]!);
      }
      return near;
    }
  }
  const start = Math.max(0, rowIds.length - INITIAL_TAIL_WINDOW);
  for (let i = start; i < rowIds.length; i += 1) {
    near.add(rowIds[i]!);
  }
  return near;
}
