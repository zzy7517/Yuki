import { light } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import type { PaletteId } from "../src/components/palettes";

import { type App, expect, open } from "nsh/test";
import { test } from "./async-test";
import { testThemes, themeStorage } from "./theme-storage";
import { buttons, onLine } from "./fixtures/inbox-actions";

// The inbox on a desktop with the sidebar expanded: the rows are the sidebar's section and the
// page asks which one to open (PR #46). Neither the section's title row nor the page's header has
// a "…" menu (#63): there is no archived or snoozed list to switch to, and nothing archives in
// bulk. The rows are the open ones only; Captain's proposals and the routines' reports stay on
// the page; a row on the page still archives and snoozes, each with its undo; the collapsed
// sidebar's bell keeps right-click "Mark all as read"; and the section leaves the chat list and
// Settings their room (see fixtures/inbox-sidebar.tsx).

const fixture = "./fixtures/inbox-sidebar.tsx";
/** The sidebar's width (`sizes.sidebar`): a row at x below it is the sidebar's, beyond it the page's. */
const sidebarWidth = 288;
const railWidth = 56;
const firstRow = "label:#480 Row 1";

async function window(height = 900, many = false, skin: PaletteId = "default") {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height,
    locale: "en-US",
    ...(many ? { urlScheme: "yuki://fixture/inbox-sidebar/many" } : {}),
    storage: themeStorage(skin),
  });
  await app.waitFor("text:Design review");
  return app;
}
const x = (app: App, selector: string) => app.layout(selector)?.x;
/** Where a thing is drawn: the sidebar's column, the page's, or nowhere. */
const where = (app: App, selector: string) => {
  const at = x(app, selector);
  if (at === undefined) {
    return "gone";
  }
  return at < sidebarWidth ? "sidebar" : "page";
};

test("with the rows in the sidebar the page asks which one to open, and a row opens the task page", async () => {
  const app = await window();
  expect(where(app, firstRow)).toBe("sidebar");
  expect(app.spanStyle("text:#480 Row 1").color).toBe(`${light.ink}ff`);
  expect(app.spanStyle("text:#481 Row 2").color).toBe(`${light.mutedInk}ff`);
  expect(where(app, "label:#488 Filed")).toBe("gone");
  expect(app.shows("text:Select a notification")).toBe(true);
  await app.press(firstRow);
  await app.waitFor("text:Tasks page");
});

test("opening a task from the inbox reveals its chat under a collapsed project", async () => {
  const app = await window();
  // The arrow alone folds a project; its name is a title, pressed for nothing.
  await app.press("label:Fold site");
  expect(app.shows("text:Design review")).toBe(false);
  // There is one list: no chat-or-group tab is left to be switched for the chat's sake.
  expect(app.shows("label:Chats")).toBe(false);
  expect(app.shows("label:Groups")).toBe(false);
  await app.press(firstRow);
  await app.waitFor("text:Tasks page");
  await app.waitFor("text:Design review");
  expect(app.shows("label:site")).toBe(true);
  expect(app.accessibility("label:Core team")?.selected).toBe(true);
  await app.press("label:Fold site");
  expect(app.shows("label:Core team")).toBe(false);
  await app.press("label:#481 Row 2");
  await app.waitFor("label:Core team");
});

test("opening an inbox notification scrolls the linked conversation into view", async () => {
  const app = await window(760, true);
  const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
  const bottom = sidebar.y + sidebar.height;
  expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
  const linked = () => expectPresent(app.layout("label:Core team"));
  expect(linked().y).toBeGreaterThan(bottom);
  await app.press(firstRow);
  await app.waitFor("text:Tasks page");
  await app.waitUntil(() => linked().y + linked().height <= bottom + 1);
  expect(linked().clipped).toBe(false);
});

/** What the title row is in a skin, read off the window: the title, its fold, and where the row
 * ends. With a "…" at the right of the row (#63's own shape) the row ended 36 further in. */
