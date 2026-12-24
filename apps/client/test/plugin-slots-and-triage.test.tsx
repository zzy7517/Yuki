import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/plugin-slots-and-triage.tsx";

test("renders PluginActionSlot when enabled, opens read-only Triage report modal, and supports ReviewFindingCard + decoupled TaskTriageBadges", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/enabled",
  });

  await app.waitFor("id:plugin-slot-task.review_banner");
  expect(app.shows("id:plugin-action-yuki.code-review:run")).toBe(true);
  expect(app.shows("id:plugin-action-yuki.triage:run")).toBe(true);

  const texts = app.texts();
  expect(texts).toContain("Pinned");
  expect(texts).toContain("Blocks 2");
  expect(texts).toContain("Review");
  expect(texts).toContain("Avoid explicit any");

  // Invoke triage action and verify read-only report modal renders candidates
  await app.press("label:Triage scan");
  await app.waitFor("id:plugin-report-modal");
  expect(app.shows("id:plugin-triage-report")).toBe(true);
  expect(app.texts()).toContain(
    "Read-only analysis. No files, tasks, or worktrees were modified.",
  );
  expect(app.texts()).toContain("#12 Duplicate refactor");

  await app.press("id:plugin-report-modal >> label:Close");
  await app.waitUntil(() => !app.shows("id:plugin-report-modal"));

  // Dismiss review finding card cleanly
  await app.press("label:Dismiss");
  await app.waitUntil(() => !app.shows("id:review-finding-card-f-1"));
  app.dispose();
});

test("degrades silently to zero plugin UI on legacy hosts without plugins.invokeAction or when plugins are disabled", async () => {
  const legacy = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 800,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/legacy",
  });
  await legacy.waitFor("id:review-finding-card-f-1");
  expect(legacy.shows("id:plugin-slot-task.review_banner")).toBe(false);
  expect(legacy.shows("id:plugin-slot-inbox.toolbar")).toBe(false);
  expect(legacy.texts()).toContain("已置顶");
  expect(legacy.texts()).toContain("阻塞 2 项下游");
  expect(legacy.texts()).toContain("待验收");
  legacy.dispose();

  const disabled = await open(fixture, {
    platform: "linux",
    width: 390,
    height: 844,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/disabled",
  });
  await disabled.waitFor("id:review-finding-card-f-1");
  expect(disabled.shows("id:plugin-slot-task.review_banner")).toBe(false);
  expect(disabled.shows("id:plugin-slot-inbox.toolbar")).toBe(false);
  disabled.dispose();
});
