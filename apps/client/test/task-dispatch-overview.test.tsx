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

test("changing chat width in Settings resizes an open task conversation", async () => {
  const app = await open(workspaceFixture, {
    width: 1920,
    height: 1024,
    locale: "zh-CN",
    reducedMotion: true,
  });
  await app.waitFor("id:leader-tasks");
  await app.press("label:打开任务总览");
  await app.waitFor("id:overview-row-t-182");
  await app.press("id:overview-row-t-182");
  const messages = "id:task-chat >> id:conversation-messages";
  await app.waitFor(messages);
  for (const [choice, width] of [
    ["窄", 632],
    ["舒适", 752],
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
    expect(app.layout(messages)!.width).toBe(width);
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

test("the pixels plugin tracks the executor, separates tasks on one runtime and opens the exact match", async () => {
  const app = await open(workspaceFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1",
  });
  await app.waitFor("id:overview-row-t-182");
  await app.press("label:pixels");
  await app.waitFor("id:pixel-task-t-191");
  expect(app.shows("id:pixel-runtime-t-184-claude")).toBe(true);
  expect(app.shows("id:pixel-runtime-t-191-claude")).toBe(true);
  expect(app.shows("id:pixel-unbranded-t-193")).toBe(true);
  const logo = app.layout("id:pixel-runtime-t-191-claude")!;
  const shirt = app.layout("text:191")!;
  const room = app.layout("id:pixel-room")!;
  expect(logo.y + logo.height).toBeLessThanOrEqual(shirt.y);
  expect(logo.y).toBeGreaterThan(room.y);
  expect(shirt.y + shirt.height).toBeLessThan(room.y + room.height);
  expect(shirt.x).toBeGreaterThan(room.x);
  expect(shirt.x + shirt.width).toBeLessThan(room.x + room.width);
  expect(app.shows("text:191")).toBe(true);
  expect(app.shows("text:184")).toBe(true);
  expect(app.shows("id:pixel-hand-t-184")).toBe(true);
  expect(app.shows("id:pixel-hand-t-191")).toBe(false);
  await app.press("label:Simulate reassign t-191");
  await app.waitFor("id:pixel-runtime-t-191-cursor");
  expect(app.shows("id:pixel-hand-t-191")).toBe(true);
  await app.type("label:Search tasks", "layerfs #191");
  expect(app.shows("id:pixel-task-t-184")).toBe(false);
  await app.press("id:pixel-task-t-191");
  await app.waitFor(
    "text:Working on #191: Stream incremental checkpoint deltas during active turns",
  );
  await app.press("label:Back");
  await app.waitFor("id:pixel-task-t-191");
  await app.press("label:pixels");
  await app.waitFor("id:overview-row-t-191");
  expect(app.shows("id:overview-row-t-184")).toBe(false);
});

test("clearing attention keeps a running worker, then acceptance moves the task into history", async () => {
  const app = await open(workspaceFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1&scenario=single",
  });
  await app.waitFor("id:overview-pixel-toggle");
  await app.press("id:overview-pixel-toggle");
  await app.waitFor("id:pixel-runtime-t-101-codex");
  await app.press("label:completed");
  await app.waitFor("id:pixel-hand-t-101");
  await app.press("label:running");
  await app.waitFor("label:Needs you · 0");
  expect(app.shows("label:Running · 1")).toBe(true);
  expect(app.shows("id:pixel-hand-t-101")).toBe(false);
  expect(app.shows("id:pixel-task-t-101")).toBe(true);
  await app.press("label:completed");
  await app.press("label:Accept");
  await app.waitFor("id:overview-row-t-101");
  expect(app.shows("id:pixel-task-t-101")).toBe(false);
  expect(app.shows("label:Done today · 1")).toBe(true);
  await app.type("label:Search tasks", "#150");
  await app.waitFor("id:overview-row-t-150");
  expect(app.shows("id:pixel-task-t-150")).toBe(false);
  await app.press("id:overview-pixel-toggle");
});

test("the pixels plugin keeps workers above the active conversation on a narrow dark phone", async () => {
  const app = await open(pageFixture, {
    width: 320,
    height: 820,
    locale: "zh-CN",
    colorScheme: "dark",
    reducedMotion: true,
  });
  await app.waitFor("label:pixels");
  await app.press("label:pixels");
  await app.waitFor("id:pixel-task-t-182");
  const first = app.layout("id:pixel-task-t-182")!;
  const second = app.layout("id:pixel-task-t-192")!;
  expect(first.x + first.width).toBeLessThanOrEqual(second.x);
  expect(second.x + second.width).toBeLessThanOrEqual(320);
  await app.press("id:pixel-task-t-182");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  expect(app.viewStyle("id:task-chat")?.backgroundColor).toBe(
    `${palette("dark", "default").canvas}ff`,
  );
  const room = app.layout("id:pixel-room")!;
  const chat = app.layout("id:task-chat")!;
  expect(room.y + room.height).toBeLessThanOrEqual(chat.y);
  expect(chat.x + chat.width).toBeLessThanOrEqual(320);
  await app.press("id:pixel-index-t-180");
  await app.waitFor("id:pixel-task-t-180");
  expect(app.accessibility("id:pixel-task-t-180")?.selected).toBe(true);
  await app.press("id:office-camera");
  await app.waitFor("label:俯视");
  await app.press("label:返回");
  await app.waitFor("label:搜索任务");
  await app.type("label:搜索任务", "#191");
  await app.waitFor("id:pixel-task-t-191");
  expect(app.shows("id:pixel-task-t-182")).toBe(false);
  await app.press("label:pixels");
});

test("selecting a worker keeps the office beside its conversation and switches by task id", async () => {
  const app = await open(pageFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    reducedMotion: true,
  });
  await app.waitFor("id:overview-pixel-toggle");
  await app.press("id:overview-pixel-toggle");
  await app.waitFor("id:pixel-task-t-191");
  expect(app.shows("id:task-chat")).toBe(false);
  await app.press("id:pixel-task-t-191");
  await app.waitFor(
    "text:Working on #191: Stream incremental checkpoint deltas during active turns",
  );
  expect(app.shows("id:pixel-task-t-182")).toBe(true);
  await app.type("label:Message", "Keep this draft on task 191");
  expect(app.texts().join("\n")).toContain("Keep this draft on task 191");
  const room = app.layout("id:pixel-room")!;
  const chat = app.layout("id:task-chat")!;
  expect(app.viewStyle("id:task-chat")?.backgroundColor).toBe(
    `${palette("light", "default").canvas}ff`,
  );
  expect(room.x + room.width).toBeLessThanOrEqual(chat.x);
  expect(app.accessibility("id:pixel-task-t-191")?.selected).toBe(true);
  await app.press("id:pixel-task-t-182");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  expect(
    app.shows(
      "text:Working on #191: Stream incremental checkpoint deltas during active turns",
    ),
  ).toBe(false);
  expect(app.texts().join("\n")).not.toContain("Keep this draft on task 191");
  expect(app.layout("id:pixel-room")?.width).toBe(room.width);
  await app.press("id:pixel-index-t-191");
  await app.waitFor(
    "text:Working on #191: Stream incremental checkpoint deltas during active turns",
  );
  expect(app.texts().join("\n")).toContain("Keep this draft on task 191");
  await app.type("label:Search tasks", "#191");
  expect(app.shows("id:pixel-index-t-182")).toBe(false);
  await app.press("label:Full task");
  expect(app.shows("id:pixel-room")).toBe(false);
  expect(app.shows("id:task-chat")).toBe(true);
  await app.press("label:Back");
  await app.waitFor("id:pixel-room");
  expect(app.shows("id:task-chat")).toBe(false);
  await app.press("id:overview-pixel-toggle");
});

test("a reply from the office goes only to the selected execution conversation", async () => {
  const app = await open(workspaceFixture, {
    width: 1220,
    height: 820,
    locale: "en-US",
    reducedMotion: true,
    urlScheme: "yuki://fixture/?tasksOnly=1&controls=1",
  });
  await app.waitFor("id:overview-pixel-toggle");
  await app.press("id:overview-pixel-toggle");
  await app.waitFor("id:pixel-task-t-191");
  await app.press("id:pixel-task-t-191");
  await app.waitFor("id:pixel-index-t-182");
  await app.press("id:pixel-index-t-182");
  await app.waitFor(
    "text:Working on #182: Render honeycomb agent workstations & status conduits",
  );
  await app.type("label:Message", "Please check the layout");
  await app.press("label:Send");
  const sent = () =>
    app.texts().join("\n").split("conversations.send:").slice(1);
  await app.waitUntil(() => sent().length > 0);
  expect(sent().length).toBe(1);
  expect(sent()[0]).toContain('"conversationId":"exec-t-182"');
  expect(sent()[0]).toContain('"text":"Please check the layout"');
  await app.press("label:Back");
  await app.press("id:overview-pixel-toggle");
});

test("the office needs both plugin support and a registered view", async () => {
  for (const flag of ["legacy", "noOffice"]) {
    const app = await open(workspaceFixture, {
      width: 1220,
      height: 820,
      locale: "en-US",
      reducedMotion: true,
      urlScheme: "yuki://fixture/?tasksOnly=1&" + flag,
    });
    await app.waitFor("id:overview-row-t-191");
    expect(app.shows("id:overview-pixel-toggle")).toBe(false);
    await app.press("id:overview-row-t-191");
    await app.waitFor("id:task-chat");
    expect(app.shows("id:pixel-room")).toBe(false);
    app.dispose();
  }
});

for (const width of [390, 1220]) {
  test(`disabling the view preserves the open conversation, draft, search and device preference at ${width}px`, async () => {
    const app = await open(workspaceFixture, {
      width,
      height: 820,
      locale: "en-US",
      reducedMotion: true,
      urlScheme: "yuki://fixture/?tasksOnly=1&controls=1&pluginControl=1",
    });
    await app.waitFor("id:overview-pixel-toggle");
    await app.press("id:overview-pixel-toggle");
    await app.type("label:Search tasks", "#191");
    await app.press("id:pixel-task-t-191");
    await app.waitFor("label:Message");
    await app.type("label:Message", "Draft while switching views");
    await app.press("label:Toggle plugin");
    await app.waitUntil(() => !app.shows("id:pixel-room"));
    expect(app.shows("id:task-chat")).toBe(true);
    expect(app.texts().join("\n")).toContain("Draft while switching views");
    await app.press("label:Back");
    await app.waitFor("id:overview-row-t-191");
    expect(app.shows("id:overview-pixel-toggle")).toBe(false);
    expect(app.shows("id:overview-row-t-182")).toBe(false);
    await app.press("label:Toggle plugin");
    await app.waitFor("id:pixel-task-t-191");
    expect(app.shows("id:pixel-task-t-182")).toBe(false);
    await app.press("id:overview-pixel-toggle");
    app.dispose();
  });
}
