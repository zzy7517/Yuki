// Chat timeline stick-to-bottom — REAL code: apps/client/src/pages/chat/stick-to-bottom.ts
// (`createStickToBottom`), the state machine the chat page's list drives
// (conversation-timeline.tsx:207, called from the list's onScroll / onContentSizeChange / onLayout).
//
// The file is loaded from `.scratch/client/`, a byte-identical copy that run.mjs rebuilds from the
// current source before every run: in place, the checker stops at apps/client/tsconfig.json, which
// extends a generated file a fresh checkout does not have. The copy has no imports, so nothing else is
// involved.
//
// What is modeled: the list's geometry (scroll position, content height, viewport height) and the calls
// the list makes — scroll events, content size changes, layout changes, scroll end, a tap inside the
// timeline, a send / return-to-latest, navigation away and back, suppression and reset. The numbers
// are pixel-sized and picked through a table, because the checker only tries small numbers itself.
//
// The rules under test are the ones the file's header states:
//   - streaming growth (content grows, the scroll position stays) never detaches;
//   - content shrinking, the viewport growing never detach;
//   - a detach needs upward displacement that moves away from the bottom: 24pt of it detaches at once;
//   - viewport shrinkage keeps the bottom locked while sticking;
//   - the edge-triggered callbacks fire only on boundary crossings, and the last value they
//     delivered is the current one (a caller is never left with a stale flag).
//
// Two searches over the same rules, so that each finishes:
//   - focus "geometry": the list's geometry and one explicit jump, six steps deep;
//   - focus "callbacks": everything the page can do to the machine, four steps deep.
import {
  BOTTOM_SLACK_PX,
  createStickToBottom,
  UPWARD_DETACH_PX,
} from "../.scratch/client/stick-to-bottom.ts";

/** Scroll offsets the reader produces, in pixels: up (negative) and down. */
const SCROLLS = [-40, -25, 0, 60] as const;
/** Content growth in pixels. */
const GROWS = [10, 30, 100] as const;
/** Shrink amounts in pixels. */
const SHRINKS = [10, 30] as const;
/** Viewport heights in pixels. */
const VIEWPORTS = [100, 140] as const;
const START = { top: 100, content: 200, viewport: 100 };
const FOCUS: "geometry" | "callbacks" = "callbacks";
const STEP_LIMIT = FOCUS === "geometry" ? 6 : 4;

let clock = 0;
let top = START.top;
let content = START.content;
let viewport = START.viewport;
let steps = 0;
/** Whether a scroll event was observed since the last reset (the code's `prevScrollTop`). */
let seenScroll = false;
let detached = false;
let suppressed = false;
/** The last value each callback delivered; what the machine started with, until it fires. */
let lastStickingCb = true;
let lastNearEndCb = true;
let lastFarFromEndCb = false;
/** Counter-examples found so far, one counter per rule. */
let detachWhileStayingPut = 0;
/** The same on the very first scroll event, before there is a baseline to compare with. */
let firstEventDetach = 0;
let bigUpwardMoveLeftSticking = 0;
let shrinkUnlocked = 0;
let doubleFire = 0;
let staleCallback = 0;
/** The scroll position reported by the previous scroll event. */
let previousTop = START.top;

const stb = createStickToBottom({
  now: () => clock,
  callbacks: {
    onStickingChange: (value) => {
      if (value === lastStickingCb) {
        doubleFire += 1;
      }
      lastStickingCb = value;
    },
    onNearEndChange: (value) => {
      if (value === lastNearEndCb) {
        doubleFire += 1;
      }
      lastNearEndCb = value;
    },
    onFarFromEndChange: (value) => {
      if (value === lastFarFromEndCb) {
        doubleFire += 1;
      }
      lastFarFromEndCb = value;
    },
  },
});

/** After every step: the last values delivered are the current ones. */
const checkCallbacks = (): void => {
  const snapshot = stb.snapshot();
  if (
    lastStickingCb !== snapshot.sticking ||
    lastNearEndCb !== snapshot.nearEnd ||
    lastFarFromEndCb !== snapshot.farFromEnd
  ) {
    staleCallback += 1;
  }
};

/** The list reports its geometry: a scroll event. `scrollOnly` says the content did not change with it. */
const scrollEvent = (scrollOnly: boolean): void => {
  const hadBaseline = seenScroll;
  const movedUp = top < previousTop;
  const upward = previousTop - top;
  const wasSticking = stb.snapshot().sticking;
  const result = stb.onScroll({
    scrollTop: top,
    contentHeight: content,
    viewportHeight: viewport,
  });
  seenScroll = true;
  // Nothing moved up, so this is growth, a shrink or a layout change: it is not the reader detaching.
  if (result.detachedByUser && !movedUp) {
    if (hadBaseline) {
      detachWhileStayingPut += 1;
    } else {
      firstEventDetach += 1;
    }
  }
  // 24pt of upward displacement in one scroll event that goes away from the bottom detaches at once.
  const distanceBefore = Math.max(0, content - viewport - previousTop);
  if (
    scrollOnly &&
    hadBaseline &&
    wasSticking &&
    !suppressed &&
    upward >= UPWARD_DETACH_PX &&
    result.distance > BOTTOM_SLACK_PX &&
    result.distance > distanceBefore &&
    !result.detachedByUser
  ) {
    bigUpwardMoveLeftSticking += 1;
  }
  previousTop = top;
  checkCallbacks();
};

