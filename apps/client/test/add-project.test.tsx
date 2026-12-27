import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/add-project.tsx";

type App = Awaited<ReturnType<typeof open>>;
/** The calls so far, each its own line as the fixture writes them. */
const lines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const count = (app: App, name: string) =>
  lines(app).filter((line) => line.startsWith(`${name} `)).length;
const args = (app: App, name: string) => {
  const line = lines(app).findLast((text) => text.startsWith(`${name} `)) ?? "";
  return JSON.parse(line.slice(name.length + 1));
};
const added = (app: App) =>
  lines(app)
    .find((line) => line.startsWith("Added: "))
    ?.slice(7) ?? "";

async function page(
  options: {
    width?: number;
    locale?: "en-US" | "zh-CN";
    urlScheme?: string;
    /** A manual clock, which the test moves. */
    clock?: {};
  } = {},
) {
  const app = await open(fixture, {
    width: options.width ?? 1440,
    height: 1000,
    locale: options.locale ?? "en-US",
    urlScheme: options.urlScheme ?? "yuki://fixture/add",
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await app.waitFor(
    options.locale === "zh-CN" ? "label:添加项目" : "label:Add project",
  );
  return app;
}
/** The dialog, opened on its start by the empty state's button. */
async function start(options: Parameters<typeof page>[0] = {}) {
  const app = await page(options);
  await app.press("label:Add a project");
  await app.waitFor("text:Add a project");
  return app;
}
/** The dialog on its browse step, listing the machine's home. */
async function browse(options: Parameters<typeof page>[0] = {}) {
  const app = await start(options);
  await app.press("label:Browse folder…");
  await app.waitFor("label:Select folder");
  await app.waitFor("label:projects");
  return app;
}
/** A folder pressed once is entered after a moment that a second press would turn into choosing it. */
async function enter(app: App, name: string) {
  await app.press(`label:${name}`);
  await app.wait(300);
}
/** What the box says, typed in place of what it said. */
async function say(app: App, text: string) {
  await app.clear("label:Browse folder");
  if (text !== "") {
    await app.type("label:Browse folder", text);
  }
}

test("the menu names the host it adds on, whose capsule opens the hosts, and the three ways", async () => {
  const app = await page();
  await app.press("label:Add project");
  await app.waitFor("text:Browse folder…");
  const shown = app.texts().join("\n");
  for (const text of [
    "Add project",
    "This computer",
    "Browse folder…",
    "Clone from URL…",
    "Create new project…",
    "↩",
  ]) {
    expect(shown).toContain(text);
  }
  // The capsule opens the hosts: this computer first, then each SSH host with how it stands.
  await app.press("label:Project host");
  await app.waitFor("text:studio - Local");
  expect(app.texts()).toContain("Connected - SSH");
  expect(app.texts()).toContain("Disconnected - SSH");
  expect(app.texts()).toContain("Add remote host");
  await app.press("label:lab");
  await app.waitFor("text:Browse folder…");
  // Back on the ways, the capsule names the host chosen.
  expect(app.shows("text:lab")).toBe(true);
  expect(app.shows("text:Disconnected - SSH")).toBe(false);
  // A way opens the dialog on its step, for that host, with no way back to the start.
  await app.press("label:Browse folder…");
  await app.waitFor("label:Select folder");
  expect(app.shows("label:Back")).toBe(false);
  await app.waitUntil(() => count(app, "places.list") > 0);
  expect(args(app, "places.list")).toEqual({ machineId: "m-lab", files: true });
  await app.waitFor("label:proj");
});

test("each way opens the dialog on its step, and only the X closes it", async () => {
  const app = await page();
  await app.press("label:Add project");
  await app.press("label:Clone from URL…");
  await app.waitFor("text:Clone from URL");
  expect(app.shows("label:Back")).toBe(false);
  expect(app.shows("label:Git URL")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Git URL"));

  await app.press("label:Add project");
  await app.press("label:Create new project…");
  await app.waitFor("text:Create a new project");
  expect(app.shows("label:Name")).toBe(true);
  expect(app.shows("label:Back")).toBe(false);
});

test("the start offers the host, the way taken first as one card, and the two others under a caption", async () => {
  const app = await start();
  const shown = app.texts().join("\n");
  for (const text of [
    "Add a project",
    "Add a project to get started",
    "Host",
    "This computer",
    "Local project, Git repo, or folder with many repos",
    "Other ways to add",
    "Clone a remote Git repository",
    "Start from an empty folder",
    "↩",
  ]) {
    expect(shown).toContain(text);
  }
  // The arrow keys walk the three cards, Enter takes the one walked to; Back returns.
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("text:Create a new project");
  await app.press("label:Back");
  await app.waitFor("text:Other ways to add");
  await app.keyboard.press("enter");
  await app.waitFor("label:Select folder");
  await app.press("label:Cancel");
  await app.waitFor("text:Other ways to add");
});

test("the browser walks a folder a level at a time, with the files beside the folders, a filter and a path in one box", async () => {
  const app = await browse();
  // The home: folders first, then the file; a hidden folder is there too.
  const names = app.texts();
  for (const name of [
    "projects",
    "work",
    "plain",
    "empty",
    ".config",
    "notes.md",
  ]) {
    expect(names).toContain(name);
  }
  expect(app.shows("Opens as a project · ~")).toBe(true);
  expect(args(app, "places.list")).toEqual({ files: true });

  // A folder is entered by a press; the way down is crumbs, the way up a button.
  await enter(app, "projects");
  await app.waitFor("Opens as a project · ~/projects");
  // The way down starts at home.
  expect(app.texts()).toContain("~");
  expect(app.texts()).toContain("›");
  expect(app.texts()).toContain("alpha");
  expect(app.texts()).toContain("beta");
  // A repository says so beside its name.
  expect(app.texts()).toContain("Git repository");
  await app.press("label:Up");
  await app.waitFor("Opens as a project · ~");
  await enter(app, "work");
  await app.waitFor("label:monorepo");
  await app.press("label:Home");
  await app.waitFor("Opens as a project · ~");

  // A word filters the folder shown; a path goes there.
  await say(app, "pro");
  await app.waitUntil(() => !app.shows("label:work"));
  expect(app.shows("label:projects")).toBe(true);
  expect(app.shows("label:notes.md")).toBe(false);
  await say(app, "~/work/mono");
  await app.waitFor("label:monorepo");
  expect(app.shows("label:solo")).toBe(false);
  await say(app, "~/work/");
  await app.waitFor("label:solo");
  expect(app.shows("label:monorepo")).toBe(true);
  // A name half typed filters its folder; a path into nothing says so under the box, and
  // lists what is around it, so it can be seen where the way stopped.
  await say(app, "/nowhere");
  await app.waitFor("text:/nowhere doesn't exist");
  await app.waitFor("text:No matches for “nowhere”");
  await say(app, "/nowhere/deep");
  await app.waitUntil(() =>
    app.texts().includes("/nowhere/deep doesn't exist"),
  );
  // Backspace deletes what was typed. It used to be taken by the list's keys, so a path
  // could be entered and never removed.
  await app.keyboard.press("backspace");
  expect(app.value("label:Browse folder")).toBe("/nowhere/dee");
  await app.keyboard.press("backspace");
  expect(app.value("label:Browse folder")).toBe("/nowhere/de");
  // Escape empties the box first (back to the folder last listed), and only then leaves.
  await app.keyboard.press("escape");
  await app.waitUntil(
    () =>
      app.shows("label:tmp") && !app.shows("label:Browse folder >> text:No"),
  );
  await app.keyboard.press("escape");
  await app.waitFor("text:Other ways to add");
});

test("a file is listed to be seen, not chosen", async () => {
  const app = await browse();
  await app.press("label:notes.md");
  await app.waitFor("text:Files can't be opened as a project");
  expect(app.shows("Opens as a project · ~")).toBe(false);
  await app.wait(2200);
  await app.waitFor("text:Opens as a project · ~");
});

test("a folder that is a repository is added as it is; one that is a project already is said to be, and opened", async () => {
  const app = await browse();
  await enter(app, "projects");
  await enter(app, "alpha");
  await app.press("label:Select folder");
  await app.waitUntil(() => count(app, "projects.scanNested") === 1);
  expect(args(app, "projects.scanNested")).toEqual({
    path: "/home/dev/projects/alpha",
  });
  await app.waitUntil(() => count(app, "projects.add") === 1);
  expect(args(app, "projects.add")).toEqual({
    path: "/home/dev/projects/alpha",
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project already added");
  expect(app.texts()).toContain("Alpha");
  await app.waitUntil(() => added(app) === "p-local-alpha");
  await app.waitUntil(() => !app.shows("text:Other ways to add"));
});

test("a folder with repositories in it offers them to import apart; all are chosen, and one toast says how many", async () => {
  const app = await browse();
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  expect(app.texts()).toContain("Found 3 repositories in ~/work/monorepo");
  expect(app.texts()).toContain("Select all");
  expect(app.texts()).toContain("3 of 3 selected");
  for (const name of ["a", "b", "c"]) {
    expect(app.texts()).toContain(name);
  }
  expect(app.shows("label:Open as folder")).toBe(false);
  // One put away: two are imported.
  await app.press("label:b");
  expect(app.texts()).toContain("2 of 3 selected");
  await app.press("label:Import separately");
  await app.waitUntil(() => count(app, "projects.add") === 2);
  const imported = lines(app).filter((line) =>
    line.startsWith("projects.add "),
  );
  expect(imported[0]).toContain("/home/dev/work/monorepo/a");
  expect(imported[1]).toContain("/home/dev/work/monorepo/services/c");
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Added 2 projects");
  await app.waitUntil(() => added(app) === "p-local-a");
});

test("one repository imported apart is said in the singular", async () => {
  const app = await browse();
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Select all");
  await app.press("label:a");
  expect(app.texts()).toContain("1 of 3 selected");
  await app.press("label:Import separately");
  await app.waitUntil(() => count(app, "projects.add") === 1);
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Added 1 project");
  expect(app.texts()).not.toContain("Added 1 projects");
});

test("mid-batch nested import failure preserves imported progress and skips completed paths on retry", async () => {
  const app = await browse({
    urlScheme: "yuki://fixture/second-add-fail",
  });
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Import separately");
  await app.waitUntil(() => count(app, "projects.add") === 2);
  // First repo ("a") succeeded; second ("b") failed once.
  await app.waitFor("text:Added 1 project");
  expect(app.texts()).toContain("Project added");
  expect(app.texts()).toContain("2 of 2 selected");
  expect(app.enabled("label:a")).toBe(false);

  // Retrying submits only the remaining 2 repositories ("b" and "c"), never re-submitting "a".
  await app.press("label:Import separately");
  await app.waitUntil(() => count(app, "projects.add") === 4);
  const imported = lines(app).filter((line) =>
    line.startsWith("projects.add "),
  );
  expect(imported).toHaveLength(4);
  expect(imported[0]).toContain("/home/dev/work/monorepo/a");
  expect(imported[1]).toContain("/home/dev/work/monorepo/b");
  expect(imported[2]).toContain("/home/dev/work/monorepo/b");
  expect(imported[3]).toContain("/home/dev/work/monorepo/services/c");
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Added 3 projects");
  await app.waitUntil(() => added(app) === "p-local-a");
});

test("with none chosen, the folder itself can be opened as it is; and a folder that is no repository asks first", async () => {
  const app = await browse();
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  await app.press("label:Select all");
  expect(app.texts()).toContain("0 of 3 selected");
  expect(app.enabled("label:Import separately")).toBe(false);
  await app.press("label:Open as folder");
  await app.waitUntil(() =>
    app
      .texts()
      .some((text) => text.startsWith("This folder isn't a Git repository.")),
  );
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("This folder isn't a Git repository."));
  expect(count(app, "projects.add")).toBe(0);
  // Asking leaves the start step under it.
  await app.waitFor("text:Other ways to add");

  // A folder with no repository anywhere: the scan stops at its depth, which the asking says.
  await app.press("label:Browse folder…");
  await app.waitFor("label:plain");
  await enter(app, "plain");
  await app.press("label:Select folder");
  await app.waitFor("text:This path was checked on this computer");
  const shown = app.texts().join("\n");
  expect(shown).toContain("Only three folders down were looked at");
  expect(shown).toContain("~/plain");
  await app.press("label:Open as folder >> label:Open as folder");
  await app.waitUntil(() => count(app, "projects.add") === 1);
  expect(args(app, "projects.add")).toEqual({
    path: "/home/dev/plain",
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Folder added");
  await app.waitUntil(() => added(app) === "p-local-plain");
});

test("while the folder is looked into the start says so, and can be stopped", async () => {
  const app = await browse({ urlScheme: "yuki://fixture/add-scan-slow" });
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Scanning for repositories…");
  expect(app.shows("label:Stop")).toBe(true);
  await app.press("label:Stop");
  await app.waitFor("text:Other ways to add");
  await app.wait(1600);
  expect(app.shows("text:Import repositories from folder")).toBe(false);
  expect(count(app, "projects.add")).toBe(0);
});

test("a folder looked into and done with at once never says it was; the ways are closed from the first moment", async () => {
  const app = await browse({ clock: {} });
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitUntil(() => count(app, "projects.scanNested") === 1);
  // While the machine looks, for as long as that lasts: nothing to press, and nothing said.
  await expectPresent(app.clock).runFor(20);
  expect(app.enabled("label:Browse folder…")).toBe(false);
  expect(app.shows("text:Scanning for repositories…")).toBe(false);
  await expectPresent(app.clock).runFor(60);
  expect(app.shows("text:Scanning for repositories…")).toBe(false);
  await app.waitFor("text:Import repositories from folder");
});

test("on a host that cannot look into a folder, the folder is added as it is", async () => {
  const app = await browse({ urlScheme: "yuki://fixture/add-no-scan" });
  await enter(app, "projects");
  await enter(app, "beta");
  await app.press("label:Select folder");
  await app.waitUntil(() => count(app, "projects.add") === 1);
  expect(count(app, "projects.scanNested")).toBe(0);
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project added");
  await app.waitUntil(() => added(app) === "p-local-beta");
});

test("a host that says it cannot look through an SSH host's folders yet does not stand in the way: the folder is added as it is", async () => {
  const app = await start({ urlScheme: "yuki://fixture/add-scan-unsupported" });
  await app.press("label:Host");
  await app.press("label:lab");
  await app.waitUntil(() => !app.shows("label:lab"));
  await app.press("label:Browse folder…");
  await app.waitFor("label:proj");
  await enter(app, "proj");
  await app.press("label:Select folder");
  await app.waitUntil(() => count(app, "projects.scanNested") === 1);
  expect(args(app, "projects.scanNested")).toEqual({
    path: "/home/lab/proj",
    machineId: "m-lab",
  });
  await app.waitUntil(() => count(app, "projects.add") === 1);
  expect(args(app, "projects.add")).toEqual({
    path: "/home/lab/proj",
    machineId: "m-lab",
  });
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Project added on SSH host");
  expect(app.shows("text:Other ways to add")).toBe(false);
});

test("what the host refuses is said on the start, and the dialog stays", async () => {
  const app = await browse({ urlScheme: "yuki://fixture/add-add-fail" });
  await enter(app, "projects");
  await enter(app, "beta");
  await app.press("label:Select folder");
  await app.waitFor("text:Other ways to add");
  await app.waitFor("text:That path is not a directory.");
  expect(app.shows("text:Add a project")).toBe(true);
  expect(added(app)).toBe("");
});

test("in Chinese", async () => {
  const app = await page({ locale: "zh-CN" });
  await app.press("label:添加项目");
  await app.waitFor("text:浏览目录…");
  const menu = app.texts().join("\n");
  for (const text of ["添加项目", "本机", "从 URL 克隆…", "新建项目…"]) {
    expect(menu).toContain(text);
  }
  await app.press("label:项目所在主机");
  await app.waitFor("text:添加远程主机");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:浏览目录…"));

  const zh = await start({ locale: "zh-CN" });
  await zh.press("label:浏览目录…");
  await zh.waitFor("label:选择目录");
  const shown = zh.texts().join("\n");
  for (const text of ["浏览目录", "将作为项目打开 · ~"]) {
    expect(shown).toContain(text);
  }
  expect(zh.shows("label:上一级")).toBe(true);
  expect(zh.shows("label:主目录")).toBe(true);
  await enter(zh, "work");
  await enter(zh, "monorepo");
  await zh.press("label:选择目录");
  await zh.waitFor("text:从目录导入仓库");
  expect(zh.texts()).toContain("在 ~/work/monorepo 里找到 3 个仓库");
  expect(zh.texts()).toContain("全选");
  await zh.press("label:分别导入");
  await zh.waitFor("id:toast");
  expect(zh.texts()).toContain("已添加 3 个项目");
});

test("on a phone the menu is a sheet, and the browser and the list of repositories are pages", async () => {
  const app = await page({ width: 390 });
  await app.press("label:Add project");
  await app.waitFor("text:Browse folder…");
  expect(app.texts()).toContain("This computer");
  await app.press("label:Browse folder…");
  await app.waitFor("label:Select folder");
  await enter(app, "work");
  await enter(app, "monorepo");
  await app.press("label:Select folder");
  await app.waitFor("text:Import repositories from folder");
  expect(app.enabled("label:Import separately")).toBe(true);
  await app.press("label:Import separately");
  await app.waitUntil(() => count(app, "projects.add") === 3);
  await app.waitUntil(() => added(app) === "p-local-a");
});

test("the keyboard walks the start's cards on a phone too", async () => {
  const app = await start({ width: 390 });
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("text:Clone from URL");
});
