import { storedJson, fixtureRecord } from "./fixture-values";
import type { MessageView } from "@yuki/client-contracts";
import { type App, expect, open, test } from "nsh/test";

import { testThemes, themeStorage } from "./theme-storage";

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
  storage: Record<string, string> = {},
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
      ...themeStorage(skin),
      ...storage,
      messages: JSON.stringify(messages),
      ...(direct ? { direct: "true" } : {}),
      ...(execution === true ? { legacyPRs: "true" } : {}),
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
  if (width < 600) {
    await app.press("text:Core team");
  }
  await app.waitFor("id:conversation-messages");
  return app;
}

const worktreeReason =
  "The worktree for [release 503] could not be made. Check the SSH host’s Details.";

for (const trusted of [true, false]) {
  test(`a worktree failure respects the source attached by the host (${trusted})`, async () => {
    const app = await chat([
      { author: "user", text: "Create the worktree" },
      {
        status: "failed",
        replyToId: "m1",
        text: worktreeReason,
        data: {
          code: "run_failed",
          ...(trusted ? { failureSource: "worktree" } : {}),
        },
      },
    ]);
    await app.waitFor("label:Retry");
    const reason = trusted
      ? `The run failed. ${worktreeReason}`
      : "The run failed.";
    expect(app.shows(`text:${reason}`)).toBe(true);
    app.dispose();
  });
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
  expect(storedJson(app, "retry")).toEqual({
    conversationId: "group",
    messageId: "m2",
  });
  expect(app.storage().rewind).toBe(undefined);
});

test("returning to Settings keeps the task behind it unread", async () => {
  const app = await chat(
    [card, { text: report, data: result }],
    1440,
    "default",
    true,
  );
  await app.setLifecycle("background");
  await app.press(header);
  await app.waitFor("text:Updated all avatars");
  await app.press("label:Settings");
  await app.waitFor("id:settings-page");
  await app.setLifecycle("active");
  expect(app.storage().readChat).toBeUndefined();
  await app.press("id:settings-page >> label:Back");
  await app.waitUntil(() => Boolean(app.storage().readChat));
  expect(storedJson(app, "readChat")).toEqual({
    conversationId: "execution",
    seq: 2,
  });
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
  expect(storedJson(app, "retry")).toEqual({
    conversationId: "execution",
    messageId: "reply",
  });
  expect(app.storage().rewind).toBe(undefined);
});

for (const width of [1440, 1024, 390]) {
  test(`task card opens its own single-agent chat and returns to the task list (${width}px)`, async () => {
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
    const answer = "text:The avatars have been updated.";
    expect(app.count("text:Updated all avatars")).toBe(1);
    expect(app.count(answer)).toBe(1);
    expect(app.count("id:reply-answer >> " + answer)).toBe(1);
    expect(app.shows("id:conversation-composer")).toBe(true);
    expect(app.shows("label:Steward")).toBe(false);
    await app.waitUntil(() => !!app.storage().readChat);
    expect(storedJson(app, "readChat")).toEqual({
      conversationId: "execution",
      seq: 2,
    });
    expect(app.shows("id:task-page")).toBe(width === 1024);
    await app.type("id:editor", "Also update thumbnails");
    await app.press("label:Send");
    await app.waitUntil(() => !!app.storage().sent);
    const sent = fixtureRecord(storedJson(app, "sent"));
    expect(sent.conversationId).toBe("execution");
    expect(sent.text).toBe("Also update thumbnails");
    expect(app.storage().prCall).toBe(undefined);
    expect(sent.mentions).toBe(undefined);
    await app.press("label:Back");
    await app.waitFor("id:task-page");
    expect(app.shows(header)).toBe(false);
  });
}

async function detail(app: App, number = 83) {
  await app.waitFor("id:task-chat");
  expect(app.texts().some((text) => text.startsWith(`#${number} `))).toBe(true);
  expect(app.shows("id:conversation-messages")).toBe(true);
}

for (const skin of testThemes) {
  for (const width of [1440, 1024, 390])
    test(`report and folded card open the task page and return to the list (${skin}, ${width}px)`, async () => {
      const app = await chat(
        [card, { text: report, data: result }],
        width,
        skin,
      );
      await app.waitFor(header);
      if (width === 1440) {
        await app.hover(header);
        await app.press("label:Copy");
        expect(app.clipboard()).toBe(report);
      }
      expect(app.shows("label:Retry")).toBe(false);
      await app.press(header);
      await detail(app);
      await app.press("label:Back");
      await app.waitFor("id:task-page");
      expect(app.shows(header)).toBe(false);
      expect(app.storage().rewind).toBe(undefined);
    });
}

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

