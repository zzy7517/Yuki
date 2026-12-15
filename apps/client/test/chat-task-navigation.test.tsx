import type { MessageView } from "@eta/client-contracts";
import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";

const title = "#83 Change avatars";
const report = `${title}\n\nSubmitted [PR #68](https://example.com/pull/68) with 42 checks.`;
const header = `id:reply-answer >> label:${title}`;
const result = { event: "task_result", taskId: "avatars" };
const card = { kind: "task_card", data: { taskId: "avatars" } } as const;

async function chat(
  rows: Partial<MessageView>[],
  width = 1440,
  skin = "default",
  execution: boolean | "failed" = false,
  direct = false,
) {
  const messages = rows.map(
    (row, index): MessageView => ({
      id: `m${index + 1}`,
      seq: index + 1,
      conversationId: "group",
      kind: "message",
      author: "agent",
      agentId: row.author === "user" ? null : "ada",
      text: "",
      thinking: "",
      status: "done",
      revision: 1,
      mentions: [],
      rootMessageId: null,
      replyToId: null,
      data: {},
      createdAt: 0,
      updatedAt: 0,
      ...row,
    }),
  );
  const app = await open("./fixtures/inbox-navigation.tsx", {
    width,
    height: 900,
    platform: width === 1440 ? "macos" : "ios",
    locale: "en-US",
    storage: {
      "eta.appearance.palette": skin,
      messages: JSON.stringify(messages),
      ...(direct ? { direct: "true" } : {}),
      ...(execution
        ? {
            execution: JSON.stringify([
              {
                ...messages[0],
                id: "first",
                kind: "message",
                author: "user",
                agentId: null,
                text: "Make all avatars round",
                conversationId: "execution",
                data: {},
              },
              {
                ...messages[0],
                id: "reply",
                seq: 2,
                kind: "message",
                author: "agent",
                agentId: "ada",
                status: execution === "failed" ? "failed" : "done",
                text: "Updated all avatars",
                conversationId: "execution",
                replyToId: "first",
                data: {
                  taskRunId: "r1",
                  taskReport: execution !== "failed",
                  process: [
                    { type: "text", text: "The avatars have been updated." },
                  ],
                },
              },
            ]),
          }
        : {}),
    },
  });
  await app.waitFor("text:Core team");
  if (width < 600) await app.press("text:Core team");
  await app.waitFor("id:conversation-messages");
  return app;
}

test("a single-member chat retries in place even when its kind is group", async () => {
  const app = await chat(
    [
      { author: "user", text: "Hello" },
      { status: "failed", replyToId: "m1" },
    ],
    1440,
    "default",
    false,
    true,
  );
  await app.waitFor("label:Retry");
  await app.press("label:Retry");
  expect(JSON.parse(app.storage().retry!)).toEqual({
    conversationId: "group",
    messageId: "m2",
  });
  expect(app.storage().rewind).toBe(undefined);
});

test("a failed task chat retries its reply without rewinding history", async () => {
  const app = await chat(
    [card, { text: report, data: result }],
    1440,
    "default",
    "failed",
  );
  await app.waitFor(header);
  await app.press(header);
  await app.waitFor("label:Retry");
  await app.press("label:Retry");
  expect(JSON.parse(app.storage().retry!)).toEqual({
    conversationId: "execution",
    messageId: "reply",
  });
  expect(app.storage().rewind).toBe(undefined);
});

for (const width of [1440, 1024, 390])
  test(`task card opens its own single-agent chat and returns to the source (${width}px)`, async () => {
    const app = await chat(
      [card, { text: report, data: result }],
      width,
      "default",
      true,
    );
    await app.waitFor(header);
    await app.press(header);
    await app.waitFor("id:task-chat");
    await app.waitFor("text:Make all avatars round");
    await app.waitFor("text:Updated all avatars");
    expect(app.shows("text:The avatars have been updated.")).toBe(false);
    expect(app.shows("id:conversation-composer")).toBe(true);
    expect(app.shows("label:Steward")).toBe(false);
    await app.waitUntil(() => !!app.storage().readChat);
    expect(JSON.parse(app.storage().readChat!)).toEqual({
      conversationId: "execution",
      seq: 2,
    });
    expect(app.shows("id:task-page")).toBe(false);
    await app.type("id:eta-editor", "Also update thumbnails");
    await app.press("label:Send");
    await app.waitUntil(() => !!app.storage().sent);
    const sent = JSON.parse(app.storage().sent!);
    expect(sent.conversationId).toBe("execution");
    expect(sent.text).toBe("Also update thumbnails");
    expect(sent.mentions).toBe(undefined);
    await app.press("label:Back");
    await app.waitFor(header);
  });

