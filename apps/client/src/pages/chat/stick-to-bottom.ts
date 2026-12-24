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
 *   detaches (`distance <= BOTTOM_SLACK_PX` or `distance <= prevDistance`).
 * - Upward displacement that genuinely moves away from the bottom (`deltaUp > 0` and
 *   `distance > prevDistance` and `distance > BOTTOM_SLACK_PX`) accumulates until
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
  const now = options.now ?? (() => Date.now());
  const callbacks = options.callbacks ?? {};

  let sticking = options.initialSticking ?? true;
  let detached = false;
  let suppressed = false;

  let prevScrollTop: number | undefined;
  let prevDistance: number | undefined;
  let upwardAccum = 0;
  let tapAt = -Infinity;

  let viewportHeight = 0;
  let contentHeight = 0;
  let distanceFromEnd = 0;

  let pendingFollow = false;
  let pendingAnimated = false;
  let chasingEnd = false;
  let recoverAfterTap = false;

  let lastSticking = sticking;
  let lastNearEnd = sticking;
  let lastFarFromEnd = false;

  function emitEdges() {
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
    const previousTop = prevScrollTop;
    const previousDistance = prevDistance;
    prevScrollTop = geo.scrollTop;
    prevDistance = distance;
    contentHeight = geo.contentHeight;
    viewportHeight = geo.viewportHeight;
    distanceFromEnd = distance;

    let detachedByUser = false;

    if (sticking && !suppressed && !detached) {
      if (previousTop !== undefined) {
        const deltaUp = previousTop - geo.scrollTop;
        const movedAwayFromBottom =
          distance > BOTTOM_SLACK_PX &&
          (previousDistance === undefined || distance > previousDistance);
        if (deltaUp > 0 && movedAwayFromBottom) {
          upwardAccum += deltaUp;
          if (upwardAccum >= UPWARD_DETACH_PX) {
            sticking = false;
            pendingFollow = false;
            chasingEnd = false;
            recoverAfterTap = false;
            upwardAccum = 0;
            detachedByUser = true;
          }
        } else if (geo.scrollTop > previousTop || distance <= BOTTOM_SLACK_PX) {
          upwardAccum = 0;
        }
      } else if (!chasingEnd && !pendingFollow && distance > BOTTOM_SLACK_PX) {
        // First scroll event after initialScrollAtEnd (before any baseline scrollTop was observed).
        upwardAccum += distance;
        if (upwardAccum >= UPWARD_DETACH_PX) {
          sticking = false;
          pendingFollow = false;
          recoverAfterTap = false;
          upwardAccum = 0;
          detachedByUser = true;
        }
      }
    } else if (previousTop === undefined || geo.scrollTop >= previousTop) {
      upwardAccum = 0;
    }

    // Re-attach once the reader reaches the bottom again (and is not scrolling upward).
    if (
      !sticking &&
      !detached &&
      !suppressed &&
      distance <= BOTTOM_SLACK_PX &&
      (previousTop === undefined || geo.scrollTop >= previousTop)
    ) {
      sticking = true;
      upwardAccum = 0;
    }

    if (sticking && distance <= BOTTOM_SLACK_PX) {
      chasingEnd = false;
      pendingFollow = false;
      recoverAfterTap = false;
      upwardAccum = 0;
    }

    emitEdges();
    return { distance, detachedByUser };
  }

  function onContentSizeChange(nextContentHeight: number): ScrollAction {
    const grew = nextContentHeight > contentHeight;
    contentHeight = nextContentHeight;
    if (prevScrollTop !== undefined && viewportHeight > 0) {
      distanceFromEnd = Math.max(
        0,
        contentHeight - viewportHeight - prevScrollTop,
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
      recoverAfterTap = false;
      chasingEnd = animated;
      distanceFromEnd = 0;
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
    // `maintainVisibleContentPosition`; only issue JS `scrollToEnd` when chasing an explicit
    // jump or recovering after a tap-fold hold.
    if (!chasingEnd && !recoverAfterTap) {
      emitEdges();
      return { type: "none" };
    }

    const animated = chasingEnd ? pendingAnimated : false;
    recoverAfterTap = false;
    distanceFromEnd = 0;
    emitEdges();
    return { type: "scrollToEnd", animated };
  }

  function onScrollEnd(): ScrollAction {
    if (!chasingEnd) return { type: "none" };
    chasingEnd = false;
    if (canAutoFollow() && distanceFromEnd > BOTTOM_SLACK_PX) {
      distanceFromEnd = 0;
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
    if (prevScrollTop !== undefined && contentHeight > 0) {
      distanceFromEnd = Math.max(
        0,
        contentHeight - viewportHeight - prevScrollTop,
      );
      prevDistance = distanceFromEnd;
    }

    if (canAutoFollow() && (pendingFollow || recoverAfterTap || shrank)) {
      const animated = pendingFollow ? pendingAnimated : false;
      pendingFollow = false;
      recoverAfterTap = false;
      chasingEnd = animated;
      distanceFromEnd = 0;
      emitEdges();
      return { type: "scrollToEnd", animated };
    }

    emitEdges();
    return { type: "none" };
  }

  function requestStickToBottom(options?: {
    animated?: boolean;
    deferToLayout?: boolean;
  }): ScrollAction {
    const animated = Boolean(options?.animated);
    sticking = true;
    upwardAccum = 0;
    tapAt = -Infinity;
    recoverAfterTap = false;
    distanceFromEnd = 0;
    pendingFollow = true;
    pendingAnimated = animated;
    if (options?.deferToLayout) {
      chasingEnd = false;
      emitEdges();
      return { type: "none" };
    }
    chasingEnd = true;
    emitEdges();
    return { type: "scrollToEnd", animated };
  }

  function detachForNavigation(): void {
    sticking = false;
    pendingFollow = false;
    chasingEnd = false;
    recoverAfterTap = false;
    upwardAccum = 0;
    emitEdges();
  }

  function setDetached(next: boolean): void {
    if (detached === next) return;
    detached = next;
    // Do NOT consume pendingFollow here: wait for the live rows to lay out in onContentSizeChange.
    emitEdges();
  }

  function setSuppressed(next: boolean): void {
    if (suppressed === next) return;
    suppressed = next;
    emitEdges();
  }

  function reset(nextSticking: boolean): void {
    sticking = nextSticking;
    prevScrollTop = undefined;
    prevDistance = undefined;
    upwardAccum = 0;
    tapAt = -Infinity;
    contentHeight = 0;
    distanceFromEnd = 0;
    pendingFollow = false;
    pendingAnimated = false;
    chasingEnd = false;
    recoverAfterTap = false;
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
      scrollTop: prevScrollTop,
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
