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

test("the title opens details with the executor’s latest session", async () => {
  const app = await openAt("named");
  await app.waitFor("id:task-chat-context");
  expect(app.texts().join(" ")).not.toContain("Login handler");
  await app.press("label:Task details");
  await app.waitUntil(() => app.texts().join(" ").includes("Login handler"));
  expect(app.texts().some((text) => text.includes("Build the login API"))).toBe(
    true,
  );
  expect(app.texts().join(" ")).not.toContain("Review notes");
});

/** A row of a diff or of a file is drawn, inside the 900 points a test's screen is tall. */
async function inView(app: Awaited<ReturnType<typeof openAt>>, id: string) {
  await app.waitUntil(() => {
    const row = app.layout(id);
    return row !== null && row.y >= 0 && row.y < 900;
  });
}

/** The editor's box: from its top edge to its bottom one. */
function viewport(app: Awaited<ReturnType<typeof openAt>>) {
  const box = app.layout("id:workspace-file")!;
  return { top: box.y, bottom: box.y + box.height };
}

/** Whether a line of the open file is drawn in the editor's viewport. */
function lineInView(app: Awaited<ReturnType<typeof openAt>>, line: string) {
  const row = app.layout(`text:${line}`);
  if (!row) return false;
  const { top, bottom } = viewport(app);
  return row.y >= top - 1 && row.y + row.height <= bottom + 1;
}

/** The chat's transcript has room of its own, whatever is beside it. */
function transcriptHasRoom(app: Awaited<ReturnType<typeof openAt>>) {
  const transcript = app.layout("id:conversation-messages");
  expect(transcript).not.toBeNull();
  expect(transcript!.height).toBeGreaterThan(100);
}

test("on a desktop the workspace is beside the chat: defaults to project Files with collapsible search and icon tabs, and Changes lists each changed file on one row", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/util.ts");
  // Defaults to project files tree with search collapsed behind the search icon.
  expect(app.shows("label:Filter files")).toBe(false);
  expect(app.shows("label:Search files")).toBe(true);
  expect(app.shows("id:workspace-refresh")).toBe(true);
  expect(app.texts()).not.toContain(
    "Uncommitted · HEAD to disk, including new files",
  );
  expect(sent(app)).toBe("Sent: taskWorkspace.status, taskWorkspace.tree");

  await app.press("label:Changes");
  await app.waitFor("label:src/login.ts");
  // The branch, and every changed file by its path.
  expect(app.texts()).toContain("yuki/task-2");
  expect(app.shows("label:Filter changes")).toBe(false);
  expect(app.shows("label:Search changes")).toBe(true);
  for (const path of [
    "README.md",
    "src/login.ts",
    "src/policy.ts",
    "src/new.ts",
  ])
    expect(app.shows(`label:${path}`)).toBe(true);
  // A file is one row: its name, then the directory, and no folder row to fold.
  expect(app.texts()).toContain("login.ts");
  expect(app.texts()).toContain("src");
  expect(app.shows("label:src/")).toBe(false);
  expect(app.texts()).toContain("+2");
  expect(app.texts()).toContain("−1");
  // On the right of the chat, not under it: the chat's own bar ends where the panel starts.
  const chatBar = app.layout("id:task-chat-context")!;
  const at = app.layout(panel)!;
  expect(at.x).toBeGreaterThanOrEqual(chatBar.x + chatBar.width);
  expect(at.width).toBeGreaterThanOrEqual(320);
  expect(at.x + at.width).toBeLessThanOrEqual(1440);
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
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.diff src/login.ts",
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
  await app.press("text:Wrap");
  await app.waitUntil(
    () => (app.layout("id:workspace-line-1")?.height ?? 0) > above.height,
  );
  expect(app.layout("id:workspace-line-1")!.width).toBeLessThanOrEqual(
    app.layout(panel)!.width,
  );
});

test("the Files tab lists every file, expands search on demand, filters, and collapses on Escape", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  expect(sent(app)).toBe("Sent: taskWorkspace.status, taskWorkspace.tree");
  // Search input is hidden until requested via the header search icon.
  expect(app.shows("label:Filter files")).toBe(false);
  await app.press("label:Search files");
  await app.waitFor("label:Filter files");
  // The changed files are gone from the list until the words are.
  await app.type("label:Filter files", "readme");
  await app.waitUntil(() => !app.shows("label:src/util.ts"));
  expect(app.shows("label:src/login.ts")).toBe(false);
  expect(app.shows("label:README.md")).toBe(true);
  // What is typed without regard to case narrows them too.
  await app.type("label:Filter files", "zzz");
  await app.waitFor("text:No files match");
  // Pressing Escape clears the filter and collapses the search input.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Filter files"));
  await app.waitFor("label:src/util.ts");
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
  // In the editor, its lines numbered from the first: the second is there, and there is no third.
  expect(app.texts()).toContain("// the file, as it is on disk");
  expect(app.texts()).toContain("2");
  expect(app.texts()).not.toContain("3");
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
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.commit Add the login check, taskWorkspace.status, taskWorkspace.tree";
  await app.waitUntil(() => sent(app) === expected);
  // The words went with the commit.
  await app.waitUntil(() => !app.shows("id:workspace-commit"));
});

