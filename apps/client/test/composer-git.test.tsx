import { type App, expect, open } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";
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
const review = "id:composer-git-review";

const complete = "id:composer-task-done";
const later = "id:composer-task-later";

for (const scenario of ["no-workspace", "git-plain", "git-offline"]) {
  test(`task status shortcuts work without a checkout (${scenario})`, async () => {
    const app = await openAt(scenario);
    await app.waitFor("id:conversation-composer");
    if (scenario !== "no-workspace") {
      await app.waitUntil(() => requests(app).includes("taskWorkspace.status"));
    }
    expect(app.shows(pr)).toBe(false);
    expect(app.shows(later)).toBe(true);
    await app.press(later);
    await app.waitUntil(() => requests(app).includes("status t2 later"));
    await app.press(complete);
    await app.waitUntil(() => requests(app).includes("status t2 done"));
  });
}

test("task status shortcuts sit before the PR and update only the current task", async () => {
  const app = await openAt("git-pr");
  await app.waitFor(pr);
  expect(app.shows(complete)).toBe(true);
  expect(app.shows(later)).toBe(true);
  const x = (id: string): number => expectPresent(app.layout(id)).x;
  expect(x("id:composer-git-branch")).toBeLessThan(x(complete));
  expect(x(complete)).toBeLessThan(x(later));
  expect(x(later)).toBeLessThan(x(pr));
  await app.press(later);
  await app.waitUntil(() => requests(app).includes("status t2 later"));
  expect(app.shows(later)).toBe(false);
  await app.press(complete);
  await app.waitUntil(() => requests(app).includes("status t2 done"));
  expect(app.shows(complete)).toBe(false);
  expect(app.shows("id:conversation-composer")).toBe(false);
  expect(requests(app)).not.toContain("requestDelivery");
});

test("task status shortcuts and the PR fit on a phone", async () => {
  const app = await openAt("git-review-links", 320);
  await app.waitFor(pr);
  for (const id of [
    "id:composer-git-branch",
    complete,
    later,
    pr,
    links,
    changes,
    review,
    menu,
  ]) {
    expect(app.shows(id)).toBe(true);
    const bounds = expectPresent(app.layout(id));
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
  }
});

test("task review opens the changes tab beside Create PR and runs a single read-only review", async () => {
  const app = await openAt("git-review");
  await app.waitFor(primary);
  expect(app.shows("id:composer-git-bar >> label:Review changes")).toBe(true);
  expect(requests(app)).not.toContain("plugins.invokeAction");
  await app.press(review);
  await app.waitFor("id:center-changes-view");
  await app.waitFor("text:Check login input before creating a session.");
  expect(requests(app).split("plugins.invokeAction").length).toBe(2);
  expect(requests(app)).toContain('"actionId":"yuki.code-review:run"');
  expect(requests(app)).toContain('"taskId":"t2"');
  expect(requests(app)).not.toContain("requestDelivery");
  expect(requests(app)).not.toContain("conversations.send");
  expect(app.shows("role:dialog")).toBe(false);
});

test("task review follows the guide, keeps every file, and resumes without running again", async () => {
  const app = await openAt("git-review");
  await app.waitFor(review);
  await app.press(review);
  await app.waitFor("text:Trace the validated user into login.");
  const login = "id:center-changes-jump-src/login.ts";
  const readme = "id:center-changes-jump-README.md";
  const x = (selector: string) => expectPresent(app.layout(selector)).x;
  expect(x(login)).toBeLessThan(x(readme));
  await app.press("id:review-read-src/login.ts");
  await app.waitFor("text:1/4 read");
  await app.waitFor("text:Check the access policy.");
  const reads = requests(app).split("taskWorkspace.diff src/login.ts").length;
  await app.press("id:center-tab-main");
  await app.waitFor("label:Continue review");
  await app.press(review);
  await app.waitFor("text:1/4 read");
  await app.waitFor("id:review-read-src/login.ts");
  expect(requests(app).split("taskWorkspace.diff src/login.ts").length).toBe(
    reads,
  );
  await app.press("id:workspace-review-guide >> label:Files");
  await app.waitUntil(() => x(readme) < x(login));
  expect(app.shows("text:Trace the validated user into login.")).toBe(false);
  await app.press("id:workspace-review-guide >> label:Guide");
  await app.waitFor("text:1/4 read");
  expect(requests(app).split("plugins.invokeAction").length).toBe(2);
});

