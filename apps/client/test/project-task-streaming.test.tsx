import { TASK_OUTPUT_CLIENT_IDLE_MS } from "@yuki/client-contracts";
import { expect, open, test } from "nsh/test";
import { avatar, icon, space } from "../src/components/tokens";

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

test("mixed states distinguish streaming, quiet running, and stopped in-progress tasks without affecting static rows", async () => {
  const app = await sidebar({ clock: {} });

  // Initially #219 and #218 are running but silent: static hollow blue ring, NOT streaming ring.
  expect(app.shows(dot("t219"))).toBe(true);
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t218"))).toBe(true);
  expect(app.shows(streaming("t218"))).toBe(false);

  // #188 is still in_progress but its run completed: static TaskGlyph, never streaming.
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

  // Start streaming on #219: ONLY #219 switches to the streaming ring.
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);
  expect(app.shows(dot("t219"))).toBe(false);
  expect(app.shows(dot("t218"))).toBe(true);
  expect(app.shows(streaming("t218"))).toBe(false);
  expect(app.shows(glyph("t188"))).toBe(true);
  expect(app.shows(streaming("t188"))).toBe(false);
});

test("continuous streaming stays smooth without re-rendering, auto-stops on silence, resumes, and handles stop->rerun isolation", async () => {
  const app = await sidebar({ clock: {} });

  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);

  // Repeated active chunks for the same run keep the ring mounted and do not trigger layout/text work.
  const beforeChunks = app.workCounts();
  for (let step = 0; step < 5; step++) {
    await app.clock!.runFor(250);
    await app.press("label:219 active r1");
    expect(app.shows(streaming("t219"))).toBe(true);
  }
  const afterChunks = app.workCounts();
  expect(afterChunks.textMeasures - beforeChunks.textMeasures).toBe(0);

  // Silence beyond the fallback window settles back to the static running hollow ring.
  await app.clock!.runFor(TASK_OUTPUT_CLIENT_IDLE_MS - 50);
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.clock!.runFor(100);
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);

  // Resumed output immediately restarts, and explicit idle stops immediately.
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.press("label:219 idle r1");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);

  // Run stops (task still in_progress, like #188) -> immediately shows static TaskGlyph.
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.press("label:219 complete run");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(false);
  expect(app.shows(glyph("t219"))).toBe(true);

  // Rerun starts r2 -> stale r1 active event is ignored; r2 active animates; stale r1 idle does not stop r2.
  await app.press("label:219 rerun r2");
  expect(app.shows(dot("t219"))).toBe(true);
  expect(app.shows(streaming("t219"))).toBe(false);
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(false);
  await app.press("label:219 active r2");
  expect(app.shows(streaming("t219"))).toBe(true);
  await app.press("label:219 idle r1");
  expect(app.shows(streaming("t219"))).toBe(true);
});

test("unopened tasks in another expanded project animate independently and unmount cleanly when folded", async () => {
  const app = await sidebar({ clock: {} });

  // Expand omi-backend while staying on Yuki's chat (neither #219 nor #220 is opened).
  await app.press(`${side}label:Expand omi-backend`);
  await app.waitFor(`${side}label:#220 Other project task`);
  expect(app.shows(dot("t220"))).toBe(true);
  expect(app.shows(streaming("t220"))).toBe(false);

  // #220 streams independently of #219.
  await app.press("label:220 active r1");
  expect(app.shows(streaming("t220"))).toBe(true);
  expect(app.shows(streaming("t219"))).toBe(false);

  // #219 starts and stops without disturbing #220.
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);
  expect(app.shows(streaming("t220"))).toBe(true);
  await app.press("label:219 idle r1");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(streaming("t220"))).toBe(true);

  // Folding omi-backend unmounts #220 cleanly; expanding again while still active re-shows it.
  await app.press(`${side}label:Fold omi-backend`);
  expect(app.shows(streaming("t220"))).toBe(false);
  await app.press(`${side}label:Expand omi-backend`);
  await app.waitFor(`${side}label:#220 Other project task`);
  expect(app.shows(streaming("t220"))).toBe(true);

  // Explicit idle stops #220.
  await app.press("label:220 idle r1");
  expect(app.shows(streaming("t220"))).toBe(false);
  expect(app.shows(dot("t220"))).toBe(true);
});

test("disconnect and reconnect clear active output without false replay", async () => {
  const app = await sidebar({ clock: {} });
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);

  await app.press("label:Disconnect");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);

  await app.press("label:Reconnect");
  expect(app.shows(streaming("t219"))).toBe(false);
  expect(app.shows(dot("t219"))).toBe(true);

  // New live output after reconnect resumes immediately.
  await app.press("label:219 active r1");
  expect(app.shows(streaming("t219"))).toBe(true);
});

for (const scheme of ["light", "dark"] as const) {
  for (const reducedMotion of [false, true]) {
    test(`row geometry stays identical across state transitions (${scheme}, reducedMotion=${reducedMotion})`, async () => {
      const app = await sidebar({ scheme, reducedMotion, clock: {} });
      const row = "id:project-task-t219";
      const logo = "id:task-runtime-t219-codex";
      const title = `${side}label:#219 Streaming task >> text:Streaming task`;

      const quietRow = app.layout(row)!;
      const quietMark = app.layout(dot("t219"))!;
      const quietLogo = app.layout(logo)!;
      const quietTitle = app.layout(title)!;

      expect(quietRow.height).toBe(space[32]);
      expect(quietMark.width).toBe(icon.sm);
      expect(quietMark.height).toBe(icon.sm);
      expect(quietLogo.width).toBe(avatar.sm);

      await app.press("label:219 active r1");
      await app.clock!.runFor(300);

      const activeRow = app.layout(row)!;
      const activeMark = app.layout(streaming("t219"))!;
      const activeLogo = app.layout(logo)!;
      const activeTitle = app.layout(title)!;

      expect(activeRow.width).toBe(quietRow.width);
      expect(activeRow.height).toBe(quietRow.height);
      expect(activeMark.width).toBe(icon.sm);
      expect(activeMark.height).toBe(icon.sm);
      expect(activeMark.x).toBe(quietMark.x);
      expect(activeMark.y).toBe(quietMark.y);
      expect(activeLogo.x).toBe(quietLogo.x);
      expect(activeTitle.x).toBe(quietTitle.x);

      await app.press("label:219 complete run");
      const stoppedMark = app.layout(glyph("t219"))!;
      expect(stoppedMark.width).toBe(icon.sm);
      expect(stoppedMark.height).toBe(icon.sm);
      expect(app.layout(logo)!.x).toBe(quietLogo.x);
      expect(app.layout(title)!.x).toBe(quietTitle.x);
    });
  }
}
