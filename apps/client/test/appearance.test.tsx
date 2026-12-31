import { Storage } from "nsh";
import { test as asyncTest } from "./async-test";
import { createAppearancePreferences } from "../src/app/appearance-preferences";
import { fixtureList, fixtureRecord, storedJson } from "./fixture-values";
import { parseJson } from "@yuki/json";
import { expectPresent } from "../../../test/expect-present";
import type { ThemeColors } from "@yuki/client-contracts/themes";
import { expect, open, test } from "nsh/test";

// Settings › Appearance: the color mode and the themes as previews,
// the themes as tiles with the user's own after the built-in pair, a theme with one set saying
// which it draws, and the theme file to copy out.

const fixture = "./fixtures/appearance.tsx";
/** How the device keeps the user's themes. */
const storeKey = "yuki.appearance.local-themes.v1";

const set = (fill: string) =>
  Object.fromEntries(
    [
      "base",
      "mantle",
      "surface0",
      "surface2",
      "overlay1",
      "overlay2",
      "subtext0",
      "subtext1",
      "text",
      "red",
      "peach",
      "yellow",
      "green",
      "teal",
      "sapphire",
      "blue",
      "mauve",
      "lavender",
      "pink",
    ].map((role) => [role, fill]),
  ) as unknown as ThemeColors;

const own = [
  {
    id: "local-harbor",
    name: "Harbor",
    light: set("#faf3dd"),
    dark: set("#1f1d2e"),
  },
  { id: "local-day", name: "Day", light: set("#fffaf3") },
];

async function page(
  storage: Record<string, string> = {},
  locale: "en-US" | "zh-CN" = "en-US",
) {
  const app = await open(fixture, {
    width: storage.phone === "1" ? 390 : 1024,
    height: 800,
    locale,
    clock: {},
    storage: { "yuki.appearance": "dark", ...storage },
  });
  await app.waitFor("text:Chosen: dark default");
  return app;
}

/** Whether `text` comes after `other` in reading order: a lower row, or the same row to its right. */
function below(
  app: Awaited<ReturnType<typeof page>>,
  text: string,
  other: string,
) {
  const a = app.layout(`text:${text}`);
  const b = app.layout(`text:${other}`);
  if (!a || !b) {
    return false;
  }
  return Math.abs(a.y - b.y) < 2 ? a.x > b.x : a.y > b.y;
}

test("the reading column defaults to comfortable and respects a saved width", async () => {
  for (const stored of [undefined, "standard", "wide", "comfortable"]) {
    const app = await page(
      stored !== undefined && stored !== ""
        ? { "yuki.chat.width": stored }
        : {},
    );
    expect(app.texts()).toContain(
      `Preferences: ${stored ?? "comfortable"} true`,
    );
    expect(app.storage()["yuki.chat.width"]).toBe(stored);
    app.dispose();
  }
});

test("the outline respects a saved opt-out and saves a new one", async () => {
  const app = await page({ "yuki.chat.rail": "false" });
  expect(app.texts()).toContain("Preferences: comfortable false");
  await app.press("label:Conversation rail");
  await app.waitFor("text:Preferences: comfortable true");
  expect(app.storage()["yuki.chat.rail"]).toBe("true");
  app.dispose();
});

test("the retired extra-narrow preference opens in Narrow", async () => {
  const app = await page({ "yuki.chat.width": "extra-narrow" });
  expect(app.texts()).toContain("Preferences: compact true");
  await app.press("label:Chat content width");
  expect(app.count("label:Extra narrow")).toBe(0);
  app.dispose();
});

test("changing mode only updates previews that support it", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  expect(app.shows("label:System")).toBe(true);
  expect(app.shows("label:Light")).toBe(true);
  expect(app.shows("label:Dark")).toBe(true);
  expect(app.viewStyle("label:Day >> id:theme-preview")?.backgroundColor).toBe(
    "#fffaf3ff",
  );
  expect(
    app.viewStyle("label:Light / Dark >> id:theme-preview")?.backgroundColor,
  ).toBe("#131416ff");
  await app.press("label:Light");
  expect(
    app.viewStyle("label:Light / Dark >> id:theme-preview")?.backgroundColor,
  ).toBe("#fdfdfcff");
  expect(app.viewStyle("label:Day >> id:theme-preview")?.backgroundColor).toBe(
    "#fffaf3ff",
  );
  await app.waitFor("text:Chosen: light default");
  await app.press("label:System");
  await app.waitFor("text:Chosen: system default");
});

