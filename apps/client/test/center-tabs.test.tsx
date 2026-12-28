import { expectPresent } from "../../../test/expect-present";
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

const composerInput = "id:editor";

test("full central tab workflow: main session, file edit, diff, new terminal, + temp session, return to main", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:center-tab-add");
  expect(app.shows("id:center-tab-main")).toBe(false);

  // 1. Open a file change (diff) in the central tab bar from the right Changes list.
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:src/login.ts");
  await app.press("id:workspace-panel >> label:src/login.ts");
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
  await app.waitFor("id:workspace-panel >> label:apps/host/package.json");
  await app.press("id:workspace-panel >> label:apps/host/package.json");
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
  await app.press("id:workspace-panel >> label:apps/host/package.json");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabCountBefore);

  // The menu no longer lists detached terminals, including the historical term-1.
  await app.press("id:center-tab-add");
  expect(app.shows("role:menuitem[连接已有终端 1]")).toBe(false);
  await app.waitFor("role:menuitem[终端]");
  await app.waitFor("role:menuitem[自由聊天]");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");
  await app.type("id:center-terminal-term-2", "echo hi\n");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.terminalInput term-2"),
  );

  // 5. Open `+` menu -> create a task free chat and run multi-turn conversation.
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[自由聊天]");
  await app.press("role:menuitem[自由聊天]");
  await app.waitUntil(() => sent(app).includes("conversations.create"));
  // The host publishes the new chat before returning its draft to the menu.
  expect(sent(app)).not.toContain("conversations.discardDraft");
  await app.waitFor("id:temp-session-bar");
  expect(
    app.shows(
      String.raw`id:temp-session-bar >> text:/^\/Users\/zhongyuanzhang\/test\/Setsuna$/`,
    ),
  ).toBe(true);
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
  // Leave an unsent draft in task free chat 1 before creating task free chat 2.
  await app.type(composerInput, "草稿保留");

  // 5b. Create a SECOND independent task free chat and switch its steward agent.
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[自由聊天]");
  await app.press("role:menuitem[自由聊天]");
  await app.waitFor("id:center-tab-session:temp-t2-2");
  await app.press("id:conversation-composer >> text:Ada");
  await app.waitFor("role:menuitemradio[Bo]");
  await app.press("role:menuitemradio[Bo]");
  await app.waitUntil(() => sent(app).includes("conversations.setSteward"));
  await app.type(composerInput, "第二个自由聊天的消息");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：第二个自由聊天的消息",
  );
  expect(app.texts().join(" ")).not.toContain("第二轮追问");

  // 6. Switch back to package.json -> unsaved edit still there; switch back to free chat 1 -> messages & draft intact.
  await app.press("role:tab[package.json]");
  await app.waitFor("label:文件内容");
  expect(app.value("label:文件内容")).toContain("// edited");
  await app.press("id:center-tab-session:temp-t2-1");
  await app.waitFor("id:temp-session-bar");
  expect(app.texts().join(" ")).toContain("第二轮追问");
  expect(
    app.shows("id:conversation-messages >> text:第二个自由聊天的消息"),
  ).toBe(false);

  // 7. Return to Main Session tab -> original main chat intact and untouched by task free chats,
  // and clicking the chat reply's file link focuses the existing package.json tab.
  const tabCountAll = app.count("id:center-tab-bar >> role:tab");
  await app.press("id:center-tab-main");
  await app.waitFor("text:请查看 package.json 并核对依赖。");
  expect(app.shows("id:conversation-messages >> text:第一轮问题")).toBe(false);
  expect(
    app.shows("id:conversation-messages >> text:第二个自由聊天的消息"),
  ).toBe(false);
  await app.press("id:conversation-messages >> text:package.json");
  await app.waitFor("label:文件内容");
  expect(app.value("label:文件内容")).toContain("// edited");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabCountAll);
});

test("close confirmation semantics: unsaved file, direct terminal close, and non-destructive temp session close", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:center-tab-add");

  // Open package.json and make it dirty.
  await app.press("id:workspace-panel >> label:文件");
  await app.waitFor("id:workspace-panel >> label:apps/host/package.json");
  await app.press("id:workspace-panel >> label:apps/host/package.json");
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

  // The inactive tab's close button targets only that tab.
  await app.press("id:center-tab-close-terminal:term-2");
  expect(app.shows("text:关闭运行中的终端？")).toBe(false);
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(false);
  expect(sent(app)).toContain("taskWorkspace.terminalClose term-2");
  expect(sent(app)).not.toContain("taskWorkspace.terminalClose term-3");
  expect(app.shows("id:center-terminal-term-3")).toBe(true);
  await app.keyboard.press("cmd+w");
  expect(sent(app)).toContain("taskWorkspace.terminalClose term-3");
  expect(sent(app)).not.toContain("taskWorkspace.terminalClose term-1");
  expect(app.shows("id:center-tab-bar")).toBe(false);

  // Create task free chat, send a message, close tab -> does NOT stop or delete; reopen from `+` keeps messages (without sessionList RPC).
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[自由聊天]");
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
  expect(sent(app)).not.toContain("taskWorkspace.sessionList");
  await app.waitFor("role:menuitem[打开 保留消息测试]");
  await app.press("role:menuitem[打开 保留消息测试]");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：保留消息测试",
  );
});

