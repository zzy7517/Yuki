import { avatar, icon, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { type App, expect, open, test } from "nsh/test";

const fixture = "./fixtures/project-task-runtime.tsx";
const side = "id:desktop-sidebar >> ";

async function sidebar(
  options: { scheme?: "light" | "dark"; width?: number } = {},
): Promise<App> {
  const app = await open(fixture, {
    platform: "web",
    width: options.width ?? 1440,
    height: 900,
    locale: "en-US",
    colorScheme: options.scheme ?? "light",
  });
  // The open chat is the project's historical main chat: its folder is revealed by that alone.
  await app.waitFor(`${side}label:Setsuna`);
  await app.waitFor(`${side}label:#150 Codex row`);
  return app;
}

const mark = (task: string, runtime: string) =>
  `id:task-runtime-${task}-${runtime}`;

test("project task rows show each executor runtime beside the title", async () => {
  const app = await sidebar();
  expect(app.shows(mark("task-codex", "codex"))).toBe(true);
  expect(app.shows(mark("task-claude", "claude"))).toBe(true);
  expect(app.shows(mark("task-cursor", "cursor"))).toBe(true);
  expect(app.shows(mark("task-direct", "claude"))).toBe(true);
  expect(app.shows(mark("task-prefix", "cursor"))).toBe(true);
  // The Leader is Ada on Codex; Mira's row must still be Claude.
  expect(app.shows(mark("task-claude", "codex"))).toBe(false);
  expect(app.shows(mark("task-gemini", "acp.gemini"))).toBe(true);
  expect(app.shows(mark("task-gemini", "codex"))).toBe(false);
  // Ada's custom fox avatar is on her chat's row under the project; it must not replace the
  // Codex mark on her task's row.
  expect(app.shows(`${side}label:Ada >> text:🦊`)).toBe(true);
  expect(app.shows("id:project-task-task-codex >> text:🦊")).toBe(false);
  const status = expectPresent(app.layout("id:project-task-task-codex"));
  const rail = expectPresent(app.layout("id:desktop-sidebar"));
  expect(status.x - rail.x).toBe(space[32]);
  const logo = expectPresent(app.layout(mark("task-codex", "codex")));
  const title = expectPresent(
    app.layout(`${side}label:#150 Codex row >> text:Codex row`),
  );
  expect(logo.width).toBe(icon.sm);
  expect(logo.x).toBeGreaterThan(status.x);
  expect(title.x - logo.x - logo.width).toBe(6);
});

test("unassigned, missing and unmarked runtimes draw no brand", async () => {
  const app = await sidebar();
  expect(app.shows("id:task-runtime-task-none-codex")).toBe(false);
  expect(app.shows("id:task-runtime-task-missing-codex")).toBe(false);
  expect(app.shows("id:task-runtime-task-nologo-acp.unknown")).toBe(false);
  expect(app.shows("id:task-runtime-task-nologo-codex")).toBe(false);
  const none = expectPresent(
    app.layout(`${side}label:#145 Unassigned row >> text:Unassigned row`),
  );
  const named = expectPresent(
    app.layout(`${side}label:#150 Codex row >> text:Codex row`),
  );
  expect(none.x).toBeLessThan(named.x);
});

test("reassigning a task updates its runtime mark", async () => {
  const app = await sidebar();
  expect(app.shows(mark("task-codex", "codex"))).toBe(true);
  await app.press("label:Reassign Codex task");
  await app.waitFor(mark("task-codex", "claude"));
  expect(app.shows(mark("task-codex", "codex"))).toBe(false);
});

test("dropping agent records removes marks instead of guessing a brand", async () => {
  const app = await sidebar();
  await app.press("label:Drop agents");
  await app.waitUntil(() => !app.shows(mark("task-codex", "codex")));
  expect(app.shows(mark("task-claude", "claude"))).toBe(false);
  expect(app.shows(mark("task-direct", "claude"))).toBe(false);
  // A runtime: assignee still names the runtime itself.
  expect(app.shows(mark("task-prefix", "cursor"))).toBe(true);
});

test("status, selection, hover, keyboard and opening a task stay intact", async () => {
  const app = await sidebar();
  expect(app.shows(`${side}label:#149 Claude row >> text:Failed`)).toBe(true);
  expect(app.shows("id:task-alert-task-claude")).toBe(true);
  expect(app.shows(`${side}label:#148 Cursor row >> text:Blocked`)).toBe(true);
  expect(
    app.shows(`${side}label:#147 Direct runtime row >> text:In review`),
  ).toBe(true);
  const row = `${side}label:#150 Codex row`;
  await app.hover(row);
  await app.press(row);
  await app.waitUntil(() => app.accessibility(row)?.selected === true);
  expect(app.shows("id:opened-task >> text:task-codex")).toBe(true);
  await app.press(`${side}label:#149 Claude row`);
  await app.keyboard.press("enter");
  expect(app.shows("id:opened-task >> text:task-claude")).toBe(true);
});

for (const scheme of ["light", "dark"] as const) {
  test(`narrow sidebar keeps the runtime mark and status (${scheme})`, async () => {
    const app = await sidebar({ scheme, width: 1440 });
    await app.drag("label:Resize sidebar", { x: -80 });
    const row = expectPresent(app.layout("id:project-task-task-long"));
    const logo = expectPresent(app.layout(mark("task-long", "codex")));
    const title = expectPresent(
      app.layout(
        `${side}label:#142 A very long task title that must ellipsize in a narrow sidebar without covering the status mark >> text:A very long task title that must ellipsize in a narrow sidebar without covering the status mark`,
      ),
    );
    const status = expectPresent(app.layout("id:project-task-task-long"));
    expect(logo.clipped).toBe(false);
    expect(logo.width).toBe(icon.sm);
    expect(title.x).toBeGreaterThanOrEqual(logo.x + logo.width);
    expect(title.x + title.width).toBeLessThanOrEqual(row.x + row.width + 1);
    expect(logo.x).toBeGreaterThanOrEqual(status.x + icon.sm);
    expect(row.height).toBe(26);
  });
}

const worker = (id: string) => `${side}id:rail-worker-${id}`;
const logo = (id: string, runtime: string) =>
  `${side}id:rail-runtime-${id}-${runtime}`;

test("the folded rail tracks execution, reassignment and an empty list without placeholders", async () => {
  const app = await sidebar();
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows(`${side}text:Idle project`)).toBe(false);
  expect(app.shows(`${side}text:Ada`)).toBe(false);
  expect(app.shows(logo("ada", "codex"))).toBe(true);
  await app.press("label:Reassign Codex task");
  await app.waitFor(logo("mira", "claude"));
  expect(app.shows(worker("ada"))).toBe(false);
  await app.press(worker("mira"));
  expect(app.shows("id:opened-task >> text:task-codex")).toBe(true);
  await app.press("label:Stop work");
  await app.waitUntil(() => !app.shows(worker("mira")));
  // Expand, projects, free chats and Leader are the only buttons (Settings moved to SubscriptionBar).
  expect(app.count(`${side}role:button`)).toBe(4);
  await app.press("label:Start work");
  await app.waitFor(logo("rex", "cursor"));
  await app.press(worker("rex"));
  expect(app.shows("id:opened-task >> text:chat-mirror")).toBe(true);
  await app.press("label:Stop work");
  expect(app.count(`${side}role:button`)).toBe(4);
});

