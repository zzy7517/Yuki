import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { addedTexts, saidInDialog } from "./dialog-said";

// A skin changes how the Skills pane looks, never what it says (docs/DESIGN.md §3): every
// built-in skin lists the same skills with the same marks, opens a skill's dialog with the
// same words and the same choices to press, shows the same under the pointer, says who
// already reads what the agents have of their own, opens the same picker, and opens the two
// dialogs that add with the same in them. Every skin in `paletteIds` is exercised, so
// another one is checked the day it is added.

const fixture = "./fixtures/skill-library.tsx";

test("every built-in skin lists the same skills, says the same of one that is opened, and the same of the two that add", async () => {
  const lists: Record<string, string[]> = {};
  const dialogs: Record<string, string[]> = {};
  const hovered: Record<string, unknown> = {};
  const adders: Record<string, string[]> = {};
  const pickers: Record<string, unknown[]> = {};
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
    // The agents are ticked in the dialog, and on the row behind it too: the dialog's are the
    // ones asked for.
    expect(app.enabled("role:dialog >> label:Ada")).toBe(true);
    expect(app.enabled("role:dialog >> label:Rex")).toBe(false);
    await app.press("label:Close");
    await app.waitUntil(() => app.count("role:dialog") === 0);
    // Under the pointer, a row offers the same two.
    await app.hover("label:deploy");
    await app.waitFor("id:skill-row-actions");
    hovered[skin] = app.accessibility("id:skill-row-actions");
    // Who already reads what the agents have of their own, and the picker "Bring in" opens:
    // the same rows, ticked the same, in every skin.
    pickers[skin] = [
      app.accessibility("role:text >> nth=0")?.label,
      app.accessibility("role:text >> nth=1")?.label ?? "",
    ];
    await app.press("label:Bring in >> nth=0");
    await app.waitFor("role:menu");
    const opened = app.texts();
    pickers[skin].push(
      ...opened.slice(opened.indexOf("Who gets it")),
      app.accessibility("role:menu >> label:Ada"),
      app.accessibility("role:menu >> label:Lin"),
      app.accessibility("role:menu >> label:Rex"),
      app.accessibility("role:menu >> label:Zoe"),
      app.layout("role:menu >> label:Bob")?.height,
    );
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("role:menu"));
    // The two dialogs that add. The pointer stays on the row, so the page behind is the same
    // one in each skin.
    const page = app.texts();
    await app.press("label:Add skill");
    await app.waitFor("label:Where to look");
    adders[skin] = [...addedTexts(app, page)];
    await app.press("label:Cancel");
    await app.waitUntil(() => app.count("role:dialog") === 0);
    await app.press("label:New skill");
    await app.waitFor("label:Make skill");
    adders[skin].push(...saidInDialog(app, page));
    app.dispose();
  }
  const first = paletteIds[0];
  for (const skin of paletteIds) {
    expect(lists[skin]).toEqual(lists[first]);
    expect(dialogs[skin]).toEqual(dialogs[first]);
    expect(hovered[skin]).toEqual(hovered[first]);
    expect(adders[skin]).toEqual(adders[first]);
    expect(pickers[skin]).toEqual(pickers[first]);
  }
});
