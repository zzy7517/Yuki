import { expect, open, test } from "nsh/test";

// One task page for the list and the inbox (no bar that only the inbox adds),
// opening on the newest round. A short page stays at the top. A new round is
// followed only while the reader is near the end, and another task opens on
// its own end. `./fixtures/task-page.tsx`.

const fixture = "./fixtures/task-page.tsx";
const page = "id:task-page";
const latest = "text:Round 30";
const oldest = "text:Round 01";
const widths = [1440, 1024, 390] as const;

type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
  clipped: boolean;
};
type App = Awaited<ReturnType<typeof open>>;

const box = (app: App, selector: string): Box => {
  const found = app.layout(selector);
  expect(found).not.toBeNull();
  return found!;
};

/** Whether `selector` lies whole inside the task page. */
const inView = (app: App, selector: string) => {
  const area = box(app, page);
  const one = box(app, selector);
  return (
    !one.clipped &&
    one.y >= area.y &&
    one.y + one.height <= area.y + area.height
  );
};

async function openPage(width: number, storage: Record<string, string> = {}) {
  const app = await open(fixture, {
    width,
    height: 800,
    locale: "en-US",
    platform: "web",
    storage: { mode: "page", entry: "list", length: "long", ...storage },
  });
  return app;
}

test("the list and the inbox open the same task page", async () => {
  for (const width of widths) {
    const list = await openPage(width, { entry: "list" });
    const inbox = await openPage(width, { entry: "inbox" });
    await list.waitFor(latest);
    await inbox.waitFor(latest);
    await list.waitUntil(() => inView(list, latest));
    await inbox.waitUntil(() => inView(inbox, latest));
    const marks = (app: App) =>
      app
        .texts()
        .filter(
          (text) =>
            text === "Build the login API" ||
            text === "Activity" ||
            text === "Tasks" ||
            text === "Snooze" ||
            text === "Accept and archive" ||
            text.startsWith("Round "),
        );
    expect(list.shows("label:Task actions")).toBe(true);
    expect(inbox.shows("label:Task actions")).toBe(true);
    expect(marks(list)).not.toContain("Snooze");
    expect(marks(list)).not.toContain("Accept and archive");
    expect(marks(inbox)).toEqual(marks(list));
  }
});

test("a long task opens on its newest round", async () => {
  for (const width of widths) {
    const app = await openPage(width);
    await app.waitFor(latest);
    await app.waitUntil(() => inView(app, latest));
    expect(inView(app, oldest)).toBe(false);
  }
});

test("a short task stays at the top", async () => {
  const lead = "text:#2 · Created by Ada · 11-21 9:00 AM";
  for (const width of widths) {
    const app = await openPage(width, { length: "short" });
    await app.waitFor(lead);
    await app.waitUntil(() => {
      const area = app.layout(page);
      const line = app.layout(lead);
      return (
        area !== null &&
        line !== null &&
        !line.clipped &&
        line.y >= area.y &&
        line.y - area.y < 80
      );
    });
  }
});

test("near the end, a new round is followed", async () => {
  for (const width of widths) {
    const app = await openPage(width);
    await app.waitFor(latest);
    await app.waitUntil(() => inView(app, latest));
    await app.press("label:Add a round");
    await app.waitFor("text:Round 31");
    await app.waitUntil(() => inView(app, "text:Round 31"));
  }
});

test("scrolled up, a new round does not pull the page down", async () => {
  for (const width of widths) {
    const app = await openPage(width);
    await app.waitFor(latest);
    await app.waitUntil(() => inView(app, latest));
    await app.scroll(page, -400);
    await app.wait(100);
    const heading = Array.from({ length: 30 }, (_, index) => {
      const n = String(30 - index).padStart(2, "0");
      return `Round ${n}`;
    }).find((label) => inView(app, `text:${label}`));
    expect(heading).toBeDefined();
    const before = box(app, `text:${heading}`);
    await app.press("label:Add a round");
    await app.waitFor("text:Round 31");
    expect(box(app, `text:${heading}`).y).toBe(before.y);
    expect(inView(app, "text:Round 31")).toBe(false);
  }
});

