import { expectPresent } from "../../../test/expect-present";
import { test } from "./async-test";
import { storedJson } from "./fixture-values";
import { expect, open, type App } from "nsh/test";

const fixture = "./fixtures/task-follow-up.tsx";
const report = "Ready. No configuration is needed.";
function check(app: App, end: number) {
  const texts = [
    report,
    "Did you test?",
    "Yes.",
    "What changed?",
    "Only tests.",
    "Report again.",
    "Updated.",
  ];
  let y = -Infinity;
  for (const text of texts.slice(0, end - 1)) {
    const target = `text:${text}`;
    expect(app.count(target)).toBe(1);
    const box = expectPresent(app.layout(target));
    expect(box.y).toBeGreaterThan(y);
    y = box.y;
  }
  expect(app.count("id:reply-answer")).toBe(Math.floor(end / 2));
  expect(app.count("text:Closing.")).toBe(end === 8 ? 2 : 1);
}

for (const mode of ["light", "dark"] as const) {
  for (const width of [1200, 390]) {
    test(`task follow-ups preserve the original report across a shrinking page (${mode}, ${width})`, async () => {
      const options = {
        width,
        height: 1450,
        colorScheme: mode,
      };
      const app = await open(fixture, options);
      await app.waitFor(`text:${report}`);
      await app.press("label:Ask");
      await app.waitFor("text:Did you test?");
      check(app, 3);
      await app.press("label:Finish");
      await app.waitFor("text:Yes.");
      check(app, 4);
      await app.press("label:Next");
      await app.waitFor("text:Only tests.");
      check(app, 6);
      await app.press("label:Report");
      await app.waitFor("text:Updated.");
      check(app, 8);
      await app.press("label:Switch");
      expect(app.shows(`text:${report}`)).toBe(false);
      await app.press("label:Switch");
      await app.waitFor(`text:${report}`);
      check(app, 8);
    });
  }
}

test("a task reply loaded from history can be read at the bottom of the chat", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 1450,
    urlScheme: "yuki://fixture/reopen-unread",
  });
  await app.waitFor("text:Only tests.");
  await app.waitUntil(() => Boolean(app.storage().read));
  expect(storedJson(app, "read")).toEqual({
    conversationId: "execution",
    seq: 6,
  });
});

test("reopening a task restores reports from multiple history pages and the offline cache", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 1450,
    urlScheme: "yuki://fixture/reopen",
  });
  await app.waitFor("text:Updated.");
  await app.waitFor(`text:${report}`);
  check(app, 8);
  await app.press("label:Save");
  await app.waitFor("label:Saved");
  const cached = await open(fixture, {
    width: 1200,
    height: 1450,
    urlScheme: "yuki://fixture/offline",
    storage: app.storage(),
  });
  await cached.waitFor(`text:${report}`);
  check(cached, 8);
});

for (const scenario of ["deferred", "deferred-stale"]) {
  test(`task process details load only on expansion and stay scoped to the reply revision (${scenario})`, async () => {
    const app = await open(fixture, {
      width: 1200,
      height: 1000,
      urlScheme: `yuki://fixture/${scenario}`,
    });
    await app.waitFor(`text:${report}`);
    expect(app.shows("text:Process requests: 0")).toBe(true);
    await app.press("label:What this turn did");
    await app.waitFor("text:Process requests: 1");
    if (scenario === "deferred-stale") {
      await app.waitFor("label:Retry");
      expect(app.shows("id:step-check")).toBe(false);
      await app.press("label:Retry");
    }
    await app.waitFor("id:step-check");
    await app.press("label:inspect");
    await app.waitFor("text:Configuration verified.");
    expect(app.count(`text:${report}`)).toBe(1);
    expect(app.count("text:Closing.")).toBe(1);
    await app.press("label:What this turn did");
    await app.press("label:What this turn did");
    expect(
      app.shows(`text:Process requests: ${scenario === "deferred" ? 1 : 2}`),
    ).toBe(true);
    await app.press("label:Ask");
    await app.press("label:Finish");
    await app.waitFor("text:Yes.");
    check(app, 4);
    await app.press("label:Save");
    await app.waitFor("label:Saved");
    expect(
      JSON.stringify(app.storage()).includes("Configuration verified."),
    ).toBe(false);
  });
}

test("an idle task chat exposes its native subagent and its subsequent output", async () => {
  for (const width of [1200, 390]) {
    const app = await open(fixture, {
      width,
      height: 900,
      locale: "en-US",
      urlScheme: "yuki://fixture/subagents",
    });
    const label = width === 390 ? "Subagents · 1" : "Subagents · 1 · 1 running";
    await app.waitFor(`label:${label}`);
    await app.press(`label:${label}`);
    await app.waitFor("text:Check references");
    expect(app.texts()).toContain("Checking");
    await app.press("label:Finish");
    await app.waitFor("text:Reviewed 8 files");
    expect(app.texts()).toContain("Completed · Background · sonnet");
  }
});

