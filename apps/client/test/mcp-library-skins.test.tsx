import { expect, open, test } from "nsh/test";
import { testThemes, themeStorage } from "./theme-storage";
import { addedTexts, saidInDialog } from "./dialog-said";

// A skin changes how the MCP servers pane looks, never what it says (docs/DESIGN.md §3): every
// theme lists the same servers in the master list, opens the same detail pane with tools and
// agent switches, opens the editor, the remove confirmation, and the add dialog with the same in
// them, and opens the same Bring in picker.

const fixture = "./fixtures/mcp-library.tsx";

test("both themes list the same servers and open the same detail, tools and editor", async () => {
  const lists: Record<string, string[]> = {};
  const switched: Record<string, string[]> = {};
  const editors: Record<string, string[]> = {};
  const pickers: Record<string, unknown[]> = {};
  for (const skin of testThemes) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 900,
      locale: "en-US",
      storage: themeStorage(skin),
    });
    await app.waitFor("label:Add server");
    await app.waitFor("text:resolve-library-id");
    // Wait for `fresh` check to finish so the list state is settled identically.
    await app.waitUntil(
      () => app.texts()[0]?.includes('mcp.check {"ids":["s-fresh"]}') === true,
    );
    lists[skin] = app.texts().slice(1);
    expect(app.enabled("id:mcp-chip-s-context7-ada")).toBe(true);
    expect(app.enabled("id:mcp-chip-s-context7-bob")).toBe(true);

    // Switch selection to `notes` and verify detail switches identically.
    await app.press("id:mcp-row-s-notes");
    await app.waitFor("text:spawn notes-mcp ENOENT");
    switched[skin] = app.texts().slice(1);

    // Back to `context7` to open its editor and remove confirmation.
    await app.press("id:mcp-row-s-context7");
    await app.waitFor("text:resolve-library-id");
    const page = app.texts();
    await app.press("label:Edit context7");
    await app.waitFor("role:dialog");
    await app.waitUntil(() => app.value("label:Name") === "context7");
    editors[skin] = [...saidInDialog(app, page)];
    await app.press("label:Remove server");
    await app.waitFor("text:Remove context7?");
    editors[skin].push(
      ...saidInDialog(app, page, "role:dialog >> nth=1"),
      ...addedTexts(app, page),
    );
    await app.press("label:Cancel");
    await app.waitUntil(() => app.count("role:dialog") === 1);
    await app.press("label:JSON");
    editors[skin].push(`json: ${app.value("label:The servers as JSON")}`);
    await app.press("label:Form");
    await app.waitUntil(() => app.value("label:Name") === "context7");
    await app.press("label:Close");
    await app.waitUntil(() => app.count("role:dialog") === 0);

    // Unimported servers under "In your agents" and the "Bring in" picker.
    await app.waitFor("label:Bring in");
    pickers[skin] = [
      app.accessibility("id:mcp-row-s-context7")?.name,
      app.accessibility("id:mcp-row-s-old")?.name,
    ];
    await app.press("label:Bring in >> nth=1");
    await app.waitFor("role:menu");
    const opened = app.texts();
    pickers[skin].push(
      ...opened.slice(opened.indexOf("Who gets it")),
      app.accessibility("role:menu >> label:Ada"),
      app.accessibility("role:menu >> label:Bob"),
      app.layout("role:menu >> label:Ada")?.height,
      app.layout("role:menu >> label:Bob")?.height,
    );
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("role:menu"));
    await app.press("label:Add server");
    await app.waitFor("role:dialog");
    editors[skin].push(...saidInDialog(app, page));
    app.dispose();
  }
  const first = testThemes[0];
  for (const skin of testThemes) {
    expect(lists[skin]).toEqual(lists[first]);
    expect(switched[skin]).toEqual(switched[first]);
    expect(editors[skin]).toEqual(editors[first]);
    expect(pickers[skin]).toEqual(pickers[first]);
  }
});