test("task switching isolates tabs, workspace errors surface clearly, reconnect reattaches, and narrow screen works", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:center-tab-add");

  // Open a file and a terminal in Task 175.
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:src/login.ts");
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
  await app.waitFor("role:menuitem[自由聊天]");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("role:menuitem[自由聊天]"));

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

  expect(sent(app)).not.toContain("terminalClose");

  // Switch to Task 3 -> Task 175's tabs do NOT leak into Task 3.
  await app.press("label:Switch task");
  await app.waitFor("text:这是任务 3 的主会话。");
  await app.keyboard.press("cmd+w");
  expect(sent(app)).not.toContain("terminalClose");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(false);
  expect(app.shows("text:login.ts")).toBe(false);

  // Break workspace -> `+` -> Free chat shows clear error banner without crashing.
  await app.press("label:Break workspace");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[自由聊天]");
  await app.waitFor("id:center-tab-error");
  expect(app.texts().join(" ")).toContain("工作区不可用");

  // Switch back to Task 175 -> Task 175's open tabs are preserved.
  await app.press("label:Switch task");
  await app.waitFor("id:center-tab-terminal:term-2");

  // Narrow phone layout (390px) keeps central tab bar and `+` menu usable.
  const phone = await openAt(390, "zh-CN");
  await phone.waitFor("id:center-tab-add");
  expect(phone.shows("id:center-tab-bar")).toBe(false);
  await phone.press("id:center-tab-add");
  await phone.waitFor("role:menuitem[自由聊天]");
  await phone.press("role:menuitem[自由聊天]");
  await phone.waitFor("id:temp-session-bar");
});

test("a task starts with just one add button and opens a change directly", async () => {
  const app = await openAt();
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("label:src/login.ts");
  expect(app.count("id:center-tab-add")).toBe(1);
  expect(app.shows("id:center-tab-bar")).toBe(false);
  expect(app.shows("id:workspace-panel >> label:终端")).toBe(false);
  await app.press("label:src/login.ts");
  await app.waitFor("id:center-file-view-src/login.ts");
  expect(app.shows("role:tab[回到任务对话]")).toBe(true);
  expect(app.shows("id:workspace-panel >> label:src/login.ts")).toBe(true);
  await app.press("label:关闭 login.ts");
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
  expect(app.count("id:center-tab-add")).toBe(1);
});

test("one file tab follows Changes and Files while preserving edits, keyboard focus and the main draft", async () => {
  const app = await openAt(1440, "en-US");
  await app.waitFor(composerInput);
  await app.type(composerInput, "draft");
  const add = expectPresent(app.layout("id:center-tab-add"));
  const path = "id:workspace-panel >> label:src/login.ts";
  await app.press("id:workspace-panel >> label:Files");
  await app.press(path);
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "edited");
  await app.press("id:workspace-panel >> label:Changes");
  await app.press(path);
  await app.waitFor("text:const user = await check(req.body.user);");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(2);
  await app.keyboard.press("cmd+w");
  await app.waitFor("label:Cancel");
  await app.press("label:Cancel");
  await app.press("id:workspace-panel >> label:Files");
  await app.press(path);
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("edited");
  expect(expectPresent(app.layout("id:center-tab-add")).x).toBe(add.x);
  await app.press("id:center-tab-main");
  expect(app.texts()).toContain("draft");
  await app.press("role:tab[login.ts]");
  await app.press("label:Save");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.save"));
  await app.press("label:Close login.ts");
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
  await app.keyboard.press("s");
  expect(app.texts()).toContain("drafts");
});

test("reopening an exited shell retires its id and ending targets only the replacement", async () => {
  const app = await openAt(1440, "en-US");
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[Terminal]");
  await app.waitFor("id:center-terminal-term-2");
  await app.type("id:center-terminal-term-2", "exit\n");
  await app.waitFor("label:Open a fresh terminal");
  await app.press("label:Open a fresh terminal");
  await app.waitFor("id:center-terminal-term-3");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(false);
  await app.press("id:task-workspace-toggle");
  await app.press("id:center-tab-main");
  await app.press("id:task-workspace-toggle");
  expect(sent(app)).not.toContain("taskWorkspace.terminalClose");
  await app.press("id:center-tab-close-terminal:term-3");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.terminalClose term-3"),
  );
  expect(sent(app)).not.toContain("taskWorkspace.terminalClose term-2");
  expect(app.shows("id:center-tab-bar")).toBe(false);
});

