import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/center-tabs.tsx";

const openAt = (width = 1440, locale: "zh-CN" | "en-US" = "zh-CN") =>
  open(fixture, {
    width,
    height: 900,
    locale,
    platform: "web",
  });

const sent = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((one) => one.startsWith("Sent:")) ?? "Sent:").trim();

const composerInput = "id:eta-editor";

test("full central tab workflow: main session, file edit, diff, existing terminal, + new terminal, + temp session, return to main", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:center-tab-bar");
  await app.waitFor("id:center-tab-main");
  await app.waitFor("id:center-tab-add");

  // 1. Open a file change (diff) in the central tab bar from the right Changes list.
  await app.waitFor("id:workspace-panel >> label:在中央标签打开 src/login.ts");
  await app.press("id:workspace-panel >> label:在中央标签打开 src/login.ts");
  await app.waitFor("id:center-file-path");
  await app.waitFor("text:const user = await check(req.body.user);");
  expect(app.texts()).toContain(
    "/Users/zhongyuanzhang/test/Setsuna/src/login.ts",
  );
  // Can switch from Diff to File editor inside the same central tab.
  await app.press("id:center-file-path >> label:文件");
  await app.waitFor("id:workspace-file");
  // And switch back to Diff inside the same central tab (button in WorkspaceEditor toolbar).
  await app.press("id:center-file-view-src/login.ts >> label:差异");
  await app.waitFor("text:const user = await check(req.body.user);");

  // 2. Open package.json from the right Files tree into a second central file tab and edit it.
  await app.press("id:workspace-panel >> label:文件");
  await app.waitFor(
    "id:workspace-panel >> label:在中央标签打开 apps/host/package.json",
  );
  await app.press(
    "id:workspace-panel >> label:在中央标签打开 apps/host/package.json",
  );
  await app.waitUntil(() =>
    app
      .texts()
      .includes("/Users/zhongyuanzhang/test/Setsuna/apps/host/package.json"),
  );
  await app.waitFor("label:文件内容");
  await app.type("label:文件内容", "// edited\n");
  expect(app.texts()).toContain("未保存");
  // Re-opening package.json deduplicates instead of creating a second tab.
  const tabCountBefore = app.count("id:center-tab-bar >> role:tab");
  await app.press(
    "id:workspace-panel >> label:在中央标签打开 apps/host/package.json",
  );
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabCountBefore);

  // 3. Connect an existing terminal from the right panel into a central tab.
  await app.press("id:workspace-panel >> label:终端");
  await app.waitFor("id:terminal-open-in-center");
  await app.press("id:terminal-open-in-center");
  await app.waitFor("id:center-terminal-term-1");
  await app.waitUntil(() => app.texts().includes("~/test/Setsuna"));
  // Clicking again deduplicates and does not spawn another terminal.
  await app.press("id:terminal-open-in-center");
  expect(app.shows("id:center-terminal-term-1")).toBe(true);

  // 4. Open `+` menu -> create a SECOND terminal.
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[终端]");
  await app.waitFor("role:menuitem[临时会话]");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");
  await app.type("id:center-terminal-term-2", "echo hi\n");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.terminalInput term-2"),
  );

  // 5. Open `+` menu -> create a temporary session and run multi-turn conversation.
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[临时会话]");
  await app.press("role:menuitem[临时会话]");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.sessionCreate"));
  await app.waitFor("id:temp-session-bar");
  await app.type(composerInput, "第一轮问题");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：第一轮问题",
  );
  await app.type(composerInput, "第二轮追问");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：第二轮追问",
  );
  // Leave an unsent draft in temporary session 1 before creating temporary session 2.
  await app.type(composerInput, "草稿保留");

  // 5b. Create a SECOND independent temporary session and switch its steward agent.
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[临时会话]");
  await app.press("role:menuitem[临时会话]");
  await app.waitFor("id:center-tab-session:temp-t2-2");
  await app.press("id:conversation-composer >> text:Ada");
  await app.waitFor("role:menuitemradio[Bo]");
  await app.press("role:menuitemradio[Bo]");
  await app.waitUntil(() => sent(app).includes("conversations.setSteward"));
  await app.type(composerInput, "第二个临时会话的消息");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：第二个临时会话的消息",
  );
  expect(app.texts().join(" ")).not.toContain("第一轮问题");

  // 6. Switch back to package.json -> unsaved edit still there; switch back to temp session 1 -> messages & draft intact.
  await app.press("role:tab[package.json]");
  await app.waitFor("label:文件内容");
  expect(app.value("label:文件内容")).toContain("// edited");
  await app.press("id:center-tab-session:temp-t2-1");
  await app.waitFor("id:temp-session-bar");
  expect(app.texts().join(" ")).toContain("第二轮追问");
  expect(app.texts().join(" ")).not.toContain("第二个临时会话的消息");

  // 7. Return to Main Session tab -> original main chat intact and untouched by temp sessions,
  // and clicking the chat reply's direct "Open in center tab" focuses the existing package.json tab.
  const tabCountAll = app.count("id:center-tab-bar >> role:tab");
  await app.press("id:center-tab-main");
  await app.waitFor("text:请查看 package.json 并核对依赖。");
  expect(app.texts().join(" ")).not.toContain("第一轮问题");
  expect(app.texts().join(" ")).not.toContain("第二个临时会话的消息");
  await app.press(
    "id:conversation-messages >> label:在中央标签打开 apps/host/package.json",
  );
  await app.waitFor("label:文件内容");
  expect(app.value("label:文件内容")).toContain("// edited");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabCountAll);
});

