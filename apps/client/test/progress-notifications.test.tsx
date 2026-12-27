import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/progress-notifications.tsx";

async function openMode(mode: string) {
  return open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    platform: "web",
    storage: { mode },
    clock: {},
  });
}

test("progress notification reveals after 300ms, survives page navigation, shows ETA, and completes in place", async () => {
  const app = await openMode("cross-page");
  expect(app.texts()).toContain("ETA sample: 1m 30s left");

  await app.press("label:Start export");
  // Hidden before 300ms reveal threshold.
  await expectPresent(app.clock).runFor(200);
  expect(app.shows("id:progress-notification-export-pdf")).toBe(false);

  // Visible after 300ms with initial "Estimating…" warmup.
  await expectPresent(app.clock).runFor(150);
  expect(app.shows("id:progress-notification-export-pdf")).toBe(true);
  expect(app.texts().some((t) => t.includes("Estimating…"))).toBe(true);

  // Survives switching to another page and updates ETA after 1s warmup.
  await app.press("label:Switch page");
  expect(app.texts()).toContain("Active page: page-b");
  expect(app.shows("id:progress-notification-export-pdf")).toBe(true);

  await expectPresent(app.clock).runFor(1100);
  await app.press("label:Advance export");
  expect(app.texts().some((t) => t.includes("50%"))).toBe(true);
  expect(app.texts().some((t) => t.includes("left"))).toBe(true);

  // Transitions in-place to Done and invokes onOpen when clicked.
  await app.press("label:Finish export");
  expect(app.texts()).toContain("Saved quarterly.pdf");
  await app.press("id:progress-notification-export-pdf");
  expect(app.texts()).toContain("Opened: 1");
  expect(app.shows("id:progress-notification-export-pdf")).toBe(false);
});

test("attachment chip renders inline progress bar without changing chip height", async () => {
  const app = await openMode("chip");
  const idleBox = app.layout("id:chip-wrap");
  expect(idleBox).toBeTruthy();

  await app.press("label:Upload 40%");
  const uploadingBox = app.layout("id:chip-wrap");
  expect(uploadingBox?.height).toBe(idleBox?.height);
  expect(app.shows("role:progressbar")).toBe(true);

  await app.press("label:Upload 85%");
  expect(app.layout("id:chip-wrap")?.height).toBe(idleBox?.height);

  await app.press("label:Upload done");
  expect(app.shows("role:progressbar")).toBe(false);
  expect(app.layout("id:chip-wrap")?.height).toBe(idleBox?.height);
});