test("the Files header provides a compact refresh button and auto-refreshes when an agent step finishes", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:src/login.ts");
  expect(app.shows("id:workspace-refresh")).toBe(true);
  await app.press("label:Refresh workspace");
  await app.waitUntil(
    () =>
      sent(app) ===
      "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.status, taskWorkspace.tree",
  );
  await app.press("label:Finish step");
  await app.waitUntil(
    () =>
      sent(app).replace("conversations.read, ", "") ===
      "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.status, taskWorkspace.tree, taskWorkspace.status, taskWorkspace.tree",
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
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("text:No changes yet");
  // What will come here, since there is nothing to do yet.
  expect(app.texts()).toContain("Files changed in this workspace appear here");
  expect(app.shows("label:Commit message")).toBe(false);
});

test("a folder that is no repository says so where the branch would be and in Changes, and offers no commit", async () => {
  const app = await openAt("plain");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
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
  expect(sent(app)).toBe("Sent: taskWorkspace.status, taskWorkspace.tree");
});

test("in a folder that is no repository the files are all there, and open on their words", async () => {
  const app = await openAt("plain");
  await app.waitFor("label:notes/todo.md");
  await app.press("label:notes/todo.md");
  await app.waitFor("text:export const read = true;");
  // Nothing was asked of git: no diff, and no commit to make.
  expect(sent(app)).toBe(
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.file notes/todo.md",
  );
  expect(app.shows("label:Commit message")).toBe(false);
});

