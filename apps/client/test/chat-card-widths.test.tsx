import { expect, open, test } from "nsh/test";
import { control, sizes } from "../src/components/tokens";

const fixture = "./fixtures/chat-card-widths.tsx";
const taskCardLabel =
  "label:Task card #414 Align draft and confirmed task cards with chat content width";
const phoneTaskCardLabel =
  "label:Task #414 Align draft and confirmed task cards with chat content width";

function assertAligned(
  app: Awaited<ReturnType<typeof open>>,
  cardSelector: string,
  expectedColumnWidth?: number,
) {
  const column = app.layout("id:conversation-messages")!;
  // A reply's own row, with its name and time: as wide as the reply's blocks.
  const meta = app.layout("id:reply-meta >> nth=0")!;
  const draftHead = app.layout("label:Task draft")!;
  const cardHead = app.layout(cardSelector)!;

  expect(column.width).toBeGreaterThan(0);
  if (expectedColumnWidth !== undefined)
    expect(column.width).toBe(expectedColumnWidth);

  // Both cards draw a 1px border around their head button; outer edges match
  // the reply column's blocks (a reply's own row / reply prose) to the pixel.
  const draftLeft = draftHead.x - 1;
  const draftRight = draftHead.x + draftHead.width + 1;
  const cardLeft = cardHead.x - 1;
  const cardRight = cardHead.x + cardHead.width + 1;
  const processLeft = meta.x;
  const processRight = meta.x + meta.width;

  expect(draftLeft).toBe(processLeft);
  expect(draftRight).toBe(processRight);
  expect(cardLeft).toBe(processLeft);
  expect(cardRight).toBe(processRight);
}

for (const [setting, expectedWidth] of [
  ["extra-narrow", 600],
  ["compact", 640],
  ["standard", 1040],
  ["wide", undefined],
] as const) {
  test(`draft and task cards align with reply edges under ${setting} chat width`, async () => {
    const app = await open(fixture, {
      width: 1920,
      height: 1000,
      locale: "en-US",
      urlScheme: `eta://fixture?width=${setting}&theme=light`,
    });
    await app.waitFor("label:Task draft");
    assertAligned(app, taskCardLabel, expectedWidth);
    if (setting === "wide") {
      expect(app.layout("id:conversation-messages")!.width).toBeGreaterThan(
        1040,
      );
    }
    if (setting === "standard") {
      await app.press("label:Collapse sidebar");
      await app.waitUntil(
        () => app.layout("id:conversation-messages")?.width === 720,
      );
      assertAligned(app, taskCardLabel, 720);
    }
    app.dispose();
  });
}

test("draft and task cards stay aligned when chat width changes in Settings", async () => {
  const app = await open(fixture, {
    width: 1920,
    height: 1000,
    locale: "en-US",
    urlScheme: "eta://fixture?width=standard&theme=light",
  });
  await app.waitFor("label:Task draft");
  assertAligned(app, taskCardLabel, 1040);

  for (const [choice, expectedWidth] of [
    ["Full", undefined],
    ["Extra narrow", 600],
    ["Narrow", 640],
    ["Standard", 1040],
  ] as const) {
    await app.press("label:Settings");
    await app.waitFor("text:Appearance");
    await app.press("text:Appearance");
    await app.waitFor("label:Chat content width");
    await app.press("label:Chat content width");
    await app.waitFor(`label:${choice}`);
    await app.press(`label:${choice}`);
    await app.press("label:Close");
    await app.waitFor("label:Task draft");
    assertAligned(app, taskCardLabel, expectedWidth);
  }
  app.dispose();
});

test("the status line hangs centered under the top bar, and its text is not cut", async () => {
  const app = await open(fixture, {
    width: 1920,
    height: 1000,
    locale: "zh-CN",
    urlScheme: "eta://fixture?width=standard&theme=light",
  });
  await app.waitFor("id:island-capsule");
  await app.waitFor("text:eta");
  expect(app.shows("id:window-caption")).toBe(false);
  const status = app.layout("id:island-capsule")!;
  const mid = status.x + status.width / 2;
  const windowMid = 1920 / 2;
  // The whole window, not the chat column.
  expect(Math.abs(mid - windowMid)).toBeLessThan(8);
  expect(status.y).toBeGreaterThanOrEqual(sizes.header);
  expect(status.clipped).toBe(false);
  expect(status.height).toBeGreaterThanOrEqual(18);
  app.dispose();
});