for (const taskId of ["deleted", "other"]) {
  test(`an unavailable id (${taskId}) never falls back to the visible number`, async () => {
    const app = await chat([{ text: report, data: { ...result, taskId } }]);
    await app.press(header);
    await app.waitFor("text:This task is unavailable");
    expect(app.shows("id:conversation-messages")).toBe(true);
    expect(app.storage().rewind).toBe(undefined);
  });
}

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
  expect(storedJson(app, "rewind")).toEqual({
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
  expect(storedJson(app, "rewind")).toMatchObject({ messageId: "m2" });
});

const draftKey = 'yuki.composer.v2.["http://example.invalid","group"]';

test("retrying a failed draft read restores the composer before accepting edits", async () => {
  const saved = JSON.stringify({
    doc: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Saved draft" }] },
      ],
    },
    outgoing: [{ id: "unsent", text: "Waiting for delivery", attachments: [] }],
  });
  const app = await chat(
    [{ author: "user", text: "Original" }],
    1440,
    "default",
    false,
    false,
    {
      failReadOnce: draftKey,
      [draftKey]: saved,
    },
  );
  await app.waitFor("label:Retry");
  expect(app.shows("id:editor")).toBe(false);
  expect(app.storage()[draftKey]).toBe(saved);
  expect(app.storage().sent).toBe(undefined);
  await app.press("label:Retry");
  await app.waitFor("text:Saved draft");
  await app.waitUntil(() => !!app.storage().sent);
  expect(storedJson(app, "sent")).toMatchObject({
    clientId: "unsent",
    text: "Waiting for delivery",
  });
});

async function editWhileDrafted() {
  const file = {
    id: "file1",
    name: "later.txt",
    contentType: "text/plain",
    size: 6,
  };
  const app = await chat(
    [{ author: "user", text: "Original message" }],
    1440,
    "default",
    false,
    false,
    {
      rejectFirstRewind: "yes",
      [draftKey]: JSON.stringify({
        doc: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "Next question" },
                { type: "attachment", attrs: file },
              ],
            },
          ],
        },
        uploads: { file1: file },
        outgoing: [],
      }),
    },
  );
  await app.waitFor("label:File later.txt");
  await app.hover("text:Original message");
  await app.press("id:message-actions >> label:Edit");
  await app.waitFor("id:rewind-banner");
  return app;
}

test("cancelling a history edit restores the ordinary draft and its file", async () => {
  const app = await editWhileDrafted();
  expect(app.texts().join(" ")).not.toContain("Next question");
  expect(app.shows("label:File later.txt")).toBe(false);
  expect(app.shows("label:Attach files")).toBe(false);
  await app.type("id:editor", " uncommitted");
  await app.keyboard.press("escape");
  await app.waitFor("label:File later.txt");
  expect(app.texts().join(" ")).toContain("Next question");
  expect(app.texts().join(" ")).not.toContain("uncommitted");
  expect(app.storage()[draftKey]).toContain("Next question");
  expect(app.storage().rewind).toBe(undefined);
});

test("a refused history edit can be retried without sending or deleting the ordinary draft", async () => {
  const app = await editWhileDrafted();
  await app.type("id:editor", " revised");
  await app.paste("id:editor", { files: ["assets/onboard.jpg"] });
  expect(app.texts().join(" ")).not.toContain("onboard.jpg");
  await app.press("label:Send");
  await app.waitUntil(() => !!app.storage().refusedRewind);
  expect(app.shows("id:rewind-banner")).toBe(true);
  expect(app.texts().join(" ")).toContain("revised");
  expect(app.storage()[draftKey]).not.toContain("revised");
  await app.waitUntil(() => app.enabled("label:Send"));
  await app.press("label:Send");
  await app.waitFor("label:File later.txt");
  expect(storedJson(app, "rewind")).toEqual({
    conversationId: "group",
    messageId: "m1",
    text: "Original message revised",
  });
  expect(app.storage().sent).toBe(undefined);
  expect(app.texts().join(" ")).toContain("Next question");
  expect(app.storage()[draftKey]).toContain("later.txt");
});

