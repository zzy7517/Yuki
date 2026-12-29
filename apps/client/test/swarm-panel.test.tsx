import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

const fixture = "./fixtures/swarm-panel.tsx";

async function openPanelFixture(options: {
  layout?: "desktop" | "tablet" | "phone";
  width?: number;
  height?: number;
  locale?: string;
  reducedMotion?: boolean;
  scenario?:
    | "full"
    | "no-asks"
    | "task-eager"
    | "board-scroll"
    | "board-scroll-expand"
    | "board-scroll-up"
    | "board-scroll-short"
    | "ordinary-chat"
    | "legacy"
    | "readonly"
    | "slash-guard";
  title?: string;
}) {
  const app = await open(fixture, {
    platform: "linux",
    width: options.width ?? 1440,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    ...(options.reducedMotion !== undefined
      ? { reducedMotion: options.reducedMotion }
      : {}),
    clock: {},
    storage: {
      layout: options.layout ?? "desktop",
      scenario: options.scenario ?? "full",
      ...(options.title !== undefined ? { title: options.title } : {}),
    },
  });
  await expectPresent(app.clock).runFor(100);
  return app;
}

test("legacy host without swarms.get renders no SwarmStrip and sends zero swarm RPCs", async () => {
  const app = await openPanelFixture({ scenario: "legacy" });
  await expectPresent(app.clock).runFor(4500);
  expect(app.shows("id:swarm-strip")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("swarms.");
  app.dispose();
});

test("SwarmStrip displays dots, title, activity, Needs you, progress, and opens Board when asks exist", async () => {
  const app = await openPanelFixture({ scenario: "full", locale: "en-US" });
  await app.waitFor("id:swarm-strip");

  expect(app.shows("id:swarm-strip-dots")).toBe(true);
  expect(app.shows("text:Auth hardening")).toBe(true);
  expect(app.shows("id:swarm-strip-activity")).toBe(true);
  expect(app.texts().join(" ")).toContain("Auditing token verifier");
  expect(app.shows("id:swarm-strip-needs-you")).toBe(true);
  expect(app.shows("text:1/4")).toBe(true);

  // Clicking strip with open `@you` asks opens SwarmPanel directly on the Board tab.
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");
  expect(app.shows("id:swarm-tab-board")).toBe(true);

  app.dispose();
});

test("SwarmStrip renders Chinese copy cleanly and opens Overview when no open asks exist", async () => {
  const app = await openPanelFixture({ scenario: "no-asks", locale: "zh-CN" });
  await app.waitFor("id:swarm-strip");

  expect(app.shows("id:swarm-strip-needs-you")).toBe(false);
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");
  expect(app.shows("id:swarm-tab-overview")).toBe(true);
  expect(app.shows("text:概览")).toBe(true);
  expect(app.shows("text:看板")).toBe(true);
  expect(app.shows("text:成员")).toBe(true);
  expect(app.shows("text:关系图")).toBe(true);

  app.dispose();
});

test("shared snapshot drives all 4 tabs, 2s etag polling, swarm_changed refresh, and timer cleanup", async () => {
  const app = await openPanelFixture({ scenario: "no-asks" });
  await app.waitFor("id:swarm-strip");

  // Switch to unchanged mode before opening panel and switching across all 4 tabs.
  await app.press("label:Mode unchanged");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-overview");

  await app.press("role:tab >> text:Board");
  await app.waitFor("id:swarm-tab-board");
  await app.press("role:tab >> text:Members");
  await app.waitFor("id:swarm-tab-members");
  await app.press("role:tab >> text:Graph");
  await app.waitFor("id:swarm-tab-graph");

  // 2s etag poll sends `etag-1` and keeps UI intact on `{ unchanged: true }`.
  await expectPresent(app.clock).runFor(2100);
  expect(app.texts().join(" ")).toContain("swarms.get:conv-coord:etag-1");
  expect(app.shows("id:swarm-tab-graph")).toBe(true);

  // Close panel so fixture buttons are unobstructed, then trigger `swarm_changed` wire event.
  await app.press("label:Close");
  await expectPresent(app.clock).runFor(250);
  await app.press("label:Emit changed");
  await app.waitFor("text:Auth hardening v2");

  // Unmounting cleans up the 2s poll timer: no further `swarms.get` calls after 6.5s.
  const callsBeforeUnmount =
    app.texts().find((t) => t.startsWith("calls:")) ?? "";
  await app.press("label:Unmount strip");
  await expectPresent(app.clock).runFor(6500);
  const callsAfterUnmount =
    app.texts().find((t) => t.startsWith("calls:")) ?? "";
  expect(callsAfterUnmount).toBe(callsBeforeUnmount);

  app.dispose();
});

test("Overview tab shows goal, threads, worker click-to-open, and End confirmation flow", async () => {
  const app = await openPanelFixture({ scenario: "no-asks" });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-overview");

  expect(app.shows("text:Harden authentication flow")).toBe(true);
  expect(app.shows("text:Backend")).toBe(true);
  expect(app.shows("text:Other")).toBe(true);
  expect(app.shows("text:Starting")).toBe(true);
  expect(app.shows("text:Run shard group rate-limit suite")).toBe(true);
  expect(app.shows("id:swarm-progress-bar")).toBe(true);

  // Clicking a worker opens its conversation and closes the panel.
  await app.press("id:swarm-overview-worker-api");
  await expectPresent(app.clock).runFor(250);
  expect(app.shows("text:opened:conv-api")).toBe(true);
  expect(app.shows("id:swarm-panel")).toBe(false);

  // Re-open panel and test End swarm explicit confirmation (Cancel then Confirm).
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-end-btn");
  await app.press("id:swarm-end-btn");
  await app.waitFor("text:End this swarm?");
  await app.press("label:Cancel");
  await expectPresent(app.clock).runFor(250);
  expect(app.texts().join(" ")).not.toContain("swarms.end");

  await app.press("id:swarm-end-btn");
  await app.waitFor("text:End this swarm?");
  await app.press("label:End swarm >> nth=1");
  await app.waitFor("id:swarm-finished-card");
  expect(app.shows("text:All auth checks accepted.")).toBe(true);
  expect(app.shows("id:swarm-end-btn")).toBe(false);

  app.dispose();
});

test("Board tab filters channels, jumps to #ref across channels, shows out-of-window toast, and composes as you", async () => {
  const app = await openPanelFixture({ scenario: "full" });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-board");

  // Truncation caption, channels, and grouped post `#51` seq are all visible.
  expect(app.shows("text:Showing the latest 6 of 650 posts")).toBe(true);
  expect(app.shows("id:swarm-board-channels")).toBe(true);
  expect(app.shows("text:#50")).toBe(true);
  expect(app.shows("text:#51")).toBe(true);
  expect(app.shows("id:swarm-post-author-50")).toBe(true);
  expect(app.shows("id:swarm-post-author-51")).toBe(false);

  // Filter to `#design`: `#51` (in main) hides while `#55` (in design) remains visible.
  await app.press("label:#design");
  expect(app.shows("id:swarm-post-51")).toBe(false);
  expect(app.shows("id:swarm-post-55")).toBe(true);

  // Clicking `#ref` pill `#51` on `#55` switches back to All and highlights `#51`.
  await app.press("id:swarm-post-55-ref-51");
  await app.waitFor("id:swarm-post-highlighted-51");
  expect(app.shows("id:swarm-post-51")).toBe(true);

  // Highlight clears after `motion.highlight.hold` (1200ms).
  await expectPresent(app.clock).runFor(1300);
  expect(app.shows("id:swarm-post-highlighted-51")).toBe(false);

  // Clicking out-of-window `#12` shows a toast.
  await app.press("id:swarm-post-55-ref-12");
  await app.waitFor("text:Post #12 is earlier than the loaded window");

  // Mention autocomplete opens on `@a`; pressing Esc dismisses the popup without closing SwarmPanel.
  const inputLabel = "label:Post to the board, @name wakes them";
  await app.type(inputLabel, "@a");
  await app.waitFor("id:swarm-board-mentions");
  await app.keyboard.press("escape");
  expect(app.shows("id:swarm-board-mentions")).toBe(false);
  expect(app.shows("id:swarm-panel")).toBe(true);

  // Continuing to type re-opens mentions and selecting inserts `@api `.
  await app.type(inputLabel, "p");
  await app.waitFor("id:swarm-board-mentions");
  await app.press("label:Mention @api");

  // Trigger a post failure first: draft text is preserved on error!
  await app.press("label:Close");
  await expectPresent(app.clock).runFor(250);
  await app.press("label:Fail post");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-board-compose");
  await app.type(inputLabel, "@api keep legacy cookie");
  await app.press("id:swarm-board-send");
  await app.waitFor("text:Board temporarily locked");

  // Retry succeeds with the preserved draft and sends ZERO spoofed `as` field!
  await app.press("id:swarm-board-send");
  await app.waitFor("text:@api keep legacy cookie");
  expect(app.texts().join(" ")).toContain("hasAs=false");

  app.dispose();
});

test("Members tab renders parent-child tree, runtime/model, unread count, open chat, and Kill confirmation", async () => {
  const app = await openPanelFixture({ scenario: "full" });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");

  await app.press("role:tab >> text:Members");
  await app.waitFor("id:swarm-tab-members");

  expect(app.shows("id:swarm-member-row-coordinator")).toBe(true);
  expect(app.shows("id:swarm-member-row-api")).toBe(true);
  expect(app.shows("id:swarm-member-row-web")).toBe(true);
  expect(app.shows("id:swarm-member-row-web-css")).toBe(true);
  expect(app.shows("text:codex · gpt-5")).toBe(true);
  expect(app.shows("id:swarm-member-branch-api")).toBe(true);
  expect(app.shows("text:swarm/api-auth")).toBe(true);
  expect(app.shows("id:swarm-member-unread-api")).toBe(true);
  // Coordinator and already-killed members never show a Kill button.
  expect(app.shows("id:swarm-kill-coordinator")).toBe(false);
  expect(app.shows("id:swarm-kill-old-helper")).toBe(false);

  // Kill `web` via explicit ConfirmDialog.
  await app.press("id:swarm-kill-web");
  await app.waitFor("text:Remove web from swarm?");
  await app.press("label:Remove member");
  await expectPresent(app.clock).runFor(250);
  expect(app.texts().join(" ")).toContain("swarms.kill:web");
  expect(app.shows("id:swarm-kill-web")).toBe(false);

  // Clicking a live member opens its chat and closes the panel.
  await app.press("id:swarm-member-row-api");
  await expectPresent(app.clock).runFor(250);
  expect(app.shows("text:opened:conv-api")).toBe(true);
  expect(app.shows("id:swarm-panel")).toBe(false);

  app.dispose();
});

test("Graph tab renders SVG edges, supports Replay stepping and stopping, and node click opens member chat", async () => {
  // With `reducedMotion: true`, replay advances strictly on the 260ms fake-clock ticks so every step & stop is deterministically observable.
  const app = await openPanelFixture({ scenario: "full", reducedMotion: true });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");

  await app.press("role:tab >> text:Graph");
  await app.waitFor("id:swarm-tab-graph");
  expect(app.shows("id:swarm-graph-svg")).toBe(true);
  expect(app.shows("id:swarm-graph-node-coordinator")).toBe(true);
  expect(app.shows("id:swarm-graph-node-api")).toBe(true);
  expect(app.shows("id:swarm-graph-node-you")).toBe(true);

  // Replay advances across posts every 260ms and displays `#seq` caption.
  await app.press("id:swarm-graph-replay");
  expect(app.shows("id:swarm-graph-replay-caption")).toBe(true);
  expect(app.shows("text:#50")).toBe(true);
  await expectPresent(app.clock).runFor(270);
  expect(app.shows("text:#51")).toBe(true);

  // Stopping replay hides the replay caption cleanly.
  await app.press("id:swarm-graph-replay");
  expect(app.shows("id:swarm-graph-replay-caption")).toBe(false);

  // Clicking a member node closes panel and opens that member's conversation.
  await app.press("id:swarm-graph-node-api");
  await expectPresent(app.clock).runFor(250);
  expect(app.shows("text:opened:conv-api")).toBe(true);
  expect(app.shows("id:swarm-panel")).toBe(false);

  app.dispose();

  // With normal motion enabled, Replay plays Bézier `SwarmFlightDot` animations to completion without error.
  const animated = await openPanelFixture({
    scenario: "full",
    reducedMotion: false,
  });
  await animated.waitFor("id:swarm-strip");
  await animated.press("id:swarm-strip");
  await animated.waitFor("id:swarm-panel");
  await animated.press("role:tab >> text:Graph");
  await animated.waitFor("id:swarm-tab-graph");
  await animated.press("id:swarm-graph-replay");
  expect(animated.shows("id:swarm-graph-svg")).toBe(true);
  animated.dispose();
});

test("fine-grained op gating hides post, kill, and end actions when absent from hello.ops", async () => {
  const app = await openPanelFixture({ scenario: "readonly" });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-board");

  expect(app.shows("id:swarm-board-compose")).toBe(false);

  await app.press("role:tab >> text:Overview");
  await app.waitFor("id:swarm-tab-overview");
  expect(app.shows("id:swarm-end-btn")).toBe(false);

  await app.press("role:tab >> text:Members");
  await app.waitFor("id:swarm-tab-members");
  expect(app.shows("id:swarm-kill-api")).toBe(false);
  expect(app.shows("id:swarm-kill-web")).toBe(false);

  app.dispose();
});

test("phone layout renders SwarmStrip and bottom-sheet SwarmPanel cleanly", async () => {
  const app = await openPanelFixture({
    layout: "phone",
    width: 390,
    height: 844,
    scenario: "full",
  });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");
  expect(app.shows("id:swarm-tab-board")).toBe(true);
  await app.press("role:tab >> text:Overview");
  await app.waitFor("id:swarm-tab-overview");
  app.dispose();
});

test("composer /swarm slash no longer intercepts user prompts on swarm-capable or legacy hosts", async () => {
  const app = await openPanelFixture({ scenario: "slash-guard" });
  await app.waitFor("text:capable:true");
  expect(app.shows("text:capable:true")).toBe(true);
  expect(app.shows("text:legacy:true")).toBe(true);
  app.dispose();
});

test("ordinary chat renders zero SwarmStrip and sends zero swarms.get RPCs", async () => {
  const app = await openPanelFixture({ scenario: "ordinary-chat" });
  await expectPresent(app.clock).runFor(4500);
  expect(app.shows("id:swarm-strip")).toBe(false);
  expect(app.texts("id:rpc-calls")[0] ?? "").not.toContain("swarms.get");
  app.dispose();
});

test("eager 0-worker Task Swarm renders Ready copy, empty Overview, task-aware End copy, and 6s done backoff", async () => {
  const app = await openPanelFixture({ scenario: "task-eager" });
  await app.waitFor("id:swarm-strip");
  expect(app.shows("text:Ready, no workers yet")).toBe(true);
  expect(app.shows("id:swarm-strip-progress")).toBe(false);

  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-overview-empty");
  expect(app.shows("text:No workers spawned yet")).toBe(true);

  await app.press("id:swarm-end-btn");
  await app.waitFor("text:End this swarm?");
  expect(
    app.shows(
      "text:Marks the swarm finished, stops active workers, and moves the task to In review. Member chats stay viewable.",
    ),
  ).toBe(true);

  await app.press("label:End swarm >> nth=1");
  await app.waitFor("id:swarm-finished-card");

  // Close panel to set unchanged mode and confirm 6s polling backoff once done !== null.
  await app.press("label:Close");
  await expectPresent(app.clock).runFor(250);
  await app.press("label:Mode unchanged");
  const callsAfterEnd = app.texts("id:rpc-calls")[0] ?? "";
  await expectPresent(app.clock).runFor(3500);
  expect(app.texts("id:rpc-calls")[0] ?? "").toBe(callsAfterEnd);
  await expectPresent(app.clock).runFor(3000);
  expect(app.texts("id:rpc-calls")[0] ?? "").not.toBe(callsAfterEnd);

  app.dispose();
});

test("Board tab auto-scrolls to bottom on open, auto-follows live arrivals while open, and pauses after #ref jump", async () => {
  const app = await openPanelFixture({
    scenario: "board-scroll",
    width: 1280,
    height: 640,
  });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-board");
  await expectPresent(app.clock).runFor(100);

  const viewport = expectPresent(app.layout("id:swarm-board-scroll"));
  const newest = expectPresent(app.layout("id:swarm-post-75"));
  expect(newest.y + newest.height).toBeLessThanOrEqual(
    viewport.y + viewport.height + 8,
  );
  expect(newest.y).toBeGreaterThanOrEqual(viewport.y - 8);
  const firstInitial = expectPresent(app.layout("id:swarm-post-50"));
  expect(firstInitial.y).toBeLessThan(viewport.y);

  // While Board stays open, a tall (>48px) live post #76 arrives via `swarm_changed` and auto-follows to bottom.
  await expectPresent(app.clock).runFor(550);
  await app.waitFor("id:swarm-post-76");
  await expectPresent(app.clock).runFor(150);
  const post76 = expectPresent(app.layout("id:swarm-post-76"));
  expect(post76.y + post76.height).toBeLessThanOrEqual(
    viewport.y + viewport.height + 8,
  );
  expect(post76.y).toBeGreaterThanOrEqual(viewport.y - 8);

  // Jump up to #50 via the `#50` ref pill on #75, pausing bottom auto-follow.
  await app.press("id:swarm-post-75-ref-50");
  await expectPresent(app.clock).runFor(150);
  const firstAfterJump = expectPresent(app.layout("id:swarm-post-50"));
  expect(firstAfterJump.y).toBeGreaterThanOrEqual(viewport.y - 8);
  expect(firstAfterJump.y).toBeLessThan(viewport.y + viewport.height);

  // While still reading #50, live post #77 arrives: Board must stay anchored on #50 (not jump back to bottom).
  await expectPresent(app.clock).runFor(900);
  await app.waitFor("id:swarm-post-77");
  await expectPresent(app.clock).runFor(150);
  const firstStillVisible = expectPresent(app.layout("id:swarm-post-50"));
  expect(firstStillVisible.y).toBeGreaterThanOrEqual(viewport.y - 8);
  expect(firstStillVisible.y).toBeLessThan(viewport.y + viewport.height);
  const post77 = expectPresent(app.layout("id:swarm-post-77"));
  expect(post77.y).toBeGreaterThanOrEqual(viewport.y + viewport.height - 8);

  app.dispose();
});

test("Board tab follows bottom on tall-post expand without newestSeq change", async () => {
  const app = await openPanelFixture({
    scenario: "board-scroll-expand",
    width: 1280,
    height: 640,
  });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-board");
  await expectPresent(app.clock).runFor(100);

  const viewport = expectPresent(app.layout("id:swarm-board-scroll"));
  const beforeExpand = expectPresent(app.layout("id:swarm-post-75"));
  expect(beforeExpand.y + beforeExpand.height).toBeLessThanOrEqual(
    viewport.y + viewport.height + 8,
  );

  // Expanding clamped post #75 grows content height without changing newestSeq; pinned mode must follow bottom.
  await app.press("id:swarm-post-75 >> label:Show more");
  await expectPresent(app.clock).runFor(150);
  const afterExpand = expectPresent(app.layout("id:swarm-post-75"));
  expect(afterExpand.height).toBeGreaterThan(beforeExpand.height + 40);
  expect(afterExpand.y + afterExpand.height).toBeLessThanOrEqual(
    viewport.y + viewport.height + 8,
  );

  app.dispose();
});

test("Board tab immediately unpins on upward user scroll (overflowing and initially short boards) and re-pins at bottom", async () => {
  // 1. Overflowing board: upward scroll unpins before #76 arrives, scrolling back down re-pins for #77.
  const app = await openPanelFixture({
    scenario: "board-scroll-up",
    width: 1280,
    height: 640,
  });
  await app.waitFor("id:swarm-strip");
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-tab-board");
  await expectPresent(app.clock).runFor(100);

  const viewport = expectPresent(app.layout("id:swarm-board-scroll"));
  await app.scroll("id:swarm-board-scroll", -360);
  await expectPresent(app.clock).runFor(100);

  await expectPresent(app.clock).runFor(500);
  await app.waitFor("id:swarm-post-76");
  await expectPresent(app.clock).runFor(150);
  const post76WhileFree = expectPresent(app.layout("id:swarm-post-76"));
  expect(post76WhileFree.y).toBeGreaterThanOrEqual(
    viewport.y + viewport.height - 8,
  );

  // Scroll back to bottom: mode returns to pinned so #77 auto-follows.
  await app.scroll("id:swarm-board-scroll", 800);
  await expectPresent(app.clock).runFor(900);
  await app.waitFor("id:swarm-post-77");
  await expectPresent(app.clock).runFor(150);
  const post77Pinned = expectPresent(app.layout("id:swarm-post-77"));
  expect(post77Pinned.y + post77Pinned.height).toBeLessThanOrEqual(
    viewport.y + viewport.height + 8,
  );
  app.dispose();

  // 2. Initially short board (fits viewport, no initial onScroll): grows to overflow, user scrolls UP -> must unpin!
  const shortApp = await openPanelFixture({
    scenario: "board-scroll-short",
    width: 1280,
    height: 640,
  });
  await shortApp.waitFor("id:swarm-strip");
  await shortApp.press("id:swarm-strip");
  await shortApp.waitFor("id:swarm-tab-board");
  await expectPresent(shortApp.clock).runFor(650);
  await shortApp.waitFor("id:swarm-post-75");
  await expectPresent(shortApp.clock).runFor(150);

  const shortViewport = expectPresent(shortApp.layout("id:swarm-board-scroll"));
  const post75 = expectPresent(shortApp.layout("id:swarm-post-75"));
  expect(post75.y + post75.height).toBeLessThanOrEqual(
    shortViewport.y + shortViewport.height + 8,
  );

  await shortApp.scroll("id:swarm-board-scroll", -360);
  await expectPresent(shortApp.clock).runFor(800);
  await shortApp.waitFor("id:swarm-post-76");
  await expectPresent(shortApp.clock).runFor(150);
  const post76Unpinned = expectPresent(shortApp.layout("id:swarm-post-76"));
  expect(post76Unpinned.y).toBeGreaterThanOrEqual(
    shortViewport.y + shortViewport.height - 8,
  );
  shortApp.dispose();
});

test("SwarmStrip truncates a long 80-char title without pushing Needs you or progress off-screen", async () => {
  const longAsciiTitle =
    "End-to-end authentication hardening and cross-service session audit verification";
  const longCjkTitle =
    "跨服务认证链路安全加固与全量会话边界审计回归验证任务总览长标题防溢出检查用例";
  expect(longAsciiTitle.length).toBe(80);

  for (const title of [longAsciiTitle, longCjkTitle]) {
    const app = await openPanelFixture({
      layout: "phone",
      width: 360,
      height: 800,
      scenario: "full",
      title,
    });
    await app.waitFor("id:swarm-strip");

    const strip = expectPresent(app.layout("id:swarm-strip"));
    const needsYou = expectPresent(app.layout("id:swarm-strip-needs-you"));
    const progress = expectPresent(app.layout("id:swarm-strip-progress"));

    expect(strip.width).toBeLessThanOrEqual(360);
    expect(needsYou.width).toBeGreaterThan(0);
    expect(needsYou.clipped).toBe(false);
    expect(needsYou.x).toBeGreaterThanOrEqual(strip.x);
    expect(needsYou.x + needsYou.width).toBeLessThanOrEqual(
      strip.x + strip.width,
    );
    expect(progress.width).toBeGreaterThan(0);
    expect(progress.clipped).toBe(false);
    expect(progress.x).toBeGreaterThanOrEqual(strip.x);
    expect(progress.x + progress.width).toBeLessThanOrEqual(
      strip.x + strip.width,
    );

    app.dispose();
  }
});

test("SwarmPanel controller skips swarm_changed RPCs while backgrounded or covered and refreshes on foreground resume", async () => {
  const app = await openPanelFixture({ scenario: "no-asks" });
  await app.waitFor("id:swarm-strip");

  // Backgrounded app (`lifecycle() !== "active"`) must not fire `swarms.get` on `swarm_changed`.
  const callsBeforeBg =
    app.texts().find((text) => text.startsWith("calls:")) ?? "";
  await app.setLifecycle("background");
  await app.press("label:Emit changed");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts().find((text) => text.startsWith("calls:")) ?? "").toBe(
    callsBeforeBg,
  );
  expect(app.shows("text:Auth hardening v2")).toBe(false);

  // Resuming foreground refreshes immediately via the reactive effect.
  await app.setLifecycle("active");
  await app.waitFor("text:Auth hardening v2");

  // Covered chat (`active() === false`) also suppresses `swarm_changed` RPCs until active again.
  await app.press("label:Toggle active");
  const callsWhileInactive =
    app.texts().find((text) => text.startsWith("calls:")) ?? "";
  await app.press("label:Emit changed");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts().find((text) => text.startsWith("calls:")) ?? "").toBe(
    callsWhileInactive,
  );

  await app.press("label:Toggle active");
  await expectPresent(app.clock).runFor(100);
  expect(app.texts().find((text) => text.startsWith("calls:")) ?? "").not.toBe(
    callsWhileInactive,
  );

  app.dispose();
});
