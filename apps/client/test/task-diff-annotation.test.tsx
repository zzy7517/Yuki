import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/task-diff-annotation.tsx";

const openFixture = (scenario = "default", width = 1440) =>
  open(fixture, {
    width,
    height: 920,
    locale: "en-US",
    platform: "web",
    urlScheme: `yuki://fixture/?scenario=${scenario}`,
  });

const deliveriesLine = (app: Awaited<ReturnType<typeof openFixture>>) =>
  app.texts().find((line) => line.startsWith("Deliveries:")) ?? "Deliveries:0:";

const lastSentBody = (app: Awaited<ReturnType<typeof openFixture>>) =>
  (
    app.texts().find((line) => line.startsWith("LastBody:")) ?? "LastBody:"
  ).slice("LastBody:".length);

test("unified diff: added, deleted, and context lines locate accurately, preview is editable, cancel never sends, and confirm preserves chat draft and edit jump", async () => {
  const app = await openFixture("default", 1440);
  await app.waitFor("label:src/login.ts");

  // Type an unsent draft in the task chat composer first; diff feedback must never clobber it.
  await app.type("label:Message", "Keep my unsent composer note");
  expect(app.texts().join("\n")).toContain("Keep my unsent composer note");

  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-annotate-current");

  // Row 0 = context (old 10, new 14), Row 1 = del (old 11), Row 2 = add (new 15).
  await app.press("id:workspace-annotate-0");
  await app.waitFor("id:workspace-annotation-box");
  expect(app.value("label:Message preview")).toContain(
    "Context · after, line 14 (before, line 10)",
  );

  // Switch to deleted row 1 -> Before, line 11; Cancel sends nothing.
  await app.press("id:workspace-annotate-1");
  expect(app.value("label:Message preview")).toContain("Before, line 11");
  await app.type("label:Feedback", "Discard me");
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("id:workspace-annotation-box"));
  expect(deliveriesLine(app)).toBe("Deliveries:0:");

  // Select added row 2 -> After, line 15, then extend range to row 3 -> After, lines 15-16.
  await app.press("id:workspace-annotate-2");
  await app.waitFor("id:workspace-annotation-box");
  expect(app.value("label:Message preview")).toContain("After, line 15");
  await app.press("label:Select range");
  await app.press("id:workspace-annotate-3");
  expect(app.value("label:Message preview")).toContain("After, lines 15-16");

  // Switching to Edit via the toolbar button works while leaving code text selectable,
  // and returning via Diff keeps the annotation draft.
  await app.type("label:Feedback", "Guard null body before verify.");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.press("label:Diff");
  await app.waitFor("id:workspace-annotation-box");
  expect(app.value("label:Feedback")).toBe("Guard null body before verify.");

  // Edit the preview directly; Reset preview restores generated text, and custom preview edits are what gets sent.
  await app.type("label:Message preview", "\nAlso add a unit test.");
  await app.waitFor("label:Reset preview");
  await app.press("id:workspace-annotation-send");

  await app.waitUntil(() =>
    deliveriesLine(app).startsWith("Deliveries:1:exec-1:steer:"),
  );
  await app.waitUntil(() => !app.shows("id:workspace-annotation-box"));

  const sent = lastSentBody(app);
  expect(sent).toContain("`src/login.ts`");
  expect(sent).toContain("After, lines 15-16");
  expect(sent).toContain(
    "Uncommitted (HEAD 9f8e7d6c → working tree, branch yuki/t1)",
  );
  expect(sent).toContain(
    ">    15 +   const user = await verify(req.body.user);",
  );
  expect(sent).toContain(">    16 +   return sign(user);");
  expect(sent).toContain("Guard null body before verify.");
  expect(sent).toContain("Also add a unit test.");

  // Unsent composer draft in the task chat remains intact!
  expect(app.texts().join("\n")).toContain("Keep my unsent composer note");
});

