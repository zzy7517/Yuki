import { expectPresent } from "../../../test/expect-present";
import { type App, expect, open, test } from "nsh/test";

import { palette } from "../src/components/theme";

const rgba = (hex: string) => `${hex.toLowerCase()}ff`;

const note = "I'll check config.json first.";
const answer = "The baseUrl is missing /v1.";

test("one work log keeps notes with the tools and restores them in order", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 1100,
  });
  await app.waitFor("id:process-window");
  expect(app.count("label:Thinking process")).toBe(1);
  expect(app.count(`text:${note}`)).toBe(0);
  expect(app.shows(answer)).toBe(true);
  expect(app.spanStyle(`text:${answer}`).fontSize).toBe(14);
  await app.press("Finish");
  await app.waitFor("label:What this turn did");
  expect(app.count("label:What this turn did")).toBe(1);
  expect(app.count(`text:${note}`)).toBe(0);
  await app.press("label:What this turn did");
  const lines = app.texts();
  expect(lines.indexOf(note)).toBeGreaterThan(-1);
  expect(lines.indexOf("read · config.json")).toBeGreaterThan(
    lines.indexOf(note),
  );
  await app.press("Reload");
  expect(app.count(`text:${note}`)).toBe(1);
  app.dispose();
});

test("dark desktop process notes use the answer's normal reading size during and after a run", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1440,
    height: 900,
  });
  const checkProse = () => {
    for (const text of [note, answer]) {
      const style = app.spanStyle(`text:${text}`);
      expect([style.fontSize, style.lineHeight, style.fontWeight]).toEqual([
        14, 24, 400,
      ]);
    }
  };
  await app.waitFor("id:streaming-caret");
  await app.press("id:process-window >> label:Thinking process");
  checkProse();
  await app.press("Finish");
  await app.waitFor("label:Copy");
  checkProse();
  await app.press("Reload");
  checkProse();
  app.dispose();
});

