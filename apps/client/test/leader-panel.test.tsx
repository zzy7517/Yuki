import { expect, open, test } from "nsh/test";
import { avatar, icon, space } from "../src/components/tokens";

const show = (
  mode = "",
  width = 1440,
  colorScheme: "light" | "dark" = "light",
) =>
  open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    width,
    colorScheme,
    height: 900,
    locale: "en-US",
    urlScheme:
      "yuki://fixture/direct-project-single-leader-global-home-bound-leader-panel-" +
      mode +
      "/",
  });
const tasks = "id:leader-tasks >> ";
const btw = "label:Ask separately";
const ask = "label:Send request";
test("global tasks use proposal origin across projects and workers, update and open the existing detail", async () => {
  const app = await show();
  await app.waitFor(tasks + "text:Prepare release notes");
  expect(app.shows(tasks + "text:Review API schema")).toBe(true);
  for (const title of ["Manual task", "Linked later", "Ship the header"])
    expect(app.shows(tasks + "text:" + title)).toBe(false);
  // Needs-you review tasks sit above open running tasks; completed tasks fold into History.
  expect(app.layout(tasks + "text:Review API schema")!.y).toBeLessThan(
    app.layout(tasks + "text:Prepare release notes")!.y,
  );
  expect(app.shows(tasks + "text:Update dependencies")).toBe(false);
  await app.press(tasks + "label:History 1");
  await app.waitFor(tasks + "text:Update dependencies");
  expect(app.layout(tasks + "text:Update dependencies")!.y).toBeGreaterThan(
    app.layout(tasks + "text:Prepare release notes")!.y,
  );
  expect(app.shows(tasks + "text:Past release")).toBe(false);
  await app.press(tasks + "label:Archived 1");
  await app.waitFor(tasks + "text:Past release");
  await app.press("label:Complete release");
  await app.waitUntil(
    () =>
      app.shows(tasks + "label:History 2") &&
      app.layout(tasks + "text:Prepare release notes")!.y >
        app.layout(tasks + "text:Review API schema")!.y,
  );
  await app.type("id:editor", "main draft");
  await app.press(tasks + "text:Prepare release notes");
  await app.waitFor("text:Prepare the release");
  await app.press("label:Back");
  await app.waitFor("id:task-page");
  await app.press("id:desktop-sidebar >> label:Leader");
  await app.waitFor("id:leader-tasks");
  expect(app.texts().join(" ")).toContain("main draft");
});
const mark = (id: string, runtime: string) =>
  tasks + `id:leader-task-runtime-${id}-${runtime}`;

test("the global Leader shows each executor, elapsed time and reassignment in the same row", async () => {
  const app = await show("leader-sync");
  await app.waitFor(tasks + "text:Prepare release notes");
  expect(app.shows(mark("deploy", "claude"))).toBe(true);
  expect(app.shows(mark("schema", "grok"))).toBe(true);
  expect(app.shows(tasks + "id:leader-task-state-running-deploy")).toBe(true);
  expect(app.shows(tasks + "id:leader-task-state-review-schema")).toBe(true);
  expect(app.shows(tasks + "text:Claude Code")).toBe(false);
  expect(app.shows(tasks + "text:Running")).toBe(false);
  expect(app.shows(tasks + "text:In review")).toBe(false);
  const release =
    tasks +
    "label:Prepare release notes · Running · #487 · site · Claude Code · 6 min";
  expect(app.accessibility(release)?.role).toBe("button");
  expect(app.shows(release + " >> text:6 min")).toBe(true);
  expect(app.shows(tasks + "text:2 h ago")).toBe(true);
  await app.press(tasks + "label:History 1");
  await app.waitFor(tasks + "text:Update dependencies");
  expect(app.shows(mark("finished", "codex"))).toBe(true);
  expect(app.shows(tasks + "text:4d ago")).toBe(true);
  await app.press(tasks + "label:Archived 1");
  await app.waitFor(tasks + "text:Past release");
  expect(app.shows(mark("old", "claude"))).toBe(true);
  expect(app.shows(tasks + "text:7d ago")).toBe(true);

  await app.press("label:Reassign release");
  await app.waitFor(mark("deploy", "cursor"));
  expect(app.shows(mark("deploy", "claude"))).toBe(false);
  expect(app.shows(tasks + "id:leader-task-state-running-deploy")).toBe(false);
  expect(app.shows(release)).toBe(false);
  await app.press(
    tasks +
      "label:Prepare release notes · Paused · #487 · site · Cursor CLI · Just now",
  );
  await app.waitFor("text:Prepare the release");
});

