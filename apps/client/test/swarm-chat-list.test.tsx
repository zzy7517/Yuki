import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

const fixture = "./fixtures/swarm-chat-list.tsx";

async function openFixture(options: {
  layout: "desktop" | "tablet" | "phone";
  width: number;
  height: number;
  scenario?: "task-swarm" | "legacy" | "sync";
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
      scenario: options.scenario ?? "task-swarm",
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
  test(`keeps ordinary chat lists flat and excludes Swarm worker chats (${layout})`, async () => {
    const app = await openFixture({
      layout,
      width,
      height,
      scenario: "task-swarm",
    });
    await app.waitFor("label:Expand site");
    await app.press("label:Expand site");
    await app.waitFor("label:Login audit");

    // Ordinary chats remain visible and flat (zero chat-list Swarm nesting).
    expect(app.count("label:Login audit")).toBe(1);
    expect(app.count("label:Docs")).toBe(1);
    expect(app.shows("id:swarm-nested-conv-direct")).toBe(false);
    expect(app.shows("id:swarm-nested-conv-coord")).toBe(false);

    // Swarm worker conversations are defensively excluded from ordinary top-level chat lists.
    expect(app.shows("text:API worker chat")).toBe(false);
    expect(app.shows("text:Web worker chat")).toBe(false);
    expect(app.shows("text:CSS helper chat")).toBe(false);
    expect(app.shows("text:Hidden free worker")).toBe(false);

    app.dispose();
  });
}

test("Free Chats picker stays flat and hides Swarm worker chats", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "task-swarm",
  });
  await app.waitFor("id:free-chats-trigger");

  await app.press("id:free-chats-trigger");
  await app.waitFor("id:free-chats-popover");

  expect(app.shows("id:free-chat-conv-free-lead")).toBe(true);
  expect(app.shows("id:free-chat-conv-free-solo")).toBe(true);
  expect(app.shows("id:free-chat-conv-free-worker")).toBe(false);
  expect(app.shows("id:free-chat-conv-api")).toBe(false);
  expect(app.shows("id:swarm-nested-conv-free-lead")).toBe(false);

  app.dispose();
});

test("ProjectWork renders TaskSwarmMark, Swarm attention, and TaskL2Children worker navigation", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "task-swarm",
  });
  await app.waitFor("label:Expand site");

  // Folded project summary counts the active Swarm task even though coordinator runStatus is null.
  expect(app.shows("id:project-running-p-site")).toBe(true);

  await app.press("label:Expand site");
  await app.waitFor("id:project-task-t-swarm");

  // Swarm task shows TaskSwarmMark, active running status dot, and Needs you attention tag; single task does not.
  expect(app.shows("id:task-swarm-mark-t-swarm")).toBe(true);
  expect(app.shows("id:task-swarm-mark-t-single")).toBe(false);
  expect(app.shows("id:task-status-dot-t-swarm")).toBe(true);
  expect(app.shows("id:task-swarm-attention-t-swarm")).toBe(true);

  // Live Swarm workers nest under the Swarm task in TaskL2Children (killed worker omitted).
  expect(app.shows("id:project-task-swarm-worker-t-swarm-conv-api")).toBe(true);
  expect(app.shows("id:project-task-swarm-worker-t-swarm-conv-web")).toBe(true);
  expect(app.shows("id:project-task-swarm-worker-t-swarm-conv-helper")).toBe(
    true,
  );
  expect(
    app.shows("id:project-task-swarm-worker-t-swarm-conv-free-worker"),
  ).toBe(false);

  // Clicking a worker opens its `swarmWorker` center tab inside the Swarm task.
  await app.press("id:project-task-swarm-worker-t-swarm-conv-api");
  expect(app.shows("text:tasktab:t-swarm:swarmWorker:conv-api:api")).toBe(true);

  await app.press("id:project-task-swarm-worker-t-swarm-conv-helper");
  expect(
    app.shows("text:tasktab:t-swarm:swarmWorker:conv-helper:web-css"),
  ).toBe(true);

  app.dispose();
});

test("TaskL2Children SwarmMemberDot renders a single static ring under reducedMotion", async () => {
  const animated = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "task-swarm",
    reducedMotion: false,
  });
  await animated.waitFor("label:Expand site");
  await animated.press("label:Expand site");
  await animated.waitFor("id:task-l2-swarm-dot-api");
  expect(animated.shows("id:task-l2-swarm-dot-api-halo")).toBe(true);
  expect(animated.shows("id:task-l2-swarm-dot-api-core")).toBe(true);
  expect(animated.shows("id:task-l2-swarm-dot-api-static")).toBe(false);
  animated.dispose();

  const reduced = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "task-swarm",
    reducedMotion: true,
  });
  await reduced.waitFor("label:Expand site");
  await reduced.press("label:Expand site");
  await reduced.waitFor("id:task-l2-swarm-dot-api");
  expect(reduced.shows("id:task-l2-swarm-dot-api-static")).toBe(true);
  expect(reduced.shows("id:task-l2-swarm-dot-api-halo")).toBe(false);
  expect(reduced.shows("id:task-l2-swarm-dot-api-core")).toBe(false);
  reduced.dispose();
});

