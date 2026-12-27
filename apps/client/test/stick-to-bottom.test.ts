import { expect, test } from "nsh/test";
import {
  createStickToBottom,
  TAP_FOLD_WINDOW_MS,
  UPWARD_DETACH_PX,
} from "../src/pages/chat/stick-to-bottom";

test("upward displacement >= 24px (wheel, touch, or scrollbar thumb drag) immediately detaches and never fights back", () => {
  let clock = 1000;
  const stickingEvents: boolean[] = [];
  const scroller = createStickToBottom({
    now: () => clock,
    callbacks: {
      onStickingChange: (next) => {
        stickingEvents.push(next);
      },
    },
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

  // User scrolls up by UPWARD_DETACH_PX (24px) — e.g. dragging desktop scrollbar thumb with no wheel/touch event.
  clock += 1000;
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
});

test("same-frame streaming growth, content shrink clamping, and rubber-band overscroll never falsely detach", () => {
  let clock = 3000;
  const scroller = createStickToBottom({ now: () => clock });
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });

  // Streaming grows contentHeight by 120px while scrollTop stays flat (1400 -> 1400): stays locked.
  clock += 16;
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2120,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
  expect(scroller.onContentSizeChange(2120)).toEqual({ type: "none" });

  // If scrollTop had drifted behind native `autoscrollToBottomThreshold` with no user upward drag,
  // the next content growth recovers via JS scrollToEnd instead of staying stranded.
  clock += 16;
  expect(scroller.onContentSizeChange(2280)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Once resting at the bottom (distance = 0), streaming growth is handled natively by List's
  // maintainVisibleContentPosition without queuing a redundant JS scrollToEnd.
  scroller.onScroll({
    scrollTop: 1680,
    contentHeight: 2280,
    viewportHeight: 600,
  });
  clock += 16;
  expect(scroller.onContentSizeChange(2360)).toEqual({
    type: "none",
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Content shrinks (e.g. a row collapses) and browser clamps scrollTop 1760 -> 1500 while still at bottom (distance = 0).
  scroller.onScroll({
    scrollTop: 1760,
    contentHeight: 2360,
    viewportHeight: 600,
  });
  scroller.onScroll({
    scrollTop: 1500,
    contentHeight: 2100,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Rubber-band bounce past bottom (1500 -> 1530 -> 1500) never detaches.
  scroller.onScroll({
    scrollTop: 1530,
    contentHeight: 2100,
    viewportHeight: 600,
  });
  scroller.onScroll({
    scrollTop: 1500,
    contentHeight: 2100,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Small upward jitter (< 24px) also does not detach.
  scroller.onScroll({
    scrollTop: 1485,
    contentHeight: 2100,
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

  // Now detach by upward scroll.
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
      onStickingChange: () => {
        stickingCalls++;
      },
      onNearEndChange: () => {
        nearEndCalls++;
      },
      onFarFromEndChange: () => {
        farCalls++;
      },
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
  for (let i = 1; i <= 30; i++) {
    clock += 16;
    scroller.onScroll({
      scrollTop: 2500 - i * 10,
      contentHeight: 3000,
      viewportHeight: 500,
    });
  }

  expect(stickingCalls).toBe(1);
  expect(nearEndCalls).toBe(1);
  expect(farCalls).toBe(0);

  // Scroll another 400px up (crossing farFromEnd once at distance > 500).
  for (let i = 1; i <= 40; i++) {
    clock += 16;
    scroller.onScroll({
      scrollTop: 2200 - i * 10,
      contentHeight: 3000,
      viewportHeight: 500,
    });
  }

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

  // Scrolling all the way back to the bottom re-locks sticking (native maintainVisibleContentPosition resumes).
  clock += 20;
  scroller.onScroll({
    scrollTop: 2600,
    contentHeight: 3200,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(true);
  expect(scroller.onContentSizeChange(3400)).toEqual({
    type: "none",
  });
});

test("returning from detached history defers pendingFollow until live rows lay out in onContentSizeChange", () => {
  const scroller = createStickToBottom();
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1000,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  scroller.detachForNavigation();

  scroller.setDetached(true);
  expect(
    scroller.requestStickToBottom({ animated: false, deferToLayout: true }),
  ).toEqual({ type: "none" });

  // setDetached(false) preserves pendingFollow so the jump fires AFTER the live tail mounts.
  scroller.setDetached(false);
  expect(scroller.snapshot().pendingFollow).toBe(true);
  expect(scroller.onContentSizeChange(2400)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  expect(scroller.snapshot().pendingFollow).toBe(false);
});

test("composer shrinking on send (viewport expansion + scrollTop clamp) never falsely detaches or eats pendingFollow", () => {
  const scroller = createStickToBottom();
  // Resting at bottom with a tall multi-line composer (viewport shrunk to 500).
  scroller.onLayout(500);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1500,
    contentHeight: 2000,
    viewportHeight: 500,
  });

  // User hits Send: requestStickToBottom arms pendingFollow.
  expect(scroller.requestStickToBottom({ animated: false })).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // Composer clears -> viewport expands 500 -> 600 BEFORE the new row lays out.
  // onLayout must NOT consume pendingFollow before onContentSizeChange runs.
  scroller.onLayout(600);
  expect(scroller.snapshot().pendingFollow).toBe(true);

  // Scroll view clamps scrollTop down by 100 (1500 -> 1400) while new row adds 140px (2000 -> 2140).
  const scrollRes = scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2140,
    viewportHeight: 600,
  });
  expect(scrollRes.detachedByUser).toBe(false);
  expect(scroller.snapshot().sticking).toBe(true);

  // Arriving row layout still receives its scrollToEnd.
  expect(scroller.onContentSizeChange(2140)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  expect(scroller.snapshot().sticking).toBe(true);
});

test("sending from bottom preserves pendingFollow across pre-send onScroll and follows both user and reply rows", () => {
  const scroller = createStickToBottom();
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });

  // Send while already at bottom (distance = 0, animated = false).
  expect(scroller.requestStickToBottom({ animated: false })).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // Pre-send onScroll at the old contentHeight (2000) must NOT clear pendingFollow.
  scroller.onScroll({
    scrollTop: 1400,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().pendingFollow).toBe(true);

  // Optimistic user row lays out -> scrollToEnd fires and stays chasing until scroll settles.
  expect(scroller.onContentSizeChange(2120)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  expect(scroller.snapshot().pendingFollow).toBe(false);

  // Host reply row arrives before the previous scroll finishes -> still scrolls to end.
  expect(scroller.onContentSizeChange(2300)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // Once scroll lands at the new bottom, normal streaming returns to native follow.
  scroller.onScroll({
    scrollTop: 1700,
    contentHeight: 2300,
    viewportHeight: 600,
  });
  expect(scroller.onContentSizeChange(2380)).toEqual({ type: "none" });
});

test("first overflow in a short chat with no prior scrollTop never falsely detaches on send", () => {
  const scroller = createStickToBottom();
  // Short chat fits inside the 600px viewport: no onScroll has ever fired.
  scroller.onLayout(600);
  scroller.onContentSizeChange(300);

  // User sends a message; optimistic row still fits inside 600px.
  expect(scroller.requestStickToBottom({ animated: false })).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  expect(scroller.onContentSizeChange(420)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // Agent reply overflows the viewport (760 > 600) and the very first onScroll reports scrollTop 0.
  const firstScroll = scroller.onScroll({
    scrollTop: 0,
    contentHeight: 760,
    viewportHeight: 600,
  });
  expect(firstScroll.detachedByUser).toBe(false);
  expect(scroller.snapshot().sticking).toBe(true);

  // Next streaming growth follows to the bottom instead of getting stuck.
  expect(scroller.onContentSizeChange(900)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
});

test("content shrink (steer fold / row re-measure) does not falsely detach, while genuine upward scroll during shrink still detaches", () => {
  const scroller = createStickToBottom();
  scroller.onLayout(600);
  scroller.onContentSizeChange(2200);
  scroller.onScroll({
    scrollTop: 1600,
    contentHeight: 2200,
    viewportHeight: 600,
  });

  // Steer row folds into reply: contentHeight shrinks 80px and scrollTop shifts down 80px.
  const foldRes = scroller.onScroll({
    scrollTop: 1520,
    contentHeight: 2130,
    viewportHeight: 600,
  });
  expect(foldRes.detachedByUser).toBe(false);
  expect(scroller.snapshot().sticking).toBe(true);

  // Re-settle at bottom.
  scroller.onScroll({
    scrollTop: 1600,
    contentHeight: 2200,
    viewportHeight: 600,
  });

  // Genuine 40px upward user scroll during a 50px content shrink (scrollTop drops 90px total)
  // still isolates effectiveDeltaUp = 40 >= 24 and detaches immediately.
  const userUpRes = scroller.onScroll({
    scrollTop: 1510,
    contentHeight: 2150,
    viewportHeight: 600,
  });
  expect(userUpRes.detachedByUser).toBe(true);
  expect(scroller.snapshot().sticking).toBe(false);
});

test("onScrollEnd snaps to bottom when real distanceFromEnd remains after animated send", () => {
  const scroller = createStickToBottom();
  scroller.onLayout(600);
  scroller.onContentSizeChange(2000);
  scroller.onScroll({
    scrollTop: 800,
    contentHeight: 2000,
    viewportHeight: 600,
  });
  expect(scroller.snapshot().sticking).toBe(false);

  // User sends while scrolled up -> animated chase starts.
  expect(scroller.requestStickToBottom({ animated: true })).toEqual({
    type: "scrollToEnd",
    animated: true,
  });
  expect(scroller.onContentSizeChange(2200)).toEqual({
    type: "scrollToEnd",
    animated: true,
  });

  // Animation ends before reaching the new bottom (distanceFromEnd is still 800 > 2).
  expect(scroller.onScrollEnd()).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
});

test("virtual-list scrollTop jitter on the send layout frame does not detach, while pure upward scroll still detaches", () => {
  const scroller = createStickToBottom();
  scroller.onLayout(600);
  scroller.onContentSizeChange(5600);
  scroller.onScroll({
    scrollTop: 5000,
    contentHeight: 5600,
    viewportHeight: 600,
  });

  // User sends: pendingFollow is armed while newly appended rows and recycled cells lay out.
  expect(scroller.requestStickToBottom({ animated: false })).toEqual({
    type: "scrollToEnd",
    animated: false,
  });

  // Same frame: contentHeight mutates (5600 -> 5800) AND an estimated cell re-measurement shifts
  // scrollTop down by 30px (5000 -> 4970). Must NOT falsely detach.
  const jitter = scroller.onScroll({
    scrollTop: 4970,
    contentHeight: 5800,
    viewportHeight: 600,
  });
  expect(jitter.detachedByUser).toBe(false);
  expect(scroller.snapshot().sticking).toBe(true);

  // A genuine pure user upward scroll (contentHeight unchanged) still detaches immediately.
  const userScroll = scroller.onScroll({
    scrollTop: 4940,
    contentHeight: 5800,
    viewportHeight: 600,
  });
  expect(userScroll.detachedByUser).toBe(true);
  expect(scroller.snapshot().sticking).toBe(false);
});

test("V3: content growth reported before the first onScroll never falsely detaches", () => {
  // Sequence 1: initial layout + content size, then growth via onContentSizeChange before any onScroll.
  const scroller = createStickToBottom();
  scroller.onLayout(100);
  scroller.onContentSizeChange(200);
  expect(scroller.onContentSizeChange(224)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  const first = scroller.onScroll({
    scrollTop: 100,
    contentHeight: 224,
    viewportHeight: 100,
  });
  expect(first.detachedByUser).toBe(false);
  expect(scroller.snapshot().sticking).toBe(true);

  // Sequence 2: onContentSizeChange arrives before any onLayout or onScroll (fresh start).
  const fresh = createStickToBottom();
  expect(fresh.onContentSizeChange(230)).toEqual({
    type: "scrollToEnd",
    animated: false,
  });
  const freshFirst = fresh.onScroll({
    scrollTop: 100,
    contentHeight: 230,
    viewportHeight: 100,
  });
  expect(freshFirst.detachedByUser).toBe(false);
  expect(fresh.snapshot().sticking).toBe(true);

  // Contrast: if the user actually scrolls up 40pt on top of 24pt pre-scroll growth, still detaches.
  const scrolled = createStickToBottom();
  scrolled.onLayout(100);
  scrolled.onContentSizeChange(200);
  scrolled.onContentSizeChange(224);
  const up = scrolled.onScroll({
    scrollTop: 60,
    contentHeight: 224,
    viewportHeight: 100,
  });
  expect(up.detachedByUser).toBe(true);
  expect(scrolled.snapshot().sticking).toBe(false);
});

test("V20: scrolling up after viewport expansion without an intermediate onScroll still detaches", () => {
  const scroller = createStickToBottom();
  // First scroll establishes baseline at scrollTop = 60, content = 200, viewport = 100.
  scroller.onScroll({
    scrollTop: 60,
    contentHeight: 200,
    viewportHeight: 100,
  });
  expect(scroller.snapshot().sticking).toBe(true);

  // Viewport expands 100 -> 140 while scrollTop stays at 60 (distance becomes 0, no onScroll emitted).
  scroller.onLayout(140);
  expect(scroller.snapshot().distanceFromEnd).toBe(0);

  // User scrolls up 40pt (60 -> 20, distance = 40 >= 24): must detach immediately.
  const res = scroller.onScroll({
    scrollTop: 20,
    contentHeight: 200,
    viewportHeight: 140,
  });
  expect(res.detachedByUser).toBe(true);
  expect(scroller.snapshot().sticking).toBe(false);
});