test("one built-in theme pairs Light with Dark", async () => {
  const app = await page();
  expect(app.count("id:theme-preview")).toBe(2);
  for (const gone of [
    "Mono",
    "Tone Sand",
    "Windows XP",
    "Windows 98",
    "Snow",
    "Ironfire",
    "Limewash",
    "Dusk",
    "Vercel",
    "Linear",
    "Catppuccin",
    "Dracula",
  ]) {
    expect(app.shows(`label:${gone}`)).toBe(false);
  }
  expect(app.shows("label:Light / Dark")).toBe(false);
  expect(
    app.viewStyle("label:Light >> id:theme-preview")?.backgroundColor,
  ).toBe("#fdfdfcff");
  expect(app.viewStyle("label:Dark >> id:theme-preview")?.backgroundColor).toBe(
    "#131416ff",
  );
  await app.press("label:Light");
  await app.waitFor("text:Chosen: light default");
  await app.press("label:Dark");
  await app.waitFor("text:Chosen: dark default");
});

test("following the system updates the active preview until the user picks a mode", async () => {
  const app = await page();
  await app.press("label:System");
  await app.waitFor("text:Chosen: system default");
  await app.setColorScheme("light");
  await app.waitFor("text:Scheme: light");
  expect(app.accessibility("label:Light")?.selected).toBe(true);
  expect(app.accessibility("label:Dark")?.selected).toBe(false);
  await app.press("label:System");
  await app.waitFor("text:Chosen: light default");
  await app.setColorScheme("dark");
  expect(app.texts()).toContain("Scheme: light");
  await app.press("label:System");
  await app.waitFor("text:Scheme: dark");
  expect(app.accessibility("label:Dark")?.selected).toBe(true);
  await app.press("label:Light");
  await app.waitFor("text:Chosen: light default");
  expect(app.storage()["yuki.appearance"]).toBe("light");
});

test("single-mode themes preserve system preference and export only the available colors", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  await app.press("label:System");
  await app.press("label:Day");
  await app.press("label:Export theme");
  await app.waitFor("text:Export theme");
  const json = app.texts().find((line) => line.includes('"base": "#fffaf3"'));
  const exported = fixtureRecord(parseJson(expectPresent(json)));
  expect(Object.keys(exported)).toEqual(["name", "light"]);
  await app.press("label:Close");
  await app.press("label:Light / Dark");
  await app.waitFor("text:Chosen: system default");
  expect(app.shows("label:System")).toBe(true);
});

for (const id of ["sand", "win98", "xp"]) {
  for (const mode of ["system", "light", "dark"]) {
    test(`saved ${id} uses the built-in pair on startup and reload in ${mode} mode`, async () => {
      let storage: Record<string, string> = {
        "yuki.appearance.palette": id,
        "yuki.appearance": mode,
        "yuki.chat.width": "compact",
        "yuki.chat.rail": "true",
        "yuki.appearance.fonts": JSON.stringify({
          interface: "Arial",
          mono: "Menlo",
        }),
        [storeKey]: JSON.stringify(own),
      };
      for (let boot = 0; boot < 2; boot++) {
        const app = await open(fixture, {
          width: 1024,
          height: 800,
          locale: "en-US",
          colorScheme: "dark",
          storage,
        });
        await app.waitFor("label:Harbor");
        expect(app.texts()).toContain(`Chosen: ${mode} default`);
        expect(app.texts()).toContain(
          `Scheme: ${mode === "light" ? "light" : "dark"}`,
        );
        expect(app.texts()).toContain("Preferences: compact true");
        expect(app.value("label:Interface font")).toBe("Arial");
        expect(app.value("label:Monospace font")).toBe("Menlo");
        if (mode === "system") {
          await app.setColorScheme("light");
          await app.waitFor("text:Scheme: light");
        }
        for (const [key, value] of Object.entries(storage)) {
          expect(app.storage()[key]).toBe(value);
        }
        storage = app.storage();
        app.dispose();
      }
    });
  }
}

