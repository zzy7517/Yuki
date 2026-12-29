import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

const fixture = "./fixtures/swarm-chat-list.tsx";

async function openFixture(options: {
  layout: "desktop" | "tablet" | "phone";
  width: number;
  height: number;
  scenario?: "nested" | "orphan" | "legacy" | "sync" | "leader-swarm";
  selected?: string;
  reducedMotion?: boolean;
}) {
  const app = await open(fixture, {
    platform: "linux",
    width: options.width,
    height: options.height,
    locale: "en-US",
    clock: {},
    ...(options.reducedMotion !== undefined
      ? { reducedMotion: options.reducedMotion }
      : {}),
    storage: {
      layout: options.layout,
      scenario: options.scenario ?? "nested",
      ...(options.selected !== undefined ? { selected: options.selected } : {}),
    },
  });
  await expectPresent(app.clock).runFor(100);
  return app;
}

for (const [layout, width, height] of [
  ["desktop", 1280, 800],
  ["tablet", 1024, 800],
  ["phone", 390, 844],
] as const) {
  test(`nests swarm workers under coordinator without top-level duplicates (${layout})`, async () => {
    const app = await openFixture({
      layout,
      width,
      height,
      scenario: "nested",
    });
    await app.waitFor("label:Login audit");

    // Coordinator and non-swarm chat appear once at top level; nested workers appear ONLY nested.
    expect(app.count("label:Login audit")).toBe(1);
    expect(app.count("label:Docs")).toBe(1);
    expect(app.shows("id:swarm-nested-conv-coord")).toBe(true);
    expect(app.count("id:swarm-member-chat-conv-api")).toBe(1);
    expect(app.count("id:swarm-member-chat-conv-web")).toBe(1);
    expect(app.count("id:swarm-member-chat-conv-helper")).toBe(1);
    // Worker conversation titles must NOT duplicate at top level.
    expect(app.shows("text:API audit")).toBe(false);
    expect(app.shows("text:Web audit")).toBe(false);
    expect(app.shows("text:CSS fix")).toBe(false);

    // Clicking nested worker and level-2 helper opens their conversations.
    await app.press("id:swarm-member-chat-conv-api");
    expect(app.shows("text:selected:conv-api")).toBe(true);
    await app.press("id:swarm-member-chat-conv-helper");
    expect(app.shows("text:selected:conv-helper")).toBe(true);

    app.dispose();
  });
}

test("fold/expand swarm children rolls up unread count and project folder rollup includes nested workers", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "nested",
  });
  await app.waitFor("id:swarm-fold-conv-coord");

  // Fold nested swarm members under coordinator: member rows hide and folded unread pill shows 2.
  await app.press("id:swarm-fold-conv-coord");
  expect(app.shows("id:swarm-member-chat-conv-api")).toBe(false);
  expect(app.shows("id:swarm-folded-unread-conv-coord")).toBe(true);

  // Expand again: nested workers return.
  await app.press("id:swarm-fold-conv-coord");
  expect(app.shows("id:swarm-member-chat-conv-api")).toBe(true);

  // Folding the project rolls up nested worker unread count into the project header.
  await app.press("label:Fold site");
  expect(app.shows("label:Login audit")).toBe(false);
  expect(app.texts().join(" ")).toContain("2");
  await app.press("label:Expand site");
  expect(app.shows("label:Login audit")).toBe(true);

  app.dispose();
});

test("unified Free Chats picker nests free-chat swarm workers and finds workers via search", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "nested",
  });
  await app.waitFor("id:free-chats-trigger");

  await app.press("id:free-chats-trigger");
  await app.waitFor("id:free-chats-popover");

  // Free-chat coordinator shows once; worker is nested under it with zero top-level duplicate.
  expect(app.shows("id:free-chat-conv-free-lead")).toBe(true);
  expect(app.shows("id:free-chat-conv-free-worker")).toBe(false);
  expect(app.shows("id:swarm-nested-conv-free-lead")).toBe(true);
  expect(app.count("id:swarm-member-chat-conv-free-worker")).toBe(1);

  // Searching finds the nested worker by member name and shows its Swarm subtitle.
  await app.type("label:Search chat, project, or #task", "research");
  await app.waitFor("id:free-chat-conv-free-worker");
  expect(app.shows("text:Swarm · Research sprint")).toBe(true);

  // Clicking the matched worker selects it and closes the popover.
  await app.press("id:free-chat-conv-free-worker");
  expect(app.shows("text:selected:conv-free-worker")).toBe(true);

  app.dispose();
});

