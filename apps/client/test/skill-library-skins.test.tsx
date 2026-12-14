import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";

// A skin changes how the Skills pane looks, never what it says (docs/DESIGN.md §3): every
// built-in skin lists the same skills with the same marks, and opens a skill's dialog with the
// same words and the same choices to press. Every skin in `paletteIds` is exercised, so another
// one is checked the day it is added.

const fixture = "./fixtures/skill-library.tsx";

test("every built-in skin lists the same skills, and says the same of one that is opened", async () => {
  const lists: Record<string, string[]> = {};
  const dialogs: Record<string, string[]> = {};
  for (const skin of paletteIds) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 900,
      locale: "en-US",
      storage: { "eta.appearance.palette": skin },
    });
    await app.waitFor("label:Add skill");
    lists[skin] = app.texts();
    await app.press("label:deploy");
    await app.waitFor("text:Where it is");
    // The dialog, after the pane's own header. Its title is drawn once in every skin: first,
    // in a classic window caption, or last, in the default header; it is left out of the
    // comparison, and counted.
    const texts = app.texts();
    const body = texts.slice(texts.lastIndexOf("Skills") + 1);
    expect(body.filter((text) => text === "deploy")).toHaveLength(1);
    dialogs[skin] = body.filter((text) => text !== "deploy");
    expect(app.accessibility("role:dialog")).toMatchObject({ name: "deploy" });
    // The choices are there to press in each skin, not only to read: the conflict's two, and
    // the one for what was kept in the project's folder.
    expect(app.count("label:Use the library's")).toBe(2);
    expect(app.enabled("label:Keep what's there")).toBe(true);
    expect(app.enabled("label:Ada")).toBe(true);
    expect(app.enabled("label:Rex")).toBe(false);
    app.dispose();
  }
  const first = paletteIds[0];
  for (const skin of paletteIds) {
    expect(lists[skin]).toEqual(lists[first]);
    expect(dialogs[skin]).toEqual(dialogs[first]);
  }
});
