import { expect, open, test } from "nsh/test";
import { stopFor } from "../src/plugins/train-art";

const fixture = "./fixtures/task-dispatch-page.tsx";
const toggle = "id:overview-train-toggle";
const station = "id:trainStation";
const lake = "id:trainLake";
const base = {
  width: 1220,
  height: 820,
  locale: "en-US",
  platform: "web",
  urlScheme: "yuki://fixture/?scenario=train",
  clock: { time: new Date(2026, 11, 24, 23, 59, 30) },
} as const;

test("the journey starts at the station and every delivery changes the view, including on later laps", () => {
  expect([0, 1, 2, 3, 4, 5, 6].map(stopFor)).toEqual([
    "trainStation",
    "trainLake",
    "trainFields",
    "trainPeaks",
    "trainCoast",
    "trainValley",
    "trainLake",
  ]);
});

test("acceptance from the real conversation quiets the carriage without hiding a run; reopen, re-entry and midnight recompute", async () => {
  const app = await open(fixture, base);
  await app.waitFor(toggle);
  await app.press(toggle);
  await app.waitFor("id:train-lit");
  expect(app.shows(station)).toBe(true);
  expect(app.shows("id:train-moving")).toBe(true);
  await app.setLifecycle("background");
  expect(app.shows("id:train-still")).toBe(true);
  await app.setLifecycle("active");
  await app.waitFor("id:train-moving");
  await app.press("label:Pause motion");
  await app.waitFor("label:Resume motion");
  expect(app.shows("id:train-still")).toBe(true);
  await app.press("id:overview-attention");
  await app.press("id:overview-row-t-182");
  await app.waitFor("label:Change status");
  const change = async (name: string) => {
    await app.press("label:Change status");
    await app.press("label:" + name);
  };
  await change("Completed");
  await app.waitFor(lake);
  await app.waitFor("id:train-quiet");
  expect(app.shows("text:No actions · 1 running")).toBe(true);
  expect(app.shows("id:task-chat")).toBe(true);
  await change("In review");
  await app.waitFor(station);
  await app.waitFor("id:train-lit");
  await change("Completed");
  await app.waitFor(lake);
  await app.press("label:Back");
  await app.waitFor("text:Nothing needs you right now");
  await app.press(toggle);
  expect(app.shows("id:train")).toBe(false);
  await app.press(toggle);
  await app.waitFor(lake);
  await app.press("id:overview-attention");
  expect(app.shows("id:overview-row-t-191")).toBe(true);
  await app.press("label:Project");
  await app.press("label:LayerFS");
  await app.waitFor("label:Done today · 0");
  expect(app.shows(lake)).toBe(true);
  expect(app.shows("text:All tasks · Mirror lake · 1 done today")).toBe(true);
  await app.setLifecycle("background");
  await app.clock?.fastForward(61000);
  await app.setLifecycle("active");
  await app.waitFor(station);
  expect(app.shows("label:Done today · 0")).toBe(true);
});

test("a pending or rejected acceptance never turns off the lamps or changes the stop", async () => {
  const app = await open(fixture, {
    ...base,
    reducedMotion: true,
    urlScheme: "yuki://fixture/?scenario=train&rejectUpdate",
  });
  await app.waitFor(toggle);
  await app.press(toggle);
  await app.press("id:overview-row-t-182");
  await app.waitFor("label:Change status");
  await app.press("label:Change status");
  await app.press("label:Completed");
  await app.waitFor("label:Needs you · 0");
  expect(app.shows("id:train-lit")).toBe(true);
  expect(app.shows(station)).toBe(true);
  await app.clock?.fastForward(5100);
  await app.waitFor("label:Needs you · 1");
  expect(app.shows("id:train-lit")).toBe(true);
  expect(app.shows(station)).toBe(true);
});

test("scope and empty searches never move the window or turn off the light", async () => {
  const app = await open(fixture, {
    ...base,
    reducedMotion: true,
    urlScheme: "yuki://fixture/?scenario=train&controls=1",
  });
  await app.waitFor(toggle);
  await app.press(toggle);
  await app.waitFor("id:train-lit");
  expect(app.shows("label:Pause motion")).toBe(false);
  await app.press("label:Project");
  await app.press("label:LayerFS");
  await app.waitFor("label:Needs you · 0");
  await app.type("label:Search tasks", "missing");
  await app.waitFor("text:No tasks match “missing”");
  expect(app.shows("id:train-lit")).toBe(true);
  expect(app.shows(station)).toBe(true);
  await app.press("text:Clear search");
  await app.type("label:Search tasks", "layerfs #191 delta");
  await app.press("id:overview-row-t-191");
  await app.waitFor("label:Message");
  await app.type("label:Message", "Start the next run");
  await app.press("label:Send");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("conversations.send:"),
  );
  expect(app.texts().join(" ")).toContain('"conversationId":"exec-t-191"');
  await app.press("label:Back");
  await app.waitFor("id:overview-row-t-191");
  expect(app.shows("id:overview-row-t-182")).toBe(false);
});