test("unknown executors and unsupported runtimes leave no gap before the title", async () => {
  const app = await show("leader-sync");
  await app.waitFor(tasks + "text:Check the build");
  const marked = app.layout(tasks + "text:Prepare release notes")!;
  for (const title of ["Check the build", "Check the logs"]) {
    const plain = app.layout(tasks + "text:" + title)!;
    expect(marked.x - plain.x).toBe(avatar.sm + space[8]);
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`a narrow Leader panel keeps the mark, long title, status and time apart (${scheme})`, async () => {
    const app = await show("leader-sync", 1440, scheme);
    const title =
      "Verify the release on every supported platform before publishing the new version";
    await app.waitFor(tasks + "text:" + title);
    await app.drag("label:Resize panel", { x: 100 });
    const row =
      tasks + `label:${title} · Paused · #477 · site · Cursor CLI · 53 min ago`;
    const logo = app.layout(mark("long", "cursor"))!;
    const text = app.layout(tasks + "text:" + title)!;
    const meta = app.layout(row + " >> text:#477 · site")!;
    const status = app.layout(tasks + "id:leader-task-status-long")!;
    expect(logo.clipped).toBe(false);
    expect(logo.x).toBeGreaterThanOrEqual(app.layout(row)!.x + space[12]);
    expect(logo.width).toBe(avatar.sm);
    expect(text.x).toBeGreaterThanOrEqual(logo.x + logo.width);
    expect(text.width).toBeGreaterThan(icon.sm * 10);
    expect(meta.y).toBeGreaterThanOrEqual(text.y + text.height);
    expect(status.clipped).toBe(false);
    expect(meta.x + meta.width).toBeLessThanOrEqual(status.x);
  });
}

test("BTW keeps two turns and its own draft across tabs without sending a chat message", async () => {
  const app = await show();
  await app.waitFor("label:BTW");
  await app.type("id:editor", "main draft");
  await app.press("label:BTW");
  await app.waitFor(btw);
  await app.type(btw, "Which color?");
  await app.keyboard.press("Enter");
  await app.waitFor("text:Use cobalt.");
  await app.type(btw, "Which was it?");
  await app.press("label:Tasks");
  await app.press("label:BTW");
  expect(app.value(btw)).toBe("Which was it?");
  await app.press(ask);
  await app.waitFor("text:The same color is cobalt.");
  expect(app.texts().join(" ")).toContain("main draft");
  expect(app.texts().join(" ")).not.toContain("call:conversations.send");
});
test("BTW ignores delayed replies after the target session changes", async () => {
  const app = await show("delayed");
  await app.waitFor("label:BTW");
  await app.press("label:BTW");
  await app.waitFor(btw);
  await app.type(btw, "old question");
  await app.press(ask);
  await app.press("label:Replace BTW target");
  await app.press("label:Finish first message");
  await app.waitUntil(() => app.texts().join(" ").includes("new-session"));
  expect(app.shows("text:Use cobalt.")).toBe(false);
  expect(app.value(btw)).toBe("");
});
test("BTW retains the question on failure", async () => {
  const app = await show("failure");
  await app.waitFor("label:BTW");
  await app.press("label:BTW");
  await app.waitFor(btw);
  await app.type(btw, "question");
  await app.press(ask);
  await app.waitFor("text:Question failed");
  expect(app.value(btw)).toBe("question");
});
test("phone info has tasks and an explicit unsupported BTW state", async () => {
  const app = await show("unsupported", 390);
  await app.waitFor("label:Conversation info");
  await app.press("label:Conversation info");
  await app.waitFor("id:leader-tasks");
  await app.press("label:BTW");
  await app.waitFor("text:This session doesn’t support BTW");
  expect(app.shows(btw)).toBe(false);
  expect(app.texts().join(" ")).not.toContain("call:sessions.sideQuestion");
});
test("toolbar and file links share the tab and protect edits across directories", async () => {
  const app = await show();
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:README.md");
  await app.press("label:README.md");
  await app.waitFor("id:workspace-diff");
  await app.press("id:center-tab-main");
  await app.press("text:release notes");
  await app.waitFor("id:workspace-file");
  expect(app.shows("id:center-file-view-README.md")).toBe(true);
  await app.type("label:File contents", "draft only");
  await app.press("label:Working directories");
  await app.press("text:duo · ~/duo/b");
  await app.waitUntil(() => app.texts().includes("/workspace/duo/b"));
  await app.press("id:center-tab-main");
  await app.press("text:release notes");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("draft only");
  await app.press("label:BTW");
  await app.press("id:center-tab-main");
  await app.press("text:release notes");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("draft only");
  expect(app.texts().join(" ")).toContain(
    '"conversationId":"main-site","directoryId":"dir-site"',
  );
  expect(app.texts().join(" ")).not.toContain("call:taskWorkspace.save");
});
