import { expect, open, test, type App } from "nsh/test";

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
    const target = "text:" + text;
    expect(app.count(target)).toBe(1);
    const box = app.layout(target)!;
    expect(box.y).toBeGreaterThan(y);
    y = box.y;
  }
  expect(app.count("id:reply-answer")).toBe(Math.floor(end / 2));
  expect(app.shows("text:Closing.")).toBe(false);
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
      await app.waitFor("text:" + report);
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
      expect(app.shows("text:" + report)).toBe(false);
      await app.press("label:Switch");
      await app.waitFor("text:" + report);
      check(app, 8);
    });
  }
}
test("reopening a task restores reports from multiple history pages and the offline cache", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 1450,
    urlScheme: "yuki://fixture/reopen",
  });
  await app.waitFor("text:Updated.");
  await app.waitFor("text:" + report);
  check(app, 8);
  await app.press("label:Save");
  await app.waitFor("label:Saved");
  const cached = await open(fixture, {
    width: 1200,
    height: 1450,
    urlScheme: "yuki://fixture/offline",
    storage: app.storage(),
  });
  await cached.waitFor("text:" + report);
  check(cached, 8);
});

for (const scenario of ["deferred", "deferred-stale"]) {
  test(`task process details load only on expansion and stay scoped to the reply revision (${scenario})`, async () => {
    const app = await open(fixture, {
      width: 1200,
      height: 1000,
      urlScheme: "yuki://fixture/" + scenario,
    });
    await app.waitFor("text:" + report);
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
    expect(app.count("text:" + report)).toBe(1);
    expect(app.shows("text:Closing.")).toBe(false);
    await app.press("label:What this turn did");
    await app.press("label:What this turn did");
    expect(
      app.shows("text:Process requests: " + (scenario === "deferred" ? 1 : 2)),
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
    await app.waitFor("label:" + label);
    await app.press("label:" + label);
    await app.waitFor("text:Check references");
    expect(app.texts()).toContain("Checking");
    await app.press("label:Finish");
    await app.waitFor("text:Reviewed 8 files");
    expect(app.texts()).toContain("Completed · Background · sonnet");
  }
});

for (const width of [1200, 390]) {
  test(`Pi notes stay in order outside folded task details (${width})`, async () => {
    const app = await open(fixture, {
      width,
      height: 1300,
      urlScheme: "yuki://fixture/deferred-pi-notes",
    });
    await app.waitFor("text:" + report);
    expect(app.count("text:Checking the configuration.")).toBe(1);
    expect(app.count("text:The check ran.")).toBe(1);
    expect(app.layout("text:Checking the configuration.")!.y).toBeLessThan(
      app.layout("text:The check ran.")!.y,
    );
    expect(app.shows("label:Note")).toBe(false);
    expect(app.shows("text:Process requests: 0")).toBe(true);
    expect(app.shows("text:Private task detail.")).toBe(false);
    expect(app.shows("text:Configuration verified.")).toBe(false);
    await app.press("text:inspect");
    await app.waitFor("text:Process requests: 1");
    expect(app.count("text:Checking the configuration.")).toBe(1);
    expect(app.count("text:The check ran.")).toBe(1);
    expect(app.shows("text:Private task detail.")).toBe(false);
  });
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
