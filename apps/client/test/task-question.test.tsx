import { expect, open } from "nsh/test";
import { test } from "./async-test";

// A question a task's run asked is on no reply in the chat: the task is where it is answered, on
// its page at every size and in the chat's task panel.
const fixture = "./fixtures/task-question.tsx";

const places = [
  ["the parked task itself", 1440, 900, "yuki://fixture/parked"],
  ["the desktop page", 1440, 900, undefined],
  ["the tablet page", 1024, 768, undefined],
  ["the phone page", 390, 844, undefined],
  ["the chat's task panel", 1440, 900, "yuki://fixture/panel"],
] as const;

for (const [name, width, height, urlScheme] of places)
  test(`a task's question is answered on ${name}`, async () => {
    const app = await open(fixture, {
      width,
      height,
      locale: "en-US",
      platform: "web",
      urlScheme,
    });
    await app.waitFor("text:Which branch should I cut?");
    await app.press("label:release/0.9");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes('"release/0.9"')),
    );
    expect(app.texts().some((text) => text.includes('"id":"q-task"'))).toBe(
      true,
    );
    // Answered, the card goes.
    await app.waitUntil(() => !app.shows("text:Which branch should I cut?"));
  });

test("a native task question uses its reply only and answers the runtime", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/native",
  });
  await app.waitFor("id:ask-reply");
  expect(app.shows("id:question-ask:reply")).toBe(false);
  expect(
    app.texts().filter((t) => t === "Which branch should I cut?").length,
  ).toBe(1);
  await app.press("label:release/0.9");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes('"requestId":"call-1"')),
  );
  await app.waitUntil(() => !app.shows("id:ask-reply"));
});

test("a missing native answer capability leaves a readable reply without choices or shortcuts", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/no-answer-op",
  });
  await app.waitFor("text:Which branch should I cut?");
  expect(app.shows("label:release/0.9")).toBe(false);
  await app.keyboard.press("1");
  expect(app.shows("text:Which branch should I cut?")).toBe(true);
});

test("task input does not advertise or load unsupported slash commands", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("id:editor");
  await app.type("id:editor", "/clear");
  expect(app.texts().join(" ")).not.toContain("/clear and /new");
  expect(app.shows("text:Sent commands")).toBe(false);
});

test("a finished task retains its history and has no composer", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/readonly",
  });
  await app.waitFor("text:Created the branch.");
  expect(app.shows("id:conversation-composer")).toBe(false);
});

test("a restored draft does not take a waiting task question's keys", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    platform: "web",
    locale: "en-US",
    storage: {
      'yuki.composer.v2.["http://example.invalid","execution"]': JSON.stringify(
        {
          doc: {
            type: "doc",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "saved" }] },
            ],
          },
        },
      ),
    },
  });
  await app.waitFor("text:Which branch should I cut?");
  await app.waitFor("text:saved");
  await app.keyboard.press("x");
  expect(app.texts()).toContain("saved");
  expect(app.texts()).toContain("Nothing sent");
});
