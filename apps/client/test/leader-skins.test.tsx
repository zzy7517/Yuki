import { expect, open, test } from "nsh/test";
import { testThemes, themeStorage } from "./theme-storage";

// The new version's host (`fixtures/leader-workspace.tsx`) under both themes and at each
// width: the project tree (a project's name is a title, with the fold's arrow, "+" and "…" of
// its own, and its chats under it — the historical main chat among them, named by who answered
// it), the chat page of a project's chat, and the sidebar folded to its rail. Skins only change
// how that looks, never what is listed or where it leads (docs/DESIGN.md §3).

const fixture = "./fixtures/leader-workspace.tsx";
const side = "id:desktop-sidebar >> ";
type Layout = "desktop" | "tablet";
type Opened = Awaited<ReturnType<typeof open>>;
const openOn = (
  skin: string,
  layout: Layout,
  width: number,
  address = "?conversation=topic-site",
) =>
  open(fixture, {
    platform: "web",
    width,
    height: 900,
    locale: "en-US",
    storage: { layout, ...themeStorage(skin) },
    urlScheme: `yuki://fixture/leader/${address}`,
  });
/** Fails naming the skin and the row, where a row is missing (or still listed). */
function row(app: Opened, selector: string, skin: string, there: boolean) {
  if (app.shows(selector) !== there)
    throw new Error(
      `${skin}: ${selector} is ${there ? "missing" : "still listed"}`,
    );
}

/** The tree's rows on the new version's host, wherever the layout and the skin draw them. */
async function assertTree(
  app: Opened,
  skin: string,
  at: (selector: string) => string,
  panelOpen = true,
) {
  // The topic's page is open: its last reply is on screen.
  await app.waitFor("text:Working on it.");
  // The project's folder, and under it its chats — the historical main chat among them, named
  // by who answered it — then the other projects' folders. A project with no chat keeps a row
  // of its own, and one whose only chat is put away is a row still.
  for (const name of [
    "site",
    "Ada",
    "Pricing page",
    "api",
    "bare",
    "duo",
    "legacy",
    "loose",
    "gone",
  ])
    row(app, at(`label:${name}`), skin, true);
  row(app, at("label:site main"), skin, false);
  // The open topic's own row is selected; the folder's heading is a title, no chat of its own.
  expect(app.accessibility(at("label:Pricing page"))?.selected).toBe(true);
  expect(app.accessibility(at("label:site"))?.selected).toBe(false);
  expect(app.accessibility(at("label:site"))?.role).not.toBe("button");
  // The fold's arrow, "+" and "…" are each their own target.
  expect(app.accessibility(at("label:Fold site"))?.expanded).toBe(true);
  row(app, at("label:New topic in site"), skin, true);
  expect(app.accessibility(at("label:Project actions >> nth=0"))?.role).toBe(
    "button",
  );
  // The page: an old topic with no agent bound to it is read-only now; the panel, where it
  // stands open.
  expect(
    app.shows(
      "text:This conversation is read-only. Open the project or choose an agent to continue.",
    ),
  ).toBe(true);
  if (panelOpen) {
    expect(app.accessibility("label:Hide panel")?.expanded).toBe(true);
    expect(app.shows("text:Nothing is waiting for you")).toBe(true);
  }
}

for (const [layout, width] of [
  ["desktop", 1440],
  ["tablet", 1024],
] as const)
  for (const skin of testThemes) {
    const inSidebar = layout === "desktop";
    test(`${skin}: the project tree and the chat page read the same (${layout} ${width}px)`, async () => {
      const app = await openOn(skin, layout, width);
      // The page's header is titled as the open topic is: its row is the first of that name.
      const at = (selector: string) =>
        `${inSidebar ? side : ""}${selector}${
          selector === "label:Pricing page" ? " >> nth=0" : ""
        }`;
      await assertTree(app, skin, at, inSidebar);
      app.dispose();
    });
  }

test("on a phone every skin's list is folders with their chats under them, and the chat page is a chat's", async () => {
  for (const skin of testThemes) {
    const app = await open(fixture, {
      platform: "web",
      width: 390,
      height: 844,
      locale: "en-US",
      storage: themeStorage(skin),
    });
    await app.waitFor("label:site");
    // The project is a folder, folded by the arrow beside its name; a project with no chat,
    // and one whose only chat is put away, keep rows of their own — titles, not pages.
    for (const name of [
      "site",
      "duo",
      "legacy",
      "loose",
      "api",
      "bare",
      "gone",
      "Expand site",
    ])
      row(app, `label:${name}`, skin, true);
    row(app, "label:site main", skin, false);
    await app.press("label:Expand site");
    // The historical main chat is a row like any other, titled by who answered it.
    for (const name of ["Ada", "Pricing page", "New topic in site"])
      row(app, `label:${name}`, skin, true);
    await app.press("label:Ada");
    await app.waitFor("text:Looking at it now.");
    // The chat's page is a chat's page: it says who answers, and nobody is seated above it.
    row(app, "role:button[Agent: Ada]", skin, false);
    app.dispose();
  }
});

test("every skin's sidebar, folded to its rail, lists the projects' chats as rows of their own", async () => {
  for (const skin of testThemes) {
    const app = await openOn(skin, "desktop", 1440, "?conversation=main-site");
    await app.waitFor("text:Looking at it now.");
    await app.press("label:Collapse sidebar");
    const siteMain = `${side}label:site main`;
    await app.waitUntil(() => app.accessibility(siteMain)?.selected === true);
    // The chats of the projects, each a row of its own under its own name, as a free chat's
    // row is; a project with no chat keeps a row of its own name in the rail. Free chats sit
    // behind the single Free chats button instead of inline rows.
    for (const name of [
      "Pricing page",
      "On B only",
      "Loose thread",
      "Free chats",
      "api",
      "bare",
    ])
      row(app, `${side}label:${name}`, skin, true);
    row(app, `${side}label:Ada free`, skin, false);
    row(app, `${side}label:Ada`, skin, false);
    // A chat's row's menu is the chat's own: the project's settings are not offered from it.
    await app.rightClick(siteMain);
    await app.waitFor("label:Clear context…");
    row(app, "label:Project settings…", skin, false);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("label:Clear context…"));
    app.dispose();
  }
});
