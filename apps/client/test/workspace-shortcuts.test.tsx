import { expect, open, type App } from "nsh/test";
import { dark, light } from "../src/ui/theme";
import { shortcutInputColors } from "../src/pages/settings/shortcuts";
import { test } from "./async-test";

const key = "yuki.workspace.shortcuts.v1";
const settings = async (
  storage: Record<string, string> = {},
  options: {
    platform?: "linux" | "macos";
    locale?: "en-US" | "zh-CN";
    colorScheme?: "light" | "dark";
  } = {},
) => {
  const mode = options.colorScheme ?? "light";
  const zh = options.locale === "zh-CN";
  const app = await open("./fixtures/chat-card-widths.tsx", {
    width: 1440,
    height: 900,
    platform: options.platform ?? "linux",
    locale: options.locale ?? "en-US",
    colorScheme: mode,
    urlScheme: `yuki://fixture?width=standard&theme=${mode}`,
    storage,
  });
  await app.waitFor(zh ? "label:任务草稿" : "label:Task draft");
  await app.press(zh ? "label:设置" : "label:Settings");
  await app.waitFor(zh ? "label:快捷键" : "label:Keyboard shortcuts");
  await app.press(zh ? "label:快捷键" : "label:Keyboard shortcuts");
  await app.waitFor("id:shortcut-definition");
  return app;
};

async function record(app: App, action: string, stroke: string) {
  await app.waitUntil(() => app.enabled(`id:shortcut-${action}`));
  await app.press(`id:shortcut-${action}`);
  await app.keyboard.press(stroke);
}

test("saved shortcuts appear in Settings, and resetting one cannot take another action's key", async () => {
  const app = await settings({
    [key]: JSON.stringify({
      definition: "ctrl+9",
      codeBack: "ctrl+b",
      references: "",
    }),
  });
  await app.waitFor("text:Ctrl+9");
  expect(app.shows("text:Not assigned")).toBe(true);
  await app.press("id:reset-shortcut-definition");
  await app.waitFor("text:Already used by Go back");
  expect(app.shows("text:Ctrl+9")).toBe(true);
  await app.press("id:reset-shortcut-codeBack");
  await app.press("id:reset-shortcut-definition");
  await app.waitFor("text:Ctrl+B");
  expect(JSON.parse(app.storage()[key])).toEqual({ references: "" });
  await app.press("label:Restore defaults");
  await app.waitFor("text:Alt+F7");
  expect(JSON.parse(app.storage()[key])).toEqual({});
  app.dispose();
});

// Only a platform host delivers raw key-down events to nsh's ShortcutInput. The JS runner
// dispatches existing commands only. workCounts is the headless-only API in nsh 0.11.
function nativeKeyboard(app: App): boolean {
  try {
    app.workCounts();
    return false;
  } catch (error) {
    if (String(error).includes("unsupported")) {
      return true;
    }
    throw error;
  }
}

test("native recording rejects collisions and restores the saved choice on restart", async () => {
  const app = await settings();
  if (!nativeKeyboard(app)) {
    app.dispose();
    return;
  }
  await record(app, "definition", "ctrl+shift+n");
  await app.waitFor("text:Already used by Search files");
  await record(app, "definition", "ctrl+s");
  await app.waitFor("text:This shortcut is reserved");
  await record(app, "definition", "a");
  await app.waitFor("text:Use a modifier or a function key");
  await record(app, "definition", "ctrl+9");
  await app.waitUntil(() => Object.hasOwn(app.storage(), key));
  const saved = app.storage();
  expect(JSON.parse(saved[key])).toEqual({ definition: "ctrl+9" });
  app.dispose();

  const next = await settings(saved);
  await record(next, "codeBack", "ctrl+9");
  await next.waitFor("text:Already used by Go to definition");
  await record(next, "codeBack", "escape");
  expect(next.shows("id:shortcut-definition")).toBe(true);
  await record(next, "references", "backspace");
  await next.waitFor("text:Not assigned");
  expect(JSON.parse(next.storage()[key])).toEqual({
    definition: "ctrl+9",
    references: "",
  });
  await next.press("id:reset-shortcut-definition");
  await next.waitFor("text:Ctrl+B");
  await next.press("label:Restore defaults");
  await next.waitFor("text:Alt+F7");
  expect(JSON.parse(next.storage()[key])).toEqual({});
  next.dispose();
});

test("a broken saved shortcut cannot be silently lost by editing the next row", async () => {
  const raw = JSON.stringify({ files: "ctrl+1", codeBack: "bad-key" });
  const app = await settings({ [key]: raw });
  await app.waitFor("text:Ctrl+1");
  expect(app.enabled("id:shortcut-definition")).toBe(false);
  expect(app.storage()[key]).toBe(raw);
  await app.press("label:Restore defaults");
  await app.waitFor("text:Ctrl+Shift+N");
  expect(app.enabled("id:shortcut-definition")).toBe(true);
  expect(app.storage()[`${key}.invalid`]).toBe(raw);
  app.dispose();
});