test("split mode and committed comparison carry repo identifier, side-specific lines, and comparison baseline", async () => {
  const app = await openFixture("multi", 1600);
  await app.waitFor("id:workspace-panel >> label:Changes");
  await app.press("id:workspace-panel >> label:Changes");
  await app.waitFor("label:Committed · api/src/login.ts");
  await app.press("label:Committed · api/src/login.ts");
  await app.waitFor("id:workspace-annotate-current");

  // Switch to Split mode (panel width >= 520 at 1600 desktop width? Wait: desktop panel default is 400; tablet sheet at 1024 has width dialogWidth.lg = 680 >= 520!).
  const tablet = await openFixture("multi", 1024);
  await tablet.waitFor("id:task-workspace-toggle");
  await tablet.press("id:task-workspace-toggle");
  await tablet.waitFor("id:workspace-panel >> label:Changes");
  await tablet.press("id:workspace-panel >> label:Changes");
  await tablet.waitFor("label:Committed · api/src/login.ts");
  await tablet.press("label:Committed · api/src/login.ts");
  await tablet.waitFor("text:Split");
  await tablet.press("text:Split");
  await tablet.waitFor("id:workspace-annotate-left-1");
  await tablet.waitFor("id:workspace-annotate-right-1");

  // Left side of pair 1 is deleted old line 11; right side of pair 1 is added new line 15!
  await tablet.press("id:workspace-annotate-left-1");
  await tablet.waitFor("id:workspace-annotation-box");
  expect(tablet.value("label:Message preview")).toContain("Repo `api`");
  expect(tablet.value("label:Message preview")).toContain("Before, line 11");
  expect(tablet.value("label:Message preview")).toContain(
    "Committed (base origin/main 1234abcd → yuki/t1 9f8e7d6c)",
  );

  // Clicking right side of the same split row selects After, line 15!
  await tablet.press("id:workspace-annotate-right-1");
  expect(tablet.value("label:Message preview")).toContain("After, line 15");

  await tablet.type("label:Feedback", "Update API auth check.");
  await tablet.press("id:workspace-annotation-send");
  await tablet.waitUntil(() =>
    deliveriesLine(tablet).startsWith("Deliveries:1:exec-1:steer:"),
  );
  expect(lastSentBody(tablet)).toContain("Repo `api`");
  expect(lastSentBody(tablet)).toContain("After, line 15");
  expect(lastSentBody(tablet)).toContain(
    "Committed (base origin/main 1234abcd → yuki/t1 9f8e7d6c)",
  );
  void app;
});

test("narrow phone screen supports diff annotation inside the workspace sheet and Escape dismisses only the annotation box", async () => {
  const app = await openFixture("default", 390);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-annotate-current");

  await app.press("id:workspace-annotate-current");
  await app.waitFor("id:workspace-annotation-box");
  const box = expectPresent(app.layout("id:workspace-annotation-box"));
  expect(box.width).toBeLessThanOrEqual(390);

  // Escape closes the annotation box without closing the workspace modal underneath.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:workspace-annotation-box"));
  expect(app.shows("id:workspace-diff")).toBe(true);

  // Reopen, write feedback, and confirm send on narrow screen.
  await app.press("id:workspace-annotate-2");
  await app.waitFor("id:workspace-annotation-box");
  await app.type("label:Feedback", "Works on narrow phone layout.");
  await app.press("id:workspace-annotation-send");
  await app.waitUntil(() =>
    deliveriesLine(app).startsWith("Deliveries:1:exec-1:steer:"),
  );
});

test("switching tasks isolates diff annotations and delivers only to the confirmed task", async () => {
  const app = await openFixture("default", 1440);
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-annotate-2");
  await app.press("id:workspace-annotate-2");
  await app.waitFor("id:workspace-annotation-box");
  await app.type("label:Feedback", "Task 1 only feedback");

  // Switch to task t2 without confirming on t1: t2 starts clean with no leaked annotation.
  await app.press("label:Switch task");
  await app.waitFor("text:#102 Add rate limiter");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-annotate-2");
  expect(app.shows("id:workspace-annotation-box")).toBe(false);
  expect(deliveriesLine(app)).toBe("Deliveries:0:");

  // Annotate and send on t2 -> goes exclusively to exec-2 (Ben), never exec-1.
  await app.press("id:workspace-annotate-1");
  await app.waitFor("id:workspace-annotation-box");
  expect(app.texts().join("\n")).toContain("To Ben");
  await app.type("label:Feedback", "Task 2 feedback for Ben");
  await app.press("id:workspace-annotation-send");
  await app.waitUntil(() =>
    deliveriesLine(app).startsWith("Deliveries:1:exec-2:steer:"),
  );
  expect(lastSentBody(app)).toContain("branch yuki/t2");
  expect(lastSentBody(app)).toContain("Task 2 feedback for Ben");
  expect(lastSentBody(app)).not.toContain("Task 1 only feedback");
});

