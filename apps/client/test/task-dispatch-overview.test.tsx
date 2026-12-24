import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const workspaceFixture = "./fixtures/task-dispatch-overview.tsx";
const pageFixture = "./fixtures/task-dispatch-page.tsx";

test("finds an exact number among 215 completed tasks", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/?tasksOnly=1&scenario=crowded",
  });
  await app.waitFor("label:Search tasks");
  await app.type("label:Search tasks", "#21");
  expect(app.shows("text:历史已完成任务 #21")).toBe(true);
  expect(app.shows("text:历史已完成任务 #210")).toBe(false);
  await app.press("text:历史已完成任务 #21");
  await app.waitFor("text:Working on #21: 历史已完成任务 #21");
});

test("opens from Leader, goes straight to review and returns to the same queue", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "dark",
  });
  await app.waitFor("id:leader-tasks");
  await app.press("label:打开任务总览");
  await app.waitFor("id:task-overview");
  expect(app.accessibility("label:总览")?.selected).toBe(true);
  expect(app.shows("label:列表")).toBe(true);
  expect(app.shows("label:看板")).toBe(false);
  expect(app.shows("label:计划")).toBe(false);
  await app.press("label:待我处理 · 3");
  expect(app.shows("id:overview-row-t-191")).toBe(false);
  await app.press("id:overview-row-t-182");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  await app.press("label:返回");
  await app.waitFor("id:task-overview");
  expect(app.accessibility("id:overview-attention")?.selected).toBe(true);
});

test("combines title, project and status, including archived hits without clearing the live counters", async () => {
  const app = await open(pageFixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:task-overview");
  await app.press("label:Project");
  await app.press("label:LayerFS");
  await app.press("label:All statuses");
  await app.press("label:Blocked");
  expect(app.shows("id:overview-row-t-192")).toBe(true);
  expect(app.shows("id:overview-row-t-191")).toBe(false);
  await app.type("label:Search tasks", "setsuna");
  await app.waitFor("text:No tasks match “setsuna”");
  expect(app.shows("label:Needs you · 1")).toBe(true);
  await app.press("text:Clear search");
  expect(app.shows("id:overview-row-t-192")).toBe(true);
  await app.press("label:Remove Project: LayerFS");
  await app.press("label:Blocked");
  await app.press("label:All statuses");
  await app.type("label:Search tasks", "SETsuna protocol");
  expect(app.shows("id:overview-row-t-181")).toBe(true);
  expect(app.shows("id:overview-row-t-182")).toBe(false);
  await app.press("label:Clear search");
  await app.type("label:Search tasks", "#150");
  await app.waitFor("id:overview-row-t-150");
  expect(app.shows("label:Needs you · 3")).toBe(true);
  await app.press("id:overview-row-t-150");
  await app.waitFor("text:Working on #150: Initial task board prototype");
});

test("follows real run, review and acceptance changes without losing the last cleared queue", async () => {
  const app = await open(workspaceFixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1&scenario=single",
  });
  await app.waitFor("label:Running · 1");
  await app.press("label:queued");
  await app.waitFor("label:Running · 0");
  expect(app.shows("label:Waiting · 1")).toBe(true);
  await app.press("label:completed");
  await app.waitFor("label:Needs you · 1");
  expect(app.shows("label:Done today · 0")).toBe(true);
  await app.press("id:overview-attention");
  await app.press("label:Accept");
  await app.waitFor("text:Nothing needs you right now");
  expect(app.shows("label:Done today · 1")).toBe(true);
  await app.press("label:See today’s deliveries");
  expect(app.shows("id:overview-row-t-101")).toBe(true);
  await app.press("label:running");
  await app.waitFor("label:Done today · 0");
  expect(app.shows("id:overview-row-t-101")).toBe(false);
});

test("keeps only Overview, List and Archived available without Board or Plan", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1",
  });
  await app.waitFor("id:task-overview");
  // Board and Plan views are removed; Overview, List, and Archived remain intact.
  expect(app.shows("label:Overview")).toBe(true);
  expect(app.shows("label:List")).toBe(true);
  expect(app.shows("label:Board")).toBe(false);
  expect(app.shows("label:Plan")).toBe(false);
  await app.press("label:List");
  await app.waitFor("text:Not part of anything");
  await app.press("label:Archived 1");
  await app.waitFor("text:Initial task board prototype");
  await app.press("label:Back to list");
  await app.waitFor("text:Not part of anything");
  await app.press("label:Overview");
  await app.waitFor("id:task-overview");
  await app.press("id:overview-running");
  await app.type("label:Search tasks", "layerfs");
  await app.press("label:Archived 1");
  await app.waitFor("text:Initial task board prototype");
  await app.press("label:Back to overview");
  await app.waitFor("id:task-overview");
  expect(app.value("label:Search tasks")).toBe("layerfs");
  expect(app.accessibility("id:overview-running")?.selected).toBe(true);
  expect(app.shows("id:overview-row-t-191")).toBe(true);
});

test("keeps a way to start on an empty board", async () => {
  // Empty board: shows standard EmptyState with New task CTA.
  const empty = await open(workspaceFixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/?tasksOnly=1&scenario=empty",
  });
  await empty.waitFor("text:No tasks yet");
  expect(empty.shows("label:New task")).toBe(true);
  empty.dispose();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`keeps search, status and rows inside each viewport in ${colorScheme} mode`, async () => {
    for (const width of [1220, 600, 390, 320]) {
      const app = await open(pageFixture, {
        width,
        height: 820,
        locale: "en-US",
        colorScheme,
        reducedMotion: true,
      });
      await app.waitFor("id:overview-row-t-182");
      expect(app.viewStyle("id:task-page")?.backgroundColor).toBe(
        `${palette(colorScheme, "default").canvas}ff`,
      );
      const first = app.layout("id:overview-row-t-182")!;
      const second = app.layout("id:overview-row-t-192")!;
      expect(first.y + first.height).toBeLessThanOrEqual(second.y);
      expect(first.height).toBeGreaterThanOrEqual(44);
      expect(first.x + first.width).toBeLessThanOrEqual(width);
      const input = app.layout("label:Search tasks")!;
      const status = app.layout("label:All statuses")!;
      expect(input.width).toBeGreaterThan(100);
      expect(input.x + input.width).toBeLessThanOrEqual(status.x);
      expect(status.x + status.width).toBeLessThanOrEqual(width);
      expect(app.shows("id:overview-hours")).toBe(width >= 600);
      if (width >= 600) {
        const heading = app.layout("text:Done today")!;
        const start = app.layout("text:00")!;
        expect(heading.x + heading.width).toBeLessThanOrEqual(start.x);
      }
      await app.type("label:Search tasks", "layerfs #191");
      expect(app.shows("id:overview-row-t-191")).toBe(true);
      expect(app.shows("id:overview-row-t-180")).toBe(false);
      app.dispose();
    }
  });
}

test("tablet retains the review queue when returning from the condensed task list", async () => {
  const app = await open(pageFixture, {
    width: 600,
    height: 820,
    locale: "en-US",
  });
  await app.waitFor("id:overview-attention");
  await app.press("id:overview-attention");
  await app.press("id:overview-row-t-182");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  await app.press("label:Back");
  await app.waitFor("id:overview-row-t-182");
  expect(app.accessibility("id:overview-attention")?.selected).toBe(true);
  expect(app.shows("id:overview-row-t-180")).toBe(false);
});
