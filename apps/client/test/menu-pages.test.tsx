import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/menu-pages.tsx";
// The phone layout's sheet on the web; a tablet's popup on a touch platform (where the app
// draws it); a desktop's, where NSH's `Menu` draws it (as it does a tablet's on the web).
const layouts = [
  ["phone", 390, "web", false],
  ["tablet", 1024, "ios", false],
  ["desktop", 1440, "linux", true],
] as const;

for (const [layout, width, platform, native] of layouts) {
  test(`${layout}: a submenu's row reads as the answer, and opens its page in place`, async () => {
    const app = await open(fixture, {
      width,
      height: 800,
      locale: "en-US",
      platform,
    });
    await app.waitFor("label:Views");
    await app.press("label:Views");
    await app.waitFor("label:Rename");
    // At the root: the row says what is chosen; the page's rows are not on screen.
    expect(app.shows("label:Sort")).toBe(true);
    expect(app.texts()).toContain("Newest");
    expect(app.shows("label:Oldest")).toBe(false);
    expect(app.shows("id:menu-back")).toBe(false);

    await app.press("label:Sort");
    await app.waitFor("label:Oldest");
    if (!native) {
      // The page replaced the root's rows, under a back header that names it.
      expect(app.shows("label:Rename")).toBe(false);
      expect(app.shows("id:menu-back")).toBe(true);
      expect(app.shows("label:Back")).toBe(true);
      // A checked row is a check, not a fill: the fill is the pointer's claim on a row.
      expect(app.viewStyle("label:Newest")?.backgroundColor).toBeUndefined();
      // Back returns to the root, the menu still open.
      await app.press("label:Back");
      await app.waitFor("label:Rename");
      expect(app.shows("label:Oldest")).toBe(false);
      expect(app.shows("id:menu-back")).toBe(false);
      await app.press("label:Sort");
      await app.waitFor("label:Oldest");
    }
    // Choosing in the page closes the menu; the root's row then reads as the new answer.
    await app.press("label:Oldest");
    await app.waitFor("text:Chose Oldest");
    await app.waitUntil(() => !app.shows("label:Oldest"));
    await app.press("label:Views");
    await app.waitFor("label:Sort");
    expect(app.texts()).toContain("Oldest");
    expect(app.shows("label:Rename")).toBe(true);
    if (!native) {
      await app.press("label:Scope");
      await app.waitFor("label:Mine");
      expect(app.texts()).toContain("Scope");
      expect(app.shows("label:Oldest")).toBe(false);
      await app.press("label:Mine");
      await app.waitFor("text:Chose Mine");
    }
  });
}
