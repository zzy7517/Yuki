import { control } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";

import { type App, expect, open, test } from "nsh/test";
import type { PaletteId } from "../src/components/palettes";

import { testThemes, themeStorage } from "./theme-storage";
import { buttons, onLine } from "./fixtures/inbox-actions";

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
const showing = (app: App, number: number) =>
  app.shows("id:task-chat") &&
  app.texts().some((text) => text.startsWith(`#${number} `));
/** The phone's tasks page, the list without a task. */
const taskList = (app: App) => app.shows("text:Needs you");

async function window(
  width: number,
  height: number,
  skin: PaletteId = "default",
  platform: "web" | "ios" = "ios",
  unread = false,
) {
  const app = await open(fixture, {
    platform,
    width,
    height,
    locale: "en-US",
    storage: {
      ...themeStorage(skin),
      ...(unread ? { unread: "true" } : {}),
    },
  });
  await app.waitFor("text:Core team");
  return app;
}

for (const width of [1440, 900, 390]) {
  test(`old PR links fall back to chat with an older host (${width}px)`, async () => {
    const app = await open(fixture, {
      platform: "web",
      width,
      height: 900,
      locale: "en-US",
      urlScheme: "yuki://fixture/pr?conversation=group",
      storage: { messages: "[]", legacyPRs: "true" },
    });
    await app.waitFor("id:conversation-messages");
    if (width === 390) {
      await app.press("label:Back");
      await app.press("label:More");
      await app.waitFor("label:Settings");
    }
    expect(app.shows("label:PR")).toBe(false);
    expect(app.shows("label:Inbox")).toBe(true);
    expect(app.shows("label:Tasks")).toBe(width !== 1440);
    if (width === 1440) {
      await app.keyboard.press("mod+k");
      await app.waitFor("id:command-palette >> text:Tasks");
      expect(app.shows("id:command-palette >> text:PR")).toBe(false);
    }
    expect(app.storage().prCall).toBe(undefined);
  });
}

