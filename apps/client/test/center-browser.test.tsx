import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/center-browser.tsx";

const openAt = (
  scenario: "legacy" | "singleNode" | "multiNode" = "multiNode",
  locale: "zh-CN" | "en-US" = "zh-CN",
) =>
  open(fixture, {
    width: 1280,
    height: 840,
    locale,
    platform: "web",
    storage: { scenario },
  });

const sent = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((one) => one.startsWith("Sent:")) ?? "Sent:").trim();

test("old host without taskWorkspace.browserOpen hides browser menu entry completely", async () => {
  const app = await openAt("legacy", "zh-CN");
  await app.waitFor("id:center-tab-add");
  // When only terminalOpen exists, + button is direct terminal with no Browser option.
  expect(app.accessibility("id:center-tab-add")?.label).toBe("新建终端");
  expect(sent(app)).not.toContain("browserNodes");
  expect(sent(app)).not.toContain("browserOpen");
});

test("+ offers exactly three actions and opens the workspace default browser directly", async () => {
  const app = await openAt();
  await app.press("id:center-tab-add");
  await app.waitFor("text:dev");
  expect(app.count("role:menuitem")).toBe(3);
  expect(app.shows("role:menuitem[终端]")).toBe(true);
  expect(app.shows("role:menuitem[自由聊天]")).toBe(true);
  expect(app.count("role:menuitem[浏览器]")).toBe(1);
  await app.press("role:menuitem[浏览器]");
  await app.waitFor("id:center-browser-view-br-1");
  expect(sent(app)).toContain(
    "browserOpen:host:dev:named:default:managed:t2:d1:about:blank",
  );
  expect(app.texts().join(" ")).toContain("dev · 无头");
});

test("the toolbar switches ready nodes in a new tab using the destination mode, current URL and profile", async () => {
  const app = await openAt();
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[浏览器]");
  await app.waitFor("id:center-browser-view-br-1");
  await app.press("id:browser-profile-badge");
  await app.press("role:menuitem[无痕模式]");
  await app.waitFor("id:center-browser-view-br-2");
  await app.clear("label:地址栏");
  await app.type("label:地址栏", "https://example.com/page");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    sent(app).includes("browserNavigate:url:https://example.com/page"),
  );
  await app.waitFor("role:button[切换浏览器节点]");
  await app.press("id:browser-node-badge");
  await app.waitFor("role:menuitem[MacBook-Pro-96]");
  expect(app.shows("role:menuitem[offline-box]")).toBe(false);
  const beforeReselect = sent(app);
  await app.press("role:menuitem[dev]");
  expect(sent(app).slice(beforeReselect.length)).not.toContain("browserOpen:");
  await app.press("id:browser-node-badge");
  await app.press("role:menuitem[MacBook-Pro-96]");
  await app.waitFor("id:center-browser-view-br-3");
  expect(sent(app)).toContain(
    "browserOpen:client:mac-96:incognito:attach:t2:d1:https://example.com/page",
  );
  await app.waitUntil(() => sent(app).includes("browserDetach:br-2"));
  await app.waitUntil(() => sent(app).includes("browserAttach:br-3"));
  expect(app.texts().join(" ")).toContain("MacBook-Pro-96 · 本机 Chrome");
  expect(sent(app)).not.toContain("browserClose");
  const before = sent(app);
  await app.press("id:center-tab-browser:br-2");
  await app.waitUntil(() =>
    sent(app).slice(before.length).includes("browserAttach:br-2"),
  );
});

test("switching nodes during private input does not send the page address to another machine", async () => {
  const app = await openAt();
  await app.press("id:center-tab-add");
  await app.press("role:menuitem[浏览器]");
  await app.waitFor("id:center-browser-view-br-1");
  await app.press("label:Push agent state");
  await app.waitFor("id:browser-agent-status");
  expect(app.value("label:地址栏")).toBe("https://github.com/zzy7517/Yuki");
  await app.press("id:browser-control-toggle");
  await app.waitFor("id:browser-human-status");
  await app.press("id:browser-secret-toggle");
  await app.waitFor("id:browser-secret-status");
  await app.press("id:browser-node-badge");
  await app.press("role:menuitem[MacBook-Pro-96]");
  await app.waitFor("id:center-browser-view-br-2");
  expect(sent(app)).toContain(
    "browserOpen:client:mac-96:named:default:attach:t2:d1:about:blank",
  );
});

