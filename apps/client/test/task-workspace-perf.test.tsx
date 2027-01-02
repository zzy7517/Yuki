import { expectPresent } from "../../../test/expect-present";
import {
  expect,
  open,
  test,
  type ClockOptions,
  type WorkCounts,
} from "nsh/test";

// What opening, scrolling and switching a big file costs the workspace panel
// (docs/DESIGN.md §2): as many lines as the host previews (`big`), a diff as long as the
// host sends, a line far wider than the panel, the switch from one file to another and back,
// the answers that come back out of order, and the reading position a reader comes back to.
// A diff of 180 rows takes the same steps, which is what the panel and the steps cost
// whatever the file is: the big ones' numbers are that floor plus what their size adds.
//
// A file's words are in nsh's `Editor`, which keeps its own scroll: the headless steps cannot
// drag it, so a test presses the first line to focus it
// and moves through the file with the keyboard. A line of the file is on screen where its row
// lies inside the editor's box (`lineInView`); the editor reports every line's text whether or
// not it is drawn, and keeps a row it has drawn for a while after it leaves the box.
//
// `app.workCounts()` counts what the app's core did — ops, commits, mount items (the views a
// commit sent the platform), layouts and text measures — and depends on the app and the steps
// alone, so these numbers mean the same on every machine and every run: a row the app renders
// at all shows up in `mountItems`, and a row it keeps out of the frame does not. Wall time is
// here too, in three parts of one click: the first row a reader can read, the whole of what
// the click drew, and the machine it ran on.

const fixture = "./fixtures/task-workspace.tsx";