for (const width of [1440, 390]) {
  test(`a reply streams its answer directly with a caret while steps stay collapsible above (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", { width, height: 900 });
    // At work: collapsible process window for steps + live streaming answer with caret.
    expect(app.shows("id:process-window")).toBe(true);
    expect(app.count("id:process-earlier")).toBe(0);
    expect(app.shows("id:process-window >> text:Read config.json")).toBe(true);
    expect(app.enabled("Stop")).toBe(true);
    expect(app.shows("label:Retry")).toBe(false);
    expect(app.count("label:Note")).toBe(0);
    expect(app.shows(note)).toBe(false);
    expect(app.shows("label:Thinking")).toBe(false);
    expect(app.shows("id:step-check")).toBe(false);
    expect(app.shows("baseUrl: https://example.invalid")).toBe(false);
    const trigger = "id:process-window >> label:Thinking process";
    expect(app.accessibility(trigger)?.expanded).toBe(false);
    await app.press(trigger);
    expect(app.accessibility(trigger)?.expanded).toBe(true);
    expect(app.shows("label:Thinking")).toBe(true);
    expect(app.accessibility("label:Thinking")?.expanded).toBe(false);
    // A thought starts folded; its words open on a press.
    expect(app.shows("Look at the provider config.")).toBe(false);
    await app.press(trigger);
    expect(app.accessibility(trigger)?.expanded).toBe(false);
    // Streaming answer is visible directly in reply-answer with 2px accent caret.
    expect(app.shows("id:reply-answer")).toBe(true);
    expect(app.shows("id:streaming-caret")).toBe(true);
    expect(app.shows(answer)).toBe(true);
    // Opening the log reveals the public note and tools, keeping the thought closed.
    await app.press("id:process-window >> label:Thinking process");
    expect(app.shows("id:step-check")).toBe(true);
    expect(app.count(`text:${note}`)).toBe(1);

    // Collapsing the live process window hides the step rows while keeping Stop & streaming answer.
    await app.press("id:process-window >> label:Thinking process");
    expect(app.count(`text:${note}`)).toBe(0);
    expect(app.shows("id:reply-answer")).toBe(true);
    expect(app.enabled("Stop")).toBe(true);

    await app.press("Finish");
    // Over: the window folds to one gray line of what the turn did, caret disappears, Copy appears.
    expect(app.shows("id:process-window")).toBe(false);
    expect(app.shows("id:streaming-caret")).toBe(false);
    expect(app.shows("label:What this turn did")).toBe(true);
    expect(app.shows("text:Read config.json")).toBe(true);
    expect(app.shows("id:reply-answer")).toBe(true);
    expect(app.shows(answer)).toBe(true);
    expect(app.count(`text:${note}`)).toBe(0);
    expect(app.shows("label:Copy")).toBe(true);
    expect(app.shows("label:Retry")).toBe(false);
    const finished = app.texts();

    // Afresh from the saved row, it reads the same.
    await app.press("Reload");
    expect(app.texts()).toEqual(finished);
  });
}

test("running tool step shows spinner turning into check when completed", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 900,
    urlScheme: "yuki://fixture/running-note",
  });
  await app.press("Running tool");
  expect(app.shows("id:process-window >> text:Reading config.json…")).toBe(
    true,
  );
  await app.press("id:process-window >> label:Thinking process");
  expect(app.shows("id:step-spinner")).toBe(true);
  expect(app.shows("id:step-check")).toBe(false);

  // The second fold (after the note) stays open when the answer combines both.
  expect(app.count("label:Thinking process")).toBe(2);
  await app.press("Complete tool");
  expect(app.count("label:Thinking process")).toBe(1);
  expect(app.shows("id:process-window >> text:Read config.json")).toBe(true);
  expect(app.shows("id:step-spinner")).toBe(false);
  expect(app.shows("id:step-check")).toBe(true);
  await app.press("id:process-window >> label:Thinking process");
  await app.press("Finish");
  expect(app.shows("id:step-check")).toBe(false);
  expect(app.shows(note)).toBe(false);
});

/** What the turn before the reply's said, and what the reply says once its run has begun. */
const earlier = "Here is what I found: baseUrl lacks /v1.";
const own = "The key is set in the environment.";

/** Nothing of the turn before the reply's is drawn as the reply's: no step, no word, no answer. */
function expectNothingOfTheRunBefore(app: App) {
  expect(app.shows("id:process-window")).toBe(true);
  expect(app.texts().some((text) => text.includes("Process ·"))).toBe(false);
  expect(app.shows("text:Thinking…")).toBe(false);
  expect(app.shows("label:Thinking")).toBe(false);
  expect(app.shows("label:Note")).toBe(false);
  expect(app.texts().some((text) => text.includes("config.json"))).toBe(false);
  expect(app.shows(earlier)).toBe(false);
  expect(app.shows("id:reply-answer")).toBe(false);
  expect(app.shows("id:streaming-caret")).toBe(false);
}

// The host says a reply is working before the runtime has taken its briefing, and says where
// its run starts in the session only then. Until it does, the session holds nothing of the
// reply's: its newest rows are the turn before, which is not the reply's to draw.
for (const width of [1440, 390]) {
  test(`a reply at work whose run has not begun draws nothing of the turn before it (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", { width, height: 900 });
    await app.press("Not started");
    expectNothingOfTheRunBefore(app);
    expect(app.shows("Working…")).toBe(true);

    // The run begins: the row says where it starts, and its own words are drawn as before.
    await app.press("Run begins");
    expect(app.shows("id:reply-answer")).toBe(true);
    expect(app.shows("id:streaming-caret")).toBe(true);
    expect(app.shows(own)).toBe(true);
    expect(app.shows(earlier)).toBe(false);
    expect(app.shows("label:Note")).toBe(false);
    expect(app.texts().some((text) => text.includes("config.json"))).toBe(
      false,
    );
  });

  test(`a reply queued for its turn draws nothing of the turn before it (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", { width, height: 900 });
    await app.press("Not started");
    await app.press("Queue");
    expect(app.shows("Queued")).toBe(true);
    expectNothingOfTheRunBefore(app);
  });

  // The session's view is sent on a pace of its own, so it can still be the last run's when the
  // row already says where this run starts: its stream included, until it holds a row of the run.
  test(`a reply is drawn from nothing of a view older than its run, stream included (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", { width, height: 900 });
    await app.press("Behind the view");
    expectNothingOfTheRunBefore(app);
    expect(app.shows("Working…")).toBe(true);

    // The view catches up: the run's briefing is in, its stream is the run's, and its words
    // are drawn.
    await app.press("View catches up");
    expect(app.shows("id:reply-answer")).toBe(true);
    expect(app.shows("id:streaming-caret")).toBe(true);
    expect(app.shows(own)).toBe(true);
    expect(app.shows(earlier)).toBe(false);
    expect(app.shows("label:Note")).toBe(false);
    expect(app.texts().some((text) => text.includes("config.json"))).toBe(
      false,
    );
  });
}

