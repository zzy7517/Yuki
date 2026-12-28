import { type App, expect, open } from "nsh/test";
import { manualClock, test } from "./async-test";

const openAt = async (scenario: string, width = 1440) =>
  open("./fixtures/task-workspace.tsx", {
    width,
    height: 900,
    platform: "web",
    locale: "en-US",
    storage: { scenario },
    ...(scenario === "git-poll"
      ? { clock: { time: Date.UTC(2026, 11, 26) } }
      : {}),
  });

const requests = (app: App) =>
  app.texts().find((line) => line.startsWith("Sent:")) ?? "";
const primary = "id:composer-git-action";
const menu = "id:composer-git-bar >> label:PR actions";
const changes = "id:composer-git-changes";
const pr = "id:composer-pr-badge";
const links = "id:composer-pr-links";

test("composer shares the selected checkout with the dock and reopens Changes", async () => {
  const app = await openAt("git-create");
  await app.waitFor(primary);
  expect(app.shows(`${changes} >> text:+127`)).toBe(true);
  expect(app.shows(`${changes} >> text:−76`)).toBe(true);
  expect(app.shows("id:composer-git-bar >> text:Portal")).toBe(false);
  expect(requests(app).split("taskWorkspace.status").length).toBe(2);
  expect(requests(app).split("taskWorkspace.delivery").length).toBe(2);
  expect(requests(app)).not.toContain("pullRequest");
  await app.press("label:Finish step");
  await app.waitUntil(
    () => requests(app).split("taskWorkspace.status").length === 3,
  );
  expect(requests(app).split("taskWorkspace.delivery").length).toBe(2);
  await app.press("id:composer-git-branch");
  await app.waitUntil(() => app.clipboard() === "yuki/task-2");
  await app.press("id:task-workspace-toggle");
  await app.waitUntil(() => !app.shows("id:workspace-panel"));
  await app.press(changes);
  await app.waitFor("label:src/login.ts");
});

test("a new HEAD on the same branch invalidates the open confirmation", async () => {
  const app = await openAt("git-head");
  await app.waitFor(primary);
  await app.press(primary);
  await app.waitFor("role:dialog >> label:Create PR");
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitUntil(
    () => requests(app).split("taskWorkspace.status").length >= 3,
  );
  await app.waitUntil(() => !app.shows("role:dialog"));
  await app.waitFor(primary);
  expect(requests(app)).not.toContain("requestDelivery");
});

test("a new HEAD keeps the task PR URL being entered", async () => {
  const app = await openAt("git-head");
  await app.waitFor(primary);
  await app.press(links);
  await app.type("label:PR URL", "https://github.com/acme/widget/pull/27");
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitUntil(
    () => requests(app).split("taskWorkspace.delivery").length >= 3,
  );
  expect(app.shows("label:PR URL")).toBe(true);
  await app.press("role:button[Link PR]");
  await app.waitFor("text:github.com/acme/widget#27");
  expect(requests(app)).not.toContain("requestDelivery");
});

test("draft creation confirms all unignored changes and sends the inspected token", async () => {
  const app = await openAt("git-dirty");
  await app.waitFor(menu);
  await app.press(menu);
  await app.press("role:menuitem[Create draft PR]");
  await app.waitFor("label:Review changes first");
  expect(requests(app)).not.toContain("requestDelivery");
  await app.press("role:button[Create draft PR]");
  await app.waitFor("label:Pause delivery");
  expect(requests(app)).toContain('"action":"draft"');
  expect(requests(app)).toContain('"token":"scope"');
  expect(requests(app)).toContain('"branch":"yuki/task-2"');
});

test("auto-delivery starts without repair or merge grants and can be paused", async () => {
  const app = await openAt("git-create");
  await app.waitFor(menu);
  await app.press(menu);
  await app.press("role:menuitem[Auto-delivery…]");
  await app.waitFor("label:Review changes first");
  await app.press("label:Create PR and track");
  await app.waitFor("label:Pause delivery");
  expect(requests(app)).toContain('"fixCi":false');
  expect(requests(app)).toContain('"resolveConflicts":false');
  expect(requests(app)).toContain('"merge":false');
  expect(requests(app)).not.toContain("mergeMethod");
  await app.press(primary);
  await app.waitUntil(() => requests(app).includes('"action":"pause"'));
  expect(requests(app)).toContain('"token":"tracking"');
});

