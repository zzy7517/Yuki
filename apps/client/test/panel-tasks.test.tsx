import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// Each row of the Tasks tab says, under its title, its number, who runs it and when it last
// moved. The headless engine is the native runtime (no `Intl.RelativeTimeFormat`), where the
// line used to throw and come out empty on the macOS, Linux and Windows apps.
const sizes = [
  ["desktop", 1440, 900],
  ["tablet", 1024, 768],
  ["phone", 390, 844],
] as const;

const openRows = [
  [5, "Build the login API", "#5 · Bo · 12 minutes ago"],
  [2, "Write the login API tests", "#2 · Ada · 3 hours ago"],
  [7, "Wire up the login page", "#7 · Ada · Just now"],
] as const;

for (const [name, width, height] of sizes) {
  test(`${name}: every task row has its number, executor and time`, async () => {
    const app = await open("./fixtures/panel-tasks.tsx", {
      width,
      height,
      locale: "en-US",
    });
    await app.waitFor("text:Build the login API");
    const texts = app.texts();
    expect(texts).toContain("#2 · Ada · 3 hours ago");
    expect(texts).toContain("#5 · Bo · 12 minutes ago");
    expect(texts).toContain("#7 · Ada · Just now");
  });

  test(`${name}: task status glyph aligns with the title line and metadata aligns under the title`, async () => {
    const app = await open("./fixtures/panel-tasks.tsx", {
      width,
      height,
      locale: "en-US",
    });
    await app.waitFor("text:Build the login API");
    for (const [number, titleText, metaText] of openRows) {
      const glyph = expectPresent(app.layout(`id:panel-task-glyph-${number}`));
      const title = expectPresent(app.layout(`text:${titleText}`));
      const meta = expectPresent(app.layout(`text:${metaText}`));
      expect(glyph).not.toBeNull();
      expect(title).not.toBeNull();
      expect(meta).not.toBeNull();
      expect(
        Math.abs(glyph.y + glyph.height / 2 - (title.y + title.height / 2)),
      ).toBeLessThanOrEqual(1);
      expect(title.x).toBeGreaterThan(glyph.x + glyph.width);
      expect(Math.abs(meta.x - title.x)).toBeLessThanOrEqual(1);
    }
  });
}

// Open tasks are one list: what waits on you first, then the rest by when they last changed.
// Done and cancelled stay folded. Another group's task, and an archived one, stay out.
const openTitles = [
  "Build the login API",
  "Wire up the login page",
  "Write the login API tests",
];
const titles = [
  ...openTitles,
  "Design the login flow",
  "Sketch the error states",
  "Drop the old form",
  "Review the other group's API",
  "Review the archived notes",
];
const order = (texts: string[]) =>
  texts.filter((text) => titles.includes(text));

test("open tasks put what waits on you first, then the newest change", async () => {
  const app = await open("./fixtures/panel-tasks.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Build the login API");
  const texts = app.texts();
  expect(texts).not.toContain("This bot");
  expect(texts).not.toContain("All bots");
  expect(texts).not.toContain("Needs you first");
  expect(texts).not.toContain("Sort tasks");
  expect(texts).not.toContain("Going 1");
  expect(texts).not.toContain("Waiting 1");
  expect(texts).not.toContain("Review the other group's API");
  expect(texts).not.toContain("Review the archived notes");
  // #5 is in review (12 minutes ago), ahead of #7, which moved just now.
  expect(order(texts)).toEqual(openTitles);
  expect(texts).toContain("Completed 2");
  expect(texts).toContain("Cancelled 1");
  expect(texts).not.toContain("Design the login flow");
  expect(texts).not.toContain("Drop the old form");
});

test("done and cancelled open newest first", async () => {
  const app = await open("./fixtures/panel-tasks.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Build the login API");
  await app.press("text:Completed 2");
  expect(order(app.texts()).slice(-2)).toEqual([
    "Design the login flow",
    "Sketch the error states",
  ]);
  await app.press("text:Cancelled 1");
  expect(order(app.texts()).at(-1)).toBe("Drop the old form");
});

test("a saved sort is ignored: what waits on you still leads", async () => {
  const app = await open("./fixtures/panel-tasks.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    storage: { "yuki.tasks-panel-sort.v1": "updated" },
  });
  await app.waitFor("text:Build the login API");
  expect(app.texts()).not.toContain("Recently updated");
  expect(order(app.texts())).toEqual(openTitles);
});