test("code changing on refresh marks the selection stale, preserves feedback, and re-enables after reselecting", async () => {
  const app = await openFixture("default", 1440);
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-annotate-2");
  await app.press("id:workspace-annotate-2");
  await app.waitFor("id:workspace-annotation-box");
  await app.type("label:Feedback", "Still relevant after refresh");

  // Mutate underlying diff on disk and trigger auto-refresh via agent step completion.
  await app.press("label:Mutate diff");
  await app.press("label:Finish step");
  await app.waitFor("text:  const user = await verifyV2(req.body?.user);");
  await app.waitFor(
    "text:The diff changed since these lines were selected. Reselect lines before sending",
  );

  // Attempting to press send while stale is blocked, and feedback stays preserved.
  expect(app.value("label:Feedback")).toBe("Still relevant after refresh");
  await expect(app.press("id:workspace-annotation-send")).rejects.toThrow(
    "is disabled",
  );
  expect(deliveriesLine(app)).toBe("Deliveries:0:");

  // Reselecting the updated line updates the snippet while keeping feedback, then sends cleanly.
  await app.press("id:workspace-annotate-2");
  await app.waitUntil(
    () =>
      !app.shows(
        "text:The diff changed since these lines were selected. Reselect lines before sending",
      ),
  );
  expect(app.value("label:Feedback")).toBe("Still relevant after refresh");
  expect(app.value("label:Message preview")).toContain("verifyV2");
  await app.press("id:workspace-annotation-send");
  await app.waitUntil(() =>
    deliveriesLine(app).startsWith("Deliveries:1:exec-1:steer:"),
  );

  // Also verify: if the file's diff disappears completely on refresh, the draft box stays visible as stale!
  await app.press("id:workspace-annotate-1");
  await app.waitFor("id:workspace-annotation-box");
  await app.type("label:Feedback", "Keep even if diff vanishes");
  await app.press("label:Drop diff");
  await app.press("label:Finish step");
  await app.waitFor("text:This file has no change to show");
  expect(app.shows("id:workspace-annotation-box")).toBe(true);
  expect(app.value("label:Feedback")).toBe("Keep even if diff vanishes");
  expect(
    app.shows(
      "text:The diff changed since these lines were selected. Reselect lines before sending",
    ),
  ).toBe(true);
});

