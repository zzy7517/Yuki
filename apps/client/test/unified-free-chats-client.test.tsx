import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/unified-free-chats-client.tsx";

const openAt = (width = 1440, locale: "zh-CN" | "en-US" = "zh-CN") =>
  open(fixture, {
    width,
    height: 900,
    locale,
    platform: "web",
  });

const callsText = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((line) => line.startsWith("Calls:")) ?? "Calls:").trim();

test("unified free chats panel merges unbound, project, and task free chats with search, unread aggregation, and GroupMenu across desktop/tablet/phone", async () => {
  for (const width of [1440, 940, 390]) {
    const app = await openAt(width, "zh-CN");
    await app.waitFor("text:Leader ready.");
    if (width === 390) {
      await app.press("label:返回");
    }
    await app.waitFor("id:free-chats-trigger");
    // Unread aggregates unbound (1) + project direct (2) + task-workspace (3) = 6.
    expect(app.shows("id:free-chats-unread >> text:6")).toBe(true);

    await app.press("id:free-chats-trigger");
    await app.waitFor("id:free-chats-new");
    // No legacy "临时会话" tab exists; single header "自由聊天" + permanent "+" button.
    expect(app.shows("role:tab[临时会话]")).toBe(false);
    expect(app.shows("id:free-chat-free-1")).toBe(true);
    expect(app.shows("id:free-chat-proj-chat-1 >> text:Setsuna")).toBe(true);
    expect(app.shows("id:free-chat-task-chat-1 >> text:#101 实现搜索")).toBe(
      true,
    );
    expect(app.shows("id:free-chat-task-chat-old >> text:#102 旧任务")).toBe(
      true,
    );
    expect(app.shows("id:free-chat-task-chat-old >> text:已归档")).toBe(true);

    // Unified search works by #N, project name, and session name.
    await app.type("label:搜索会话名、项目或 #任务", "#101");
    expect(app.shows("id:free-chat-task-chat-1")).toBe(true);
    expect(app.shows("id:free-chat-free-1")).toBe(false);
    expect(app.shows("id:free-chat-proj-chat-1")).toBe(false);

    // Desktop right-click opens full GroupMenu (Rename, Regenerate, Clear context, Archive) on task free chat.
    if (width === 1440) {
      await app.rightClick("id:free-chat-task-chat-1");
      await app.waitFor("role:menuitem[重命名…]");
      expect(app.shows("role:menuitem[按内容重新取名]")).toBe(true);
      expect(app.shows("role:menuitem[清理上下文…]")).toBe(true);
      expect(app.shows("role:menuitem[归档]")).toBe(true);
      await app.keyboard.press("escape");
    }

    // Clicking task free chat jumps straight to task #101 with its center tab focused!
    await app.press("id:free-chat-task-chat-1");
    await app.waitFor("text:Task free chat reply.");
    expect(app.shows("role:tab[排查日志]")).toBe(true);
    app.dispose();
  }
});

