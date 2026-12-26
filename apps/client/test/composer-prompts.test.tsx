import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/composer-prompts.tsx";
const input = "id:editor";

test("slash menu filters by 3-axis scope, shows exact incompatible reason, and expands draft without sending", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "en-US",
  });
  await app.waitFor(input);

  // Typing / lists compatible prompts and commands, while hiding incompatible ones.
  await app.type(input, "/");
  await app.waitFor("id:slash-prompt-bug-triage");
  expect(app.shows("id:slash-prompt-setsuna-check")).toBe(true);
  expect(app.shows("id:slash-prompt-other-proj")).toBe(false);
  expect(app.shows("id:slash-prompt-other-mach")).toBe(false);
  expect(app.shows("id:slash-prompt-codex-only")).toBe(false);

  // Exact incompatible /slug is surfaced disabled with specific mismatch reason.
  await app.clear(input);
  await app.type(input, "/other-proj");
  await app.waitFor("id:slash-prompt-other-proj");
  expect(app.texts()).toContain("Only for project Other");
  expect(app.accessibility("id:slash-prompt-other-proj")?.disabled).toBe(true);
  expect(app.value(input)).toBe("/other-proj");

  await app.clear(input);
  await app.type(input, "/other-mach");
  await app.waitFor("id:slash-prompt-other-mach");
  expect(app.texts()).toContain("Only for machine dev");
  expect(app.accessibility("id:slash-prompt-other-mach")?.disabled).toBe(true);

  await app.clear(input);
  await app.type(input, "/codex-only");
  await app.waitFor("id:slash-prompt-codex-only");
  expect(app.texts()).toContain("Only for Codex");
  expect(app.accessibility("id:slash-prompt-codex-only")?.disabled).toBe(true);

  // Selecting compatible prompt expands full body into draft without sending.
  await app.clear(input);
  await app.type(input, "/bug-tri");
  await app.waitFor("id:slash-prompt-bug-triage");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("Investigate root cause:"),
  );
  expect(app.texts()).toContain("SentCount: 0");

  // Deleting the shortcut after expansion leaves the draft intact.
  await app.press("label:Delete bug-triage");
  expect(app.value(input)).toContain("Investigate root cause:");

  // Native runtime command /compact is never hijacked by custom prompt with the same slug.
  await app.clear(input);
  await app.type(input, "/compact");
  await app.waitFor("label:/compact >> nth=0");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes('Sent: ["/compact"]')),
  );
  app.dispose();
});

test("Chinese 、 triggers prompt shortcuts and task composer expands prompts without calling conversations.commands", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/task",
  });
  await app.waitFor(input);

  await app.type(input, "、setsuna");
  await app.waitFor("id:slash-prompt-setsuna-check");
  expect(app.texts()).toContain("提示词");
  expect(app.texts()).toContain("CommandCalls: 0");

  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("Run Setsuna verification checklist."),
  );
  expect(app.texts()).toContain("SentCount: 0");

  // Exact incompatible slug shows Chinese reason.
  await app.clear(input);
  await app.type(input, "/other-proj");
  await app.waitFor("id:slash-prompt-other-proj");
  expect(app.texts()).toContain("仅适用于项目 Other");
  app.dispose();
});

test("legacy host without prompts ops does not surface custom prompts", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.waitFor(input);
  await app.type(input, "/bug-triage");
  await app.wait(100);
  expect(app.shows("id:slash-prompt-bug-triage")).toBe(false);
  app.dispose();
});