test("Copy works on completed replies and only failures offer Retry", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 900,
  });
  await app.press("Finish");
  await app.press("label:Copy");
  expect(app.shows("id:toast")).toBe(true);
  expect(app.texts()).toContain("Copied");

  expect(app.clipboard()).toBe(answer);
  expect(app.shows("label:Retry")).toBe(false);

  await app.press("End failed");
  expect(app.shows("label:Retry")).toBe(true);
  await app.press("label:Retry");
  expect(app.texts()).toContain("Retried: 1");
});

for (const width of [1440, 390]) {
  test(`an insert sits between the two processes, with its own time (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width,
      height: 1200,
    });
    await app.press("Insert arrived");
    // The original bubble keeps only the original words.
    expect(
      app.shows("id:user-bubble >> text:Why does the model return 401?"),
    ).toBe(true);
    expect(app.shows("id:user-bubble >> text:Also check the key.")).toBe(false);
    // The words, and the time they were sent, sit between the process they cut and the new one.
    expect(app.shows("— Received your insert —")).toBe(false);
    expect(app.shows("收到你插入的消息")).toBe(false);
    expect(app.shows("id:steered-insert >> text:Also check the key.")).toBe(
      true,
    );
    expect(app.shows("id:steered-insert-time")).toBe(true);
    expect(app.count("id:process-earlier")).toBe(1);
    expect(app.shows("id:process-earlier >> text:Read config.json")).toBe(true);
    expect(app.shows("id:process-window >> text:Read .env")).toBe(true);
    const previousEntry = expectPresent(app.layout("id:process-earlier"));
    expect(app.shows(note)).toBe(false);
    const inserted = expectPresent(app.layout("id:steered-insert"));
    const live = expectPresent(app.layout("id:process-window"));
    const time = expectPresent(app.layout("id:steered-insert-time"));
    expect(previousEntry.y + previousEntry.height + 20).toBeLessThanOrEqual(
      inserted.y,
    );
    expect(inserted.y + inserted.height + 20).toBeLessThanOrEqual(live.y);
    expect(time.y).toBeGreaterThanOrEqual(inserted.y);
    expect(time.y + time.height).toBeLessThanOrEqual(
      inserted.y + inserted.height,
    );
    expect(inserted.x).toBeGreaterThanOrEqual(0);
    expect(inserted.x + inserted.width).toBeLessThanOrEqual(width);
    expect(time.x).toBeGreaterThanOrEqual(0);
    expect(time.x + time.width).toBeLessThanOrEqual(width);
    // Stop stays on the process still at work.
    expect(app.count("label:Stop")).toBe(1);
    expect(app.shows("id:process-window >> label:Stop")).toBe(true);
    expect(app.shows("id:process-earlier >> label:Stop")).toBe(false);
    expect(app.shows("text:read · .env")).toBe(false);
    await app.press("id:process-window >> label:Thinking process");
    expect(app.shows("text:read · .env")).toBe(true);
    expect(app.count(`text:${note}`)).toBe(0);
    expect(app.shows("read · config.json")).toBe(false);
    expect(app.shows("Check the key next.")).toBe(false);

    await app.press("id:process-window >> label:Thinking process");
    await app.press("id:process-earlier >> label:Thinking process");
    expect(app.count(`text:${note}`)).toBe(1);
    expect(app.shows("read · config.json")).toBe(true);
    expect(app.count("label:Stop")).toBe(1);

    await app.press("Finish");
    // The reply is over: the same order, and the original bubble still has none of it.
    expect(app.shows("id:user-bubble >> text:Also check the key.")).toBe(false);
    expect(app.shows("id:steered-insert >> text:Also check the key.")).toBe(
      true,
    );
    const finished = app.texts();
    const insertAt = finished.indexOf("Also check the key.");
    expect(insertAt).toBeGreaterThan(finished.indexOf("Read config.json"));
    expect(finished.indexOf("Read .env")).toBeGreaterThan(insertAt);
  });
}

test("a second insert sits at its own boundary", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 390,
    height: 900,
  });
  await app.press("Insert again");
  expect(app.shows("id:user-bubble >> text:Also check the key.")).toBe(false);
  expect(app.shows("id:user-bubble >> text:And the timeout.")).toBe(false);
  expect(app.count("id:steered-insert")).toBe(2);
  const texts = app.texts();
  const first = texts.indexOf("Also check the key.");
  const second = texts.indexOf("And the timeout.");
  expect(first).toBeGreaterThan(texts.indexOf("Read config.json"));
  expect(texts.indexOf("Read config.json")).toBeGreaterThan(-1);
  expect(texts).not.toContain(note);
  expect(second).toBeGreaterThan(first);
  expect(texts.lastIndexOf("Thinking…")).toBeGreaterThan(second);
  expect(app.count("label:Stop")).toBe(1);
  expect(app.shows("收到你插入的消息")).toBe(false);

  await app.press("Finish");
  const done = app.texts();
  const again = done.indexOf("Also check the key.");
  const later = done.indexOf("And the timeout.");
  expect(again).toBeGreaterThan(done.indexOf("Read config.json"));
  expect(later).toBeGreaterThan(again);
  expect(done.indexOf("Read .env")).toBeGreaterThan(again);
  expect(done.indexOf("Read .env")).toBeLessThan(later);
  expect(app.shows("id:user-bubble >> text:And the timeout.")).toBe(false);
});

test("an insert before any step sits in front of the first process", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 390,
    height: 900,
  });
  await app.press("Insert early");
  expect(app.shows("id:user-bubble >> text:Hold on.")).toBe(false);
  expect(app.shows("id:steered-insert >> text:Hold on.")).toBe(true);
  expect(app.shows("Working…")).toBe(true);
  const inserted = expectPresent(app.layout("id:steered-insert"));
  const live = expectPresent(app.layout("id:process-window"));
  expect(inserted.y + inserted.height).toBeLessThanOrEqual(live.y);
  expect(app.count("label:Stop")).toBe(1);

  await app.press("Finish");
  expect(app.shows("id:steered-insert >> text:Hold on.")).toBe(true);
  expect(app.shows("id:user-bubble >> text:Hold on.")).toBe(false);
  const done = app.texts();
  expect(done.indexOf("Hold on.")).toBeLessThan(done.indexOf("Thinking"));
});

test("a reply without tools streams directly in reply-answer with Stop header", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 900,
  });
  await app.press("Write without tools");
  expect(app.shows("id:process-window")).toBe(true);
  expect(app.shows("Working…")).toBe(true);
  expect(app.shows("id:reply-answer")).toBe(true);
  expect(app.shows("id:streaming-caret")).toBe(true);
  expect(app.shows("Nothing to look up: the answer is 42.")).toBe(true);
  await app.press("Finish");
  expect(app.shows("id:process-window")).toBe(false);
  expect(app.shows("id:streaming-caret")).toBe(false);
  expect(app.shows("label:What this turn did")).toBe(false);
  expect(app.shows("id:reply-answer")).toBe(true);
  expect(app.shows("Nothing to look up: the answer is 42.")).toBe(true);
});

for (const [ending, status] of [
  ["End stopped", "Stopped"],
  ["End failed", "The run failed."],
] as const) {
  test(`a reply that ends on a call says how it ended, and takes no words for an answer (${ending})`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width: 1440,
      height: 900,
    });
    await app.press(ending);
    expect(app.shows("label:Retry")).toBe(ending === "End failed");
    expect(app.shows("id:process-window")).toBe(false);
    expect(app.shows("label:What this turn did")).toBe(true);
    expect(app.shows("text:Read config.json")).toBe(true);
    expect(app.texts().some((text) => text.includes(status))).toBe(true);
    expect(app.shows("id:reply-answer")).toBe(false);
    expect(app.count("text:" + note)).toBe(1);
  });
}

/** The run panel a task's "View process" opens, here opened from a reply. */
const panel = "label:Ada process";

for (const [width, height] of [
  [1440, 900],
  [1024, 1400],
  [390, 844],
] as const) {
  test(`"View more" opens the reply's run in the run panel, live, not in place (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", { width, height });
    expect(app.shows(panel)).toBe(false);
    await app.press("Write more");
    await app.press("label:View more");
    expect(app.shows(panel)).toBe(true);
    // The window under it is as it was: nothing opened in place.
    expect(app.count("id:process-earlier")).toBe(0);
    expect(app.shows("id:process-window >> text:Read config.json")).toBe(true);
    // The panel's timing strip and the whole process.
    expect(app.shows("label:Generation")).toBe(true);
    expect(app.count(`text:${note}`)).toBe(1);
    expect(app.texts().some((text) => text.includes("config.json"))).toBe(true);
    // What the run writes next comes into the open panel and streams live.
    expect(app.shows("Checking the key next.")).toBe(false);
    await app.waitUntil(() => app.count("text:Checking the key next.") === 2);
  });

  test(`a finished reply, and one drawn from its saved row, open the same panel (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", { width, height });
    await app.press("Finish");
    // The folded line opens to the turn's steps, and from there to the whole run.
    await app.press("label:What this turn did >> nth=0");
    expect(app.shows(note)).toBe(true);
    await app.press("label:View more");
    expect(app.shows(panel)).toBe(true);
    // Its process and its answer, timed from the session.
    expect(app.shows("label:Generation")).toBe(true);
    expect(app.shows(note)).toBe(true);
    expect(app.count(`text:${answer}`)).toBe(2);
    // A run's next briefing is not this reply's.
    expect(app.shows("Checking the key next.")).toBe(false);

    await app.press(width < 600 ? "label:Back" : "label:Close");
    // The panel goes out before it is gone.
    await app.waitUntil(() => !app.shows(panel));
    await app.press("Reload");
    // The line is still open from before: straight to the whole run.
    await app.press("label:View more");
    expect(app.shows(panel)).toBe(true);
    // No session in view: what the row kept, without a timing strip.
    expect(app.shows("label:Generation")).toBe(false);
    expect(app.shows(note)).toBe(true);
    expect(app.count(`text:${answer}`)).toBe(2);
  });
}

test("an insert is not lost in the panel", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 1600,
  });
  await app.press("Insert arrived");
  await app.press("label:View more");
  // The run panel draws what the user inserted as it was written.
  expect(app.shows("Also check the key.")).toBe(true);
  await app.press(app.shows("label:Close") ? "label:Close" : "label:Back");
  await app.waitUntil(() => !app.shows(panel));
  await app.press("Finish");
  await app.press("Reload");
  // The insert left two processes, each with the same label. The first one's
  // "View more" opens the saved run, which still has the inserted words.
  await app.press("label:What this turn did >> nth=0");
  await app.press("label:View more");
  expect(app.shows(panel)).toBe(true);
  expect(app.shows("Also check the key.")).toBe(true);
});

for (const width of [1440, 1024, 390]) {
  test(`the process window keeps its height from before the first step so the answer does not jump (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width,
      height: 900,
    });
    // Reserve the expanded process height even before its first step.
    await app.press("Start waiting");
    await app.press("label:Thinking process");
    expect(app.shows("Working…")).toBe(true);
    const waitingWindow = expectPresent(app.layout("id:process-window"));
    const waitingBelow = expectPresent(app.layout("id:below-message"));

    // Streaming answer with 0 process steps yet.
    await app.press("Write without tools");
    expect(app.shows("Working…")).toBe(true);
    const beforeWindow = expectPresent(app.layout("id:process-window"));
    const beforeAnswer = expectPresent(app.layout("id:reply-answer"));

    // First process step arrives while the answer is streaming.
    await app.press("First step");
    expect(app.shows("id:process-window >> text:Thinking…")).toBe(true);
    const afterWindow = expectPresent(app.layout("id:process-window"));
    const afterAnswer = expectPresent(app.layout("id:reply-answer"));

    // Nothing jumped vertically across the first step.
    expect(waitingWindow.height).toBe(afterWindow.height);
    expect(beforeWindow.height).toBe(afterWindow.height);
    expect(afterAnswer.y).toBe(beforeAnswer.y);

    // Collapsing still folds to just the header; expanding restores full height.
    await app.press("label:Thinking process");
    const collapsedWindow = expectPresent(app.layout("id:process-window"));
    expect(collapsedWindow.height).toBe(28);
    await app.press("label:Thinking process");
    expect(expectPresent(app.layout("id:process-window")).height).toBe(
      afterWindow.height,
    );

    // Waiting with 0 steps -> 1 step without answer also keeps everything below put.
    await app.press("Start waiting");
    const belowBefore = expectPresent(app.layout("id:below-message"));
    expect(belowBefore.y).toBe(waitingBelow.y);
    // Collapsing also works before the first step lands.
    await app.press("label:Thinking process");
    expect(expectPresent(app.layout("id:process-window")).height).toBe(
      collapsedWindow.height,
    );
    await app.press("label:Thinking process");
    expect(expectPresent(app.layout("id:process-window")).height).toBe(
      afterWindow.height,
    );
    await app.press("Running tool");
    expect(expectPresent(app.layout("id:process-window")).height).toBe(
      afterWindow.height,
    );
    expect(expectPresent(app.layout("id:below-message")).y).toBe(belowBefore.y);
  });
}