test("on a tablet the inbox list stays beside the same task page", async () => {
  const app = await window(900, 800);
  await app.press("label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.press(rowA);
  await app.waitUntil(() => showing(app, 481));
  // The list did not leave: its count is still the page's, and the row is marked.
  expect(onInbox(app)).toBe(true);
  expect(app.accessibility(`${rowA} >> nth=0`)?.selected).toBe(true);
  expect(app.accessibility(rowB)?.selected).toBe(false);
  expect(app.shows(rowB)).toBe(true);
  // The same page as the list: no inbox bar, and no way back of its own.
  expect(app.shows("label:Accept and archive")).toBe(false);
  expect(app.shows("id:task-chat")).toBe(true);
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

test("desktop task input takes the first key and resumes at the end of its own draft", async () => {
  const app = await window(1440, 900, "default", "web");
  const input = "id:task-chat >> id:editor";
  // type() and compose() focus their target, masking a lost first keystroke.
  for (const [row, key, expected] of [
    [rowA, "a", "a"],
    [rowB, "b", "b"],
    [rowA, "c", "ac"],
  ] as const) {
    await app.press(`id:desktop-sidebar >> ${row}`);
    await app.waitFor(input);
    await app.keyboard.press(key);
    expect(app.texts()).toContain(expected);
  }
});

test("desktop task input keeps the keyboard when its own row is pressed again", async () => {
  const app = await window(1440, 900, "default", "web");
  const input = "id:task-chat >> id:editor";
  // Pressing the row of the task already open blurs the composer (the web
  // host drops a field's focus on a press that lands on no input); no
  // remount re-fires the autoFocus, so without the workspace giving the
  // keyboard back the next key is lost. type() would focus the target and
  // mask it, so the key is pressed untargeted, as above.
  await app.press(`id:desktop-sidebar >> ${rowA}`);
  await app.waitFor(input);
  await app.keyboard.press("a");
  expect(app.texts()).toContain("a");
  for (const key of ["b", "c"]) {
    await app.press(`id:desktop-sidebar >> ${rowA}`);
    await app.waitFor(input);
    await app.keyboard.press(key);
  }
  expect(app.texts()).toContain("abc");
  // The same after a round trip to the other task and back.
  await app.press(`id:desktop-sidebar >> ${rowB}`);
  await app.waitFor(input);
  await app.keyboard.press("x");
  expect(app.texts()).toContain("x");
  await app.press(`id:desktop-sidebar >> ${rowA}`);
  await app.waitFor(input);
  await app.press(`id:desktop-sidebar >> ${rowA}`);
  await app.waitFor(input);
  await app.keyboard.press("d");
  expect(app.texts()).toContain("abcd");
});

test("Back from desktop settings returns to the open task", async () => {
  const app = await window(1440, 900, "default", "web");
  await app.press(`id:desktop-sidebar >> ${rowA}`);
  await app.waitUntil(() => showing(app, 481));
  await app.press("label:Settings");
  await app.waitFor("id:settings-page");
  await app.press("id:settings-page >> label:Back");
  await app.waitUntil(() => showing(app, 481));
  app.dispose();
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

test("on a phone Back returns to the inbox or the tasks list", async () => {
  const app = await window(390, 844);
  await app.press("label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.press(rowA);
  await app.waitUntil(() => showing(app, 481));
  expect(app.shows("label:Back")).toBe(true);
  expect(app.shows("label:Back to inbox")).toBe(false);
  expect(app.shows("label:Accept and archive")).toBe(false);
  await app.press("label:Back");
  await app.waitUntil(() => onInbox(app));
  // A task opened from the Tasks tab goes back to that list, as before.
  await app.press("label:Tasks");
  await app.press("text:Row B");
  await app.waitFor("label:Back");
  expect(app.shows("label:Accept and archive")).toBe(false);
  await app.press("label:Back");
  await app.waitUntil(() => taskList(app));
  expect(app.shows("label:Back")).toBe(false);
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

// The inbox has no "…" menu (#63): none on the page's header, in any skin and layout, and none on
// the desktop sidebar section's title. Its archived and snoozed lists and its archiving in bulk
// went with it. "Mark all as read" stays where it was before #57: on the bell's right-click.

/** The inbox page by the palette: the way to it where the sidebar's title only folds. */
async function inboxByPalette(app: App) {
  const search = "label:Search or run a command";
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type(search, "Inbox");
  await app.submit(search);
  await app.waitUntil(() => onInbox(app));
}
/** The expanded sidebar's width (`sizes.sidebar`) on a desktop. */
const sidebarWidth = 288;

for (const skin of testThemes) {
  for (const [layout, width, height] of [
    ["desktop", 1440, 900],
    ["tablet", 1024, 800],
    ["phone", 390, 844],
  ] as const)
    test(`the inbox page's header has no "…" (${layout} ${width}px, skin ${skin})`, async () => {
      // The desktop title folds its section. Elsewhere the bell opens the page.
      const byPalette = layout === "desktop";
      const app = await window(
        width,
        height,
        skin,
        byPalette ? "ios" : "web",
        true,
      );
      if (byPalette) await inboxByPalette(app);
      else {
        await app.press("label:Inbox");
        await app.waitUntil(() => onInbox(app));
      }
      // Nothing follows the count in the header: the "…" sat at its right end.
      const count = expectPresent(app.layout("label:1 waiting for you"));
      const after = buttons(app).filter(
        (one) => one.x >= count.x + count.width && onLine(one, count),
      );
      expect(after).toEqual([]);
      // One thing is called Inbox: the way the page was come by. The header's "…" was a second.
      expect(app.count("label:Inbox")).toBe(1);

      if (layout === "desktop") {
        const sidebar = expectPresent(app.layout("id:desktop-sidebar"));
        const title = expectPresent(
          app.layout("id:desktop-sidebar >> label:Inbox"),
        );
        const fold = expectPresent(app.layout("label:Collapse"));
        // The title and its fold are the row's two buttons, next to each other.
        const row = buttons(app).filter(
          (one) => one.x < sidebarWidth && onLine(one, title),
        );
        expect(row).toHaveLength(2);

        expect(fold.x - (title.x + title.width)).toBeLessThanOrEqual(4);
        // The row ends with one of them: past it there is room for the padding alone, not for a
        // 32-wide "…".
        expect(
          sidebar.x + sidebar.width - (fold.x + fold.width),
        ).toBeLessThanOrEqual(9);
      }
    });
}

for (const [layout, width, height] of [
  ["desktop", 1440, 900],
  ["tablet", 1024, 800],
] as const) {
  test(`right-clicking the bell still says Mark all as read, with its undo (${layout})`, async () => {
    const app = await window(width, height, "default", "web", true);
    // A desktop's bell is its collapsed sidebar's; a tablet's is its rail's.
    if (layout === "desktop") await app.press("label:Collapse sidebar");
    await app.press("label:Inbox");
    await app.waitUntil(() => onInbox(app));
    await app.rightClick("label:Inbox");
    await app.waitFor("label:Mark all as read");
    await app.press("label:Mark all as read");
    await app.waitFor("label:0 waiting for you");
    await app.press("id:toast >> label:Undo");
    await app.waitFor("label:1 waiting for you");
  });
}

test("unread tasks leave the phone list and the task's status control clear", async () => {
  const app = await window(360, 820, "default", "ios", true);
  await app.press("label:Tasks");
  await app.waitUntil(() => taskList(app));
  const above = (selector: string) => {
    expect(app.count("id:island-capsule")).toBe(1);
    const pill = expectPresent(app.layout("id:island-capsule"));
    expect(pill.y + pill.height).toBeLessThanOrEqual(
      expectPresent(app.layout(selector)).y,
    );
  };
  above("text:Needs you");
  await app.press("text:Row B");
  await app.waitFor("id:task-chat-context");
  await app.wait(300);
  const unread = expectPresent(app.layout("id:island-capsule"));
  expect(unread.x + unread.width).toBeLessThanOrEqual(
    expectPresent(app.layout("label:Change status")).x,
  );
  const status = expectPresent(app.layout("label:Change status"));
  expect(status.height).toBeGreaterThanOrEqual(control.touch);
  expect(status.clipped).toBe(false);
  expect(status.x + status.width).toBeLessThanOrEqual(360);
  await app.press("label:Task details");
  await app.waitFor("label:Archive");
  await app.keyboard.press("Escape");
  await app.press("label:Change status");
  await app.waitFor("text:In progress");
  await app.keyboard.press("Escape");
  await app.press("label:Back");
  await app.waitUntil(() => taskList(app));
  above("text:Needs you");
});

test("the compact unread count navigates from a task to another task", async () => {
  const app = await window(360, 820, "default", "ios", true);
  await app.press("label:Tasks");
  await app.waitUntil(() => taskList(app));
  await app.press("text:Row B");
  await app.waitFor("id:task-chat-context");
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card >> label:Row A");
  await app.press("id:island-card >> label:Row A");
  await app.waitFor("text:#481 Row A");
  expect(app.shows("id:island-card")).toBe(false);
});

test("opening and revisiting desktop tasks takes keys even with storage reads held after the outbox scan", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    storage: { slowDraft: "true" },
  });
  await app.waitFor("text:Core team");
  for (const [row, keys, expected] of [
    [rowA, "abc", "abc"],
    [rowB, "xy", "xy"],
    [rowA, "de", "abcde"],
  ] as const) {
    await app.press(`id:desktop-sidebar >> ${row}`);
    for (const key of keys) {
      await app.keyboard.press(key);
    }
    expect(app.texts()).toContain(expected);
  }
  await app.keyboard.press("enter");
  for (const key of "abc") {
    await app.keyboard.press(key);
  }
  const key = 'yuki.composer.v2.["http://example.invalid","chat-task-a"]';
  await app.waitUntil(
    () => app.storage()[key]?.includes('"text":"abc"') === true,
  );
  expect(app.texts()).toContain("abc");
  expect(JSON.parse(app.storage()[key] ?? "{}")).toMatchObject({
    doc: { content: [{ content: [{ text: "abc" }] }] },
    outgoing: [{ text: "abcde" }],
  });
});

test("clicking sidebar draft inbox rows opens archived chats, task-execution drafts, workspace free chats, and deleted-chat notices without jumping to unrelated temp chats", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    storage: { draftCases: "true" },
  });
  await app.waitFor("text:Unrelated temp chat content.");

  // 1. Draft in an archived chat (absent from conversations.list before archive is subscribed).
  await app.press("id:desktop-sidebar >> label:Draft in archived chat");
  await app.waitFor("text:Dec 10 archived chat");
  expect(app.shows("text:This conversation is archived")).toBe(true);
  expect(app.shows("label:Edit and confirm")).toBe(true);
  expect(app.shows("label:Discard")).toBe(true);
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);

  // 2. Draft proposed inside a task execution chat (draftTaskId -> opens task page, not random chat).
  await app.press("id:desktop-sidebar >> label:Draft in task exec");
  await app.waitUntil(() => showing(app, 481));
  await app.waitFor("text:Draft in task exec");
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);

  // Expand remaining inbox rows to test workspace free chat and deleted chat rows.
  await app.press("id:desktop-sidebar >> label:Show 2 more");

  // 3. Draft inside a task-workspace free chat routes into that task's center session tab.
  await app.press("id:desktop-sidebar >> label:Draft in task workspace");
  await app.waitUntil(() => showing(app, 482));
  await app.waitFor("role:tab[Workspace scratch]");
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);

  // 4. Stale draft pointing to a deleted/missing chat shows the missing-chat notice instead of hijacking to a temp chat.
  await app.press("id:desktop-sidebar >> label:Draft in deleted chat");
  await app.waitFor("text:Can't open this conversation");
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);
  expect(app.shows("id:editor")).toBe(false);
  app.dispose();
});

test("on a phone, opening an archived-chat draft from Inbox keeps the archived chat open instead of bouncing back", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "en-US",
    storage: { draftCases: "true" },
  });
  await app.waitFor("label:Inbox");
  await app.press("label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.press("label:Draft in archived chat");
  await app.waitFor("text:Dec 10 archived chat");
  expect(app.shows("text:This conversation is archived")).toBe(true);
  expect(app.shows("label:Edit and confirm")).toBe(true);
  app.dispose();
});
