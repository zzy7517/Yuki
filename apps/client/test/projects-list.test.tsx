import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/projects-list.tsx";

type App = Awaited<ReturnType<typeof open>>;
const at = (app: App, text: string) => app.texts().indexOf(text);

const desktop = (locale: "en-US" | "zh-CN" = "en-US") =>
  open(fixture, { width: 1280, height: 800, locale });

test("the list shows each project's name, path, kind, tasks and last change, the one that changed last first", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");
  const texts = app.texts();
  for (const head of ["Name", "Path", "Type", "Tasks", "Last activity"]) {
    expect(texts).toContain(head);
  }
  // Notes changed last, then Site, then the one put away; the agent's home is no project.
  expect(at(app, "Notes")).toBeGreaterThanOrEqual(0);
  expect(at(app, "Notes")).toBeLessThan(at(app, "Site"));
  expect(at(app, "Site")).toBeLessThan(at(app, "Old thing"));
  expect(texts).not.toContain("Ada");
  for (const text of [
    "~/notes",
    "Git repository",
    "1/3",
    "~/site",
    "Plain folder",
    "—",
    "/srv/old-thing",
    "2/2",
    "2h",
    "now",
  ]) {
    expect(texts).toContain(text);
  }
  // A description is not the list's to show.
  expect(texts).not.toContain("Keep it short.");
});

test("the search looks at names and paths alone, and can be cleared", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  await app.type("label:Search projects", "notes");
  expect(app.shows("text:Notes")).toBe(true);
  expect(app.shows("text:Site")).toBe(false);
  expect(app.shows("text:Old thing")).toBe(false);

  await app.clear("label:Search projects");
  await app.type("label:Search projects", "srv");
  expect(app.shows("text:Old thing")).toBe(true);
  expect(app.shows("text:Notes")).toBe(false);

  // What only a description says finds nothing; the search is cleared from where it says so.
  await app.clear("label:Search projects");
  await app.type("label:Search projects", "kites");
  await app.waitFor("text:No projects match");
  expect(app.shows("label:Clear search")).toBe(true);
  await app.press("label:Clear search >> nth=0");
  await app.waitFor("text:Notes");
  expect(app.value("label:Search projects")).toBe("");
});

test("the scope shows all, the active, or the put away", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  // The scope is the title's own menu: it names the one being shown.
  await app.press("label:Projects");
  await app.press("label:Archived");
  await app.waitFor("text:Old thing");
  expect(app.shows("text:Notes")).toBe(false);
  expect(app.shows("text:Site")).toBe(false);

  await app.press("label:Projects");
  await app.press("label:Active");
  await app.waitFor("text:Notes");
  expect(app.shows("text:Old thing")).toBe(false);
  expect(app.shows("text:Site")).toBe(true);

  // Both together can hide every project. The empty state offers one way out at a time, the
  // search first (DESIGN §13): with it cleared the one put away is back in this scope, and the
  // scope is then changed from its own menu.
  await app.type("label:Search projects", "notes");
  await app.press("label:Projects");
  await app.press("label:Archived");
  await app.waitFor("text:No projects match");
  expect(app.count("id:projects-empty >> label:Show every project")).toBe(0);
  await app.press("id:projects-empty >> label:Clear search");
  await app.waitFor("text:Old thing");
  expect(app.shows("text:Notes")).toBe(false);
  expect(app.value("label:Search projects")).toBe("");
  await app.press("label:Projects");
  await app.press("label:All");
  await app.waitFor("text:Notes");
  expect(app.shows("text:Site")).toBe(true);
});

test("a row opens the project's page, whose Back returns to the list", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");
  await app.press("label:Site");
  await app.waitFor("text:Plain folder");
  expect(app.shows("text:~/site")).toBe(true);
  expect(app.shows("text:Git repository")).toBe(false);
  expect(app.shows("text:Last activity")).toBe(true);
  expect(app.shows("text:1h")).toBe(true);
  await app.press("label:Back");
  await app.waitFor("text:Last activity");
  expect(app.shows("text:Path")).toBe(true);
});