test("Enter on a filtered file opens the editor and the fixed tab returns to the task", async () => {
  const app = await openAt(1440, "en-US");
  await app.waitFor("id:workspace-panel >> label:Files");
  await app.press("id:workspace-panel >> label:Files");
  await app.press("label:Search files");
  await app.waitFor("label:Filter files");
  await app.type("label:Filter files", "login");
  await app.waitFor("label:src/login.ts");
  // Tab through the expanded src directory to its only matching file.
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("label:File contents");
  await app.press("id:center-tab-main");
  await app.waitFor(composerInput);
});

test("task archive is available from the title on a phone", async () => {
  const app = await openAt(390, "en-US");
  await app.waitFor("label:Task details");
  await app.press("label:Task details");
  await app.press("label:Archive");
  await app.waitFor("text:Archive task?");
  await app.press("label:Archive");
  await app.waitFor("text:Back to tasks");
});

test("pressing a session tab gives the keyboard only to its visible composer", async () => {
  const app = await openAt();
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[自由聊天]");
  await app.waitFor("id:temp-session-bar");
  await app.keyboard.press("x");
  expect(app.texts()).toContain("x");
  await app.press("id:center-tab-main");
  for (const key of "abc") {
    await app.keyboard.press(key);
  }
  expect(app.texts()).toContain("abc");
  await app.press("id:center-tab-session:temp-t2-1");
  await app.keyboard.press("y");
  expect(app.texts()).toContain("xy");
  await app.press("id:center-tab-main");
  await app.keyboard.press("d");
  expect(app.texts()).toContain("abcd");
});

const scenarioApp = (scenario: string) =>
  open(fixture, {
    width: 1080,
    height: 800,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario, "eta.panel.width": "720" },
  });

test("a task reply stays unread behind a file tab until the main chat is visible", async () => {
  const app = await scenarioApp("unread");
  await app.press("id:conversation-messages >> text:package.json");
  await app.waitFor("id:workspace-file");
  await app.press("label:Task reply");
  expect(sent(app)).not.toContain("conversations.read");
  await app.press("id:center-tab-main");
  await app.waitFor("text:Build complete");
  await app.waitUntil(() => sent(app).includes("conversations.read"));
});

test("a wide saved workspace panel cannot cover the only task add button", async () => {
  const app = await scenarioApp("widePanes");
  await app.waitFor("id:workspace-panel");
  const button = expectPresent(app.layout("id:center-tab-add"));
  const panel = expectPresent(app.layout("id:workspace-panel"));
  expect(button.x + button.width).toBeLessThanOrEqual(panel.x);
  expect(app.shows("id:center-tab-bar")).toBe(false);
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[自由聊天]");
  await app.waitFor("id:temp-session-bar");
});

test("task header respects workspace, layout and independent session and terminal capabilities", async () => {
  for (const scenario of [
    "none",
    "unmade",
    "docked",
    "sessionOnly",
    "terminalOnly",
    "local",
  ]) {
    const app = await scenarioApp(scenario);
    await app.waitFor("id:task-chat-context");
    expect(app.shows("id:center-tab-bar")).toBe(false);
    const visible = ["sessionOnly", "terminalOnly", "local"].includes(scenario);
    expect(app.shows("id:center-tab-add")).toBe(visible);
    if (visible) {
      if (scenario === "terminalOnly") {
        expect(app.accessibility("id:center-tab-add")?.label).toBe("新建终端");
        await app.press("id:center-tab-add");
        expect(app.shows("role:menuitem[自由聊天]")).toBe(false);
        expect(app.shows("role:menuitem[终端]")).toBe(false);
        await app.waitFor("id:center-terminal-term-2");
      } else {
        await app.press("id:center-tab-add");
        expect(app.shows("role:menuitem[自由聊天]")).toBe(true);
        expect(app.shows("role:menuitem[终端]")).toBe(
          scenario !== "sessionOnly",
        );
      }
    }
    app.dispose();
  }
});

async function openTemp(app: Awaited<ReturnType<typeof openAt>>) {
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[自由聊天]");
  await app.waitFor("id:temp-session-bar");
}

