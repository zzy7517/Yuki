import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/tasks-project-filter.tsx";

test("the Project filter keeps one project's tasks; the search and the archive's count follow it", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Write the notes");
  expect(app.shows("text:Ship the site")).toBe(true);
  expect(app.shows("text:Orphan")).toBe(true);
  expect(app.shows("label:Project: All projects")).toBe(true);
  expect(app.shows("label:Archived 1")).toBe(true);

  await app.press("label:Project: All projects");
  await app.waitFor("label:Notes");
  await app.press("label:Notes");
  await app.waitFor("label:Project: Notes");
  expect(app.shows("text:Write the notes")).toBe(true);
  expect(app.shows("text:Tidy the notes")).toBe(true);
  expect(app.shows("text:Ship the site")).toBe(false);
  expect(app.shows("text:Orphan")).toBe(false);
  // Overview also respects the Project filter on every visible row.
  await app.press("label:Overview");
  await app.waitFor("id:task-overview");
  expect(app.accessibility("id:overview-row-t1")?.label).toContain(
    "Write the notes",
  );
  expect(app.shows("text:Ship the site")).toBe(false);
  await app.press("label:List");
  await app.waitFor("text:Write the notes");

  // The search is within the project; together they can hide every task. The empty state has one
  // button (DESIGN §13): the search clears first, and the project's own tasks are back; the
  // filter stays where the toolbar set it.
  await app.type("label:Search tasks", "ship");
  await app.waitFor("text:No tasks match “ship”");
  expect(app.shows("label:Clear filters")).toBe(false);
  await app.press("text:Clear search");
  await app.waitFor("text:Write the notes");
  expect(app.shows("label:Project: Notes")).toBe(true);
  expect(app.value("label:Search tasks")).toBe("");

  // Another project: its tasks alone. The archive counts and lists every project's, as it does
  // with the executor's and the part-of's filters, whose triggers it does not draw either.
  await app.press("label:Project: Notes");
  await app.press("label:Site");
  await app.waitFor("label:Project: Site");
  expect(app.shows("text:Ship the site")).toBe(true);
  expect(app.shows("text:Write the notes")).toBe(false);
  expect(app.shows("text:Orphan")).toBe(false);
  expect(app.shows("label:Archived 1")).toBe(true);
  await app.press("label:Archived 1");
  await app.waitFor("text:Old notes");
  expect(app.shows("text:No archived tasks")).toBe(false);
  await app.press("label:Back to list");
  await app.waitFor("text:Ship the site");

  // Back to every project's.
  await app.press("label:Project: Site");
  await app.waitFor("label:All projects");
  await app.press("label:All projects");
  await app.waitFor("label:Project: All projects");
  await app.waitFor("text:Orphan");
});

test("the filter keeps saying which project is chosen when its last task leaves the board", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Write the notes");
  await app.press("label:Project: All projects");
  await app.waitFor("label:Site");
  await app.press("label:Site");
  await app.waitFor("label:Project: Site");
  await app.press("label:Archive the site's tasks");
  await app.waitFor("text:No tasks match the filters");
  // Still Site's, and still offered with the choice marked, so it can be changed.
  expect(app.shows("label:Project: Site")).toBe(true);
  expect(app.shows("label:Project: All projects")).toBe(false);
  await app.press("label:Project: Site");
  await app.waitFor("label:Site");
  expect(app.accessibility("label:Site")?.checked).toBe("true");
  await app.press("label:All projects");
  await app.waitFor("text:Write the notes");
});

test("a task of several projects is under each of them", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Write the notes");
  await app.press("label:Project: All projects");
  await app.waitFor("label:Notes");
  await app.press("label:Notes");
  await app.waitFor("label:Project: Notes");
  expect(app.shows("text:Both sites' notes")).toBe(true);
  // The other of its projects keeps it too.
  await app.press("label:Project: Notes");
  await app.press("label:Site");
  await app.waitFor("label:Project: Site");
  expect(app.shows("text:Both sites' notes")).toBe(true);
});

test("the filter says it in Chinese", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "zh-CN",
  });
  await app.waitFor("label:列表");
  await app.press("label:列表");
  await app.waitFor("text:Write the notes");
  await app.press("label:项目：全部项目");
  await app.waitFor("text:项目");
  await app.press("label:Notes");
  await app.waitFor("label:项目：Notes");
  expect(app.shows("text:Ship the site")).toBe(false);
});

test("on a phone the Project filter is a folder in the header", async () => {
  const app = await open(fixture, { width: 390, height: 844, locale: "en-US" });
  await app.waitFor("text:Write the notes");
  expect(app.shows("text:Ship the site")).toBe(true);
  await app.press("label:Project: All projects");
  await app.waitFor("label:Notes");
  await app.press("label:Notes");
  await app.waitFor("label:Project: Notes");
  expect(app.shows("text:Write the notes")).toBe(true);
  expect(app.shows("text:Ship the site")).toBe(false);
  expect(app.shows("text:Orphan")).toBe(false);
});

test("a status group folds independently and the project chip removes only that facet", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Write the notes");
  await app.press("label:Group tasks by");
  await app.press("label:Status");
  const group = "label:To do 4";
  await app.waitFor(group);
  await app.press(group);
  expect(app.shows("text:Write the notes")).toBe(false);
  expect(app.shows("text:Tidy the notes")).toBe(true);
  await app.press(group);
  await app.waitFor("text:Write the notes");
  await app.press("label:Project: All projects");
  await app.press("label:Notes");
  await app.type("label:Search tasks", "the");
  await app.press("label:Remove Project: Notes");
  expect(app.value("label:Search tasks")).toBe("the");
  expect(app.shows("text:Ship the site")).toBe(true);
  expect(app.shows("text:Orphan")).toBe(false);
});
