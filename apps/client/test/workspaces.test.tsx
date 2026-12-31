import { expect, open, test } from "nsh/test";

// Settings > Workspaces: each worktree with what it holds and what the rules make of it, and
// taking one away. A removal asks a word for each thing the host refuses without one, and says why
// it was kept, staying open with the question beside the answer.
const fixture = "./fixtures/workspaces.tsx";
const path = "/data/worktrees/p1/task-12";

type App = Awaited<ReturnType<typeof open>>;

async function openIt(locale = "en-US") {
  // Tall enough for every row to be on screen, which is what `shows` asks.
  const app = await open(fixture, {
    width: 1024,
    height: 1600,
    locale,
    platform: "web",
  });
  await app.waitFor("text:Fix the leak");
  return app;
}

/** The last call the host was sent, exactly. */
const sent = (app: App, call: string) => app.waitFor(`text:Sent: ${call}`);

const shows = (app: App, text: string) =>
  app.texts().some((one) => one.includes(text));

/** Waits until some text on screen has `part` in it. */
const showsSoon = (app: App, part: string) =>
  app.waitUntil(() => shows(app, part));

const dialog = "text:Remove this worktree?";

test("follows the workspaces target so pushes reach the page", async () => {
  const app = await openIt();
  // Without this subscription the host's scans and new worktrees never land (wire drops them).
  await app.waitFor("text:Watching: workspaces");
});

test("distinguishes the writable layer from the directory including shared files", async () => {
  const app = await openIt();
  const text = app.texts().join(" ");
  expect(text).toContain("LayerFS writable layer 1.0 KB");
  expect(text).toContain("Directory size 46.9 KB including shared files");
  expect(text).toContain("Directory size 11.7 KB");
  expect(text).toContain("LayerFS writable layer size unknown");
});

test("lists each worktree with what it holds and what the rules make of it", async () => {
  const app = await openIt();
  // A task's worktree: its number, its title, its machine, its branch, its path, what it holds,
  // and what the rules would do.
  for (const text of [
    "#12",
    "Fix the leak",
    "This computer",
    "yuki/task-12",
    path,
    "Nothing uncommitted",
    "every commit landed",
    "It goes: A finished task's worktree goes",
  ]) {
    expect(shows(app, text)).toBe(true);
  }
  // Work not committed, by kind, and how far ahead; kept for it.
  for (const text of [
    "1 staged, 0 unstaged, 2 untracked",
    "3 commits its base has not",
    "Work not committed",
  ]) {
    expect(shows(app, text)).toBe(true);
  }
  // Ignored files the project has no copy of are counted in the row, and keep it.
  expect(shows(app, "1 ignored files the project has no copy of")).toBe(true);
  expect(shows(app, "Ignored files the project has no copy of")).toBe(true);
  // A directory no task claims, that git cannot read: nothing is said of what it holds, only
  // that git cannot say.
  for (const text of ["Left behind", "Git would not say what is in it"]) {
    expect(shows(app, text)).toBe(true);
  }
  expect(shows(app, "Git did not say what is uncommitted")).toBe(false);
  // The row's Remove says which worktree, to a screen reader.
  await app.waitUntil(() => app.shows("label:Remove #12 Fix the leak"));
  await app.waitUntil(() => app.shows("label:Remove Left behind"));
  expect(app.shows("text:Calls: 0")).toBe(true);
});

test("says the same in Chinese", async () => {
  const app = await openIt("zh-CN");
  for (const text of [
    "工作区什么时候删",
    "任务结束就删掉它的工作区",
    "没有未提交的改动",
    "目录大小 11.7 KB",
    "LayerFS 写入层占用 1.0 KB",
    "目录大小 46.9 KB（含共享文件）",
    "LayerFS 写入层占用未知",
    "提交全部已合并",
    "会被删除：任务结束就删掉它的工作区",
    "已暂存 1，未暂存 0，未跟踪 2",
    "3 个提交还没合并",
    "还有未提交的改动",
    "1 个被忽略的文件在项目里没有副本",
    "有被忽略的文件在项目里没有副本",
    "遗留目录",
    "Git 读不出来",
  ]) {
    expect(shows(app, text)).toBe(true);
  }
});

test("a clean worktree goes on a confirm that names its path, and asks nothing else", async () => {
  const app = await openIt();
  await app.press("label:Remove #12 Fix the leak");
  await app.waitFor(dialog);
  await showsSoon(app, "It is deleted from the disk and cannot be undone.");
  expect(shows(app, path)).toBe(true);
  // Nothing in it needs a word; the branch is offered and stays by default.
  expect(app.shows("label:Delete it with its uncommitted work")).toBe(false);
  expect(app.shows("label:Delete them too")).toBe(false);
  await app.waitFor("label:Take its branch too, if it has landed");
  await app.press("label:Remove");
  await sent(app, 'workspaces.remove {"keys":["task:t1:p1"]}');
  await app.waitUntil(() => !app.shows(dialog));
});

test("work not committed needs the user's word, and a removal kept for it says so and stays open", async () => {
  const app = await openIt();
  await app.press("label:Remove #13 Rough edges");
  await app.waitFor(dialog);
  const word = "label:Delete it with its uncommitted work";
  await app.waitFor(word);
  // Without the word the host keeps it, and the dialog says why, still open.
  await app.press("label:Remove");
  await sent(app, 'workspaces.remove {"keys":["task:t2:p1"]}');
  await app.waitFor("text:Work not committed");
  expect(app.shows(dialog)).toBe(true);
  // With it, the worktree goes and the dialog closes.
  await app.press(word);
  await app.press("label:Remove");
  await sent(
    app,
    'workspaces.remove {"keys":["task:t2:p1"],"discardChanges":true}',
  );
  await app.waitUntil(() => !app.shows(dialog));
});