test("left sidebar two-level tree shows L1 project chats and tasks, L2 task free chats and Subagents, and exits sidebar when task completes", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("text:Leader ready.");

  // Expand project Setsuna to reveal L1 (active task #101 + project direct free chat 架构讨论).
  await app.press("label:展开「Setsuna」");
  await app.waitFor("id:project-task-t101");
  expect(app.shows("text:架构讨论")).toBe(true);

  // L2 under active task #101 shows both task free chat and Subagent with distinct markers.
  await app.waitFor("id:project-task-l2-t101");
  expect(app.shows("id:project-task-chat-task-chat-1 >> text:排查日志")).toBe(
    true,
  );
  expect(
    app.shows("id:project-task-subagent-t101-child-explore-1 >> text:Explore"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-status-t101-child-explore-1-running"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-t101-child-explore-1 >> text:运行中"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-t101-child-explore-1 >> text:子智能体"),
  ).toBe(false);

  // Completed subagent shows a done checkmark icon with a quiet right edge (no redundant text).
  expect(
    app.shows(
      "id:project-task-subagent-t101-child-done-2 >> text:Survey host core",
    ),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-status-t101-child-done-2-done"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-t101-child-done-2 >> text:已完成"),
  ).toBe(false);
  expect(
    app.shows("id:project-task-subagent-t101-child-done-2 >> text:子智能体"),
  ).toBe(false);

  // Failed subagent surfaces a failed cross icon and explicit failure label.
  expect(
    app.shows(
      "id:project-task-subagent-t101-child-failed-3 >> text:Verify lint",
    ),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-status-t101-child-failed-3-failed"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-t101-child-failed-3 >> text:失败"),
  ).toBe(true);

  // Clicking L2 Subagent opens the task and focuses the read-only Subagent center tab (unified timeline).
  await app.press("id:project-task-subagent-t101-child-explore-1");
  await app.waitFor("id:center-subagent-timeline");
  await app.waitFor("text:Checked src/search.ts successfully.");
  expect(app.shows("id:editor")).toBe(false);

  // Clicking L2 task free chat switches directly to that center tab!
  await app.press("id:project-task-chat-task-chat-1");
  await app.waitFor("text:Task free chat reply.");
  expect(app.shows("role:tab[排查日志]")).toBe(true);

  // Completing task #101 removes task + L2 from sidebar, while task free chat remains in top-bar Free Chats!
  await app.press("label:Complete 101");
  await app.waitUntil(() => !app.shows("id:project-task-t101"));
  expect(app.shows("id:project-task-l2-t101")).toBe(false);
  await app.press("id:free-chats-trigger");
  await app.waitFor("id:free-chat-task-chat-1");
});

test("left sidebar settles stale noTerminalEvent Antigravity subagents and renders stopped state cleanly when task is in_review", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("text:Leader ready.");
  await app.press("label:展开「Setsuna」");
  await app.waitFor("id:project-task-t101");

  await app.press("label:In review Antigravity");
  await app.waitFor("id:project-task-subagent-t101-agy-stale-1");

  // Even if an older host leaves a noTerminalEvent Antigravity child as "running" after
  // the parent task entered in_review, the sidebar renders a static done checkmark with no "运行中".
  expect(
    app.shows("id:project-task-subagent-status-t101-agy-stale-1-done"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-status-t101-agy-stale-1-running"),
  ).toBe(false);
  expect(
    app.shows("id:project-task-subagent-t101-agy-stale-1 >> text:运行中"),
  ).toBe(false);

  // Converged stopped Antigravity child renders stopped icon and "已停止" label.
  expect(
    app.shows("id:project-task-subagent-status-t101-agy-stopped-2-stopped"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-t101-agy-stopped-2 >> text:已停止"),
  ).toBe(true);
  expect(
    app.shows("id:project-task-subagent-t101-agy-stopped-2 >> text:运行中"),
  ).toBe(false);
});

test("persist-on-first-send drafts discard on leave for top-bar +, project +, and fork; fork matrix hides on Leader/task execution/Subagent and shows on all free chats", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("text:Leader ready.");

  // 1. Global Leader hides Fork button, and exposes unified RuntimeButton switch.
  expect(app.shows("label:分叉")).toBe(false);
  await app.waitFor("id:runtime-picker");
  expect(app.shows("id:composer-agent-name")).toBe(false);

  // 2. Top-bar "+" creates draft free chat; leaving before sending discards it via conversations.discardDraft.
  await app.press("id:free-chats-trigger");
  await app.press("id:free-chats-new");
  await app.waitFor("label:Ada");
  await app.press("label:Ada");
  await app.waitFor("text:和 Ada 聊天");
  expect(callsText(app)).toContain('"draft":true');
  // Return to Leader without sending -> discards draft-free-1!
  await app.press("id:desktop-sidebar >> label:Leader");
  await app.waitUntil(() =>
    callsText(app).includes(
      'conversations.discardDraft {"conversationId":"draft-free-1"}',
    ),
  );

  // 3. Project "+" creates draft project chat; leaving discards it.
  await app.press("label:展开「Setsuna」");
  await app.press("id:sidebar-new-topic-p1");
  await app.waitFor("label:Ben");
  await app.press("label:Ben");
  await app.waitFor("text:和 Ben 聊天");
  expect(callsText(app)).toContain("conversations.openProjectChat");
  await app.press("id:desktop-sidebar >> label:Leader");
  await app.waitUntil(() =>
    callsText(app).includes(
      'conversations.discardDraft {"conversationId":"draft-proj-2"}',
    ),
  );

  // 4. Project direct free chat shows Fork button; forking opens draft and leaving discards it.
  await app.press("id:desktop-sidebar >> label:架构讨论");
  await app.waitFor("text:Project free chat reply.");
  expect(app.shows("id:runtime-picker")).toBe(true);
  await app.waitFor("label:分叉");
  await app.press("label:分叉");
  await app.waitFor("label:创建分支对话");
  await app.press("label:创建分支对话");
  await app.waitUntil(() => callsText(app).includes("sessions.fork"));
  await app.waitFor("text:和 Ada 聊天");
  await app.press("id:desktop-sidebar >> label:Leader");
  await app.waitUntil(() =>
    callsText(app).includes(
      'conversations.discardDraft {"conversationId":"fork-3"}',
    ),
  );

  // 5. Task execution conversation hides Fork; task-workspace free chat shows Fork!
  await app.press("id:project-task-t101");
  await app.waitFor("text:Task execution reply.");
  expect(app.shows("label:分叉")).toBe(false);
  expect(app.shows("id:runtime-picker")).toBe(true);

  await app.press("id:project-task-chat-task-chat-1");
  await app.waitFor("text:Task free chat reply.");
  expect(app.shows("label:分叉")).toBe(true);
  expect(app.shows("id:runtime-picker")).toBe(true);
});

