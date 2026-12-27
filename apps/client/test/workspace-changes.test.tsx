import { expect, open } from "nsh/test";
import { test } from "./async-test";

const panel = "id:workspace-panel >> ";
const center = "id:center-changes-view >> ";
const openScenario = async (scenario: string, fixture = "center-tabs") => {
  const app = await open(`./fixtures/${fixture}.tsx`, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { scenario },
  });
  await app.waitFor(`${panel}label:Changes`);
  await app.press(`${panel}label:Changes`);
  return app;
};

const openChanges = async (width = 1440) => {
  const app = await open("./fixtures/center-tabs.tsx", {
    width,
    height: 900,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "changeCategories" },
  });
  if (width < 640) {
    await app.waitFor("label:工作区");
    await app.press("label:工作区");
  }
  await app.waitFor(`${panel}label:更改`);
  await app.press(`${panel}label:更改`);
  await app.waitFor(`${panel}label:未提交 4`);
  return app;
};

test("Changes counts code, docs and tests across both groups and combines category with search", async () => {
  const app = await openChanges();
  for (const label of ["全部 6", "代码 2", "文档 2", "测试 2"]) {
    expect(app.shows(`${panel}label:${label}`)).toBe(true);
  }
  await app.press(`${panel}label:文档 2`);
  await app.waitFor(`${panel}label:未提交 1`);
  expect(app.shows(`${panel}label:已提交 1`)).toBe(true);
  expect(app.shows(`${panel}label:README.md`)).toBe(true);
  expect(app.shows(`${panel}label:已提交 · docs/login.md`)).toBe(true);
  expect(app.shows(`${panel}label:src/login.ts`)).toBe(false);
  await app.press(`${panel}label:搜索更改`);
  await app.type(`${panel}label:筛选更改`, "LOGIN");
  await app.waitFor(`${panel}label:文档 1`);
  expect(app.shows(`${panel}label:README.md`)).toBe(false);
  expect(app.shows(`${panel}label:已提交 · docs/login.md`)).toBe(true);
  await app.press(`${panel}label:测试 1`);
  await app.waitFor(`${panel}label:tests/login.spec.ts`);
  expect(app.shows(`${panel}label:tests/reset.spec.ts`)).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor(`${panel}label:tests/reset.spec.ts`);
  expect(app.shows(`${panel}label:src/login.ts`)).toBe(false);
  await app.press(`${panel}label:全部 6`);
  await app.waitFor(`${panel}label:src/login.ts`);
  expect(app.shows(`${panel}label:已提交 · src/login.ts`)).toBe(true);
});

