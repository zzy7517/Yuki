import { expect, open, test as registerTest } from "nsh/test";

// nsh awaits async test bodies although its generated signature declares a void callback.
const test: (name: string, body: () => Promise<void>) => void = registerTest;

const openAt = async (scenario: string, width = 1440) =>
  open("./fixtures/task-workspace.tsx", {
    width,
    height: 900,
    locale: "en-US",
    colorScheme: "dark",
    platform: "web",
    storage: { scenario },
    clock: { time: Date.parse("2026-12-26T08:51:12Z") },
  });

const tab = "id:workspace-tab-checks";
const url = "https://github.com/acme/portal/pull/383";
const file = "apps/host/test/project-leader-migration.test.ts";
const requests = (app: Awaited<ReturnType<typeof openAt>>) =>
  app.texts().find((line) => line.startsWith("Sent:")) ?? "";

test("checks are capability-gated and independent of the lightweight branch badge", async () => {
  const legacy = await openAt("pr-open");
  await legacy.waitFor("label:Changes");
  expect(legacy.shows(tab)).toBe(false);
  legacy.dispose();
  const app = await openAt("pr-checks");
  await app.waitFor(tab);
  await app.press("label:Changes");
  await app.waitUntil(() =>
    requests(app).includes("taskWorkspace.pullRequest"),
  );
  expect(requests(app)).not.toContain("pullRequestDetails");
  await app.press(tab);
  await app.waitFor("id:workspace-checks-alert");
  expect(requests(app).split("pullRequestDetails").length).toBe(2);
  const texts = app.texts();
  expect(texts).toContain("3 checks failed");
  expect(texts).toContain("7 passed");
  expect(texts).toContain(file);
  expect(texts).toContain("2 commits behind main · 31093eb");
  expect(texts.indexOf("pnpm run check")).toBeLessThan(
    texts.indexOf("Static checks"),
  );
  expect(texts).toContain("2m 13s · 3m ago");
  expect(app.layout("label:Fix")?.clipped).toBe(false);
  await app.press("label:Host & package tests (2/4)");
  await app.press("text:PR #383");
  expect(app.openedUrls()).toEqual([
    "https://github.com/acme/portal/actions/runs/1",
    url,
  ]);
  await app.press("text:7 passed");
  expect(app.shows("text:Static checks")).toBe(false);
  await app.press("label:Comments");
  expect(app.shows("text:Check the migration first.")).toBe(false);
  await app.press("label:Comments");
  await app.press("text:Check the migration first.");
  expect(app.openedUrls().at(-1)).toBe(`${url}#issuecomment-12`);
  await app.press("label:View all comments and inline reviews");
  expect(app.openedUrls().at(-1)).toBe(url);
  await app.press("label:Fix");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("Inspect the latest failed checks"),
  );
  expect(requests(app)).not.toContain("conversations.send");
  await app.press("label:Files");
  expect(app.shows("id:workspace-checks-alert")).toBe(true);
});

test("the active review polls only while the Checks tab is visible", async () => {
  const app = await openAt("pr-checks-readonly");
  await app.waitFor(tab);
  await app.press(tab);
  await app.waitFor("id:workspace-checks-alert");
  expect(app.shows("label:Fix")).toBe(false);
  expect(app.shows("label:Resolve")).toBe(false);
  await app.clock?.fastForward(61_000);
  await app.waitFor("text:Couldn’t refresh. Showing previous results.");
  await app.press("label:Files");
  await app.clock?.fastForward(61_000);
  expect(requests(app).split("pullRequestDetails").length).toBe(3);
});

test("a failed refresh retains the last result and a fresh one clears both blockers", async () => {
  const app = await openAt("pr-checks");
  await app.waitFor(tab);
  await app.press(tab);
  await app.waitFor("id:workspace-checks-alert");
  await app.press("label:Refresh PR");
  await app.waitFor("text:Couldn’t refresh. Showing previous results.");
  expect(app.texts()).toContain(file);
  expect(app.shows("label:Fix")).toBe(false);
  await app.press("label:Refresh PR");
  await app.waitFor("text:Ready to merge");
  expect(app.shows("id:workspace-checks-alert")).toBe(false);
  expect(app.texts()).not.toContain(file);
  expect(requests(app).split("taskWorkspace.status").length).toBe(2);
  await app.press("label:Review and merge in browser");
  expect(app.openedUrls()).toEqual([url]);
});

test("a branch switch discards the old PR and looks up only the new branch", async () => {
  const app = await openAt("pr-checks-switch");
  await app.waitFor(tab);
  await app.press(tab);
  await app.waitFor("id:workspace-checks-alert");
  await app.clock?.fastForward(61_000);
  await app.waitFor("text:No PR found for other");
  expect(app.texts()).not.toContain(file);
  expect(app.shows("id:workspace-checks-alert")).toBe(false);
  expect(requests(app).split("pullRequestDetails").length).toBe(4);
});

test("a late reply from the previous visit cannot replace the current review", async () => {
  const app = await openAt("pr-checks-slow");
  await app.waitFor(tab);
  await app.press(tab);
  await app.waitUntil(() => requests(app).includes("pullRequestDetails"));
  await app.press("label:Files");
  await app.press(tab);
  await app.waitFor("text:Couldn’t load PR details");
  await app.press("label:Retry");
  await app.waitFor("text:Ready to merge");
  await app.press("label:Finish PR");
  expect(app.texts()).toContain("Ready to merge");
  expect(app.shows("id:workspace-checks-alert")).toBe(false);
});

test("an empty branch offers refresh, with no PR creation or repair action", async () => {
  const app = await openAt("pr-checks-empty");
  await app.waitFor(tab);
  await app.press(tab);
  await app.waitFor("text:No PR found for yuki/task-2");
  expect(app.shows("label:Refresh PR")).toBe(true);
  expect(app.shows("label:Fix")).toBe(false);
  expect(app.shows("label:Create PR")).toBe(false);
});

test("on phones resolving switches back to the draft, without sending it", async () => {
  const app = await openAt("pr-checks", 390);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor(tab);
  await app.press(tab);
  await app.waitFor("label:Resolve");
  await app.press("label:Resolve");
  await app.waitUntil(() => !app.shows("id:workspace-panel"));
  expect(app.texts().join(" ")).toContain(file);
  expect(requests(app)).not.toContain("conversations.send");
});