test("archived tasks, missing workers, busy queue mode, and failed-send retries are handled explicitly", async () => {
  // 1. Failed send keeps draft and retries with the exact same clientId (idempotent).
  const retryApp = await openFixture("failOnce", 1440);
  await retryApp.waitFor("label:src/login.ts");
  await retryApp.press("label:src/login.ts");
  await retryApp.waitFor("id:workspace-annotate-2");
  await retryApp.press("id:workspace-annotate-2");
  await retryApp.waitFor("id:workspace-annotation-box");
  await retryApp.type("label:Feedback", "Retry after disconnect");
  await retryApp.press("id:workspace-annotation-send");
  await retryApp.waitFor("label:Retry send");
  expect(retryApp.value("label:Feedback")).toBe("Retry after disconnect");

  await retryApp.press("id:workspace-annotation-send");
  await retryApp.waitUntil(
    () => !retryApp.shows("id:workspace-annotation-box"),
  );
  const [, count, rawCalls] = deliveriesLine(retryApp).split(":");
  expect(count).toBe("2");
  const calls = deliveriesLine(retryApp)
    .slice("Deliveries:2:".length)
    .split(",");
  // Both attempts used the exact same clientId!
  expect(calls[0]).toBe(calls[1]);
  void rawCalls;

  // 2. Archiving mid-edit blocks sending, keeps draft, and unarchiving re-enables sending!
  const archiveApp = await openFixture("default", 1440);
  await archiveApp.waitFor("label:src/login.ts");
  await archiveApp.press("label:src/login.ts");
  await archiveApp.waitFor("id:workspace-annotate-2");
  await archiveApp.press("id:workspace-annotate-2");
  await archiveApp.waitFor("id:workspace-annotation-box");
  await archiveApp.type("label:Feedback", "Held while archived");
  await archiveApp.press("label:Archive now");
  await archiveApp.waitFor(
    "text:This task is archived. Unarchive it before sending feedback",
  );
  await expect(
    archiveApp.press("id:workspace-annotation-send"),
  ).rejects.toThrow("is disabled");
  expect(deliveriesLine(archiveApp)).toBe("Deliveries:0:");
  expect(archiveApp.value("label:Feedback")).toBe("Held while archived");

  await archiveApp.press("label:Unarchive");
  await archiveApp.waitUntil(
    () =>
      !archiveApp.shows(
        "text:This task is archived. Unarchive it before sending feedback",
      ),
  );
  await archiveApp.press("id:workspace-annotation-send");
  await archiveApp.waitUntil(() =>
    deliveriesLine(archiveApp).startsWith("Deliveries:1:exec-1:steer:"),
  );

  // Also verify losing the Worker mid-edit disables send and preserves feedback.
  await archiveApp.press("id:workspace-annotate-1");
  await archiveApp.waitFor("id:workspace-annotation-box");
  await archiveApp.type("label:Feedback", "Held when worker leaves");
  await archiveApp.press("label:Drop worker");
  await archiveApp.waitFor(
    "text:This task has no available executor to receive feedback",
  );
  await expect(
    archiveApp.press("id:workspace-annotation-send"),
  ).rejects.toThrow("is disabled");
  expect(archiveApp.value("label:Feedback")).toBe("Held when worker leaves");
  expect(
    deliveriesLine(archiveApp).startsWith("Deliveries:1:exec-1:steer:"),
  ).toBe(true);

  // 3. Task starting with no available Worker shows explicit message and never sends.
  const workerlessApp = await openFixture("noWorker", 1440);
  await workerlessApp.waitFor("label:src/login.ts");
  await workerlessApp.press("label:src/login.ts");
  await workerlessApp.waitFor("id:workspace-annotate-2");
  await workerlessApp.press("id:workspace-annotate-2");
  await workerlessApp.waitFor(
    "text:This task has no available executor to receive feedback",
  );
  await workerlessApp.type("label:Feedback", "Cannot send without worker");
  await expect(
    workerlessApp.press("id:workspace-annotation-send"),
  ).rejects.toThrow("is disabled");
  expect(deliveriesLine(workerlessApp)).toBe("Deliveries:0:");

  // 4. Busy Worker offers Queue mode and sends with mode="queue" when chosen.
  const busyApp = await openFixture("busy", 1440);
  await busyApp.waitFor("label:src/login.ts");
  await busyApp.press("label:src/login.ts");
  await busyApp.waitFor("id:workspace-annotate-2");
  await busyApp.press("id:workspace-annotate-2");
  await busyApp.waitFor("text:Queue");
  await busyApp.press("text:Queue");
  await busyApp.type("label:Feedback", "Run this on the next turn");
  await busyApp.press("id:workspace-annotation-send");
  await busyApp.waitUntil(() =>
    deliveriesLine(busyApp).startsWith("Deliveries:1:exec-1:queue:"),
  );
});

test("a deleted diff cannot be sent without a manual refresh", async () => {
  const app = await openFixture();
  try {
    await app.waitFor("label:src/login.ts");
    await app.press("label:src/login.ts");
    await app.waitFor("id:workspace-annotate-2");
    await app.press("id:workspace-annotate-2");
    await app.waitFor("id:workspace-annotation-box");
    await app.type("label:Feedback", "Keep this feedback");
    await app.press("label:Drop diff");
    await app.press("id:workspace-annotation-send");
    await app.waitUntil(
      () =>
        deliveriesLine(app) !== "Deliveries:0:" ||
        app.shows(
          "text:The diff changed since these lines were selected. Reselect lines before sending",
        ),
    );
    expect(deliveriesLine(app)).toBe("Deliveries:0:");
    expect(app.value("label:Feedback")).toBe("Keep this feedback");
  } finally {
    app.dispose();
  }
});

test("archiving while the host validates a diff keeps the feedback unsent", async () => {
  const app = await openFixture();
  try {
    await app.waitFor("label:src/login.ts");
    await app.press("label:src/login.ts");
    await app.waitFor("id:workspace-annotate-2");
    await app.press("id:workspace-annotate-2");
    await app.waitFor("id:workspace-annotation-box");
    await app.type("label:Feedback", "Keep this feedback");
    await app.press("label:Archive on next diff");
    await app.press("id:workspace-annotation-send");
    await app.waitFor(
      "text:This task is archived. Unarchive it before sending feedback",
    );
    expect(deliveriesLine(app)).toBe("Deliveries:0:");
    expect(app.value("label:Feedback")).toBe("Keep this feedback");
  } finally {
    app.dispose();
  }
});