async function assertStopButtonFlush(
  app: App,
  width: number,
  scheme: "light" | "dark",
) {
  const windowBox = expectPresent(app.layout("id:process-window"));
  const stopBox = expectPresent(app.layout("label:Stop"));
  expect(stopBox.x + stopBox.width).toBe(windowBox.x + windowBox.width);
  expect(stopBox.y).toBeGreaterThanOrEqual(windowBox.y);
  expect(stopBox.y + stopBox.height).toBeLessThanOrEqual(windowBox.y + 28);

  if (width >= 600) {
    expect(app.viewStyle("label:Stop")?.backgroundColor ?? null).toBeNull();
    await app.hover("label:Stop");
    expect(app.viewStyle("label:Stop")?.backgroundColor).toBe(
      rgba(palette(scheme).selected),
    );
    await app.hover("id:process-window >> label:Thinking process");
  }

  await app.press("id:process-window >> label:Thinking process");
  const collapsedWindow = expectPresent(app.layout("id:process-window"));
  const collapsedStop = expectPresent(app.layout("label:Stop"));
  expect(collapsedWindow.height).toBe(28);
  expect(collapsedStop.x + collapsedStop.width).toBe(
    collapsedWindow.x + collapsedWindow.width,
  );
  expect(collapsedStop.y).toBeGreaterThanOrEqual(collapsedWindow.y);
  expect(collapsedStop.y + collapsedStop.height).toBeLessThanOrEqual(
    collapsedWindow.y + collapsedWindow.height,
  );
}

