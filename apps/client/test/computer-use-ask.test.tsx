import { type App, expect, open, type Platform } from "nsh/test";
import { test } from "./async-test";

// An approval to operate an app is a question the host puts to a person (`computerUse` on an
// `InteractionView`), drawn by the question card wherever a question is drawn. It names the app
// and what the agent wanted to do, shows the code to type to allow, and sends that code with an
// allow. The three answers are worded here and sent as the contract's codes
// (`COMPUTER_USE_DECISIONS`), whatever language the card reads in. Where the screen may be the
// agent's own (the web build) or a phone's, it only refuses.

const fixture = "./fixtures/computer-use-ask.tsx";
/** The global Leader's places: 「待我处理」 and the drawer it opens. */
const leaderFixture = "./fixtures/computer-use-ask-leader.tsx";

interface Options {
  width?: number;
  platform?: Platform;
  locale?: string;
  /** The chat's panel closed, so the transcript's strip and docked card stand in for it. */
  panelClosed?: boolean;
}

async function openFixture(
  path: string,
  scenario: string,
  options: Options,
): Promise<App> {
  return open(path, {
    width: options.width ?? 1440,
    height: 900,
    locale: options.locale ?? "en-US",
    platform: options.platform ?? "macos",
    urlScheme: `yuki://fixture/${scenario}`,
    ...(options.panelClosed === true
      ? { storage: { "yuki.panel.open": "false" } }
      : {}),
  });
}

async function openAt(scenario: string, options: Options = {}): Promise<App> {
  return openFixture(fixture, scenario, options);
}

async function openLeader(
  scenario: string,
  options: Options = {},
): Promise<App> {
  return openFixture(leaderFixture, scenario, options);
}

const actions = "id:question-actions-q-cu";
/** The three answers as they are sent: the contract's codes, never the card's own words. */
const once = "allow_once";
const always = "allow_always";
const refuse = "refuse";

/** What the host was sent, as the fixture repeats the call's input. */
function sentOf(app: App): string {
  return app.texts().find((text) => text.startsWith("{")) ?? "";
}

function expectSent(app: App, response: string): void {
  expect(sentOf(app)).toBe(`{"id":"q-cu","response":${response}}`);
}

/** Type the code into the card and allow with `choice` (one of the two that loosen). */
async function allow(
  app: App,
  choice: string,
  codeLabel = "Four-digit code",
): Promise<void> {
  await app.press(`${actions} >> label:${choice}`);
  await app.waitFor(`${actions} >> label:${codeLabel}`);
  await app.type(`${actions} >> label:${codeLabel}`, "4821");
  await app.press(`${actions} >> label:${choice}`);
}

const facts = [
  "Ada wants to operate “Notes”",
  "Notes",
  "com.apple.Notes",
  "Software Signing",
  "Click",
];

/** The host's own sentence about the request is not what the person reads. */
function expectNoHostSentence(app: App): void {
  for (const text of app.texts()) {
    expect(text.startsWith("Allow the agent to operate")).toBe(false);
  }
}

function expectFacts(app: App, expected: readonly string[] = facts): void {
  for (const text of expected) {
    expect(app.shows(`text:${text}`)).toBe(true);
  }
  expectNoHostSentence(app);
}

test("the card names who wants to operate what, shows the code, and sends it with Allow this turn", async () => {
  const app = await openAt("card");
  await app.waitFor("id:question-q-cu");
  expectFacts(app);
  expect(app.shows("text:4821")).toBe(true);
  expect(app.count("text:Signed by Software Signing.")).toBe(0);
  await allow(app, "Allow this turn");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  await app.waitUntil(() => !app.shows("id:question-q-cu"));
  app.dispose();
});

test("Always allow sends the code the same way", async () => {
  const app = await openAt("card");
  await app.waitFor("id:question-q-cu");
  await allow(app, "Always allow");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${always}"],"proof":"4821"}`,
  );
  app.dispose();
});

test("a code that is not the one on the card is said there, and nothing is sent", async () => {
  const app = await openAt("card");
  await app.waitFor("id:question-q-cu");
  await app.press(`${actions} >> label:Allow this turn`);
  await app.waitFor(`${actions} >> label:Four-digit code`);
  // Nothing to send until the code is typed.
  expect(app.enabled(`${actions} >> label:Allow this turn`)).toBe(false);
  await app.type(`${actions} >> label:Four-digit code`, "0000");
  await app.press(`${actions} >> label:Allow this turn`);
  await app.waitFor("text:That is not the code on this card. Read it again");
  expect(sentOf(app)).toBe("");
  expect(app.value(`${actions} >> label:Four-digit code`)).toBe("");
  // Cancel steps back out to the three answers.
  await app.press(`${actions} >> label:Cancel`);
  await app.waitUntil(() => !app.shows(`${actions} >> label:Four-digit code`));
  expect(app.count(`${actions} >> label:Always allow`)).toBe(1);
  app.dispose();
});

