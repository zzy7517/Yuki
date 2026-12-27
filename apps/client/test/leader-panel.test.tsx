import { icon, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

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
    urlScheme: `yuki://fixture/direct-project-single-leader-global-home-bound-leader-panel-${
      mode
    }/`,
  });
const tasks = "id:leader-tasks >> ";
test("global tasks use proposal origin across projects and workers, update and open the existing detail", async () => {
  const app = await show();
  await app.waitFor(`${tasks}text:Prepare release notes`);
  expect(app.shows(`${tasks}text:Review API schema`)).toBe(true);
  for (const title of ["Manual task", "Linked later", "Ship the header"]) {
    expect(app.shows(tasks + "text:" + title)).toBe(false);
  }
  // Needs-you review tasks sit above running tasks; completed and archived tasks fold into one footer.
  expect(
    expectPresent(app.layout(`${tasks}text:Review API schema`)).y,
  ).toBeLessThan(
    expectPresent(app.layout(`${tasks}text:Prepare release notes`)).y,
  );
  expect(app.shows(`${tasks}text:Update dependencies`)).toBe(false);
  expect(app.shows(`${tasks}text:Past release`)).toBe(false);
  await app.press(`${tasks}label:Completed 1 · Archived 1`);
  await app.waitFor(`${tasks}text:Update dependencies`);
  expect(app.shows(`${tasks}text:Past release`)).toBe(true);
  expect(
    expectPresent(app.layout(`${tasks}text:Update dependencies`)).y,
  ).toBeGreaterThan(
    expectPresent(app.layout(`${tasks}text:Prepare release notes`)).y,
  );
  await app.press("label:Complete release");
  await app.waitUntil(
    () =>
      app.shows(`${tasks}label:Completed 2 · Archived 1`) &&
      expectPresent(app.layout(`${tasks}text:Prepare release notes`)).y >
        expectPresent(app.layout(`${tasks}text:Review API schema`)).y,
  );
  await app.type("id:editor", "main draft");
  await app.press(`${tasks}text:Prepare release notes`);
  await app.waitFor("text:Prepare the release");
  await app.press("label:Back");
  await app.waitFor("id:task-page");
  await app.press("id:desktop-sidebar >> label:Leader");
  await app.waitFor("id:leader-tasks");
  expect(app.texts().join(" ")).toContain("main draft");
});
const mark = (id: string, runtime: string) =>
  `${tasks}id:leader-task-runtime-${id}-${runtime}`;

test("the global Leader shows each executor, elapsed time and reassignment in the same row", async () => {
  const app = await show("leader-sync");
  await app.waitFor(`${tasks}text:Prepare release notes`);
  expect(app.shows(mark("deploy", "claude"))).toBe(true);
  expect(app.shows(mark("schema", "grok"))).toBe(true);
  expect(app.shows(`${tasks}id:leader-task-state-running-deploy`)).toBe(true);
  expect(app.shows(`${tasks}id:leader-task-state-review-schema`)).toBe(true);
  expect(app.shows(`${tasks}text:Claude Code`)).toBe(false);
  const release = `${
    tasks
  }label:Prepare release notes · Running · #487 · site · Claude Code · 6 min`;
  expect(app.accessibility(release)?.role).toBe("button");
  expect(app.shows(`${release} >> text:6m`)).toBe(true);
  expect(app.shows(`${tasks}text:2h`)).toBe(true);
  await app.press(`${tasks}label:Completed 1 · Archived 1`);
  await app.waitFor(`${tasks}text:Update dependencies`);
  expect(app.shows(mark("finished", "codex"))).toBe(true);
  expect(app.shows(`${tasks}text:4d`)).toBe(true);
  expect(app.shows(`${tasks}text:Past release`)).toBe(true);
  expect(app.shows(mark("old", "claude"))).toBe(true);
  expect(app.shows(`${tasks}text:7d`)).toBe(true);

  await app.press("label:Reassign release");
  await app.waitFor(mark("deploy", "cursor"));
  expect(app.shows(mark("deploy", "claude"))).toBe(false);
  expect(app.shows(`${tasks}id:leader-task-state-running-deploy`)).toBe(false);
  expect(app.shows(release)).toBe(false);
  await app.press(
    `${
      tasks
    }label:Prepare release notes · Paused · #487 · site · Cursor CLI · Just now`,
  );
  await app.waitFor("text:Prepare the release");
});