function titleRow(app: App) {
  const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
  const title = expectPresent(app.layout("id:desktop-sidebar >> label:Inbox"));
  const fold = expectPresent(app.layout("label:Collapse"));
  // The title and its fold are the row's two buttons, next to each other.
  const row = buttons(app).filter(
    (one) => one.x < sidebarWidth && onLine(one, title),
  );

  return {
    row,
    gap: fold.x - (title.x + title.width),
    // Past the last of them there is room for the row's padding alone, not for a 32-wide "…".
    after: sidebar.x + sidebar.width - (fold.x + fold.width),
  };
}
/** The buttons drawn after the page header's count, on its line: where the header's "…" was. */
const afterCount = (app: App) => {
  const count = expectPresent(app.layout("label:1 waiting for you"));
  return buttons(app).filter(
    (one) => one.x >= count.x + count.width && onLine(one, count),
  );
};

test("the section's title row is the title and its fold, and the page's header ends with its count: no '…', in both themes", async () => {
  for (const skin of testThemes) {
    const app = await window(900, false, skin);
    expect(titleRow(app).row).toHaveLength(2);
    expect(titleRow(app).gap).toBeLessThanOrEqual(4);
    expect(titleRow(app).after).toBeLessThanOrEqual(9);
    expect(app.shows("label:Inbox options")).toBe(false);
    expect(afterCount(app)).toEqual([]);
    // One thing is called Inbox, the section's title. The header's "…" was a second.
    expect(app.count("label:Inbox")).toBe(1);
    // An archived row is in no list: the section's rows are the open ones.
    expect(app.shows("label:#488 Filed")).toBe(false);

    // Folding and unfolding work the same in every skin: the rows become the page's and return.
    await app.press("label:Collapse");
    expect(where(app, firstRow)).toBe("page");
    expect(app.shows("label:Collapse")).toBe(false);
    expect(app.shows("label:Expand")).toBe(true);
    expect(afterCount(app)).toEqual([]);
    expect(app.count("label:Inbox")).toBe(1);
    await app.press("label:Expand");
    expect(where(app, firstRow)).toBe("sidebar");
    expect(app.shows("text:Select a notification")).toBe(true);

    app.dispose();
  }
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

test("the inbox page keeps single-row archive and snooze with undo, without unarchive/wake menu items", async () => {
  const app = await window();
  // Fold the sidebar section so the open rows are drawn on the inbox page.
  await app.press("label:Collapse");
  expect(where(app, firstRow)).toBe("page");

  // Right-click menu offers single-row actions only.
  await app.rightClick(firstRow);
  await app.waitFor("label:Archive");
  expect(app.shows("label:Unarchive")).toBe(false);
  expect(app.shows("label:Bring it back now")).toBe(false);
  expect(app.shows("label:Archive all")).toBe(false);
  await app.press("label:Archive");
  await app.waitUntil(() => where(app, firstRow) === "gone");
  await app.waitFor("id:toast >> label:Undo");
  await app.press("id:toast >> label:Undo");
  await app.waitUntil(() => where(app, firstRow) === "page");

  // Single-row snooze and undo bring the row back.
  await app.rightClick(firstRow);
  await app.waitFor("label:Snooze 1 hour");
  await app.press("label:Snooze 1 hour");
  await app.waitUntil(() => where(app, firstRow) === "gone");
  await app.waitFor("id:toast >> label:Undo");
  await app.press("id:toast >> label:Undo");
  await app.waitUntil(() => where(app, firstRow) === "page");
});

test("a custom snooze explains invalid dates and clears the draft on cancel", async () => {
  const app = await window();
  await app.press("label:Collapse");
  const pick = async () => {
    await app.rightClick(firstRow);
    await app.waitFor("label:Pick a time");
    await app.press("label:Pick a time");
    await app.waitFor("label:Time");
  };
  const error = "text:Enter a valid date and time in the future.";
  await pick();
  await app.type("label:Time", "2096-02-30 09:00");
  await app.press("label:Snooze");
  await app.waitFor(error);
  expect(where(app, firstRow)).toBe("page");
  await app.keyboard.press("escape");
  await pick();
  expect(app.shows(error)).toBe(false);
  await app.type("label:Time", "2096-02-29 09:00");
  await app.keyboard.press("enter");
  await app.waitUntil(() => where(app, firstRow) === "gone");
  await app.waitFor("id:toast >> label:Undo");
});

test("the collapsed sidebar bell keeps right-click Mark all as read", async () => {
  const app = await window();
  expect(app.shows("label:1 waiting for you")).toBe(true);
  await app.press("label:Collapse sidebar");
  // Collapsing the sidebar removes the section; the page lists the rows with no header "…" button.
  expect(app.shows("label:Inbox options")).toBe(false);
  expect(app.count("label:Inbox")).toBe(1);
  // With the sidebar collapsed to its 56px icon rail, the page starts at railWidth.
  expect(x(app, firstRow)).toBeGreaterThanOrEqual(railWidth);
  await app.rightClick("label:Inbox");
  await app.waitFor("label:Mark all as read");
  await app.press("label:Mark all as read");
  await app.waitFor("label:0 waiting for you");
  await app.waitFor("id:toast >> label:Undo");
  await app.press("id:toast >> label:Undo");
  await app.waitFor("label:1 waiting for you");
});

test("the section's title folds and unfolds it, and is not a way to the page", async () => {
  const app = await window();
  // Away from the inbox: navigate to Projects from the desktop sidebar.
  await app.press("label:Projects");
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

/** What the chat list has, and where the sidebar ends: the inbox section gives way before the chat list does. */
function room(app: App, _height: number) {
  const chats = expectPresent(app.layout("id:chat-list-head"));
  const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
  const bottom = sidebar.y + sidebar.height;
  return {
    chatList: bottom - chats.y,
    bottom,
  };
}

test("show more keeps the chat list its room and keeps Show less visible inside the sidebar", async () => {
  for (const height of [1100, 900, 760]) {
    const app = await window(height, true);
    await app.waitFor(firstRow);
    await app.press("label:Show 28 more");
    await app.waitFor("text:Show less");
    expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
    for (const kept of ["text:Show less", "text:Design review"]) {
      expect(app.shows(kept)).toBe(true);
    }
    expect(room(app, height).chatList).toBeGreaterThanOrEqual(150);
    expect(room(app, height).bottom).toBeLessThanOrEqual(height);
    // Every row is there to be scrolled to, inside the room the section has.
    expect(app.layout("label:#509 Row 30")).not.toBeNull();
    await app.press("label:Show less");
    await app.waitUntil(() => !app.shows("text:Show less"));
    expect(app.shows("label:#486 Row 6")).toBe(false);
  }
});

test("on a short window the section gives way and the chat list keeps its room", async () => {
  const app = await window(584, true);
  await app.waitFor(firstRow);
  expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
  expect(app.shows("text:Show 28 more")).toBe(true);
  expect(room(app, 584).chatList).toBeGreaterThanOrEqual(150);
  expect(room(app, 584).bottom).toBeLessThanOrEqual(584);
  // Two rows, then Show more. The third is not drawn until it is asked for.
  expect(app.shows("label:#481 Row 2")).toBe(true);
  expect(app.shows("label:#482 Row 3")).toBe(false);
  await app.press("label:Show 28 more");
  await app.waitFor("text:Show less");
  expect(room(app, 584).chatList).toBeGreaterThanOrEqual(150);
  expect(room(app, 584).bottom).toBeLessThanOrEqual(584);
});

test("archiving a handled row keeps sidebar unread count and page count consistent while remaining rows still open", async () => {
  const app = await window();
  // Fold sidebar section to archive Row 1 from the inbox page (mirroring a handled task leaving the open inbox).
  await app.press("label:Collapse");
  expect(app.shows("label:1 waiting for you")).toBe(true);
  await app.rightClick(firstRow);
  await app.waitFor("label:Archive");
  await app.press("label:Archive");
  await app.waitUntil(() => where(app, firstRow) === "gone");
  expect(app.shows("label:0 waiting for you")).toBe(true);
  // Expand sidebar section again: Row 1 stays gone, unread badge stays 0, and Row 2 stays openable.
  await app.press("label:Expand");
  expect(where(app, firstRow)).toBe("gone");
  expect(where(app, "label:#481 Row 2")).toBe("sidebar");
  expect(app.shows("label:0 waiting for you")).toBe(true);
  await app.press("label:#481 Row 2");
  await app.waitFor("text:Tasks page");
});

test("a report opens its message chat and leaves the task row independently selectable", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/inbox-sidebar/reports",
  });
  const report = "label:#480 Deployment ready";
  await app.waitFor(report);
  await app.press(report);
  await app.waitFor("text:group-1");
  expect(app.shows("text:Tasks page")).toBe(false);
  await app.press(firstRow);
  await app.waitFor("text:Tasks page");
  expect(app.accessibility(firstRow)?.selected).toBe(true);
  expect(app.accessibility(report)?.selected).toBe(false);
});
