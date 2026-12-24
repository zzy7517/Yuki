import { expect, test } from "nsh/test";
import {
  createStickToBottom,
  HAND_WINDOW_MS,
  TAP_FOLD_WINDOW_MS,
  UPWARD_DETACH_PX,
} from "../src/pages/chat/stick-to-bottom";

test("upward user scroll >= 24px during streaming immediately detaches and never fights back", () => {
  let clock = 1000;
  const stickingEvents: boolean[] = [];
  const scroller = createStickToBottom({
    now: () => clock,
    callbacks: { onStickingChange: (next) => stickingEvents.push(next) },
  });

  // Resting at bottom.
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // User scrolls up by UPWARD_DETACH_PX (24px) inside the interaction window.
  clock += 16;
  scroller.markUserScroll();
  const res = scroller.onScroll({
    scrollTop: 1400 - UPWARD_DETACH_PX,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(res.detachedByUser).toBe(true);
  expect(scroller.snapshot().sticking).toBe(false);
  expect(stickingEvents).toEqual([false]);

  // Subsequent streaming height growth must NOT pull the viewport back to the bottom.
  clock += 32;
  expect(scroller.onContentSizeChange(2240)).toEqual({ type: "none" });
  expect(scroller.onContentSizeChange(2600)).toEqual({ type: "none" });
  expect(scroller.snapshot().sticking).toBe(false);
});

test("smooth trackpad / touch drag accumulates upward deltas and detaches once reaching 24px", () => {
  let clock = 2000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(600);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });

  scroller.markDragStart();
  // Three 8px upward frames (= 24px total).
  clock += 16;
  scroller.onScroll({
    scrollTop: 1392,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
  clock += 16;
  scroller.onScroll({
    scrollTop: 1384,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
  clock += 16;
  const third = scroller.onScroll({
    scrollTop: 1376,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(third.detachedByUser).toBe(true);
  expect(scroller.snapshot().sticking).toBe(false);
  scroller.markDragEnd();
});

test("same-frame streaming height growth and non-user scroll jitter never falsely detach", () => {
  let clock = 3000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });

  // Streaming grows contentHeight by 120px in the same frame even if handAt was recent:
  // scrollTop did NOT move upward (1400 -> 1400), so it stays locked.
  scroller.markUserScroll();
  clock += 16;
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2120,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
  expect(scroller.onContentSizeChange(2120)).toEqual({
    type: "none",
  });

  // Next streaming growth triggers immediate scrollToEnd.
  clock += 16;
  expect(scroller.onContentSizeChange(2280)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // Upward offset clamping OUTSIDE the user interaction window never detaches.
  clock += HAND_WINDOW_MS + 100;
  scroller.onScroll({
    scrollTop: 1300,
    contentHeight: 2280,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Small upward jitter (< 24px) inside interaction window also does not detach.
  scroller.markUserScroll();
  clock += 16;
  scroller.onScroll({
    scrollTop: 1285,
    contentHeight: 2280,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
});

test("viewport shrinkage from composer growth keeps bottom locked when sticking, and stays put when detached", () => {
  let clock = 4000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(700);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1300,
    contentHeight: 2000,
    viewportHeight: 700,
  });

  // Composer grows by 80px -> list viewport shrinks 700 -> 620.
  clock += 20;
  expect(scroller.onLayout(620)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Now detach by user upward scroll.
  scroller.markUserScroll();
  clock += 16;
  scroller.onScroll({
    scrollTop: 1000,
    contentHeight: 2000,
    viewportHeight: 620,
  });
  expect(scroller.snapshot().sticking).toBe(false);

  // Further composer growth while detached must NOT scroll to bottom.
  clock += 20;
  expect(scroller.onLayout(540)).toEqual({ type: "none" });
});

test("scroll callbacks fire strictly on boolean edges, not per scrolled pixel", () => {
  let clock = 5000;
  let stickingCalls = 0;
  let nearEndCalls = 0;
  let farCalls = 0;
  const scroller = createStickToBottom({
    now: () => clock,
    callbacks: {
      onStickingChange: () => stickingCalls++,
      onNearEndChange: () => nearEndCalls++,
      onFarFromEndChange: () => farCalls++,
    },
  });

  scroller.onLayout(500);
  scroller.onScroll({
    scrollTop: 2500,
    contentHeight: 3000,
    viewportHeight: 500,
  });
  stickingCalls = 0;
  nearEndCalls = 0;
  farCalls = 0;

  // Scroll up 300px in 10px increments (crossing sticking at 24px and nearEnd at 64px,
  // never crossing farFromEnd at 500px).
  scroller.markDragStart();
  for (let i = 1; i <= 30; i++) {
    clock += 16;
    scroller.onScroll({
      scrollTop: 2500 - i * 10,
      contentHeight: 3000,
      viewportHeight: 500,
    });
  }
  scroller.markDragEnd();

  // Only 1 edge flip for sticking (true -> false) and 1 for nearEnd (true -> false), 0 for far.
  expect(stickingCalls).toBe(1);
  expect(nearEndCalls).toBe(1);
  expect(farCalls).toBe(0);

  // Scroll another 400px up (crossing farFromEnd once at distance > 500).
  scroller.markDragStart();
  for (let i = 1; i <= 40; i++) {
    clock += 16;
    scroller.onScroll({
      scrollTop: 2200 - i * 10,
      contentHeight: 3000,
      viewportHeight: 500,
    });
  }
  scroller.markDragEnd();

  expect(stickingCalls).toBe(1);
  expect(nearEndCalls).toBe(1);
  expect(farCalls).toBe(1);
});

test("tapping inside the timeline suppresses fold-expansion jump without losing sticking intent", () => {
  let clock = 6000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });

  // User clicks a fold trigger inside the timeline -> immediate height growth is suppressed.
  scroller.markTapInTimeline();
  clock += 20;
  expect(scroller.onContentSizeChange(2176)).toEqual({ type: "none" });
  expect(scroller.snapshot().sticking).toBe(true);

  // After the tap-fold window passes, subsequent streaming resumes following automatically.
  clock += TAP_FOLD_WINDOW_MS + 20;
  expect(scroller.onContentSizeChange(2300)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
});

test("prepend / history navigation detaches cleanly without jumping, and returning to bottom re-locks", () => {
  let clock = 7000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });

  // Detaching for older-page load prevents content growth from jumping to the end.
  scroller.detachForNavigation();
  expect(scroller.snapshot().sticking).toBe(false);
  expect(scroller.onContentSizeChange(3200)).toEqual({ type: "none" });

  // Scrolling all the way back to the bottom re-locks sticking.
  clock += 20;
  scroller.markUserScroll();
  scroller.onScroll({
    scrollTop: 2600,
    contentHeight: 3200,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
  expect(scroller.onContentSizeChange(3400)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
});

test("pending send / return-to-latest settles via onContentSizeChange without timers and freezes while inactive", () => {
  let clock = 8000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1000,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  scroller.detachForNavigation();

  // Request jump deferred until detached history rejoins live tail.
  scroller.setDetached(true);
  expect(
    scroller.requestStickToBottom({ animated: false, deferToLayout: true }),
  ).toEqual({ type: "none" });
  expect(scroller.setDetached(false)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // While offscreen (inactive), geometry zeroing from display:none is ignored,
  // and streaming growth is synced once active again.
  expect(scroller.setActive(false)).toEqual({ type: "none" });
  expect(scroller.onLayout(0)).toEqual({ type: "none" });
  scroller.onScroll({ scrollTop: 0, contentHeight: 0, viewportHeight: 0 });
  expect(scroller.snapshot().sticking).toBe(true);
  expect(scroller.onContentSizeChange(2500)).toEqual({ type: "none" });

  // Returning to active immediately syncs to the new bottom.
  expect(scroller.setActive(true)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
});