test("Don't allow is sent at once, without a code", async () => {
  const app = await openAt("card");
  await app.waitFor("id:question-q-cu");
  await app.press(`${actions} >> label:Don't allow`);
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(app, `{"kind":"selection","selections":["${refuse}"]}`);
  expect(app.count(`${actions} >> label:Four-digit code`)).toBe(0);
  app.dispose();
});

test("a request settled elsewhere is said as no longer pending, as any question is", async () => {
  const app = await openAt("card-stale");
  await app.waitFor("id:question-q-cu");
  await allow(app, "Allow this turn");
  await app.waitFor("text:This request is no longer pending.");
  expect(sentOf(app)).not.toBe("");
  app.dispose();
});

test("an allow the host refuses for the code is said in the client's words, and the card stays", async () => {
  const app = await open("./fixtures/computer-use-refused.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "macos",
  });
  await app.waitFor("id:question-q-cu");
  await allow(app, "Allow this turn");
  // The code the card shows went out, and the host would not take it.
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  await app.waitFor(
    "text:That is not the code shown. Read it again and type it",
  );
  // The host's own sentence is not what the person reads.
  expect(
    app.shows(
      "text:That is not the code on this request. Read it again and retry.",
    ),
  ).toBe(false);
  expect(app.count("id:question-q-cu")).toBe(1);
  app.dispose();
});

test("a question with computerUse but options in words is no approval: drawn as any question, with no code", async () => {
  const app = await openAt("card-words");
  await app.waitFor("id:question-q-cu");
  // The host's three options stand as they came, as any question's do.
  for (const word of ["允许这一轮", "一直允许", "不允许"]) {
    expect(app.count(`${actions} >> label:${word}`)).toBe(1);
  }
  expect(app.count("label:Allow this turn")).toBe(0);
  expect(app.count("label:Always allow")).toBe(0);
  expect(app.count("label:Four-digit code")).toBe(0);
  expect(app.count("text:4821")).toBe(0);
  // Answered as any question is: the option as it came, and no code.
  await app.press(`${actions} >> label:一直允许`);
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(app, `{"kind":"selection","selections":["一直允许"]}`);
  app.dispose();
});

test("an unsigned app has no signer line, and its action is said in words", async () => {
  const app = await openAt("card-unsigned");
  await app.waitFor("id:question-q-cu");
  expectFacts(app, [
    "Ada wants to operate “Terminal”",
    "Terminal",
    "com.apple.Terminal",
    "Type text",
  ]);
  expect(app.count("text:Signed by")).toBe(0);
  expect(app.count("text:Software Signing")).toBe(0);
  app.dispose();
});

test("a tool this client has no words for is named as the host named it", async () => {
  const app = await openAt("card-unknown-tool");
  await app.waitFor("id:question-q-cu");
  expectFacts(app, [
    "Ada wants to operate “Notes”",
    "Notes",
    "com.apple.Notes",
    "computer_drag",
  ]);
  app.dispose();
});

test("the window's keys pick an answer, step back out of typing, and never refuse on Escape", async () => {
  const app = await openAt("card");
  await app.waitFor("id:question-q-cu");
  await app.keyboard.press("1");
  await app.waitFor(`${actions} >> label:Four-digit code`);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(`${actions} >> label:Four-digit code`));
  expect(sentOf(app)).toBe("");
  await app.keyboard.press("2");
  await app.waitFor(`${actions} >> label:Four-digit code`);
  await app.type(`${actions} >> label:Four-digit code`, "4821");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${always}"],"proof":"4821"}`,
  );
  app.dispose();
});

test("in Chinese the card reads in Chinese, and sends the same code as in English", async () => {
  const app = await openAt("card", { locale: "zh-CN" });
  await app.waitFor("id:question-q-cu");
  for (const text of [
    "Ada 想操作「Notes」",
    "签名者",
    "Software Signing",
    "点击",
    "四位码",
    "4821",
    "允许这一轮",
    "一直允许",
    "不允许",
  ]) {
    expect(app.count(`text:${text}`)).toBeGreaterThan(0);
  }
  await allow(app, "允许这一轮", "四位码");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  // The card's own words stay on the card.
  expect(sentOf(app)).not.toContain("允许这一轮");
  app.dispose();
});

/** What a surface that may only refuse shows: the request, a word on where to allow, and no code. */
function expectRefuseOnly(app: App): void {
  expectFacts(app);
  expect(app.count("text:4821")).toBe(0);
  expect(app.count("label:Allow this turn")).toBe(0);
  expect(app.count("label:Always allow")).toBe(0);
  expect(app.count("label:Four-digit code")).toBe(0);
  expect(
    app.shows(
      "text:Allow it from the Yuki app on a computer; here you can only refuse",
    ),
  ).toBe(true);
  expect(app.count("label:Don't allow")).toBe(1);
}