test("auto-refresh reads the files again too, once they were asked for", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  expect(app.shows("id:workspace-refresh")).toBe(true);
  await app.press("label:Finish step");
  await app.waitUntil(
    () =>
      sent(app).replace("conversations.read, ", "") ===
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
    "Sent: taskWorkspace.status, taskWorkspace.tree, taskWorkspace.commit Once more",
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

for (const scenario of ["home", "group"]) {
  test(`${scenario} opens the bound workspace without task commit and keeps a dirty file across closing`, async () => {
    const app = await openAt(scenario);
    const file = scenario === "group" ? "Portal/src/login.ts" : "src/login.ts";
    expect(app.shows("id:chat-workspace-toggle")).toBe(false);
    await app.waitFor("label:Files");
    await app.press("label:Files");
    if (scenario === "group") {
      await app.waitFor("label:Changes");
      await app.press("label:Changes");
    }
    await app.waitFor(`label:${file}`);
    expect(app.shows("label:Commit message")).toBe(false);
    expect(app.texts()).toContain(
      scenario === "home" ? "Agent directory" : "Portal",
    );
    await app.press(`label:${file}`);
    await app.waitFor("id:workspace-edit");
    await app.press("id:workspace-edit");
    await app.waitFor("label:File contents");
    await app.type("label:File contents", "my draft");
    await app.waitFor("text:Unsaved");
    await app.press("label:Hide panel");
    await app.press("label:Show panel");
    await app.waitFor("label:Unsaved · src/login.ts");
    await app.press("label:Unsaved · src/login.ts");
    await app.waitFor("text:Unsaved");
    await app.keyboard.press("mod+s");
    await app.waitFor("id:workspace-diff");
    expect(sent(app)).toContain(
      scenario === "group"
        ? "taskWorkspace.save src/login.ts, taskWorkspace.status, taskWorkspace.status, taskWorkspace.tree, taskWorkspace.diff src/login.ts"
        : "taskWorkspace.save src/login.ts, taskWorkspace.status, taskWorkspace.tree, taskWorkspace.diff src/login.ts",
    );
  });
}
test("old hosts omit the chat action", async () => {
  const app = await openAt("old");
  await app.waitFor("id:conversation-messages");
  expect(app.shows("id:chat-workspace-toggle")).toBe(false);
  expect(app.shows("label:Files")).toBe(false);
});
test("a conflict keeps the draft and offers a disk comparison", async () => {
  const app = await openAt("conflict", 390);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-edit");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "unsaved draft");
  await app.press("label:Save");
  await app.waitFor("label:Compare with disk");
  await app.press("label:Compare with disk");
  await app.waitFor("text:Changed by agent");
  expect(app.shows("text:Unsaved")).toBe(true);
});

test("folder expansion survives filtering, with matching subfolders revealed", async () => {
  const app = await openAt("changes");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/lib/nested.ts");
  await app.press("label:src/");
  await app.waitUntil(() => !app.shows("label:src/lib/nested.ts"));
  await app.press("label:Search files");
  await app.waitFor("label:Filter files");
  await app.type("label:Filter files", "lib/nest");
  await app.waitFor("label:src/lib/nested.ts");
  expect(app.shows("label:src/util.ts")).toBe(false);
  await app.keyboard.press("mod+a");
  await app.keyboard.press("backspace");
  await app.waitFor("label:README.md");
  expect(app.shows("label:src/lib/nested.ts")).toBe(false);
});

test("scroll all the way down a long file", async () => {
  const app = await openAt("long", 390);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  await app.press("label:src/util.ts");
  await app.waitFor("id:workspace-file");
  // 180 lines, of which the editor draws the ones in its viewport: the last one is not drawn
  // until the reader goes to it.
  expect(lineInView(app, "file line 0")).toBe(true);
  expect(app.layout("text:file line 179")).toBeNull();
  await app.press("text:file line 0");
  await app.keyboard.press("ctrl+end");
  // The reader is at the end: the file's last line is in view with its real text, the first is not.
  await app.waitUntil(() => lineInView(app, "file line 179"));
  expect(app.layout("text:file line 0")).toBeNull();
  expect(app.value("id:workspace-file")).toBe(
    Array.from({ length: 180 }, (_, i) => "file line " + i).join("\n"),
  );
});

test("scroll all the way down a long diff", async () => {
  const app = await openAt("long", 390);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-line-0");
  // 180 rows of diff, of which the list draws the ones near the viewport: the last row, the
  // change at the end of the file, is not drawn until the reader gets to it.
  expect(app.shows("id:workspace-line-179")).toBe(false);
  await app.scroll("id:workspace-diff", 10000);
  // Scrolling alone reaches the end of the diff with recycled cells showing the real last row.
  await inView(app, "id:workspace-line-179");
  expect(app.texts()).toContain("diff row 179");
  expect(app.texts()).not.toContain("diff row 0");
});

test("changes list every checkout, including one where only the second has a change", async () => {
  const app = await openAt("two");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("label:api/rest/routers/abgroup_route.go");
  expect(app.texts()).toContain("abgroup_route.go");
  expect(app.texts()).toContain("api/rest/routers");
  expect(app.texts()).toContain("+1");
  expect(app.texts()).toContain("−1");
  expect(app.shows("label:web/rest/routers/abgroup_route.go")).toBe(false);
  expect(app.shows("id:workspace-not-git")).toBe(false);
  await app.press("label:api/rest/routers/abgroup_route.go");
  await app.waitFor("id:workspace-diff");
  expect(sent(app)).toContain(
    "taskWorkspace.diff api rest/routers/abgroup_route.go",
  );
});

test("two checkouts with the same relative path stay distinct and open the checkout they came from", async () => {
  const app = await openAt("twins");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("label:web/src/login.ts");
  await app.waitFor("label:api/src/login.ts");
  expect(app.count("text:login.ts")).toBe(2);
  await app.press("label:api/src/login.ts");
  await app.waitFor("id:workspace-diff");
  expect(sent(app)).toContain("taskWorkspace.diff api src/login.ts");
});

test("switching projects keeps unsaved copies of identical paths separate", async () => {
  const app = await openAt("group", 1024);
  await app.waitFor("id:chat-workspace-toggle");
  await app.press("id:chat-workspace-toggle");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-edit");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "first draft");
  await app.waitFor("text:Unsaved");
  await app.press("text:Portal");
  await app.waitFor("text:Server");
  await app.press("text:Server");
  await app.waitFor("label:src/login.ts");
  expect(app.shows("label:Unsaved · src/login.ts")).toBe(false);
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-edit");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  expect(app.shows("text:Unsaved")).toBe(false);
  await app.press("text:Server");
  await app.waitFor("text:Portal");
  await app.press("text:Portal");
  await app.waitFor("label:Unsaved · src/login.ts");
});

test("move between changes, jump to the last line and return to that change", async () => {
  const app = await openAt("longEdit", 1024);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("text:1/2");
  await app.keyboard.press("f7");
  await app.waitFor("text:2/2");
  // The change they jumped to is drawn, and in view: its last row is the file's 180th line.
  await inView(app, "id:workspace-line-179");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.press("label:Diff");
  await app.waitFor("text:2/2");
  // Back on the diff, on the change: its rows are drawn again, at the same place.
  await inView(app, "id:workspace-line-179");
  await app.keyboard.press("shift+f7");
  await app.waitFor("text:1/2");
  // And the change before it, whose rows are above it in the file.
  await inView(app, "id:workspace-line-0");
});

test("returning from a file keeps the directory and the list position", async () => {
  const app = await openAt("list");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/file-0");
  await app.scroll("label:src/file-0", 10000);
  await app.waitUntil(() => app.layout("label:src/file-79")!.y < 900);
  await app.press("label:src/file-79");
  await app.waitFor("id:workspace-file");
  await app.press("id:workspace-back");
  await app.waitFor("label:src/file-79");
  await app.waitUntil(() => {
    const row = app.layout("label:src/file-79");
    return row !== null && row.y < 900;
  });
  // Virtualized `<List>` unmounts off-screen rows above the viewport (or keeps overscan above y=0).
  const first = app.layout("label:src/file-0");
  expect(first === null || first.y < 0).toBe(true);
});

test("a failed write and offline reread keep the draft when opening another file", async () => {
  const app = await openAt("offline");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-edit");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "still here");
  await app.press("label:Save");
  await app.waitUntil(() =>
    app.texts().some((value) => value.includes("Draft kept.")),
  );
  await app.press("id:workspace-back");
  await app.waitFor("label:src/policy.ts");
  await app.press("label:src/policy.ts");
  await app.waitFor("id:workspace-diff");
  await app.press("id:workspace-back");
  await app.waitFor("label:Unsaved · src/login.ts");
  await app.press("label:Unsaved · src/login.ts");
  await app.waitFor("text:Unsaved");
  expect(app.shows("label:File contents")).toBe(true);
});

test("comparison groups fold independently and review both versions of the same path", async () => {
  const app = await openAt("compare");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("label:Committed 2");
  expect(app.shows("label:Uncommitted 3")).toBe(true);
  expect(app.shows("label:Committed 0")).toBe(true);
  // Routine comparison metadata and the redundant "All changes" header row are omitted.
  expect(app.texts()).not.toContain("All changes");
  expect(app.texts()).not.toContain("Merged · target contains HEAD");
  expect(app.texts()).not.toContain("Not merged · ahead of target");
  expect(app.texts().some((s) => s.includes("Local snapshot"))).toBe(false);
  expect(app.texts().some((s) => s.includes("5b3f1d09"))).toBe(false);
  expect(app.count("text:login.ts")).toBe(2);
  // Multi-repo search toggle stays accessible in the top toolbar even when no rows match.
  expect(app.shows("label:Search changes")).toBe(true);
  expect(app.shows("label:Filter changes")).toBe(false);
  await app.press("label:Search changes");
  await app.waitFor("label:Filter changes");
  await app.type("label:Filter changes", "zzz");
  await app.waitFor("text:No changes match");
  expect(app.shows("label:Search changes")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Filter changes"));
  await app.waitFor("label:Committed 2");
  await app.press("label:Committed 2");
  await app.waitUntil(() => app.count("text:login.ts") === 1);
  await app.press("label:Uncommitted 3");
  await app.waitUntil(() => app.count("text:login.ts") === 0);
  await app.press("label:View all >> nth=1");
  await app.waitFor("text:web@origin/main src/login.ts");
  await app.press("label:Next file");
  await app.waitFor("text:web@origin/main src/auth/session.ts");
  await app.press("label:login.ts  +2 −1");
  await app.waitFor("text:web@origin/main src/login.ts");
  await app.press("id:workspace-back");
  await app.press("label:Uncommitted 3");
  await app.press("label:web/src/login.ts");
  await app.waitFor("text:const user = await check(req.body.user);");
});

test("comparison branch selection, fetch and reset affect only one checkout", async () => {
  const app = await openAt("compare");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("text:origin/main");
  await app.press("text:origin/main");
  await app.waitFor("id:select-search-header");
  await app.type("label:Search branches", "dev");
  await app.waitFor("role:menuitemradio[origin/dev]");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    sent(app).includes("taskWorkspace.setComparison web"),
  );
  await app.waitFor("text:origin/dev");
  expect(app.texts()).toContain("origin/release");
  await app.press("label:Committed · web/src/login.ts");
  await app.waitFor("text:web@origin/dev src/login.ts");
  await app.press("id:workspace-back");
  const countWebStatus = () =>
    sent(app)
      .split(", ")
      .filter(
        (entry) =>
          entry.replace(/^Sent:\s*/, "") === "taskWorkspace.status web",
      ).length;
  const beforeFetch = countWebStatus();
  await app.press("label:Fetch remote >> nth=0");
  await app.waitUntil(
    () =>
      countWebStatus() > beforeFetch &&
      app.accessibility("label:Fetch remote >> nth=0")?.busy === false,
  );
  expect(app.texts().some((s) => s.includes("Fetched"))).toBe(false);
  expect(app.texts().some((s) => s.includes("Local snapshot"))).toBe(false);
  await app.press("text:origin/dev");
  await app.waitFor("id:select-search-header");
  await app.press("role:menuitemradio[Reset to automatic]");
  await app.waitFor("text:origin/main");
  expect(app.texts()).toContain("origin/release");
});

test("comparison never offers to commit a squash and keeps local changes on a failed fetch", async () => {
  const clean = await openAt("squash");
  await clean.waitFor("label:Changes");
  await clean.press("label:Changes");
  await clean.waitFor("label:Committed 1");
  expect(clean.texts()).not.toContain(
    "Identical trees · squash/rebase unverified",
  );
  expect(clean.texts().some((s) => s.includes("Local snapshot"))).toBe(false);
  expect(clean.texts()).not.toContain("All changes");
  expect(clean.shows("label:Commit message")).toBe(false);
  const app = await openAt("missing");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("text:Remote ref unavailable");
  expect(app.shows("label:Committed 0")).toBe(false);
  await app.press("label:Fetch remote");
  await app.waitFor("text:Fetch failed · remote status unknown");
  expect(app.shows("label:src/login.ts")).toBe(true);
  expect(app.shows("label:Commit message")).toBe(true);
});

test("remote fetch updates comparison, working changes, file tree, and keeps changes visible on RPC timeout", async () => {
  const app = await openAt("compare-refresh");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("label:Committed 2");
  expect(app.shows("label:Uncommitted 1")).toBe(true);
  expect(app.shows("label:src/dirty.ts")).toBe(true);
  expect(app.texts().some((s) => s.includes("5b3f1d09"))).toBe(false);
  expect(app.texts().some((s) => s.includes("Local snapshot"))).toBe(false);
  expect(app.texts()).not.toContain("All changes");

  // Load the Files tab once so it must refresh alongside remote fetch.
  await app.press("label:Files");
  await app.waitFor("label:src/dirty.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Committed 2");

  // Start remote fetch: button shows busy while the fetch is in flight.
  await app.press("label:Fetch remote");
  await app.waitUntil(
    () => app.accessibility("label:Fetch remote")?.busy === true,
  );
  await app.press("label:Finish fetch");

  // Comparison, committed list, uncommitted list, and header counts all update in place.
  await app.waitFor("label:Committed 0");
  await app.waitFor("label:src/after.ts");
  expect(app.shows("label:src/dirty.ts")).toBe(false);
  expect(app.shows("label:Committed · src/auth/session.ts")).toBe(false);
  expect(app.texts().some((s) => s.includes("9f8e7d6c"))).toBe(false);
  expect(app.texts().some((s) => s.includes("Fetched"))).toBe(false);
  expect(app.texts()).not.toContain("Merged · target contains HEAD");
  expect(app.texts()).toContain("+5");
  expect(app.texts()).toContain("−2");
  expect(app.accessibility("label:Fetch remote")?.busy).toBe(false);

  // The previously loaded Files tab was refreshed too.
  await app.press("label:Files");
  await app.waitFor("label:src/after.ts");
  expect(app.shows("label:src/dirty.ts")).toBe(false);

  // An RPC timeout during a second remote fetch keeps local changes visible and marks fetch failed.
  await app.press("label:Changes");
  await app.waitFor("label:src/after.ts");
  await app.press("label:Fetch remote");
  await app.waitFor("text:Fetch failed · remote status unknown");
  expect(app.shows("label:src/after.ts")).toBe(true);
  expect(app.shows("label:Commit message")).toBe(true);
});

test("branches with more than one common ancestor are said so, as what they are, with nothing listed as committed", async () => {
  const app = await openAt("crossed");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor(
    "text:Several common ancestors · cannot say whether it is merged",
  );
  // Nothing failed, so nothing to retry; and no committed change is listed or offered.
  expect(app.texts()).not.toContain("Comparison unavailable");
  expect(app.shows("label:Committed 0")).toBe(false);
  expect(app.shows("label:src/login.ts")).toBe(true);
});

test("a comparison state this client does not know is drawn as unavailable, the panel still whole", async () => {
  const app = await openAt("newer-state");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
  await app.waitFor("text:Comparison unavailable");
  expect(app.shows("label:src/login.ts")).toBe(true);
});

test("cached diff and read-only file update on screen when disk changes", async () => {
  const app = await openAt("changing");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("text:diff version 1");
  await app.press("id:workspace-back");
  await app.waitFor("label:src/login.ts");
  // Reopening shows the cached diff first, then replaces it in place when version 2 lands.
  await app.press("label:src/login.ts");
  await app.waitFor("text:diff version 1");
  await app.press("label:Release change");
  await app.waitFor("text:diff version 2");
  expect(app.texts()).not.toContain("diff version 1");

  await app.press("id:workspace-back");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/util.ts");
  await app.press("label:src/util.ts");
  await app.waitFor("text:readonly version 1");
  await app.press("id:workspace-back");
  await app.waitFor("label:src/util.ts");
  await app.press("label:src/util.ts");
  await app.waitFor("text:readonly version 1");
  await app.press("label:Release change");
  await app.waitFor("text:readonly version 2");
  expect(app.texts()).not.toContain("readonly version 1");
});

test("typing in a cached editable file is never overwritten by a later disk response and disk compare scrolls safely", async () => {
  const app = await openAt("changing");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/editable.ts");
  await app.press("label:src/editable.ts");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toBe("editable version 1");
  await app.press("id:workspace-back");
  await app.waitFor("label:src/editable.ts");
  // Reopening paints cached version 1 immediately; type before version 2 arrives.
  await app.press("label:src/editable.ts");
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "user edit");
  await app.press("label:Release change");
  await app.waitFor("label:Compare with disk");
  // The user's typed text is kept, never clobbered by version 2 (it went in at the caret, the
  // top of the file).
  await app.waitUntil(
    () => app.value("label:File contents") === "user editeditable version 1",
  );
  // Opening and scrolling the stateless disk comparison never throws and shows the disk's rows
  // down to its last one.
  await app.press("label:Compare with disk");
  await app.waitFor("text:editable version 2");
  await app.press("text:editable version 2");
  await app.keyboard.press("ctrl+end");
  await app.waitUntil(() => {
    const row = app.layout("text:disk row 79");
    const box = app.layout("id:workspace-disk");
    return !!row && !!box && row.y < box.y + box.height;
  });
  // The draft above is still the reader's.
  expect(app.value("label:File contents")).toBe("user editeditable version 1");
});

test("scrolling a diff before jumping to a change preserves the jumped change across edit and mode toggle", async () => {
  const app = await openAt("longEdit", 1024);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("text:1/2");
  // Record a manual scroll position near the top first.
  await app.scroll("id:workspace-diff", 200);
  await app.wait(150);
  // Jump to change 2/2 (line 179), edit, and return to Diff: must stay at change 2/2.
  await app.keyboard.press("f7");
  await app.waitFor("text:2/2");
  await inView(app, "id:workspace-line-179");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.press("label:Diff");
  await app.waitFor("text:2/2");
  await inView(app, "id:workspace-line-179");
  // Toggling Wrap keeps the reader at change 2/2 instead of jumping back to row 0.
  await app.press("text:Wrap");
  await inView(app, "id:workspace-line-179");
  expect(app.texts()).toContain("diff row 179");
});

test("folded diff jumps to the same change in each view and can reveal the skipped lines", async () => {
  const app = await openAt("longEdit", 1024);
  await app.waitFor("id:task-workspace-toggle");
  await app.press("id:task-workspace-toggle");
  await app.press("label:src/login.ts");
  await app.waitFor("text:1/2");
  await app.press("label:Fold context");
  await app.waitFor("label:Show 174 hidden lines");
  await app.keyboard.press("f7");
  await app.waitFor("text:2/2");
  await app.press("label:Split");
  await inView(app, "id:workspace-right-179");
  await app.press("label:Unified");
  await inView(app, "id:workspace-line-179");
  await app.press("label:Show 174 hidden lines");
  expect(app.shows("label:Show 174 hidden lines")).toBe(false);
});

test("a closed workspace with an unsaved draft prevents app restart until saved", async () => {
  const app = await openAt("home");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/login.ts");
  await app.press("label:src/login.ts");
  await app.waitFor("id:workspace-edit");
  await app.press("id:workspace-edit");
  await app.waitFor("label:File contents");
  await app.type("label:File contents", "keep me");
  await app.waitFor("text:Unsaved");
  await app.press("label:Hide panel");
  await app.press("label:Check restart");
  expect(app.texts()).toContain("Blocked");
  await app.press("label:Show panel");
  await app.waitFor("label:Unsaved · src/login.ts");
  await app.press("label:Unsaved · src/login.ts");
  await app.waitFor("text:Unsaved");
  await app.keyboard.press("mod+s");
  await app.waitFor("id:workspace-diff");
  await app.press("label:Check restart");
  expect(app.texts()).toContain("Ready");
});

test("the task agent picker hands off to a same-machine agent without starting a run", async () => {
  for (const scenario of ["handoff", "cancelled"]) {
    const app = await openAt(scenario, scenario === "handoff" ? 1440 : 390);
    if (scenario === "cancelled") await app.press("label:Task details");
    await app.waitFor("id:composer-agent-picker");
    await app.press("id:composer-agent-picker");
    await app.waitFor("label:Ben");
    expect(app.shows("label:Other machine")).toBe(false);
    await app.press("label:Ben");
    await app.waitUntil(() => sent(app).includes("execution/ada/ben"));
    expect(sent(app)).not.toContain("rerun");
    expect(sent(app)).not.toContain("conversations.send");
  }
});

test("a named Worker can switch to another custom agent or runtime in the composer", async () => {
  const app = await openAt("custom-handoff", 390);
  await app.waitFor("id:runtime-picker");
  expect(app.shows("id:composer-agent-name")).toBe(false);
  await app.press("id:runtime-picker");
  await app.waitFor("label:Ben");
  expect(app.shows("label:Choose runtime and model")).toBe(true);
  await app.press("label:Ben");
  await app.waitUntil(() => sent(app).includes("execution/ada/ben"));
});

test("an ordinary Worker can switch to either a custom agent or a runtime on its own machine", async () => {
  const app = await openAt("runtime-handoff", 390);
  await app.press("id:runtime-picker");
  await app.waitFor("label:Ben");
  await app.press("label:Choose runtime and model");
  await app.waitFor("label:Model");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await app.type("label:Model", "fast");
  await app.press("label:Apply");
  await app.waitUntil(() => sent(app).includes("execution/ada/fresh"));
  expect(sent(app)).toContain('"runtime":"codex"');
  expect(sent(app)).toContain('"model":"codex:fast"');
  expect(sent(app)).toContain('"machineId":"dev"');
  expect(sent(app)).not.toContain("projects.setRuntime");
  expect(sent(app)).not.toContain("agents.update");
});

test("branch sync offers fast-forward, rebase/merge, dirty guard, and safe conflict feedback", async () => {
  // 1. Behind-only branch offers Fast-forward and updates to merged with 0 behind.
  const ff = await openAt("sync-ff");
  await ff.waitFor("label:Changes");
  await ff.press("label:Changes");
  await ff.waitFor("label:Fast-forward");
  expect(ff.shows("label:Rebase")).toBe(false);
  await ff.press("label:Fast-forward");
  await ff.waitUntil(() => sent(ff).includes("taskWorkspace.syncBranch"));
  await ff.waitUntil(() => !ff.shows("label:Fast-forward"));

  // 2. Diverged clean branch offers Rebase and Merge; Rebase clears stale committed list.
  const rebase = await openAt("sync-rebase");
  await rebase.waitFor("label:Changes");
  await rebase.press("label:Changes");
  await rebase.waitFor("label:Rebase");
  expect(rebase.shows("label:Merge")).toBe(true);
  // Compact ↑/↓ counts stay visible without verbose Git comparison sentences.
  expect(rebase.texts()).toContain("↑1");
  expect(rebase.texts()).toContain("↓3");
  expect(
    rebase.texts().some((s) => s.includes("squash/rebase unverified")),
  ).toBe(false);
  expect(rebase.texts().some((s) => s.includes("Ahead 1"))).toBe(false);
  await rebase.press("label:Rebase");
  await rebase.waitUntil(() =>
    sent(rebase).includes("taskWorkspace.syncBranch"),
  );
  await rebase.waitUntil(() => !rebase.shows("label:Rebase"));
  await rebase.waitFor("label:Committed 0");
  expect(rebase.texts()).not.toContain("Merged · target contains HEAD");

  // 3. Conflicting sync surfaces an inline warning naming the conflicted file.
  const conflict = await openAt("sync-conflict");
  await conflict.waitFor("label:Changes");
  await conflict.press("label:Changes");
  await conflict.waitFor("label:Rebase");
  await conflict.press("label:Rebase");
  await conflict.waitFor(
    "text:Rebase hit conflicts in src/login.ts and was safely aborted. Working tree restored.",
  );

  // 4. Dirty working tree disables sync controls and shows a clear hint.
  const dirty = await openAt("sync-dirty");
  await dirty.waitFor("label:Changes");
  await dirty.press("label:Changes");
  await dirty.waitFor("label:Rebase");
  await dirty.waitFor(
    "text:Commit or discard uncommitted changes before syncing",
  );
  await expect(dirty.press("label:Rebase")).rejects.toThrow("is disabled");
});

test("hides redundant absolute paths in favor of the concise repository name and supports collapsible search in Changes", async () => {
  const app = await openAt("long-path");
  await app.waitFor("label:src/util.ts");
  expect(app.texts()).toContain("Setsuna");
  expect(app.texts()).not.toContain("/data/zzy/hahaha/Setsuna");
  expect(app.texts()).not.toContain(
    "/home/zhangzhongyuan/.yuki-remote/worktrees/task-274",
  );

  await app.press("label:Changes");
  await app.waitFor("label:src/login.ts");
  expect(app.shows("label:Filter changes")).toBe(false);
  await app.press("label:Search changes");
  await app.waitFor("label:Filter changes");
  await app.type("label:Filter changes", "policy");
  await app.waitUntil(() => !app.shows("label:src/login.ts"));
  expect(app.shows("label:src/policy.ts")).toBe(true);
  await app.type("label:Filter changes", "zzz");
  await app.waitFor("text:No changes match");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Filter changes"));
  await app.waitFor("label:src/login.ts");
});

test("reopening Changes observes a running PR and binds its result without issuing another write", async () => {
  const app = await openAt("pr-create-resume");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Pushing branch…");
  await app.waitFor("id:workspace-pr-open");
  expect(sent(app)).not.toContain("taskWorkspace.createPullRequest");
});

test("a read-only MR provider without a badge has no PR action", async () => {
  const app = await openAt("pr-create-agent-readonly");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitUntil(() => /taskWorkspace\.pullRequest\b/.test(sent(app)));
  expect(app.shows("label:Ask agent to create PR")).toBe(false);
  expect(app.shows("label:Create PR")).toBe(false);
});

test("the PR action asks the current task agent and observes the badge without creating twice", async () => {
  const app = await openAt("pr-create-agent");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Ask agent to create PR");
  await app.press("label:Ask agent to create PR");
  await app.waitFor("id:workspace-pr-open");
  expect(sent(app)).toContain('"expectedAgentId":"ada"');
  expect(sent(app)).toContain('"branch":"yuki/task-2"');
  expect(sent(app)).not.toContain("previewPullRequest");
  expect(sent(app)).not.toContain("taskWorkspace.createPullRequest");
});

test("a queued dirty PR confirms only the previewed changes and draft choice", async () => {
  const app = await openAt("pr-create-agent-dirty");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Ask agent to create PR");
  await app.press("label:Ask agent to create PR");
  await app.waitFor("label:Ask agent to commit, push and create PR");
  expect(app.shows("label:PR title")).toBe(false);
  expect(sent(app)).not.toContain("queuePullRequest");
  await app.press("label:Create as draft");
  await app.press("label:Ask agent to commit, push and create PR");
  await app.waitFor("id:workspace-pr-open");
  expect(sent(app)).toContain('"previewVersion":"current"');
  expect(sent(app)).toContain('"draft":true');
  expect(sent(app)).not.toContain("taskWorkspace.createPullRequest");
});

test("creates from a clean branch in one call and replaces the action with its PR", async () => {
  const app = await openAt("pr-create-clean");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Create PR");
  await app.press("label:Create PR");
  await app.waitFor("id:workspace-pr-open");
  expect(sent(app)).toContain("yuki/task-2/false");
  expect(sent(app)).not.toContain("previewPullRequest");
  expect(app.shows("label:Create PR")).toBe(false);
});

test("dirty PR creation requires confirmation, passes edits and draft choice to the host", async () => {
  const app = await openAt("pr-create-dirty");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Create PR");
  await app.press("label:Create PR");
  await app.waitFor("label:Commit, push and create PR");
  expect(sent(app)).not.toContain("taskWorkspace.createPullRequest");
  expect(app.texts()).toContain("github.com/team/demo");
  expect(app.texts().join(" ")).toContain(
    "All 4 changed files will be committed",
  );
  await app.press("label:Create as draft");
  await app.type("label:PR title", "Edited");
  await app.press("label:Commit, push and create PR");
  await app.waitFor("id:workspace-pr-draft");
  expect(sent(app)).toContain("yuki/task-2/true/true/");
  expect(sent(app)).toContain("Edited/Verify login");
});

test("an unavailable PR description requires manual input and does not auto-submit", async () => {
  const app = await openAt("pr-create-manual");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Create PR");
  await app.press("label:Create PR");
  await app.waitFor("label:Commit, push and create PR");
  expect(app.texts().join(" ")).toContain(
    "Automatic PR generation is unavailable",
  );
  expect(sent(app)).not.toContain("taskWorkspace.createPullRequest");
  await app.type("label:PR title", "Manual title");
  await app.type("label:PR description", "Manual body");
  await app.press("label:Commit, push and create PR");
  await app.waitFor("id:workspace-pr-open");
  expect(sent(app)).toContain("Manual title/Manual body");
});

test("a rejected push keeps the PR preview and directs the user to check remote history", async () => {
  const app = await openAt("pr-create-force");
  await app.waitFor("label:src/util.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Edit PR or create draft");
  await app.press("label:Edit PR or create draft");
  await app.waitFor("label:Commit, push and create PR");
  await app.press("label:Commit, push and create PR");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("Check remote commits")),
  );
  expect(app.shows("label:PR title")).toBe(true);
  expect(sent(app).split("taskWorkspace.createPullRequest").length).toBe(2);
});

