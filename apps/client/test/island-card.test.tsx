import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// The line at the top of the window (docs/DESIGN.md §17): unread tasks and unread group chats.
// One of them is named. More than one is counted, and a press lists them.

const fixture = "./fixtures/island.tsx";

async function island(shape: "busy" | "quiet" | "one" = "busy") {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: `yuki://fixture/${shape}`,
  });
  return app;
}

test("the line is centered on the window and tall enough for its text", async () => {
  const app = await island();
  await app.waitFor("id:island-capsule");
  const line = expectPresent(app.layout("id:island"));
  const capsule = expectPresent(app.layout("id:island-capsule"));
  const mid = capsule.x + capsule.width / 2;
  expect(Math.abs(mid - (line.x + line.width / 2))).toBeLessThan(2);
  expect(line.width).toBeGreaterThan(900);
  expect(capsule.clipped).toBe(false);
  expect(capsule.height).toBeGreaterThanOrEqual(18);
  expect(capsule.y).toBeGreaterThanOrEqual(40);
  expect(capsule.y).toBeLessThan(80);
});

test("one unread thing is named, and two kinds are counted with tasks first", async () => {
  const one = await island("one");
  await one.waitFor("id:island-capsule");
  expect(one.texts()).toContain("Changelog");
  expect(one.texts()).not.toContain("1 unread chats");
  one.dispose();

  const app = await island();
  await app.waitFor("id:island-capsule");
  expect(app.texts()).toContain("1 unread tasks");
  expect(app.texts()).toContain("1 unread chats");
});

test("nothing unread: there is no line", async () => {
  const app = await island("quiet");
  expect(app.shows("id:island-capsule")).toBe(false);
});

test("a press lists the unread things, a row at a time", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  expect(app.texts()).toContain("Unread tasks");
  expect(app.texts()).toContain("Unread chats");
  expect(app.texts()).toContain("Write the island");
  expect(app.texts()).toContain("Changelog");
});

test("a task row opens the task, and the card closes behind it", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.press("id:island-card >> label:Write the island");
  await app.waitUntil(() => app.texts().includes("task task-9"));
  await app.waitUntil(() => !app.shows("id:island-card"));
});

test("a chat row opens the group", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.press("id:island-card >> label:Changelog");
  await app.waitUntil(() => app.texts().includes("conversation chat-1"));
});

test("the card's way out goes to the inbox when a task is unread", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.press("id:island-card >> label:Inbox");
  await app.waitUntil(() => app.texts().includes("inbox"));
  await app.waitUntil(() => !app.shows("id:island-card"));
});

test("the device's switch keeps the line away", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 700,
    locale: "en-US",
    urlScheme: "yuki://fixture/busy",
    storage: { "yuki.notifications.v1": JSON.stringify({ island: false }) },
  });
  await app.waitFor("text:island off");
  expect(app.shows("id:island-capsule")).toBe(false);
});

test("a phone keeps the line under its top bar, off the field a reply is typed in", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/phone",
  });
  await app.waitFor("id:island-capsule");
  expect(expectPresent(app.layout("id:island-capsule")).y).toBeLessThan(200);
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  expect(app.texts()).toContain("Write the island");
});

test("Escape closes the card and nothing else (DESIGN §12)", async () => {
  const app = await island();
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:island-card"));
  expect(app.shows("id:island-capsule")).toBe(true);
});
