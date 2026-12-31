import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";
import { test as asyncTest } from "./async-test";

const workspaceFixture = "./fixtures/task-dispatch-overview.tsx";
const pageFixture = "./fixtures/task-dispatch-page.tsx";

async function openOverviewFromLeader(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("id:leader-panel-tabs >> label:任务");
  await app.press("id:leader-panel-tabs >> label:任务");
  await app.waitFor("id:leader-tasks");
  await app.press("label:打开任务总览");
  await app.waitFor("id:task-overview");
}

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

test("changing chat width in Settings resizes an open task conversation", async () => {
  const app = await open(workspaceFixture, {
    width: 1920,
    height: 1024,
    locale: "zh-CN",
    reducedMotion: true,
  });
  await openOverviewFromLeader(app);
  await app.waitFor("id:overview-row-t-182");
  await app.press("id:overview-row-t-182");
  const messages = "id:task-chat >> id:conversation-messages";
  await app.waitFor(messages);
  for (const [choice, width] of [
    ["窄", 632],
    ["舒适", 832],
    ["标准", 992],
  ] as const) {
    await app.press("label:设置");
    await app.press("text:外观");
    await app.press("label:聊天内容宽度");
    await app.press(`label:${choice}`);
    await app.press("id:settings-page >> label:返回");
    await app.waitFor(messages);
    // The preference is on, but this task has fewer than four prompts.
    expect(app.count("id:task-chat >> id:conversation-outline")).toBe(0);
    expect(expectPresent(app.layout(messages)).width).toBe(width);
  }
  app.dispose();
});

test("opens from Leader, goes straight to review and returns to the same queue", async () => {
  const app = await open(workspaceFixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    colorScheme: "dark",
  });
  await openOverviewFromLeader(app);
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

for (const width of [390, 600, 1220]) {
  asyncTest(
    `task rows show the review status in Chinese at ${width}px`,
    async () => {
      const app = await open(pageFixture, {
        width,
        height: 820,
        locale: "zh-CN",
        reducedMotion: true,
      });
      const row = "id:overview-row-t-182";
      await app.waitFor(row);
      expect(app.accessibility(row)?.label).toContain("审核中");
      // Phones show the overview rows directly, with no separate list tab.
      if (width >= 600) {
        await app.press("label:列表");
        const title = "Render honeycomb agent workstations & status conduits";
        await app.waitFor(`text:${title}`);
        expect(app.shows(`label:${title} >> text:审核中`)).toBe(true);
      }
      app.dispose();
    },
  );
}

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
      const first = expectPresent(app.layout("id:overview-row-t-182"));
      const second = expectPresent(app.layout("id:overview-row-t-192"));
      expect(first.y + first.height).toBeLessThanOrEqual(second.y);
      expect(first.height).toBeGreaterThanOrEqual(44);
      expect(first.x + first.width).toBeLessThanOrEqual(width);
      const input = expectPresent(app.layout("label:Search tasks"));
      const status = expectPresent(app.layout("label:All statuses"));
      expect(input.width).toBeGreaterThan(100);
      expect(input.x + input.width).toBeLessThanOrEqual(status.x);
      expect(status.x + status.width).toBeLessThanOrEqual(width);
      expect(app.shows("id:overview-hours")).toBe(width >= 600);
      if (width >= 600) {
        const heading = expectPresent(app.layout("text:Done today"));
        const start = expectPresent(app.layout("text:00"));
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

test("task statistics are part of the overview and keep search and navigation", async () => {
  const app = await open(pageFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    reducedMotion: true,
  });
  await app.waitFor("id:overview-row-t-182");
  expect(app.shows("label:Statistics")).toBe(true);
  expect(app.shows("label:pixels")).toBe(false);
  await app.press("label:Statistics");
  await app.waitFor("id:timing-row-t-182");
  expect(app.shows("id:timing-rank-kai")).toBe(true);
  expect(app.shows("id:timing-longest-t-180")).toBe(true);
  expect(app.shows("id:timing-runs >> text:24 min")).toBe(true);
  const run = expectPresent(app.layout("id:timing-run-t-182"));
  const wait = expectPresent(app.layout("id:timing-wait-t-182"));
  expect(run.width).toBeGreaterThan(0);
  expect(run.x + run.width).toBeLessThanOrEqual(wait.x + 1);
  expect(wait.width).toBeGreaterThan(run.width);
  expect(app.shows("id:timing-run-t-201")).toBe(false);
  expect(app.shows("id:needs-hero-approve")).toBe(true);
  await app.type("label:Search tasks", "layerfs #191");
  expect(app.shows("id:timing-row-t-182")).toBe(false);
  expect(app.shows("id:timing-row-t-191")).toBe(true);
  expect(app.shows("id:needs-hero-approve")).toBe(false);
  expect(app.shows("id:timing-rank-kai")).toBe(false);
  expect(app.shows("id:timing-longest-t-191")).toBe(true);
  expect(app.shows("id:timing-pending >> text:1")).toBe(true);
  await app.press("id:timing-row-t-191");
  await app.waitFor(
    "text:Working on #191: Stream incremental checkpoint deltas during active turns",
  );
  await app.press("label:Back");
  await app.waitFor("id:timing-row-t-191");
  await app.press("label:Statistics");
  await app.waitFor("id:overview-row-t-191");
  expect(app.shows("id:overview-row-t-182")).toBe(false);
});

test("statistics follow the project scope and an acceptance uses the current delivery id", async () => {
  const app = await open(pageFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    urlScheme: "yuki://fixture/?controls=1",
  });
  await app.waitFor("id:overview-statistics");
  await app.press("id:overview-statistics");
  await app.press("label:Project");
  await app.press("label:LayerFS");
  await app.waitFor("id:timing-pending >> text:0");
  expect(app.shows("id:timing-rank-kai")).toBe(false);
  expect(app.shows("id:timing-runs >> text:Latest runs · 1")).toBe(true);
  expect(app.shows("id:timing-runs >> text:24 min")).toBe(true);
  await app.press("label:Remove Project: LayerFS");
  await app.waitFor("id:needs-hero-approve");
  await app.press("id:needs-hero-approve");
  await app.waitFor("id:timing-pending >> text:0");
  expect(app.texts().join(" ")).toContain("Accepted ·");
  expect(app.shows("id:needs-hero-approve")).toBe(false);
  const calls = app.texts().join(" ");
  expect(calls).toContain(
    'inbox.review:{"taskId":"t-182","id":"review:move-182:report-182"',
  );
  expect(calls).toContain('"decision":"accept"');
  expect(calls).not.toContain("tasks.update:");
});