test("task review places findings under the cited line and sends nothing when checking a finding", async () => {
  const app = await openAt("git-review-findings");
  await app.waitFor(review);
  await app.press(review);
  const card = "id:review-finding-card-check-user";
  await app.waitFor(card);
  const y = (selector: string) => expectPresent(app.layout(selector)).y;
  expect(y(card)).toBeGreaterThan(y("id:center-changes-right-src/login.ts-1"));
  expect(y(card)).toBeLessThan(y("id:center-changes-right-src/login.ts-2"));
  await app.press("id:center-changes-header >> label:Unified");
  await app.waitFor("id:center-changes-line-src/login.ts-3");
  expect(y(card)).toBeGreaterThan(y("id:center-changes-line-src/login.ts-2"));
  expect(y(card)).toBeLessThan(y("id:center-changes-line-src/login.ts-3"));
  await app.press(`${card} >> label:Include in fix`);
  expect(requests(app)).not.toContain("conversations.send");
  expect(requests(app)).not.toContain("codeReview.setFindingStatus");
  await app.press(`${card} >> label:Dismiss`);
  await app.waitUntil(() => !app.shows(card));
  expect(requests(app)).toContain("codeReview.setFindingStatus");
  expect(requests(app)).not.toContain("conversations.send");
});

test("the changes header offers only an explicit send for checked findings", async () => {
  const app = await openAt("git-review-findings");
  await app.waitFor(review);
  await app.press(review);
  const check = "id:review-finding-card-check-user >> label:Include in fix";
  const send = "id:center-changes-header >> label:Send 1 selected to worker";
  await app.waitFor(check);
  expect(app.shows("id:center-changes-header >> label:Finishing touches")).toBe(
    false,
  );
  expect(app.shows(send)).toBe(false);
  await app.press(check);
  await app.waitFor(send);
  expect(requests(app)).not.toContain("conversations.send");
  await app.press(send);
  await app.waitUntil(() => !app.shows(send));
  expect(requests(app).split("conversations.send").length).toBe(2);
  expect(requests(app)).toContain("codeReview.setFindingStatus");
});

test("task review uses the exact committed comparison on a clean checkout", async () => {
  const app = await openAt("git-review-committed");
  await app.waitFor(review);
  await app.press(review);
  await app.waitFor("text:Check the committed policy.");
  expect(requests(app)).toContain(
    '"committed":"origin/main:aaaaaaa:bbbbbbb:ccccccc"',
  );
  expect(app.shows("id:center-changes-file-src/policy.ts")).toBe(true);
  expect(app.shows("id:center-changes-file-src/login.ts")).toBe(false);
});

test("task review keeps committed and working changes independent and visible", async () => {
  const app = await openAt("git-review-mixed");
  await app.waitFor(review);
  await app.press(review);
  await app.waitFor("text:Check login input before creating a session.");
  expect(requests(app)).not.toContain('"committed":');
  const card = "id:review-finding-card-check-user";
  await app.waitFor(card);
  await app.press(`${card} >> label:Dismiss`);
  await app.waitUntil(() => !app.shows(card));
  await app.press("id:review-read-src/login.ts");
  await app.press("label:Review committed changes (1)");
  await app.waitFor("text:Check the committed policy.");
  expect(app.shows("text:0/1 read")).toBe(true);
  await app.press("label:Review uncommitted changes (4)");
  await app.waitFor("text:1/4 read");
  await app.waitFor("id:review-read-src/login.ts");
  expect(app.shows(card)).toBe(false);
  expect(requests(app).split("plugins.invokeAction").length).toBe(3);
});