test("classic windows change the frame without losing the chat or the settings dialog", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "eta://fixture?width=standard&theme=light",
  });
  await app.waitFor("label:Task draft");
  await app.press("label:Settings");
  await app.press("text:Appearance");
  await app.press("label:Windows XP");
  await app.waitUntil(() => app.count("id:window-caption") === 2);
  const current = "role:dialog >> label:Appearance";
  const other = "role:dialog >> label:Notifications";
  await app.hover(other);
  expect(app.accessibility(current)?.selected).toBe(true);
  expect(app.accessibility(other)?.selected).toBe(false);
  expect(app.layout(current)!.clipped).toBe(false);
  await app.press("label:Windows 98");
  expect(app.layout(current)!.clipped).toBe(false);
  await app.press("label:Close");
  await app.waitFor("label:Task draft");
  await app.waitUntil(() => app.count("id:window-caption") === 1);
  const bar = app.layout("id:window-caption")!;
  expect(app.shows("id:window-minimize")).toBe(false);
  expect(app.shows("id:caption-chat")).toBe(true);
  expect(app.shows("label:Show panel")).toBe(true);
  await app.press("id:panel-header-toggle >> label:Show panel");
  await app.waitFor("id:panel-header-toggle >> label:Hide panel");
  await app.press("id:panel-header-toggle >> label:Hide panel");
  expect(app.storage()["eta.panel.explorer.open"]).toBe("false");
  expect(app.storage()["eta.panel.open"]).toBe(undefined);
  const status = app.layout("id:island-capsule")!;
  expect(status.y).toBeGreaterThanOrEqual(bar.y);
  expect(status.y + status.height).toBeLessThanOrEqual(bar.y + bar.height);
  // Still inside the bar, and the 13/18 line is not cut by it.
  expect(status.clipped).toBe(false);
  expect(status.height).toBeGreaterThanOrEqual(18);
  const editor = app.layout("id:eta-editor")!;
  await app.type("id:eta-editor", "Keep this draft");
  expect(app.layout("id:eta-editor")).toEqual(editor);
  await app.press("id:window-caption >> label:Appearance");
  await app.waitFor("label:Mono");
  await app.press("label:Mono");
  // Both the workspace caption and the dialog's caption leave with the classic skin.
  await app.waitUntil(() => app.count("id:window-caption") === 0);
  expect(app.shows("label:Hide panel")).toBe(true);
  await app.press("label:Close");
  await app.waitFor("label:Task draft");
  expect(app.shows("id:eta-editor >> text:Keep this draft")).toBe(true);
  app.dispose();
});

test("macOS keeps system controls when switching to classic skins and back", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:Settings");
  await app.press("label:Settings");
  await app.press("text:Appearance");
  for (const skin of ["Windows 98", "Windows XP", "Mono"]) {
    await app.waitFor(`label:${skin}`);
    await app.press(`label:${skin}`);
    await app.waitUntil(
      () => app.count("id:window-caption") === (skin === "Mono" ? 0 : 2),
    );
    expect(app.count("id:window-close")).toBe(0);
    expect(app.count("id:window-maximize")).toBe(0);
  }
  await app.press("label:Close");
  await app.waitFor("id:sidebar-mark");
  expect(app.count("id:window-caption")).toBe(0);
  expect(app.layout("id:sidebar-mark")!.clipped).toBe(false);
  expect(app.layout("id:sidebar-mark")!.y).toBeGreaterThanOrEqual(control.lg);
  app.dispose();
});

for (const mode of ["normal", "maximized", "fullScreen"] as const) {
  test(`macOS leaves window controls to the system in ${mode} mode`, async () => {
    const app = await open(fixture, {
      platform: "macos",
      width: 1440,
      height: 900,
      locale: "en-US",
      urlScheme: `eta://fixture?mode=${mode}`,
    });
    await app.waitFor("id:sidebar-mark");
    expect(app.window("main").state()?.mode).toBe(mode);
    expect(app.count("id:window-caption")).toBe(0);
    for (const action of ["minimize", "maximize", "close"]) {
      expect(app.count(`id:window-${action}`)).toBe(0);
    }
    const mark = app.layout("id:sidebar-mark")!;
    if (mode === "fullScreen") {
      expect(app.shows("id:sidebar-traffic-lights")).toBe(false);
      expect(mark.y).toBeLessThan(control.lg);
    } else {
      expect(app.shows("id:sidebar-traffic-lights")).toBe(true);
      expect(mark.y).toBeGreaterThanOrEqual(control.lg);
      expect(mark.clipped).toBe(false);
      if (mode === "normal") {
        await app.press("label:Collapse sidebar");
        await app.waitFor("label:Expand sidebar");
        const expand = app.layout("label:Expand sidebar")!;
        expect(expand.y).toBeGreaterThanOrEqual(control.lg);
        expect(expand.clipped).toBe(false);
      }
    }
    app.dispose();
  });
}

