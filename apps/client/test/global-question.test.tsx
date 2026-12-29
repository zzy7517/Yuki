import { type App, expect, open } from "nsh/test";
import { test } from "./async-test";

// The question dialog shows the whole question: its text, why it was asked, the options, the answer
// box and the send button, on a phone sheet and on the desktop's dialog alike.
const context = "The import job needs a store before Friday";

const questionWindow = async (scenario: string): Promise<App> =>
  open("./fixtures/global-question.tsx", {
    width: scenario.endsWith("panel") ? 800 : 390,
    height: 900,
    locale: "en-US",
    platform: "web",
    urlScheme: `yuki://fixture/${scenario}`,
  });

for (const scenario of ["stale-sheet", "stale-panel", "native-stale-panel"]) {
  test(`${scenario} reports a stale reply without treating it as answered`, async () => {
    const app = await questionWindow(scenario);
    if (scenario.startsWith("native")) {
      await app.press("label:SQLite. Single file");
      await app.press("label:No");
      await app.press("label:Send");
    } else {
      await app.press("label:SQLite");
      if (scenario.endsWith("sheet")) {
        await app.press("label:Send answer");
      }
    }
    await app.waitFor("text:This request is no longer pending.");
    expect(app.shows("text:Still open")).toBe(true);
  });
}

test("while reconnecting neither sheet controls nor panel shortcuts submit a reply", async () => {
  const sheet = await questionWindow("offline-sheet");
  expect(sheet.enabled("label:No answer")).toBe(false);
  await sheet.type("label:Your answer", "draft");
  expect(sheet.enabled("label:Send answer")).toBe(false);
  const panel = await questionWindow("offline-panel");
  await panel.keyboard.press("1");
  await panel.keyboard.press("escape");
  expect(panel.shows("text:Not sent")).toBe(true);
  expect(panel.enabled("label:SQLite")).toBe(false);
});

test("a host without inbox.answer offers a read-only task question", async () => {
  const app = await questionWindow("readonly");
  await app.waitFor("text:Which database should we use?");
  expect(app.shows("label:Your answer")).toBe(false);
  expect(app.shows("label:No answer")).toBe(false);
});

test("runtime question IDs are literal keys even when named like object properties", async () => {
  const app = await questionWindow("native-literal-panel");
  await app.press("label:SQLite. Single file");
  await app.press("label:No");
  await app.press("label:Send");
  await app.waitFor(
    'text:conversations.answerAsk:{"conversationId":"group","messageId":"r","requestId":"c1","answer":{"kind":"answered","answers":{"constructor":{"selected":["SQLite"]},"__proto__":{"selected":["No"]}}}}',
  );
});

test("native optional fields can be left unanswered", async () => {
  const app = await questionWindow("native-optional-panel");
  await app.waitFor("text:Which database should we use?");
  expect(app.enabled("label:Send")).toBe(false);
  await app.press("label:SQLite. Single file");
  expect(app.enabled("label:Send")).toBe(true);
});

for (const scenario of ["native-panel", "native-sheet"]) {
  test(`${scenario} keeps all native questions and submits one structured answer`, async () => {
    const app = await open("./fixtures/global-question.tsx", {
      width: scenario === "native-panel" ? 800 : 390,
      height: 900,
      locale: "en-US",
      platform: "web",
      urlScheme: `yuki://fixture/${scenario}`,
    });
    await app.waitFor("text:Which database should we use?");
    expect(app.shows("text:Use a replica?")).toBe(true);
    await app.press("label:SQLite. Single file");
    expect(app.enabled("label:Send")).toBe(false);
    expect(app.shows("Not sent")).toBe(true);
    await app.press("label:No");
    await app.press("label:Send");
    await app.waitFor(
      'text:conversations.answerAsk:{"conversationId":"group","messageId":"r","requestId":"c1","answer":{"kind":"answered","answers":{"database":{"selected":["SQLite"]},"replica":{"selected":["No"]}}}}',
    );
  });
}

test("a native question never falls back to a flat answer on an older host", async () => {
  const app = await open("./fixtures/global-question.tsx", {
    width: 390,
    height: 900,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/native-readonly",
  });
  await app.waitFor("text:Which database should we use?");
  expect(app.shows("text:Use a replica?")).toBe(true);
  expect(app.shows("label:Your answer")).toBe(false);
  expect(app.shows("text:Send answer")).toBe(false);
});

for (const width of [1440, 1024, 390]) {
  test(`at ${width}px the question dialog has the question, its context, the options and the answer box`, async () => {
    const app = await open("./fixtures/global-question.tsx", {
      width,
      height: 900,
      locale: "en-US",
      platform: "web",
      storage: { context },
    });
    await app.waitFor("text:Send answer");
    expect(app.shows("Which database should we use?")).toBe(true);
    expect(app.shows(context)).toBe(true);
    expect(app.shows("Postgres")).toBe(true);
    expect(app.shows("SQLite")).toBe(true);
    await app.waitFor("label:Your answer");
  });
}