test("a dark-only local theme temporarily overrides a light preference", async () => {
  const night = { id: "local-night", name: "Night", dark: set("#101116") };
  const app = await page({ [storeKey]: JSON.stringify([night]) });
  await app.press("label:Light");
  await app.press("label:Night");
  await app.waitFor("text:Scheme: dark");
  expect(app.shows("label:Light")).toBe(false);
  expect(app.texts()).toContain("Dark only");
  await app.press("label:Light / Dark");
  await app.waitFor("text:Scheme: light");
  expect(app.storage()["yuki.appearance"]).toBe("light");
});

test("a theme of the user's own comes after the built-in pair, and is chosen by its id", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  await app.waitFor("label:Harbor");
  expect(below(app, "Harbor", "Light / Dark")).toBe(true);
  expect(below(app, "Day", "Harbor")).toBe(true);
  // A theme with one set says so on its tile, and once chosen, on the mode row.
  expect(app.texts()).toContain("Light only");
  await app.press("label:Harbor");
  await app.waitFor("text:Chosen: dark local:local-harbor");
  const reloaded = await open(fixture, {
    width: 1024,
    height: 800,
    locale: "en-US",
    storage: app.storage(),
  });
  await reloaded.waitFor("text:Chosen: dark local:local-harbor");
  expect(
    reloaded.viewStyle("label:Harbor >> id:theme-preview")?.backgroundColor,
  ).toBe("#1f1d2eff");
  reloaded.dispose();
  expect(app.shows("label:Dark")).toBe(true);
  await app.press("label:Day");
  await app.waitFor("text:Chosen: dark local:local-day");
  await app.waitFor("text:Scheme: light");
  expect(app.shows("label:Dark")).toBe(false);
  expect(app.count("text:Light only")).toBe(2);
});

test("removing a theme of the user's own takes it off the list, with a toast to take it back", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  await app.waitFor("label:Harbor");
  await app.press("label:Harbor");
  await app.waitFor("text:Chosen: dark local:local-harbor");
  // The chosen theme's tile is the first with a Remove button at hand: its own.
  await app.press("label:Harbor >> label:Remove theme");
  await app.waitUntil(() => !app.shows("label:Harbor"));
  // What was chosen went with it: the app's own theme is drawn again.
  await app.waitFor("text:Chosen: dark default");
  expect(app.texts()).toContain("Removed theme “Harbor”");
  await app.press("id:toast >> label:Undo");
  await app.waitFor("label:Harbor");
  const restored = fixtureList(storedJson(app, storeKey));
  expect(restored.map((theme) => fixtureRecord(theme).name)).toEqual([
    "Day",
    "Harbor",
  ]);
});

test("removing the last local theme restores the two mode previews and undo restores the picker", async () => {
  const app = await page({ [storeKey]: JSON.stringify([own[0]]) });
  await app.press("label:Harbor");
  await app.press("label:Harbor >> label:Remove theme");
  await app.waitFor("label:Dark >> id:theme-preview");
  expect(app.accessibility("label:Dark")?.selected).toBe(true);
  await app.press("label:Light");
  await app.waitFor("text:Chosen: light default");
  await app.press("id:toast >> label:Undo");
  await app.waitFor("label:Harbor");
  expect(app.accessibility("label:Light / Dark")?.selected).toBe(true);
  expect(app.shows("label:Light >> id:theme-preview")).toBe(false);
});

test("theme import accepts one JSON file and cancellation keeps the current choice", async () => {
  const app = await page();
  app.onPick(() => [
    {
      name: "custom.json",
      type: "application/json",
      data: new TextEncoder().encode(
        JSON.stringify({ name: "Custom", light: set("#fafafa") }),
      ),
    },
  ]);
  await app.press("label:Import theme");
  await app.waitFor("label:Custom");
  expect(app.accessibility("label:Custom")?.selected).toBe(true);
  app.onPick(() => null);
  await app.press("label:Import theme");
  expect(app.accessibility("label:Custom")?.selected).toBe(true);
});

