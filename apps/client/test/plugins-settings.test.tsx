import { expectPresent } from "../../../test/expect-present";
import { expect, open } from "nsh/test";
import { test } from "./async-test";
import { settingsColumnWidth } from "../src/pages/settings/layout";
import { settingsNavWidth } from "../src/pages/settings/navigation";

const fixture = "./fixtures/plugins-settings.tsx";

type App = Awaited<ReturnType<typeof open>>;

const calls = (app: App) => app.texts().flatMap((line) => line.split("\n"));

function openPlugins(
  options: {
    mode?: string;
    initial?: string;
    width?: number;
    height?: number;
    locale?: "en-US" | "zh-CN";
    colorScheme?: "light" | "dark";
  } = {},
) {
  const mode = options.mode ?? "ready";
  const query =
    options.initial !== undefined && options.initial !== ""
      ? `?initial=${encodeURIComponent(options.initial)}`
      : "";
  return open(fixture, {
    platform: "linux",
    width: options.width ?? 1440,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
    urlScheme: `yuki://fixture/${mode}${query}`,
  });
}

for (const [layout, width, height, scheme] of [
  ["desktop-light", 1440, 900, "light"],
  ["desktop-dark", 1440, 900, "dark"],
  ["tablet", 834, 900, "light"],
  ["phone", 390, 844, "dark"],
] as const) {
  test(`Settings › Plugins renders grouped plugins, metadata, and actions cleanly on ${layout}`, async () => {
    const app = await openPlugins({ width, height, colorScheme: scheme });
    await app.waitFor("id:plugin-row-yuki.generative-ui");

    expect(app.shows("id:plugins-session-group")).toBe(true);
    expect(app.shows("id:plugins-managed-group")).toBe(true);
    const texts = app.texts();
    expect(texts).toContain("1/2 enabled");
    expect(texts).toContain("Session extensions");
    expect(texts).toContain("Managed in other settings");
    expect(texts).toContain("Generative UI");
    expect(texts).toContain("SQLite Memory Log");
    expect(texts).toContain("v1.0.0");
    expect(texts).toContain("Enabled");
    expect(texts).toContain("Disabled");
    expect(texts).toContain("MCP tools");
    expect(texts).toContain("Local storage");
    expect(texts).toContain("Read history");
    expect(texts).toContain("Prompt context");
    expect(texts).toContain("Client API");

    const sessionGroup = expectPresent(app.layout("id:plugins-session-group"));
    expect(sessionGroup.clipped).toBe(false);
    if (width >= 1200) {
      expect(sessionGroup.x).toBeGreaterThan(settingsNavWidth);
      expect(sessionGroup.width).toBeLessThanOrEqual(settingsColumnWidth);
    }

    const openMemory = expectPresent(app.layout("label:Open Memory"));
    expect(openMemory.clipped).toBe(false);
    app.dispose();
  });
}

test("toggling a session plugin calls plugins.setEnabled and updates live summary; managed plugin navigates to Memory", async () => {
  const app = await openPlugins();
  await app.waitFor("id:plugin-row-yuki.generative-ui");
  expect(app.texts()).toContain("1/2 enabled");

  await app.press("label:Generative UI");
  await app.waitUntil(() =>
    calls(app).some((line) =>
      line.includes(
        'plugins.setEnabled {"pluginId":"yuki.generative-ui","enabled":false}',
      ),
    ),
  );
  await app.waitFor("text:0/2 enabled");
  expect(app.shows("text:1/2 enabled")).toBe(false);

  // Clicking Open Memory jumps directly to Settings › Memory and toggling SQLite syncs plugin state.
  await app.press("label:Open Memory");
  await app.waitFor("id:memory-long-term-group");
  expect(app.shows("id:memory-log-index-group")).toBe(true);
  expect(app.shows("id:plugins-session-group")).toBe(false);
  await app.press("label:SQLite raw log index");
  await app.waitFor("text:Active");
  await app.press("label:Plugins");
  await app.waitFor("id:plugin-row-yuki.memory-log");
  await app.waitFor("text:1/2 enabled");
  app.dispose();
});

test("failed toggle surfaces error toast without altering enabled state", async () => {
  const app = await openPlugins({ mode: "toggle-fail" });
  await app.waitFor("id:plugin-row-yuki.generative-ui");
  await app.press("label:Generative UI");
  await app.waitFor("text:Couldn't update plugin");
  expect(app.texts()).toContain("1/2 enabled");
  app.dispose();
});

test("renders empty, custom plugin fallback, and error-with-retry states", async () => {
  const empty = await openPlugins({ mode: "empty" });
  await empty.waitFor("text:No host plugins registered");
  expect(empty.shows("id:plugins-session-group")).toBe(false);
  empty.dispose();

  const custom = await openPlugins({ mode: "custom" });
  await custom.waitFor("id:plugin-row-acme.linter");
  expect(custom.texts()).toContain("Acme Linter");
  expect(custom.texts()).toContain("v2.3.1");
  expect(custom.texts()).toContain(
    "Checks generated patches against repository lint rules.",
  );
  expect(custom.texts()).toContain("2/3 enabled");
  custom.dispose();

  const errored = await openPlugins({ mode: "error" });
  await errored.waitFor("text:Plugins didn't load");
  await errored.press("label:Retry");
  await errored.waitFor("id:plugin-row-yuki.generative-ui");
  errored.dispose();
});

test("renders complete Chinese copy and navigates to Memory in Chinese", async () => {
  const app = await openPlugins({
    locale: "zh-CN",
    width: 1280,
    height: 800,
  });
  await app.waitFor("id:plugin-row-yuki.generative-ui");
  const texts = app.texts();
  for (const word of [
    "插件",
    "已启用 1/2",
    "会话扩展",
    "由专项设置管理",
    "已启用",
    "已停用",
    "MCP 工具",
    "本地存储",
    "读取历史",
    "提示词上下文",
    "客户端接口",
    "前往记忆设置",
  ]) {
    expect(texts).toContain(word);
  }
  await app.press("label:前往记忆设置");
  await app.waitFor("label:长期记忆");
  app.dispose();
});

test("Tradex is an opt-in workspace plugin controlled by the host", async () => {
  const app = await openPlugins({
    mode: "market",
    locale: "zh-CN",
    height: 1080,
  });
  await app.waitFor(
    "id:plugins-tools-group >> id:plugin-row-yuki.market-watch",
  );
  expect(app.shows("text:工作区工具")).toBe(true);
  expect(app.shows("id:plugins-session-group >> label:Tradex")).toBe(false);
  await app.press("label:Tradex");
  await app.waitFor("text:已启用 2/3");
  expect(calls(app).join(" ")).toContain(
    'plugins.setEnabled {"pluginId":"yuki.market-watch","enabled":true}',
  );
  await app.press("label:Tradex");
  await app.waitFor("text:已启用 1/3");
  app.dispose();
});

test("an older host cannot bring back retired built-in plugins or count their switches", async () => {
  const app = await openPlugins({ mode: "office", locale: "zh-CN" });
  await app.waitFor("id:plugin-row-yuki.generative-ui");
  expect(app.shows("id:plugin-row-yuki.pixel-office")).toBe(false);
  expect(app.shows("id:plugin-row-yuki.diff-explain")).toBe(false);
  expect(app.shows("id:plugin-row-yuki.triage")).toBe(false);
  expect(app.shows("text:任务视图")).toBe(false);
  expect(app.texts()).toContain("已启用 1/2");
  app.dispose();
});
