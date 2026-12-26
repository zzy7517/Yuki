import { expect, open, test } from "nsh/test";

// Settings › Chats: the four ways a chat is named, the agent that tidies the title, and the
// try-out that shows what an agent would answer and how long it took.

const fixture = "./fixtures/chats-settings.tsx";

const page = (page: string, locale: "en-US" | "zh-CN" = "en-US") =>
  open(fixture, {
    platform: "macos",
    width: 1024,
    height: 760,
    locale,
    urlScheme: `yuki://fixture/${page}`,
  });

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls:")) ?? "";

test("a host that keeps nothing follows the session title", async () => {
  const app = await page("empty");
  await app.waitFor("label:Name chats automatically");
  expect(app.shows("label:Suggest follow-ups")).toBe(false);
  // The default, without anything stored: no error, and no agent chosen.
  await app.waitFor("text:Follow the session title");
  expect(app.shows("text:No agent")).toBe(true);
  expect(
    app.texts().some((text) => text.includes("without a session title")),
  ).toBe(true);
  // Nothing to try yet.
  expect(app.enabled("label:Try it once")).toBe(false);
});

test("reply style patches only ADHD mode for new sessions", async () => {
  const app = await page("naming");
  const mode = "label:ADHD mode";
  await app.waitFor(mode);
  expect(app.accessibility(mode)?.checked).toBe("false");
  for (const adhdMode of [true, false]) {
    await app.press(mode);
    await app.waitUntil(
      () => app.accessibility(mode)?.checked === String(adhdMode),
    );
    expect(callsOf(app)).toContain(
      `conversations.setSettings ${JSON.stringify({ adhdMode })}`,
    );
    expect(app.shows("text:From the first message")).toBe(true);
  }
});

test("hosts with only naming settings omit the reply style group", async () => {
  const app = await page("legacy");
  await app.waitFor("label:Name chats automatically");
  expect(app.shows("label:ADHD mode")).toBe(false);
  expect(app.shows("text:Reply style")).toBe(false);
});

test("follow-up suggestions can be enabled and disabled independently of naming", async () => {
  const app = await page("suggestions", "zh-CN");
  await app.waitFor("label:自动建议下一句");
  await app.press("label:自动建议下一句");
  await app.waitUntil(() =>
    callsOf(app).includes('setReplySuggestions {"enabled":true}'),
  );
  await app.press("label:自动建议下一句");
  await app.waitUntil(() =>
    callsOf(app).includes('setReplySuggestions {"enabled":false}'),
  );
  expect(callsOf(app)).not.toContain("conversations.setSettings");
});

test("the four ways are offered, and one is kept", async () => {
  const app = await page("naming");
  await app.waitFor("text:From the first message");
  await app.press("label:Name chats automatically");
  await app.waitFor("label:Follow the session title");
  await app.press("label:Follow the session title");
  await app.waitFor("text:Follow the session title");
  expect(callsOf(app)).toContain('"mode":"session"');
  await app.press("label:Name chats automatically");
  await app.waitFor("label:Off, the agent's name");
  await app.press("label:Off, the agent's name");
  await app.waitUntil(() => callsOf(app).includes("conversations.setSettings"));
  expect(callsOf(app)).toContain('"mode":"off"');
  await app.waitFor("text:Off, the agent's name");
});

test("an agent is chosen by name and machine, and tried once", async () => {
  const app = await page("naming");
  await app.waitFor("label:Who tidies the title");
  await app.press("label:Who tidies the title");
  // The machine an agent runs on is said with its name.
  await app.waitFor("label:Bob · lab");
  await app.press("label:Bob · lab");
  await app.waitUntil(() => callsOf(app).includes("conversations.setSettings"));
  expect(callsOf(app)).toContain('"agentId":"a-bob"');
  await app.waitFor("text:Bob · lab");

  await app.press("label:Try it once");
  await app.waitUntil(() => callsOf(app).includes("conversations.tryTitle"));
  // What it answered, and how long it took.
  await app.waitFor("text:It would call it “Fix the login bug” · 1.3 s");
});

test("says the same in Chinese", async () => {
  const app = await page("naming", "zh-CN");
  await app.waitFor("label:自动起名");
  expect(app.shows("label:ADHD 模式")).toBe(true);
  await app.waitFor("text:只从第一条消息");
  expect(app.shows("label:用谁取名")).toBe(true);
});

test("a host that cannot name chats says so instead of drawing the settings", async () => {
  const app = await page("old");
  await app.waitFor("text:This host cannot name chats yet");
  expect(app.shows("label:ADHD mode")).toBe(false);
  expect(app.shows("label:Name chats automatically")).toBe(false);
});

test("try-out shows why an agent failed, and distinguishes an empty answer", async () => {
  const failed = await page("try-fail");
  await failed.waitFor("label:Try it once");
  await failed.press("label:Try it once");
  await failed.waitFor("text:That agent could not answer · 420 ms");
  await failed.waitFor("text:the model is not signed in");

  const empty = await page("try-empty");
  await empty.waitFor("label:Try it once");
  await empty.press("label:Try it once");
  await empty.waitFor(
    "text:It answered nothing a title could be made of · 310 ms",
  );
});

test("a deleted agent shows as No agent and keeps Try it once disabled", async () => {
  const app = await page("deleted-agent");
  await app.waitFor("text:No agent");
  expect(app.enabled("label:Try it once")).toBe(false);
});