test("distinguishes Open, Draft, and Merged PR badges with distinct icons and opens external URLs", async () => {
  // Open PR
  const openPr = await openAt("pr-open");
  await openPr.waitFor("label:src/util.ts");
  // Lazy: PR lookup does not fire on the Files tab.
  expect(sent(openPr)).not.toContain("taskWorkspace.pullRequest");
  await openPr.press("label:Changes");
  await openPr.waitFor("id:workspace-pr-open");
  expect(openPr.shows("id:workspace-pr-merged")).toBe(false);
  expect(openPr.texts()).toContain("PR #2591");
  await openPr.press("text:PR #2591");
  expect(openPr.openedUrls()).toEqual([
    "https://github.com/acme/portal/pull/2591",
  ]);
  await openPr.dispose();

  // Draft PR
  const draftPr = await openAt("pr-draft");
  await draftPr.waitFor("label:Changes");
  await draftPr.press("label:Changes");
  await draftPr.waitFor("id:workspace-pr-draft");
  expect(draftPr.shows("id:workspace-pr-open")).toBe(false);
  expect(draftPr.shows("id:workspace-pr-merged")).toBe(false);
  expect(draftPr.texts()).toContain("PR #2592 · Draft");
  await draftPr.dispose();

  // Merged PR
  const mergedPr = await openAt("pr-merged");
  await mergedPr.waitFor("label:Changes");
  await mergedPr.press("label:Changes");
  await mergedPr.waitFor("id:workspace-pr-merged");
  expect(mergedPr.shows("id:workspace-pr-open")).toBe(false);
  expect(mergedPr.texts()).toContain("PR #2590 · Merged");
  await mergedPr.press("text:PR #2590 · Merged");
  expect(mergedPr.openedUrls()).toEqual([
    "https://github.com/acme/portal/pull/2590",
  ]);
  await mergedPr.dispose();
});