test("switching chats during a history edit keeps the ordinary draft's pending upload in its own chat", async () => {
  const app = await chat(
    [
      { author: "user", text: "Initial words" },
      card,
      { text: report, data: result },
    ],
    1440,
    "default",
    true,
    false,
    { holdUploadUntilRewind: "true" },
  );
  await app.waitFor(header);
  await app.type("id:editor", "Next question");
  await app.paste("id:editor", { files: ["test/composer-fixture.tsx"] });
  await app.waitUntil(() => !!app.storage().uploadWaiting);
  await app.hover("text:Initial words");
  await app.press("id:message-actions >> label:Edit");
  await app.waitFor("id:rewind-banner");
  await app.type("id:editor", " revised");
  await app.press(header);
  await app.waitFor("id:task-chat");
  expect(app.shows("id:rewind-banner")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("Next question");
  await app.type("id:editor", "Task only");
  await app.press("id:free-chats-trigger");
  await app.press("id:free-chat-group");
  await app.waitFor("id:rewind-banner");
  expect(app.texts().join(" ")).toContain("Initial words revised");
  expect(app.texts().join(" ")).not.toContain("Task only");
  // The fixture completes the original upload at the same time the host accepts the edit.
  await app.press("label:Send");
  await app.waitFor("label:File composer-fixture.tsx");
  expect(app.texts().join(" ")).toContain("Next question");
  expect(app.storage().sent).toBe(undefined);
  await app.press("label:Send");
  await app.waitUntil(() => !!app.storage().sent);
  expect(storedJson(app, "sent")).toMatchObject({
    conversationId: "group",
    text: "Next question",
    attachments: [app.storage().uploadWaiting],
  });
});

test("history editing waits for the queue lock and queued edit to release the unsent draft", async () => {
  const app = await chat([
    { author: "user", text: "Original message" },
    {
      author: "user",
      text: "Queued task",
      data: { held: true, woke: ["ada"] },
    },
  ]);
  await app.type("id:editor", "Unsent draft");
  await app.hover("text:Original message");
  await app.waitFor("id:message-actions >> label:Edit");
  await app.press("label:Edit queued message: Queued task");
  await app.waitFor("label:Grant queue lock");
  await app.hover("text:Original message");
  expect(app.count("id:message-actions >> label:Edit")).toBe(0);
  await app.press("label:Grant queue lock");
  await app.waitFor("id:queued-edit-banner");
  await app.type("id:editor", " revised");
  await app.hover("text:Original message");
  expect(app.count("id:message-actions >> label:Edit")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !!app.storage().unlocked);
  expect(storedJson(app, "unlocked")).toEqual({
    conversationId: "group",
    messageId: "m2",
  });
  await app.waitFor("text:Unsent draft");
  await app.hover("text:Original message");
  await app.press("id:message-actions >> label:Edit");
  await app.waitFor("id:rewind-banner");
  // Move focus out of the rich editor so the timeline owns Find.
  await app.keyboard.press("f6");
  await app.keyboard.press("mod+f");
  await app.waitFor("id:timeline-search-bar");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:timeline-search-bar"));
  expect(app.shows("id:rewind-banner")).toBe(true);
  await app.press("id:rewind-banner >> label:Cancel");
  await app.waitFor("text:Unsent draft");
  expect(app.storage().rewind).toBe(undefined);
});

const suggestion = "#400 请给登录流程补一条回归测试，再检查手机上的表现。";
const exchange: Partial<MessageView>[] = [
  { author: "user", text: "排查登录失败" },
  { text: "已找到复现步骤。", replyToId: "m1" },
];

test("Tab accepts a suggested follow-up as an editable draft without sending", async () => {
  const app = await chat(exchange, 1440, "default", false, true, {
    suggestion,
  });
  await app.waitFor("id:editor");
  await app.type("id:editor", "");
  await app.waitFor("id:reply-suggestion");
  expect(app.shows("id:reply-suggestion >> text:⇥")).toBe(true);
  expect(app.shows(`text:${suggestion}`)).toBe(true);
  expect(storedJson(app, "suggestedFor")).toEqual({
    conversationId: "group",
    messageId: "m2",
    revision: 1,
  });
  expect(app.value("id:editor") ?? "").toBe("");
  expect(app.storage()[draftKey] ?? "").not.toContain(suggestion);
  await app.keyboard.press("tab");
  expect(app.value("id:editor")).toBe(suggestion);
  expect(app.shows("id:reply-suggestion")).toBe(false);
  expect(app.storage().sent).toBe(undefined);
  await app.type("id:editor", "谢谢");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !!app.storage().sent);
  expect(storedJson(app, "sent")).toMatchObject({
    text: `${suggestion}谢谢`,
  });
});

