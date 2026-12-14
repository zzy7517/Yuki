import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// The inbox on a desktop with the sidebar expanded: the rows are the sidebar's section and the
// page asks which one to open (PR #46). What #46 left out is here too: the other views are the
// page's list, the "…" beside the section's title reaches the rows in the sidebar, Captain's
// proposals and the routines' reports stay on the page, and the section leaves the chat list and
// Settings their room (see fixtures/inbox-sidebar.tsx).

const fixture = "./fixtures/inbox-sidebar.tsx";
/** The sidebar's width (`sizes.sidebar`): a row at x below it is the sidebar's, beyond it the page's. */
const sidebarWidth = 288;
const firstRow = "label:#480 Row 1";

async function window(height = 900, many = false) {
  const app = await open(fixture, {
    width: 1440,
    height,
    locale: "en-US",
    ...(many ? { urlScheme: "eta://fixture/inbox-sidebar/many" } : {}),
  });
  await app.waitFor("text:Design review");
  return app;
}
const x = (app: App, selector: string) => app.layout(selector)?.x;
/** Where a thing is drawn: the sidebar's column, the page's, or nowhere. */
const where = (app: App, selector: string) => {
  const at = x(app, selector);
  if (at === undefined) return "gone";
  return at < sidebarWidth ? "sidebar" : "page";
};
/** The section's title folds the section now, and this fixture has no palette: the way back to
 * the page is the "…" itself, through the archived view and back to the open one. */
async function comeBack(app: App) {
  await app.press("label:Inbox options");
  await app.press("label:Archived");
  await app.press("label:Inbox options");
  await app.press("label:Archived");
}

test("with the rows in the sidebar the page asks which one to open, and a row opens the task page", async () => {
  const app = await window();
  expect(where(app, firstRow)).toBe("sidebar");
  expect(app.shows("text:Select a notification")).toBe(true);
  await app.press(firstRow);
  await app.waitFor("text:Tasks page");
});

test("the archived view is the page's list: the sidebar goes on showing the open rows", async () => {
  const app = await window();
  // The "…" beside the section's title.
  await app.press("label:Inbox options");
  await app.press("label:Archived");
  expect(where(app, "label:#488 Filed")).toBe("page");
  expect(where(app, firstRow)).toBe("sidebar");
  expect(app.shows("text:Select a notification")).toBe(false);
  // Back to the open view (the item is the view's switch): the rows are the sidebar's again.
  await app.press("label:Inbox options");
  await app.press("label:Archived");
  expect(where(app, "label:#488 Filed")).toBe("gone");
  expect(app.shows("text:Select a notification")).toBe(true);
});

test("a folded section hands its rows to the page, and unfolding takes them back", async () => {
  const app = await window();
  await app.press("label:Collapse");
  expect(where(app, firstRow)).toBe("page");
  expect(app.shows("text:Select a notification")).toBe(false);
  expect(app.shows("label:Collapse")).toBe(false);
  await app.press("label:Expand");
  expect(where(app, firstRow)).toBe("sidebar");
  expect(app.shows("text:Select a notification")).toBe(true);
});

test("Unread only reaches the rows in the sidebar", async () => {
  const app = await window();
  expect(app.shows("label:#481 Row 2")).toBe(true);
  await app.press("label:Inbox options");
  await app.press("label:Unread only");
  expect(where(app, firstRow)).toBe("sidebar");
  expect(app.shows("label:#481 Row 2")).toBe(false);
  expect(app.shows("label:#482 Row 3")).toBe(false);
  await app.press("label:Inbox options");
  await app.press("label:Unread only");
  expect(app.shows("label:#481 Row 2")).toBe(true);
});

test("the view and its switches are as they were when the inbox is come back to", async () => {
  const app = await window();
  // The page's own menu (the second thing called Inbox).
  await app.press("label:Inbox >> nth=1");
  await app.press("label:Unread only");
  await app.press(firstRow);
  await app.waitFor("text:Tasks page");
  await comeBack(app);
  await app.waitFor("text:Select a notification");
  expect(where(app, firstRow)).toBe("sidebar");
  expect(app.shows("label:#481 Row 2")).toBe(false);
});

test("the section's title folds and unfolds it, and is not a way to the page", async () => {
  const app = await window();
  // Away from the inbox: the nav's own Chat row.
  await app.press("label:Chat");
  await app.waitUntil(() => !app.shows("text:Select a notification"));
  // The title folds the section: the rows leave, and the page stays where it was.
  await app.press("id:desktop-sidebar >> label:Inbox");
  expect(app.shows("text:Select a notification")).toBe(false);
  expect(where(app, firstRow)).toBe("gone");
  await app.press("id:desktop-sidebar >> label:Inbox");
  expect(where(app, firstRow)).toBe("sidebar");
});

test("Captain's proposals and the routines' reports stay on the page while the rows are in the sidebar", async () => {
  const app = await window();
  expect(where(app, "label:Make a design group")).toBe("page");
  expect(where(app, "label:Weekly digest")).toBe("page");
  await app.press("label:Make a design group");
  // The proposal's sheet, with its way to answer it.
  expect(app.shows("label:Reject")).toBe(true);
});

/** What the chat list has, and where Settings ends: the sidebar gives way before the chat list does. */
function room(app: App, height: number) {
  const chats = app.layout("text:Chats")!;
  const settings = app.layout("label:Settings")!;
  return {
    chatList: settings.y - chats.y,
    bottom: settings.y + settings.height,
  };
}

test("show more keeps the chat list its room, and Settings and its own way back on the window", async () => {
  for (const height of [1100, 900, 760]) {
    const app = await window(height, true);
    await app.waitFor(firstRow);
    await app.press("text:Show 25 more");
    await app.waitFor("text:Show less");
    for (const kept of [
      "label:Settings",
      "text:Show less",
      "text:Design review",
    ])
      expect(app.shows(kept)).toBe(true);
    expect(room(app, height).chatList).toBeGreaterThanOrEqual(150);
    expect(room(app, height).bottom).toBeLessThanOrEqual(height);
    // Every row is there to be scrolled to, inside the room the section has.
    expect(app.layout("label:#509 Row 30")).not.toBeNull();
    await app.press("text:Show less");
    await app.waitUntil(() => !app.shows("text:Show less"));
    expect(app.shows("label:#486 Row 6")).toBe(false);
  }
});

test("on a short window the section gives way: the chat list keeps its room, and Settings stays on the window", async () => {
  const app = await window(700, true);
  await app.waitFor(firstRow);
  expect(app.shows("text:Show 25 more")).toBe(true);
  expect(room(app, 700).chatList).toBeGreaterThanOrEqual(150);
  expect(room(app, 700).bottom).toBeLessThanOrEqual(700);
  // Not all five rows of the preview are whole: the fourth is cut by the room the section has.
  const more = app.layout("text:Show 25 more")!;
  const fourth = app.layout("label:#483 Row 4")!;
  expect(fourth.y + fourth.height).toBeGreaterThan(more.y);
  // "Show more" puts every row in that same room; what is below keeps what it had.
  await app.press("text:Show 25 more");
  await app.waitFor("text:Show less");
  expect(room(app, 700).chatList).toBeGreaterThanOrEqual(150);
  expect(room(app, 700).bottom).toBeLessThanOrEqual(700);
});
