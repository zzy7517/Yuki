import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/leader-memory.tsx";
test("memory offers a remote model and can test it before enabling", async () => {
  const app = await open(fixture, {
    width: 1050,
    height: 780,
    platform: "macos",
    locale: "en-US",
  });
  await app.waitFor("label:Personal memory");
  await app.press("label:Personal memory");
  await app.waitFor("text:Saved observation");
  await app.press("label:Personal memory");
  await app.waitFor("label:Memory model");
  await app.press("label:Memory model");
  const option = "devbox · Codex · test · low · Dev";
  await app.waitFor(`label:${option}`);
  await app.press(`label:${option}`);
  await app.waitFor(`text:${option}`);
  await app.press("label:Test connection");
  await app.waitFor("text:Connected");
  await app.press("label:Long-term memory");
  await app.press("label:Memory service");
  await app.waitFor("label:EverOS Cloud");
  await app.press("label:EverOS Cloud");
  await app.waitFor("label:Get a key");
  expect(app.shows("label:Memory model")).toBe(false);
  expect(app.enabled("label:Test connection")).toBe(false);
});
test("a phone switches to the key form in Chinese", async () => {
  const app = await open(fixture, { width: 390, height: 844, locale: "zh-CN" });
  await app.waitFor("label:记忆服务");
  await app.press("label:记忆服务");
  await app.waitFor("label:EverOS Cloud");
  await app.press("label:EverOS Cloud");
  await app.waitFor("label:获取密钥");
  expect(app.shows("label:保存密钥")).toBe(true);
});

test("SQLite raw log plugin can be tested and enabled without a model or API key even after selecting an agent", async () => {
  const app = await open(fixture, {
    width: 1050,
    height: 780,
    platform: "macos",
    locale: "en-US",
  });
  // First choose an agent under Mastra so agentId is populated before switching to SQLite
  await app.waitFor("label:Memory model");
  await app.press("label:Memory model");
  const option = "devbox · Codex · test · low · Dev";
  await app.waitFor(`label:${option}`);
  await app.press(`label:${option}`);
  await app.waitFor(`text:${option}`);

  await app.press("label:Memory service");
  await app.waitFor("label:SQLite · Raw log plugin");
  await app.press("label:SQLite · Raw log plugin");
  expect(app.shows("label:Memory model")).toBe(false);
  expect(app.shows("label:Get a key")).toBe(false);
  expect(app.enabled("label:Test connection")).toBe(true);
  await app.press("label:Test connection");
  await app.waitFor("text:Connected");
  expect(app.enabled("label:Long-term memory")).toBe(true);
  await app.press("label:Long-term memory");
});
