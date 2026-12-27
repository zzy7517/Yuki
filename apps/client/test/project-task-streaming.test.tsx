import { avatar, icon, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open } from "nsh/test";
import { test } from "./async-test";

const fixture = "./fixtures/project-task-streaming.tsx";
const side = "id:desktop-sidebar >> ";

async function sidebar(
  options: {
    scheme?: "light" | "dark";
    reducedMotion?: boolean;
    clock?: {};
  } = {},
) {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    colorScheme: options.scheme ?? "light",
    ...(options.reducedMotion !== undefined
      ? { reducedMotion: options.reducedMotion }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await app.waitFor(`${side}label:Yuki`);
  await app.waitFor(`${side}label:#219 Streaming task`);
  return app;
}

const streaming = (id: string) => `${side}id:task-streaming-${id}`;
const dot = (id: string) => `${side}id:task-status-dot-${id}`;
const glyph = (id: string) => `${side}id:task-status-glyph-${id}`;

test("executing tasks animate immediately across local, remote, and starting runs while stopped/non-executing tasks stay static", async () => {
  const app = await sidebar({ clock: {} });

  // Executing tasks (#219 local, #228 remote neon, #227 starting neon) animate immediately
  // without waiting for a text_delta event.
  expect(app.shows(streaming("t219"))).toBe(true);
  expect(app.shows(dot("t219"))).toBe(false);
  expect(app.shows(streaming("t228"))).toBe(true);
  expect(app.shows(dot("t228"))).toBe(false);
  expect(app.shows(streaming("t227"))).toBe(true);
  expect(app.shows(dot("t227"))).toBe(false);

  // #188 is still in_progress but its run completed: static TaskGlyph, never animating.
  expect(app.shows(glyph("t188"))).toBe(true);
  expect(app.shows(dot("t188"))).toBe(false);
  expect(app.shows(streaming("t188"))).toBe(false);

  // Queued, blocked, in_review keep static TaskGlyph; failed keeps static failed StatusDot.
  // Done tasks are omitted from the active sidebar work list (never shown or animated).
  expect(app.shows(glyph("t187"))).toBe(true);
  expect(app.shows(dot("t186"))).toBe(true);
  expect(app.shows(glyph("t185"))).toBe(true);
  expect(app.shows(glyph("t184"))).toBe(true);
  expect(app.shows(streaming("t183"))).toBe(false);

  // Even a stray active event for a completed in_progress task (#188) must not animate it.
  await app.press("label:188 active stale");
  expect(app.shows(streaming("t188"))).toBe(false);
  expect(app.shows(glyph("t188"))).toBe(true);
});

test("a task question pauses its sidebar ring even before usage is available", async () => {
  const app = await sidebar({ clock: {} });
  await app.press("label:228 early question");
  expect(app.shows(streaming("t228"))).toBe(false);
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.press("label:219 answer question");
  expect(app.shows(streaming("t228"))).toBe(true);
});

test("stays smoothly active across long quiet phases, pauses on explicit idle or user question, and isolates reruns", async () => {
  const app = await sidebar({ clock: {} });

  expect(app.shows(streaming("t219"))).toBe(true);

  // Repeated active events and long quiet intervals (thinking / tool execution) keep the ring
  // mounted with zero extra text layout work and never falsely time out.
  const beforeChunks = app.workCounts();
  for (let step = 0; step < 5; step++) {
    await expectPresent(app.clock).runFor(1500);
    await app.press("label:219 active r1");
    expect(app.shows(streaming("t219"))).toBe(true);
  }
  await expectPresent(app.clock).runFor(30_000);
  expect(app.shows(streaming("t219"))).toBe(true);
  const afterChunks = app.workCounts();
  expect(afterChunks.textMeasures - beforeChunks.textMeasures).toBe(0);

  // Explicit idle pauses #219 only (without affecting #228), and active resumes immediately.
  await app.press("label:219 idle r1");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);
  expect(app.shows(streaming("t228"))).toBe(true);

  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);

  // Pending native question in inbox pauses #219 to static ring; answering resumes animation.
  await app.press("label:219 ask question");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);
  await app.press("label:219 answer question");
  expect(app.shows(streaming("t219"))).toBe(true);

  // Run stops (task still in_progress, like #188) -> immediately shows static TaskGlyph.
  await app.press("label:219 complete run");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(false);
  expect(app.shows(glyph("t219"))).toBe(true);

  // Rerun starts r2 -> animates immediately; stale r1 idle does not stop r2;
  // pausing r2 is not undone by stale r1 active/idle events.
  await app.press("label:219 rerun r2");
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.press("label:219 idle r1");
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.press("label:219 idle r2");
  expect(app.shows(streaming("t219"))).toBe(false);
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(false);
  await app.press("label:219 active r2");
  expect(app.shows(streaming("t219"))).toBe(true);
});

