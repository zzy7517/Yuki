import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// A task opened from the inbox is the same task page the list uses. The inbox
// row stays marked where the list is still on screen. Closing returns to the
// inbox when that list is the page's (a phone, or a desktop whose sidebar is
// collapsed). A tablet never leaves the inbox: the list stays beside the page.

const fixture = "./fixtures/inbox-navigation.tsx";
const rowA = "label:#481 Row A";
const rowB = "label:#482 Row B";
/** The inbox page is up: its header says how many rows wait. */
const onInbox = (app: App) =>
  app.texts().some((text) => text.trim() === "waiting for you");
/** The task page of task `number` is drawn (its overview line is the page's own). */
const showing = (app: App, number: number) =>
  app
    .texts()
    .some(
      (text) => text.startsWith(`#${number} `) && text.includes("Created by"),
    );
/** The phone's tasks page, the list without a task. */
const taskList = (app: App) => app.shows("text:NEEDS YOU");

async function window(width: number, height: number) {
  const app = await open(fixture, { width, height, locale: "en-US" });
  await app.waitFor("text:Core team");
  return app;
}

test("on a tablet the inbox list stays beside the same task page", async () => {
  const app = await window(900, 800);
  await app.press("label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.press(rowA);
  await app.waitUntil(() => showing(app, 481));
  // The list did not leave: its count is still the page's, and the row is marked.
  expect(onInbox(app)).toBe(true);
  expect(app.accessibility(rowA)?.selected).toBe(true);
  expect(app.accessibility(rowB)?.selected).toBe(false);
  expect(app.shows(rowB)).toBe(true);
  // The same page as the list: no inbox bar, and no way back of its own.
  expect(app.shows("label:Accept and archive")).toBe(false);
  expect(app.shows("label:Back to tasks")).toBe(false);
  expect(app.shows("label:Back")).toBe(false);
});

test("on a desktop with the sidebar expanded a sidebar row opens the task page, which stays", async () => {
  const app = await window(1440, 900);
  await app.press(`id:desktop-sidebar >> ${rowA}`);
  await app.waitUntil(() => showing(app, 481));
  expect(onInbox(app)).toBe(false);
  expect(app.shows("label:Accept and archive")).toBe(false);
  expect(app.accessibility(`id:desktop-sidebar >> ${rowA}`)?.selected).toBe(
    true,
  );
  expect(app.accessibility(`id:desktop-sidebar >> ${rowB}`)?.selected).toBe(
    false,
  );
  await app.press("label:Back");
  await app.waitUntil(() => !showing(app, 481));
  // The row is still in the sidebar. Closing stayed on the tasks page.
  expect(onInbox(app)).toBe(false);
  expect(app.shows(`id:desktop-sidebar >> ${rowA}`)).toBe(true);
  expect(app.accessibility(`id:desktop-sidebar >> ${rowA}`)?.selected).toBe(
    false,
  );
});

test("on a desktop with the sidebar collapsed, closing the task returns to the inbox", async () => {
  const app = await window(1440, 900);
  await app.press("label:Collapse sidebar");
  await app.press("label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.press(rowA);
  await app.waitUntil(() => showing(app, 481));
  expect(onInbox(app)).toBe(false);
  expect(app.shows("label:Accept and archive")).toBe(false);
  await app.press("label:Back");
  await app.waitUntil(() => onInbox(app));
  expect(showing(app, 481)).toBe(false);
});

test("on a phone the way back says Tasks, and from the inbox it returns there", async () => {
  const app = await window(390, 844);
  await app.press("label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.press(rowA);
  await app.waitUntil(() => showing(app, 481));
  expect(app.shows("label:Back to tasks")).toBe(true);
  expect(app.shows("label:Back to inbox")).toBe(false);
  expect(app.shows("label:Accept and archive")).toBe(false);
  await app.press("label:Back to tasks");
  await app.waitUntil(() => onInbox(app));
  // A task opened from the Tasks tab goes back to that list, as before.
  await app.press("label:Tasks");
  await app.press("text:Row B");
  await app.waitFor("label:Back to tasks");
  expect(app.shows("label:Accept and archive")).toBe(false);
  await app.press("label:Back to tasks");
  await app.waitUntil(() => taskList(app));
  expect(app.shows("label:Back to tasks")).toBe(false);
});

test("a task the palette opens from the inbox page lands on the tasks page, not over the inbox", async () => {
  const app = await window(1440, 900);
  // The sidebar section's title folds the section now, so the page is come to by the palette.
  const search = "label:Search or run a command";
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type(search, "Inbox");
  await app.submit(search);
  await app.waitUntil(() => onInbox(app));
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type(search, "Row B");
  await app.submit(search);
  await app.waitUntil(() => showing(app, 482));
  await app.waitUntil(() => !app.shows("id:command-palette"));
  expect(onInbox(app)).toBe(false);
  expect(app.shows("label:Accept and archive")).toBe(false);
});
