import { expect, open, test } from "nsh/test";
import { islandDoneDwell } from "../src/services/island";

// The line at the top of the window (docs/DESIGN.md §17): what waits on the person and what is
// running, in one press counting them, and the few newest of them one press further away.

const fixture = "./fixtures/island.tsx";

async function island(shape: "busy" | "quiet" = "busy") {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: `eta://fixture/${shape}`,
  });
  return app;
}

test("the line is centered on the window and tall enough for its text", async () => {
  const app = await island();
  await app.waitFor("id:island-capsule");
  const line = app.layout("id:island")!;
  const capsule = app.layout("id:island-capsule")!;
  const mid = capsule.x + capsule.width / 2;
  // Hung on the window, not shoved to one side of a bar.
  expect(Math.abs(mid - (line.x + line.width / 2))).toBeLessThan(2);
  expect(line.width).toBeGreaterThan(900);
  expect(capsule.clipped).toBe(false);
  // `small` is 13/18. The box has to hold that line, not a clipped slice of it.
  expect(capsule.height).toBeGreaterThanOrEqual(18);
  expect(capsule.y).toBeGreaterThanOrEqual(40);
  expect(capsule.y).toBeLessThan(80);
});

test("the line counts what waits on the person first, and what runs after it", async () => {
  const app = await island();
  await app.waitFor("id:island-capsule");
  // One question waits, one row is for the person to review, one task is running.
  expect(app.texts()).toContain("1 waiting on you");
  expect(app.texts()).toContain("1 to review · 1 running");
});

test("nothing waits and nothing runs: there is no line", async () => {
  const app = await island("quiet");
  expect(app.shows("id:island-capsule")).toBe(false);
});

test("a press lists what it counts, a row at a time, in each state's own words", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  // The groups' headings are the design's small uppercase captions (DESIGN §5).
  expect(app.texts()).toContain("WAITING ON YOU");
  expect(app.texts()).toContain("FOR YOU TO REVIEW");
  expect(app.texts()).toContain("RUNNING NOW");
  expect(app.texts()).toContain("Which changelog?");
  expect(app.texts()).toContain("Row r1");
  expect(app.texts()).toContain("Write the island");
  // A task's row says its number; a question's does not.
  expect(app.texts()).toContain("#11");
});

test("a row opens where the thing lives, and the card closes behind it", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.press("id:island-card >> label:Write the island");
  await app.waitUntil(() => app.texts().includes("task task-11"));
  // It leaves over the popup's own exit (`ui/popover.tsx`), so it is gone a moment later.
  await app.waitUntil(() => !app.shows("id:island-card"));
});

test("the card's own way out goes to the page that holds the other rows", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.press("id:island-card >> label:Inbox");
  await app.waitUntil(() => app.texts().includes("inbox"));
  // Gone with the press, as a row's is: the page it opened is the thing to look at.
  await app.waitUntil(() => !app.shows("id:island-card"));
});

test("the device's switch keeps the line away, and says so before it is drawn", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: "eta://fixture/busy",
    storage: { "yuki.notifications.v1": JSON.stringify({ island: false }) },
  });
  // The switch is read from storage a moment after the app opens.
  await app.waitFor("text:island off");
  expect(app.shows("id:island-capsule")).toBe(false);
});

test("a run that stops is said for a few seconds, then the line goes away", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: "eta://fixture/finishing",
    clock: {},
  });
  await app.waitFor("id:island-capsule");
  expect(app.texts()).toContain("1 running");
  await app.press("label:Finish the run");
  await app.waitUntil(() => app.texts().includes("1 just finished"));
  // Nothing waits and nothing runs any more: it is the only thing left to say.
  expect(app.texts()).not.toContain("1 running");
  await app.clock!.runFor(islandDoneDwell + 200);
  await app.waitUntil(() => !app.shows("id:island-capsule"));
});

test("a phone keeps the line under its top bar, off the field a reply is typed in", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/phone",
  });
  await app.waitFor("id:island-capsule");
  // Under the 48 of the bar and its own 8, not over the bottom where the composer stands.
  expect(app.layout("id:island-capsule")!.y).toBeLessThan(200);
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  expect(app.texts()).toContain("Which changelog?");
});

test("Escape closes the card and nothing else (DESIGN §12)", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:island-card"));
  // The line itself stays: it is the page that is under the card, not the card's layer.
  expect(app.shows("id:island-capsule")).toBe(true);
});

test("a task whose page is open is not said to have finished over it", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: "eta://fixture/finishing",
  });
  await app.waitFor("id:island-capsule");
  await app.press("label:Watch the task");
  await app.press("label:Finish the run");
  // Its own page said it stopped; nothing waits and nothing runs, so the line goes away rather
  // than repeating it.
  await app.waitUntil(() => !app.shows("id:island-capsule"));
  expect(app.texts().some((text) => text.includes("just finished"))).toBe(
    false,
  );
});

test("a line that was away comes back without replaying what stopped meanwhile", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: "eta://fixture/finishing",
  });
  await app.waitFor("id:island-capsule");
  await app.press("label:Lose the host");
  await app.press("label:Finish the run");
  await app.press("label:Reconnect");
  // What happened while it was away is what the person missed, not news to be announced.
  await app.waitUntil(() => !app.shows("id:island-capsule"));
  expect(app.texts().some((text) => text.includes("just finished"))).toBe(
    false,
  );
});

test("a question opens its chat on the reply it was asked in", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.press("id:island-card >> label:Which changelog?");
  await app.waitUntil(() => app.texts().includes("conversation chat-1"));
  // The chat lands on the question itself, not on the top of the transcript.
  expect(app.texts()).toContain("m-42");
});