for (const width of [320, 1220]) {
  test(`train shares the draft with pixels and falls back to standard at ${width}px`, async () => {
    const app = await open(fixture, {
      ...base,
      width,
      locale: "zh-CN",
      colorScheme: "dark",
      reducedMotion: true,
      urlScheme: "yuki://fixture/?controls=1&pluginControl=train",
    });
    await app.waitFor("label:列车");
    await app.press(toggle);
    await app.waitFor("id:trainFields");
    const search = app.layout("label:搜索任务");
    expect(search?.width ?? 0).toBeGreaterThan(100);
    expect(app.layout(toggle)?.clipped).toBe(false);
    await app.type("label:搜索任务", "#191");
    await app.press("id:overview-row-t-191");
    await app.waitFor("id:task-chat");
    const cabin = app.layout("id:train");
    const chat = app.layout("id:task-chat");
    if (!cabin || !chat) throw new Error("Expected both train and chat");
    expect(
      width === 320
        ? cabin.y + cabin.height <= chat.y
        : cabin.x + cabin.width <= chat.x,
    ).toBe(true);
    await app.type("label:消息", "接着检查");
    await app.press("label:Toggle plugin");
    await app.waitUntil(() => !app.shows("id:train"));
    expect(app.texts().join(" ")).toContain("接着检查");
    await app.press("label:返回");
    await app.waitFor("id:overview-row-t-191");
    expect(app.shows(toggle)).toBe(false);
    expect(app.shows("id:overview-row-t-182")).toBe(false);
    await app.press("label:pixels");
    await app.press("id:pixel-task-t-191");
    await app.waitFor("id:task-chat");
    expect(app.texts().join(" ")).toContain("接着检查");
    app.dispose();
  });
}

test("old hosts ignore a stored train selection and old pixels preferences survive", async () => {
  for (const flag of ["legacy", "noOffice", "pixels"]) {
    const app = await open(fixture, {
      ...base,
      urlScheme: "yuki://fixture/?" + flag,
      storage: {
        "yuki.tasks.pixelOffice": flag === "pixels" ? "true" : "yuki.train",
      },
    });
    if (flag === "pixels") await app.waitFor("id:pixel-room");
    else {
      await app.waitFor("id:overview-row-t-191");
      expect(app.shows(toggle)).toBe(false);
      expect(app.shows("id:train")).toBe(false);
    }
    app.dispose();
  }
});

test("only supported desktops offer playback controls and they start collapsed", async () => {
  for (const platform of [
    "macos",
    "linux",
    "web",
    "ios",
    "android",
    "windows",
  ] as const) {
    const app = await open(fixture, { ...base, platform, reducedMotion: true });
    await app.waitFor(toggle);
    await app.press(toggle);
    await app.waitFor("id:train");
    const supported = platform === "macos" || platform === "linux";
    expect(app.shows("label:Local media controls")).toBe(supported);
    expect(app.shows("label:Play or pause")).toBe(false);
    if (supported) {
      await app.press("label:Local media controls");
      for (const name of ["Previous track", "Play or pause", "Next track"])
        expect(app.shows("label:" + name)).toBe(true);
    }
    app.dispose();
  }
});

test("winter changes the weather at the current stop and stays on through a delivery", async () => {
  const app = await open(fixture, base);
  await app.waitFor(toggle);
  await app.press(toggle);
  await app.waitFor(station);
  await app.press("label:Snow scene");
  await app.waitFor("id:train-snow");
  // The express starts outside the glass and crosses between seconds three and six.
  await app.clock?.fastForward(3900);
  expect(app.layout("id:train-express")?.width ?? 0).toBeGreaterThan(0);
  expect(app.shows(station)).toBe(true);
  await app.press("label:Pause motion");
  expect(app.shows("id:train-still")).toBe(true);
  await app.press("label:Resume motion");
  await app.press("id:overview-row-t-182");
  await app.waitFor("label:Change status");
  await app.press("label:Change status");
  await app.press("label:Completed");
  await app.waitFor(lake);
  expect(app.shows("id:train-snow")).toBe(true);
  expect(app.shows("id:train-still")).toBe(true);
  await app.press("label:Snow scene");
  expect(app.shows("id:train-snow")).toBe(false);
  expect(app.shows(lake)).toBe(true);
});

test("Mac users can pin NetEase and reopen its controls without losing task status", async () => {
  const app = await open(fixture, {
    ...base,
    platform: "macos",
    locale: "zh-CN",
    storage: { "yuki.train.snow": "true" },
    reducedMotion: true,
  });
  await app.waitFor(toggle);
  await app.press(toggle);
  await app.waitFor("id:train-snow");
  expect(!!app.layout("id:train-express")).toBe(false);
  expect(app.shows("id:train-still")).toBe(true);
  await app.press("label:本机播放控制");
  await app.waitFor("text:系统播放器");
  await app.press("label:播放器");
  await app.press("label:网易云音乐");
  await app.press("label:本机播放控制");
  await app.press("label:本机播放控制");
  await app.waitFor("text:网易云音乐");
  expect(app.shows("label:下一首")).toBe(true);
  expect(app.shows(station)).toBe(true);
});