test("statistics prioritize accumulated review time even when a delivery just returned from later", async () => {
  const app = await open(pageFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?scenario=reviews&controls=1",
  });
  await app.waitFor("id:overview-statistics");
  await app.press("id:overview-statistics");
  await app.waitFor("id:timing-pending >> text:3");
  expect(app.shows("id:timing-row-t-205 >> text:33 min")).toBe(true);
  expect(app.shows("id:timing-row-t-205 >> text:15 min")).toBe(true);
  const kai = expectPresent(app.layout("id:timing-rank-kai"));
  const mira = expectPresent(app.layout("id:timing-rank-mira"));
  expect(kai.y).toBeLessThan(mira.y);
  expect(mira.y).toBeLessThan(
    expectPresent(app.layout("id:timing-rank-ada")).y,
  );
  await app.press("id:needs-hero-approve");
  await app.waitFor("id:timing-pending >> text:2");
  expect(app.shows("id:timing-rank-kai")).toBe(false);
  expect(app.shows("id:timing-rank-mira")).toBe(true);
  await app.waitFor(
    "id:needs-hero-title >> text:#205 Restore the last project filter",
  );
  expect(app.shows("id:needs-hero-meta >> text:33 min")).toBe(true);
  expect(app.shows("id:timing-later >> text:Total 35 min")).toBe(true);
  expect(app.texts().join(" ")).toContain('inbox.review:{"taskId":"t-182"');
  await app.press("id:timing-longest-t-180");
  await app.waitFor(
    "text:Working on #180: Orchestrate multi-project dispatch pipeline",
  );
});