test("with no project at all the page says so, and its Add project opens the dialog on its start", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");
  await app.press("label:List none");
  await app.waitFor("text:No projects yet");
  // The empty state's button comes first; the header's opens the menu.
  await app.press("label:Add project >> nth=0");
  await app.waitFor("text:Add a project to get started");
  expect(app.shows("label:Browse folder…")).toBe(true);
  expect(app.shows("label:Clone from URL…")).toBe(true);
  expect(app.shows("label:Create new project…")).toBe(true);
});

test("the header's Add project opens a menu of the three ways", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");
  await app.press("label:Add project");
  await app.waitFor("label:Browse folder…");
  expect(app.shows("label:Clone from URL…")).toBe(true);
  expect(app.shows("text:This computer")).toBe(true);
  expect(app.shows("text:Add a project to get started")).toBe(false);
});

test("a tablet's table has the path under the name, with no column of its own", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 768,
    locale: "en-US",
  });
  await app.waitFor("text:Notes");
  expect(app.shows("text:Path")).toBe(false);
  expect(app.shows("text:~/notes")).toBe(true);
  expect(app.shows("text:1/3")).toBe(true);
});

test("a phone lists the projects in rows, with the search behind its button", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("text:Notes");
  expect(app.shows("text:Name or path")).toBe(false);
  expect(app.shows("text:Last activity")).toBe(false);
  for (const text of [
    "Git repository · now",
    "1/3",
    "~/site",
    "Plain folder · 1h",
  ]) {
    expect(app.texts()).toContain(text);
  }

  await app.press("label:Search");
  await app.type("text:Name or path", "notes");
  expect(app.shows("text:Notes")).toBe(true);
  expect(app.shows("text:Site")).toBe(false);
  // The button that showed the search hides it, and the search with it.
  await app.press("label:Search");
  expect(app.shows("text:Name or path")).toBe(false);
  await app.waitFor("text:Site");

  await app.press("label:Projects");
  await app.press("label:Archived");
  await app.waitFor("text:Old thing");
  expect(app.shows("text:Notes")).toBe(false);
});

test("the page says it in Chinese with the device", async () => {
  const app = await desktop("zh-CN");
  await app.waitFor("text:Notes");
  const texts = app.texts();
  for (const text of [
    "全部",
    "名称",
    "路径",
    "类型",
    "任务",
    "最近活动",
    "Git 仓库",
    "1/3",
    "普通目录",
    "—",
    "已归档",
  ]) {
    expect(texts).toContain(text);
  }
});

test("the board draws one column of what the projects share, a card to each", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  await app.press("label:Display");
  await app.press("label:Board");
  // A board of machines: every project here is on this one.
  await app.waitFor("text:This machine");
  expect(app.shows("text:Name")).toBe(false);
  expect(app.shows("text:Last activity")).toBe(false);
  // A card is the whole project: pressed, it opens its page.
  expect(app.shows("label:Notes")).toBe(true);
  await app.press("label:Notes");
  await app.waitFor("text:Properties");
  await app.press("label:Back");
  await app.waitFor("label:Add project");
  expect(app.shows("text:This machine")).toBe(true);
  expect(app.shows("text:Last activity")).toBe(false);
  // The list comes back from the same menu.
  await app.press("label:Display");
  await app.press("label:List");
  await app.waitFor("text:Last activity");
});

test("a group band gathers the rows by what they share, and the grouping is the toolbar's", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  await app.press("label:Display");
  await app.press("label:By type");
  await app.waitFor("text:Plain folders");
  // Two repositories, two plain folders, each under its own band.
  expect(app.texts()).toContain("Git repositories");
  const labels = app.texts();
  expect(labels.indexOf("Git repositories")).toBeGreaterThanOrEqual(0);

  await app.press("label:Display");
  await app.press("label:No grouping");
  await app.waitUntil(() => !app.shows("text:Plain folders"));
});

