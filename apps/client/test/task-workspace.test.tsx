import { expect, open, test } from "nsh/test";

// The workspace panel of a task's chat (docs/DESIGN.md §2, the conversation page): beside the
// chat on a desktop, the branch and the files that changed in the task's workspace; a file
// opened on its diff, a long line kept whole; every file by path; a commit; and what is said
// while there is no workspace to read, or it could not be read. What the panel works out on the
// device is in `workspace-tree.test.ts`; what the host makes of git's answers is the host's own
// `apps/host/test/task-workspace.test.ts`.

const fixture = "./fixtures/task-workspace.tsx";

const openAt = (scenario: string, width = 1440) =>
  open(fixture, {
    width,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { scenario },
  });

/** What has been sent to the host, as the fixture's one line says it (nothing sent: `Sent:`). */
const sent = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((one) => one.startsWith("Sent:")) ?? "Sent:").trim();

const panel = "id:workspace-panel";

/** The chat's transcript has room of its own, whatever is beside it. */
function transcriptHasRoom(app: Awaited<ReturnType<typeof openAt>>) {
  const transcript = app.layout("id:conversation-messages");
  expect(transcript).not.toBeNull();
  expect(transcript!.height).toBeGreaterThan(100);
}

test("on a desktop the workspace is beside the chat: its branch, and the files that changed under their folder", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/login.ts");
  // The branch, and every changed file by its path.
  expect(app.texts()).toContain("yuki/task-2");
  for (const path of [
    "README.md",
    "src/login.ts",
    "src/policy.ts",
    "src/new.ts",
  ])
    expect(app.shows(`label:${path}`)).toBe(true);
  // Files are under the folder they are in; the folder is drawn, and is not something to open.
  expect(app.texts()).toContain("src");
  expect(app.shows("label:src")).toBe(false);
  // On the right of the chat, not under it: the chat's own bar ends where the panel starts.
  const chatBar = app.layout("id:task-chat-context")!;
  const at = app.layout(panel)!;
  expect(at.x).toBeGreaterThanOrEqual(chatBar.x + chatBar.width);
  expect(at.width).toBeGreaterThanOrEqual(320);
  expect(at.x + at.width).toBeLessThanOrEqual(1440);
  expect(sent(app)).toBe("Sent: taskWorkspace.status");
  // The chat keeps its room beside the panel: its transcript is what a row of the two would
  // squeeze out if the chat were only as tall as its content.
  transcriptHasRoom(app);
});

test("the button in the chat's bar closes the workspace and brings it back", async () => {
  const app = await openAt("changes");
  await app.waitFor(panel);
  await app.press("id:task-workspace-toggle");
  await app.waitUntil(() => !app.shows(panel));
  // The chat has the room back.
  const chatBar = app.layout("id:task-chat-context")!;
  expect(chatBar.x + chatBar.width).toBe(1440);
  transcriptHasRoom(app);
  await app.press("id:task-workspace-toggle");
  await app.waitFor(panel);
  transcriptHasRoom(app);
});

test("a changed file opens on its diff, numbered, with the lines that arrived and that left", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("text:const user = await check(req.body.user);");
  // Its name, its path, the hunk as git wrote it, and its lines.
  expect(app.texts()).toContain("login.ts");
  expect(app.texts()).toContain("src/login.ts");
  expect(app.texts()).toContain("@@ -1,2 +1,3 @@ the handler");
  expect(app.texts()).toContain("+2");
  expect(app.texts()).toContain("−1");
  // The list is not behind it.
  expect(app.shows("label:src/new.ts")).toBe(false);
  expect(sent(app)).toBe(
    "Sent: taskWorkspace.status, taskWorkspace.diff src/login.ts",
  );
  // The way back to the list.
  await app.press("id:workspace-back");
  await app.waitFor("label:src/new.ts");
  expect(app.shows("text:const user = await check(req.body.user);")).toBe(
    false,
  );
});

test("a long line stays on one line, as wide as its words", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/policy.ts");
  await app.press("label:src/policy.ts");
  await app.waitFor("id:workspace-line-1");
  const kept = app.layout("id:workspace-line-1")!;
  const above = app.layout("id:workspace-line-0")!;
  // The line above is a short one; the long one is no taller than it, so it did not fold.
  expect(kept.height).toBe(above.height);
  // It runs on past the widest the panel can be dragged to.
  expect(kept.width).toBeGreaterThan(720);
});

test("the Files tab lists every file, and narrows them by what is typed", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  expect(sent(app)).toBe("Sent: taskWorkspace.status, taskWorkspace.tree");
  // The changed files are gone from the list until the words are.
  await app.type("label:Filter files", "readme");
  await app.waitUntil(() => !app.shows("label:src/util.ts"));
  expect(app.shows("label:src/login.ts")).toBe(false);
  expect(app.shows("label:README.md")).toBe(true);
  // What is typed without regard to case narrows them too.
  await app.type("label:Filter files", "zzz");
  await app.waitFor("text:No files match");
});

test("from the Files tab a changed file opens on its diff, and any other on its words", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  // One the status lists is read as what changed in it.
  await app.press("label:README.md");
  await app.waitFor("id:workspace-line-0");
  expect(sent(app)).toBe(
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.diff README.md",
  );
  await app.press("id:workspace-back");
  await app.waitFor("label:src/util.ts");
  // One nothing changed in is read as it is, its lines numbered from the first.
  await app.press("label:src/util.ts");
  await app.waitFor("text:export const read = true;");
  expect(sent(app)).toBe(
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.diff README.md, taskWorkspace.file src/util.ts",
  );
  expect(app.shows("id:workspace-file-line-1")).toBe(true);
  expect(app.shows("id:workspace-file-line-2")).toBe(false);
});

