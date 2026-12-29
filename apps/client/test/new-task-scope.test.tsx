import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/new-task-scope.tsx";

const created = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls: tasks.create")) ?? "";

test("a task can narrow the group to its second directory without offering other project directories", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-dir",
  });
  await app.waitFor("label:In");
  await app.press("label:In");
  await app.press("label:Design");
  await app.waitFor("label:Working directories");
  expect(app.shows("label:Branch name")).toBe(false);
  await app.press("label:Working directories");
  await app.waitFor("label:~/sdk");
  expect(app.shows("label:~/ops")).toBe(false);
  await app.press("label:~/web");
  await app.keyboard.press("escape");
  await app.waitFor("label:Branch name");
  await app.type("label:Title", "Review SDK");
  await app.press("label:Create");
  await app.waitUntil(() => created(app) !== "");
  const args = JSON.parse(created(app).slice("Calls: tasks.create ".length));
  expect(args.directoryIds).toEqual(["sdk"]);
  expect(created(app)).not.toContain('"branchSlug"');
  expect(args.conversationId).toBe("grp-lin");
  // No receipt: retry exactly the same submission, then make an edit.
  await app.press("label:Create");
  await app.type("label:Title", " again");
  await app.press("label:Create");
  const ids = [...created(app).matchAll(/"clientMutationId":"([^"]+)"/gu)].map(
    (hit) => hit[1],
  );
  expect(ids.length).toBe(3);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[1]).not.toBe(ids[2]);
});

test("picking a group keeps every agent on this machine as an executor", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:Executor >> text:Ada");

  await app.press("label:In");
  await app.waitFor("label:Design");
  await app.press("label:Design");

  // The bot's member does not take the list or the default. Anyone on the machine stays.
  expect(app.shows("label:Executor >> text:Ada")).toBe(true);
  await app.press("label:Executor");
  await app.waitFor("label:Lin");
  expect(app.shows("label:Ada")).toBe(true);
  await app.press("label:Lin");

  await app.type("label:Title", "Review color tokens");
  await app.press("label:Create");
  await app.waitUntil(() => created(app) !== "");
  const args = JSON.parse(created(app).slice("Calls: tasks.create ".length));
  expect(args.conversationId).toBe("grp-lin");
  expect(args.tasks[0].assignee).toBe("lin");
});

test("a chat of one member is not a place a task can be filed, even when it is open", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/from-solo",
  });
  await app.waitFor("label:In >> text:Not set");
  await app.press("label:In");
  await app.waitFor("label:Design");
  expect(app.shows("label:Solo notes")).toBe(false);
  await app.press("label:None");

  await app.type("label:Title", "Not in the solo chat");
  await app.press("label:Create");
  await app.waitUntil(() => created(app) !== "");
  const args = JSON.parse(created(app).slice("Calls: tasks.create ".length));
  expect(args.conversationId).toBeUndefined();
});

test("In is cleared from its menu, and on a phone the rows sit above Create", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/phone",
  });
  await app.waitFor("label:In >> text:Not set");
  await app.press("label:In");
  await app.waitFor("label:Design");
  await app.press("label:Design");
  await app.waitFor("label:In >> text:Design");
  await app.press("label:In");
  await app.waitFor("label:None");
  await app.press("label:None");
  await app.waitFor("label:In >> text:Not set");

  const create = app.layout("label:Create");
  for (const name of ["Start", "Executor", "In", "Waits for", "Project"]) {
    const pill = app.layout(`label:${name}`);
    expect(pill).toBeTruthy();
    expect(create).toBeTruthy();
    expect(
      expectPresent(pill).y + expectPresent(pill).height,
    ).toBeLessThanOrEqual(expectPresent(create).y + 1);
  }
});

test("picking a parent task keeps every agent on this machine as an executor", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("label:Executor >> text:Ada");

  await app.press("label:Belongs to");
  await app.waitFor("text:#7 Design pass");
  await app.press("text:#7 Design pass");

  expect(app.shows("label:Executor >> text:Ada")).toBe(true);
  await app.press("label:Executor");
  await app.waitFor("label:Lin");
  expect(app.shows("label:Ada")).toBe(true);
  await app.press("label:Lin");

  await app.type("label:Title", "Subtask for design");
  await app.press("label:Create");
  await app.waitUntil(() => created(app) !== "");
  const args = JSON.parse(created(app).slice("Calls: tasks.create ".length));
  expect(args.parent).toBe("parent-1");
  expect(args.tasks[0].assignee).toBe("lin");
});

test("a free chat keeps the bound agent and source when choosing a code project", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/free",
  });
  await app.waitFor("label:Executor >> text:Lin");
  await app.press("label:Project");
  await app.press("label:Code");
  await app.type("label:Title", "Build widget");
  await app.press("label:Create");
  await app.waitUntil(() => created(app) !== "");
  const args = JSON.parse(created(app).slice("Calls: tasks.create ".length));
  expect(args.conversationId).toBe("dm");
  expect(args.projectId).toBe("repo");
  expect(args.tasks[0].assignee).toBe("lin");
});

test("Bug Review is opt-in and the creator can override the reviewer for one task", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 960,
    locale: "en-US",
    urlScheme: "yuki://fixture/review",
  });
  await app.waitFor("label:Bug Review");
  expect(app.accessibility("label:Bug Review")?.checked).toBe("false");
  await app.press("label:Project");
  await app.press("label:Code");
  await app.press("label:Bug Review");
  await app.press("label:Choose reviewer");
  await app.press("label:Choose an agent or runtime");
  await app.press("label:Lin");
  await app.type("label:Title", "Review one change");
  await app.press("label:Create");
  await app.waitUntil(() => created(app) !== "");
  const args = JSON.parse(created(app).slice("Calls: tasks.create ".length));
  expect(args.tasks[0].bugReview).toEqual({ enabled: true, assignee: "lin" });
});
