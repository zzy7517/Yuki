import { type App, expect, open } from "nsh/test";
import { test } from "./async-test";

function requireLayout(
  app: App,
  selector: string,
): { x: number; y: number; width: number; height: number } {
  const box = app.layout(selector);
  expect(box).not.toBeNull();
  return box ?? { x: -1, y: -1, width: -1, height: -1 };
}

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

for (const [name, width, height, urlScheme] of places) {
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
}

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

test("a short task question keeps a compact height without extra blank space", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("id:question-q-task");
  const card = requireLayout(app, "id:question-q-task");
  const composer = requireLayout(app, "id:conversation-composer");
  expect(card.height).toBeGreaterThan(60);
  expect(card.height).toBeLessThan(200);
  expect(composer.y + composer.height).toBeLessThanOrEqual(900);
});

for (const [label, width, height] of [
  ["desktop", 1440, 900],
  ["short desktop", 1280, 540],
  ["tablet", 1024, 768],
  ["phone", 390, 844],
] as const) {
  test(`a long markdown task question stays bounded, scrolls its body, and keeps all options visible (${label})`, async () => {
    const app = await open(fixture, {
      width,
      height,
      locale: "en-US",
      platform: "web",
      urlScheme: "yuki://fixture/long-context",
    });
    await app.waitFor("id:question-q-task");
    await app.waitFor("id:question-body-q-task");
    await app.waitFor("id:question-actions-q-task");

    const messages = requireLayout(app, "id:conversation-messages");
    const strip = requireLayout(app, "id:conversation-questions");
    const card = requireLayout(app, "id:question-q-task");
    const body = requireLayout(app, "id:question-body-q-task");
    const actions = requireLayout(app, "id:question-actions-q-task");
    const composer = requireLayout(app, "id:conversation-composer");

    // Chat stream above the strip is never crushed to zero.
    expect(messages.height).toBeGreaterThanOrEqual(60);
    // Strip, card, options bar and composer all remain inside the viewport.
    expect(strip.height).toBeLessThanOrEqual(height * 0.6);
    expect(strip.y + strip.height).toBeLessThanOrEqual(height);
    expect(card.y + card.height).toBeLessThanOrEqual(height);
    expect(actions.y + actions.height).toBeLessThanOrEqual(height);
    expect(composer.y + composer.height).toBeLessThanOrEqual(height);
    expect(body.height).toBeGreaterThan(20);

    // Every option button and "No answer" fits both vertically and horizontally.
    for (const choice of [
      "Ship recommended master-detail layout with drawer editor and grouped SKUs",
      "Use top secondary tab pills instead of a left sidebar",
      "Keep standalone full-page SKU rule editor with top back bar and retained state",
      "I have other adjustments (describe in reply)",
      "No answer",
    ]) {
      const box = requireLayout(app, `label:${choice}`);
      expect(box.y).toBeGreaterThanOrEqual(actions.y - 1);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      expect(box.x).toBeGreaterThanOrEqual(card.x);
      expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width + 1);
    }

    // Context renders as compact Markdown rather than raw ### / ** markers.
    const rendered = app.texts().join("\n");
    expect(rendered).toContain("Current Root Causes");
    expect(rendered).not.toContain("### Current Root Causes");
    expect(rendered).not.toContain("**Missing back action**");

    // Scrolling the body reveals the end of the long context while header & options stay pinned.
    const marker =
      "text:FINAL_CONTEXT_MARKER: confirm rollout scope before editing.";
    const markerBefore = requireLayout(app, marker);
    expect(markerBefore.y).toBeGreaterThan(body.y + body.height);
    await app.scroll("id:question-body-q-task", 4000);
    await app.waitUntil(() => {
      const box = app.layout(marker);
      return box !== null && box.y + box.height <= body.y + body.height + 1;
    });
    const actionsAfter = requireLayout(app, "id:question-actions-q-task");
    expect(Math.abs(actionsAfter.y - actions.y)).toBeLessThanOrEqual(1);

    // Selecting an option still submits and dismisses the card cleanly.
    await app.press(
      "label:Use top secondary tab pills instead of a left sidebar",
    );
    await app.waitUntil(() =>
      app
        .texts()
        .some((text) =>
          text.includes(
            '"Use top secondary tab pills instead of a left sidebar"',
          ),
        ),
    );
    await app.waitUntil(() => !app.shows("id:question-q-task"));
  });
}

test("a long freeform task question keeps custom reply input and submit controls visible on a short viewport", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 540,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/long-freeform",
  });
  await app.waitFor("id:question-q-task");
  const input = "id:question-actions-q-task >> label:Your answer";
  const send = "id:question-actions-q-task >> label:Send";
  const skip = "id:question-actions-q-task >> label:No answer";
  const inputBox = requireLayout(app, input);
  const sendBox = requireLayout(app, send);
  const skipBox = requireLayout(app, skip);
  const composerBox = requireLayout(app, "id:conversation-composer");
  for (const box of [inputBox, sendBox, skipBox, composerBox]) {
    expect(box.y + box.height).toBeLessThanOrEqual(540);
  }
  await app.type(input, "Proceed with drawer editor");
  await app.press(send);
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes('"Proceed with drawer editor"')),
  );
});
