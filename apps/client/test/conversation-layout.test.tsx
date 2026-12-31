import { motion } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// The conversation page is three blocks: the header, the message area and the
// composer. Whatever the message area holds (the loading skeleton, the empty
// note, an error or a few messages), it holds it inside, and the composer is
// its own block after it rather than part of what the timeline draws. Where
// the blocks land on screen is shown in the PR with a real browser.

const fixture = "./fixtures/conversation-layout.tsx";
const messages = "id:conversation-messages";
const composer = "id:conversation-composer";
const skeleton = "label:Loading conversation…";

const sizes = [
  ["desktop", 1440, 900],
  ["tablet", 834, 1112],
  ["phone", 390, 844],
] as const;

const states = [
  ["loading", skeleton],
  // A chat of one, before anything is said, names who it is with.
  ["empty", "text:Chat with Agent"],
  ["short", "text:Pong."],
] as const;

for (const [name, width, height] of sizes) {
  for (const [scenario, content] of states)
    test(`${scenario}: the message area holds it and the composer comes after (${name})`, async () => {
      const app = await open(fixture, {
        width,
        height,
        locale: "en-US",
        urlScheme: `yuki://fixture/${scenario}`,
      });
      // A skeleton is drawn only once its wait has lasted `motion.reveal`.
      if (scenario === "loading") await app.wait(motion.reveal + 50);
      expect(app.shows(`${messages} >> ${content}`)).toBe(true);
      expect(app.shows(composer)).toBe(true);
      expect(app.shows(`${messages} >> ${composer}`)).toBe(false);
      expect(app.shows(`${messages} >> ${skeleton}`)).toBe(
        scenario === "loading",
      );
      if (scenario === "short") {
        expect(app.shows(`${messages} >> label:Retry`)).toBe(false);
        expect(app.shows(`${messages} >> label:Copy`)).toBe(true);
        expect(app.shows(`${messages} >> label:Edit`)).toBe(true);
      }
      // The empty chat's heading is the name, in the strong weight, in every layout.
      if (scenario === "empty") {
        const title = app.spanStyle(`${messages} >> ${content}`);
        expect(title.fontWeight).toBe(600);
      }
    });
}

for (const width of [1440, 390]) {
  test(`conversation gaps include actions between turns (${width})`, async () => {
    const app = await open(fixture, {
      width,
      height: 1100,
      locale: "en-US",
      urlScheme: "yuki://fixture/no-outline",
    });
    await app.waitFor("text:Message 80");
    const last = (id: string, offset = 1) =>
      expectPresent(
        app.layout(`id:${id} >> nth=${app.count(`id:${id}`) - offset}`),
      );
    const bubble = last("user-bubble");
    const reply = last("reply-answer", 2);
    expect(last("reply-meta").y - bubble.y - bubble.height).toBe(36);
    expect(bubble.y - reply.y - reply.height).toBe(56);
    expect(last("message-actions").height).toBeGreaterThanOrEqual(24);
    expect(last("reply-actions", 2).height).toBeGreaterThanOrEqual(24);
    app.dispose();
  });
}

test("short conversations do not reserve an index for a single exchange", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    urlScheme: "yuki://fixture/short",
  });
  expect(app.count("label:Reply 1")).toBe(0);
  expect(app.count("label:Prompt 1")).toBe(0);
  expect(app.count("id:conversation-outline")).toBe(0);
  app.dispose();
});

test("a long outline keeps the active turn in view and scrolls separately", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 540,
    platform: "macos",
    urlScheme: "yuki://fixture/outline",
  });
  await app.waitFor("id:conversation-outline");
  const rail = () => expectPresent(app.layout("id:conversation-outline"));
  const tick = (n: number) => expectPresent(app.layout(`label:Prompt ${n}`));
  await app.waitUntil(
    () => tick(40).y + tick(40).height <= rail().y + rail().height,
  );
  expect(rail().height).toBeLessThanOrEqual(270);
  // The index lives in the pane margin. The 800px cap and the two inner
  // gutters still describe the message list itself.
  expect(expectPresent(app.layout(messages)).width).toBe(832);
  expect(expectPresent(app.layout(composer)).x).toBe(
    expectPresent(app.layout(messages)).x,
  );
  expect(expectPresent(app.layout(composer)).width).toBe(
    expectPresent(app.layout(messages)).width,
  );
  expect(tick(1).y).toBeLessThan(rail().y);
  await app.scroll("id:conversation-outline", -400);
  await app.waitUntil(() => tick(1).y === rail().y);
  expect(expectPresent(app.layout("id:turn-tick-m79")).width).toBe(24);
  await app.press("label:Prompt 1");
  await app.waitUntil(() => app.layout("id:turn-tick-m1")?.width === 24);
  expect(app.shows("text:Message 1")).toBe(true);
  app.dispose();
});