test("unopened tasks in another expanded project animate independently and unmount cleanly when folded", async () => {
  const app = await sidebar({ clock: {} });

  // Expand omi-backend while staying on Yuki's chat (neither #219 nor #220 is opened).
  await app.press(`${side}label:Expand omi-backend`);
  await app.waitFor(`${side}label:#220 Other project task`);
  expect(app.shows(streaming("t220"))).toBe(true);
  expect(app.shows(streaming("t219"))).toBe(true);

  // Pausing #219 leaves #220 animating independently.
  await app.press("label:219 idle r1");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(streaming("t220"))).toBe(true);

  // Folding omi-backend unmounts #220 cleanly; expanding again while still active re-shows it.
  await app.press(`${side}label:Fold omi-backend`);
  expect(app.shows(streaming("t220"))).toBe(false);
  await app.press(`${side}label:Expand omi-backend`);
  await app.waitFor(`${side}label:#220 Other project task`);
  expect(app.shows(streaming("t220"))).toBe(true);

  // Explicit idle pauses #220 to static running dot, and active resumes it.
  await app.press("label:220 idle r1");
  expect(app.shows(streaming("t220"))).toBe(false);
  expect(app.shows(dot("t220"))).toBe(true);
  await app.press("label:220 active r1");
  expect(app.shows(streaming("t220"))).toBe(true);
});

test("disconnect pauses live rings and reconnect resumes still-running tasks while keeping completed tasks static", async () => {
  const app = await sidebar({ clock: {} });
  expect(app.shows(streaming("t219"))).toBe(true);
  expect(app.shows(streaming("t228"))).toBe(true);

  await app.press("label:Disconnect");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);
  expect(app.shows(streaming("t228"))).toBe(false);
  expect(app.shows(dot("t228"))).toBe(true);

  // If #219 completed while disconnected, reconnect keeps #219 static and resumes #228 immediately.
  await app.press("label:219 complete run");
  await app.press("label:Reconnect");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(glyph("t219"))).toBe(true);
  expect(app.shows(streaming("t228"))).toBe(true);
});

for (const scheme of ["light", "dark"] as const) {
  for (const reducedMotion of [false, true]) {
    test(`row geometry stays identical across state transitions (${scheme}, reducedMotion=${reducedMotion})`, async () => {
      const app = await sidebar({ scheme, reducedMotion, clock: {} });
      const row = "id:project-task-t219";
      const logo = "id:task-runtime-t219-codex";
      const title = `${side}label:#219 Streaming task >> text:Streaming task`;

      const activeRow = expectPresent(app.layout(row));
      const activeMark = expectPresent(app.layout(streaming("t219")));
      const activeLogo = expectPresent(app.layout(logo));
      const activeTitle = expectPresent(app.layout(title));

      expect(activeRow.height).toBe(space[32]);
      expect(activeMark.width).toBe(icon.sm);
      expect(activeMark.height).toBe(icon.sm);
      expect(activeLogo.width).toBe(avatar.sm);

      await app.press("label:219 idle r1");
      await expectPresent(app.clock).runFor(300);

      const pausedRow = expectPresent(app.layout(row));
      const pausedMark = expectPresent(app.layout(dot("t219")));
      const pausedLogo = expectPresent(app.layout(logo));
      const pausedTitle = expectPresent(app.layout(title));

      expect(pausedRow.width).toBe(activeRow.width);
      expect(pausedRow.height).toBe(activeRow.height);
      expect(pausedMark.width).toBe(icon.sm);
      expect(pausedMark.height).toBe(icon.sm);
      expect(pausedMark.x).toBe(activeMark.x);
      expect(pausedMark.y).toBe(activeMark.y);
      expect(pausedLogo.x).toBe(activeLogo.x);
      expect(pausedTitle.x).toBe(activeTitle.x);

      await app.press("label:219 complete run");
      const stoppedMark = expectPresent(app.layout(glyph("t219")));
      expect(stoppedMark.width).toBe(icon.sm);
      expect(stoppedMark.height).toBe(icon.sm);
      expect(expectPresent(app.layout(logo)).x).toBe(activeLogo.x);
      expect(expectPresent(app.layout(title)).x).toBe(activeTitle.x);
    });
  }
}
