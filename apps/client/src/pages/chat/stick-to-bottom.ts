/**
 * Single-source Stick-to-Bottom state machine for chat timelines.
 *
 * Combines Multica's upward-displacement criterion (`prevScrollTop - scrollTop >= 24px`)
 * with Loomr's user-interaction timestamp window (`handAt`), strictly adapted for `nsh`
 * `<List>` events (`onScroll`, `onContentSizeChange`, `onLayout`, `onScrollDragStart/End`).
 *
 * Invariants:
 * - Single source of truth (`sticking`): never competes with native autoscroll timers.
 * - Immune to same-frame streaming height growth (`contentHeight` increases while `scrollTop`
 *   stays flat, so `prevScrollTop - scrollTop <= 0`).
 * - Viewport shrinkage (composer growing taller, keyboard opening) keeps the bottom locked
 *   whenever `sticking` was already true.
 * - Edge-triggered callbacks (`onStickingChange`, `onNearEndChange`, `onFarFromEndChange`)
 *   fire ONLY on boolean boundary crossings, never per scrolled pixel.
 * - No `setTimeout(..., 0)` layout-race timers: pending jumps execute on actual layout /
 *   content-size updates.
 */

/** Real upward user displacement required to detach from bottom-follow (points). */
export const UPWARD_DETACH_PX = 24;
/** Rounding slack for considering the viewport resting at the bottom (DESIGN §12). */
export const BOTTOM_SLACK_PX = 2;
/** Distance within which incoming replies are visible enough to count as read (DESIGN §12). */
export const READ_THRESHOLD_PX = 64;
/** Duration after a user wheel/touch/scroll-key event during which upward scroll detaches (ms). */
export const HAND_WINDOW_MS = 500;
/** Brief window after a tap/press inside the timeline so opening a fold keeps the clicked row still (DESIGN §12). */
export const TAP_FOLD_WINDOW_MS = 120;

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
  let active = true;
  let needsSyncOnActivate = false;

  let prevScrollTop: number | undefined;
  let upwardAccum = 0;
  let lastUpwardAt = -Infinity;
  let handAt = -Infinity;
  let dragging = false;
  let tapAt = -Infinity;

  let viewportHeight = 0;
  let contentHeight = 0;
  let distanceFromEnd = 0;

  let pendingFollow = false;
  let pendingAnimated = false;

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

  function inUserWindow(timestamp: number): boolean {
    return dragging || timestamp - handAt <= HAND_WINDOW_MS;
  }

  function canAutoFollow(): boolean {
    return active && sticking && !detached && !suppressed;
  }

  function markUserScroll(): void {
    handAt = now();
    tapAt = -Infinity;
  }

  function markDragStart(): void {
    dragging = true;
    handAt = now();
    tapAt = -Infinity;
  }

  function markDragEnd(): void {
    dragging = false;
    handAt = now();
  }

  function markTapInTimeline(): void {
    tapAt = now();
  }

  function onScroll(geo: ScrollGeometry): {
    distance: number;
    detachedByUser: boolean;
  } {
    if (!active) {
      return { distance: distanceFromEnd, detachedByUser: false };
    }
    const timestamp = now();
    const distance = Math.max(
      0,
      geo.contentHeight - geo.viewportHeight - geo.scrollTop,
    );
    const previous = prevScrollTop;
    prevScrollTop = geo.scrollTop;
    contentHeight = geo.contentHeight;
    viewportHeight = geo.viewportHeight;
    distanceFromEnd = distance;

    let detachedByUser = false;

    if (sticking && inUserWindow(timestamp)) {
      const deltaUp =
        previous !== undefined
          ? previous - geo.scrollTop
          : distance > 0
            ? distance
            : 0;
      if (deltaUp > 0) {
        if (timestamp - lastUpwardAt > HAND_WINDOW_MS) upwardAccum = 0;
        lastUpwardAt = timestamp;
        upwardAccum += deltaUp;
        if (upwardAccum >= UPWARD_DETACH_PX) {
          sticking = false;
          pendingFollow = false;
          upwardAccum = 0;
          lastUpwardAt = -Infinity;
          detachedByUser = true;
        }
      } else if (previous !== undefined && geo.scrollTop > previous) {
        upwardAccum = 0;
        lastUpwardAt = -Infinity;
      }
    } else if (
      previous === undefined ||
      geo.scrollTop >= previous ||
      !inUserWindow(timestamp)
    ) {
      // Non-user clamping/reflow or downward movement: never detach.
      upwardAccum = 0;
      lastUpwardAt = -Infinity;
    }

    // Re-attach once the user reaches the bottom again (and is not scrolling upward).
    if (
      !sticking &&
      !detached &&
      !suppressed &&
      distance <= BOTTOM_SLACK_PX &&
      (previous === undefined || geo.scrollTop >= previous)
    ) {
      sticking = true;
      upwardAccum = 0;
    }

    if (sticking && distance <= BOTTOM_SLACK_PX) {
      pendingFollow = false;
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
    }

    if (!active) {
      if (grew && sticking) needsSyncOnActivate = true;
      return { type: "none" };
    }

    if (!canAutoFollow()) {
      emitEdges();
      return { type: "none" };
    }

    // A pending explicit jump (send / return-to-latest) always completes on the next layout.
    if (pendingFollow) {
      const animated = pendingAnimated;
      pendingFollow = false;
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
    if (now() - tapAt <= TAP_FOLD_WINDOW_MS) {
      emitEdges();
      return { type: "none" };
    }

    distanceFromEnd = 0;
    emitEdges();
    return { type: "scrollToEnd", animated: false };
  }

  function onLayout(nextViewportHeight: number): ScrollAction {
    if (!active || nextViewportHeight <= 0) {
      return { type: "none" };
    }
    const shrank = viewportHeight > 0 && nextViewportHeight < viewportHeight;
    viewportHeight = nextViewportHeight;
    if (prevScrollTop !== undefined && contentHeight > 0) {
      distanceFromEnd = Math.max(
        0,
        contentHeight - viewportHeight - prevScrollTop,
      );
    }

    if (canAutoFollow() && (shrank || needsSyncOnActivate || pendingFollow)) {
      const animated = pendingFollow ? pendingAnimated : false;
      needsSyncOnActivate = false;
      pendingFollow = false;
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
    lastUpwardAt = -Infinity;
    tapAt = -Infinity;
    distanceFromEnd = 0;
    pendingFollow = true;
    pendingAnimated = animated;
    emitEdges();
    if (!active) {
      needsSyncOnActivate = true;
      return { type: "none" };
    }
    if (options?.deferToLayout) {
      return { type: "none" };
    }
    return { type: "scrollToEnd", animated };
  }

  function detachForNavigation(): void {
    sticking = false;
    pendingFollow = false;
    upwardAccum = 0;
    lastUpwardAt = -Infinity;
    emitEdges();
  }

  function setDetached(next: boolean): ScrollAction {
    if (detached === next) return { type: "none" };
    const rejoining = detached && !next;
    detached = next;
    emitEdges();
    if (rejoining && canAutoFollow() && pendingFollow) {
      const animated = pendingAnimated;
      pendingFollow = false;
      distanceFromEnd = 0;
      emitEdges();
      return { type: "scrollToEnd", animated };
    }
    return { type: "none" };
  }

  function setSuppressed(next: boolean): void {
    if (suppressed === next) return;
    suppressed = next;
    emitEdges();
  }

  function setActive(next: boolean): ScrollAction {
    if (active === next) return { type: "none" };
    active = next;
    if (!active) {
      dragging = false;
      return { type: "none" };
    }
    if (canAutoFollow() && (needsSyncOnActivate || pendingFollow)) {
      const animated = pendingFollow ? pendingAnimated : false;
      needsSyncOnActivate = false;
      pendingFollow = false;
      distanceFromEnd = 0;
      emitEdges();
      return { type: "scrollToEnd", animated };
    }
    return { type: "none" };
  }

  function reset(nextSticking: boolean): void {
    sticking = nextSticking;
    prevScrollTop = undefined;
    upwardAccum = 0;
    lastUpwardAt = -Infinity;
    handAt = -Infinity;
    dragging = false;
    tapAt = -Infinity;
    contentHeight = 0;
    distanceFromEnd = 0;
    pendingFollow = false;
    pendingAnimated = false;
    needsSyncOnActivate = false;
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
    markUserScroll,
    markDragStart,
    markDragEnd,
    markTapInTimeline,
    onScroll,
    onContentSizeChange,
    onLayout,
    requestStickToBottom,
    detachForNavigation,
    setDetached,
    setSuppressed,
    setActive,
    reset,
    snapshot,
  };
}
