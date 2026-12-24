import { expect, open, test } from "nsh/test";
import { shortcuts } from "../src/ui/behaviors/shortcuts";

// The app's shortcuts: a hint names the key that works, written as the platform writes it (nsh's
// `keymap.label`: ⌘ on a Mac, Ctrl elsewhere, ↩ and Enter for the same key), and the same name is
// what the binding and the hint read.

const viewport = { width: 800, height: 600, locale: "en-US" };
const fixture = "./fixtures/shortcuts.tsx";
const created = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls: tasks.create")) ?? "";

/** How each platform writes the two keys a button names. */
const platforms = [
  { os: "macos", send: "⌘↩", save: "⌘S" },
  { os: "windows", send: "Ctrl+Enter", save: "Ctrl+S" },
  { os: "linux", send: "Ctrl+Enter", save: "Ctrl+S" },
  { os: "web", send: "Ctrl+Enter", save: "Ctrl+S" },
] as const;

test("no two of the app's shortcuts share a keystroke", () => {
  const keys = Object.values(shortcuts);
  expect(new Set(keys).size).toBe(keys.length);
});

for (const { os, send, save } of platforms) {
  test(`on ${os} a button names its shortcut as the platform writes it, and that key works`, async () => {
    const app = await open(fixture, { ...viewport, platform: os });
    expect(app.shows(`text:${send}`)).toBe(true);
    expect(app.shows(`text:${save}`)).toBe(true);
    // The keystroke as the code writes it is never what the interface shows.
    expect(app.shows("text:mod+enter")).toBe(false);
    expect(app.shows("text:mod+s")).toBe(false);
    await app.keyboard.press("mod+enter");
    await app.waitFor("text:send");
    await app.keyboard.press("mod+s");
    await app.waitFor("text:save");
  });

  test(`on ${os} a new task's Create button names the key that sends the form, and that key sends`, async () => {
    const app = await open("./fixtures/new-task.tsx", {
      width: 1280,
      height: 800,
      locale: "en-US",
      platform: os,
    });
    expect(app.shows(`text:${send}`)).toBe(true);
    // The key sends from the description, where Enter is a new line (`submitKeys`).
    await app.type("label:Title", "Note");
    await app.type("label:Description", "Ready when reviewed");
    await app.keyboard.press("mod+enter");
    await app.waitUntil(() => created(app) !== "");
  });
}

test("the sidebar's search button says the key that opens the palette", async () => {
  const app = await open("./fixtures/sidebar-alignment.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "macos",
  });
  await app.hover("id:sidebar-palette-icon");
  await app.waitFor("text:Search and commands (⌘K)");
});