test("existing PR opens Checks and supports independent, explicit delivery options", async () => {
  const app = await openAt("git-pr");
  await app.waitFor(pr);
  expect(app.shows(links)).toBe(false);
  await app.press(pr);
  await app.waitFor("id:workspace-checks-alert");
  expect(requests(app).split("pullRequestDetails").length).toBe(2);
  await app.press(menu);
  await app.press("role:menuitem[Auto-delivery…]");
  expect(
    app.texts().some((line) => line.includes("notifies the current agent")),
  ).toBe(true);
  await app.press("label:Fix failed CI checks and push");
  await app.press("label:Merge when approved");
  await app.press("text:Rebase");
  await app.press("label:Start tracking");
  await app.waitFor("label:Pause delivery");
  expect(app.texts()).toContain("Notifying agent…");
  expect(requests(app)).toContain('"fixCi":true');
  expect(requests(app)).toContain('"resolveConflicts":false');
  expect(requests(app)).toContain('"merge":true');
  expect(requests(app)).toContain('"mergeMethod":"rebase"');
});

test("task PR links deduplicate the current branch and never change delivery", async () => {
  const app = await openAt("git-links");
  await app.waitFor(pr);
  expect(app.shows(`${links} >> text:+2`)).toBe(true);
  expect(requests(app)).not.toContain("/service/");
  await app.press(links);
  await app.waitFor("text:Merged · API update");
  await app.waitFor("text:Couldn’t load PR details");
  expect(requests(app)).not.toContain("/portal/");
  await app.press("label:Copy link · gitlab.com/team/tools#7");
  await app.waitUntil(
    () =>
      app.clipboard() === "https://gitlab.com/team/tools/-/merge_requests/7",
  );
  await app.press("label:Unlink PR · github.com/acme/portal#383");
  await app.waitFor("label:Link PR · github.com/acme/portal#383");
  await app.press("label:Link PR · github.com/acme/portal#383");
  await app.waitFor("label:Unlink PR · github.com/acme/portal#383");
  expect(app.openedUrls()).toEqual([]);
  await app.press("text:github.com/acme/service#383");
  expect(app.openedUrls()).toEqual([
    "https://github.com/acme/service/pull/383",
  ]);
  await app.type("label:PR URL", "https://github.com/acme/library/pull/11");
  await app.press("role:button[Link PR]");
  await app.waitFor("text:github.com/acme/library#11");
  await app.press("label:Unlink PR · github.com/acme/library#11");
  await app.waitUntil(() => requests(app).includes("Late PR reply"));
  expect(app.shows("text:github.com/acme/library#11")).toBe(false);
  await app.type("label:PR URL", "oops");
  await app.press("role:button[Link PR]");
  await app.waitFor("text:Enter a PR or MR URL");
  await app.keyboard.press("escape");
  await app.press("label:Finish step");
  await app.waitUntil(() => !app.shows(links));
  expect(app.shows(pr)).toBe(true);
  expect(requests(app)).not.toContain("requestDelivery");
});

test("finished tasks keep linked PRs available without editing on a phone", async () => {
  const app = await openAt("git-links-done", 390);
  await app.waitFor(links);
  await app.press(links);
  await app.waitFor("text:gitlab.com/team/tools#7");
  expect(app.shows("label:PR URL")).toBe(false);
  expect(app.shows("label:Unlink PR · gitlab.com/team/tools#7")).toBe(false);
  await app.press("text:gitlab.com/team/tools#7");
  expect(app.openedUrls()).toEqual([
    "https://gitlab.com/team/tools/-/merge_requests/7",
  ]);
});

test("saved PRs remain available when the checkout cannot be read", async () => {
  const app = await openAt("git-links-offline", 390);
  await app.waitFor(links);
  await app.press(links);
  await app.waitFor("text:gitlab.com/team/tools#7");
  expect(app.shows("id:composer-git-bar")).toBe(false);
  expect(requests(app)).not.toContain("taskWorkspace.delivery");
});

test("no write controls without request capability and incomplete stats show files", async () => {
  const app = await openAt("git-read");
  await app.waitFor(`${changes} >> text:5 files`);
  await app.waitUntil(() => requests(app).includes("taskWorkspace.delivery"));
  expect(app.shows(primary)).toBe(false);
  expect(app.shows(menu)).toBe(false);
});