test("corrupt JSON and duplicate bindings require an explicit reset", async () => {
  for (const raw of ["{", JSON.stringify({ files: "ctrl+b" })]) {
    const app = await settings({ [key]: raw });
    await app.waitUntil(() => app.enabled("label:Restore defaults"));
    expect(app.enabled("id:shortcut-files")).toBe(false);
    expect(app.storage()[key]).toBe(raw);
    await app.press("label:Restore defaults");
    await app.waitUntil(() => app.enabled("id:shortcut-files"));
    expect(app.storage()[`${key}.invalid`]).toBe(raw);
    app.dispose();
  }
});

test("lists all real shortcut groups and only shows reset actions when customized", async () => {
  const en = await settings({}, { platform: "macos", locale: "en-US" });
  expect(en.shows("id:shortcuts-group-global")).toBe(true);
  expect(en.shows("id:shortcuts-group-chat")).toBe(true);
  expect(en.shows("id:shortcuts-group-navigation")).toBe(true);
  expect(en.shows("id:shortcuts-group-workspace")).toBe(true);
  // Key built-in shortcuts are shown with platform labels.
  expect(en.shows("id:builtin-shortcut-palette >> text:⌘K")).toBe(true);
  expect(en.shows("id:builtin-shortcut-zen >> text:⌘.")).toBe(true);
  expect(en.shows("id:builtin-shortcut-chatFind >> text:⌘F")).toBe(true);
  expect(en.shows("id:builtin-shortcut-save >> text:⌘S")).toBe(true);
  expect(en.shows("id:builtin-shortcut-closeTab >> text:⌘W")).toBe(true);
  expect(en.shows("id:builtin-shortcut-diffStep >> text:F7")).toBe(true);
  // No reset clutter when every shortcut is at its default.
  expect(en.shows("label:Restore defaults")).toBe(false);
  expect(en.shows("id:reset-shortcut-files")).toBe(false);
  expect(en.shows("id:reset-shortcut-definition")).toBe(false);
  en.dispose();

  // Chinese locale shows all four groups cleanly without default reset noise.
  const zh = await settings({}, { platform: "macos", locale: "zh-CN" });
  const shown = zh.texts().join("\n");
  for (const heading of [
    "全局与导航",
    "聊天与输入",
    "搜索与代码跳转",
    "工作区与审阅",
  ]) {
    expect(shown).toContain(heading);
  }
  expect(zh.shows("label:全部恢复默认")).toBe(false);
  expect(zh.shows("id:reset-shortcut-definition")).toBe(false);
  zh.dispose();

  // Only the modified row shows its Reset button, and both disappear after resetting.
  const modified = await settings({
    [key]: JSON.stringify({ definition: "ctrl+9" }),
  });
  await modified.waitFor("text:Ctrl+9");
  expect(modified.shows("label:Restore defaults")).toBe(true);
  expect(modified.shows("id:reset-shortcut-definition")).toBe(true);
  expect(modified.shows("id:reset-shortcut-files")).toBe(false);
  await modified.press("id:reset-shortcut-definition");
  await modified.waitFor("text:Ctrl+B");
  expect(modified.shows("id:reset-shortcut-definition")).toBe(false);
  expect(modified.shows("label:Restore defaults")).toBe(false);
  modified.dispose();
});

test("keycap input preserves readable contrast in both light and dark modes", async () => {
  expect(
    shortcutInputColors(dark, { invalid: false, overridden: false }),
  ).toEqual({
    color: dark.ink,
    backgroundColor: dark.surface,
    borderColor: dark.border,
  });
  expect(
    shortcutInputColors(dark, {
      invalid: false,
      overridden: true,
      empty: true,
    }),
  ).toEqual({
    color: dark.muted,
    backgroundColor: dark.surface,
    borderColor: dark.strong,
  });
  expect(
    shortcutInputColors(dark, { invalid: true, overridden: false }).borderColor,
  ).toBe(dark.red);
  expect(
    shortcutInputColors(light, { invalid: false, overridden: false }),
  ).toEqual({
    color: light.ink,
    backgroundColor: light.surface,
    borderColor: light.border,
  });

  const app = await settings(
    {},
    { platform: "macos", locale: "en-US", colorScheme: "dark" },
  );
  expect(app.viewStyle("id:shortcut-definition")?.backgroundColor).toBe(
    `${dark.surface}ff`,
  );
  app.dispose();
});