for (const [width, scenario] of [
  [390, "outline"],
  [1440, "no-outline"],
] as const) {
  test(`hide the index on phones and when disabled (${width})`, async () => {
    const app = await open(fixture, {
      width,
      height: 844,
      urlScheme: `yuki://fixture/${scenario}`,
    });
    await app.waitFor("text:Message 80");
    expect(app.count("id:conversation-outline")).toBe(0);
    app.dispose();
  });
}

test("a phone that lost the host before any message shows the error in the message area", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/offline",
    clock: {},
  });
  // Said only once the connection has been gone for the grace period.
  await expectPresent(app.clock).runFor(2000);
  expect(app.shows(`${messages} >> text:Can't reach the host`)).toBe(true);
  expect(app.shows(skeleton)).toBe(false);
  expect(app.shows(composer)).toBe(true);
  expect(app.shows(`${messages} >> ${composer}`)).toBe(false);
});

test("a timeline that never comes says so after its patience, though other state churns", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/loading-churn",
    clock: {},
  });
  // The skeleton first: the wait has just begun.
  await app.wait(motion.reveal + 50);
  expect(app.shows(`${messages} >> ${skeleton}`)).toBe(true);
  // Fifteen seconds of it, with an unrelated target changing every second: the patience
  // must not be reset by churn it never waited for, or the page stays a skeleton forever.
  await expectPresent(app.clock).runFor(16_000);
  // The slow-failure view replaces the page's middle; the skeleton is gone from it.
  expect(
    app.shows("text:The host didn't answer in time. Nothing is lost."),
  ).toBe(true);
  expect(app.shows(`${messages} >> ${skeleton}`)).toBe(false);
});

for (const [name, width, height] of sizes) {
  test(`a queued message waits above the composer, not in the transcript, until a lane takes it (${name})`, async () => {
    const app = await open(fixture, {
      width,
      height,
      locale: "en-US",
      urlScheme: "yuki://fixture/held",
    });
    // Above the box, not in the conversation: neither the words nor the
    // empty reply the host queued for them, and no legacy steer-from-queue button.
    expect(app.shows(`${composer} >> label:Queued message: Queued words`)).toBe(
      true,
    );
    expect(app.shows(`${composer} >> text:Insert into this turn`)).toBe(false);
    expect(app.shows(`${messages} >> text:Queued words`)).toBe(false);
    expect(app.shows(`${messages} >> text:Queued`)).toBe(false);
    await app.press("label:Deliver");
    await app.waitFor(`${messages} >> text:Queued words`);
    expect(app.shows("label:Queued message: Queued words")).toBe(false);
  });
}

for (const [name, width, height] of sizes) {
  test(`inserted via the inline popover, a message renders under the target message before the reply (${name})`, async () => {
    const app = await open(fixture, {
      width,
      height,
      locale: "en-US",
      urlScheme: "yuki://fixture/held",
    });
    await app.press("role:button[Insert message]");
    await app.waitFor("id:insert-popover");
    await app.type("id:insert-popover >> id:editor", "Clarify scope");
    await app.press("id:insert-popover >> label:Insert");
    await app.waitFor(`${messages} >> text:Clarify scope`);
    expect(app.shows('text:{"into":"m1","mode":"steer"}')).toBe(true);
    expect(app.count(`${messages} >> text:Clarify scope`)).toBe(1);
    expect(app.shows("id:user-bubble >> text:Clarify scope")).toBe(false);
    expect(app.shows("id:user-bubble >> text:ping")).toBe(true);
    expect(app.shows("id:steered-insert >> text:Clarify scope")).toBe(true);
    const texts = app.texts();
    const inserted = texts.findIndex((text) =>
      /^inserted · /iu.test(text.replace(/^· /u, "")),
    );
    expect(inserted).toBeGreaterThan(texts.indexOf("ping"));
    expect(inserted).toBe(texts.indexOf("Clarify scope") + 1);
    expect(texts.indexOf("Working…")).toBeGreaterThan(
      texts.indexOf("Clarify scope"),
    );
    if (width === 390) {
      const block = expectPresent(app.layout("id:steered-insert"));
      const time = expectPresent(app.layout("id:steered-insert-time"));
      expect(block.x).toBeGreaterThanOrEqual(0);
      expect(block.x + block.width).toBeLessThanOrEqual(width);
      expect(time.x).toBeGreaterThanOrEqual(0);
      expect(time.x + time.width).toBeLessThanOrEqual(width);
    }
  });
}