test("Free Chats picker keeps workers visible when their coordinator is pinned outside freeChatChoices", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "leader-swarm",
  });
  await app.waitFor("id:swarm-nested-conv-leader");

  // In the sidebar, the worker nests under the pinned Global Leader row.
  expect(app.count("id:swarm-member-chat-conv-leader-worker")).toBe(1);

  // Opening Free Chats excludes the pinned leader row, so its worker must remain visible
  // at top level in the picker instead of disappearing into an empty no-match state.
  await app.press("id:free-chats-trigger");
  await app.waitFor("id:free-chats-popover");
  expect(app.shows("id:free-chats-no-match")).toBe(false);
  expect(app.shows("id:free-chat-conv-leader-worker")).toBe(true);
  await app.press("id:free-chat-conv-leader-worker");
  expect(app.shows("text:selected:conv-leader-worker")).toBe(true);

  app.dispose();
});

test("SwarmMemberDot renders a single static ring under reducedMotion without a stacked core dot", async () => {
  const animated = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "nested",
    reducedMotion: false,
  });
  await animated.waitFor("id:swarm-member-dot-api");
  expect(animated.shows("id:swarm-member-dot-api-halo")).toBe(true);
  expect(animated.shows("id:swarm-member-dot-api-core")).toBe(true);
  expect(animated.shows("id:swarm-member-dot-api-static")).toBe(false);
  animated.dispose();

  const reduced = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "nested",
    reducedMotion: true,
  });
  await reduced.waitFor("id:swarm-member-dot-api");
  expect(reduced.shows("id:swarm-member-dot-api-static")).toBe(true);
  expect(reduced.shows("id:swarm-member-dot-api-halo")).toBe(false);
  expect(reduced.shows("id:swarm-member-dot-api-core")).toBe(false);
  reduced.dispose();
});

test("orphan fallback keeps workers visible at top level when coordinator is archived", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "orphan",
  });
  await app.waitFor("label:API audit");

  expect(app.shows("id:swarm-nested-conv-coord")).toBe(false);
  expect(app.count("label:API audit")).toBe(1);
  expect(app.count("label:Web audit")).toBe(1);
  expect(app.count("label:CSS fix")).toBe(1);
  await app.press("label:API audit");
  expect(app.shows("text:selected:conv-api")).toBe(true);

  app.dispose();
});

test("legacy host without swarms.get renders flat list and never subscribes to swarms", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "legacy",
  });
  await app.waitFor("label:Login audit");

  // Flat list: no nesting, every conversation visible at top level.
  expect(app.shows("id:swarm-nested-conv-coord")).toBe(false);
  expect(app.count("label:API audit")).toBe(1);
  expect(app.count("label:Web audit")).toBe(1);
  expect(app.count("label:CSS fix")).toBe(1);

  // Zero wire subscriptions or RPC calls to `swarms`.
  const allText = app.texts().join(" ");
  expect(allText).not.toContain("swarms");

  app.dispose();
});

