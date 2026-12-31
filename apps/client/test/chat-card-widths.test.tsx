import { control, sizes } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { themeStorage } from "./theme-storage";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/chat-card-widths.tsx";
const wordmark = "id:desktop-sidebar >> text:Yuki";
const taskCardLabel =
  "label:Task #414 Align draft and confirmed task cards with chat content width";
const phoneTaskCardLabel = taskCardLabel;

function assertAligned(
  app: Awaited<ReturnType<typeof open>>,
  cardSelector: string,
  expectedColumnWidth?: number,
) {
  const column = expectPresent(app.layout("id:conversation-messages"));
  // A reply's own row, with its name and time: as wide as the reply's blocks.
  const meta = expectPresent(app.layout("id:reply-meta >> nth=0"));
  const draftHead = expectPresent(app.layout("label:Task draft"));
  const cardHead = expectPresent(app.layout(cardSelector));

  expect(column.width).toBeGreaterThan(0);
  if (expectedColumnWidth !== undefined) {
    expect(column.width).toBe(expectedColumnWidth);
  }

  // Both cards draw a 1px border around their head button; outer edges match
  // the reply column's blocks (a reply's own row / reply prose) to the pixel.
  const answer = expectPresent(app.layout("id:reply-answer >> nth=0"));
  expect(answer.x).toBe(meta.x);
  expect(answer.width).toBe(meta.width);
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
  ["compact", 632],
  ["comfortable", 832],
  ["standard", 992],
  ["wide", undefined],
] as const) {
  test(`draft and task cards align with reply edges under ${setting} chat width`, async () => {
    const app = await open(fixture, {
      width: 1920,
      height: 1000,
      locale: "en-US",
      urlScheme: `yuki://fixture?width=${setting}&theme=light${setting === "compact" ? "&routed" : ""}`,
    });
    await app.waitFor("label:Task draft");
    assertAligned(app, taskCardLabel, expectedWidth);
    if (expectedWidth !== undefined) {
      expect(expectPresent(app.layout("id:reply-meta >> nth=0")).width).toBe(
        expectedWidth - 32,
      );
    }
    if (setting === "compact") {
      expect(
        app
          .texts()
          .filter((text) => text === "At dispatch · simple · Pi · small · low"),
      ).toHaveLength(2);
    }
    if (setting === "wide") {
      expect(
        expectPresent(app.layout("id:conversation-messages")).width,
      ).toBeGreaterThan(992);
    }
    if (setting === "standard") {
      await app.press("label:Collapse sidebar");
      await app.waitUntil(
        () => app.layout("id:conversation-messages")?.width === 992,
      );
      assertAligned(app, taskCardLabel, 992);
    }
    app.dispose();
  });
}

test("draft and task cards stay aligned when chat width changes in Settings", async () => {
  const app = await open(fixture, {
    width: 1920,
    height: 1000,
    locale: "en-US",
    urlScheme: "yuki://fixture?width=standard&theme=light",
  });
  await app.waitFor("label:Task draft");
  assertAligned(app, taskCardLabel, 992);

  for (const [choice, expectedWidth] of [
    ["Full", undefined],
    ["Narrow", 632],
    ["Comfortable", 832],
    ["Standard", 992],
  ] as const) {
    await app.press("label:Settings");
    await app.waitFor("text:Appearance");
    await app.press("text:Appearance");
    await app.waitFor("label:Chat content width");
    await app.press("label:Chat content width");
    await app.waitFor(`label:${choice}`);
    await app.press(`label:${choice}`);
    await app.press("id:settings-page >> label:Back");
    await app.waitFor("label:Task draft");
    assertAligned(app, taskCardLabel, expectedWidth);
  }
  app.dispose();
});

test("comfortable adds equal margins in a three-pane window even below the cap", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 960,
    locale: "en-US",
    urlScheme: "yuki://fixture?width=comfortable&theme=dark",
  });
  await app.waitFor("label:Task draft");
  const reply = () => expectPresent(app.layout("id:reply-meta >> nth=0"));
  const box = expectPresent(app.layout("id:conversation-messages"));
  const composer = expectPresent(app.layout("id:conversation-composer"));
  // The middle pane is 792 wide. An extra 4% plus the normal gutter gives 48 per side.
  expect(Math.abs(box.width - 792 * 0.92)).toBeLessThanOrEqual(1);
  expect(Math.abs(reply().width - 696)).toBeLessThanOrEqual(1);
  expect(composer.x).toBe(box.x);
  expect(composer.width).toBe(box.width);
  expect(reply().x - box.x).toBe(16);
  expect(box.x + box.width - reply().x - reply().width).toBe(16);
  assertAligned(app, taskCardLabel);
  await app.press("label:Hide panel");
  await app.waitUntil(() => reply().width === 800);
  await app.press("label:Show panel");
  await app.waitUntil(() => reply().width < 800);
  app.dispose();
});