test("same-name projects share one chooser per agent and distinct agents keep identical marks", async () => {
  const app = await sidebar();
  await app.press("label:Start work");
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.count(logo("ada", "codex"))).toBe(1);
  expect(app.count(logo("mira", "claude"))).toBe(1);
  expect(app.count(logo("bind-claude", "claude"))).toBe(1);
  expect(app.count(logo("rex", "cursor"))).toBe(1);
  expect(app.shows(`${side}text:Setsuna`)).toBe(false);
  expect(app.shows(`${side}text:Review`)).toBe(false);
  await app.hover(worker("ada"));
  await app.press(worker("ada"));
  await app.waitFor("text:Setsuna · ~/workspace/site · #150 Codex row");
  await app.press("text:Setsuna · ~/workspace/mirror · #151 Deploy");
  await app.waitFor("id:opened-task >> text:second");
  await app.press(worker("ada"));
  await app.press("text:Setsuna · ~/workspace/site · #150 Codex row");
  await app.waitFor("id:opened-task >> text:task-codex");
  // A handoff leaves one task for Ada and a task plus a chat for Rex.
  await app.press("label:Assign to Rex");
  await app.press(worker("ada"));
  await app.waitFor("id:opened-task >> text:second");
  await app.press(worker("rex"));
  await app.press("text:Setsuna · ~/workspace/mirror · Review");
  await app.waitFor("id:opened-task >> text:chat-mirror");
  await app.press(worker("rex"));
  await app.press("text:Setsuna · ~/workspace/site · #150 Codex row");
  await app.waitFor("id:opened-task >> text:task-codex");
  await app.press("label:Expand sidebar");
  await app.waitFor(`${side}label:#150 Codex row`);
  expect(app.shows(mark("task-codex", "cursor"))).toBe(true);
  expect(app.shows(`${side}label:Idle project`)).toBe(true);
  expect(app.shows(worker("ada"))).toBe(false);
});

for (const scheme of ["light", "dark"] as const) {
  test(`folded marks stay centered and scroll independently (${scheme})`, async () => {
    const app = await sidebar({ scheme });
    await app.press("label:Many workers");
    await app.press("label:Collapse sidebar");
    await app.waitFor("label:Expand sidebar");
    const leader = expectPresent(app.layout("id:global-leader-avatar"));
    const first = expectPresent(app.layout(logo("worker-0", "codex")));
    expect(first.width).toBe(avatar.sm);
    expect(
      Math.abs(first.x + first.width / 2 - leader.x - leader.width / 2),
    ).toBeLessThanOrEqual(1);
    const last = logo("worker-23", "codex");
    expect(expectPresent(app.layout(last)).clipped).toBe(true);
    await app.scroll(worker("worker-0"), 1500);
    expect(expectPresent(app.layout(last)).clipped).toBe(false);
    expect(expectPresent(app.layout("id:global-leader-avatar")).y).toBe(
      leader.y,
    );
    await app.press(worker("worker-23"));
    expect(app.shows("id:opened-task >> text:job-23")).toBe(true);
  });
}

test("keyboard opens a running task from the rail without creating a chat", async () => {
  const app = await sidebar();
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  // Focus returns to Expand. Tab past Projects, Free chats and Leader.
  for (let step = 0; step < 4; step++) {
    await app.keyboard.press("tab");
  }
  await app.keyboard.press("enter");
  expect(app.shows("id:opened-task >> text:task-codex")).toBe(true);
});

test("the work chooser opens and selects a task by keyboard", async () => {
  const app = await sidebar();
  await app.press("label:Start work");
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  for (let step = 0; step < 4; step++) {
    await app.keyboard.press("tab");
  }
  await app.keyboard.press("enter");
  expect(app.shows("text:Setsuna · ~/workspace/site · #150 Codex row")).toBe(
    true,
  );
  await app.keyboard.press("escape");
  await app.waitUntil(
    () => !app.shows("text:Setsuna · ~/workspace/site · #150 Codex row"),
  );
  await app.keyboard.press("enter");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.shows("id:opened-task >> text:second")).toBe(true);
});