test("createConversationSwarm skips idle polling on non-swarm chats, syncs on swarm_changed and 2s etag poll, preserves snapshot on unchanged/error, and closes on null", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "sync",
    selected: "conv-docs",
  });
  await app.waitFor("text:enabled:true");

  // Non-swarm conversation: zero `swarms.get` calls even after multiple 2s ticks.
  await expectPresent(app.clock).runFor(6500);
  expect(app.shows("text:etag:none")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("swarms.get");

  // Switching to coordinator fetches initial snapshot (`etag-1`).
  await app.press("label:Select coord");
  await app.waitFor("text:etag:etag-1");
  expect(app.shows("text:refs:1")).toBe(true);

  // Switch server to `unchanged`, open panel (triggers immediate etag refresh), then advance 2s poll:
  // both send `etag-1` and preserve the exact same snapshot reference (`refs:1`).
  await app.press("label:Mode unchanged");
  await app.press("label:Open panel");
  expect(app.shows("text:panel:true")).toBe(true);
  await expectPresent(app.clock).runFor(2100);
  expect(app.texts().join(" ")).toContain("swarms.get:conv-coord:etag-1");
  expect(app.shows("text:etag:etag-1")).toBe(true);
  expect(app.shows("text:refs:1")).toBe(true);

  // Read error preserves the last valid snapshot rather than blanking the UI.
  await app.press("label:Mode error");
  await expectPresent(app.clock).runFor(2100);
  expect(app.shows("text:etag:etag-1")).toBe(true);
  expect(app.shows("text:panel:true")).toBe(true);

  // `swarm_changed` wire event triggers immediate refresh and marks new post seq as arrived.
  await app.press("label:Mode ok");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:etag-2");
  expect(app.shows("text:arrivals:2")).toBe(true);

  // Backgrounding (`active = false`) pauses 2s polling so idle tabs do not poll.
  await app.press("label:Toggle active");
  await expectPresent(app.clock).runFor(6500);
  expect(app.shows("text:etag:etag-2")).toBe(true);
  await app.press("label:Toggle active");

  // `{ swarm: null }` clears snapshot and closes the panel.
  await app.press("label:Mode empty");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:none");
  expect(app.shows("text:panel:false")).toBe(true);

  app.dispose();
});

test("createConversationSwarm stops 2s polling after { swarm: null } even while summary still matches", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "sync",
    selected: "conv-coord",
  });
  await app.waitFor("text:etag:etag-1");

  // Retired swarm still sits in `summary()`, yet `swarms.get` responds `{ swarm: null }`.
  await app.press("label:Mode empty");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:none");

  const callsAfterEmpty = app.texts("id:wire-calls")[0] ?? "";
  expect(callsAfterEmpty).toContain("swarms.get:conv-coord:");

  // Advancing multiple 2s poll intervals must issue ZERO further `swarms.get` polls.
  await expectPresent(app.clock).runFor(6500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsAfterEmpty);

  // Foreground toggle while summary mark is unchanged must also not re-arm polling.
  await app.press("label:Toggle active");
  await app.press("label:Toggle active");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsAfterEmpty);

  // A fresh `swarm_changed` event resets the empty verdict and resumes syncing.
  await app.press("label:Mode ok");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:etag-2");

  app.dispose();
});

test("createConversationSwarm skips swarm_changed RPCs while inactive or backgrounded and refreshes on resume", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "sync",
    selected: "conv-coord",
  });
  await app.waitFor("text:etag:etag-1");

  // Covered/inactive chat (`active() === false`) must not fire `swarms.get` on `swarm_changed`.
  await app.press("label:Toggle active");
  const callsWhileInactive = app.texts("id:wire-calls")[0] ?? "";
  await app.press("label:Emit changed");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsWhileInactive);
  expect(app.shows("text:etag:etag-1")).toBe(true);

  // Returning to active refreshes immediately via the reactive effect.
  await app.press("label:Toggle active");
  await app.waitFor("text:etag:etag-2");

  // App background lifecycle must also suppress `swarm_changed` RPCs until foreground resumes.
  await app.setLifecycle("background");
  const callsWhileBackground = app.texts("id:wire-calls")[0] ?? "";
  await app.press("label:Emit changed");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsWhileBackground);
  expect(app.shows("text:etag:etag-2")).toBe(true);

  await app.setLifecycle("active");
  await app.waitFor("text:etag:etag-3");

  app.dispose();
});