test("ignored files are named, and taken only on the user's word while the protection is on", async () => {
  const app = await openIt();
  await app.press("label:Remove #14 Local config");
  await app.waitFor(dialog);
  await app.waitFor(
    "text:These ignored files have no copy in the project: .env",
  );
  const word = "label:Delete them too";
  await app.waitFor(word);
  await app.press("label:Remove");
  await sent(app, 'workspaces.remove {"keys":["task:t3:p1"]}');
  await app.waitFor("text:Ignored files the project has no copy of");
  expect(app.shows(dialog)).toBe(true);
  await app.press(word);
  await app.press("label:Remove");
  await sent(
    app,
    'workspaces.remove {"keys":["task:t3:p1"],"discardIgnoredFiles":true}',
  );
  await app.waitUntil(() => !app.shows(dialog));
});

test("with the protection off, the files are named and no word is asked", async () => {
  const app = await openIt();
  await app.press("label:Ignored files keep it");
  await sent(app, 'workspaces.setSettings {"keepIgnoredFiles":false}');
  await app.press("label:Remove #14 Local config");
  await app.waitFor(
    "text:These ignored files have no copy in the project: .env",
  );
  expect(app.shows("label:Delete them too")).toBe(false);
  await app.press("label:Remove");
  await sent(app, 'workspaces.remove {"keys":["task:t3:p1"]}');
  await app.waitUntil(() => !app.shows(dialog));
});

test("a directory git cannot read goes as plain files only on the user's word", async () => {
  const app = await openIt();
  await app.press("label:Remove Left behind");
  await app.waitFor(dialog);
  const word = "label:Delete everything in it, unchecked";
  await app.waitFor(word);
  await showsSoon(app, "Git cannot read this directory");
  // No branch is offered for a directory no task claims.
  expect(app.shows("label:Take its branch too, if it has landed")).toBe(false);
  await app.press("label:Remove");
  await sent(
    app,
    'workspaces.remove {"keys":["leftover:local:/data/worktrees/p1/task-9"]}',
  );
  await app.waitFor("text:Git would not say what is in it");
  expect(app.shows(dialog)).toBe(true);
  await app.press(word);
  await app.press("label:Remove");
  await sent(
    app,
    'workspaces.remove {"keys":["leftover:local:/data/worktrees/p1/task-9"],"discardChanges":true}',
  );
  await app.waitUntil(() => !app.shows(dialog));
});

test("cleanup history moves between recorded runs without requesting a cleanup", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 1600,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/history",
  });
  await app.waitFor("label:View history");
  await app.press("label:View history");
  await app.waitFor("label:0 removed, 0 kept, 1 failed");
  expect(shows(app, "4s")).toBe(true);
  await app.press("label:0 removed, 0 kept, 1 failed");
  await app.waitFor("text:Directory busy");
  expect(app.enabled("label:Previous item")).toBe(false);
  await app.press("label:Next item");
  await app.waitFor("text:task:1");
  expect(shows(app, "Directory busy")).toBe(false);
  expect(app.enabled("label:Next item")).toBe(false);
  await app.press("label:Previous item");
  await app.waitFor("text:Directory busy");
  await app.press("label:Back");
  await app.waitFor("label:1 removed, 0 kept, 0 failed");
  await app.press("label:Close");
  await app.waitFor("text:Calls: 0");
});

test("a single host keeps per-worktree actions and hides shared cleanup controls", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/remote",
  });
  await app.waitFor("label:Remove #15 Remote fix");
  expect(app.texts()).not.toContain("Fix the leak");
  expect(app.texts()).not.toContain("When a worktree goes");
  expect(app.texts()).not.toContain("View history");
  expect(shows(app, "Select All hosts")).toBe(true);
  await app.press("label:Remove #15 Remote fix");
  await app.waitFor(dialog);
  await app.press("label:Remove");
  await sent(app, 'workspaces.remove {"keys":["task:t4:p1"]}');
  await app.press("label:View global cleanup");
  await app.waitFor("text:When a worktree goes");
  expect(app.texts()).toContain("Calls: 1");
  await app.press("label:Scan connected hosts");
  await sent(app, "workspaces.scan {}");
  await app.press("label:Apply cleanup rules now");
  await sent(app, "workspaces.runNow {}");
  app.dispose();
});

test("shows LayerFS mount slots, row mount badges, and safely unmounts finished mounts", async () => {
  // Without LayerFS slots on any machine, no redundant slot group appears.
  const plain = await openIt();
  expect(plain.shows("id:workspaces-layerfs-slots")).toBe(false);
  plain.dispose();

  const app = await open(fixture, {
    width: 1024,
    height: 1600,
    locale: "zh-CN",
    platform: "web",
    urlScheme: "yuki://fixture/slots",
  });
  await app.waitFor("id:workspaces-layerfs-slots");
  expect(shows(app, "LayerFS 挂载：16 / 16")).toBe(true);
  expect(shows(app, "LayerFS 已挂载 · 已结束")).toBe(true);
  expect(shows(app, "LayerFS 已挂载 · 运行中")).toBe(true);
  expect(shows(app, "LayerFS 已挂载 · 空闲")).toBe(true);
  await app.press("label:卸载 This computer 上已完成的 LayerFS 挂载");
  await sent(app, 'workspaces.unmountFinished {"machineId":"local"}');
  await showsSoon(app, "LayerFS 挂载：2 / 16");
  expect(
    shows(
      app,
      "已卸载 1 个已完成挂载，快照与改动已保留 · 跳过 1 个占用中 · 跳过 1 个运行中",
    ),
  ).toBe(true);
  app.dispose();
});