test("task review works on a phone without PR write permission", async () => {
  const app = await openAt("git-review-read", 390);
  await app.waitFor(review);
  expect(app.shows(primary)).toBe(false);
  expect(app.shows(menu)).toBe(false);
  expect(app.layout(review)?.clipped).toBe(false);
  await app.press(review);
  await app.waitFor("id:workspace-review-guide");
  await app.waitFor("text:Trace the validated user into login.");
  expect(requests(app)).not.toContain("requestDelivery");
});

test("task review stays hidden without a reviewer or a diff", async () => {
  for (const scenario of ["git-create", "git-review-empty"]) {
    const app = await openAt(scenario);
    await app.waitFor(primary);
    expect(app.shows(review)).toBe(false);
    expect(requests(app)).not.toContain("plugins.invokeAction");
  }
});

test("task review cannot start on a later edit if the requested changes disappeared", async () => {
  const app = await openAt("git-review-cleared");
  await app.waitFor(review);
  await app.press(review);
  await app.waitFor("text:No changes yet");
  await app.press("label:Finish step");
  await app.waitFor("id:center-changes-file-src/login.ts");
  expect(requests(app)).not.toContain("plugins.invokeAction");
  await app.waitFor("id:workspace-review-guide >> label:Retry");
});

test("task review invalidates notes and read progress on a same-size edit without running silently", async () => {
  const app = await openAt("git-review-changed");
  await app.waitFor(review);
  await app.press(review);
  await app.waitFor("id:review-read-src/login.ts");
  await app.press("id:review-read-src/login.ts");
  await app.waitFor("text:1/4 read");
  await app.press("label:Finish step");
  await app.waitFor("text:Changes updated. Run review again");
  expect(app.shows("text:Trace the validated user into login.")).toBe(false);
  expect(requests(app).split("plugins.invokeAction").length).toBe(2);
  await app.press("id:workspace-review-guide >> label:Retry");
  await app.waitFor("text:0/4 read");
  expect(requests(app).split("plugins.invokeAction").length).toBe(3);
});

test("task review leaves files readable on failure, then falls back to file order for a partial report", async () => {
  const app = await openAt("git-review-retry");
  await app.waitFor(review);
  await app.press(review);
  await app.waitFor("id:workspace-review-guide >> label:Retry");
  expect(app.shows("id:center-changes-right-src/login.ts-1")).toBe(true);
  await app.press("id:workspace-review-guide >> label:Retry");
  await app.waitFor("text:Partial review");
  await app.waitFor("id:review-read-src/login.ts");
  expect(app.shows("id:center-changes-jump-README.md")).toBe(true);
  expect(requests(app).split("plugins.invokeAction").length).toBe(3);
});

test("task review scopes a slow reviewer to the selected directory", async () => {
  const app = await openAt("git-review-two");
  await app.waitFor("id:composer-git-branch >> text:web");
  await app.press("label:Working directories");
  await app.press("text:api");
  await app.waitFor("id:composer-git-branch >> text:api");
  await app.press(review);
  await app.waitFor("text:Trace the validated user into login.");
  expect(requests(app)).toContain('"directoryId":"api"');
  expect(requests(app)).not.toContain('"directoryId":"web"');
});

test("task review from the existing toolbar starts only on demand and opens the same guide", async () => {
  const app = await openAt("git-review");
  await app.waitFor(changes);
  await app.press(changes);
  await app.waitFor("id:workspace-panel >> label:View all");
  await app.press("id:workspace-panel >> label:View all");
  const action = "id:plugin-action-yuki.code-review:run";
  await app.waitFor(action);
  expect(requests(app)).not.toContain("plugins.invokeAction");
  await app.press(`${action} >> label:Code review`);
  await app.waitFor("text:Trace the validated user into login.");
  expect(requests(app).split("plugins.invokeAction").length).toBe(2);
  expect(app.shows("role:dialog")).toBe(false);
});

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
  expect(app.shows(complete)).toBe(false);
  expect(app.shows(later)).toBe(false);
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
  expect(app.shows(complete)).toBe(false);
  expect(app.shows(later)).toBe(false);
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
