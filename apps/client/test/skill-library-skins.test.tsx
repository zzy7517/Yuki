import { expect, open, test } from "nsh/test";
import { testThemes, themeStorage } from "./theme-storage";
import { addedTexts, saidInDialog } from "./dialog-said";

// A skin changes how the Skills pane looks, never what it says (docs/DESIGN.md §3): every
// theme lists the same unified skills (catalog + native) in the single master list with inline
// runtime chips, opens the same inline detail pane with placement choices and agent switches, and
// opens the two add dialogs with the same content.

const fixture = "./fixtures/skill-library.tsx";

test("both themes show the same skills, details and add dialogs", async () => {
  const lists: Record<string, string[]> = {};
  const details: Record<string, string[]> = {};
  const nativeDetails: Record<string, string[]> = {};
  const adders: Record<string, string[]> = {};
  const chips: Record<string, unknown[]> = {};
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

    // Select a native-only skill in the same unified list and verify its chips and detail.
    await app.press("id:skill-row-native:lint");
    await app.waitFor("text:Shared folder");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("# Lint")),
    );
    nativeDetails[skin] = app.texts().slice(2);
    chips[skin] = [
      app.accessibility("id:skill-row-s-notes")?.name,
      app.accessibility("id:skill-row-s-deploy")?.name,
      app.accessibility("id:skill-row-native:lint")?.name,
      app.accessibility("id:skill-row-chip-native:lint-ada"),
      app.accessibility("id:skill-row-chip-native:lint-bob"),
      app.enabled("id:skill-row-chip-native:lint-ada"),
      app.enabled("id:skill-row-chip-native:lint-bob"),
    ];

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
    expect(nativeDetails[skin]).toEqual(nativeDetails[first]);
    expect(adders[skin]).toEqual(adders[first]);
    expect(chips[skin]).toEqual(chips[first]);
  }
});