test("Escape dismisses the hint, and IME composition owns Tab", async () => {
  const app = await chat(exchange, 1440, "default", false, true, {
    suggestion,
  });
  await app.waitFor("id:editor");
  await app.type("id:editor", "");
  await app.waitFor("id:reply-suggestion");
  await app.compose("id:editor", "ni");
  expect(app.shows("id:reply-suggestion")).toBe(false);
  await app.keyboard.press("tab");
  expect(app.value("id:editor") ?? "").not.toContain(suggestion);
  await app.compose("id:editor", "");
  await app.type("id:editor", "");
  await app.waitFor("id:reply-suggestion");
  await app.keyboard.press("escape");
  expect(app.shows("id:reply-suggestion")).toBe(false);
  expect(app.storage().sent).toBe(undefined);
  expect(app.value("id:editor") ?? "").toBe("");
});

test("typing while a suggestion is in flight leaves only the user's words", async () => {
  const app = await chat(exchange, 1440, "default", false, true, {
    suggestion,
    delaySuggestion: "true",
  });
  await app.waitFor("id:editor");
  await app.type("id:editor", "");
  await app.waitFor("label:Return suggestion");
  await app.type("id:editor", "先等一下");
  await app.press("label:Return suggestion");
  await app.waitUntil(() => !app.shows("label:Return suggestion"));
  expect(app.shows("id:reply-suggestion")).toBe(false);
  expect(app.value("id:editor")).toBe("先等一下");
  await app.press("label:Send");
  await app.waitUntil(() => !!app.storage().sent);
  expect(storedJson(app, "sent")).toMatchObject({
    text: "先等一下",
  });
});

test("starting a draft immediately skips the suggestion request", async () => {
  const app = await chat(exchange, 1440, "default", false, true, {
    suggestion,
  });
  await app.waitFor("id:editor");
  await app.type("id:editor", " ");
  await app.wait(400);
  expect(app.storage().suggestedFor).toBe(undefined);
  expect(app.value("id:editor")).toBe(" ");
});

test("a restored draft and a phone skip suggestion requests", async () => {
  const app = await chat(exchange, 1440, "default", false, true, {
    suggestion,
    [draftKey]: JSON.stringify({
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Another question" }],
          },
        ],
      },
      outgoing: [],
    }),
  });
  await app.waitFor("text:Another question");
  expect(app.storage().suggestedFor).toBe(undefined);
  const phone = await chat(exchange, 390, "default", false, true, {
    suggestion,
  });
  await phone.waitFor("id:editor");
  await phone.type("id:editor", "");
  await phone.wait(400);
  expect(phone.storage().suggestedFor).toBe(undefined);
});

for (const [runtime, cli] of [
  ["codex", "vendor CLI 'codex'"],
  ["antigravity", "CLI 'agy'"],
  ["grok", "CLI 'grok'"],
] as const) {
  test(`missing remote ${runtime} opens setup on its own machine without retrying`, async () => {
    const app = await chat(
      [
        { author: "user", text: "Hello" },
        {
          status: "failed",
          replyToId: "m1",
          text: `The reply could not be started: process: remote session.start failed: missing ${cli} for '${runtime}' on remote machine. Next step: install the command or configure its path in Settings.`,
        },
      ],
      1440,
      "default",
      false,
      false,
      { remoteRuntime: runtime },
    );
    await app.waitFor("label:Configure runtime");
    expect(app.texts().join(" ")).not.toContain("session.start");
    expect(app.storage().probedRuntime).toBe(undefined);
    await app.press("label:Configure runtime");
    await app.waitFor("text:Devbox · Not installed");
    expect(storedJson(app, "probedRuntime")).toEqual({
      runtime,
      machineId: "dev",
      fresh: true,
    });
    expect(app.shows("label:Save path")).toBe(true);
    expect(app.storage().rewind).toBe(undefined);
  });
}