test("PR status loads asynchronously without blocking Changes and degrades silently on failure", async () => {
  const slow = await openAt("pr-slow");
  await slow.waitFor("label:Changes");
  await slow.press("label:Changes");
  // Changes list paints immediately while PR lookup is still pending.
  await slow.waitFor("label:src/login.ts");
  expect(slow.shows("id:workspace-pr-link")).toBe(false);
  await slow.press("label:Finish PR");
  await slow.waitFor("id:workspace-pr-open");
  expect(slow.texts()).toContain("PR #2593");
  await slow.dispose();

  const failed = await openAt("pr-error");
  await failed.waitFor("label:Changes");
  await failed.press("label:Changes");
  await failed.waitFor("label:src/login.ts");
  await failed.wait(50);
  expect(failed.shows("id:workspace-pr-link")).toBe(false);
  expect(failed.texts().join(" ")).not.toContain("gh unavailable");
  await failed.dispose();
});

test("sidebar layout stays aligned and unclipped across light and dark modes with distinct PR colors", async () => {
  for (const scheme of ["light", "dark"] as const) {
    const app = await open(fixture, {
      width: 1440,
      height: 900,
      locale: "en-US",
      colorScheme: scheme,
      platform: "web",
      storage: { scenario: "pr-open" },
    });
    await app.waitFor("label:src/util.ts");
    const panelBox = app.layout(panel)!;
    const filesTab = app.layout("id:workspace-panel >> label:Files")!;
    const changesTab = app.layout("id:workspace-panel >> label:Changes")!;
    // Icon tabs sit side by side without overlap inside the panel top bar.
    expect(filesTab.y).toBe(changesTab.y);
    expect(filesTab.x + filesTab.width).toBeLessThanOrEqual(changesTab.x);
    expect(filesTab.clipped).toBe(false);
    expect(changesTab.clipped).toBe(false);
    // Files header search and refresh buttons sit on the same row within panel bounds.
    const searchBtn = app.layout("label:Search files")!;
    const refreshBtn = app.layout("label:Refresh workspace")!;
    expect(searchBtn.y).toBe(refreshBtn.y);
    expect(searchBtn.x + searchBtn.width).toBeLessThanOrEqual(refreshBtn.x);
    expect(refreshBtn.x + refreshBtn.width).toBeLessThanOrEqual(
      panelBox.x + panelBox.width,
    );

    await app.press("label:Changes");
    await app.waitFor("id:workspace-pr-open");
    expect(app.texts()).not.toContain("All changes");
    const branchBox = app.layout("text:yuki/task-2")!;
    const openPrBox = app.layout("id:workspace-pr-link")!;
    const changesSearchBtn = app.layout("label:Search changes")!;
    // Branch name, PR badge, and search icon stay on the same row without overlapping or clipping.
    expect(branchBox.x + branchBox.width).toBeLessThanOrEqual(openPrBox.x);
    expect(openPrBox.x + openPrBox.width).toBeLessThanOrEqual(
      changesSearchBtn.x,
    );
    expect(Math.abs(openPrBox.y - changesSearchBtn.y)).toBeLessThanOrEqual(2);
    expect(changesSearchBtn.x + changesSearchBtn.width).toBeLessThanOrEqual(
      panelBox.x + panelBox.width,
    );
    expect(openPrBox.clipped).toBe(false);
    expect(changesSearchBtn.clipped).toBe(false);
    const openColor = app.spanStyle("text:PR #2591").color;
    await app.dispose();

    const merged = await open(fixture, {
      width: 1440,
      height: 900,
      locale: "en-US",
      colorScheme: scheme,
      platform: "web",
      storage: { scenario: "pr-merged" },
    });
    await merged.waitFor("label:Changes");
    await merged.press("label:Changes");
    await merged.waitFor("id:workspace-pr-merged");
    const mergedPrBox = merged.layout("id:workspace-pr-link")!;
    expect(mergedPrBox.clipped).toBe(false);
    const mergedColor = merged.spanStyle("text:PR #2590 · Merged").color;
    // Open (green) and Merged (purple) render with distinct theme colors in both light and dark modes.
    expect(openColor).toBeTruthy();
    expect(mergedColor).toBeTruthy();
    expect(mergedColor).not.toBe(openColor);
    await merged.dispose();
  }
});

test("Bug Review keeps findings and its own timeline collapsed until opened", async () => {
  const app = await openAt("bug-review");
  await app.waitFor("id:bug-review-badge");
  expect(app.texts().join(" ")).not.toContain("Empty input crashes");
  await app.press("id:bug-review-badge");
  await app.waitFor("text:Empty input crashes");
  await app.waitFor("text:Inspecting the parser");
  await app.press("label:Skip Bug Review");
  await app.waitUntil(() => sent(app).includes("tasks.skipBugReview"));
});