test("unknown executors and unsupported runtimes align cleanly with marked rows via the fixed 16px left status slot", async () => {
  const app = await show("leader-sync");
  await app.waitFor(`${tasks}text:Check the build`);
  const marked = expectPresent(
    app.layout(`${tasks}text:Prepare release notes`),
  );
  for (const title of ["Check the build", "Check the logs"]) {
    const plain = expectPresent(app.layout(`${tasks}text:${title}`));
    expect(plain.x).toBe(marked.x);
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`a narrow Leader panel keeps the icon, long title, status, time, and 12px mark apart (${scheme})`, async () => {
    const app = await show("leader-sync", 1440, scheme);
    const title =
      "Verify the release on every supported platform before publishing the new version";
    await app.waitFor(`${tasks}text:${title}`);
    await app.drag("label:Resize panel", { x: 100 });
    const row = `${tasks}label:${title} · Paused · #477 · site · Cursor CLI · 53 min ago`;
    const stateIcon = expectPresent(
      app.layout(`${tasks}id:leader-task-state-paused-long`),
    );
    const logo = expectPresent(app.layout(mark("long", "cursor")));
    const text = expectPresent(app.layout(`${tasks}text:${title}`));
    const time = expectPresent(app.layout(`${tasks}id:leader-task-time-long`));
    const meta = expectPresent(app.layout(`${row} >> text:#477 · site`));
    const status = expectPresent(
      app.layout(`${tasks}id:leader-task-status-long`),
    );
    expect(stateIcon.clipped).toBe(false);
    expect(stateIcon.width).toBe(icon.md);
    expect(text.x).toBeGreaterThanOrEqual(stateIcon.x + stateIcon.width);
    expect(text.x + text.width).toBeLessThanOrEqual(time.x);
    expect(text.width).toBeGreaterThan(icon.sm * 8);
    expect(meta.y).toBeGreaterThanOrEqual(text.y + text.height);
    expect(status.clipped).toBe(false);
    expect(logo.clipped).toBe(false);
    expect(logo.width).toBe(icon.sm);
    expect(meta.x + meta.width).toBeLessThanOrEqual(status.x);
    expect(status.x + status.width).toBeLessThanOrEqual(logo.x);
    expect(logo.x + logo.width).toBeLessThanOrEqual(
      expectPresent(app.layout(row)).x +
        expectPresent(app.layout(row)).width -
        space[8] +
        1,
    );
  });
}

test("global Leader panel shows Tasks and Files without BTW on desktop and phone", async () => {
  const desktop = await show();
  await desktop.waitFor("id:leader-panel-tabs >> label:Tasks");
  expect(desktop.shows("id:leader-panel-tabs >> label:Files")).toBe(true);
  expect(desktop.shows("id:leader-panel-tabs >> label:BTW")).toBe(false);
  desktop.dispose();

  const phone = await show("", 390);
  await phone.waitFor("label:Conversation info");
  await phone.press("label:Conversation info");
  await phone.waitFor("id:leader-tasks");
  expect(phone.shows("label:Files")).toBe(true);
  expect(phone.shows("label:BTW")).toBe(false);
});
test("toolbar and file links share the tab and protect edits across directories", async () => {
  const app = await show();
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:Changes");
  await app.press("label:Changes");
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
  await app.waitUntil(() =>
    app.texts().join(" ").includes('"directoryId":"dir-b"'),
  );
  await app.press("id:center-tab-main");
  await app.press("text:release notes");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("draft only");
  await app.press("id:leader-panel-tabs >> label:Tasks");
  await app.press("id:center-tab-main");
  await app.press("text:release notes");
  await app.waitFor("label:File contents");
  expect(app.value("label:File contents")).toContain("draft only");
  expect(app.texts().join(" ")).toContain(
    '"conversationId":"main-site","directoryId":"dir-site"',
  );
  expect(app.texts().join(" ")).not.toContain("call:taskWorkspace.save");
});