test("legacy host without swarms.get renders flat list and never subscribes to swarms", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "legacy",
  });
  await app.waitFor("label:Expand site");
  await app.press("label:Expand site");
  await app.waitFor("label:Login audit");

  expect(app.shows("id:project-task-swarm-worker-t-swarm-conv-api")).toBe(
    false,
  );
  expect(app.texts("id:wire-subs")[0] ?? "").not.toContain("swarms");
  expect(app.texts("id:wire-calls")[0] ?? "").not.toContain("swarms");

  app.dispose();
});

test("createConversationSwarm respects allow gate, polls 2s active and 6s done backoff, wakes on swarm_changed, and honors swarmPanelFocus", async () => {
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
  expect(app.texts("id:wire-calls")[0] ?? "").not.toContain("swarms.get");

  // Disabling `allow` (ordinary chat gate) keeps enabled=false and issues zero calls even on conv-coord.
  await app.press("label:Toggle allow");
  await app.waitFor("text:enabled:false");
  await app.press("label:Select coord");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts("id:wire-calls")[0] ?? "").not.toContain("swarms.get");

  // Re-enabling `allow` fetches initial snapshot (`etag-1`).
  await app.press("label:Toggle allow");
  await app.waitFor("text:etag:etag-1");
  expect(app.shows("text:refs:1")).toBe(true);

  // `swarmPanelFocus` immediately opens the panel onto the requested tab;
  // with `unchanged`, both openPanel's refresh and the 2s poll preserve exact snapshot reference.
  await app.press("label:Mode unchanged");
  await app.press("label:Focus board");
  await app.waitFor("text:panel:true:board");
  await expectPresent(app.clock).runFor(2100);
  expect(app.texts("id:wire-calls")[0] ?? "").toContain(
    "swarms.get:conv-coord:etag-1",
  );
  expect(app.shows("text:etag:etag-1")).toBe(true);
  expect(app.shows("text:refs:1")).toBe(true);

  // Read error preserves the last valid snapshot rather than blanking the UI.
  await app.press("label:Mode error");
  await expectPresent(app.clock).runFor(2100);
  expect(app.shows("text:etag:etag-1")).toBe(true);

  // `swarm_changed` wire event triggers immediate refresh and marks new post seq as arrived.
  await app.press("label:Mode ok");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:etag-2");
  expect(app.shows("text:arrivals:2")).toBe(true);

  // Transitioning to `done` backs off polling from 2s to 6s, while `swarm_changed` still wakes immediately.
  await app.press("label:Mode done");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:etag-3");
  await app.press("label:Mode unchanged");
  const callsAtDone = app.texts("id:wire-calls")[0] ?? "";
  await expectPresent(app.clock).runFor(3500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsAtDone);
  await expectPresent(app.clock).runFor(3000);
  expect(app.texts("id:wire-calls")[0] ?? "").not.toBe(callsAtDone);

  // During done backoff, `swarm_changed` still wakes immediately.
  await app.press("label:Mode done");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:etag-4");

  // `{ swarm: null }` clears snapshot and closes the panel.
  await app.press("label:Mode empty");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:none");
  expect(app.shows("text:panel:false:board")).toBe(true);

  app.dispose();
});

test("createConversationSwarm stops polling after { swarm: null } and suppresses RPCs while inactive or backgrounded", async () => {
  const app = await openFixture({
    layout: "desktop",
    width: 1280,
    height: 800,
    scenario: "sync",
    selected: "conv-coord",
  });
  await app.waitFor("text:etag:etag-1");

  // Covered/inactive tab suppresses `swarm_changed` RPCs until foreground resumes.
  await app.press("label:Toggle active");
  const callsWhileInactive = app.texts("id:wire-calls")[0] ?? "";
  await app.press("label:Emit changed");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsWhileInactive);

  await app.press("label:Toggle active");
  await app.waitFor("text:etag:etag-2");

  // Background lifecycle suppresses `swarm_changed` RPCs until active resumes.
  await app.setLifecycle("background");
  const callsWhileBackground = app.texts("id:wire-calls")[0] ?? "";
  await app.press("label:Emit changed");
  await expectPresent(app.clock).runFor(4500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsWhileBackground);

  await app.setLifecycle("active");
  await app.waitFor("text:etag:etag-3");

  // `{ swarm: null }` halts further polling until a fresh `swarm_changed` event arrives.
  await app.press("label:Mode empty");
  await app.press("label:Emit changed");
  await app.waitFor("text:etag:none");
  const callsAfterEmpty = app.texts("id:wire-calls")[0] ?? "";
  await expectPresent(app.clock).runFor(6500);
  expect(app.texts("id:wire-calls")[0] ?? "").toBe(callsAfterEmpty);

  app.dispose();
});