test("the status line hangs centered under the top bar, and its text is not cut", async () => {
  const app = await open(fixture, {
    width: 1920,
    height: 1000,
    locale: "zh-CN",
    urlScheme: "yuki://fixture?width=standard&theme=light",
  });
  await app.waitFor("id:island-capsule");
  await app.waitFor("text:eta");
  expect(app.shows("id:window-caption")).toBe(false);
  const status = expectPresent(app.layout("id:island-capsule"));
  const mid = status.x + status.width / 2;
  const windowMid = 1920 / 2;
  // The whole window, not the chat column.
  expect(Math.abs(mid - windowMid)).toBeLessThan(8);
  expect(status.y).toBeGreaterThanOrEqual(sizes.header);
  expect(status.clipped).toBe(false);
  expect(status.height).toBeGreaterThanOrEqual(18);
  app.dispose();
});

test("switching themes preserves settings navigation, the chat draft and card widths", async () => {
  const app = await open(fixture, {
    platform: "web",
    storage: themeStorage("default"),
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture?width=standard&theme=light",
  });
  await app.waitFor("label:Task draft");
  await app.press("label:Settings");
  await app.press("text:Appearance");
  await app.waitFor("label:Harbor");
  await app.press("label:Harbor");
  expect(app.storage()["yuki.appearance.palette"]).toBe("local:local-harbor");
  expect(app.count("id:window-caption")).toBe(0);
  const current = "id:settings-page >> label:Appearance";
  const other = "id:settings-page >> label:Notifications";
  await app.hover(other);
  expect(app.accessibility(current)?.selected).toBe(true);
  expect(app.accessibility(other)?.selected).toBe(false);
  expect(expectPresent(app.layout(current)).clipped).toBe(false);
  await app.press("id:settings-page >> label:Back");
  await app.waitFor("label:Task draft");
  assertAligned(app, taskCardLabel);
  expect(app.shows("label:Hide panel")).toBe(true);
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  expect(app.storage()["yuki.panel.open"]).toBe("false");
  await app.press("label:Show panel");
  await app.waitFor("label:Hide panel");
  const editor = expectPresent(app.layout("id:editor"));
  await app.type("id:editor", "Keep this draft");
  expect(app.layout("id:editor")).toEqual(editor);
  await app.press("label:Settings");
  await app.press("text:Appearance");
  await app.waitFor("label:Light / Dark");
  await app.press("label:Light / Dark");
  expect(app.storage()["yuki.appearance.palette"]).toBe("default");
  await app.waitUntil(() => app.count("id:window-caption") === 0);
  await app.press("id:settings-page >> label:Back");
  await app.waitFor("label:Task draft");
  expect(app.shows("label:Hide panel")).toBe(true);
  expect(app.shows("id:editor >> text:Keep this draft")).toBe(true);
  app.dispose();
});