test("the filter leaves out a kind of directory, and says how many are left out", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  await app.press("label:Filter");
  await app.press("label:Git repositories");
  await app.waitUntil(() => !app.shows("text:Notes"));
  expect(app.shows("text:Site")).toBe(true);
  expect(app.shows("text:Old thing")).toBe(false);

  await app.press("label:Filter");
  await app.press("label:Clear filters");
  await app.waitFor("text:Notes");
});

test("a ticked row is one the batch bar puts away, and the count says how many", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  await app.press("label:Select Notes");
  await app.waitFor("text:1 selected");
  await app.press("label:Remove project");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes('"archived":true')),
  );
  // Put away, and with the bar gone with the selection.
  await app.waitUntil(() => !app.shows("text:1 selected"));
  expect(app.shows("text:Archived")).toBe(true);
});

test("the Sort menu sorts by the field in the order that goes with it, and says which order that is", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");
  // To begin with, by the latest activity: Notes, then Site, then the one put away.
  expect(at(app, "Site")).toBeLessThan(at(app, "Old thing"));
  /**
   * A field chosen from the Sort menu. Its item shares its name with the column's head, wherever
   * on the table that stands, so the menu's is told by its company: the menu is one column, and
   * its item of the order stands in it and nowhere else. The menu takes a moment to go, and while
   * it goes it still shows what it showed.
   */
  const choose = async (field: "Name" | "Last activity") => {
    await app.press("label:Sort");
    await app.waitFor(`label:${field} >> nth=1`);
    const column = expectPresent(
      ["Newest first", "Oldest first", "A to Z", "Z to A"]
        .map((order) => app.layout(`label:${order}`)?.x)
        .find((x) => x !== undefined),
    );
    const item = expectPresent(
      [0, 1].find(
        (nth) => app.layout(`label:${field} >> nth=${nth}`)?.x === column,
      ),
    );
    await app.press(`label:${field} >> nth=${item}`);
    await app.waitUntil(() => !app.shows(`label:${field} >> nth=${item}`));
    await app.wait(300);
  };

  // By name, from A: the order that goes with the field, as the head's own press gives it.
  await choose("Name");
  expect(at(app, "Notes")).toBeLessThan(at(app, "Old thing"));
  expect(at(app, "Old thing")).toBeLessThan(at(app, "Site"));
  // The menu says which order it is in, in words for names, and choosing it turns it around.
  await app.press("label:Sort");
  await app.waitFor("label:A to Z");
  expect(app.shows("label:Newest first")).toBe(false);
  await app.press("label:A to Z");
  await app.waitUntil(() => at(app, "Site") < at(app, "Notes"));
  await app.wait(300);
  expect(at(app, "Site")).toBeLessThan(at(app, "Old thing"));
  expect(at(app, "Old thing")).toBeLessThan(at(app, "Notes"));

  // By activity again, the latest first, said in the words of time; turned around, the earliest.
  await choose("Last activity");
  expect(at(app, "Site")).toBeLessThan(at(app, "Old thing"));
  await app.press("label:Sort");
  await app.waitFor("label:Newest first");
  expect(app.shows("label:A to Z")).toBe(false);
  await app.press("label:Newest first");
  await app.waitUntil(() => at(app, "Old thing") < at(app, "Site"));
});

test("a head stands over its own column, on a computer and on a tablet", async () => {
  for (const [width, height] of [
    [1280, 800],
    [1024, 768],
  ] as const) {
    const app = await open(fixture, { width, height, locale: "en-US" });
    await app.waitFor("text:Notes");
    const head = expectPresent(app.layout("text:Type >> nth=0"));
    const cell = expectPresent(app.layout("text:Plain folder >> nth=0"));
    expect(Math.abs(cell.x - head.x)).toBeLessThanOrEqual(1);
    const last = expectPresent(app.layout("text:Last activity"));
    const when = expectPresent(app.layout("text:1h >> nth=0"));
    expect(
      Math.abs(when.x + when.width - (last.x + last.width)),
    ).toBeLessThanOrEqual(2);
  }
});

