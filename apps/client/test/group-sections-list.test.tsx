import { opacity } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { type App, expect, open, test } from "nsh/test";

// The project tree and its folded summaries, the archived section, and
// archiving from the menu (at once with a toast to take it back, or asked about first while a
// reply runs).

const fixture = "./fixtures/group-sections-list.tsx";
/** How the device keeps which sections are folded. */
const foldKey = "yuki.groups-folded.v1";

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
  await app.waitFor("label:Asking");
  return app;
}

/** Whether the list reads down the screen in this order. */
function reads(app: App, names: string[]): boolean {
  const at = names.map((name) => app.texts().indexOf(name));
  if (at.some((place) => place < 0)) {
    return false;
  }
  return at.every(
    (place, index) => index === 0 || place > expectPresent(at[index - 1]),
  );
}

/** Where a text stands down the screen, -1 when it is not there. A caption is drawn in caps. */
const top = (app: App, text: string) => {
  const box = app.layout(`text:${text}`);
  return box ? box.y : -1;
};

test("running chats keep their positions under their primary projects", async () => {
  const app = await sidebar();
  expect(app.shows("label:Working 2")).toBe(false);
  expect(app.count("text:Running")).toBe(2);
  expect(
    reads(app, [
      "site",
      "Sketch",
      "Asking",
      "Checking",
      "Busy",
      "Pricing page",
      "Docs",
      "api",
      "Launch",
    ]),
  ).toBe(true);
  expect(app.count("label:Launch")).toBe(1);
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
  expect(JSON.parse(expectPresent(app.storage()[foldKey]))).toEqual({
    archived: false,
  });
  const again = await sidebar({
    [foldKey]: JSON.stringify({ archived: false }),
  });
  await again.waitFor("text:Gone");
  expect(again.shows("label:Restore chat")).toBe(true);
});

test("folders remember folds, summarize unread and running chats, and reveal a selected chat", async () => {
  const app = await sidebar({ selected: "busy", unread: "sketch,busy" });
  // The arrow alone folds a project; its name is a title, pressed for nothing.
  await app.press("label:Fold site");
  expect(app.shows("label:Sketch")).toBe(false);
  expect(app.shows("label:Busy")).toBe(false);
  expect(app.shows("label:Launch")).toBe(true);
  expect(app.shows("text:2 running")).toBe(true);
  expect(app.shows("label:site >> text:4")).toBe(true);
  const key = "yuki.sidebar.folded-projects.v1";
  expect(JSON.parse(expectPresent(app.storage()[key]))).toEqual(["p-site"]);
  const again = await open(fixture, {
    platform: "linux",
    locale: "en-US",
    width: 1024,
    height: 700,
    storage: { [key]: expectPresent(app.storage()[key]) },
  });
  await again.waitFor("label:Launch");
  await again.waitUntil(() => !again.shows("label:Busy"));
  const selected = await sidebar({
    [key]: expectPresent(app.storage()[key]),
    selected: "busy",
  });
  await selected.waitUntil(() => selected.storage()[key] === "[]");
  expect(selected.shows("label:Busy")).toBe(true);
});

test("recent follows task starts across projects and within a project", async () => {
  const app = await sidebar({ runs: "yes" });
  expect(reads(app, ["api", "Launch", "site", "Docs", "Sketch"])).toBe(true);
  expect(app.count("text:Running")).toBe(3);
  await app.press("label:Sort chats");
  await app.press("label:A to Z");
  expect(reads(app, ["api", "Launch", "site", "Asking", "Docs"])).toBe(true);
});

test("drag saves manual order and recent can override it without losing it", async () => {
  const app = await sidebar();
  expect(reads(app, ["site", "api"])).toBe(true);
  await app.drag("label:api", { y: -300 });
  expect(reads(app, ["api", "Launch", "site", "Sketch", "Docs"])).toBe(true);
  const key = "yuki.sidebar.project-order.v1";
  expect(JSON.parse(expectPresent(app.storage()[key]))).toEqual([
    "p-api",
    "p-site",
  ]);
  expect(app.storage()["yuki.groups-sort.v1"]).toBe("manual");
  const again = await sidebar(app.storage());
  await again.waitUntil(() => reads(again, ["api", "site"]));
  await again.press("label:Sort chats");
  await again.press("label:Recent");
  expect(reads(again, ["site", "api"])).toBe(true);
  await again.press("label:Sort chats");
  await again.press("label:Manual");
  expect(reads(again, ["api", "site"])).toBe(true);
  await again.press("label:Collapse all projects");
  expect(again.shows("label:Launch")).toBe(false);
  expect(again.shows("label:Sketch")).toBe(false);
  await again.press("label:Expand all projects");
  expect(again.shows("label:Launch")).toBe(true);
});

