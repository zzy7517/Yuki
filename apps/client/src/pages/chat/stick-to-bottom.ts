/**
 * Single-source Stick-to-Bottom state machine for chat timelines.
 *
 * Uses a pure geometric upward-displacement criterion so detaching works identically
 * across wheel, trackpad momentum, touch drag, keyboard scroll, and desktop scrollbar
 * thumb dragging — without fragile interaction-timeout windows (`handAt`) or competing
 * timers.
 *
 * Invariants:
 * - Streaming height growth (`contentHeight` grows while `scrollTop` stays flat) never
 *   detaches (`deltaUp === 0`).
 * - Content shrinking / viewport expansion / rubber-band bounce at the bottom never
 *   detaches (`distance <= BOTTOM_SLACK_PX` or `distance <= prevDistance` or clamped
 *   `scrollTop` drop explained by `viewportHeight` growth / `contentHeight` shrink).
 * - Upward displacement that genuinely moves away from the bottom (`effectiveDeltaUp > 0`
 *   and `distance > prevDistance` and `distance > BOTTOM_SLACK_PX`) accumulates until
 *   `UPWARD_DETACH_PX` (24pt), then detaches immediately.
 * - Viewport shrinkage (composer growing taller, keyboard opening) keeps the bottom
 *   locked whenever `sticking` was already true.
 * - Edge-triggered callbacks (`onStickingChange`, `onNearEndChange`, `onFarFromEndChange`)
 *   fire ONLY on boolean boundary crossings, never per scrolled pixel.
 */

/** Real upward displacement required to detach from bottom-follow (points). */
export const UPWARD_DETACH_PX = 24;
/** Rounding slack for considering the viewport resting at the bottom (DESIGN §12). */
export const BOTTOM_SLACK_PX = 2;
/** Distance within which incoming replies are visible enough to count as read (DESIGN §12). */
export const READ_THRESHOLD_PX = 64;
/** Brief window after a tap/key inside the timeline so opening a fold keeps the clicked row still (DESIGN §12). */
export const TAP_FOLD_WINDOW_MS = 150;

export interface ScrollGeometry {
  scrollTop: number;
  contentHeight: number;
  viewportHeight: number;
}

export type ScrollAction =
  | { type: "none" }
  | { type: "scrollToEnd"; animated: boolean };

export interface StickToBottomCallbacks {
  onStickingChange?: (sticking: boolean) => void;
  onNearEndChange?: (nearEnd: boolean) => void;
  onFarFromEndChange?: (farFromEnd: boolean) => void;
}

export interface StickToBottomOptions {
  initialSticking?: boolean;
  now?: () => number;
  callbacks?: StickToBottomCallbacks;
}

export interface StickToBottomSnapshot {
  sticking: boolean;
  nearEnd: boolean;
  farFromEnd: boolean;
  distanceFromEnd: number;
  viewportHeight: number;
  contentHeight: number;
  scrollTop: number | undefined;
  pendingFollow: boolean;
}