test("empty and typed workspace tabs disappear on close or leaving the task, without local history", async () => {
  const app = await openAt();
  await openTemp(app);
  await app.press("id:center-tab-close-session:temp-t2-1");
  expect(sent(app)).toContain("conversations.discardDraft");
  await openTemp(app);
  await app.type(composerInput, "未发的文字");
  await app.press("id:center-tab-main");
  await openTemp(app);
  await app.type(composerInput, "另一个草稿");
  await app.press("id:center-tab-session:temp-t2-2");
  expect(app.texts()).toContain("未发的文字");
  await app.press("label:Toggle offline");
  await app.press("label:Toggle offline");
  expect(app.texts()).toContain("未发的文字");
  expect(JSON.stringify(app.storage())).not.toContain("temp-t2-");
  await app.press("id:center-tab-close-session:temp-t2-2");
  expect(app.texts()).toContain("另一个草稿");
  await app.press("label:Switch task");
  await app.press("label:Switch task");
  expect(app.shows("id:center-tab-bar")).toBe(false);
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[自由聊天]");
  expect(app.shows("role:menuitem[连接已有终端 1]")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("打开 自由聊天");
  expect(sent(app)).not.toContain("conversations.send");
  expect(sent(app).split("conversations.discardDraft").length).toBe(4);
  expect(JSON.stringify(app.storage())).not.toContain("temp-t2-");
});

test("a failed first delivery stays retryable and only the accepted conversation can be reopened", async () => {
  const app = await openAt();
  await openTemp(app);
  await app.press("label:Break workspace");
  await app.type(composerInput, "试一下");
  await app.keyboard.press("enter");
  await app.waitFor("label:重试");
  expect(JSON.stringify(app.storage())).not.toContain("temp-t2-");
  await app.press("label:Break workspace");
  await app.press("label:重试");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：试一下",
  );
  await app.press("id:center-tab-close-session:temp-t2-1");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[打开 试一下]");
  expect(app.count("id:conversation-messages >> text:试一下")).toBe(1);
  expect(sent(app)).not.toContain("conversations.discardDraft");
});

test("closing while the first send is pending never stops or reopens it", async () => {
  const app = await scenarioApp("sending");
  await openTemp(app);
  await app.type(composerInput, "在途");
  await app.keyboard.press("enter");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent(app).includes("conversations.send temp-t2-1"));
  await app.press("id:center-tab-close-session:temp-t2-1");
  await app.press("label:Accept send");
  expect(app.shows("id:center-tab-bar")).toBe(false);
  expect(sent(app)).not.toContain("discardDraft");
  expect(sent(app)).not.toContain("conversations.stop");
  expect(sent(app).split("conversations.send").length).toBe(2);
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[打开 在途]");
  await app.waitFor("text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：在途");
});

test("a restarted host can revalidate an open draft without losing its first input", async () => {
  const app = await scenarioApp("restart");
  await openTemp(app);
  await app.type(composerInput, "重连前");
  await app.press("label:Restart host");
  await app.waitUntil(
    () => sent(app).split("conversations.create").length === 3,
  );
  expect(app.texts()).toContain("重连前");
  await app.press("id:center-tab-session:temp-t2-1");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：重连前",
  );
  expect(sent(app)).toContain("conversations.send temp-t2-1");
});

test("task menu and global bubble reopen a named free chat even after archiving the task", async () => {
  const app = await scenarioApp("history");
  await openTemp(app);
  await app.type(composerInput, "检查构建缓存");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：检查构建缓存",
  );
  await app.waitFor("role:tab[检查构建缓存]");
  await app.press("id:center-tab-close-session:temp-t2-1");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[打开 检查构建缓存]");
  await app.waitFor("id:temp-session-bar");
  await app.press("id:center-tab-close-session:temp-t2-1");
  await app.press("label:Switch task");
  await openTemp(app);
  await app.type(composerInput, "另一个目录的会话");
  await app.keyboard.press("enter");
  await app.waitFor("role:tab[另一个目录的会话]");
  await openTemp(app);
  await app.type(composerInput, "还没发");
  await app.press("id:free-chats-trigger");
  expect(sent(app)).not.toContain("sessionHistory");
  expect(app.shows("id:free-chats-new")).toBe(true);
  await app.waitFor("id:free-chat-temp-t2-1");
  expect(app.shows("id:free-chat-temp-t3-3")).toBe(false);
  expect(app.shows("id:free-chat-temp-t3-2")).toBe(true);
  await app.type("label:搜索会话名、项目或 #任务", "175");
  expect(app.shows("id:free-chat-temp-t3-2")).toBe(false);
  expect(app.shows("id:free-chat-temp-t2-1 >> text:检查构建缓存")).toBe(true);
  expect(app.texts().join(" ")).toContain("#175 重新拉取构建。");
  expect(app.texts().join(" ")).toContain("已归档");
  await app.press("id:free-chat-temp-t2-1");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：检查构建缓存",
  );
  expect(app.count("id:center-tab-session:temp-t2-1")).toBe(1);
  expect(sent(app)).not.toContain("tasks.unarchive");
  expect(sent(app).split("conversations.create").length).toBe(4);
  await app.press("id:free-chats-trigger");
  await app.type("label:搜索会话名、项目或 #任务", "构建缓存");
  await app.press("id:free-chat-temp-t2-1");
  expect(app.count("id:center-tab-session:temp-t2-1")).toBe(1);
});

