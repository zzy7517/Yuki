import { expect, open, test, type WorkCounts } from "nsh/test";

// What opening, scrolling and switching a big file costs the workspace panel
// (docs/DESIGN.md §2): as many lines as the host previews (`big`), a diff as long as the
// host sends, a line far wider than the panel, the switch from one file to another and back,
// the answers that come back out of order, and the reading position a reader comes back to.
// A diff of 180 rows takes the same steps, which is what the panel and the steps cost
// whatever the file is: the big ones' numbers are that floor plus what their size adds.
//
// `app.workCounts()` counts what the app's core did — ops, commits, mount items (the views a
// commit sent the platform), layouts and text measures — and depends on the app and the steps
// alone, so these numbers mean the same on every machine and every run: a row the app renders
// at all shows up in `mountItems`, and a row it keeps out of the frame does not. Wall time is
// here too, in three parts of one click: the first row a reader can read, the whole of what
// the click drew, and the machine it ran on.

const fixture = "./fixtures/task-workspace.tsx";

const openAt = (scenario: string, width = 1440) =>
  open(fixture, {
    width,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { scenario },
  });

type App = Awaited<ReturnType<typeof openAt>>;
type Counts = WorkCounts;

/** What the steps between two readings cost: the counts, and the time they took. */
function measure(before: Counts, at: number, app: App) {
  const after = app.workCounts();
  return {
    ms: Math.round(Date.now() - at),
    ops: after.ops - before.ops,
    commits: after.commits - before.commits,
    views: after.mountItems - before.mountItems,
    layouts: after.layouts - before.layouts,
    measures: after.textMeasures - before.textMeasures,
  };
}

function report(what: string, took: Record<string, number>) {
  console.log(`${what}: ${JSON.stringify(took)}`);
}

/**
 * A click, as a reader waits for it: the milliseconds until what `readable` names is on
 * screen and can be read, then until the app is quiet and the click's whole cost is paid.
 */
async function click(app: App, selector: string, readable: string) {
  const before = app.workCounts();
  const at = Date.now();
  const pressed = app.press(selector);
  await app.waitUntil(() => app.layout(readable) !== null, { timeout: 10000 });
  const first = Date.now() - at;
  await pressed;
  return { first, ...measure(before, at, app) };
}

/** The first line of the big file, as the fixture writes it. */
const firstLine = '  const row0 = { at: 0, label: "line 0" };';

test("a diff of 180 rows: what the panel and the steps cost whatever the file is", async () => {
  // Few enough rows that the list draws every one of them: opening it is the panel's own
  // work, and scrolling it is the steps' own work, with no row coming or going.
  const app = await openAt("long");
  await app.waitFor("label:src/login.ts");
  report(
    "floor: open a 180-row diff",
    await click(app, "label:src/login.ts", "id:workspace-line-0"),
  );
  report("floor: one row", {
    height: app.layout("id:workspace-line-0")!.height,
  });
  // 20 steps of 120 points: two thirds of the way down it, so no step runs past its end.
  const before = app.workCounts();
  const at = Date.now();
  for (let i = 0; i < 20; i++) await app.scroll("id:workspace-diff", 120);
  report("floor: scroll a 180-row diff x20", measure(before, at, app));
  // A step of the scroller reuses the cells it has: a row is drawn once, as it comes into
  // view, not again on every step.
  expect(app.workCounts().mountItems - before.mountItems).toBeLessThan(1000);
});

test("8000 lines of a writable file open at once, and type", async () => {
  const app = await openAt("big");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  report(
    "open 8000 writable lines",
    await click(app, "label:src/plain.ts", "label:File contents"),
  );
  // The words of the file are in the editor, all 8000 lines of them: the last one is ended
  // by the file's own final newline.
  const words = app.value("label:File contents") ?? "";
  report("writable lines", { lines: words.split("\n").length });
  expect(words.split("\n").length).toBe(8001);

  // Typing at the end of them: one key at a time, as a reader types.
  const before = app.workCounts();
  const at = Date.now();
  await app.type("label:File contents", "abc");
  report("type 3 keys in 8000 lines", measure(before, at, app));
  expect(app.value("label:File contents")?.endsWith("abc")).toBe(true);
});

test("8000 lines of a read-only file open at once, and scroll", async () => {
  const app = await openAt("bigRead");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  report(
    "open 8000 read-only lines",
    await click(app, "label:src/plain.ts", "id:workspace-file-line-0"),
  );
  expect(app.shows(`text:${firstLine}`)).toBe(true);
  // The rows far down the file were never drawn.
  expect(app.shows("id:workspace-file-line-2000")).toBe(false);
  const before = app.workCounts();
  const at = Date.now();
  for (let i = 0; i < 20; i++) await app.scroll("id:workspace-file", 600);
  report("scroll 8000 read-only lines x20", measure(before, at, app));
  // The rows moved with the reader: the top of the file is gone and row 600's real text is drawn.
  expect(app.shows("id:workspace-file-line-0")).toBe(false);
  expect(app.shows("id:workspace-file-line-600")).toBe(true);
  expect(app.texts()).toContain(
    '  const row600 = { at: 600, label: "line 600" };',
  );
  expect(app.texts()).not.toContain(firstLine);
  report("first line drawn", {
    drawn: app.shows("id:workspace-file-line-0") ? 1 : 0,
  });
});

