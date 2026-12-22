import type { ThemeColors } from "@yuki/client-contracts/themes";
import { expect, open, test } from "nsh/test";

// Settings › Appearance: the color mode and the themes as previews,
// the themes as tiles with the user's own after the built-in ones, a theme with one set saying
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
  if (!a || !b) return false;
  return Math.abs(a.y - b.y) < 2 ? a.x > b.x : a.y > b.y;
}

test("changing mode only updates previews that support it", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  expect(app.shows("label:System")).toBe(true);
  expect(app.shows("label:Light")).toBe(true);
  expect(app.shows("label:Dark")).toBe(true);
  expect(app.viewStyle("label:Day >> id:theme-preview")?.backgroundColor).toBe(
    "#fffaf3ff",
  );
  expect(app.viewStyle("label:Mono >> id:theme-preview")?.backgroundColor).toBe(
    "#0a0a0bff",
  );
  await app.press("label:Light");
  expect(app.viewStyle("label:Mono >> id:theme-preview")?.backgroundColor).toBe(
    "#ffffffff",
  );
  expect(app.viewStyle("label:Day >> id:theme-preview")?.backgroundColor).toBe(
    "#fffaf3ff",
  );
  await app.waitFor("text:Chosen: light default");
  await app.press("label:System");
  await app.waitFor("text:Chosen: system default");
});

test("Mono and Tone Sand are the built-in themes", async () => {
  const app = await page();
  expect(app.count("id:theme-preview")).toBe(2);
  for (const gone of [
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
  ])
    expect(app.shows(`label:${gone}`)).toBe(false);
  expect(app.shows("label:Mono")).toBe(true);
  expect(app.shows("label:Tone Sand")).toBe(true);
});

test("single-mode themes preserve system preference and export only the available colors", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  await app.press("label:System");
  await app.press("label:Day");
  await app.press("label:Export theme");
  await app.waitFor("text:Export theme");
  const json = app.texts().find((line) => line.includes('"base": "#fffaf3"'));
  expect(Object.keys(JSON.parse(json!))).toEqual(["name", "light"]);
  await app.press("label:Close");
  await app.press("label:Mono");
  await app.waitFor("text:Chosen: system default");
  expect(app.shows("label:System")).toBe(true);
});

for (const id of ["win98", "xp"]) {
  for (const mode of ["system", "light", "dark"]) {
    test(`saved ${id} falls back to Mono on startup and reload in ${mode} mode`, async () => {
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
        for (const [key, value] of Object.entries(storage))
          expect(app.storage()[key]).toBe(value);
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
  await app.press("label:Mono");
  await app.waitFor("text:Scheme: light");
  expect(app.storage()["yuki.appearance"]).toBe("light");
});

test("a theme of the user's own comes after the built-in ones, and is chosen by its id", async () => {
  const app = await page({ [storeKey]: JSON.stringify(own) });
  await app.waitFor("label:Harbor");
  expect(below(app, "Harbor", "Mono")).toBe(true);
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
  expect(
    JSON.parse(app.storage()[storeKey]!).map((t: { name: string }) => t.name),
  ).toEqual(["Day", "Harbor"]);
});

test("the theme file is shown to copy, and the dialog closes", async () => {
  const app = await page();
  await app.press("label:Export theme");
  await app.waitFor("text:Export theme");
  expect(app.texts().some((t) => t.includes('"base": "#ffffff"'))).toBe(true);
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
    "In a narrow window, some of these look the same.",
    "Compact shows the file's name; expanded shows the image.",
    "Marks for recent messages at the chat's right edge; click one to jump.",
  ])
    expect(app.texts()).toContain(line);
  // Nothing is said about where a setting is kept, or how it works.
  expect(app.texts().join(" ")).not.toContain("Saved");
  expect(app.texts().join(" ")).not.toContain("hover");
});

test("the page says the same in Chinese, and on a phone", async () => {
  const app = await page({ phone: "1" }, "zh-CN");
  expect(app.shows("label:跟随系统")).toBe(true);
  expect(app.shows("label:浅色")).toBe(true);
  expect(app.shows("label:深色")).toBe(true);
  expect(app.shows("label:黑白")).toBe(true);
  expect(app.shows("label:暖沙")).toBe(true);
  expect(app.count("id:theme-preview")).toBe(2);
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
  const mono = app.layout("label:Mono >> id:theme-preview")!;
  const sand = app.layout("label:Tone Sand >> id:theme-preview")!;
  const harbor = app.layout("label:Harbor >> id:theme-preview")!;
  expect(mono.y).toBe(sand.y);
  expect(mono.x + mono.width).toBeLessThan(sand.x);
  expect(harbor.clipped).toBe(false);
  expect(sand.height).toBe(mono.height);
  expect(Math.abs(harbor.height - mono.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(mono.height - (mono.width * 10) / 16)).toBeLessThan(1);
  app.dispose();
});
