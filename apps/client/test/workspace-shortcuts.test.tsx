import { expect, open, type App } from "nsh/test";
import { test } from "./async-test";

const key = "yuki.workspace.shortcuts.v1";
const settings = async (storage: Record<string, string> = {}) => {
  const app = await open("./fixtures/chat-card-widths.tsx", {
    width: 1440,
    height: 900,
    platform: "linux",
    locale: "en-US",
    storage,
  });
  await app.waitFor("label:Task draft");
  await app.press("label:Settings");
  await app.waitFor("label:Keyboard shortcuts");
  await app.press("label:Keyboard shortcuts");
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