test("unified free chats panel keeps single header, permanent + button, and empty state without extra RPCs", async () => {
  const app = await scenarioApp("history");
  await app.press("id:free-chats-trigger");
  await app.waitFor("id:free-chats-empty");
  expect(app.shows("id:free-chats-new")).toBe(true);
  expect(app.shows("role:tab[临时会话]")).toBe(false);
  expect(sent(app)).not.toContain("sessionHistory");
  expect(sent(app)).not.toContain("sessionList");
});

test("Command+W closes the focused terminal without typing into it and returns to the composer", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.press(
    app.shows("text:终端") ? "role:menuitem[终端]" : "role:menuitem[Terminal]",
  );
  await app.waitFor("id:center-terminal-term-2");
  await app.press("id:center-terminal-term-2");
  await app.keyboard.press("ctrl+w");
  await app.waitUntil(() => sent(app).includes("Ctrl+W"));
  const inputs = () => sent(app).split("terminalInput term-2").length;
  const before = inputs();
  await app.keyboard.press("cmd+w");
  expect(app.shows("id:center-tab-bar")).toBe(false);
  expect(sent(app)).toContain("terminalClose term-2");
  expect(inputs()).toBe(before);
  await app.keyboard.press("x");
  expect(app.texts()).toContain("x");
});

test("Command+W protects the focused editor and closes clean files and diffs", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  const path = "id:workspace-panel >> label:src/login.ts";
  await app.waitFor("id:workspace-panel >> label:Changes");
  await app.press("id:workspace-panel >> label:Changes");
  await app.waitFor(path);
  await app.press(path);
  await app.waitFor("id:center-file-path");
  await app.keyboard.press("cmd+w");
  expect(app.shows("id:center-tab-bar")).toBe(false);
  const zh = app.shows("text:文件");
  const editor = zh ? "label:文件内容" : "label:File contents";
  const cancel = zh ? "label:取消" : "label:Cancel";
  await app.press(
    zh
      ? "id:workspace-panel >> label:文件"
      : "id:workspace-panel >> label:Files",
  );
  await app.press(path);
  await app.waitFor(editor);
  await app.type(editor, "edited");
  await app.keyboard.press("cmd+w");
  await app.waitFor(cancel);
  await app.keyboard.press("cmd+w");
  await app.press(cancel);
  expect(app.value(editor)).toContain("edited");
  await app.keyboard.press("cmd+s");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.save"));
  await app.keyboard.press("cmd+w");
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
});

test("a close in flight belongs to one terminal across tab and task switches", async () => {
  const app = await openAt();
  await app.waitFor("id:center-tab-add");
  for (const n of [2, 3]) {
    await app.press("id:center-tab-add");
    await app.press("role:menuitem[终端]");
    await app.waitFor(`id:center-terminal-term-${n}`);
  }
  await app.press("label:Pause terminal");
  await app.keyboard.press("cmd+w");
  await app.press("id:center-tab-close-terminal:term-3");
  await app.press("label:Switch task");
  await app.press("label:Switch task");
  await app.waitFor("id:center-terminal-term-3");
  await app.keyboard.press("cmd+w");
  expect(sent(app).split("terminalClose term-3").length).toBe(2);
  await app.press("id:center-tab-terminal:term-2");
  await app.keyboard.press("cmd+w");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(false);
  await app.press("id:center-tab-main");
  await app.press("label:Resume terminal");
  await app.waitUntil(() => !app.shows("id:center-tab-bar"));
});

test("a failed attach and close leave a retryable tab, an exited shell needs no close", async () => {
  const app = await openAt();
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");
  await app.press("label:Toggle offline");
  await app.press("label:Break workspace");
  await app.press("label:Toggle offline");
  await app.keyboard.press("cmd+w");
  await app.waitFor("text:无法结束终端 1");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(true);
  await app.press("label:Break workspace");
  await app.press("id:center-tab-close-terminal:term-2");
  expect(sent(app).split("terminalClose term-2").length).toBe(3);
  expect(app.shows("id:center-tab-error")).toBe(false);
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-3");
  await app.type("id:center-terminal-term-3", "exit\n");
  await app.keyboard.press("cmd+w");
  expect(sent(app)).not.toContain("terminalClose term-3");
  expect(app.shows("id:center-tab-bar")).toBe(false);
});

