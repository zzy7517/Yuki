import { expect, open, test } from "nsh/test";
import { space } from "../src/components/tokens";

// Desktop sidebar: the Chat row is the Leader's when the host has one, and
// Tasks starts open on the two most recently touched unarchived tasks.

const fixture = "./fixtures/sidebar-tasks.tsx";

async function sidebar(
  mode = "leader",
  options: { width?: number; height?: number; locale?: string } = {},
) {
  const app = await open(fixture, {
    platform: "web",
    width: options.width ?? 1440,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    urlScheme: `eta://fixture/sidebar-tasks/${mode}`,
  });
  await app.waitFor("id:desktop-sidebar");
  return app;
}

test("a Leader host has no Chat row, expanded or collapsed, and no gap where it was", async () => {
  const app = await sidebar();
  await app.waitFor("id:global-leader-row");
  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  expect(app.shows("label:Chat")).toBe(false);
  const mark = app.layout("id:sidebar-mark")!;
  const projects = app.layout("id:sidebar-nav-icon-projects")!;
  // One nav row is about 32px. A leftover Chat row or an empty slot would
  // push Projects down by that much past the wordmark.
  expect(projects.y - (mark.y + mark.height)).toBeLessThan(space[40]);

  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  expect(app.shows("label:Chat")).toBe(false);
  await app.press("label:Tasks");
  await app.waitFor("text:nav:tasks");
});

test("a host without a Leader keeps the Chat row", async () => {
  const app = await sidebar("legacy");
  await app.waitFor("id:sidebar-nav-icon-chat");
  expect(app.shows("label:Chat")).toBe(true);
  expect(app.shows("id:global-leader-row")).toBe(false);
  await app.press("label:Chat");
  await app.waitFor("text:nav:chat");
});

test("Tasks starts expanded on the two latest unarchived tasks", async () => {
  const app = await sidebar();
  await app.waitFor("id:sidebar-recent-task-newest");
  expect(app.shows("id:sidebar-recent-task-middle")).toBe(true);
  expect(app.shows("id:sidebar-recent-task-older")).toBe(false);
  expect(app.shows("id:sidebar-recent-task-filed")).toBe(false);
  expect(app.accessibility("label:Collapse tasks")?.expanded).toBe(true);
  // Still on the Leader. The task list has not been opened.
  expect(app.shows("text:nav:chat")).toBe(true);
});

test("zero and one task draw that many rows", async () => {
  const none = await sidebar("none");
  await none.waitFor("id:sidebar-tasks-section");
  expect(none.shows("id:sidebar-recent-task-only")).toBe(false);
  expect(none.count("id:sidebar-recent-task-newest")).toBe(0);
  expect(none.accessibility("label:Collapse tasks")?.expanded).toBe(true);

  const one = await sidebar("one");
  await one.waitFor("id:sidebar-recent-task-only");
  expect(one.shows("id:sidebar-recent-task-newest")).toBe(false);
});

test("a tie on activity keeps the higher task number first", async () => {
  const app = await sidebar("tie");
  await app.waitFor("id:sidebar-recent-task-high");
  expect(app.shows("id:sidebar-recent-task-mid")).toBe(true);
  expect(app.shows("id:sidebar-recent-task-low")).toBe(false);
  const high = app.layout("id:sidebar-recent-task-high")!;
  const mid = app.layout("id:sidebar-recent-task-mid")!;
  expect(high.y).toBeLessThan(mid.y);
});

test("a row opens that task, and the title opens the list without folding", async () => {
  const app = await sidebar();
  await app.waitFor("id:sidebar-recent-task-newest");
  await app.press("id:sidebar-recent-task-middle");
  await app.waitFor("text:opened:middle");
  expect(app.shows("text:nav:tasks")).toBe(true);
  expect(app.accessibility("id:sidebar-recent-task-middle")?.selected).toBe(
    true,
  );

  await app.press("label:Tasks");
  await app.waitFor("text:nav:tasks");
  expect(app.shows("id:sidebar-recent-task-newest")).toBe(true);
  expect(app.shows("id:sidebar-recent-task-middle")).toBe(true);
});

test("folding stays folded when a task is touched, and expands again on the new order", async () => {
  const app = await sidebar();
  await app.waitFor("id:sidebar-recent-task-newest");
  await app.press("label:Collapse tasks");
  expect(app.shows("id:sidebar-recent-task-newest")).toBe(false);
  expect(app.accessibility("label:Expand tasks")?.expanded).toBe(false);

  await app.press("label:Touch older");
  expect(app.shows("id:sidebar-recent-task-older")).toBe(false);
  expect(app.shows("id:sidebar-recent-task-newest")).toBe(false);

  await app.press("label:Expand tasks");
  await app.waitFor("id:sidebar-recent-task-older");
  expect(app.shows("id:sidebar-recent-task-newest")).toBe(true);
  expect(app.shows("id:sidebar-recent-task-middle")).toBe(false);
  const older = app.layout("id:sidebar-recent-task-older")!;
  const newest = app.layout("id:sidebar-recent-task-newest")!;
  expect(older.y).toBeLessThan(newest.y);
});

test("tasks that arrive after the empty start show on their own, still on the Leader", async () => {
  const app = await sidebar("late");
  await app.waitFor("id:sidebar-tasks-section");
  expect(app.shows("id:sidebar-recent-task-newest")).toBe(false);
  expect(app.shows("text:nav:chat")).toBe(true);
  await app.press("label:Deliver tasks");
  await app.waitFor("id:sidebar-recent-task-newest");
  expect(app.shows("id:sidebar-recent-task-middle")).toBe(true);
  expect(app.shows("id:sidebar-recent-task-older")).toBe(false);
  expect(app.shows("text:nav:chat")).toBe(true);
});

test("the Leader row returns from Projects, Inbox and Tasks", async () => {
  const app = await sidebar();
  await app.waitFor("id:global-leader-row");

  await app.press("label:Projects");
  await app.waitFor("text:nav:projects");
  await app.press("id:global-leader-row");
  await app.waitFor("text:nav:chat");

  // The expanded Inbox title folds; the collapsed rail is what opens the page.
  await app.press("label:Collapse sidebar");
  await app.press("label:Inbox");
  await app.waitFor("text:nav:pending");
  await app.press("label:Expand sidebar");
  await app.press("id:global-leader-row");
  await app.waitFor("text:nav:chat");

  await app.press("label:Tasks");
  await app.waitFor("text:nav:tasks");
  await app.press("id:global-leader-row");
  await app.waitFor("text:nav:chat");
  expect(app.shows("text:opened:leader-chat")).toBe(true);
});

test("Chinese copy names the fold and does not name a Chat row", async () => {
  const app = await sidebar("leader", { locale: "zh-CN" });
  await app.waitFor("label:收起任务");
  expect(app.shows("label:聊天")).toBe(false);
  expect(app.shows("label:任务")).toBe(true);
  await app.press("label:收起任务");
  await app.waitFor("label:展开任务");
});