export function createStickToBottom(options: StickToBottomOptions = {}) {
  const now = options.now ?? ((): number => Date.now());
  const callbacks = options.callbacks ?? {};

  let sticking = options.initialSticking ?? true;
  let detached = false;
  let suppressed = false;

  let lastScroll: ScrollGeometry | undefined;
  let prevDistance: number | undefined;
  let upwardAccum = 0;
  let tapAt = -Infinity;

  let viewportHeight = 0;
  let contentHeight = 0;
  let preScrollInitialContent: number | null = null;
  let distanceFromEnd = 0;

  let pendingFollow = false;
  let pendingFollowBaselineHeight: number | undefined;
  let pendingAnimated = false;
  let chasingEnd = false;
  let recoverAfterTap = false;

  let lastSticking = sticking;
  let lastNearEnd = sticking;
  let lastFarFromEnd = false;

  function detach(): void {
    sticking = false;
    pendingFollow = false;
    pendingFollowBaselineHeight = undefined;
    chasingEnd = false;
    recoverAfterTap = false;
    upwardAccum = 0;
  }

  function hasOverflow(ch = contentHeight, vh = viewportHeight): boolean {
    return vh === 0 || ch > vh;
  }

  function emitEdges(): void {
    const effectiveSticking = sticking && !detached;
    if (effectiveSticking !== lastSticking) {
      lastSticking = effectiveSticking;
      callbacks.onStickingChange?.(effectiveSticking);
    }
    const nextNearEnd =
      !detached && !suppressed && distanceFromEnd <= READ_THRESHOLD_PX;
    if (nextNearEnd !== lastNearEnd) {
      lastNearEnd = nextNearEnd;
      callbacks.onNearEndChange?.(nextNearEnd);
    }
    const nextFarFromEnd =
      !sticking && viewportHeight > 0 && distanceFromEnd > viewportHeight;
    if (nextFarFromEnd !== lastFarFromEnd) {
      lastFarFromEnd = nextFarFromEnd;
      callbacks.onFarFromEndChange?.(nextFarFromEnd);
    }
  }

  function canAutoFollow(): boolean {
    return sticking && !detached && !suppressed;
  }

  function markTapInTimeline(): void {
    tapAt = now();
    if (sticking && !detached && !suppressed) {
      if (distanceFromEnd <= BOTTOM_SLACK_PX) {
        pendingFollow = false;
        pendingFollowBaselineHeight = undefined;
        chasingEnd = false;
      }
      recoverAfterTap = true;
    }
  }

  function onScroll(geo: ScrollGeometry): {
    distance: number;
    detachedByUser: boolean;
  } {
    const distance = Math.max(
      0,
      geo.contentHeight - geo.viewportHeight - geo.scrollTop,
    );
    const previous = lastScroll;
    const previousDistance = prevDistance;
    lastScroll = geo;
    prevDistance = distance;
    contentHeight = geo.contentHeight;
    viewportHeight = geo.viewportHeight;
    distanceFromEnd = distance;

    let detachedByUser = false;

    if (sticking && !suppressed && !detached) {
      if (previous !== undefined) {
        // Subtract non-user clamping caused by content shrinking (steer fold / virtual-list
        // height correction) or viewport expanding while content grows in the same frame
        // (composer clearing on send). When content did not grow, pure viewport-expansion
        // clamping lands at distance === 0 (already excluded by movedAwayFromBottom), so a
        // subsequent upward scroll after viewport expansion still detaches cleanly.
        const contentShrink = Math.max(
          0,
          previous.contentHeight - geo.contentHeight,
        );
        const viewportClamp =
          geo.contentHeight > previous.contentHeight
            ? Math.max(
                0,
                previous.scrollTop -
                  Math.max(0, previous.contentHeight - geo.viewportHeight),
              )
            : 0;
        const effectiveDeltaUp =
          previous.scrollTop - geo.scrollTop - contentShrink - viewportClamp;
        const movedAwayFromBottom =
          distance > BOTTOM_SLACK_PX &&
          (previousDistance === undefined || distance > previousDistance);
        // While waiting for newly sent rows to lay out, ignore scrollTop jitter on frames
        // where contentHeight itself mutated (virtual-list cell re-measurement); pure upward
        // user scroll (contentHeight unchanged) still detaches immediately.
        const layoutSettlingOnSend =
          pendingFollow && geo.contentHeight !== previous.contentHeight;
        if (
          effectiveDeltaUp > 0 &&
          movedAwayFromBottom &&
          !layoutSettlingOnSend
        ) {
          upwardAccum += effectiveDeltaUp;
          if (upwardAccum >= UPWARD_DETACH_PX) {
            detach();
            detachedByUser = true;
          }
        } else if (
          geo.scrollTop > previous.scrollTop ||
          distance <= BOTTOM_SLACK_PX
        ) {
          upwardAccum = 0;
        }
      } else if (
        !chasingEnd &&
        !pendingFollow &&
        distance > BOTTOM_SLACK_PX &&
        preScrollInitialContent !== null &&
        preScrollInitialContent > geo.viewportHeight
      ) {
        // First scroll event after initialScrollAtEnd (before any baseline scrollTop was observed):
        // subtract any content growth after initial layout so streaming growth before the first
        // scroll callback is never mistaken for user upward scroll.
        const preScrollGrowth = Math.max(
          0,
          geo.contentHeight - preScrollInitialContent,
        );
        const effectiveDistance = distance - preScrollGrowth;
        if (effectiveDistance > BOTTOM_SLACK_PX) {
          upwardAccum += effectiveDistance;
          if (upwardAccum >= UPWARD_DETACH_PX) {
            detach();
            detachedByUser = true;
          }
        }
      }
    } else if (previous === undefined || geo.scrollTop >= previous.scrollTop) {
      upwardAccum = 0;
    }

    // Re-attach once the reader reaches the bottom again (and is not scrolling upward).
    if (
      !sticking &&
      !detached &&
      !suppressed &&
      distance <= BOTTOM_SLACK_PX &&
      (previous === undefined || geo.scrollTop >= previous.scrollTop)
    ) {
      sticking = true;
      upwardAccum = 0;
    }

    if (sticking && distance <= BOTTOM_SLACK_PX) {
      // Do not consume `pendingFollow` on an `onScroll` for the pre-send content height:
      // wait until the new row lays out in `onContentSizeChange` (or `contentHeight` grows).
      const settledNewContent =
        !pendingFollow ||
        (pendingFollowBaselineHeight !== undefined &&
          geo.contentHeight > pendingFollowBaselineHeight);
      if (settledNewContent) {
        chasingEnd = false;
        pendingFollow = false;
        pendingFollowBaselineHeight = undefined;
        recoverAfterTap = false;
      }
      upwardAccum = 0;
    }

    emitEdges();
    return { distance, detachedByUser };
  }

  function onContentSizeChange(nextContentHeight: number): ScrollAction {
    const previousContent = contentHeight;
    const grew = nextContentHeight > previousContent;
    const distanceBeforeGrowth =
      lastScroll !== undefined && viewportHeight > 0
        ? Math.max(0, previousContent - viewportHeight - lastScroll.scrollTop)
        : distanceFromEnd;
    if (lastScroll === undefined && nextContentHeight > 0) {
      if (preScrollInitialContent === null && viewportHeight > 0) {
        preScrollInitialContent = nextContentHeight;
      } else if (
        preScrollInitialContent !== null &&
        nextContentHeight < preScrollInitialContent
      ) {
        preScrollInitialContent = nextContentHeight;
      }
    }
    contentHeight = nextContentHeight;
    if (lastScroll !== undefined && viewportHeight > 0) {
      distanceFromEnd = Math.max(
        0,
        contentHeight - viewportHeight - lastScroll.scrollTop,
      );
      prevDistance = distanceFromEnd;
    }

    if (!canAutoFollow()) {
      emitEdges();
      return { type: "none" };
    }

    // A pending explicit jump (send / return-to-latest) settles once the new rows lay out.
    if (pendingFollow) {
      const animated = pendingAnimated;
      pendingFollow = false;
      pendingFollowBaselineHeight = undefined;
      recoverAfterTap = false;
      chasingEnd = hasOverflow(nextContentHeight);
      emitEdges();
      return { type: "scrollToEnd", animated };
    }

    if (!grew) {
      emitEdges();
      return { type: "none" };
    }

    // DESIGN §12: a press inside the timeline may open a fold; keep the clicked row still
    // during that immediate layout frame without losing the sticking intent for later streaming.
    if (!chasingEnd && now() - tapAt <= TAP_FOLD_WINDOW_MS) {
      recoverAfterTap = true;
      emitEdges();
      return { type: "none" };
    }

    // Normal at-bottom streaming is followed synchronously by List's native
    // `maintainVisibleContentPosition`. Issue JS `scrollToEnd` when chasing an explicit
    // jump, recovering after a tap-fold hold, overflowing before a scroll baseline exists,
    // or when already beyond native `autoscrollToBottomThreshold` without an upward drag.
    const needsJsFollow =
      chasingEnd ||
      recoverAfterTap ||
      (upwardAccum === 0 &&
        (lastScroll === undefined || distanceBeforeGrowth > BOTTOM_SLACK_PX));
    if (!needsJsFollow) {
      emitEdges();
      return { type: "none" };
    }

    const animated = chasingEnd ? pendingAnimated : false;
    recoverAfterTap = false;
    emitEdges();
    return { type: "scrollToEnd", animated };
  }

  function onScrollEnd(): ScrollAction {
    if (!chasingEnd) {
      return { type: "none" };
    }
    chasingEnd = false;
    if (canAutoFollow() && distanceFromEnd > BOTTOM_SLACK_PX) {
      emitEdges();
      return { type: "scrollToEnd", animated: false };
    }
    return { type: "none" };
  }

  function onLayout(nextViewportHeight: number): ScrollAction {
    if (nextViewportHeight <= 0) {
      return { type: "none" };
    }
    const shrank = viewportHeight > 0 && nextViewportHeight < viewportHeight;
    viewportHeight = nextViewportHeight;
    if (
      lastScroll === undefined &&
      preScrollInitialContent === null &&
      contentHeight > 0
    ) {
      preScrollInitialContent = contentHeight;
    }
    if (lastScroll !== undefined && contentHeight > 0) {
      distanceFromEnd = Math.max(
        0,
        contentHeight - viewportHeight - lastScroll.scrollTop,
      );
      prevDistance = distanceFromEnd;
    }
    if (contentHeight > 0 && contentHeight <= nextViewportHeight) {
      chasingEnd = false;
    }

    if (canAutoFollow() && (pendingFollow || recoverAfterTap || shrank)) {
      const animated = pendingFollow ? pendingAnimated : false;
      // Preserve `pendingFollow` across viewport layout (e.g. composer shrinking when cleared)
      // so the newly sent row's `onContentSizeChange` still gets its follow-up jump.
      if (!pendingFollow) {
        recoverAfterTap = false;
      }
      if (pendingFollow && hasOverflow()) {
        chasingEnd = true;
      }
      emitEdges();
      return { type: "scrollToEnd", animated };
    }

    emitEdges();
    return { type: "none" };
  }

  function requestStickToBottom(options?: {
    animated?: boolean;
    deferToLayout?: boolean;
    expectLayout?: boolean;
  }): ScrollAction {
    const animated = Boolean(options?.animated);
    const deferToLayout = Boolean(options?.deferToLayout);
    const expectLayout = deferToLayout || (options?.expectLayout ?? true);
    sticking = true;
    upwardAccum = 0;
    tapAt = -Infinity;
    recoverAfterTap = false;
    pendingFollow = expectLayout;
    pendingFollowBaselineHeight =
      expectLayout && !deferToLayout ? contentHeight : undefined;
    pendingAnimated = animated;
    if (deferToLayout) {
      chasingEnd = false;
      emitEdges();
      return { type: "none" };
    }
    chasingEnd = hasOverflow();
    emitEdges();
    return { type: "scrollToEnd", animated };
  }

  function detachForNavigation(): void {
    detach();
    emitEdges();
  }

  function setDetached(next: boolean): void {
    if (detached === next) {
      return;
    }
    detached = next;
    // Do NOT consume pendingFollow here: wait for the live rows to lay out in onContentSizeChange.
    emitEdges();
  }

  function setSuppressed(next: boolean): void {
    if (suppressed === next) {
      return;
    }
    suppressed = next;
    emitEdges();
  }

  function reset(nextSticking: boolean): void {
    detach();
    sticking = nextSticking;
    lastScroll = undefined;
    prevDistance = undefined;
    tapAt = -Infinity;
    contentHeight = 0;
    preScrollInitialContent = null;
    distanceFromEnd = 0;
    pendingAnimated = false;
    emitEdges();
  }

  function snapshot(): StickToBottomSnapshot {
    return {
      sticking: sticking && !detached,
      nearEnd: lastNearEnd,
      farFromEnd: lastFarFromEnd,
      distanceFromEnd,
      viewportHeight,
      contentHeight,
      scrollTop: lastScroll?.scrollTop,
      pendingFollow,
    };
  }

  return {
    markTapInTimeline,
    onScroll,
    onContentSizeChange,
    onScrollEnd,
    onLayout,
    requestStickToBottom,
    detachForNavigation,
    setDetached,
    setSuppressed,
    reset,
    snapshot,
  };
}