const begin = (focus: "geometry" | "callbacks" = "geometry"): boolean => {
  if (steps >= STEP_LIMIT || (FOCUS === "geometry" && focus !== "geometry")) {
    return false;
  }
  steps += 1;
  return true;
};

/** The reader scrolls by one of the offsets. */
export const scrolls = (which: 0 | 1 | 2 | 3) => {
  if (!begin()) {
    return;
  }
  top = Math.max(0, top + SCROLLS[which]);
  scrollEvent(true);
};

/** Content streams in: it grows while the scroll position stays. */
export const grows = (which: 0 | 1 | 2) => {
  if (!begin()) {
    return;
  }
  content += GROWS[which];
  scrollEvent(false);
  stb.onContentSizeChange(content);
  checkCallbacks();
};

/** Content shrinks (a fold closes, a row is replaced by a shorter one). */
export const shrinks = (which: 0 | 1) => {
  if (!begin()) {
    return;
  }
  content = Math.max(viewport, content - SHRINKS[which]);
  scrollEvent(false);
  stb.onContentSizeChange(content);
  checkCallbacks();
};

/** The viewport changes size (the composer grows, the keyboard opens or closes). */
export const viewportChanges = (which: 0 | 1) => {
  if (!begin()) {
    return;
  }
  const next = VIEWPORTS[which];
  const shrank = next < viewport;
  viewport = next;
  const lockedBefore = stb.snapshot().sticking && !detached && !suppressed;
  const action = stb.onLayout(next);
  // Viewport shrinkage keeps the bottom locked while it was locked.
  if (shrank && lockedBefore && action.type !== "scrollToEnd") {
    shrinkUnlocked += 1;
  }
  checkCallbacks();
};

/** The reader sends a message or presses return-to-latest. */
export const asksForEnd = () => {
  if (!begin()) {
    return;
  }
  stb.requestStickToBottom({ animated: false });
  checkCallbacks();
};

export const scrollEnds = () => {
  if (!begin("callbacks")) {
    return;
  }
  stb.onScrollEnd();
  checkCallbacks();
};

/** A tap inside the timeline, then the clock moves on. */
export const taps = () => {
  if (!begin("callbacks")) {
    return;
  }
  clock += 1;
  stb.markTapInTimeline();
  checkCallbacks();
};

export const timePasses = () => {
  if (!begin("callbacks")) {
    return;
  }
  clock += 1;
};

export const navigates = () => {
  if (!begin("callbacks")) {
    return;
  }
  stb.detachForNavigation();
  checkCallbacks();
};

export const listVisibility = (next: boolean) => {
  if (!begin("callbacks") || detached === next) {
    return;
  }
  detached = next;
  stb.setDetached(next);
  checkCallbacks();
};

export const suppression = (next: boolean) => {
  if (!begin("callbacks") || suppressed === next) {
    return;
  }
  suppressed = next;
  stb.setSuppressed(next);
  checkCallbacks();
};

export const resets = (nextSticking: boolean) => {
  if (!begin("callbacks")) {
    return;
  }
  stb.reset(nextSticking);
  seenScroll = false;
  checkCallbacks();
};

/**
 * Once a baseline was observed, nothing that leaves the scroll position where it was — content
 * growing or shrinking, the viewport changing — is ever reported as the reader detaching
 * (header: "Streaming height growth ... never detaches", "Content shrinking / viewport expansion ...
 * never detaches").
 */
export const stayingPutNeverDetaches = () => detachWhileStayingPut === 0;

/** 24pt of upward displacement in one scroll event, away from the bottom, detaches at once. */
export const bigUpwardMoveDetaches = () => bigUpwardMoveLeftSticking === 0;

/** Viewport shrinkage keeps the bottom locked while it was locked. */
export const shrinkKeepsTheBottomLocked = () => shrinkUnlocked === 0;

/** The callbacks fire only on boundary crossings. */
export const callbacksFireOnlyOnCrossings = () => doubleFire === 0;

/** The last value each callback delivered is the current one. */
export const callbacksAreNeverStale = () => staleCallback === 0;

/**
 * The first rule on the first scroll event after start or reset, where the file has no baseline to
 * compare with. It is kept apart from `stayingPutNeverDetaches` because the file handles that event
 * by a deliberate branch (stick-to-bottom.ts:159-169).
 */
const growthBeforeTheFirstScrollEventSticks = () => firstEventDetach === 0;
