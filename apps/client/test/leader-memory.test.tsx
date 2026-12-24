import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/leader-memory.tsx";

test("renders two isolated groups: long-term memory (Mastra/EverOS only) and independent SQLite raw log index", async () => {
  const app = await open(fixture, {
    width: 1050,
    height: 780,
    platform: "macos",
    locale: "en-US",
  });
  await app.waitFor("id:memory-long-term-group");
  expect(app.shows("id:memory-log-index-group")).toBe(true);

  // Saved personal long-term observations stay readable while long-term memory is off
  await app.waitFor("label:Personal memory");
  await app.press("label:Personal memory");
  await app.waitFor("text:Saved observation");
  await app.press("label:Personal memory");

  // Long-term service dropdown ONLY offers Mastra and EverOS (SQLite is decoupled)
  await app.press("label:Memory service");
  await app.waitFor("label:Mastra · Local storage");
  await app.waitFor("label:EverOS Cloud");
  expect(app.shows("label:SQLite · Raw log index")).toBe(false);
  expect(app.shows("label:SQLite · Raw log plugin")).toBe(false);
  // Dismiss menu by selecting Mastra (already chosen)
  await app.press("label:Mastra · Local storage");

  // SQLite raw log index can be enabled independently without choosing any model or API key
  expect(app.enabled("label:Long-term memory")).toBe(false);
  expect(app.enabled("label:SQLite raw log index")).toBe(true);
  await app.waitFor("text:Disabled");
  await app.press("label:SQLite raw log index");
  await app.waitFor("text:Active");
  // Long-term memory remains off until configured
  expect(app.enabled("label:Long-term memory")).toBe(false);

  // Now configure Mastra model, test connection, and enable long-term memory alongside SQLite
  await app.press("label:Memory model");
  const option = "devbox · Codex · test · low · Dev";
  await app.waitFor(`label:${option}`);
  await app.press(`label:${option}`);
  await app.waitFor(`text:${option}`);
  await app.press("label:Test connection");
  await app.waitFor("text:Connected");
  await app.press("label:Long-term memory");

  // Both Mastra long-term memory AND SQLite raw log index are active simultaneously
  expect(app.shows("text:Active")).toBe(true);
  expect(app.shows("label:Personal memory")).toBe(false);

  // Switching long-term provider to EverOS turns off long-term memory but leaves SQLite Active
  await app.press("label:Memory service");
  await app.waitFor("label:EverOS Cloud");
  await app.press("label:EverOS Cloud");
  await app.waitFor("label:Get a key");
  expect(app.shows("label:Memory model")).toBe(false);
  expect(app.enabled("label:Test connection")).toBe(false);
  expect(app.shows("text:Active")).toBe(true);

  // Sync error state surfaces cleanly on the SQLite card and clears on toggle
  await app.press("label:Simulate log index failure");
  await app.waitFor("text:Sync error");
  await app.press("label:SQLite raw log index");
  await app.waitFor("text:Disabled");
});

test("a phone renders both isolated groups in Chinese and switches to EverOS key form cleanly", async () => {
  const app = await open(fixture, { width: 390, height: 844, locale: "zh-CN" });
  await app.waitFor("id:memory-long-term-group");
  expect(app.shows("id:memory-log-index-group")).toBe(true);
  expect(app.shows("text:长期记忆（偏好与决定）")).toBe(true);
  expect(app.shows("text:历史日志索引（SQLite）")).toBe(true);
  expect(app.shows("text:未启用")).toBe(true);

  await app.press("label:SQLite 原始日志索引");
  await app.waitFor("text:运行中");

  await app.waitFor("label:记忆服务");
  await app.press("label:记忆服务");
  await app.waitFor("label:EverOS Cloud");
  expect(app.shows("label:SQLite · 原始日志索引")).toBe(false);
  await app.press("label:EverOS Cloud");
  await app.waitFor("label:获取密钥");
  expect(app.shows("label:保存密钥")).toBe(true);
  expect(app.shows("text:运行中")).toBe(true);
});