test("Opening filtered diffs carries the category and path into the diff list, and reopening replaces both filters", async () => {
  const app = await openChanges();
  await app.press(`${panel}label:测试 2`);
  await app.press(`${panel}label:搜索更改`);
  await app.type(`${panel}label:筛选更改`, "login");
  await app.press(`${panel}label:查看差异`);
  await app.waitFor("id:center-changes-file-tests/login.spec.ts");
  expect(app.shows("id:center-changes-file-src/login.ts")).toBe(false);
  expect(app.shows("id:center-changes-nav")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("taskWorkspace.diff README.md");
  await app.press(`${center}label:移除login`);
  await app.waitFor("id:center-changes-jump-tests/reset.spec.ts");
  expect(app.shows("id:center-changes-jump-src/login.ts")).toBe(false);
  await app.press(`${center}label:文档 1`);
  await app.waitFor("text:Revalidated readme change");
  expect(app.shows("id:center-changes-file-tests/login.spec.ts")).toBe(false);
  await app.press(`${panel}label:搜索更改`);
  await app.press(`${panel}label:全部 6`);
  await app.press(`${panel}label:查看全部 >> nth=0`);
  await app.waitFor("id:center-changes-jump-src/login.ts");
  expect(app.shows("id:center-changes-jump-README.md")).toBe(true);
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(2);
});

test("on a phone the diff list keeps the chosen category after the workspace closes", async () => {
  const app = await openChanges(390);
  await app.press(`${panel}label:文档 2`);
  await app.press(`${panel}label:查看差异 >> nth=1`);
  await app.waitFor("id:center-changes-file-docs/login.md");
  expect(app.shows("id:workspace-panel")).toBe(false);
  expect(app.shows("id:center-changes-file-src/login.ts")).toBe(false);
  await app.press(`${center}label:代码 1`);
  await app.waitFor("id:center-changes-file-src/login.ts");
  expect(app.shows("id:center-changes-file-docs/login.md")).toBe(false);
});

test("diff totals and collapse all apply to the selected category and leave hidden files alone", async () => {
  const app = await openChanges();
  const header = "id:center-changes-header >> ";
  await app.press(`${panel}label:查看全部 >> nth=0`);
  await app.waitFor("id:center-changes-left-src/login.ts-1");
  await app.press("id:center-changes-toggle-src/login.ts");
  await app.press(`${center}label:测试 2`);
  await app.waitFor(`${header}text:+2`);
  expect(app.shows(`${header}text:−1`)).toBe(false);
  await app.press("id:center-changes-toggle-all");
  await app.waitFor(`${header}label:展开全部文件`);
  await app.press("id:center-changes-toggle-all");
  await app.waitFor(`${header}label:折叠全部文件`);
  await app.press(`${center}label:全部 4`);
  await app.waitFor(`${header}text:+5`);
  expect(app.shows(`${header}text:−1`)).toBe(true);
  expect(app.shows("id:center-changes-toggle-src/login.ts")).toBe(true);
  expect(app.shows("id:center-changes-left-src/login.ts-1")).toBe(false);
});

test("a background refresh updates counts and loads a new document only when selected", async () => {
  const app = await openScenario("staleCacheRevalidate");
  await app.press(`${panel}label:Code 2`);
  await app.press(`${panel}label:View diffs`);
  await app.waitFor(`${center}label:Docs 1`);
  expect(app.shows("id:center-changes-jump-README.md")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("ws.diff:README.md");
  await app.press(`${center}label:Docs 1`);
  await app.waitFor("text:Revalidated readme change");
  expect(app.texts().join(" ")).toContain("ws.diff:README.md");
});

test("the sidebar keeps the category when returning from a diff and labels the commit's full scope", async () => {
  const app = await openScenario("changes", "task-workspace");
  await app.press("label:Code 3");
  await app.press("label:View diffs");
  await app.waitFor("id:workspace-diff");
  expect(app.shows("label:login.ts  +2 −1")).toBe(true);
  expect(app.shows("label:README.md  +1 −1")).toBe(false);
  await app.press("id:workspace-back");
  await app.waitFor("label:Uncommitted 3");
  expect(app.shows("label:README.md")).toBe(false);
  await app.type("label:Commit message", "Update login");
  expect(app.shows("label:Commit all changes")).toBe(true);
  await app.press("label:Search changes");
  await app.type("label:Filter changes", "readme");
  await app.waitFor("text:No changes match");
  await app.press("label:Docs 1");
  await app.waitFor("label:README.md");
  await app.keyboard.press("escape");
  await app.press("label:All 4");
  await app.waitFor("label:Commit changes");
});

test("a single category needs no filter and comparison stays available after refresh", async () => {
  const app = await openScenario("compare-diverged", "task-workspace");
  await app.waitFor("label:Committed 1");
  expect(app.shows("label:All 1")).toBe(false);
  expect(app.shows("label:Docs 1")).toBe(false);
  await app.press("label:Fetch remote");
  await app.waitFor("label:Committed 0");
  expect(app.shows("label:Fetch remote")).toBe(true);
  expect(app.shows("text:No changes match")).toBe(false);
  expect(app.shows("label:Docs 1")).toBe(false);
});

test("no matches keeps branch controls and lets one click clear both filters", async () => {
  const app = await openChanges();
  await app.press(`${panel}label:测试 2`);
  await app.press(`${panel}label:搜索更改`);
  await app.type(`${panel}label:筛选更改`, "README");
  await app.waitFor(`${panel}text:没有匹配的更改`);
  expect(app.shows(`${panel}label:刷新远端`)).toBe(true);
  expect(app.shows(`${panel}label:代码 0`)).toBe(false);
  await app.press(`${panel}label:清除筛选`);
  await app.waitFor(`${panel}label:未提交 4`);
  expect(app.shows(`${panel}label:筛选更改`)).toBe(false);
});

test("multi-repository search leaves the actual commit target visible for button and Enter", async () => {
  const app = await openScenario("twins", "task-workspace");
  await app.press(`${panel}label:Search changes`);
  await app.type(`${panel}label:Filter changes`, "api/");
  await app.waitFor(`${panel}label:api/src/login.ts`);
  expect(app.shows(`${panel}label:web/src/login.ts`)).toBe(false);
  for (const method of ["button", "enter"]) {
    await app.type(`${panel}label:Commit message`, method);
    expect(app.shows(`${panel}text:Commit all changes in web`)).toBe(true);
    if (method === "button") {
      await app.press("id:workspace-commit");
    } else {
      await app.keyboard.press("enter");
    }
    await app.waitUntil(() => !app.shows("id:workspace-commit"));
    expect(app.texts().join(" ")).toContain(
      `taskWorkspace.commit web ${method}`,
    );
  }
  expect(app.texts().join(" ")).not.toContain("taskWorkspace.commit api");
});

test("two repositories with the same name show the exact commit directory", async () => {
  const app = await openScenario("same-names", "task-workspace");
  await app.waitFor(`${panel}label:Uncommitted 1 >> nth=1`);
  expect(app.shows(`${panel}text:Commit all changes in /w/web`)).toBe(true);
});

test("a status-only host offers classification without diff or commit actions", async () => {
  const app = await openScenario("status-only", "task-workspace");
  await app.press(`${panel}label:Code 3`);
  await app.waitFor(`${panel}label:Uncommitted 3`);
  expect(app.shows("label:Commit message")).toBe(false);
  expect(app.shows(`${panel}label:View diffs`)).toBe(false);
  expect(app.shows(`${panel}text:login.ts`)).toBe(true);
});

for (const scenario of ["filterQueue", "filterBatch"]) {
  test(`${scenario} skips work hidden by a new selection and loads it on return`, async () => {
    const app = await openScenario(scenario);
    const sent = () => app.texts().join(" ");
    await app.press(`${panel}label:View all`);
    await app.waitUntil(() => sent().includes("requested:src/0.ts"));
    await app.press(`${center}label:Docs 1`);
    await app.press("label:Finish diffs");
    await app.waitFor("text:Revalidated readme change");
    expect(sent()).not.toContain("requested:src/16.ts");
    await app.press(`${center}label:All 18`);
    await app.waitUntil(() => sent().includes("requested:src/16.ts"));
    expect(sent().split("requested:README.md").length).toBe(2);
  });
}

test("a transient refresh failure can still load the newly selected category", async () => {
  const app = await openScenario("filterRefresh");
  await app.press(`${panel}label:Code 2`);
  await app.press(`${panel}label:View diffs >> nth=0`);
  await app.waitFor("id:center-changes-left-src/login.ts-1");
  await app.press(`${panel}label:View diffs >> nth=0`);
  await app.waitUntil(() => app.texts().join(" ").includes("refresh pending"));
  await app.press(`${center}label:Docs 1`);
  await app.press("label:Finish status");
  await app.waitFor("text:Revalidated readme change");
  expect(app.shows("id:center-changes-file-src/login.ts")).toBe(false);
});

test("a refresh can empty one category without hiding the partial-list notice or trapping the reader", async () => {
  const app = await openScenario("emptyCategory");
  await app.press(`${panel}label:Docs 2`);
  await app.press(`${panel}label:View diffs >> nth=0`);
  await app.waitFor(`${center}text:No changes match`);
  expect(
    app.shows(`${center}text:Only some of the changed files are listed`),
  ).toBe(true);
  await app.press(`${center}label:Clear filters`);
  await app.waitFor("id:center-changes-left-src/login.ts-1");
  expect(app.shows(`${center}label:Docs 0`)).toBe(false);
});