for (const [id, platform] of [
  ["win98", "macos"],
  ["win98", "linux"],
  ["xp", "windows"],
] as const) {
  test(`${id} on ${platform}: desktop window commands and project tree track the open chat`, async () => {
    const app = await open(fixture, {
      platform,
      width: 1280,
      height: 800,
      locale: "en-US",
      storage: { "eta.appearance.palette": id },
      urlScheme: "eta://fixture?folders=1",
    });
    await app.waitFor("id:caption-chat");
    for (const action of ["minimize", "maximize", "close"]) {
      expect(app.count(`id:window-${action}`)).toBe(
        platform === "macos" ? 0 : 1,
      );
    }
    expect(app.shows("id:caption-chat >> text:Messages: 5")).toBe(true);
    expect(app.shows("id:explorer-status >> text:Projects: 1")).toBe(true);
    expect(app.shows("id:explorer-status >> text:Chats: 4")).toBe(true);
    expect(app.shows("id:desktop-sidebar >> label:Yuki")).toBe(true);
    await app.press("label:Windows themes");
    await app.waitFor("id:caption-chat >> text:Windows themes");
    expect(app.shows("id:caption-chat >> text:Messages: 2+")).toBe(true);
    await app.press("label:Collapse sidebar");
    expect(app.shows("id:explorer-status")).toBe(false);
    await app.press("label:Expand sidebar");
    await app.waitFor("id:explorer-status");
    await app.setViewport(1024, 668);
    expect(app.shows("id:caption-chat >> text:Messages: 2+")).toBe(true);
    expect(app.count("id:explorer-status")).toBe(1);
    await app.setViewport(600, 680);
    await app.waitFor("label:Expand sidebar");
    expect(app.shows("id:explorer-status")).toBe(false);
    expect(app.layout("id:conversation-messages")!.width).toBeGreaterThan(480);
    if (platform !== "macos")
      expect(app.layout("id:window-close")!.clipped).toBe(false);
    await app.press("label:Expand sidebar");
    await app.press("label:Yuki desktop");
    await app.waitFor("label:Expand sidebar");
    expect(app.shows("id:caption-chat >> text:Yuki desktop")).toBe(true);
    await app.setViewport(390, 844);
    expect(app.shows("id:window-caption")).toBe(false);
    expect(app.shows("id:desktop-sidebar")).toBe(false);
    await app.setViewport(1280, 800);
    await app.waitFor("id:explorer-status");
    expect(app.count("id:caption-chat")).toBe(1);
    expect(app.count("id:window-close")).toBe(platform === "macos" ? 0 : 1);
    app.dispose();
  });
}

test("the caption does not repeat the sidebar's portrait and name", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "eta://fixture?width=standard&theme=light",
  });
  await app.waitFor("id:sidebar-mark");
  const bar = app.layout("id:window-caption")!;
  const mark = app.layout("id:sidebar-mark")!;
  const name = app.layout("id:desktop-sidebar >> text:Yuki")!;
  expect(app.shows("id:window-caption >> text:Yuki")).toBe(false);
  expect(app.shows("id:window-caption >> label:Search")).toBe(false);
  expect(app.shows("id:window-caption >> label:Appearance")).toBe(false);
  expect(app.count("id:window-close")).toBe(1);
  expect(name.x).toBeGreaterThan(mark.x);
  expect(mark.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
  // Folded, the sidebar drops its wordmark, so the caption names the window again.
  await app.press("label:Collapse sidebar");
  await app.waitFor("id:window-caption >> text:Yuki");
  expect(app.shows("id:sidebar-mark")).toBe(false);
  app.dispose();

  const webApp = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "eta://fixture?width=standard&theme=light",
  });
  await webApp.waitFor("id:sidebar-mark");
  expect(webApp.count("id:window-caption")).toBe(0);
  webApp.dispose();
});

test("phone keeps draft and task cards full column width", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture?width=standard&theme=light",
  });
  await app.waitFor("id:unread-group");
  await app.press("id:unread-group");
  await app.waitFor("label:Task draft");
  assertAligned(app, phoneTaskCardLabel, 390);
  app.dispose();
});