test("a commit sends its message, then reads the workspace again", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/login.ts");
  // There is nothing to press until there are words.
  expect(app.shows("id:workspace-commit")).toBe(false);
  await app.type("label:Commit message", "Add the login check");
  await app.waitFor("id:workspace-commit");
  await app.press("id:workspace-commit");
  const expected =
    "Sent: taskWorkspace.status, taskWorkspace.commit Add the login check, taskWorkspace.status";
  await app.waitUntil(() => sent(app) === expected);
  // The words went with the commit.
  await app.waitUntil(() => !app.shows("id:workspace-commit"));
});

test("the refresh reads the workspace again", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/login.ts");
  await app.press("id:workspace-refresh");
  await app.waitUntil(
    () => sent(app) === "Sent: taskWorkspace.status, taskWorkspace.status",
  );
});

test("a task that has not started has no workspace to read: no panel, no button, nothing asked", async () => {
  const app = await openAt("unmade");
  await app.waitFor("id:task-chat-context");
  // The page is as it was without the panel: the chat has the whole width.
  expect(app.shows(panel)).toBe(false);
  expect(app.shows("id:task-workspace-toggle")).toBe(false);
  const chatBar = app.layout("id:task-chat-context")!;
  expect(chatBar.x + chatBar.width).toBe(1440);
  transcriptHasRoom(app);
  // Nothing is asked of the host.
  expect(sent(app)).toBe("Sent:");
});

test("a workspace where nothing changed says so, and offers no commit", async () => {
  const app = await openAt("clean");
  await app.waitFor("text:No changes yet");
  // What will come here, since there is nothing to do yet.
  expect(app.texts()).toContain("Files this task changes appear here");
  expect(app.shows("label:Commit message")).toBe(false);
});

test("a folder that is no repository says so where the branch would be and in Changes, and offers no commit", async () => {
  const app = await openAt("plain");
  await app.waitFor("id:workspace-not-git");
  // The tab is there all the same, and says why nothing is in it and where the files are. The
  // same words are where the branch would be named, so they are on screen twice.
  expect(app.shows("label:Changes")).toBe(true);
  expect(app.texts()).toContain(
    "There are no changes to show and nothing to commit here. The files are in the Files tab",
  );
  expect(
    app.texts().filter((one) => one === "Not a Git repository"),
  ).toHaveLength(2);
  // There is nothing to commit.
  expect(app.shows("label:Commit message")).toBe(false);
  expect(sent(app)).toBe("Sent: taskWorkspace.status");
});

test("in a folder that is no repository the files are all there, and open on their words", async () => {
  const app = await openAt("plain");
  await app.waitFor("id:workspace-not-git");
  await app.press("label:Files");
  await app.waitFor("label:notes/todo.md");
  await app.press("label:notes/todo.md");
  await app.waitFor("text:export const read = true;");
  // Nothing was asked of git: no diff, and no commit to make.
  expect(sent(app)).toBe(
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.file notes/todo.md",
  );
  expect(app.shows("label:Commit message")).toBe(false);
});

test("the refresh reads the files again too, once they were asked for", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  await app.press("id:workspace-refresh");
  await app.waitUntil(
    () =>
      sent(app) ===
      "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.status, taskWorkspace.tree",
  );
});

test("a commit the host would not make says the commit was not made, and why", async () => {
  const app = await openAt("refused");
  await app.waitFor("label:src/login.ts");
  await app.type("label:Commit message", "Once more");
  // The button says what it does.
  expect(app.texts()).toContain("Commit changes");
  await app.press("id:workspace-commit");
  await app.waitFor(
    "text:The commit was not made. There is nothing to commit in the workspace",
  );
  // Nothing else was asked of the host, and the words stay to be changed.
  expect(sent(app)).toBe(
    "Sent: taskWorkspace.status, taskWorkspace.commit Once more",
  );
  expect(app.shows("id:workspace-commit")).toBe(true);
});

test("a workspace that could not be read says so, and can be read again", async () => {
  const app = await openAt("failed");
  await app.waitFor("text:The workspace could not be read");
  expect(app.shows("label:Retry")).toBe(true);
  // A failure's own words are not the text; they are under its details.
  expect(app.texts()).not.toContain("the host is busy");
});

for (const [layout, width] of [
  ["phone", 390],
  ["tablet", 1024],
] as const) {
  test(`on a ${layout} the workspace is not beside the chat: the button brings it over the chat`, async () => {
    const app = await openAt("changes", width);
    await app.waitFor("id:task-workspace-toggle");
    // The chat has the whole width until the workspace is asked for.
    expect(app.shows(panel)).toBe(false);
    const chatBar = app.layout("id:task-chat-context")!;
    expect(chatBar.x + chatBar.width).toBe(width);
    await app.press("id:task-workspace-toggle");
    await app.waitFor("label:src/login.ts");
    const at = app.layout(panel)!;
    expect(at.width).toBeLessThanOrEqual(width);
    // The list has room of its own in what is opened: most of the window, with the files drawn
    // between the tabs and the commit line, not squeezed out from between them.
    expect(at.height).toBeGreaterThan(450);
    const last = app.layout("label:src/new.ts")!;
    const commit = app.layout("label:Commit message")!;
    expect(last.y).toBeGreaterThanOrEqual(at.y);
    expect(last.y + last.height).toBeLessThanOrEqual(commit.y);
    expect(commit.y + commit.height).toBeLessThanOrEqual(at.y + at.height);
  });
}