test("a diff as long as the host sends opens at once, and scrolls", async () => {
  const app = await openAt("big");
  await app.waitFor("label:src/big.ts");
  report(
    "open 2500-row diff",
    await click(app, "label:src/big.ts", "id:workspace-line-0"),
  );
  // The last row is thousands of points below: it is not drawn until it is scrolled to.
  report("last row drawn", {
    drawn: app.layout("id:workspace-line-2499") ? 1 : 0,
  });

  const before = app.workCounts();
  const at = Date.now();
  for (let i = 0; i < 20; i++) await app.scroll("id:workspace-diff", 600);
  report("scroll 2500-row diff x20", measure(before, at, app));
  // Recycled diff rows show the real scrolled hunk 1 lines (around list row 600 -> row1100), not frozen hunk 0 rows.
  expect(app.shows("id:workspace-line-0")).toBe(false);
  expect(app.texts()).not.toContain(firstLine);
  expect(app.texts()).toContain(
    '  const row1100 = { at: 1100, label: "line 1100" };',
  );

  // The first change, from wherever the scroller rests: where the reader asked to be.
  await app.wait(500);
  await app.press("text:First");
  expect(app.texts()).toContain("1/500");

  await app.waitUntil(() => {
    // Its row: a `-` line, the fourth of the first hunk.
    const row = app.layout("id:workspace-line-3");
    return row !== null && row.y >= 0 && row.y < 900;
  });
  expect(app.texts()).toContain('  const row3 = { at: 3, label: "line 3" };');
});

test("a line far wider than the panel keeps the code's width as it scrolls", async () => {
  const app = await openAt("bigReadWide");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  await app.press("label:src/plain.ts");
  await app.waitFor("id:workspace-file-line-0");
  // The wide line is not the first one, and the code is as wide as it all the same: the
  // sideways scroller has its width before that line is drawn.
  const top = app.layout("id:workspace-file-line-0")!;
  expect(top.width).toBeGreaterThan(4000);
  for (let i = 0; i < 20; i++) await app.scroll("id:workspace-file", 600);
  const visible = app.layout("id:workspace-file-line-600");
  expect(visible).not.toBeNull();
  expect(visible!.width).toBe(top.width);
});

test("switching from one file to another and back", async () => {
  const app = await openAt("big");
  await app.waitFor("label:src/big.ts");
  report(
    "switch A (big diff)",
    await click(app, "label:src/big.ts", "id:workspace-line-0"),
  );
  await app.press("id:workspace-back");
  await app.waitFor("label:src/small.ts");
  report(
    "switch B (small diff)",
    await click(app, "label:src/small.ts", "id:workspace-line-0"),
  );
  await app.press("id:workspace-back");
  await app.waitFor("label:src/big.ts");
  // The diff read before is drawn again from what was read, not from a blank pane.
  report(
    "switch back to A",
    await click(app, "label:src/big.ts", "id:workspace-line-0"),
  );
  expect(app.shows("id:workspace-line-0")).toBe(true);
});

test("the answers that come back out of order never show the wrong file", async () => {
  const app = await openAt("bigSlow");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  // The big file's answer is 300 ms behind the plain file's: asked for first, it lands last.
  const slow = app.press("label:src/big.ts");
  await app.wait(20);
  await app.waitFor("id:workspace-back");
  await app.press("id:workspace-back");
  await app.waitFor("label:src/plain.ts");
  await app.press("label:src/plain.ts");
  await slow.catch(() => undefined);
  await app.wait(400);
  // Whatever came last, what shows is what was asked for last, never the late diff.
  expect(app.texts()).toContain("src/plain.ts");
  expect(app.shows("id:workspace-diff")).toBe(false);
  expect(app.shows("label:File contents")).toBe(true);
});

test("a reader comes back to the line they left", async () => {
  const app = await openAt("bigRead");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  await app.press("label:src/plain.ts");
  await app.waitFor("id:workspace-file-line-0");
  for (let i = 0; i < 20; i++) await app.scroll("id:workspace-file", 600);
  // 12,000 points down a file of 20-point lines: row 600 is under their eyes, and the
  // first rows of the file are not drawn at all.
  expect(app.shows("id:workspace-file-line-600")).toBe(true);
  expect(app.shows("id:workspace-file-line-0")).toBe(false);
  expect(app.texts()).toContain(
    '  const row600 = { at: 600, label: "line 600" };',
  );
  await app.press("id:workspace-back");
  await app.waitFor("label:src/plain.ts");
  await app.press("label:src/plain.ts");
  await app.waitFor("id:workspace-file");
  // The same lines are under their eyes again: not the top of the file.
  expect(app.shows("id:workspace-file-line-600")).toBe(true);
  expect(app.shows("id:workspace-file-line-0")).toBe(false);
  expect(app.texts()).toContain(
    '  const row600 = { at: 600, label: "line 600" };',
  );
});
