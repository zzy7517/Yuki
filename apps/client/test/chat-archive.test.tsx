import { expect, open, test } from "nsh/test";

const page = (mode: string, phone = false) =>
  open("./fixtures/chat-archive.tsx", {
    width: phone ? 390 : 1024,
    height: 800,
    platform: "web",
    locale: phone ? "zh-CN" : "en-US",
    colorScheme: phone ? "dark" : "light",
    urlScheme: `yuki://archive/${mode}`,
  });
const calls = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((line) => line.startsWith("Calls:")) ?? "";

test("archive settings apply to chats only and keep an explicit Never", async () => {
  const app = await page("current");
  await app.waitFor("text:After 7 days (default)");
  await app.press("label:Auto-delete archived chats");
  await app.press("label:Never");
  await app.waitFor("text:Never");
  expect(calls(app)).toContain(
    'conversations.setArchiveSettings {"deleteAfterDays":null}',
  );
  await app.press("label:Auto-delete archived chats");
  await app.press("label:After 90 days");
  await app.waitFor("text:After 90 days");
  expect(calls(app)).toContain(
    'conversations.setArchiveSettings {"deleteAfterDays":90}',
  );
  expect(calls(app)).not.toContain("tasks.");
});

test("select all includes only archived chats, can be cancelled, and deletes just the checked chats", async () => {
  const app = await page("current");
  await app.waitFor("label:Select all");
  expect(app.enabled("label:Delete (0)")).toBe(false);
  await app.press("label:Select all");
  await app.press("label:Deselect all");
  await app.press("label:Select Planning");
  await app.press("label:Delete (1)");
  await app.waitFor("text:Delete this archived chat?");
  await app.press("label:Cancel");
  expect(calls(app)).not.toContain("deleteArchived");
  await app.press("label:Select all");
  await app.press("label:Delete (2)");
  await app.waitFor("text:Delete 2 archived chats?");
  await app.press("label:Delete chats");
  await app.waitFor("text:No archived conversations yet");
  expect(calls(app)).toContain(
    'conversations.deleteArchived {"conversationIds":["a","b"]}',
  );
  expect(app.shows("text:Shipped task")).toBe(true);
});

test("phone archive can uncheck a chat and delete one in Chinese", async () => {
  const app = await page("current", true);
  await app.waitFor("text:7 天后（默认）");
  await app.press("label:全选");
  await app.press("label:选择「Design」");
  await app.press("label:删除（1）");
  await app.waitFor("text:删除这条已归档的聊天？");
  expect(app.texts().some((line) => line.includes("消息和附件仍会保留"))).toBe(
    true,
  );
  await app.press("label:删除聊天");
  await app.waitUntil(() => !app.shows("text:Planning"));
  expect(app.shows("text:Design")).toBe(true);
  expect(calls(app)).toContain(
    'conversations.deleteArchived {"conversationIds":["a"]}',
  );
});

test("a failed deletion keeps the chat and an older host offers only restore", async () => {
  const app = await page("fail");
  await app.waitFor("label:Planning");
  await app.press("label:Planning");
  await app.press("label:Delete chat");
  await app.waitFor("text:Delete this archived chat?");
  await app.press("label:Delete chat");
  await app.waitFor("text:Could not delete chats");
  await app.press("label:Cancel");
  expect(app.shows("text:Planning")).toBe(true);

  const old = await page("old");
  await old.waitFor("text:Planning");
  expect(old.shows("label:Select all")).toBe(false);
  expect(old.shows("label:Auto-delete archived chats")).toBe(false);
  await old.press("label:Planning");
  await old.waitFor("label:Restore");
  expect(old.shows("label:Delete chat")).toBe(false);
});
