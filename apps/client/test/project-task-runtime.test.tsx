import { expect, open, test } from "nsh/test";
import { avatar, icon, space } from "../src/components/tokens";

const fixture = "./fixtures/project-task-runtime.tsx";
const side = "id:desktop-sidebar >> ";

async function sidebar(
  options: { scheme?: "light" | "dark"; width?: number } = {},
) {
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
  // Ada's custom fox avatar is on her chat's row under the project; it must not replace the
  // Codex mark on her task's row.
  expect(app.shows(`${side}label:Ada >> text:🦊`)).toBe(true);
  expect(app.shows("id:project-task-task-codex >> text:🦊")).toBe(false);
  const status = app.layout("id:project-task-task-codex")!;
  const rail = app.layout("id:desktop-sidebar")!;
  expect(status.x - rail.x).toBe(space[40]);
  const logo = app.layout(mark("task-codex", "codex"))!;
  const title = app.layout(`${side}label:#150 Codex row >> text:Codex row`)!;
  expect(logo.width).toBe(avatar.sm);
  expect(logo.x).toBeGreaterThan(status.x);
  expect(title.x).toBeGreaterThan(logo.x + logo.width - 1);
});

test("unassigned, missing and unmarked runtimes draw no brand", async () => {
  const app = await sidebar();
  expect(app.shows("id:task-runtime-task-none-codex")).toBe(false);
  expect(app.shows("id:task-runtime-task-missing-codex")).toBe(false);
  expect(app.shows("id:task-runtime-task-nologo-acp.gemini")).toBe(false);
  expect(app.shows("id:task-runtime-task-nologo-codex")).toBe(false);
  const none = app.layout(
    `${side}label:#145 Unassigned row >> text:Unassigned row`,
  )!;
  const named = app.layout(`${side}label:#150 Codex row >> text:Codex row`)!;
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
  await app.waitUntil(() => app.shows(mark("task-codex", "codex")) === false);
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
    const row = app.layout("id:project-task-task-long")!;
    const logo = app.layout(mark("task-long", "codex"))!;
    const title = app.layout(
      `${side}label:#142 A very long task title that must ellipsize in a narrow sidebar without covering the status mark >> text:A very long task title that must ellipsize in a narrow sidebar without covering the status mark`,
    )!;
    const status = app.layout("id:project-task-task-long")!;
    expect(logo.clipped).toBe(false);
    expect(logo.width).toBe(avatar.sm);
    expect(title.x).toBeGreaterThanOrEqual(logo.x + logo.width);
    expect(title.x + title.width).toBeLessThanOrEqual(row.x + row.width + 1);
    expect(logo.x).toBeGreaterThanOrEqual(status.x + icon.sm);
    expect(row.height).toBe(space[32]);
  });
}
