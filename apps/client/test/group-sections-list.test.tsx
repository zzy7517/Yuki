import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";
import { opacity } from "../src/components/tokens";

// The sidebar's groups on a host that says something of each: working under its heading, the
// rest in one list under none, what a folded heading keeps, the archived at the foot, and
// archiving from the menu (at once with a toast to take it back, or asked about first while a
// reply runs).

const fixture = "./fixtures/group-sections-list.tsx";
/** How the device keeps which sections are folded. */
const foldKey = "eta.groups-folded.v1";

async function sidebar(
  storage: Record<string, string> = {},
  options: { locale?: "en-US" | "zh-CN" } = {},
) {
  const phone = storage.layout === "phone";
  const app = await open(fixture, {
    platform: "linux",
    width: phone ? 390 : 1024,
    height: 700,
    locale: options.locale ?? "en-US",
    clock: {},
    storage,
  });
  // The tab is kept on the device. A test that opened Group chats must not leave the next one there.
  const chats = options.locale === "zh-CN" ? "label:聊天" : "label:Chats";
  await app.waitFor(chats);
  await app.press(chats);
  await app.waitFor("label:Asking");
  return app;
}

/** Whether the list reads down the screen in this order. */
function reads(app: App, names: string[]): boolean {
  const at = names.map((name) => app.texts().indexOf(name));
  if (at.some((place) => place < 0)) return false;
  return at.every((place, index) => index === 0 || place > at[index - 1]!);
}

/** Where a text stands down the screen, -1 when it is not there. A caption is drawn in caps. */
const top = (app: App, text: string) => {
  const box = app.layout(`text:${text}`);
  return box ? box.y : -1;
};

