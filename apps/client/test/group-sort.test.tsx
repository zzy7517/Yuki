import { storedJson } from "./fixture-values";
import { parseJson } from "@yuki/json";
import { opacity, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { type App, expect, open, test } from "nsh/test";

// The sidebar's groups in the three orders raft gave its channels: manual (dragged into place),
// recent (the last word first) and A to Z. Which one the list reads is kept on the device, so each
// test chooses the order it reads rather than trusting the last test's.

const desktop = "./fixtures/group-sort.tsx";
const phone = "./fixtures/group-sort-phone.tsx";

/** How the device keeps the mode, and the arrangement manual mode keeps. */
const modeKey = "yuki.groups-sort.v1";
const orderKey = "yuki.groups-order.v1";

async function sidebar(storage: Record<string, string> = {}) {
  const app = await open(desktop, {
    platform: "linux",
    width: 1024,
    height: 700,
    locale: "en-US",
    storage,
  });
  await app.waitFor("label:Launch");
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

async function sortBy(app: App, order: string) {
  await app.press("label:Sort chats");
  await app.press(`label:${order}`);
}

test("the groups read newest first, by name, and as they were dragged", async () => {
  const app = await sidebar();
  await sortBy(app, "Recent");
  expect(reads(app, ["Launch", "Pricing page", "Docs"])).toBe(true);

  await sortBy(app, "A to Z");
  expect(reads(app, ["Docs", "Launch", "Pricing page"])).toBe(true);

  // Manual keeps no arrangement until one is dragged, so it reads as the list did.
  await sortBy(app, "Manual");
  expect(reads(app, ["Launch", "Pricing page", "Docs"])).toBe(true);
  // Held, the row dims; dropped past the one below it, it takes that place, and the list stays
  // that way.
  await app.dragAndHold("label:Launch", { y: 40 });
  expect(
    Math.abs((app.viewStyle("label:Launch")?.opacity ?? 1) - opacity.muted),
  ).toBeLessThan(0.01);
  await app.drop();
  expect(reads(app, ["Pricing page", "Launch", "Docs"])).toBe(true);
  await app.press("label:Pricing page");
  expect(reads(app, ["Pricing page", "Launch", "Docs"])).toBe(true);
});

test("a sorted list takes no drag: only the manual one does", async () => {
  const app = await sidebar();
  await sortBy(app, "A to Z");
  // A sorted list would read the same whatever a drop kept, so the order says nothing. What a
  // drag leaves does: the row does not dim while it is held, and no arrangement is kept.
  await app.dragAndHold("label:Launch", { y: 40 });
  expect(app.viewStyle("label:Launch")?.opacity ?? 1).toBe(1);
  await app.drop();
  expect(reads(app, ["Docs", "Launch", "Pricing page"])).toBe(true);
  expect(app.storage()[orderKey]).toBeUndefined();
});

test("the mode and the arrangement are kept on the device, and come back", async () => {
  const app = await sidebar();
  await sortBy(app, "Manual");
  await app.drag("label:Launch", { y: 40 });
  const kept = app.storage();
  expect(kept[modeKey]).toBe("manual");
  const order = parseJson(expectPresent(kept[orderKey]));
  expect(order).toEqual(["pricing", "launch", "docs"]);

  // Storage answers after the first frame: the list reads as it was arranged once it has.
  const again = await sidebar(kept);
  await again.waitUntil(() => reads(again, ["Pricing page", "Launch", "Docs"]));

  const byName = await sidebar({ [modeKey]: "az" });
  await byName.waitUntil(() =>
    reads(byName, ["Docs", "Launch", "Pricing page"]),
  );

  // What is not a mode, or not an arrangement, is ignored.
  const odd = await sidebar({ [modeKey]: "bogus", [orderKey]: "{not json" });
  expect(reads(odd, ["Launch", "Pricing page", "Docs"])).toBe(true);
});

test("a group that is away keeps its place in the arrangement", async () => {
  const app = await sidebar();
  await sortBy(app, "Manual");
  await app.drag("label:Launch", { y: 40 });
  expect(reads(app, ["Pricing page", "Launch", "Docs"])).toBe(true);
  // Archived at once: no dialog asks, a toast can take it back.
  await app.rightClick("label:Pricing page");
  await app.press("label:Archive");
  expect(app.shows("label:Pricing page")).toBe(false);
  // Rearranged meanwhile: Docs above Launch. Pricing page is still first in what is kept, so it
  // is first again when it comes back.
  await app.drag("label:Docs", { y: -80 });
  expect(reads(app, ["Docs", "Launch"])).toBe(true);
  expect(storedJson(app, orderKey)).toEqual(["pricing", "docs", "launch"]);
  // Taken back from the toast, it is first again, where the arrangement kept it.
  await app.press("id:toast >> label:Undo");
  await app.waitUntil(() => reads(app, ["Pricing page", "Docs", "Launch"]));
  expect(storedJson(app, orderKey)).toEqual(["pricing", "docs", "launch"]);
});

test("on a phone the sort control stands at the right of the heading, and opens a sheet", async () => {
  const app = await open(phone, { locale: "en-US" });
  await app.waitFor("label:Launch");
  // The heading is as wide as the list. The row of chat-or-group tabs that once stood over the
  // list is gone with them, so the control is a button of the page's heading: a `space[24]`
  // square on the title's line, after the title and before the new-chat button, which ends
  // `space[4]` short of the heading's edge.
  const list = expectPresent(app.layout("label:Launch"));
  const title = expectPresent(app.layout("text:Chat"));
  const create = expectPresent(app.layout("label:New chat"));
  const control = expectPresent(app.layout("label:Sort chats"));
  expect(title).not.toBeNull();
  expect(create).not.toBeNull();
  expect(control.width).toBe(space[24]);
  expect(
    Math.abs(create.x + create.width + space[4] - (list.x + list.width)),
  ).toBeLessThanOrEqual(1);
  expect(control.x).toBeGreaterThanOrEqual(title.x + title.width);
  expect(control.x + control.width).toBeLessThanOrEqual(create.x);
  expect(control.y).toBeGreaterThanOrEqual(create.y);
  expect(control.y + control.height).toBeLessThanOrEqual(
    create.y + create.height,
  );
  expect(app.shows("label:Chats")).toBe(false);
  expect(app.shows("label:Groups")).toBe(false);

  await app.press("label:Sort chats");
  expect(app.shows("text:Sort chats")).toBe(true);
  await app.press("label:Manual");
  expect(app.storage()[modeKey]).toBe("manual");
  // A finger drags nothing: it scrolls, or holds a row for its menu.
  await app.drag("label:Launch", { y: 40 });
  expect(reads(app, ["Launch", "Pricing page", "Docs"])).toBe(true);
  expect(app.storage()[orderKey]).toBeUndefined();
});