test("CommandPalette jumps to task free chats by #N and Settings Archive displays task context", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("text:Leader ready.");

  // Cmd+K searches task-workspace free chat by #101 and opens its task center tab.
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:搜索或运行命令", "#101");
  await app.waitFor("id:command-palette >> text:排查日志");
  await app.press("id:command-palette >> text:排查日志");
  await app.waitFor("text:Task free chat reply.");
  expect(app.shows("role:tab[排查日志]")).toBe(true);

  // Settings -> Archived shows archived task-workspace free chat with #102 旧任务 context.
  await app.press("id:subscription-bar >> label:设置");
  await app.waitFor("id:settings-page");
  await app.press("id:settings-page >> label:已归档");
  await app.waitFor("text:已归档的排查会话");
  expect(app.texts().join(" ")).toContain("#102 旧任务");
});

test("task mode keeps cross-project children under a completed parent without a project filter, and Cmd+K finds tasks by project name", async () => {
  const app = await openAt();
  await app.waitFor("text:Leader ready.");
  await app.press("label:Add related");
  const side = "id:desktop-sidebar >> ";
  await app.press(`${side}role:tab[任务]`);
  await app.waitFor("id:project-task-t331 >> text:调研");
  expect(app.shows(`${side}text:全部项目`)).toBe(false);
  expect(app.shows(`${side}label:按项目筛选`)).toBe(false);
  expect(app.texts("id:project-task-t331").join("")).not.toContain("hahaha");
  expect(app.shows("id:project-task-t331 >> text:已完成")).toBe(true);
  expect(app.texts("id:project-task-t101").join("")).not.toContain("Setsuna");
  expect(app.shows("id:desktop-sidebar >> label:#346 切会话")).toBe(true);
  expect(app.shows("id:project-task-t346 >> text:切会话")).toBe(true);
  expect(app.shows("id:project-task-t346 >> text:积压")).toBe(true);
  expect(app.texts("id:project-task-t346").join("")).not.toContain("Setsuna");
  await app.hover("id:project-task-t346");
  await app.waitFor("text:#346 切会话 · 来自 #331 会话 · Setsuna · 积压");
  expect(app.shows("id:project-task-chat-task-chat-1")).toBe(false);
  expect(app.shows(`${side}text:架构讨论`)).toBe(false);
  await app.press("id:project-task-t331");
  await app.press("id:project-task-subagent-t101-child-explore-1");
  await app.waitFor("id:center-subagent-timeline");
  await app.press("label:收起 #331");
  await app.waitUntil(() => !app.shows("id:project-task-t101"));
  await app.press("label:Complete 101");
  expect(app.shows("id:project-task-t346")).toBe(false);
  await app.press(`${side}label:全部展开`);
  await app.waitFor("id:project-task-t346");
  await app.press(`${side}role:tab[项目]`);
  expect(app.shows("id:center-subagent-timeline")).toBe(true);
  await app.waitFor(`${side}text:架构讨论`);
  // Cmd+K locates tasks by project name (alone or combined with title) across projects.
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:搜索或运行命令", "hahaha");
  await app.waitFor("id:command-palette >> text:调研");
  expect(app.shows("id:command-palette >> text:#331")).toBe(true);
  expect(app.shows("id:command-palette >> text:实现搜索")).toBe(false);
  await app.clear("label:搜索或运行命令");
  await app.type("label:搜索或运行命令", "Setsuna 实现");
  await app.waitFor("id:command-palette >> text:实现搜索");
  expect(app.shows("id:command-palette >> text:#101")).toBe(true);
  expect(app.shows("id:command-palette >> text:调研")).toBe(false);
  await app.submit("label:搜索或运行命令");
  await app.waitUntil(() => !app.shows("id:command-palette"));
  await app.waitFor("text:Task execution reply.");
  app.dispose();
});