const openAt = async (scenario: string, clock: ClockOptions | null = null) =>
  open(fixture, {
    clock,
    width: 1440,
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
  await app.waitUntil(() => app.layout(readable) !== null, { timeout: 10_000 });
  const first = Date.now() - at;
  await pressed;
  return { first, ...measure(before, at, app) };
}

/** A line of the big file, as the fixture writes it, and its first one. */
const line = (at: number) =>
  `  const row${at} = { at: ${at}, label: "line ${at}" };`;
const firstLine = line(0);
const wideLine = `  const wide = "${"a".repeat(4000)}";`;

/** The editor's box, from its top edge to its bottom one. */
function viewport(app: App) {
  const box = app.layout("id:workspace-file");
  return box && { top: box.y - 1, bottom: box.y + box.height + 1 };
}

/** Whether a file's line is in the editor's viewport. */
function lineInView(app: App, text: string) {
  const row = app.layout(`text:${text}`);
  const box = viewport(app);
  if (!row || !box) {
    return false;
  }
  return row.y >= box.top && row.y + row.height <= box.bottom;
}

/** The first and the last of a file's `count` lines that are in the editor's viewport. */
function linesInView(app: App, count: number) {
  const box = viewport(app);
  if (!box) {
    return undefined;
  }
  let first = -1;
  let last = -1;
  // Only mounted lines have bounds. Avoid thousands of layout queries for virtual rows.
  const drawn = new Set(app.texts());
  for (let at = 0; at < count; at++) {
    if (!drawn.has(line(at))) {
      continue;
    }
    const row = app.layout(`text:${line(at)}`);
    if (!row || row.y < box.top || row.y + row.height > box.bottom) {
      continue;
    }
    if (first === -1) {
      first = at;
    }
    last = at;
  }
  return first === -1 ? undefined : { first, last };
}

/** A line can be pressed in both writable and read-only files. */
async function focusEditor(app: App) {
  await app.press(`text:${firstLine}`);
  await app.wait(40);
}

test("a diff of 180 rows: what the panel and the steps cost whatever the file is", async () => {
  // Finish the opening animation on the test clock. Otherwise a slow first layout
  // can charge the list's initial render window to the first scroll.
  const app = await openAt("long", {});
  await app.waitFor("label:src/login.ts");
  report(
    "floor: open a 180-row diff",
    await click(app, "label:src/login.ts", "id:workspace-line-0"),
  );
  report("floor: one row", {
    height: expectPresent(app.layout("id:workspace-line-0")).height,
  });
  // 20 steps of 120 points: two thirds of the way down it, so no step runs past its end.
  const before = app.workCounts();
  const at = Date.now();
  for (let i = 0; i < 20; i++) {
    await app.scroll("id:workspace-diff", 120);
  }
  report("floor: scroll a 180-row diff x20", measure(before, at, app));
  const row = expectPresent(app.layout("id:workspace-line-130"));
  const panel = expectPresent(app.layout("id:workspace-diff"));
  expect(row.y).toBeGreaterThanOrEqual(panel.y);
  expect(row.y + row.height).toBeLessThanOrEqual(panel.y + panel.height);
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
  await focusEditor(app);
  await app.keyboard.press("ctrl+end");
  const before = app.workCounts();
  const at = Date.now();
  await app.type("label:File contents", "abc");
  report("type 3 keys in 8000 lines", measure(before, at, app));
  await app.waitUntil(
    () => app.value("label:File contents")?.endsWith("abc") === true,
  );
});

test("8000 lines of a read-only file open at once, and scroll", async () => {
  const app = await openAt("bigRead");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  report(
    "open 8000 read-only lines",
    await click(app, "label:src/plain.ts", "id:workspace-file"),
  );
  // The words of the file are in the editor, all 8000 lines of them. (A file the host will
  // not write comes without its last line break: the panel joins the lines it was sent.)
  expect(app.value("id:workspace-file")).toBe(
    Array.from({ length: 8000 }, (_, at) => line(at)).join("\n"),
  );
  expect(lineInView(app, firstLine)).toBe(true);
  // The lines far down the file are not in view.
  expect(lineInView(app, line(2000))).toBe(false);
  await focusEditor(app);
  const before = app.workCounts();
  const at = Date.now();
  for (let i = 0; i < 20; i++) {
    await app.keyboard.press("pagedown");
  }
  report("scroll 8000 read-only lines: 20 pages", measure(before, at, app));
  // The lines moved with the reader: the top of the file is gone, and lines from further down
  // are drawn with their real text. (A page of 20 steps before took the reader 600 lines down;
  // 20 pages take them further.)
  await app.waitUntil(() => lineInView(app, line(100)) === false);
  await app.wait(200);
  const reached = expectPresent(linesInView(app, 8000));
  report("lines in view after 20 pages", reached);
  expect(reached.first).toBeGreaterThan(100);
  expect(lineInView(app, firstLine)).toBe(false);
  await app.keyboard.press("ctrl+end");
  await app.waitUntil(() => lineInView(app, line(7999)));
  expect(lineInView(app, firstLine)).toBe(false);
  report("lines in view at the end", linesInView(app, 8000) ?? {});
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
  for (let i = 0; i < 20; i++) {
    await app.scroll("id:workspace-diff", 600);
  }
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

test("a line far wider than the panel stays on one line, and the panel keeps its width", async () => {
  const app = await openAt("bigReadWide");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/plain.ts");
  await app.press("label:src/plain.ts");
  await app.waitFor("id:workspace-file");
  const width = expectPresent(app.layout("id:workspace-file")).width;
  expect(width).toBeLessThanOrEqual(
    expectPresent(app.layout("id:workspace-panel")).width,
  );
  // The wide line is in the middle of the file. It is whole, and one row: no taller than a
  // short line beside it, so it did not fold.
  expect(app.value("id:workspace-file")?.split("\n")[4000]).toBe(wideLine);
  await focusEditor(app);
  for (let page = 0; page < 400 && !lineInView(app, wideLine); page++) {
    await app.keyboard.press("pagedown");
  }
  await app.waitUntil(() => lineInView(app, wideLine));
  const row = expectPresent(app.layout(`text:${wideLine}`));
  const beside = lineInView(app, line(3999)) ? line(3999) : line(4001);
  expect(row.height).toBe(expectPresent(app.layout(`text:${beside}`)).height);
  // It scrolls sideways inside the editor: the editor is as wide as the panel as before.
  expect(expectPresent(app.layout("id:workspace-file")).width).toBe(width);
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
  await app.waitFor("id:workspace-file");
  await focusEditor(app);
  for (let page = 0; page < 100 && !lineInView(app, line(600)); page++) {
    await app.keyboard.press("pagedown");
  }
  // Some way down the file: line 600 is under their eyes, and the first line of the file is not.
  const before = expectPresent(linesInView(app, 8000));
  report("left at", before);
  expect(before.first).toBeGreaterThan(100);
  expect(before.first).toBeLessThanOrEqual(600);
  expect(before.last).toBeLessThan(3000);
  await app.press("id:workspace-back");
  await app.waitFor("label:src/plain.ts");
  await app.press("label:src/plain.ts");
  await app.waitFor("id:workspace-file");
  // The same lines are under their eyes again: not the top of the file, and the view no further
  // from where it was than half a row, the rounding of the line kept for their return.
  await app.waitUntil(() => lineInView(app, line(before.first + 2)));
  await app.wait(100);
  const again = expectPresent(linesInView(app, 8000));
  report("back at", again);
  expect(lineInView(app, firstLine)).toBe(false);
  expect(Math.abs(again.first - before.first)).toBeLessThanOrEqual(1);
});