test("phone uses the menu and confirms the destination for a clean push without a tree walk", async () => {
  const app = await openAt("git-push", 390);
  await app.waitFor(menu);
  expect(app.shows(primary)).toBe(false);
  expect(requests(app)).not.toContain("taskWorkspace.tree");
  expect(app.layout("id:composer-git-branch")?.clipped).toBe(false);
  expect(app.layout(changes)?.clipped).toBe(false);
  await app.press(menu);
  await app.press("role:menuitem[Push commits]");
  await app.waitFor("text:github.com/acme/portal");
  expect(app.texts()).toContain("yuki/task-2 → main");
  expect(app.texts()).toContain("/w/task-2");
  expect(app.shows("label:Review changes first")).toBe(false);
  expect(requests(app)).not.toContain("requestDelivery");
  await app.press("role:dialog >> label:Push commits");
  await app.waitUntil(() => requests(app).includes('"action":"push"'));
});

test("ordinary chats read uncommitted counts and PR even with delivery capabilities", async () => {
  const app = await openAt("group-git");
  await app.waitFor(pr);
  expect(app.shows(`${changes} >> text:+7`)).toBe(true);
  expect(app.shows(`${changes} >> text:Uncommitted`)).toBe(true);
  expect(app.layout(changes)?.clipped).toBe(false);
  expect(requests(app)).not.toContain("taskWorkspace.delivery");
  expect(app.shows(primary)).toBe(false);
});

test("slow PR lookup for a previous directory cannot change the active checkout", async () => {
  const app = await openAt("git-switch");
  await app.waitUntil(() =>
    requests(app).includes("taskWorkspace.delivery web"),
  );
  await app.waitFor("id:composer-git-branch >> text:web");
  expect(app.shows(primary)).toBe(false);
  await app.press("label:Working directories");
  await app.press("text:api");
  await app.waitUntil(
    () => requests(app).split("taskWorkspace.status api").length === 3,
  );
  expect(app.shows("id:composer-git-branch >> text:web")).toBe(false);
  await app.press("label:Finish step");
  await app.waitFor("id:composer-git-branch >> text:api");
  await app.waitFor(primary);
  await app.press("label:Finish PR");
  await app.press(primary);
  await app.press("role:dialog >> label:Create PR");
  await app.waitUntil(() =>
    requests(app).includes("taskWorkspace.requestDelivery api"),
  );
  expect(requests(app)).toContain('"branch":"api"');
  expect(requests(app)).not.toContain("taskWorkspace.requestDelivery web");
});

test("an ineligible checkout reuses the ordinary PR badge and never offers writes", async () => {
  const app = await openAt("git-no-target");
  await app.waitFor(pr);
  expect(app.shows(primary)).toBe(false);
  expect(app.shows(menu)).toBe(false);
  expect(requests(app).split("taskWorkspace.pullRequest").length).toBe(2);
  await app.press(changes);
  await app.waitFor("id:workspace-pr-link");
  expect(requests(app).split("taskWorkspace.pullRequest").length).toBe(2);
});

test("a late poll cannot restart the UI or its timer after a pause", async () => {
  const app = await openAt("git-poll");
  const clock = manualClock(app);
  const reads = (): number =>
    requests(app).split("taskWorkspace.delivery").length - 1;
  await app.waitFor(changes);
  await clock.fastForward(250);
  await app.waitFor(menu);
  await app.press(menu);
  await app.press("role:menuitem[Auto-delivery…]");
  await app.press("label:Create PR and track");
  await app.waitFor("label:Pause delivery");
  await app.setLifecycle("background");
  await clock.fastForward(31_000);
  expect(reads()).toBe(1);
  await app.setLifecycle("active");
  await clock.fastForward(31_000);
  await app.waitUntil(() => reads() === 2);
  await app.press(primary);
  await app.waitUntil(() => requests(app).includes('"action":"pause"'));
  await clock.fastForward(250);
  await app.waitFor("label:Create PR");
  await app.press("label:Finish PR");
  await clock.fastForward(31_000);
  expect(reads()).toBe(3);
  expect(app.shows("label:Pause delivery")).toBe(false);
  expect(app.shows("label:Create PR")).toBe(true);
});
