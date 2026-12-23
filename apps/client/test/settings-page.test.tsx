import { expect, open, test } from "nsh/test";
import { control } from "../src/components/tokens";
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
    const settings = app.layout(page)!;
    const bar = app.layout("id:subscription-bar")!;
    expect(settings.width).toBe(width);
    expect(settings.height).toBe(height - control.lg);
    expect(bar.y).toBe(height - control.lg);
    expect(bar.height).toBe(control.lg);
    expect(bar.clipped).toBe(false);
    expect(
      app.accessibility("id:subscription-bar >> label:Settings")?.selected,
    ).toBe(true);
    const button = app.layout(back)!;
    expect(button.x).toBeLessThan(32);
    expect(button.y).toBeLessThan(32);
    expect(button.clipped).toBe(false);
  }

  checkPage(1440, 900);
  // Navigation keeps a fixed width while the form/list reading column stays centered and bounded.
  const agent = `${page} >> label:Ada >> nth=0`;
  const wideBox = app.layout(agent)!;
  expect(wideBox.x).toBeGreaterThan(settingsNavWidth);
  expect(wideBox.width).toBeLessThanOrEqual(settingsColumnWidth);
  expect(wideBox.clipped).toBe(false);
  await app.setViewport(1280, 800);
  checkPage(1280, 800);
  const mediumBox = app.layout(agent)!;
  expect(mediumBox.x).toBeGreaterThan(settingsNavWidth);
  expect(mediumBox.width).toBe(wideBox.width);
  expect(mediumBox.clipped).toBe(false);
  await app.press("label:Appearance");
  await app.waitFor("label:Mono");
  expect(app.count("text:Preferences")).toBe(2);
  expect(app.shows("text:Agents and tools")).toBe(true);
  expect(app.layout("label:Conversation rail")!.clipped).toBe(false);

  await app.setViewport(1280, 520);
  checkPage(1280, 520);
  expect(app.accessibility("label:Appearance")?.selected).toBe(true);
  await app.scroll(`${page} >> label:Agents`, 600);
  expect(app.layout("label:Appearance")!.clipped).toBe(false);
  await app.scroll("label:Mono", 900);
  expect(app.layout("label:Conversation rail")!.clipped).toBe(false);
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
  const preview = "label:Mono >> id:theme-preview";
  for (const width of [1440, 1920, 820, 640]) {
    await app.setViewport(width, 900);
    await app.press("label:Appearance");
    await app.waitFor(preview);
    const box = app.layout(preview)!;
    expect(box.clipped).toBe(false);
    expect(Math.abs(box.height - (box.width * 10) / 16)).toBeLessThan(1);
    expect(box.width).toBeLessThanOrEqual(224);
  }
  app.dispose();
});
