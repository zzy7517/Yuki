import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { classic } from "../src/components/window-style";

// The Leader version's host (`fixtures/leader-workspace.tsx`) under every built-in skin and at
// each width: the project tree (a project's row is its main chat, with the fold's arrow, "+" and
// "…" of its own, and the other topics under it), a project with no chat yet as a row, the chat
// page's Leader seat, and the sidebar folded to its rail. Skins only change how that looks, never
// what is listed or where it leads (docs/DESIGN.md §3): the classic skins have rows of their own
// (`GroupRow`'s tree, the narrow tree that is a rail by default), so each is walked here.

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
    storage: { layout, "eta.appearance.palette": skin },
    urlScheme: `eta://fixture/leader/${address}`,
  });
/** Fails naming the skin and the row, where a row is missing (or still listed). */
function row(app: Opened, selector: string, skin: string, there: boolean) {
  if (app.shows(selector) !== there)
    throw new Error(
      `${skin}: ${selector} is ${there ? "missing" : "still listed"}`,
    );
}

/** The tree's rows on the Leader version's host, wherever the layout and the skin draw them. */
async function assertTree(
  app: Opened,
  skin: string,
  at: (selector: string) => string,
  narrowRail: boolean,
  panelOpen = true,
) {
  // The topic's page is open: its last reply is on screen.
  await app.waitFor("text:Working on it.");
  // The project's row, and under it the project's other topic and the next project's.
  for (const name of [
    "site",
    "Pricing page",
    "duo",
    "On B only",
    "api",
    "bare",
  ])
    row(app, at(`label:${name}`), skin, true);
  // The main chat is the project's row: it is not listed again under its own title.
  row(app, at("label:site main"), skin, false);
  // The open topic's own row is selected, not its project's.
  expect(app.accessibility(at("label:Pricing page"))?.selected).toBe(true);
  expect(app.accessibility(at("label:site"))?.selected).toBe(false);
  if (narrowRail) {
    // A rail has no fold and no "+" of a row's own: the project's choices are in its row's menu.
    row(app, at("label:Fold site"), skin, false);
    await app.rightClick(at("label:site"));
    await app.waitFor("label:Project settings…");
    row(app, "label:New topic in site", skin, true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("label:Project settings…"));
  } else {
    // The fold's arrow, "+" and "…" are each their own target.
    expect(app.accessibility(at("label:Fold site"))?.expanded).toBe(true);
    row(app, at("label:New topic in site"), skin, true);
    expect(app.accessibility(at("label:Project actions >> nth=0"))?.role).toBe(
      "button",
    );
  }
  // The page: who answers, as a button to the project's settings; the panel, where it stands open.
  expect(app.accessibility("role:button[Leader: Ada]")?.role).toBe("button");
  if (panelOpen) {
    expect(app.accessibility("id:panel-edge")?.expanded).toBe(true);
    expect(app.shows("text:Nothing is waiting for you")).toBe(true);
  }
}

for (const [layout, width] of [
  ["desktop", 1440],
  ["tablet", 1024],
] as const)
  for (const skin of paletteIds) {
    // A classic skin keeps its explorer sidebar at every width; a modern one has the sidebar on
    // the desktop only (the tablet draws the list in the page).
    const inSidebar = layout === "desktop" || classic(skin);
    test(`${skin}: the project tree and the chat page read the same (${layout} ${width}px)`, async () => {
      const app = await openOn(skin, layout, width);
      // The skin is the one asked for: a classic one draws its explorer's status bar, no other does.
      expect(app.shows("id:explorer-status")).toBe(classic(skin));
      // The page's header is titled as the open topic is: its row is the first of that name.
      const at = (selector: string) =>
        `${inSidebar ? side : ""}${selector}${
          selector === "label:Pricing page" ? " >> nth=0" : ""
        }`;
      // The right panel stands open on the desktop, except under a classic skin, whose
      // explorer takes the room (the Leader's seat is in the window's caption there).
      await assertTree(
        app,
        skin,
        at,
        false,
        layout === "desktop" && !classic(skin),
      );
      app.dispose();
    });
  }

test("on a phone every skin's list is the same run of rows, and the chat page names who answers", async () => {
  for (const skin of paletteIds) {
    const app = await open(fixture, {
      platform: "web",
      width: 390,
      height: 844,
      locale: "en-US",
      storage: { "eta.appearance.palette": skin },
    });
    await app.waitFor("label:site");
    // The project's main chat is the project's row (nothing to fold on a phone); the topics and
    // the projects without a chat are rows of their own; a project whose main chat is put away
    // is not a page.
    for (const name of [
      "site",
      "Pricing page",
      "duo",
      "On B only",
      "api",
      "bare",
    ])
      row(app, `label:${name}`, skin, true);
    for (const name of ["site main", "Fold site", "gone", "New topic in site"])
      row(app, `label:${name}`, skin, false);
    // The main chat's page names the Leader.
    await app.press("label:site");
    await app.waitFor("text:Looking at it now.");
    row(app, "role:button[Leader: Ada]", skin, true);
    app.dispose();
  }
});

test("every skin's sidebar, folded to its rail, still lists each project as a row with its topics under it", async () => {
  for (const skin of paletteIds) {
    const app = await openOn(skin, "desktop", 1440, "?conversation=main-site");
    await app.waitFor("text:Looking at it now.");
    await app.press("label:Collapse sidebar");
    await app.waitUntil(
      () => app.accessibility(`${side}label:site`)?.selected === true,
    );
    // The project's row is its main chat (selected while it is open), not the chat's title; the
    // topics are rows under it; a project with no chat yet is a row.
    row(app, `${side}label:site main`, skin, false);
    for (const name of ["Pricing page", "On B only", "api"])
      row(app, `${side}label:${name}`, skin, true);
    // The project's menu is had from its row in the rail.
    await app.rightClick(`${side}label:site`);
    await app.waitFor("label:Project settings…");
    row(app, "label:New topic in site", skin, true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("label:Project settings…"));
    // A project with no chat yet opens its page from the rail, on the project's row.
    await app.press(`${side}label:api`);
    await app.waitFor("text:Chat with Ada");
    expect(app.accessibility(`${side}label:api`)?.selected).toBe(true);
    app.dispose();
  }
});

test("a classic skin's narrow tree, a rail by default, lists each project as a row too", async () => {
  for (const skin of paletteIds.filter((id) => classic(id))) {
    // Narrower than the wide list: the tree starts folded to its rail.
    const app = await openOn(skin, "desktop", 900);
    await assertTree(
      app,
      skin,
      (selector) => `${side}${selector}`,
      true,
      false,
    );
    await app.press(`${side}label:site`);
    await app.waitFor("text:Looking at it now.");
    // The rail's row for the project is its main chat, selected while that chat is open.
    expect(app.accessibility(`${side}label:site`)?.selected).toBe(true);
    row(app, `${side}label:api`, skin, true);
    app.dispose();
  }
});