test("the bar of the ticked rows never rests on a row's own press", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");
  // The last project of the list, ticked, leaves its own row pressable: the bar is below it.
  await app.press("label:Select Old thing");
  await app.waitFor("text:1 selected");
  await app.press("label:Old thing");
  await app.waitFor("text:Properties");
});

test("archived projects offer soft-delete from the row menu with clear confirmation and refresh", async () => {
  const app = await desktop();
  await app.waitFor("text:Old thing");

  // Active project row menu has Remove (archive), not Delete.
  await app.press("label:Project actions >> nth=0");
  await app.waitFor("label:Remove project");
  expect(app.shows("label:Delete project")).toBe(false);
  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows("label:Remove project"));

  // Archived project row menu offers Delete project -> ConfirmDialog.
  await app.press("label:Project actions >> nth=2");
  await app.waitFor("label:Delete project");
  await app.press("label:Delete project");
  await app.waitFor("text:Delete this archived project?");
  expect(
    app
      .texts()
      .some((text) =>
        text.includes(
          "Local folders and Git files are not deleted, and you cannot restore it from the list",
        ),
      ),
  ).toBe(true);

  // Cancel closes without calling projects.delete.
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("text:Delete this archived project?"));
  expect(app.shows("text:Old thing")).toBe(true);
  expect(app.texts().some((text) => text.includes("projects.delete"))).toBe(
    false,
  );

  // Confirming calls projects.delete and removes Old thing from the list.
  await app.press("label:Project actions >> nth=2");
  await app.waitFor("label:Delete project");
  await app.press("label:Delete project");
  await app.waitFor("text:Delete this archived project?");
  await app.press("label:Delete project");
  await app.waitUntil(() => !app.shows("text:Old thing"));
  expect(
    app
      .texts()
      .some((text) => text.includes('projects.delete {"projectId":"p-old"}')),
  ).toBe(true);
});

test("batch selecting archived projects offers Delete projects in the batch bar", async () => {
  const app = await desktop();
  await app.waitFor("text:Notes");

  // First archive Site so we have two archived projects to batch delete.
  await app.press("label:Select Site");
  await app.waitFor("text:1 selected");
  expect(app.shows("label:Delete project")).toBe(false);
  await app.press("label:Remove project");
  await app.waitUntil(() => !app.shows("text:1 selected"));

  // Select both archived projects (Site + Old thing).
  await app.press("label:Select Site");
  await app.press("label:Select Old thing");
  await app.waitFor("text:2 selected");
  await app.waitFor("label:Delete projects");
  await app.press("label:Delete projects");
  await app.waitFor("text:Delete 2 archived projects?");
  await app.press("label:Delete projects >> nth=1");
  await app.waitUntil(
    () => !app.shows("text:Site") && !app.shows("text:Old thing"),
  );
  await app.waitUntil(() => !app.shows("text:2 selected"));
  expect(
    app
      .texts()
      .some((text) => text.includes('"projectIds":["p-old","p-site"]')),
  ).toBe(true);
});

test("delete entry is hidden when the host does not declare projects.delete", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/no-delete",
  });
  await app.waitFor("text:Old thing");

  await app.press("label:Project actions >> nth=2");
  await app.waitFor("label:Restore project");
  expect(app.shows("label:Delete project")).toBe(false);
  await app.keyboard.press("Escape");

  await app.press("label:Select Old thing");
  await app.waitFor("text:1 selected");
  expect(app.shows("label:Delete project")).toBe(false);
});

test("delete refusal error stays visible inside the confirmation dialog", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/delete-fails",
  });
  await app.waitFor("text:Old thing");

  await app.press("label:Project actions >> nth=2");
  await app.press("label:Delete project");
  await app.waitFor("text:Delete this archived project?");
  await app.press("label:Delete project");
  await app.waitFor(
    "text:This project still has active work in flight. Wait for it to finish or stop it first.",
  );
  expect(app.shows("text:Delete this archived project?")).toBe(true);
});