for (const [name, width, height] of [
  ["desktop", 1440, 900],
  ["phone", 390, 844],
] as const) {
  test(`Captain review card offers inline Insert and renders Inserted below the card before Captain's reply (${name})`, async () => {
    const app = await open(fixture, {
      width,
      height,
      locale: "en-US",
      urlScheme: "yuki://fixture/captain-review",
    });
    await app.waitFor(`${messages} >> text:Task #7 stalled`);
    expect(app.shows(`${messages} >> role:button[Insert message]`)).toBe(true);
    await app.press(`${messages} >> role:button[Insert message]`);
    await app.waitFor("id:insert-popover");
    await app.type("id:insert-popover >> id:editor", "Focus on #7 first");
    await app.press("id:insert-popover >> label:Insert");
    await app.waitFor(`${messages} >> text:Focus on #7 first`);
    expect(app.shows('text:{"into":"r1","mode":"steer"}')).toBe(true);
    expect(app.count(`${messages} >> text:Focus on #7 first`)).toBe(1);
    expect(app.shows("id:steered-insert >> text:Focus on #7 first")).toBe(true);
    const texts = app.texts();
    const inserted = texts.findIndex((text) =>
      /^inserted · /iu.test(text.replace(/^· /u, "")),
    );
    expect(inserted).toBeGreaterThan(texts.indexOf("Task #7 stalled"));
    expect(inserted).toBe(texts.indexOf("Focus on #7 first") + 1);
    expect(texts.indexOf("Working…")).toBeGreaterThan(
      texts.indexOf("Focus on #7 first"),
    );
    if (width === 390) {
      const block = expectPresent(app.layout("id:steered-insert"));
      const time = expectPresent(app.layout("id:steered-insert-time"));
      expect(block.x + block.width).toBeLessThanOrEqual(width);
      expect(time.x + time.width).toBeLessThanOrEqual(width);
    }
  });
}

test("the desktop panel remembers both positions and never marks its button with pending work", async () => {
  const options = {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/pending",
  };
  const app = await open(fixture, options);
  expect(app.shows("label:Resize panel")).toBe(true);
  expect(app.shows("id:panel-attention")).toBe(false);
  await app.press("label:Hide panel");
  expect(app.shows("label:Context")).toBe(false);
  expect(app.shows("label:Resize panel")).toBe(false);
  expect(app.shows("id:panel-attention")).toBe(false);
  const folded = app.storage();
  app.dispose();

  const again = await open(fixture, { ...options, storage: folded });
  await again.waitUntil(() => !again.shows("label:Resize panel"));
  await again.press("label:Show panel");
  expect(again.shows("id:panel-waiting")).toBe(true);
  const expanded = again.storage();
  expect(expanded["yuki.panel.open"]).toBe("true");
  again.dispose();
  const last = await open(fixture, {
    ...options,
    urlScheme: "yuki://fixture/short",
    storage: expanded,
  });
  expect(last.shows("label:Resize panel")).toBe(true);
  expect(last.shows("id:panel-attention")).toBe(false);
});

test("the tablet panel button still marks pending work, since its panel is in a drawer", async () => {
  const app = await open(fixture, {
    width: 834,
    height: 1112,
    locale: "en-US",
    urlScheme: "yuki://fixture/pending",
  });
  expect(app.shows("label:Panel")).toBe(true);
  expect(app.shows("id:panel-attention")).toBe(true);
});

for (const [width, button] of [
  [834, "Panel"],
  [390, "Conversation info"],
] as const) {
  test(`the ${width}px chat keeps its own panel entry`, async () => {
    const app = await open(fixture, {
      width,
      height: 900,
      locale: "en-US",
      storage: { "yuki.panel.open": "false" },
    });
    await app.press(`label:${button}`);
    expect(
      app.shows(width === 834 ? "id:artifact-list-panel" : "label:Close"),
    ).toBe(true);
    expect(app.shows("label:Resize panel")).toBe(false);
    expect(app.storage()["yuki.panel.open"]).toBe("false");
  });
}