test("hidden tab immediately detaches, returning re-attaches, queued frame backpressure acks, and host reconnect recovers", async () => {
  const app = await openAt("singleNode", "zh-CN");
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[浏览器]");
  await app.press("role:menuitem[浏览器]");

  await app.waitFor("id:center-browser-view-br-1");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserAttach:br-1"),
  );

  expect(app.shows("id:browser-node-badge")).toBe(true);
  expect(app.shows("role:button[切换浏览器节点]")).toBe(false);

  // Pushing two frames while the headless WebView stub hasn't sent ready supersedes slot 1
  // and immediately acks seq 1 so backpressure never stalls.
  await app.press("label:Push frame");
  await app.press("label:Push frame");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserFrameAck:br-1:1"),
  );

  // Switch away to Main tab -> active() becomes false -> immediate browserDetach (zero bandwidth).
  await app.press("id:center-tab-main");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserDetach:br-1"),
  );

  // Switch back to Browser tab -> active() becomes true -> automatic browserAttach!
  const attachCountBefore = sent(app).split(
    "taskWorkspace.browserAttach:br-1",
  ).length;
  await app.press("id:center-tab-browser:br-1");
  await app.waitUntil(
    () =>
      sent(app).split("taskWorkspace.browserAttach:br-1").length >
      attachCountBefore,
  );

  // Host disconnect shows offline state; reconnect automatically re-attaches.
  const beforeReconnect = sent(app);
  await app.press("label:Drop host");
  await app.waitFor("text:与主机的连接已断开");
  const attachCountWhileDown = sent(app).split(
    "taskWorkspace.browserAttach:br-1",
  ).length;
  await app.press("label:Reconnect host");
  await app.waitUntil(
    () =>
      sent(app).split("taskWorkspace.browserAttach:br-1").length >
      attachCountWhileDown,
  );
  expect(sent(app).slice(beforeReconnect.length)).not.toContain("player:focus");
});

test("player startup timeout shows error state and allows retry", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 840,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "startupTimeout" },
    clock: {},
  });
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[浏览器]");
  await app.press("role:menuitem[浏览器]");
  await app.waitFor("id:center-browser-view-br-1");

  await expectPresent(app.clock).runFor(10_500);
  await app.waitFor("text:浏览器画布加载失败。");
  expect(app.shows("role:button[切换浏览器节点]")).toBe(true);
  await app.press("label:重试");
  expect(app.shows("text:浏览器画布加载失败。")).toBe(false);
});

test("native control bar supports URL allowlist validation, navigation, HITL control switch, secretTaint, console badge, dialogs, and closed reopen", async () => {
  const app = await openAt("singleNode", "zh-CN");
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[浏览器]");
  await app.press("role:menuitem[浏览器]");
  await app.waitFor("id:center-browser-view-br-1");

  // Invalid scheme is rejected locally without calling browserNavigate.
  await app.clear("label:地址栏");
  await app.type("label:地址栏", "file:///etc/passwd");
  await app.keyboard.press("enter");
  await app.waitFor("id:browser-address-error");
  expect(sent(app)).not.toContain("browserNavigate");

  // A rejected navigation leaves the draft editable and never focuses the old page.
  const beforeFailure = sent(app);
  await app.clear("label:地址栏");
  await app.type("label:地址栏", "localhost:3000/fail");
  await app.keyboard.press("enter");
  await app.waitFor("id:browser-address-error");
  expect(sent(app).slice(beforeFailure.length)).not.toContain("player:focus");
  expect(app.value("label:地址栏")).toBe("http://localhost:3000/fail");

  // Valid bare loopback URL normalizes to http:// and navigates.
  await app.clear("label:地址栏");
  await app.type("label:地址栏", "localhost:3000/app");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    sent(app).includes(
      "taskWorkspace.browserNavigate:url:http://localhost:3000/app",
    ),
  );

  expect(sent(app)).toContain(
    "browserNavigate:url:http://localhost:3000/app | player:focus",
  );
  // Back button becomes enabled and sends back navigation.
  await app.press("id:browser-back");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserNavigate:back"),
  );

  // Live state push updates tab title, shows Agent operating status and console error count.
  await app.press("label:Push agent state");
  await app.waitFor("id:browser-agent-status");
  await app.waitFor("id:browser-console-errors");
  expect(app.texts().join(" ")).toContain("Worker 操作中");
  expect(app.texts().join(" ")).toContain("3 个网页错误");
  expect(app.texts().join(" ")).toContain("Yuki Repo");

  await app.press("id:browser-console-errors");
  await app.waitFor("text:Permissions policy violation");
  expect(app.texts().join(" ")).toContain("https://static.test/page.js");
  await app.keyboard.press("escape");

  // Takeover -> Human control; toggle secretTaint -> Private input active; Release -> back to idle.
  await app.press("id:browser-control-toggle");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserControl:takeover"),
  );
  await app.waitFor("id:browser-human-status");
  expect(sent(app)).toContain("browserControl:takeover | player:focus");

  await app.press("id:browser-secret-toggle");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserControl:secretTaint:true"),
  );
  await app.waitFor("id:browser-secret-status");
  expect(app.shows("id:browser-console-errors")).toBe(false);
  expect(app.texts().join(" ")).toContain("登录隐私保护中");

  await app.press("id:browser-control-toggle");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserControl:release"),
  );

  // Dialog event renders inline confirm bar and sends dialogResponse.
  await app.press("label:Push dialog");
  await app.waitFor("id:browser-dialog-bar");
  await app.press("id:browser-dialog-bar >> label:确定");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserInput:br-1:dialogResponse"),
  );

  // Closed event shows recovery bar and Reopen opens a fresh tab (br-2).
  await app.press("label:Push closed");
  await app.waitFor("id:browser-ended-bar");
  await app.press("id:browser-ended-bar >> label:重新打开浏览器");
  await app.waitFor("id:center-browser-view-br-2");

  // Closing the tab calls browserClose and removes the tab bar.
  await app.press("id:center-tab-close-browser:br-2");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserClose:br-2"),
  );
  expect(app.shows("id:center-tab-bar")).toBe(false);
});