for (const width of [1440, 1024, 390]) {
  test(`the process window Stop button aligns flush with the right edge across themes and states (${width}px)`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width,
      height: 900,
      platform: width < 600 ? "ios" : "macos",
      colorScheme: "light",
    });

    await app.press("id:process-window >> label:Thinking process");
    await assertStopButtonFlush(app, width, "light");

    await app.press("id:process-window >> label:Thinking process");
    await app.setColorScheme("dark");
    await assertStopButtonFlush(app, width, "dark");

    await app.press("label:Stop");
    expect(app.texts()).toContain(
      'conversations.stop {"conversationId":"group","messageId":"ada-1"}',
    );
  });
}

for (const width of [1440, 390]) {
  test(`Pi answer stays visible when the process notes are folded (${width})`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width,
      height: 1150,
      urlScheme: "yuki://fixture/pi-task",
    });
    expect(app.shows(note)).toBe(false);
    expect(app.shows("label:Note")).toBe(false);
    expect(app.count("label:Stop")).toBe(1);
    await app.press("id:process-window >> label:Thinking process");
    expect(app.shows(note)).toBe(true);
    await app.press("id:process-window >> label:Thinking process");
    expect(app.shows(note)).toBe(false);
    expect(app.shows(answer)).toBe(true);
    expect(app.enabled("Stop")).toBe(true);
  });
}

