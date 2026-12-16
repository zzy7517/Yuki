import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { addedTexts, saidInDialog } from "./dialog-said";

// A skin changes how the MCP servers pane looks, never what it says (docs/DESIGN.md §3): every
// built-in skin lists the same servers with the same status, opens the same list of tools, and
// opens the editor, the question about removing, and the add dialog with the same in them,
// says who already has what the agents have of their own, and opens the same picker.
// Every skin in `paletteIds` is exercised, so another one is checked the day it is added.

const fixture = "./fixtures/mcp-library.tsx";

test("every built-in skin lists the same servers, opens the same tools, and the same editor", async () => {
  const lists: Record<string, string[]> = {};
  const tools: Record<string, string[]> = {};
  const editors: Record<string, string[]> = {};
  const pickers: Record<string, unknown[]> = {};
  for (const skin of paletteIds) {
    const app = await open(fixture, {
      platform: "linux",
      width: 1280,
      height: 900,
      locale: "en-US",
      storage: { "eta.appearance.palette": skin },
    });
    await app.waitFor("label:Add server");
    await app.waitFor("text:1 tool");
    // Without the log of calls, that is not the pane's.
    lists[skin] = app.texts().slice(1);
    // The list of tools a status opens.
    await app.press("label:12 tools");
    await app.waitFor("text:resolve-library-id");
    tools[skin] = app.texts().slice(1);
    // The chips are to press in each skin, not only to read.
    expect(app.enabled("id:mcp-chip-s-context7-ada")).toBe(true);
    expect(app.enabled("id:mcp-chip-s-old-bob")).toBe(true);
    // The editor of one, the question its Remove asks, and what adding starts as.
    const page = app.texts();
    await app.press("label:Edit context7");
    await app.waitFor("role:dialog");
    await app.waitUntil(() => app.value("label:Name") === "context7");
    editors[skin] = [...saidInDialog(app, page)];
    await app.press("label:Remove server");
    await app.waitFor("text:Remove context7?");
    // Two are open: the question is the second.
    editors[skin].push(
      ...saidInDialog(app, page, "role:dialog >> nth=1"),
      ...addedTexts(app, page),
    );
    // Said no to: the editor is where it was.
    await app.press("label:Cancel");
    await app.waitUntil(() => app.count("role:dialog") === 1);
    await app.press("label:JSON");
    editors[skin].push(`json: ${app.value("label:The servers as JSON")}`);
    await app.press("label:Form");
    await app.waitUntil(() => app.value("label:Name") === "context7");
    await app.press("label:Close");
    await app.waitUntil(() => app.count("role:dialog") === 0);
    // Who already has what the agents have of their own, and the picker "Bring in" opens: the
    // same rows, ticked the same, in every skin.
    await app.waitFor("label:Bring in");
    pickers[skin] = [
      app.accessibility("role:text >> nth=0")?.label,
      app.accessibility("role:text >> nth=1")?.label,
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
  const first = paletteIds[0];
  for (const skin of paletteIds) {
    expect(lists[skin]).toEqual(lists[first]);
    expect(tools[skin]).toEqual(tools[first]);
    expect(editors[skin]).toEqual(editors[first]);
    expect(pickers[skin]).toEqual(pickers[first]);
  }
});
