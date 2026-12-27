import { control } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open } from "nsh/test";
import { test } from "./async-test";

import { settingsColumnWidth } from "../src/pages/settings/layout";
import { settingsNavWidth } from "../src/pages/settings/navigation";

const fixture = "./fixtures/chat-card-widths.tsx";
const page = "id:settings-page";
const back = `${page} >> label:Back`;

test("desktop settings fill the window and keep the section on resize", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Task draft");
  await app.press("label:Settings");
  await app.waitFor(back);
  function checkPage(width: number, height: number) {
    const settings = expectPresent(app.layout(page));
    const bar = expectPresent(app.layout("id:subscription-bar"));
    expect(settings.width).toBe(width);
    expect(settings.height).toBe(height - control.lg);
    expect(bar.y).toBe(height - control.lg);
    expect(bar.height).toBe(control.lg);
    expect(bar.clipped).toBe(false);
    expect(
      app.accessibility("id:subscription-bar >> label:Settings")?.selected,
    ).toBe(true);
    const button = expectPresent(app.layout(back));
    expect(button.x).toBeLessThan(32);
    expect(button.y).toBeLessThan(32);
    expect(button.clipped).toBe(false);
  }

  checkPage(1440, 900);
  // Navigation keeps a fixed width while the form/list reading column stays centered and bounded.
  const agent = `${page} >> label:Ada >> nth=0`;
  const wideBox = expectPresent(app.layout(agent));
  expect(wideBox.x).toBeGreaterThan(settingsNavWidth);
  expect(wideBox.width).toBeLessThanOrEqual(settingsColumnWidth);
  expect(wideBox.clipped).toBe(false);
  await app.setViewport(1280, 800);
  checkPage(1280, 800);
  const mediumBox = expectPresent(app.layout(agent));
  expect(mediumBox.x).toBeGreaterThan(settingsNavWidth);
  expect(mediumBox.width).toBe(wideBox.width);
  expect(mediumBox.clipped).toBe(false);
  await app.press("label:Appearance");
  await app.waitFor("label:Light");
  expect(app.count("text:This device")).toBe(2);
  expect(app.shows("text:Agents and tools")).toBe(true);
  expect(expectPresent(app.layout("label:Conversation rail")).clipped).toBe(
    false,
  );

  await app.setViewport(1280, 520);
  checkPage(1280, 520);
  expect(app.accessibility("label:Appearance")?.selected).toBe(true);
  await app.scroll(`${page} >> label:Agents`, 600);
  expect(expectPresent(app.layout("label:Appearance")).clipped).toBe(false);
  await app.scroll("label:Light", 900);
  expect(expectPresent(app.layout("label:Conversation rail")).clipped).toBe(
    false,
  );
  await app.press(back);
  await app.waitFor("label:Task draft");
  expect(app.shows(page)).toBe(false);
  app.dispose();
});

test("Escape leaves an editor before it leaves desktop settings", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:Task draft");
  await app.press("label:Settings");
  await app.press("label:New");
  await app.waitFor("role:dialog >> nth=1");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(app.shows(back)).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("label:Task draft");
  app.dispose();
});

test("theme previews keep a compact window shape when settings resize", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Task draft");
  await app.press("label:Settings");
  const preview = "label:Light >> id:theme-preview";
  for (const width of [1440, 1920, 820, 640]) {
    await app.setViewport(width, 900);
    await app.press("label:Appearance");
    await app.waitFor(preview);
    const box = expectPresent(app.layout(preview));
    expect(box.clipped).toBe(false);
    expect(Math.abs(box.height - (box.width * 10) / 16)).toBeLessThan(1);
    expect(box.width).toBeLessThanOrEqual(224);
  }
  app.dispose();
});

const english = [
  "Agents and tools",
  "Leader",
  "Custom agents",
  "Runtimes",
  "MCP servers",
  "Skills",
  "Plugins",
  "Workflow",
  "Chats",
  "Prompts",
  "Memory",
  "Tasks",
  "Workspaces",
  "Archived",
  "Connections",
  "Machines",
  "Messaging",
  "Remote access",
  "This device",
  "Appearance",
  "Keyboard shortcuts",
  "Notifications",
  "Usage and maintenance",
  "Usage",
  "SSH logs",
  "Beta",
  "Update",
];
const chinese = [
  "智能体与工具",
  "Leader",
  "自定义智能体",
  "运行方式",
  "MCP 服务器",
  "技能",
  "插件",
  "工作流",
  "聊天",
  "提示词",
  "记忆",
  "任务",
  "工作区",
  "已归档",
  "连接",
  "机器",
  "外部聊天",
  "手机远程连接",
  "此设备",
  "外观",
  "快捷键",
  "通知",
  "用量与维护",
  "用量",
  "SSH 日志",
  "Beta",
  "更新",
];

for (const width of [1360, 834, 390]) {
  for (const zh of [false, true]) {
    const locale = zh ? "zh-CN" : "en-US";
    test(`the five groups keep all 22 entries in order at ${width} in ${locale}`, async () => {
      const app = await open("./fixtures/beta-settings.tsx", {
        width,
        height: 960,
        locale,
        urlScheme: "yuki://fixture/full-dynamic",
      });
      const order = zh ? chinese : english;
      const back = zh ? "label:返回" : "label:Back";
      const check = (editing: boolean) => {
        const items = app.texts().filter((text) => order.includes(text));
        expect(items.slice(0, order.length)).toEqual(order);
        expect(app.shows(zh ? "label:查看范围" : "label:View hosts")).toBe(
          false,
        );
        expect(app.shows(zh ? "label:编辑目标" : "label:Edit host")).toBe(
          editing,
        );
      };
      await app.waitFor("id:beta-host-chooser");
      if (width === 390) {
        await app.press(back);
      }
      check(width !== 390);
      await app.press(zh ? "label:工作区" : "label:Workspaces");
      await app.waitFor(zh ? "label:查看范围" : "label:View hosts");
      if (width === 390) {
        await app.press(back);
        check(false);
      } else {
        expect(app.count(zh ? "text:工作流" : "text:Workflow")).toBe(2);
        await app.press("label:Toggle machines");
        check(false);
      }
      app.dispose();
    });
  }
}
