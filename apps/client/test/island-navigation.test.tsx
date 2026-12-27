import { type App, expect, open, test } from "nsh/test";

const fixture = "./fixtures/island-navigation.tsx";

const showingTask = (app: App, number: number) =>
  app.shows("id:task-chat") &&
  app.texts().some((text) => text.startsWith(`#${number} `));

const onInbox = (app: App) =>
  app.texts().some((text) => text.trim() === "waiting for you");

async function launch(
  width: number,
  height: number,
  options?: {
    urlScheme?: string;
    storage?: Record<string, string>;
    platform?: "web" | "ios" | "macos";
  },
) {
  const app = await open(fixture, {
    width,
    height,
    locale: "en-US",
    platform: options?.platform ?? "web",
    ...(options?.urlScheme !== undefined && options?.urlScheme !== ""
      ? { urlScheme: options.urlScheme }
      : {}),
    ...(options?.storage ? { storage: options.storage } : {}),
  });
  await app.waitFor("id:island-capsule");
  return app;
}

async function openIsland(app: App) {
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
}

for (const [name, width, height] of [
  ["desktop", 1440, 900],
  ["tablet", 900, 800],
  ["phone", 390, 844],
] as const) {
  test(`Island jumps to an unread task from free chat (${name})`, async () => {
    const app = await launch(width, height, {
      urlScheme: "yuki://fixture/chat?conversation=chat-free",
    });
    await app.waitFor("text:Free chat body text");
    await openIsland(app);
    await app.press("id:island-card >> label:Refactor Leader tools");
    await app.waitUntil(() => showingTask(app, 321));
    await app.waitUntil(() => !app.shows("id:island-card"));
    await app.waitFor("text:Main conversation of task-321");
    app.dispose();
  });
}

test("Island jumps to an unread task from Projects list, Project detail, Schedules, and Inbox on desktop", async () => {
  // 1. Projects list (no project detail open)
  const fromList = await launch(1440, 900, {
    urlScheme: "yuki://fixture/projects",
  });
  await fromList.waitFor("text:Alpha Project");
  await openIsland(fromList);
  await fromList.press("id:island-card >> label:Research CodeRabbit");
  await fromList.waitUntil(() => showingTask(fromList, 322));
  await fromList.waitUntil(() => !fromList.shows("id:island-card"));
  fromList.dispose();

  // 2. Inside Alpha Project detail -> jump to Beta Project's unread task #322 on Tasks page
  const fromDetail = await launch(1440, 900, {
    urlScheme: "yuki://fixture/projects",
  });
  await fromDetail.waitFor("text:Alpha Project");
  await fromDetail.press("text:Alpha Project");
  await fromDetail.waitUntil(() => !fromDetail.shows("text:Beta Project"));
  await openIsland(fromDetail);
  await fromDetail.press("id:island-card >> label:Research CodeRabbit");
  await fromDetail.waitUntil(() => showingTask(fromDetail, 322));
  await fromDetail.waitUntil(() => !fromDetail.shows("id:island-card"));
  // Backing out from #322 lands on the global Tasks page rather than Alpha Project.
  await fromDetail.press("label:Back");
  await fromDetail.waitFor("id:task-page");
  fromDetail.dispose();

  // 3. Schedules page -> unread task #321
  const fromSchedules = await launch(1440, 900, {
    urlScheme: "yuki://fixture/schedules",
  });
  await openIsland(fromSchedules);
  await fromSchedules.press("id:island-card >> label:Refactor Leader tools");
  await fromSchedules.waitUntil(() => showingTask(fromSchedules, 321));
  await fromSchedules.waitUntil(() => !fromSchedules.shows("id:island-card"));
  fromSchedules.dispose();

  // 4. Inbox page -> unread task #321 and unread group chat
  const fromPending = await launch(1440, 900, {
    urlScheme: "yuki://fixture/pending",
  });
  await fromPending.waitUntil(() => onInbox(fromPending));
  await openIsland(fromPending);
  await fromPending.press("id:island-card >> label:Refactor Leader tools");
  await fromPending.waitUntil(() => showingTask(fromPending, 321));
  expect(onInbox(fromPending)).toBe(false);
  fromPending.dispose();
});