async function detail(app: App, number = 83) {
  await app.waitFor("id:task-chat");
  expect(app.texts().some((text) => text.startsWith(`#${number} `))).toBe(true);
  expect(app.shows("id:conversation-messages")).toBe(true);
}

for (const skin of paletteIds)
  for (const width of [1440, 1024, 390])
    test(`report and folded card open the task page and return to chat (${skin}, ${width}px)`, async () => {
      const app = await chat(
        [card, { text: report, data: result }],
        width,
        skin,
      );
      await app.waitFor(header);
      if (width === 1440) await app.hover(header);
      expect(app.shows("label:Retry")).toBe(false);
      await app.press(header);
      await detail(app);
      const back = "label:Back";
      await app.press(back);
      await app.waitFor(header);
      await app.press(`label:${width < 600 ? "Task" : "Task card"} ${title}`);
      expect(app.shows(header)).toBe(true);
      expect(app.shows("text:Done")).toBe(false);
      await app.press("label:Open task #83");
      await detail(app);
      await app.press(back);
      await app.waitFor(header);
      if (width === 1440) await app.hover(header);
      await app.press("label:Copy");
      expect(app.clipboard()).toBe(report);
      expect(app.shows(header)).toBe(true);
      expect(app.storage().rewind).toBe(undefined);
    });

test("only a report header links, including an older report without a task id", async () => {
  const app = await chat([
    { text: report },
    { text: report, data: { event: "task_result" } },
    { text: "PR #68\n\n#83 Change avatars", data: result },
  ]);
  await app.waitFor(header);
  expect(app.count(header)).toBe(1);
  await app.press(header);
  await detail(app);
});

for (const taskId of ["deleted", "other"])
  test(`an unavailable id (${taskId}) never falls back to the visible number`, async () => {
    const app = await chat([{ text: report, data: { ...result, taskId } }]);
    await app.press(header);
    await app.waitFor("text:This task is unavailable");
    expect(app.shows("id:conversation-messages")).toBe(true);
    expect(app.storage().rewind).toBe(undefined);
  });

test("only a failure tied to a loaded user message can rewind", async () => {
  const app = await chat([
    { author: "user", text: "Original request" },
    { author: "user", text: "Unrelated request" },
    { status: "failed" },
    { status: "failed", replyToId: "unknown" },
    { status: "failed", replyToId: "m3" },
    { status: "failed", replyToId: "m2", data: result },
    { status: "failed", replyToId: "m3", rootMessageId: "m1" },
  ]);
  await app.waitFor("label:Retry");
  expect(app.count("label:Retry")).toBe(1);
  await app.press("label:Retry");
  expect(JSON.parse(app.storage().rewind!)).toEqual({
    conversationId: "group",
    messageId: "m1",
  });
});

test("the report body still opens the PR link externally", async () => {
  const app = await chat([{ text: report, data: result }]);
  await app.press("text:PR #68");
  expect(app.openedUrls()).toEqual(["https://example.com/pull/68"]);
  expect(app.shows(header)).toBe(true);
  expect(app.storage().rewind).toBe(undefined);
});

test("a stored task id takes precedence and also resolves archived tasks", async () => {
  const app = await chat([
    { text: report, data: { ...result, taskId: "archived" } },
  ]);
  await app.press(header);
  await detail(app, 77);
  await app.waitFor("text:Keep this history.");
  expect(app.shows("id:conversation-composer")).toBe(false);
});

test("retry prefers the direct user trigger, and editing remains separate", async () => {
  const app = await chat([
    { author: "user", text: "Root" },
    { author: "user", text: "Follow up" },
    { status: "failed", replyToId: "m2", rootMessageId: "m1" },
  ]);
  await app.waitFor("label:Retry");
  expect(app.count("label:Edit")).toBe(2);
  await app.press("label:Retry");
  expect(JSON.parse(app.storage().rewind!).messageId).toBe("m2");
});
