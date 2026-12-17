import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { classic } from "../src/components/window-style";

// Skins only change how the list looks, never what it lists, how it groups, or what order it
// reads in (docs/DESIGN.md §3). Every built-in skin in `paletteIds` is exercised here so adding
// another skin automatically checks this invariant. A chat of one and a chat of several read in
// that one list: the chat-or-group tabs that once split them are gone in every skin alike.

const fixture = "./fixtures/group-sections-list.tsx";

const liveChats = [
  "Sketch",
  "Asking",
  "Checking",
  "Busy",
  "Pricing page",
  "Docs",
  "Launch",
];
const liveGroupChats = ["Standup"];
/** One list reads them all: a chat of one and a chat of several, each in its place. */
const liveAll = [...liveChats.slice(0, 6), ...liveGroupChats, "Launch"];
const forbiddenProjectText = [
  "~/workspace/site",
  "~/workspace/api",
  "/workspace/site",
  "/workspace/api",
];

function renderedOrder(texts: string[], names: readonly string[]): string[] {
  return texts.filter((value) => names.includes(value));
}

function assertNoProjectPaths(texts: string[]) {
  for (const label of forbiddenProjectText) {
    expect(texts).not.toContain(label);
    for (const line of texts) {
      expect(line).not.toContain(label);
    }
  }
}

for (const [layout, width] of [
  ["desktop", 1280],
  ["tablet", 1024],
] as const) {
  test(`all built-in skins show the same project tree without directory paths (${layout} ${width}px)`, async () => {
    const orders: Record<string, string[]> = {};

    for (const skin of paletteIds) {
      const app = await open(fixture, {
        platform: "linux",
        width,
        height: 800,
        locale: "en-US",
        clock: {},
        storage: {
          layout,
          "eta.appearance.palette": skin,
        },
      });
      await app.waitFor("label:Standup");
      expect(app.shows("label:site")).toBe(true);
      expect(app.shows("label:api")).toBe(true);
      await app.waitFor("label:Asking");
      // One list: nothing to switch between a chat of one and a chat of several.
      expect(app.shows("label:All")).toBe(false);
      expect(app.shows("label:Chats")).toBe(false);
      expect(app.shows("label:Groups")).toBe(false);
      expect(app.shows("label:Group chats")).toBe(false);

      // Classic skins keep their explorer status bar; modern skins do not draw it.
      expect(app.shows("id:explorer-status")).toBe(classic(skin));

      // Each unarchived chat appears exactly once (including multi-project "Launch").
      for (const name of liveChats) {
        expect(app.count(`label:${name}`)).toBe(1);
      }

      for (const name of liveGroupChats) {
        expect(app.count(`label:${name}`)).toBe(1);
      }

      const texts = app.texts();
      assertNoProjectPaths(texts);
      orders[skin] = renderedOrder(texts, liveAll);
      expect(orders[skin]).toEqual(liveAll);

      app.dispose();
    }

    const baseline = orders[paletteIds[0]]!;
    for (const skin of paletteIds) {
      expect(orders[skin]).toEqual(baseline);
    }
  });
}

test("classic skins still support manual drag reordering, sorting, and section folding", async () => {
  for (const skin of paletteIds.filter((id) => classic(id))) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 800,
      locale: "en-US",
      clock: {},
      storage: {
        layout: "desktop",
        "eta.appearance.palette": skin,
      },
    });
    await app.waitFor("label:Asking");

    await app.press("label:Sort chats");
    await app.press("label:Manual");
    await app.drag("label:Asking", { y: 50 });
    // "Standup", a chat of several, keeps its place under the chats of one: one arrangement.
    expect(renderedOrder(app.texts(), liveAll)).toEqual([
      "Launch",
      "Sketch",
      "Checking",
      "Asking",
      "Busy",
      "Pricing page",
      "Docs",
      "Standup",
    ]);

    await app.press("label:Sort chats");
    await app.press("label:A to Z");
    // The chat of several sorts with the chats of one.
    expect(renderedOrder(app.texts(), liveAll)).toEqual([
      "Launch",
      "Asking",
      "Busy",
      "Checking",
      "Docs",
      "Pricing page",
      "Sketch",
      "Standup",
    ]);

    await app.press("label:site");
    expect(app.shows("label:Sketch")).toBe(false);
    expect(app.shows("label:Launch")).toBe(true);
    await app.press("label:site");
    expect(app.shows("label:Sketch")).toBe(true);

    expect(app.shows("label:Archived 1")).toBe(true);
    expect(app.shows("text:Gone")).toBe(false);
    await app.press("label:Archived 1");
    expect(app.shows("text:Gone")).toBe(true);
    expect(app.shows("label:Restore chat")).toBe(true);

    app.dispose();
  }
});
