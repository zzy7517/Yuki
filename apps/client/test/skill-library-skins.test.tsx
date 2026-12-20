import { expect, open, test } from "nsh/test";
import { testThemes, themeStorage } from "./theme-storage";
import { addedTexts, saidInDialog } from "./dialog-said";

// A skin changes how the Skills pane looks, never what it says (docs/DESIGN.md §3): every
// theme lists the same skills in the master list, opens the same inline detail pane with
// placement choices and agent switches, opens the same Bring in picker, and opens the two add
// dialogs with the same content.

const fixture = "./fixtures/skill-library.tsx";

test("both themes show the same skills, details and add dialogs", async () => {
  const lists: Record<string, string[]> = {};
  const details: Record<string, string[]> = {};
  const adders: Record<string, string[]> = {};
  const pickers: Record<string, unknown[]> = {};
  for (const skin of testThemes) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 900,
      locale: "en-US",
      storage: themeStorage(skin),
    });
    await app.waitFor("label:Add skill");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("# Release notes")),
    );
    lists[skin] = app.texts().slice(2);

    // Switch to `deploy` in the master list; detail updates inline without stacking a dialog.
    await app.press("id:skill-row-s-deploy");
    await app.waitFor("text:Changed here");
    expect(app.count("role:dialog")).toBe(0);
    expect(app.count("label:Use the library's")).toBe(2);
    expect(app.enabled("label:Keep what's there")).toBe(true);
    expect(app.enabled("id:skill-chip-s-deploy-ada")).toBe(true);
    expect(app.enabled("id:skill-chip-s-deploy-rex")).toBe(false);
    details[skin] = app.texts().slice(2);

    // Who already reads what the agents have of their own, and the picker "Bring in" opens.
    await app.waitFor("label:Bring in");
    pickers[skin] = [
      app.accessibility("id:skill-row-s-notes")?.name,
      app.accessibility("id:skill-row-s-deploy")?.name,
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
  const first = testThemes[0];
  for (const skin of testThemes) {
    expect(lists[skin]).toEqual(lists[first]);
    expect(details[skin]).toEqual(details[first]);
    expect(adders[skin]).toEqual(adders[first]);
    expect(pickers[skin]).toEqual(pickers[first]);
  }
});