test("the reading column is wider on a desktop and stays inside the page on a phone", async () => {
  const desktop = await openPage(1440);
  await desktop.waitFor(latest);
  await desktop.waitUntil(() => {
    const column = desktop.layout("id:task-column");
    return column !== null && column.width >= 896 && column.width <= 1040;
  });
  // Scrolled away from the end, the reply box stays on the bottom edge.
  await desktop.scroll(page, -400);
  await desktop.wait(100);
  const comment = box(desktop, "label:Comment");
  const frame = box(desktop, "id:task-frame");
  expect(comment.clipped).toBe(false);
  expect(comment.y + comment.height).toBeLessThanOrEqual(
    frame.y + frame.height + 1,
  );
  const gap = frame.y + frame.height - (comment.y + comment.height);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(64);
  const aligned = await openPage(1440, { length: "short" });
  await aligned.waitFor("text:Activity");
  await aligned.waitUntil(() => {
    const description = aligned.layout("text:Add POST /api/login.");
    const activity = aligned.layout("text:Activity");
    return (
      description !== null &&
      activity !== null &&
      description.x === activity.x &&
      description.x > 0
    );
  });

  const tablet = await openPage(1024);
  await tablet.waitFor(latest);
  await tablet.waitUntil(() => {
    const column = tablet.layout("id:task-column");
    return column !== null && column.width > 0 && column.width <= 1024;
  });

  const phone = await openPage(390);
  await phone.waitFor(latest);
  await phone.waitUntil(() => {
    const column = phone.layout("id:task-column");
    const area = phone.layout(page);
    return (
      column !== null &&
      area !== null &&
      column.x >= area.x &&
      column.x + column.width <= area.x + area.width + 1
    );
  });
});

test("two comments from one person are two cards, and a status change is not", async () => {
  const app = await openPage(1440, { length: "pair" });
  await app.waitFor("text:Second note");
  expect(app.count("id:comment-card")).toBe(2);
  expect(app.count("id:comment-author")).toBe(2);
  expect(app.count("id:system-event")).toBe(1);
  expect(app.texts().filter((text) => text === "Me")).toHaveLength(2);
  expect(app.texts().join("")).toContain("changed status from");
  const cards = ["text:First note", "text:Second note"].map((selector) =>
    box(app, selector),
  );
  const event = box(app, "id:system-event");
  expect(cards[0]!.y).toBeLessThan(cards[1]!.y);
  expect(cards[1]!.y + cards[1]!.height).toBeLessThanOrEqual(event.y);
});

test("a narrower chat width keeps the desktop column at 896", async () => {
  const app = await openPage(1440, { "eta.chat.width": "extra-narrow" });
  await app.waitFor(latest);
  await app.waitUntil(() => {
    const column = app.layout("id:task-column");
    return column !== null && column.width === 896;
  });
});

test("scrolled up, a new round offers a jump to the latest", async () => {
  const app = await openPage(1440);
  await app.waitFor(latest);
  await app.waitUntil(() => inView(app, latest));
  await app.scroll(page, -400);
  await app.wait(100);
  await app.press("label:Add a round");
  await app.waitFor("text:Round 31");
  expect(inView(app, "text:Round 31")).toBe(false);
  await app.waitFor("label:Jump to latest · 1");
  await app.press("label:Jump to latest · 1");
  await app.waitUntil(() => inView(app, "text:Round 31"));
});

test("another task opens on its own newest round", async () => {
  for (const width of widths) {
    const app = await openPage(width);
    await app.waitFor(latest);
    await app.waitUntil(() => inView(app, latest));
    await app.scroll(page, -400);
    await app.wait(100);
    await app.press("label:Open the other task");
    await app.waitFor("text:Other 30");
    await app.waitUntil(() => inView(app, "text:Other 30"));
    expect(app.shows(latest)).toBe(false);
  }
});

test("the inbox row of the open task stays marked", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 800,
    locale: "en-US",
    platform: "web",
    storage: { mode: "inbox" },
  });
  await app.waitFor("text:#2 Build the login API");
  expect(app.accessibility("label:#2 Build the login API")?.selected).toBe(
    true,
  );
  expect(app.accessibility("label:#3 Build the other API")?.selected).toBe(
    false,
  );
});

test("two quiet runs fold, a failed run stays, and its log reads without a step search", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 800,
    locale: "en-US",
    platform: "web",
    storage: { mode: "page", entry: "list", length: "runs" },
  });
  await app.waitFor("text:Shipped the login route.");
  const said = app.texts().join("\n");
  expect(said).toContain("2 runs");
  expect(said).toContain("Failed");
  expect(said).toContain("Retry");
  expect(app.count("id:comment-card")).toBe(1);
  expect(app.count("id:quiet-runs")).toBe(1);
  expect(app.count("id:run-row")).toBe(1);
  expect(said).not.toContain("Done");
  await app.press("label:Execution log >> nth=0");
  await app.waitFor("id:run-identity");
  expect(app.count("id:step-search")).toBe(0);
});
