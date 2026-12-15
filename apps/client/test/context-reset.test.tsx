import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/context-reset.tsx";

type App = Awaited<ReturnType<typeof open>>;
const callLines = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const callsOf = (app: App, prefix: string) =>
  callLines(app).filter((line) => line.startsWith(prefix));

for (const width of [1440, 390]) {
  test(`header New session button clears context and renders divider at ${width}px`, async () => {
    const app = await open(fixture, {
      width,
      height: 844,
      locale: "en-US",
      urlScheme: "eta://fixture/idle",
    });
    await app.waitFor("label:New session");
    await app.press("label:New session");
    await app.waitFor("id:context-cleared-divider");
    expect(callsOf(app, "conversations.resetContext")).toHaveLength(1);
    expect(
      app.shows(
        "id:context-cleared-divider >> text:New session · Context cleared",
      ),
    ).toBe(true);
    expect(app.shows("id:toast >> text:Context cleared")).toBe(true);
  });
}

test("header button in Chinese clears context and shows localized divider", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "zh-CN",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor("label:新会话");
  await app.press("label:新会话");
  await app.waitFor("id:context-cleared-divider");
  expect(
    app.shows("id:context-cleared-divider >> text:新会话 · 上下文已清空"),
  ).toBe(true);
});

test("slash commands /clear and /new reset context without sending a chat message", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor("id:eta-editor");
  await app.type("id:eta-editor", "/clear");
  await app.keyboard.press("enter");
  await app.waitFor("id:context-cleared-divider");
  expect(callsOf(app, "conversations.resetContext")).toHaveLength(1);
  expect(callsOf(app, "conversations.send")).toHaveLength(0);
  // The composer was cleared after running the command.
  expect(app.shows("id:eta-editor >> text:/clear")).toBe(false);

  // /new triggers resetContext too.
  await app.type("id:eta-editor", "/new");
  await app.keyboard.press("enter");
  await app.waitUntil(
    () => callsOf(app, "conversations.resetContext").length === 2,
  );
  expect(callsOf(app, "conversations.send")).toHaveLength(0);

  // Text with extra words after /clear is sent as a normal message.
  await app.type("id:eta-editor", "/clear the cache");
  await app.keyboard.press("enter");
  await app.waitUntil(() => callsOf(app, "conversations.send").length === 1);
  expect(callsOf(app, "conversations.resetContext")).toHaveLength(2);
});

test("header button and /clear show a busy toast when a reply is still running", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/running",
  });
  await app.waitFor("label:New session");
  await app.press("label:New session");
  await app.waitFor(
    "id:toast >> text:Stop the running reply before clearing context",
  );
  expect(callsOf(app, "conversations.resetContext")).toHaveLength(0);

  await app.type("id:eta-editor", "/clear");
  await app.keyboard.press("enter");
  await app.wait(100);
  expect(callsOf(app, "conversations.resetContext")).toHaveLength(0);
  expect(callsOf(app, "conversations.send")).toHaveLength(0);
});

test("stopping a reply before any output retracts it and restores the prompt into an empty composer", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/running",
  });
  await app.waitFor("id:eta-editor");
  expect(app.shows("id:conversation-messages >> text:First prompt")).toBe(true);
  await app.press("label:Finish stop empty");
  await app.waitUntil(() => callsOf(app, "conversations.retract").length === 1);
  expect(callsOf(app, "conversations.retract")[0]).toBe(
    'conversations.retract {"conversationId":"group","messageId":"m1"}',
  );
  // Retracted from timeline and restored into composer.
  expect(app.shows("id:conversation-messages >> text:First prompt")).toBe(
    false,
  );
  expect(app.shows("id:eta-editor >> text:First prompt")).toBe(true);
});

test("stopping an empty reply does not overwrite an existing composer draft", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/running",
  });
  await app.waitFor("id:eta-editor");
  await app.type("id:eta-editor", "New draft in box");
  await app.press("label:Finish stop empty");
  await app.waitUntil(() => callsOf(app, "conversations.retract").length === 1);
  expect(callsOf(app, "conversations.retract")[0]).toBe(
    'conversations.retract {"conversationId":"group","messageId":"m1","keepMessage":true}',
  );
  // Draft stays intact, original message stays in timeline, and toast explains.
  expect(app.shows("id:eta-editor >> text:New draft in box")).toBe(true);
  expect(app.shows("id:eta-editor >> text:First prompt")).toBe(false);
  expect(app.shows("id:conversation-messages >> text:First prompt")).toBe(true);
  expect(
    app.shows(
      "id:toast >> text:Stopped. Kept your message in the chat because the box has a draft",
    ),
  ).toBe(true);
});

test("stopping a reply that already produced partial output keeps it and does not retract", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/running",
  });
  await app.waitFor("id:eta-editor");
  await app.press("label:Finish stop partial");
  await app.waitFor("id:conversation-messages >> text:Some partial words");
  await app.wait(100);
  expect(callsOf(app, "conversations.retract")).toHaveLength(0);
  expect(app.shows("id:conversation-messages >> text:First prompt")).toBe(true);
  expect(app.shows("id:eta-editor >> text:First prompt")).toBe(false);
});
test("slash offers argument hints, paging and refresh without sending", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/idle",
  });
  await app.waitFor("id:eta-editor");
  await app.type("id:eta-editor", "/");
  await app.waitFor("label:/ship0");
  expect(app.texts()).toContain("/ship0 <project>");
  await app.press("label:Next");
  await app.waitFor("label:/ship6");
  await app.press("label:Refresh");
  await app.waitFor("label:/ship0");
  await app.press("label:/ship0");
  expect(callsOf(app, "conversations.send")).toHaveLength(0);
});