test("a menu, the main conversation and a temporary session keep their keys", async () => {
  const app = await openAt();
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");
  await app.press("label:任务详情");
  await app.keyboard.press("cmd+w");
  expect(app.shows("id:center-tab-terminal:term-2")).toBe(true);
  await app.keyboard.press("escape");
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[自由聊天]");
  await app.keyboard.press("cmd+w");
  await app.press("role:menuitem[自由聊天]");
  await app.waitFor("id:temp-session-bar");
  await app.keyboard.press("cmd+w");
  expect(app.shows("id:temp-session-bar")).toBe(true);
  await app.press("id:center-tab-main");
  await app.keyboard.press("cmd+w");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(3);
  expect(sent(app)).not.toContain("terminalClose");
});

test("close during reopen ends the replacement without stealing the new selection", async () => {
  const app = await openAt();
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[终端]");
  await app.waitFor("id:center-terminal-term-2");
  await app.type("id:center-terminal-term-2", "exit\n");
  await app.waitFor("label:重新打开终端");
  await app.press("label:Pause terminal");
  await app.press("label:重新打开终端");
  await app.keyboard.press("cmd+w");
  await app.press("id:workspace-panel >> label:src/login.ts");
  await app.waitFor("id:center-file-path");
  await app.press("label:Resume terminal");
  await app.waitUntil(() => sent(app).includes("terminalClose term-3"));
  expect(sent(app)).not.toContain("terminalClose term-2");
  expect(app.shows("id:center-file-path")).toBe(true);
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(2);
});

test("View all opens a central waterfall diff tab showing all modified files side-by-side without covering the right panel", async () => {
  const app = await openAt(1440, "zh-CN");
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:查看全部");

  // Clicking View all opens a central changes tab while keeping the right panel list intact.
  await app.press("id:workspace-panel >> label:查看全部");
  await app.waitFor("id:center-changes-view");
  await app.waitFor("text:const user = await check(req.body.user);");
  await app.waitFor('text:"test": "vitest run"');
  expect(app.shows("id:workspace-panel >> label:src/login.ts")).toBe(true);
  expect(app.shows("id:workspace-back")).toBe(false);
  expect(app.shows("id:center-changes-nav")).toBe(true);

  // Wide desktop defaults to side-by-side split view and toggles cleanly to unified.
  await app.waitFor("id:center-changes-left-src/login.ts-1");
  await app.waitFor("id:center-changes-right-src/login.ts-1");
  await app.press("id:center-changes-header >> label:统一");
  await app.waitFor("id:center-changes-line-src/login.ts-1");
  expect(app.shows("id:center-changes-left-src/login.ts-1")).toBe(false);
  await app.press("id:center-changes-header >> label:并排");
  await app.waitFor("id:center-changes-left-src/login.ts-1");

  // Collapsing one file hides only its diff while keeping the other file visible.
  await app.press("id:center-changes-toggle-src/login.ts");
  await app.waitUntil(
    () => !app.shows("id:center-changes-left-src/login.ts-1"),
  );
  expect(app.shows('text:"test": "vitest run"')).toBe(true);

  // Collapse all / expand all controls toggle the entire waterfall.
  await app.press("id:center-changes-toggle-all");
  await app.waitUntil(() => !app.shows('text:"test": "vitest run"'));
  await app.press("id:center-changes-jump-apps/host/package.json");
  await app.waitFor('text:"test": "vitest run"');
  await app.press("id:center-changes-toggle-all");
  await app.waitUntil(() => !app.shows('text:"test": "vitest run"'));
  await app.press("id:center-changes-toggle-all");
  await app.waitFor("id:center-changes-left-src/login.ts-1");

  // Re-clicking View all deduplicates the central tab instead of opening a second one.
  const tabsBefore = app.count("id:center-tab-bar >> role:tab");
  await app.press("id:workspace-panel >> label:查看全部");
  await app.waitFor("id:center-changes-left-src/login.ts-1");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabsBefore);

  // Opening a file from its card header jumps into a central file editor tab.
  await app.press(
    "id:center-changes-file-apps/host/package.json >> label:文件",
  );
  await app.waitFor("id:workspace-file");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabsBefore + 1);

  // Returning to the changes tab and pressing Command+W closes only that tab.
  await app.press("id:center-tab-bar >> role:tab[未提交]");
  await app.waitFor("id:center-changes-view");
  await app.keyboard.press("cmd+w");
  await app.waitUntil(() => !app.shows("id:center-changes-view"));
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(tabsBefore);
});

