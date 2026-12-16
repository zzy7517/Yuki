import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { classic } from "../src/components/window-style";

// Skins only change how the list looks, never what it lists, how it groups, or what order it
// reads in (docs/DESIGN.md §3). Every built-in skin in `paletteIds` is exercised here so adding
// another skin automatically checks this invariant.

const fixture = "./fixtures/group-sections-list.tsx";

const liveChats = [
  "Launch",
  "Sketch",
  "Asking",
  "Checking",
  "Busy",
  "Pricing page",
  "Docs",
];
const liveGroupChats = ["Standup"];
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
    const groupOrders: Record<string, string[]> = {};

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
      await app.waitFor("label:Chats");
      expect(app.shows("label:Standup")).toBe(true);
      expect(app.shows("label:site")).toBe(true);
      expect(app.shows("label:api")).toBe(true);
      await app.press("label:Chats");
      await app.waitFor("label:Asking");

      // Classic skins keep their explorer status bar; modern skins do not draw it.
      expect(app.shows("id:explorer-status")).toBe(classic(skin));

      // Each unarchived chat appears exactly once (including multi-project "Launch").
      for (const name of liveChats) {
        expect(app.count(`label:${name}`)).toBe(1);
      }

      const texts = app.texts();
      assertNoProjectPaths(texts);
      orders[skin] = renderedOrder(texts, liveChats);
      expect(orders[skin]).toEqual(liveChats);

      // Filtering removes folders with no matches.
      await app.press("label:Groups");
      expect(app.shows("label:api")).toBe(false);
      await app.waitFor("label:Standup");
      for (const name of liveGroupChats) {
        expect(app.count(`label:${name}`)).toBe(1);
      }
      const groupTexts = app.texts();
      assertNoProjectPaths(groupTexts);
      groupOrders[skin] = renderedOrder(groupTexts, liveGroupChats);
      expect(groupOrders[skin]).toEqual(liveGroupChats);

      app.dispose();
    }

    const baseline = orders[paletteIds[0]]!;
    const groupBaseline = groupOrders[paletteIds[0]]!;
    for (const skin of paletteIds) {
      expect(orders[skin]).toEqual(baseline);
      expect(groupOrders[skin]).toEqual(groupBaseline);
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
    await app.waitFor("label:Chats");
    await app.press("label:Chats");
    await app.waitFor("label:Asking");

    await app.press("label:Sort chats");
    await app.press("label:Manual");
    await app.drag("label:Asking", { y: 50 });
    expect(renderedOrder(app.texts(), liveChats)).toEqual([
      "Launch",
      "Sketch",
      "Checking",
      "Asking",
      "Busy",
      "Pricing page",
      "Docs",
    ]);

    await app.press("label:Sort chats");
    await app.press("label:A to Z");
    expect(renderedOrder(app.texts(), liveChats)).toEqual([
      "Launch",
      "Asking",
      "Busy",
      "Checking",
      "Docs",
      "Pricing page",
      "Sketch",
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