test("a group is restored from the archived heading and goes back into the list", async () => {
  const app = await sidebar();
  await app.press("label:Archived 1");
  await app.press("label:Restore chat");
  // Gone said its last word before the others, so it reads last of them.
  await app.waitUntil(() =>
    reads(app, ["Pricing page", "Docs", "Gone", "Launch"]),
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
  await expectPresent(app.clock).runFor(3000);
  await app.press("id:toast >> label:Undo");
  expect(app.shows("id:toast")).toBe(false);
  await app.waitUntil(() => reads(app, ["Pricing page", "Docs", "Launch"]));
  expect(app.shows("label:Other 3")).toBe(false);
  expect(app.shows("label:Archived 1")).toBe(true);
  // After the five seconds the toast is gone, and the group stays archived.
  await app.rightClick("label:Docs");
  await app.press("label:Archive");
  await app.waitUntil(() => !app.shows("label:Docs"));
  await expectPresent(app.clock).runFor(6000);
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
  expect(phone.storage()["yuki.groups-order.v1"]).toBeUndefined();
});

test("manual drag is constrained to one project and includes running chats", async () => {
  const app = await sidebar();
  await app.press("label:Sort chats");
  await app.press("label:Manual");
  await app.dragAndHold("label:Asking", { y: 40 });
  expect(
    Math.abs((app.viewStyle("label:Asking")?.opacity ?? 1) - opacity.muted),
  ).toBeLessThan(0.01);
  await app.drop();
  expect(reads(app, ["Sketch", "Checking", "Asking", "Busy"])).toBe(true);
  await app.drag("label:Busy", { y: -200 });
  expect(
    reads(app, ["Launch", "site", "Busy", "Sketch", "Checking", "Asking"]),
  ).toBe(true);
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
  // One list under the page's own heading; the chat-or-group tabs are gone.
  expect(top(app, "Chat")).toBeGreaterThanOrEqual(0);
  expect(top(app, "Chat")).toBeLessThan(top(app, "Working"));
  expect(app.shows("label:Groups")).toBe(false);
  expect(app.shows("label:Chats")).toBe(false);
  expect(app.shows("label:Archived 1")).toBe(true);
});

test("the headings say the same in Chinese", async () => {
  const app = await sidebar({}, { locale: "zh-CN" });
  expect(app.shows("label:等你回答 2")).toBe(false);
  expect(app.count("text:运行中")).toBe(2);
  expect(app.shows("label:其他 3")).toBe(false);
  expect(app.shows("label:已归档 1")).toBe(true);
  await app.press("label:已归档 1");
  expect(app.shows("label:恢复聊天")).toBe(true);
  await app.press("label:恢复聊天");
  await app.waitFor("text:已恢复「Gone」");
  await app.waitUntil(() => reads(app, ["Docs", "Gone"]));
});

test("a chat of one and a chat of several read in one list: there is no chat-or-group tab", async () => {
  const app = await sidebar();
  // Standup has two agents, Asking one: both are in the list, under no tab of their own.
  expect(app.shows("label:Standup")).toBe(true);
  expect(app.shows("label:Asking")).toBe(true);
  expect(app.shows("label:Groups")).toBe(false);
  expect(app.shows("label:Chats")).toBe(false);
  expect(app.shows("label:Group chats")).toBe(false);
  expect(
    app.texts().some((text) => /pick members|group chat/iu.test(text ?? "")),
  ).toBe(false);
});

test("creating from a project's row makes a topic of it at once, with no menu to pick members", async () => {
  const app = await sidebar();
  // The "+" beside a project is a topic of that project; nothing opens to ask who is in it.
  await app.press("label:New topic in api");
  await app.waitUntil(() => app.storage().created === "topic:p-api");
  expect(app.shows("label:New group chat")).toBe(false);
  expect(app.shows("label:New direct chat")).toBe(false);
  await expectPresent(app.clock).runFor(500);
  await app.press("label:New topic in site");
  await app.waitUntil(() => app.storage().created === "topic:p-site");
});

test("agent home free chats stay in the Free chats popover instead of the project list", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1024,
    height: 800,
    locale: "en-US",
    storage: { homes: "yes", layout: "tablet" },
  });
  await app.waitFor("label:Standup");
  expect(reads(app, ["site", "api"])).toBe(true);
  expect(app.shows("label:Notes")).toBe(false);
  expect(app.shows("label:Scratch")).toBe(false);
  expect(app.count("label:Free chats")).toBe(1);
  expect(app.shows("text:private directory")).toBe(false);
  await app.press("label:Free chats");
  await app.waitFor("id:free-chats-popover");
  expect(reads(app, ["Notes", "Scratch"])).toBe(true);
  await app.press("label:New chat");
  await app.waitUntil(() => app.storage().created === "topic:");
  await app.waitUntil(() => !app.shows("id:free-chats-popover"));
  expect(app.shows("label:Standup")).toBe(true);
});

test("archived free chats leave the Free chats popover and restore back into it", async () => {
  const app = await sidebar({ homes: "yes" });
  expect(app.shows("label:Notes")).toBe(false);
  await app.press("label:Free chats");
  await app.waitFor("label:Notes");
  await app.rightClick("label:Notes");
  await app.press("label:Archive");
  await app.waitFor("label:Archived 2");
  expect(app.shows("label:Notes")).toBe(false);
  await app.press("label:Archived 2");
  expect(top(app, "Notes")).toBeGreaterThan(top(app, "Archived"));
  await app.press("label:Restore chat >> nth=0");
  await app.waitFor("text:Restored “Notes”");
  expect(app.shows("label:Notes")).toBe(false);
  await app.press("label:Free chats");
  await app.waitFor("label:Notes");
  expect(app.count("label:Notes")).toBe(1);
  expect(reads(app, ["Notes", "Scratch"])).toBe(true);
});

test("the Free chats button shows running ring when busy and prioritizes unread count", async () => {
  const busy = await sidebar({ homes: "running" });
  expect(busy.shows("id:free-chats-running")).toBe(true);
  expect(busy.shows("id:free-chats-unread")).toBe(false);
  await busy.dispose();

  const unreadAndBusy = await sidebar({
    homes: "running",
    unread: "chat-home-0",
  });
  expect(unreadAndBusy.shows("id:free-chats-unread >> text:2")).toBe(true);
  expect(unreadAndBusy.shows("id:free-chats-running")).toBe(false);
  await unreadAndBusy.dispose();
});
