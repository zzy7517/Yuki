import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { classic } from "../src/components/window-style";

// Skins only change how the list looks, never what it lists, how it groups, or what order it
// reads in (docs/DESIGN.md §3). Every built-in skin in `paletteIds` is exercised here so adding
// another skin automatically checks this invariant.

const fixture = "./fixtures/group-sections-list.tsx";

const liveChats = [
  "Sketch",
  "Busy",
  "Asking",
  "Checking",
  "Launch",
  "Pricing page",
  "Docs",
];
const liveGroupChats = ["Standup"];
const forbiddenProjectText = [
  "~/workspace/site",
  "~/workspace/api",
  "/workspace/site",
  "/workspace/api",
  "site",
  "api",
];

function renderedOrder(texts: string[], names: readonly string[]): string[] {
  return texts.filter((value) => names.includes(value));
}

function assertNoProjectLabels(texts: string[]) {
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
  test(`all built-in skins show the same flat chat list without project paths or names (${layout} ${width}px)`, async () => {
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
      await app.press("label:Chats");
      await app.waitFor("label:Asking");

      // Classic skins keep their explorer status bar; modern skins do not draw it.
      expect(app.shows("id:explorer-status")).toBe(classic(skin));

      // Each unarchived chat appears exactly once (including multi-project "Launch").
      for (const name of liveChats) {
        expect(app.count(`label:${name}`)).toBe(1);
      }

      const texts = app.texts();
      assertNoProjectLabels(texts);
      orders[skin] = renderedOrder(texts, liveChats);
      expect(orders[skin]).toEqual(liveChats);

      // Group chats tab follows the same rule: conversation name only, no project folders.
      await app.press("label:Group chats");
      await app.waitFor("label:Standup");
      for (const name of liveGroupChats) {
        expect(app.count(`label:${name}`)).toBe(1);
      }
      const groupTexts = app.texts();
      assertNoProjectLabels(groupTexts);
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

    // Manual drag works across projects: "Launch" (primary project p-api) moves up past
    // "Checking" and "Asking" (both p-site), which project folders used to keep apart.
    await app.press("label:Sort chats");
    await app.press("label:Manual");
    await app.drag("label:Launch", { y: -80 });
    expect(renderedOrder(app.texts(), liveChats)).toEqual([
      "Sketch",
      "Busy",
      "Launch",
      "Asking",
      "Checking",
      "Pricing page",
      "Docs",
    ]);

    // A-Z sort reorders the entire untitled list without splitting by project.
    await app.press("label:Sort chats");
    await app.press("label:A to Z");
    expect(renderedOrder(app.texts(), liveChats)).toEqual([
      "Sketch",
      "Busy",
      "Asking",
      "Checking",
      "Docs",
      "Launch",
      "Pricing page",
    ]);

    // Working and Archived sections still fold/expand and keep their counts.
    expect(app.shows("label:Working 2")).toBe(true);
    await app.press("label:Working 2");
    expect(app.shows("label:Sketch")).toBe(false);
    expect(app.shows("label:Busy")).toBe(false);
    await app.press("label:Working 2");
    expect(app.shows("label:Sketch")).toBe(true);

    expect(app.shows("label:Archived 1")).toBe(true);
    expect(app.shows("text:Gone")).toBe(false);
    await app.press("label:Archived 1");
    expect(app.shows("text:Gone")).toBe(true);
    expect(app.shows("label:Restore chat")).toBe(true);

    app.dispose();
  }
});