test("native <select> overlay, download relay bar (save without auto-exec), and Profile switching/creation work end-to-end", async () => {
  const app = await openAt("singleNode", "zh-CN");
  await app.waitFor("id:center-tab-add");
  await app.press("id:center-tab-add");
  await app.waitFor("role:menuitem[浏览器]");
  await app.press("role:menuitem[浏览器]");
  await app.waitFor("id:center-browser-view-br-1");
  expect(sent(app)).toContain(
    "taskWorkspace.browserOpen:host:dev:named:default",
  );

  // 1) Native <select> popup renders options, ignores disabled item, and sends selectedIndices on click.
  await app.press("label:Push select");
  await app.waitFor("id:browser-select-popup");
  await app.press("id:browser-select-option-1");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.browserInput:br-1:selectPopupResponse:1"),
  );
  expect(app.shows("id:browser-select-popup")).toBe(false);

  await app.press("label:Push multi");
  await app.waitFor("id:browser-select-popup");
  await app.press("id:browser-select-option-1");
  expect(app.shows("id:browser-select-popup")).toBe(true);
  expect(app.enabled("id:browser-select-option-2")).toBe(false);
  await app.press("id:browser-select-popup >> label:应用");
  await app.waitUntil(() =>
    sent(app).includes(
      "taskWorkspace.browserInput:br-1:selectPopupResponse:0,1",
    ),
  );

  // 2) Download relay bar shows completed file and invokes AttachmentFiles.save on explicit user click.
  await app.press("label:Push download");
  await app.waitFor("id:browser-download-bar");
  expect(app.texts().join(" ")).toContain("report.csv");
  expect(sent(app)).not.toContain("attachmentFiles.save");
  await app.press("id:browser-download-bar >> label:保存");
  await app.waitUntil(() =>
    sent(app).includes("attachmentFiles.save:att-dl-1:report.csv"),
  );

  // 3) Profile switcher opens Incognito tab and creates a new named profile tab.
  await app.press("id:browser-profile-badge");
  await app.waitFor("role:menuitem[无痕模式]");
  await app.press("role:menuitem[无痕模式]");
  await app.waitFor("id:center-browser-view-br-2");
  expect(sent(app)).toContain("taskWorkspace.browserOpen:host:dev:incognito");

  await app.press("id:browser-profile-badge");
  await app.waitFor("role:menuitem[新建命名 Profile…]");
  await app.press("role:menuitem[新建命名 Profile…]");
  await app.waitFor("label:Profile 名称");
  await app.type("label:Profile 名称", "work-qa");
  await app.press("label:打开");
  await app.waitFor("id:center-browser-view-br-3");
  expect(sent(app)).toContain(
    "taskWorkspace.browserOpen:host:dev:named:work-qa",
  );
});