test("the timeline selects one delivery, later removes it from pending without hiding background work", async () => {
  const app = await open(pageFixture, {
    width: 1220,
    height: 1250,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?scenario=reviews&controls=1",
  });
  await app.waitFor("id:overview-statistics");
  await app.press("id:overview-statistics");
  await app.waitFor("id:timing-pending >> text:3");
  expect(app.shows("id:needs-queue")).toBe(false);
  expect(app.shows("id:timing-later >> text:1")).toBe(true);
  expect(app.shows("id:timing-row-t-207")).toBe(false);
  await app.press("id:timing-row-t-205");
  await app.press("id:needs-hero-later");
  await app.waitFor("id:timing-pending >> text:2");
  expect(app.texts().join(" ")).toContain(
    'tasks.update:{"taskId":"t-205","status":"later"}',
  );
  expect(app.shows("id:timing-later >> text:2")).toBe(true);
  expect(app.shows("id:timing-rank-mira")).toBe(false);
  expect(app.shows("id:timing-group-later >> text:1 running")).toBe(true);
  await app.press("id:timing-group-later");
  await app.waitFor("id:timing-row-t-205");
  expect(app.shows("id:timing-run-t-207")).toBe(true);
  expect(app.shows("id:timing-later-t-207")).toBe(true);
  await app.press("id:timing-group-later");
  await app.press("id:timing-later");
  await app.waitFor("id:timing-row-t-207");
  expect(app.shows("id:timing-row-t-182")).toBe(false);
  await app.press("id:timing-pending");
  await app.waitFor("id:timing-row-t-182");
  expect(app.shows("id:timing-group-later")).toBe(false);
  await app.press("id:timing-pending");
  await app.waitFor("id:timing-group-later");
  await app.type("label:Search tasks", "#205");
  await app.waitFor("id:timing-row-t-205");
  expect(app.shows("id:needs-hero-approve")).toBe(false);
});

test("statistics show only wait times when the host lacks inbox.review", async () => {
  const app = await open(pageFixture, {
    width: 390,
    height: 820,
    locale: "en-US",
    urlScheme: "yuki://fixture/?legacy",
  });
  await app.waitFor("id:overview-statistics");
  await app.press("id:overview-statistics");
  await app.waitFor("id:timing-wait-t-182");
  expect(app.shows("label:Review")).toBe(false);
  await app.press("label:Wait times");
  await app.waitFor("id:timing-rank-kai");
  expect(app.shows("id:needs-hero-approve")).toBe(false);
  expect(app.shows("id:needs-hero-open")).toBe(false);
});

for (const width of [320, 600]) {
  test(`statistics keep the timeline and feedback form usable at ${width}px`, async () => {
    const app = await open(pageFixture, {
      width,
      height: 820,
      locale: "zh-CN",
      colorScheme: "dark",
      reducedMotion: true,
      urlScheme: "yuki://fixture/?controls=1",
    });
    await app.waitFor("id:overview-statistics");
    await app.press("id:overview-statistics");
    await app.waitFor("id:timing-wait-t-182");
    expect(app.shows("id:timing-pending >> text:审核中")).toBe(true);
    const track = expectPresent(app.layout("id:timing-wait-t-182"));
    expect(track.width).toBeGreaterThan(0);
    expect(track.x + track.width).toBeLessThanOrEqual(width);
    expect(expectPresent(app.layout("id:timing-list")).height).toBeGreaterThan(
      100,
    );
    expect(expectPresent(app.layout("id:timing-later")).clipped).toBe(false);
    await app.press("label:验收交付");
    await app.waitFor("id:needs-hero-open");
    await app.press("id:needs-hero-open");
    await app.waitFor("id:needs-drawer-return-toggle");
    await app.press("id:needs-drawer-return-toggle");
    await app.type("label:哪里需要修改？", "请补充测试");
    await app.press("id:needs-drawer-return-submit");
    await app.waitFor("id:timing-pending >> text:0");
    expect(app.texts().join(" ")).toContain(
      '"decision":"return","feedback":"请补充测试"',
    );
    await app.waitFor("id:timing-run-t-182");
    expect(app.shows("id:timing-rank-kai")).toBe(false);
  });
}
