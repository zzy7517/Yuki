import { control } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";

import { type App, expect, open, test } from "nsh/test";
import type { PaletteId } from "../src/components/palettes";

import { themeStorage } from "./theme-storage";

const fixture = "./fixtures/inbox-navigation.tsx";
const rowA = "label:#481 Row A";
const rowB = "label:#482 Row B";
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
  if (width >= 1200) {
    await app.press("label:Expand Website");
    await app.waitFor("id:project-task-task-a");
  }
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
    expect(app.shows("label:Inbox")).toBe(false);
    expect(app.shows("label:Tasks")).toBe(width !== 1440);
    if (width === 1440) {
      await app.keyboard.press("mod+k");
      await app.waitFor("id:command-palette >> text:Tasks");
      expect(app.shows("id:command-palette >> text:Inbox")).toBe(false);
      expect(app.shows("id:command-palette >> text:PR")).toBe(false);
    }
    expect(app.storage().prCall).toBe(undefined);
  });
}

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

test("on a phone Back returns to the tasks list", async () => {
  const app = await window(390, 844);
  expect(app.shows("label:Inbox")).toBe(false);
  await app.press("label:Tasks");
  await app.press("text:Row B");
  await app.waitFor("label:Back");
  expect(app.shows("label:Accept and archive")).toBe(false);
  await app.press("label:Back");
  await app.waitUntil(() => taskList(app));
  expect(app.shows("label:Back")).toBe(false);
});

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
  await app.press("label:Expand Website");
  await app.waitFor("id:project-task-task-a");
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

test("clicking Leader draft sources opens archived chats, task-execution drafts, workspace free chats, and deleted-chat notices without jumping to unrelated temp chats", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    storage: { draftCases: "true" },
  });
  const openDraft = async (message: string) => {
    await app.press("id:global-leader-needs");
    if (message !== "archived") {
      await app.press(`id:needs-queue-row-draft:msg-${message}`);
    }
    await app.press("id:needs-hero-source");
  };

  // 1. Draft in an archived chat (absent from conversations.list before archive is subscribed).
  await openDraft("archived");
  await app.waitFor("text:Dec 10 archived chat");
  expect(app.shows("text:This conversation is archived")).toBe(true);
  expect(app.shows("label:Edit and confirm")).toBe(true);
  expect(app.shows("label:Discard")).toBe(true);
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);

  // 2. Draft proposed inside a task execution chat (draftTaskId -> opens task page, not random chat).
  await openDraft("exec");
  await app.waitUntil(() => showing(app, 481));
  await app.waitFor("text:Draft in task exec");
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);

  // 3. Draft inside a task-workspace free chat routes into that task's center session tab.
  await openDraft("ws");
  await app.waitUntil(() => showing(app, 482));
  await app.waitFor("role:tab[Workspace scratch]");
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);

  // 4. Stale draft pointing to a deleted/missing chat shows the missing-chat notice instead of hijacking to a temp chat.
  await openDraft("gone");
  await app.waitFor("text:Can't open this conversation");
  expect(app.shows("text:Unrelated temp chat content.")).toBe(false);
  expect(app.shows("id:editor")).toBe(false);
  app.dispose();
});

test("on a phone, opening an archived-chat draft from Leader keeps the archived chat open instead of bouncing back", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "en-US",
    storage: { draftCases: "true" },
  });
  await app.waitFor("label:Back");
  await app.press("label:Back");
  await app.waitFor("id:global-leader-needs");
  await app.press("id:global-leader-needs");
  await app.press("id:needs-hero-source");
  await app.waitFor("text:Dec 10 archived chat");
  expect(app.shows("text:This conversation is archived")).toBe(true);
  expect(app.shows("label:Edit and confirm")).toBe(true);
  app.dispose();
});