test("View all isolates per-file diff failures with retry, separates committed vs uncommitted tabs, and closes the phone workspace modal", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "changesCompare" },
  });
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:查看全部 >> nth=0");

  // Uncommitted View all: first file succeeds while second file fails once and recovers on Retry.
  await app.press("id:workspace-panel >> label:查看全部 >> nth=0");
  await app.waitFor("id:center-changes-view");
  await app.waitFor("text:const user = await check(req.body.user);");
  await app.waitFor("id:center-changes-list >> label:重试");
  await app.press("id:center-changes-list >> label:重试");
  await app.waitFor('text:"test": "vitest run"');

  // Committed View all opens a second, independent central changes tab for the comparison branch.
  await app.press("id:workspace-panel >> label:查看全部 >> nth=1");
  await app.waitFor("text:export function handler(req) {");
  expect(app.count("id:center-tab-bar >> role:tab")).toBe(3);

  // On phone layout, clicking View all closes the workspace modal and shows unified diffs in the center.
  const phone = await openAt(390, "zh-CN");
  await phone.waitFor("id:center-tab-add");
  await phone.press("label:工作区");
  await phone.waitFor("id:workspace-panel >> label:更改");
  await phone.press("id:workspace-panel >> label:更改");
  await phone.waitFor("id:workspace-panel >> label:查看全部");
  await phone.press("id:workspace-panel >> label:查看全部");
  await phone.waitFor("id:center-changes-view");
  await phone.waitFor("id:center-changes-line-src/login.ts-1");
  expect(phone.shows("id:workspace-panel")).toBe(false);
});

test("opening a central file tab and View all reuse cached status, use diffBatch, and silently revalidate status in the background", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "fastBatch" },
  });
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:src/login.ts");
  const statusCalls = () => sent(app).split("ws.status").length - 1;
  expect(statusCalls()).toBe(1);

  // Opening View all paints immediately from cached status + 1 diffBatch call, and silently revalidates status once.
  await app.press("id:workspace-panel >> label:查看全部");
  await app.waitFor("id:center-changes-view");
  await app.waitFor("text:const user = await check(req.body.user);");
  await app.waitFor('text:"test": "vitest run"');
  await app.waitUntil(() => statusCalls() === 2);
  expect(sent(app).split("ws.diffBatch:2").length - 1).toBe(1);
  expect(sent(app)).not.toContain("ws.diff:");

  // Opening a single file tab reuses cached status (no third status RTT) and hits the diff cache.
  await app.press("id:workspace-panel >> label:src/login.ts");
  await app.waitFor("id:center-file-path");
  await app.waitFor("text:const user = await check(req.body.user);");
  expect(statusCalls()).toBe(2);
});

test("View all reports stale_comparison from diffBatch directly without falling back to per-file diff RPCs", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "batchTerminalError" },
  });
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:查看全部");
  await app.press("id:workspace-panel >> label:查看全部");
  await app.waitFor("id:center-changes-view");
  await app.waitFor("text:比较范围已变动，请刷新后查看差异。");
  expect(sent(app)).toContain("ws.diffBatch:2");
  expect(sent(app)).not.toContain("ws.diff:");
});

test("View all silently revalidates cached status and renders newly changed files", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "staleCacheRevalidate" },
  });
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:查看全部");
  await app.press("id:workspace-panel >> label:查看全部");
  await app.waitFor("id:center-changes-view");
  await app.waitFor("text:Revalidated readme change");
  expect(sent(app).split("ws.status").length - 1).toBe(2);
});

test("cold-cache central file tab waits for status rootPath before loading and binding draft scope", async () => {
  // The phone composer starts a cold read with the right workspace panel unmounted.
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "coldFileLink" },
  });
  await app.waitFor("text:请查看 package.json 并核对依赖。");
  await app.press("id:conversation-messages >> text:package.json");
  await app.waitFor("id:center-file-view-apps/host/package.json");
  await app.waitUntil(() => sent(app).includes("ws.status"));

  // File read must wait until status resolves the checkout rootPath so draft scope never drifts.
  expect(sent(app).split("ws.status").length - 1).toBe(1);
  expect(sent(app)).not.toContain("taskWorkspace.file apps/host/package.json");

  await app.press("label:Finish status");
  await app.waitFor("label:编辑");
  await app.press("label:编辑");
  await app.waitFor("label:文件内容");
  await app.type("label:文件内容", "// cold-bound\n");
  await app.press("label:Check drafts");
  await app.waitFor("text:Dirty");
  await app.press("label:保存");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.save"));
  await app.press("label:Check drafts");
  await app.waitFor("text:Clean");
});

