import { expect, open, test } from "nsh/test";

// Settings lists Skills where the host has the library, and does not list Plugins: the library's
// ops are `skills.add` to `skills.removeFromProject`, and such ops are what once turned
// plugin pages and their market on (`services/features.ts`). The plugin pages follow a `plugins`
// target alone now, and the market is not this host's. Every layout is held to it, and the
// features themselves are read too, so that a `skills.*` op cannot quietly bring them back.

const fixture = "./fixtures/skill-library.tsx";

type App = Awaited<ReturnType<typeof open>>;

/** The names of the sections, as `pages/settings/overview.ts` lists them. */
const sectionNames = new Set([
  "Agents",
  "Model services",
  "Machines",
  "Messaging",
  "Chats",
  "MCP servers",
  "Skills",
  "Plugins",
  "Tasks",
  "Usage",
  "Workspaces",
  "Runtimes",
  "Network",
  "Archived",
  "Notifications",
  "Appearance",
  "Update",
]);

async function start(width: number, height: number) {
  const app = await open(fixture, {
    platform: width < 600 ? undefined : "linux",
    width,
    height,
    locale: "en-US",
    urlScheme: "yuki://fixture/workspace",
  });
  await app.waitFor("text:Features: skills on");
  return app;
}

/** Opens Settings from wherever this layout keeps it: the sidebar's row, or the phone's More page. */
async function openSettings(app: App, phone: boolean) {
  if (phone) {
    await app.press("label:More");
    // The More page lists Plugins where the host has them: it does not.
    expect(app.shows("label:Plugins")).toBe(false);
  }
  await app.press("label:Settings");
  await app.waitFor("label:MCP servers");
  await app.waitFor("label:Skills");
}

/** The names of Settings' sections, as the directory lists them: a phone's rows have their summaries between them. */
const listed = (app: App) =>
  app.texts().filter((text) => sectionNames.has(text));

for (const [layout, width, height] of [
  ["desktop", 1400, 900],
  ["tablet", 834, 1112],
  ["phone", 390, 844],
] as const) {
  const phone = layout === "phone";

  test(`${layout}: Settings lists Skills and not Plugins, and the library's ops leave the plugin pages off`, async () => {
    const app = await start(width, height);
    // What the features say of this host, read directly.
    expect(app.shows("text:Features: skills on")).toBe(true);
    // The sidebar (the rail's column on a tablet, the tab bar on a phone) has its rows, and
    // none for the plugins.
    expect(app.shows("label:Projects")).toBe(true);
    expect(app.shows("label:Plugins")).toBe(false);

    await openSettings(app, phone);
    expect(app.shows("label:Skills")).toBe(true);
    expect(app.shows("label:Plugins")).toBe(false);
    // Right after the MCP servers, as the directory reads.
    const names = listed(app);
    expect(names[names.indexOf("Skills") - 1]).toBe("MCP servers");
    expect(names[names.indexOf("Skills") + 1]).toBe("Chats");
  });

  test(`${layout}: the Skills section opens the library's pane, with its list and its ways of adding`, async () => {
    const app = await start(width, height);
    await openSettings(app, phone);
    await app.press("label:Skills");
    await app.waitFor("label:release-notes");
    expect(app.count("label:Add skill")).toBe(1);
    for (const text of [
      "Local folder",
      "acme/deploy-skill",
      "Conflict",
      "Update ready",
      "Folder gone",
    ]) {
      expect(app.texts()).toContain(text);
    }
    // No trace of the market on the pane.
    expect(app.texts()).not.toContain("Plugin sources");

    if (phone) {
      await app.press("label:release-notes");
      await app.waitFor("text:Where it is");
    }
    for (const text of [
      "Write release notes from the commits",
      "All",
      "Ada",
      "Bob",
    ]) {
      expect(app.texts()).toContain(text);
    }

    if (phone) {
      await app.press("label:Back");
      await app.waitFor("label:deploy");
    }
    await app.press("label:deploy");
    await app.waitFor("text:Changed here");
    expect(app.texts()).toContain("Copy");
  });
}
