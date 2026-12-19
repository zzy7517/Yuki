import type { PaletteId } from "../src/components/palettes";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const fixture = "./fixtures/steward-menu.tsx";
const rgba = (hex: string) => `${hex.toLowerCase()}ff`;

for (const paletteId of [
  "default",
  "xp",
  "win98",
] as const satisfies readonly PaletteId[]) {
  for (const scheme of ["light", "dark"] as const)
    test(`steward picker hovers without fill and shifts label from muted to ink (${paletteId}/${scheme})`, async () => {
      const c = palette(scheme, paletteId);
      const app = await open(fixture, {
        platform: "macos",
        width: 1280,
        height: 800,
        locale: "en-US",
        colorScheme: scheme,
        storage: { palette: paletteId },
      });
      await app.waitFor("label:Steward");

      expect(
        app.viewStyle("label:Steward")?.backgroundColor ?? null,
      ).toBeNull();
      expect(app.spanStyle("label:Steward >> text:Ada").color).toBe(
        rgba(c.muted),
      );

      await app.hover("label:Steward");
      expect(
        app.viewStyle("label:Steward")?.backgroundColor ?? null,
      ).toBeNull();
      expect(app.spanStyle("label:Steward >> text:Ada").color).toBe(
        rgba(c.ink),
      );

      await app.hover("text:Website redesign");
      expect(
        app.viewStyle("label:Steward")?.backgroundColor ?? null,
      ).toBeNull();
      expect(app.spanStyle("label:Steward >> text:Ada").color).toBe(
        rgba(c.muted),
      );
    });
}

test("steward picker opens, switches steward, stays visible with no steward, and omits saving/saved indicators", async () => {
  const c = palette("light", "default");
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    colorScheme: "light",
  });
  await app.waitFor("label:Steward");

  await app.press("label:Steward");
  await app.waitFor("label:No steward");
  expect(app.spanStyle("label:Steward >> text:Ada").color).toBe(rgba(c.ink));

  await app.press("label:Ben >> nth=1");
  await app.waitFor("label:Steward >> text:Ben");
  expect(app.texts()).not.toContain("Saved");
  expect(app.texts()).not.toContain("Saving…");

  await app.press("label:Steward");
  await app.waitFor("label:No steward");
  await app.press("label:No steward");
  await app.waitFor("label:Steward >> text:Steward");
  expect(app.shows("label:Steward")).toBe(true);
});

test("steward picker stays visible when opened with no steward chosen", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { steward: "none" },
  });
  await app.waitFor("label:Steward");
  expect(app.shows("label:Steward >> text:Steward")).toBe(true);
  await app.hover("label:Steward");
  expect(app.viewStyle("label:Steward")?.backgroundColor ?? null).toBeNull();
  expect(app.spanStyle("label:Steward >> text:Steward").color).toBe(
    rgba(palette("light", "default").ink),
  );
});

test("steward picker scrolls to an agent the window cannot show at once", async () => {
  // A bot's one seat may go to any agent the machine allows: here, more than the window shows.
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    colorScheme: "light",
    storage: { members: "one" },
  });
  await app.waitFor("label:Steward");
  await app.press("label:Steward");
  await app.waitFor("role:menu");
  const menu = app.layout("role:menu");
  const zed = app.layout("label:Zed");
  expect(menu).toBeTruthy();
  expect(zed).toBeTruthy();
  expect(zed!.y).toBeGreaterThan(menu!.y + menu!.height);
  await app.scroll("role:menu", 100000);
  await app.press("label:Zed");
  await app.waitFor("label:Steward >> text:Zed");
});

test("a bot's seat can be handed to an agent who is not in it", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    colorScheme: "light",
    storage: { members: "one" },
  });
  await app.waitFor("label:Steward");
  await app.press("label:Steward");
  await app.waitFor("label:Cara");
  await app.press("label:Cara");
  await app.waitFor("label:Steward >> text:Cara");
});

test("steward picker rolls back and offers retry when setSteward fails", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { failSteward: "true" },
  });
  await app.waitFor("label:Steward");
  await app.press("label:Steward");
  await app.waitFor("label:No steward");
  await app.press("label:Ben >> nth=1");
  await app.waitFor("label:Retry");
  expect(app.shows("id:toast")).toBe(true);
  expect(app.shows("label:Steward >> text:Ada")).toBe(true);
});

test("steward picker lists and switches to other agents in a general (agent_home) chat", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    colorScheme: "light",
    storage: { home: "true" },
  });
  await app.waitFor("label:Steward");
  await app.press("label:Steward");
  await app.waitFor("label:Ben");
  expect(app.shows("label:Cara")).toBe(true);
  await app.press("label:Cara");
  await app.waitFor("label:Steward >> text:Cara");
});

test("a chat of several lists its members as the seat, and none at all", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    colorScheme: "light",
  });
  await app.waitFor("label:Steward");
  await app.press("label:Steward");
  await app.waitFor("label:No steward");
  // The members, and the seat that is nobody's: an agent outside the chat is not offered.
  expect(app.shows("label:Ada")).toBe(true);
  expect(app.shows("label:Ben")).toBe(true);
  expect(app.shows("label:Cara")).toBe(false);
  expect(app.shows("label:Zed")).toBe(false);
});

test("a general chat offers no way to invite: its agent's own directory is nobody else's", async () => {
  const openChat = (storage: Record<string, string>) =>
    open(fixture, {
      platform: "macos",
      width: 1280,
      height: 800,
      locale: "en-US",
      colorScheme: "light",
      storage,
    });
  // A chat in a project has the way in, for the agent who is to join it: on the panel's Context
  // tab, where its members are listed.
  const project = await openChat({});
  await project.waitFor("label:Invite");
  // A general chat would be refused anyone: the way in is not offered at all.
  const home = await openChat({ home: "true" });
  await home.waitFor("text:1 member");
  expect(home.shows("label:Invite")).toBe(false);
});

test("a bot offers every agent its machine allows, and no empty seat", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    colorScheme: "light",
    storage: { members: "one" },
  });
  await app.waitFor("label:Steward");
  await app.press("label:Steward");
  await app.waitFor("label:Cara");
  // Its one agent answers, so its seat is never nobody's.
  expect(app.shows("label:No steward")).toBe(false);
  await app.press("label:Cara");
  await app.waitFor("label:Steward >> text:Cara");
});

test("on a phone the picker is a sheet whose rows a finger can hit", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "en-US",
    colorScheme: "light",
  });
  await app.waitFor("label:Steward");
  // The chat's bar keeps its face and name inside a phone's width.
  const trigger = app.layout("label:Steward")!;
  expect(trigger.x).toBeGreaterThanOrEqual(0);
  expect(trigger.x + trigger.width).toBeLessThanOrEqual(390);
  await app.press("label:Steward");
  await app.waitFor("label:No steward");
  // The sheet is the window's, and every row in it is a finger's.
  const menu = app.layout("role:menu")!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(390);
  for (const name of ["Ada", "Ben", "No steward"]) {
    const row = app.layout(`role:menu >> label:${name}`)!;
    expect(row).toBeTruthy();
    expect(row.height).toBeGreaterThanOrEqual(44);
    expect(row.x).toBeGreaterThanOrEqual(0);
    expect(row.x + row.width).toBeLessThanOrEqual(390);
  }
});