test("macOS keeps system controls when switching to a local theme and back", async () => {
  const app = await open(fixture, {
    platform: "macos",
    storage: themeStorage("default"),
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:Settings");
  await app.press("label:Settings");
  await app.press("text:Appearance");
  for (const skin of ["Harbor", "Light / Dark"]) {
    await app.waitFor(`label:${skin}`);
    await app.press(`label:${skin}`);
    await app.waitUntil(() => app.count("id:window-caption") === 0);
    expect(app.count("id:window-close")).toBe(0);
    expect(app.count("id:window-maximize")).toBe(0);
  }
  await app.press("id:settings-page >> label:Back");
  await app.waitFor(wordmark);
  expect(app.count("id:window-caption")).toBe(0);
  expect(expectPresent(app.layout(wordmark)).clipped).toBe(false);
  expect(expectPresent(app.layout(wordmark)).y).toBeGreaterThanOrEqual(
    control.lg,
  );
  app.dispose();
});

for (const mode of ["normal", "maximized", "fullScreen"] as const) {
  test(`macOS leaves window controls to the system in ${mode} mode`, async () => {
    const app = await open(fixture, {
      platform: "macos",
      width: 1440,
      height: 900,
      locale: "en-US",
      urlScheme: `yuki://fixture?mode=${mode}`,
    });
    await app.waitFor(wordmark);
    expect(app.window("main").state()?.mode).toBe(mode);
    expect(app.count("id:window-caption")).toBe(0);
    for (const action of ["minimize", "maximize", "close"]) {
      expect(app.count(`id:window-${action}`)).toBe(0);
    }
    const name = expectPresent(app.layout(wordmark));
    if (mode === "fullScreen") {
      expect(app.shows("id:sidebar-traffic-lights")).toBe(false);
      expect(name.y).toBeLessThan(control.lg);
    } else {
      expect(app.shows("id:sidebar-traffic-lights")).toBe(true);
      expect(name.y).toBeGreaterThanOrEqual(control.lg);
      expect(name.clipped).toBe(false);
      if (mode === "normal") {
        await app.press("label:Collapse sidebar");
        await app.waitFor("label:Expand sidebar");
        const expand = expectPresent(app.layout("label:Expand sidebar"));
        expect(expand.y).toBeGreaterThanOrEqual(control.lg);
        expect(expand.clipped).toBe(false);
      }
    }
    app.dispose();
  });
}

for (const platform of ["macos", "linux", "windows"] as const) {
  test(`${platform}: desktop window commands and project navigation survive layout changes`, async () => {
    const app = await open(fixture, {
      platform,
      width: 1280,
      height: 800,
      locale: "en-US",
      storage: themeStorage("local:local-harbor"),
      urlScheme: "yuki://fixture?folders=1",
    });
    await app.waitFor(wordmark);
    for (const action of ["minimize", "maximize", "close"]) {
      expect(app.count(`id:window-${action}`)).toBe(
        platform === "macos" ? 0 : 1,
      );
    }
    await app.press("label:Project notes");
    await app.waitUntil(
      () =>
        app.accessibility("id:desktop-sidebar >> label:Project notes")
          ?.selected === true,
    );
    await app.press("label:Collapse sidebar");
    await app.waitFor("label:Expand sidebar");
    await app.press("label:Expand sidebar");
    await app.waitFor("label:Collapse sidebar");
    await app.setViewport(1024, 668);
    expect(app.shows("id:desktop-sidebar")).toBe(false);
    await app.setViewport(600, 680);
    if (platform !== "macos") {
      expect(expectPresent(app.layout("id:window-close")).clipped).toBe(false);
    }
    await app.setViewport(390, 844);
    expect(app.shows("id:window-caption")).toBe(false);
    expect(app.shows("id:desktop-sidebar")).toBe(false);
    await app.setViewport(1280, 800);
    await app.waitFor(wordmark);
    expect(
      app.accessibility("id:desktop-sidebar >> label:Project notes")?.selected,
    ).toBe(true);
    expect(app.count("id:window-close")).toBe(platform === "macos" ? 0 : 1);
    app.dispose();
  });
}

test("the caption does not repeat the sidebar's name", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture?width=standard&theme=light",
  });
  await app.waitFor(wordmark);
  const bar = expectPresent(app.layout("id:window-caption"));
  expect(bar.height).toBe(32);
  const name = expectPresent(app.layout(wordmark));
  expect(app.shows("id:window-caption >> text:Yuki")).toBe(false);
  expect(app.shows("id:window-caption >> label:Search")).toBe(false);
  expect(app.shows("id:window-caption >> label:Appearance")).toBe(false);
  expect(app.count("id:window-close")).toBe(1);
  expect(app.shows("id:sidebar-mark")).toBe(false);
  expect(name.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
  // Folded, the sidebar drops its wordmark, so the caption names the window again.
  await app.press("label:Collapse sidebar");
  await app.waitFor("id:window-caption >> text:Yuki");
  expect(app.shows(wordmark)).toBe(false);
  app.dispose();

  const webApp = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture?width=standard&theme=light",
  });
  await webApp.waitFor(wordmark);
  expect(webApp.count("id:window-caption")).toBe(0);
  webApp.dispose();
});

test("phone keeps draft and task cards full column width", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture?width=standard&theme=light",
  });
  await app.waitFor("id:unread-group");
  await app.press("id:unread-group");
  await app.waitFor("label:Task draft");
  assertAligned(app, phoneTaskCardLabel, 390);
  app.dispose();
});