test("fetching remote in the right sidebar refreshes open committed diff tabs and keeps diff toggle fresh", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "compare-fetch" },
  });
  await app.waitFor("id:workspace-panel >> label:更改");
  await app.press("id:workspace-panel >> label:更改");
  await app.waitFor("id:workspace-panel >> label:已提交 · src/login.ts");
  await app.press("id:workspace-panel >> label:已提交 · src/login.ts");
  await app.waitFor("text:committed v1");

  // Click Fetch remote in the right sidebar: both sidebar and open center diff tab refresh.
  await app.press("id:workspace-panel >> label:刷新远端");
  await app.waitFor("text:committed v2");
  await app.waitUntil(
    () =>
      app.accessibility("id:workspace-panel >> label:刷新远端")?.busy === false,
  );
  expect(app.texts().some((text) => text.includes("99887766"))).toBe(false);
  expect(app.texts().some((text) => text.includes("已刷新"))).toBe(false);
  expect(app.texts().some((text) => text.includes("本地快照"))).toBe(false);
  expect(app.texts()).not.toContain("所有更改");

  // Switching Diff -> File -> Diff uses the refreshed committed snapshot without stale_comparison.
  await app.press("id:center-file-path >> label:文件");
  await app.waitFor("id:workspace-file");
  await app.press("id:center-file-path >> label:差异");
  await app.waitFor("text:committed v2");
});

test("temp sessions hide all context UI while main task keeps context, and support switching same-machine agents in draft and persisted states", async () => {
  const app = await scenarioApp("runtimeContext");
  await app.waitFor("id:center-tab-add");

  // 1. Main task conversation still displays context metric & context sources tray.
  await app.waitFor(
    "id:composer-metric-context >> label:上下文 50% · 100.0K / 200.0K tokens",
  );
  await app.hover("id:composer-metric-context");
  await app.waitFor("label:上下文来源");
  await app.press("label:关闭");

  // 2. Open a temporary session in draft state.
  await openTemp(app);
  expect(app.shows("id:temp-session-bar >> label:新会话")).toBe(false);
  expect(app.shows("id:composer-metric-context")).toBe(false);
  expect(app.shows("id:composer-agent-name")).toBe(false);
  await app.waitFor("id:runtime-picker");

  // 3. Switch agent in draft state via RuntimePicker: shows "换一位", filters to same-machine agents only.
  await app.press("id:runtime-picker");
  await app.waitFor("text:换一位");
  expect(app.shows("text:新建聊天")).toBe(false);
  expect(app.shows("role:radio[Bo]")).toBe(true);
  expect(app.shows("role:radio[RemoteZed]")).toBe(false);
  await app.press("role:radio[Bo]");
  await app.waitUntil(() => sent(app).includes("conversations.setSteward"));
  await app.waitFor("id:runtime-picker >> text:Bo · gpt-5 · 本机");
  await app.waitFor("text:和 Bo 聊天");

  // 4. Send a message so the temp session becomes persisted with session context + usage.
  await app.type(composerInput, "草稿换人后的首条消息");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：草稿换人后的首条消息",
  );

  // 5. After sending messages, temp session STILL hides context ring, context sources, and reset-context button.
  expect(app.shows("id:temp-session-bar >> label:新会话")).toBe(false);
  expect(app.shows("id:composer-metric-context")).toBe(false);
  await app.waitFor("id:composer-metric-usage");
  await app.hover("id:composer-token-meter");
  await app.waitFor("text:累计消耗");
  expect(app.shows("text:当前上下文")).toBe(false);
  expect(app.shows("label:上下文来源")).toBe(false);
  await app.press("label:关闭");

  // 6. Slash /clear does not invoke conversations.resetContext in a temporary session.
  await app.type(composerInput, "/clear");
  await app.keyboard.press("enter");
  await app.waitFor(
    "text:已在 /Users/zhongyuanzhang/test/Setsuna 收到：/clear",
  );
  expect(sent(app)).not.toContain("conversations.resetContext");

  // 7. After sending messages, temp session can STILL switch agents (both named agent and runtime binding).
  expect(app.shows("id:composer-agent-name")).toBe(false);
  await app.press("id:runtime-picker");
  await app.waitFor("text:换一位");
  await app.press("role:radio[Ada]");
  await app.waitFor("id:runtime-picker >> text:Ada · claude-sonnet · 本机");
  await app.press("id:runtime-picker");
  await app.waitFor("label:选择运行时和模型");
  await app.press("label:选择运行时和模型");
  await app.waitFor("label:应用配置");
  await app.press("label:应用配置");
  await app.waitUntil(() => sent(app).includes("agents.resolveRuntime"));
  expect(
    sent(app).split("conversations.setSteward").length,
  ).toBeGreaterThanOrEqual(4);

  // 8. Returning to main task conversation still shows its context metric untouched.
  await app.press("id:center-tab-main");
  await app.waitFor(
    "id:composer-metric-context >> label:上下文 50% · 100.0K / 200.0K tokens",
  );
});