test("working reads under its heading, and the rest under none", async () => {
  const app = await sidebar();
  expect(app.shows("label:Working 2")).toBe(true);
  expect(app.shows("label:Waiting for you 2")).toBe(false);
  expect(app.shows("label:Other 3")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("Waiting for you");
  expect(app.texts().join("\n")).not.toContain("Other");
  expect(
    reads(app, [
      "Sketch",
      "Busy",
      "Asking",
      "Checking",
      "Launch",
      "Pricing page",
      "Docs",
    ]),
  ).toBe(true);
  // Working stands over its own rows. Asking waits for an answer and is not lifted above them.
  expect(top(app, "Working")).toBeLessThan(top(app, "Sketch"));
  expect(top(app, "Busy")).toBeLessThan(top(app, "Asking"));
});

test("the archived fold at the foot, and open by their heading", async () => {
  const app = await sidebar();
  expect(app.shows("label:Archived 1")).toBe(true);
  // Folded to start with: the heading is there, its row is not.
  expect(app.shows("text:Gone")).toBe(false);
  expect(top(app, "Archived")).toBeGreaterThan(top(app, "Docs"));
  await app.press("label:Archived 1");
  expect(app.shows("text:Gone")).toBe(true);
  expect(app.shows("label:Restore chat")).toBe(true);
  expect(top(app, "Archived")).toBeLessThan(top(app, "Gone"));
  // The choice is kept on the device, and comes back.
  expect(JSON.parse(app.storage()[foldKey]!)).toEqual({ archived: false });
  const again = await sidebar({
    [foldKey]: JSON.stringify({ archived: false }),
  });
  await again.waitFor("text:Gone");
  expect(again.shows("label:Restore chat")).toBe(true);
});

test("a folded working heading keeps what is unread and the group that is open", async () => {
  const app = await sidebar({ selected: "busy", unread: "sketch" });
  await app.waitFor("label:Asking");
  await app.press("label:Working 2");
  // Sketch is unread, Busy is open. The untitled list has no heading, so it stays.
  expect(app.shows("label:Sketch")).toBe(true);
  expect(app.shows("label:Busy")).toBe(true);
  expect(app.shows("label:Asking")).toBe(true);
  expect(app.shows("label:Launch")).toBe(true);
  expect(app.shows("label:Working 2")).toBe(true);
  expect(JSON.parse(app.storage()[foldKey]!)).toEqual({ working: true });
  // Quiet working rows hide. Asking, which only waits, was never under the heading.
  const quiet = await sidebar({ selected: "launch" });
  await quiet.waitFor("label:Sketch");
  await quiet.press("label:Working 2");
  expect(quiet.shows("label:Sketch")).toBe(false);
  expect(quiet.shows("label:Busy")).toBe(false);
  expect(quiet.shows("label:Asking")).toBe(true);
  expect(quiet.shows("label:Launch")).toBe(true);
  expect(JSON.parse(quiet.storage()[foldKey]!)).toEqual({ working: true });
  await quiet.press("label:Working 2");
  expect(quiet.shows("label:Sketch")).toBe(true);
  expect(JSON.parse(quiet.storage()[foldKey]!)).toEqual({ working: false });
});

test("a group is restored from the archived heading and goes back into the list", async () => {
  const app = await sidebar();
  await app.press("label:Archived 1");
  await app.press("label:Restore chat");
  // Gone said its last word before the others, so it reads last of them.
  await app.waitUntil(() =>
    reads(app, ["Launch", "Pricing page", "Docs", "Gone"]),
  );
  expect(app.shows("label:Restore chat")).toBe(false);
  expect(app.shows("label:Archived 1")).toBe(false);
  await app.waitFor("text:Restored “Gone”");
});

test("a group with no reply running is archived at once, with five seconds to take it back", async () => {
  const app = await sidebar();
  await app.rightClick("label:Docs");
  // No dialog follows: the menu says so by its plain "Archive".
  expect(app.shows("label:Archive…")).toBe(false);
  await app.press("label:Archive");
  expect(app.shows("text:Archive “Docs”?")).toBe(false);
  await app.waitUntil(() => !app.shows("label:Docs"));
  await app.waitFor("text:Archived “Docs”");
  expect(app.shows("label:Other 2")).toBe(false);
  expect(app.shows("label:Archived 2")).toBe(true);
  // Well within the five seconds it can be taken back in, it is offered, to where it stood.
  await app.clock!.runFor(3000);
  await app.press("id:toast >> label:Undo");
  expect(app.shows("id:toast")).toBe(false);
  await app.waitUntil(() => reads(app, ["Launch", "Pricing page", "Docs"]));
  expect(app.shows("label:Other 3")).toBe(false);
  expect(app.shows("label:Archived 1")).toBe(true);
  // After the five seconds the toast is gone, and the group stays archived.
  await app.rightClick("label:Docs");
  await app.press("label:Archive");
  await app.waitUntil(() => !app.shows("label:Docs"));
  await app.clock!.runFor(6000);
  expect(app.shows("id:toast")).toBe(false);
  expect(app.shows("label:Docs")).toBe(false);
  expect(app.shows("label:Archived 2")).toBe(true);
});

test("a group with a reply running is asked about first, and nothing changes when it is not confirmed", async () => {
  const app = await sidebar();
  await app.rightClick("label:Busy");
  await app.press("label:Archive…");
  expect(app.shows("text:Archive “Busy”?")).toBe(true);
  expect(app.texts()).toContain(
    "1 reply is still running. Archiving does not stop it.",
  );
  await app.press("label:Cancel");
  expect(app.shows("text:Archive “Busy”?")).toBe(false);
  expect(app.shows("label:Busy")).toBe(true);
  expect(app.shows("id:toast")).toBe(false);
});

test("a search reads the matching rows flat, under no heading, and a drag there changes nothing", async () => {
  const phone = await sidebar({ layout: "phone" });
  expect(phone.shows("label:Working 2")).toBe(true);
  await phone.press("label:Sort chats");
  await phone.press("label:Manual");
  await phone.press("label:Search conversations");
  await phone.type("label:Search conversations", "do");
  expect(phone.shows("label:Docs")).toBe(true);
  expect(phone.shows("label:Asking")).toBe(false);
  expect(phone.shows("label:Working 2")).toBe(false);
  expect(phone.shows("label:Waiting for you 2")).toBe(false);
  expect(phone.shows("label:Other 1")).toBe(false);
  await phone.dragAndHold("label:Docs", { y: 80 });
  expect(phone.viewStyle("label:Docs")?.opacity ?? 1).toBe(1);
  await phone.drop();
  expect(phone.storage()["eta.groups-order.v1"]).toBeUndefined();
});

test("manual order drags the untitled list, and not a group that is working", async () => {
  const app = await sidebar();
  await app.press("label:Sort chats");
  await app.press("label:Manual");
  await app.dragAndHold("label:Asking", { y: 80 });
  expect(
    Math.abs((app.viewStyle("label:Asking")?.opacity ?? 1) - opacity.muted),
  ).toBeLessThan(0.01);
  await app.drop();
  expect(reads(app, ["Checking", "Asking", "Launch"])).toBe(true);
  // A working row is not a place in that list: holding it does not dim it or move it.
  await app.dragAndHold("label:Busy", { y: 200 });
  expect(app.viewStyle("label:Busy")?.opacity ?? 1).toBe(1);
  await app.drop();
  expect(reads(app, ["Sketch", "Busy", "Checking", "Asking"])).toBe(true);
  await app.drag("label:Docs", { y: -80 });
  expect(reads(app, ["Docs", "Pricing page"])).toBe(true);
});

test("on a phone the list reads the same, under the list's own heading", async () => {
  const app = await sidebar({ layout: "phone" });
  expect(app.shows("label:Working 2")).toBe(true);
  expect(app.shows("label:Waiting for you 2")).toBe(false);
  expect(app.shows("label:Other 3")).toBe(false);
  expect(
    reads(app, [
      "Sketch",
      "Busy",
      "Asking",
      "Checking",
      "Launch",
      "Pricing page",
      "Docs",
    ]),
  ).toBe(true);
  expect(top(app, "Chats")).toBeGreaterThanOrEqual(0);
  expect(top(app, "Chats")).toBeLessThan(top(app, "Working"));
  expect(app.shows("label:Archived 1")).toBe(true);
});

test("the headings say the same in Chinese", async () => {
  const app = await sidebar({}, { locale: "zh-CN" });
  expect(app.shows("label:等你回答 2")).toBe(false);
  expect(app.shows("label:工作中 2")).toBe(true);
  expect(app.shows("label:其他 3")).toBe(false);
  expect(app.shows("label:已归档 1")).toBe(true);
  await app.press("label:已归档 1");
  expect(app.shows("label:恢复聊天")).toBe(true);
  await app.press("label:恢复聊天");
  await app.waitFor("text:已恢复「Gone」");
  await app.waitUntil(() => reads(app, ["Docs", "Gone"]));
});

test("a group chat is on its own tab, not in the chat list", async () => {
  const app = await sidebar();
  expect(app.shows("label:Standup")).toBe(false);
  expect(app.shows("label:Asking")).toBe(true);
  await app.press("label:Group chats");
  expect(app.shows("label:Standup")).toBe(true);
  expect(app.shows("label:Asking")).toBe(false);
  expect(app.shows("label:Sketch")).toBe(false);
  await app.press("label:Chats");
  expect(app.shows("label:Standup")).toBe(false);
  expect(app.shows("label:Asking")).toBe(true);
});