test("an expanded process stays open when the turn finishes instead of collapsing under the reader", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  // Opening the whole log still leaves private thoughts folded.
  await app.press("id:process-window >> label:Thinking process");
  expect(app.shows("text:read · config.json")).toBe(true);
  expect(app.shows("label:Thinking")).toBe(true);
  expect(app.shows("Look at the provider config.")).toBe(false);

  // Turn finishes: the reader's expanded segment stays open.
  await app.press("Finish");
  expect(app.shows("id:process-window")).toBe(false);
  expect(app.shows("text:read · config.json")).toBe(true);
  expect(app.shows("label:Thinking")).toBe(true);
  expect(app.shows("Look at the provider config.")).toBe(false);
  expect(app.shows("id:reply-answer")).toBe(true);
});

for (const [locale, expectedSummary, expectedFail] of [
  ["en-US", "Planned · Read 3 files · Ran 2 commands", "1 failed"],
  ["zh-CN", "更新了计划 · 读取 3 个文件 · 执行 2 条命令", "1 项失败"],
] as const) {
  test(`semantic summary groups tool categories and keeps plans visible outside the fold (${locale})`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width: 1440,
      height: 900,
      locale,
    });
    await app.press("Plan and tools");
    // Collapsed borderless process row shows grouped semantic summary + failure count.
    expect(app.shows(`id:process-window >> text:${expectedSummary}`)).toBe(
      true,
    );
    expect(app.shows(`id:process-window >> text:${expectedFail}`)).toBe(true);
    const windowStyle = app.viewStyle("id:process-window");
    expect(windowStyle?.backgroundColor ?? null).toBeNull();
    // Plan stays exempt and visible outside the collapsed process fold.
    expect(app.shows("id:reply-plan")).toBe(true);
    expect(app.shows("id:reply-plan >> text:Inspect config")).toBe(true);
    expect(app.shows("id:reply-plan >> text:Run test suite")).toBe(true);

    // After finishing, collapsed summary and external plan both persist.
    await app.press("Finish");
    expect(app.shows(`text:${expectedSummary}`)).toBe(true);
    expect(app.shows(`text:${expectedFail}`)).toBe(true);
    expect(app.shows("id:reply-plan")).toBe(true);
    expect(app.shows("id:reply-plan >> text:Inspect config")).toBe(true);
  });
}