test("Island exits task center tabs (temp session / file) to the task main conversation", async () => {
  const app = await launch(1440, 900, {
    urlScheme: "yuki://fixture/tasks",
    storage: { seedTaskTabs: "true" },
  });
  await app.waitFor("id:task-page");
  await app.press("label:List");
  await app.press("text:Refactor Leader tools");
  await app.waitFor("id:temp-session-bar");
  await app.waitFor("text:Inside task temp session body");

  // Clicking #321 in Island brings the same task back to its main conversation tab.
  await openIsland(app);
  await app.press("id:island-card >> label:Refactor Leader tools");
  await app.waitUntil(() => !app.shows("id:island-card"));
  await app.waitFor("text:Main conversation of task-321");

  // Clicking #322 in Island switches to #322 and shows its main conversation rather than its seeded file tab.
  await openIsland(app);
  await app.press("id:island-card >> label:Research CodeRabbit");
  await app.waitUntil(() => showingTask(app, 322));
  await app.waitUntil(() => !app.shows("id:island-card"));
  await app.waitFor("text:Main conversation of task-322");
  app.dispose();
});

test("Island routes unread group chat (resetting file tab), unread task temp session, and Inbox button", async () => {
  const app = await launch(1440, 900, {
    urlScheme: "yuki://fixture/chat?conversation=chat-free",
    storage: { includeTempUnread: "true", seedChatFileTab: "true" },
  });
  await app.waitFor("text:Free chat body text");

  // 1. Unread task workspace temp session opens inside its task center tab strip.
  await openIsland(app);
  await app.press("id:island-card >> label:Temp debug session");
  await app.waitUntil(() => showingTask(app, 321));
  await app.waitFor("id:temp-session-bar");
  await app.waitFor("text:Inside task temp session body");
  await app.waitUntil(() => !app.shows("id:island-card"));

  // 2. Unread normal group chat opens its main timeline instead of its seeded file tab.
  await openIsland(app);
  await app.press("id:island-card >> label:Release Channel");
  await app.waitFor("text:Unread release update");
  await app.waitUntil(() => !app.shows("id:island-card"));

  // 3. Bottom Inbox button navigates to the pending inbox page.
  await openIsland(app);
  await app.press("id:island-card >> label:Inbox");
  await app.waitUntil(() => onInbox(app));
  await app.waitUntil(() => !app.shows("id:island-card"));
  app.dispose();
});

for (const [name, width, height] of [
  ["tablet", 900, 800],
  ["phone", 390, 844],
] as const) {
  test(`Island closes Settings and jumps to unread task, chat, and Inbox (${name})`, async () => {
    const settingsMarker =
      name === "phone" ? "text:Agents and tools" : "id:settings-page";

    const taskApp = await launch(width, height, {
      urlScheme: "yuki://fixture/settings",
    });
    await taskApp.waitFor(settingsMarker);
    await openIsland(taskApp);
    await taskApp.press("id:island-card >> label:Refactor Leader tools");
    await taskApp.waitUntil(() => showingTask(taskApp, 321));
    await taskApp.waitUntil(() => !taskApp.shows(settingsMarker));
    await taskApp.waitUntil(() => !taskApp.shows("id:island-card"));
    taskApp.dispose();

    const chatApp = await launch(width, height, {
      urlScheme: "yuki://fixture/settings",
    });
    await chatApp.waitFor(settingsMarker);
    await openIsland(chatApp);
    await chatApp.press("id:island-card >> label:Release Channel");
    await chatApp.waitFor("text:Unread release update");
    await chatApp.waitUntil(() => !chatApp.shows(settingsMarker));
    await chatApp.waitUntil(() => !chatApp.shows("id:island-card"));
    chatApp.dispose();

    const inboxApp = await launch(width, height, {
      urlScheme: "yuki://fixture/settings",
    });
    await inboxApp.waitFor(settingsMarker);
    await openIsland(inboxApp);
    await inboxApp.press("id:island-card >> label:Inbox");
    await inboxApp.waitUntil(() => onInbox(inboxApp));
    await inboxApp.waitUntil(() => !inboxApp.shows(settingsMarker));
    await inboxApp.waitUntil(() => !inboxApp.shows("id:island-card"));
    inboxApp.dispose();
  });
}