test("close confirmation semantics: unsaved file, running terminal (tab only vs terminate), and non-destructive temp session close", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:center-tab-bar");

  // Open package.json and make it dirty.
  await app.press("id:workspace-panel >> label:文件");
  await app.waitFor(
    "id:workspace-panel >> label:在中央标签打开 apps/host/package.json",
  );
  await app.press(
    "id:workspace-panel >> label:在中央标签打开 apps/host/package.json",
  );
  await app.waitFor("label:文件内容");
  await app.type("label:文件内容", "dirty");
  // Check upgrade draft protection sees center-tab edits.
  await app.press("label:Check drafts");
  await app.waitFor("text:Dirty");

  // Close dirty file -> Cancel preserves tab and edits.
  await app.press("label:关闭 package.json");
  await app.waitFor("text:关闭未保存的文件？");
  await app.press("label:取消");
  await app.waitUntil(() => !app.shows("text:关闭未保存的文件？"));
  expect(app.value("label:文件内容")).toContain("dirty");

  // Close dirty file -> Discard closes tab and clears draft.
  await app.press("label:关闭 package.json");
  await app.waitFor("text:关闭未保存的文件？");
  await app.press("label:放弃修改并关闭");
  await app.waitUntil(() => !app.shows("text:关闭未保存的文件？"));
  await app.press("label:Check drafts");
  await app.waitFor("text:Clean");

  // Open two terminals via `+`.
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-3");

  // Close term-2 -> Cancel does nothing.
  await app.press("id:center-tab-close-terminal:term-2");
  await app.waitFor("text:关闭运行中的终端？");
  await app.press("label:取消");
  await app.waitUntil(() => !app.shows("text:关闭运行中的终端？"));
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(true);

  // Close term-2 -> "仅关闭标签页" removes tab WITHOUT calling terminalClose!
  await app.press("id:center-tab-close-terminal:term-2");
  await app.waitFor("text:关闭运行中的终端？");
  await app.press("label:仅关闭标签页");
  await app.waitUntil(() => !app.shows("id:center-tab-terminal:term-2"));
  expect(sent(app)).not.toContain("taskWorkspace.terminalClose term-2");

  // term-2 is still running in background and reconnectable from `+` menu (term-1 was pre-existing #1, term-2 is #2).
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[连接已有终端 2]");
  await app.press("role:menuitem[连接已有终端 2]");
  await app.waitFor("id:center-tab-terminal:term-2");

  // Close term-3 -> "结束终端" calls terminalClose ONLY for term-3, leaving term-2 alive!
  await app.press("id:center-tab-close-terminal:term-3");
  await app.waitFor("text:关闭运行中的终端？");
  await app.press("label:结束终端");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.terminalClose term-3"),
  );
  expect(sent(app)).not.toContain("taskWorkspace.terminalClose term-2");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(true);

  // Create temp session, send a message, close tab -> does NOT stop or delete; reopen from `+` keeps messages.
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[临时会话]");
  await app.waitFor("id:temp-session-bar");
  await app.type(composerInput, "保留消息测试");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：保留消息测试",
  );
  await app.press("id:center-tab-close-session:temp-t2-1");
  await app.waitUntil(() => !app.shows("id:center-tab-session:temp-t2-1"));
  expect(sent(app)).not.toContain("conversations.stop");
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[打开 临时会话 1]");
  await app.press("role:menuitem[打开 临时会话 1]");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：保留消息测试",
  );
});

test("task switching isolates tabs, workspace errors surface clearly, reconnect reattaches, and narrow screen works", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:center-tab-bar");

  // Open a file and a terminal in Task 175.
  await app.press("id:workspace-panel >> label:在中央标签打开 src/login.ts");
  await app.waitFor("id:center-file-path");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");

  // Verify tablist/tab accessibility roles and Escape closing the `+` menu.
  const tablist = app.accessibility("id:center-tab-bar");
  expect(tablist).not.toBeNull();
  const tabs = app.count("id:center-tab-bar >> role:tab");
  expect(tabs).toBe(3);
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[临时会话]");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("role:menuitem[临时会话]"));

  // Disconnect & reconnect -> terminal shows offline state then reattaches automatically.
  await app.press("label:Toggle offline");
  await app.waitFor("text:与主机的连接已断开");
  const attachesBefore = sent(app).split(
    "taskWorkspace.terminalAttach term-2",
  ).length;
  await app.press("label:Toggle offline");
  await app.waitUntil(
    () =>
      sent(app).split("taskWorkspace.terminalAttach term-2").length >
      attachesBefore,
  );

  // Switch to Task 3 -> Task 175's tabs do NOT leak into Task 3.
  await app.press("label:Switch task");
  await app.waitFor("text:这是任务 3 的主会话。");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(false);
  expect(app.shows("text:login.ts")).toBe(false);

  // Break workspace -> `+` -> Temporary session shows clear error banner without crashing.
  await app.press("label:Break workspace");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[临时会话]");
  await app.waitFor("id:center-tab-error");
  expect(app.texts().join(" ")).toContain("工作区不可用");

  // Switch back to Task 175 -> Task 175's open tabs are preserved.
  await app.press("label:Switch task");
  await app.waitFor("id:center-tab-terminal:term-2");

  // Narrow phone layout (390px) keeps central tab bar and `+` menu usable.
  const phone = await openAt(390, "zh-CN");
  await phone.waitFor("id:center-tab-bar");
  await phone.waitFor("id:center-tab-add");
  await phone.press("id:center-tab-add");
  await phone.waitFor("role:menuitem[临时会话]");
  await phone.press("role:menuitem[临时会话]");
  await phone.waitFor("id:temp-session-bar");
});