test("the theme file is shown to copy, and the dialog closes", async () => {
  const app = await page();
  await app.press("label:Export theme");
  await app.waitFor("text:Export theme");
  const file = app.texts().find((t) => t.includes('"base": "#fdfdfc"'));
  const exported = parseJson(expectPresent(file));
  expect(exported).toMatchObject({
    name: "Light / Dark",
    dark: { base: "#131416" },
  });
  // The dialog's own close is the way out.
  await app.press("label:Close");
  expect(app.count("text:Export theme")).toBe(1);
});

test("the fonts and the chat's settings are each one card under a title, each line under a name one line", async () => {
  const app = await page();
  expect(app.shows("text:Fonts")).toBe(true);
  expect(app.shows("text:Chat")).toBe(true);
  // The fonts say what they are for, and where they come from; the default is the field's
  // placeholder. The chat's settings say what follows from them.
  for (const line of [
    "A font installed on this computer.",
    "For code, paths and branch names.",
    "Comfortable adds side margins and limits text to 800 px.",
    "Compact shows the file's name; expanded shows the image.",
    "Jump between turns on the left after four prompts on larger screens.",
  ]) {
    expect(app.texts()).toContain(line);
  }
  // Nothing is said about where a setting is kept, or how it works.
  expect(app.texts().join(" ")).not.toContain("Saved");
  expect(app.texts().join(" ")).not.toContain("hover");
});

test("the page says the same in Chinese, and on a phone", async () => {
  const app = await page({ phone: "1" }, "zh-CN");
  expect(app.shows("label:跟随系统")).toBe(true);
  expect(app.shows("label:浅色")).toBe(true);
  expect(app.shows("label:深色")).toBe(true);
  expect(app.shows("label:浅色 / 深色")).toBe(false);
  expect(app.shows("label:黑白")).toBe(false);
  expect(app.shows("label:暖沙")).toBe(false);
  expect(app.shows("label:石墨灰")).toBe(false);
  expect(app.count("id:theme-preview")).toBe(2);
  const light = expectPresent(app.layout("label:浅色 >> id:theme-preview"));
  const dark = expectPresent(app.layout("label:深色 >> id:theme-preview"));
  expect(light.y).toBe(dark.y);
  expect(light.x + light.width).toBeLessThan(dark.x);
  expect(dark.clipped).toBe(false);
  expect(app.texts()).toContain("主题");
  expect(app.texts()).toContain("导入主题");
  expect(app.texts()).toContain("导出主题");
  expect(app.texts()).toContain("字体");
  expect(app.texts()).toContain("聊天");
  expect(app.texts()).toContain("窗口窄时，几个选项看起来可能一样。");
  await app.press("label:浅色");
  await app.waitFor("text:Chosen: light default");
});

test("phone theme previews fit two across and keep imported themes aligned", async () => {
  const app = await page({ phone: "1", [storeKey]: JSON.stringify(own) });
  await app.waitFor("label:Harbor");
  const builtIn = expectPresent(
    app.layout("label:Light / Dark >> id:theme-preview"),
  );
  const harbor = expectPresent(app.layout("label:Harbor >> id:theme-preview"));
  const day = expectPresent(app.layout("label:Day >> id:theme-preview"));
  expect(builtIn.y).toBe(harbor.y);
  expect(builtIn.x + builtIn.width).toBeLessThan(harbor.x);
  expect(harbor.clipped).toBe(false);
  expect(day.x).toBe(builtIn.x);
  expect(day.y).toBeGreaterThan(builtIn.y);
  expect(Math.abs(harbor.height - builtIn.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(builtIn.height - (builtIn.width * 10) / 16)).toBeLessThan(1);
  app.dispose();
});

asyncTest(
  "preferences chosen before storage resolves stay active",
  async () => {
    await Storage.setItem("yuki.appearance", "dark");
    await Storage.setItem("yuki.appearance.palette", "local:previous");
    await Storage.setItem(
      "yuki.appearance.fonts",
      JSON.stringify({ interface: "old", mono: "old" }),
    );
    const prefs = createAppearancePreferences();
    prefs.changeTheme("light");
    prefs.changePalette("local:next");
    prefs.changeFonts({ interface: "next", mono: "next" });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(prefs.theme()).toBe("light");
    expect(prefs.paletteId()).toBe("local:next");
    expect(prefs.fonts()).toEqual({ interface: "next", mono: "next" });
  },
);