for (const [place, scenario, options] of [
  ["a phone's sheet", "sheet", { width: 390 }],
  ["the phone layout's card", "card", { width: 390 }],
  ["the web build's card", "card", { platform: "web" }],
] as const) {
  test(`${place} shows the request and only Don't allow, which is sent without a code`, async () => {
    const app = await openAt(scenario, options);
    await app.waitFor("id:question-q-cu");
    expectRefuseOnly(app);
    await app.press("label:Don't allow");
    await app.waitUntil(() => sentOf(app) !== "");
    expectSent(app, `{"kind":"selection","selections":["${refuse}"]}`);
    app.dispose();
  });
}

test("a conversation carries the card under the reply that asked", async () => {
  const app = await openAt("reply", { panelClosed: true });
  await app.waitFor("id:conversation-messages >> id:question-q-cu");
  expectFacts(app);
  expect(app.shows("text:4821")).toBe(true);
  await allow(app, "Always allow");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${always}"],"proof":"4821"}`,
  );
  app.dispose();
});

test("the chat's open panel draws the card where it lists what waits", async () => {
  const app = await openAt("panel");
  await app.waitFor("id:panel-waiting >> id:question-q-cu");
  expectFacts(app);
  await allow(app, "Allow this turn");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  app.dispose();
});

test("the strip above the transcript names the app, not the host's sentence", async () => {
  const app = await openAt("strip", { panelClosed: true });
  await app.waitFor("label:Jump to question");
  expect(app.shows("text:Ada wants to operate “Notes”: waiting for you")).toBe(
    true,
  );
  expectNoHostSentence(app);
  // It goes to the card, which allows with the code.
  await app.press("label:Jump to question");
  await app.waitFor("id:question-q-cu");
  await allow(app, "Allow this turn");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  app.dispose();
});

test("a task's page docks the card under its chat", async () => {
  const app = await openAt("docked");
  await app.waitFor("id:conversation-questions >> id:question-q-cu");
  expectFacts(app);
  expect(app.shows("text:4821")).toBe(true);
  const card = app.layout("id:question-q-cu");
  const composer = app.layout("id:conversation-composer");
  expect(card).not.toBeNull();
  expect(composer).not.toBeNull();
  // Docked between the chat and the composer, inside the window.
  expect(card?.y ?? -1).toBeGreaterThan(0);
  expect((card?.y ?? 0) + (card?.height ?? 900)).toBeLessThanOrEqual(
    composer?.y ?? 0,
  );
  await allow(app, "Allow this turn");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  app.dispose();
});

/** What the Leader's 「待我处理」 says of a request: the app and the action, not the host's sentence. */
function expectNamedInNeedsYou(app: App): void {
  expect(app.shows("id:needs-hero-title >> text:Asks to operate “Notes”")).toBe(
    true,
  );
  expect(
    app.shows("id:needs-hero-preview >> text:Click · com.apple.Notes"),
  ).toBe(true);
  expect(app.count("text:4821")).toBe(0);
  expectNoHostSentence(app);
}

test("the Leader's 「待我处理」 names the app, and its button opens the card with the code", async () => {
  const app = await openLeader("leader", { width: 1280 });
  await app.waitFor("id:needs-hero-card");
  expectNamedInNeedsYou(app);
  await app.press("id:needs-hero-answer");
  await app.waitFor("role:dialog >> id:question-q-cu");
  expectFacts(app);
  expect(app.shows("text:4821")).toBe(true);
  await allow(app, "Allow this turn");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  // Answered, the request leaves the list.
  await app.waitUntil(() => !app.shows("id:question-q-cu"));
  app.dispose();
});

test("the Leader's 「待我处理」 on a phone opens the sheet, which only refuses", async () => {
  const app = await openLeader("leader", { width: 390 });
  await app.waitFor("id:needs-hero-card");
  expectNamedInNeedsYou(app);
  await app.press("id:needs-hero-answer");
  await app.waitFor("id:question-q-cu");
  expectRefuseOnly(app);
  await app.press("label:Don't allow");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(app, `{"kind":"selection","selections":["${refuse}"]}`);
  app.dispose();
});

test("the Leader's reading drawer carries the card and its code", async () => {
  const app = await openLeader("drawer", { width: 1280 });
  await app.waitFor("role:dialog >> id:question-q-cu");
  expect(app.shows("text:Asks to operate “Notes”")).toBe(true);
  expectFacts(app);
  expect(app.shows("text:4821")).toBe(true);
  await allow(app, "Allow this turn");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(
    app,
    `{"kind":"selection","selections":["${once}"],"proof":"4821"}`,
  );
  await app.waitFor("text:Drawer: resolved");
  app.dispose();
});

test("the Leader's drawer on a phone is a sheet that only refuses", async () => {
  const app = await openLeader("drawer", { width: 390 });
  await app.waitFor("id:question-q-cu");
  expectRefuseOnly(app);
  await app.press("label:Don't allow");
  await app.waitUntil(() => sentOf(app) !== "");
  expectSent(app, `{"kind":"selection","selections":["${refuse}"]}`);
  await app.waitFor("text:Drawer: resolved");
  app.dispose();
});