test("Bloub animates only a live reply, pausing in the background", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 900,
    clock: {},
    urlScheme: "yuki://fixture/bloub",
  });
  const speaking = "id:bloub-speak";
  const thinking = "id:bloub-think";
  await app.waitFor(speaking);
  await app.press("Running tool");
  await app.waitFor(thinking);
  expect(app.count(speaking)).toBe(0);
  await app.setLifecycle("background");
  expect(app.count(thinking)).toBe(0);
  await app.setLifecycle("active");
  await app.waitFor(thinking);
  await app.press("Write without tools");
  await app.waitFor(speaking);
  await app.press("Finish");
  expect(app.count(thinking) + app.count(speaking)).toBe(0);
});

test("Bloub stays static with reduced motion", async () => {
  const app = await open("./fixtures/live-reply.tsx", {
    width: 1440,
    height: 900,
    reducedMotion: true,
    urlScheme: "yuki://fixture/bloub",
  });
  await app.waitFor("id:streaming-caret");
  expect(app.count("id:bloub-speak")).toBe(0);
  await app.press("Running tool");
  expect(app.count("id:bloub-think")).toBe(0);
});

for (const runtime of [
  "codex",
  "claude",
  "grok",
  "antigravity",
  "acp.custom",
]) {
  test(`a working ${runtime} reply streams successive row snapshots without runFrom`, async () => {
    const app = await open("./fixtures/live-reply.tsx", {
      width: 1440,
      height: 1200,
      urlScheme: `yuki://fixture/snapshot/${runtime}`,
    });
    await app.waitFor("text:The baseUrl");
    expect(app.shows("id:streaming-caret")).toBe(true);
    expect(app.shows(answer)).toBe(false);
    await app.press("More text");
    await app.waitFor(`text:${answer}`);
    expect(app.shows("id:streaming-caret")).toBe(true);
    expect(app.shows("text:The baseUrl")).toBe(false);
    await app.press("Finish");
    await app.waitUntil(() => !app.shows("id:streaming-caret"));
    expect(app.count(`text:${answer}`)).toBe(1);
  });
}
