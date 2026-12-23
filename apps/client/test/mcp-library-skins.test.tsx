import { expect, open, test } from "nsh/test";
import { testThemes, themeStorage } from "./theme-storage";
import { addedTexts, saidInDialog } from "./dialog-said";

// A skin changes how the MCP servers pane looks, never what it says (docs/DESIGN.md §3): every
// theme lists the same unified servers (catalog + native) in the single master list with inline
// runtime chips, opens the same detail pane with tools and agent switches, opens the editor, the
// remove confirmation, and the add dialog with the same content.

const fixture = "./fixtures/mcp-library.tsx";

test("both themes list the same servers and open the same detail, tools and editor", async () => {
  const lists: Record<string, string[]> = {};
  const switched: Record<string, string[]> = {};
  const nativeDetails: Record<string, string[]> = {};
  const editors: Record<string, string[]> = {};
  const chips: Record<string, unknown[]> = {};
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

    // Select a native-only server in the same single list and inspect its chips and detail.
    await app.press("id:mcp-row-native:k-browser");
    await app.waitFor("text:Own config");
    await app.waitUntil(() => app.texts().includes("/home/dev/.claude.json"));
    nativeDetails[skin] = app.texts().slice(1);
    chips[skin] = [
      app.accessibility("id:mcp-row-s-context7")?.name,
      app.accessibility("id:mcp-row-native:k-browser")?.name,
      app.accessibility("id:mcp-row-chip-native:k-browser-ada"),
      app.accessibility("id:mcp-row-chip-native:k-browser-bob"),
      app.enabled("id:mcp-row-chip-native:k-browser-ada"),
      app.enabled("id:mcp-row-chip-native:k-browser-bob"),
    ];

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

    await app.press("label:Add server");
    await app.waitFor("role:dialog");
    editors[skin].push(...saidInDialog(app, page));
    app.dispose();
  }
  const first = testThemes[0];
  for (const skin of testThemes) {
    expect(lists[skin]).toEqual(lists[first]);
    expect(switched[skin]).toEqual(switched[first]);
    expect(nativeDetails[skin]).toEqual(nativeDetails[first]);
    expect(editors[skin]).toEqual(editors[first]);
    expect(chips[skin]).toEqual(chips[first]);
  }
});