test("the free chat picker can change workspace before choosing the agent", async () => {
  const app = await openAt();
  await app.waitFor("text:Leader ready.");
  await app.press("id:free-chats-trigger");
  await app.press("id:free-chats-new");
  await app.waitFor("text:无项目");
  await app.press("text:无项目");
  await app.waitFor("role:menuitemradio[Setsuna]");
  await app.press("role:menuitemradio[Setsuna]");
  await app.waitFor("text:本机 · ~/setsuna");
  expect(callsText(app)).not.toContain("conversations.openProjectChat");
  await app.press("label:Ben");
  await app.waitFor("text:和 Ben 聊天");
  expect(callsText(app)).toContain(
    'conversations.openProjectChat {"projectId":"p1","agentId":"ben","draft":true}',
  );
  app.dispose();
});

test("project plus only offers agents on a Git project's remote checkout", async () => {
  const app = await openAt();
  await app.waitFor("text:Leader ready.");
  await app.press("label:Remote checkout");
  await app.press("label:展开「Setsuna」");
  await app.press("id:sidebar-new-topic-p1");
  await app.waitFor("text:选择运行时和模型");
  expect(app.shows("label:Ben")).toBe(true);
  expect(app.shows("label:Ada")).toBe(false);
  await app.press("label:Ben");
  await app.waitFor("text:和 Ben 聊天");
  expect(callsText(app)).toContain(
    'conversations.openProjectChat {"projectId":"p1","agentId":"ben","draft":true}',
  );
  app.dispose();
});

test("the free chat picker blocks unbound Git projects and switches between bound machines", async () => {
  const app = await openAt();
  await app.waitFor("text:Leader ready.");
  await app.press("label:Remote checkout");
  await app.press("id:free-chats-trigger");
  await app.press("id:free-chats-new");
  await app.press("text:无项目");
  await app.press("role:menuitemradio[Empty]");
  await app.waitFor("text:请先在目标机器上关联或克隆此仓库目录");
  expect(app.shows("label:Ada")).toBe(false);
  expect(app.shows("text:选择运行时和模型")).toBe(false);
  await app.press("label:工作位置");
  await app.press("role:menuitemradio[Both]");
  await app.waitFor("label:Ada");
  await app.press("label:执行机器");
  await app.press("label:Remote");
  await app.waitFor("label:Ben");
  expect(app.shows("label:Ada")).toBe(false);
  expect(callsText(app)).not.toContain("conversations.openProjectChat");
  app.dispose();
});