for (const width of [1200, 390]) {
  for (const runtime of ["pi", "grok", "claude", "codex", "vibe"]) {
    test(`${runtime} notes stay in order inside the shared task log (${width})`, async () => {
      const app = await open(fixture, {
        width,
        height: 1300,
        urlScheme: `yuki://fixture/deferred-${runtime}-notes`,
      });
      await app.waitFor("text:" + report);
      expect(app.count("text:Checking the configuration.")).toBe(0);
      expect(app.count("text:The check ran.")).toBe(0);
      expect(app.count("label:What this turn did")).toBe(1);
      expect(app.shows("text:Process requests: 0")).toBe(true);
      expect(app.shows("text:Configuration verified.")).toBe(false);
      await app.press("text:inspect");
      await app.waitFor("text:Process requests: 1");
      expect(app.count("text:Checking the configuration.")).toBe(1);
      expect(app.count("text:The check ran.")).toBe(1);
      const prose = app.spanStyle("text:Checking the configuration.");
      expect([prose.fontSize, prose.lineHeight]).toEqual(
        width === 390 ? [15, 26] : [15, 24],
      );
      expect(
        expectPresent(app.layout("text:Checking the configuration.")).y,
      ).toBeLessThan(expectPresent(app.layout("text:The check ran.")).y);
      expect(app.shows("label:Note")).toBe(false);
      expect(app.shows("text:Private task detail.")).toBe(false);
    });
  }
}

test("a missing Pi answer explains the follow-up in Chinese", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 1050,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/pi-no-answer",
  });
  expect(
    app.texts().some((t) => t.includes("已追问一次，Pi 仍未给出最终答复")),
  ).toBe(true);
  expect(app.texts().some((t) => t.includes("Pi returned no answer"))).toBe(
    false,
  );
});

test("Grok keeps the final Markdown copyable after a short report, through streaming, settlement and reopening", async () => {
  const options = { width: 1200, height: 1300 };
  const app = await open(fixture, {
    ...options,
    urlScheme: "yuki://fixture/grok-answer",
  });
  const summary = "text:Prepared the prompts.";
  await app.waitFor(summary);
  expect(app.count(`id:reply-answer >> ${summary}`)).toBe(1);
  const checkAnswer = (view: App) => {
    expect(view.count("text:Checking references.")).toBe(0);
    expect(view.count(summary)).toBe(1);
    expect(view.texts().join(" ").split("Prepared the prompts.").length).toBe(
      2,
    );
    expect(view.count("id:reply-answer")).toBe(1);
    expect(view.count("text:Shared constraints")).toBe(1);
    expect(view.count("text:Check the result.")).toBe(1);
    expect(expectPresent(view.layout(summary)).y).toBeLessThan(
      expectPresent(view.layout("text:Shared constraints")).y,
    );
    expect(view.texts().join(" ")).not.toContain("Private tool result.");
    expect(view.texts().join(" ")).not.toContain("Internal briefing.");
  };
  await app.press("label:Stream");
  await app.waitFor("text:Check the result.");
  checkAnswer(app);
  expect(app.count("label:Stop")).toBe(1);
  await app.press("label:Settle");
  await app.waitFor("label:Copy");
  checkAnswer(app);
  await app.press("label:Copy code");
  expect(app.clipboard()).toBe("Keep existing records.");
  await app.press("label:Copy");
  expect(app.clipboard()).toBe(
    "## Shared constraints\n\n```text\nKeep existing records.\n```\n\nCheck the result.",
  );
  await app.press("label:Switch");
  await app.press("label:Switch");
  await app.waitFor(summary);
  checkAnswer(app);
  await app.press("label:Save");
  await app.waitFor("label:Saved");
  const cached = await open(fixture, {
    ...options,
    urlScheme: "yuki://fixture/offline",
    storage: app.storage(),
  });
  await cached.waitFor(summary);
  checkAnswer(cached);
});

test("task plugin commands work without permission to switch executors", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 1000,
    locale: "en-US",
    urlScheme: "yuki://fixture/plugin-review",
  });
  try {
    await app.waitFor("id:editor");
    await app.type("id:editor", "/review");
    expect(app.shows("label:/review")).toBe(true);
    await app.keyboard.press("enter");
    await app.waitUntil(() =>
      app.texts().some((line) => line.startsWith("plugins.runSlash ")),
    );
    const calls = app.texts().join("\n");
    expect(calls).toContain('"command":"/review"');
    expect(calls).toContain('"conversationId":"execution"');
    expect(calls).not.toContain("conversations.send ");
  } finally {
    app.dispose();
  }
});
