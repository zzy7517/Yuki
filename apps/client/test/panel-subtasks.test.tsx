import { expect, open, test } from "nsh/test";

// Subtasks in the chat's task lists: folded under their parent until it is opened, and placed
// where the parent is, never on their own (fixtures/panel-subtasks.tsx).
const subtasks = ["Design the screens", "Build the screens", "Test on phones"];

const show = (surface: string, width = 1440, height = 900) =>
  open("./fixtures/panel-subtasks.tsx", {
    width,
    height,
    locale: "en-US",
    storage: { surface },
  });

const absent = (texts: string[], titles: string[]) => {
  for (const title of titles) {
    expect(texts).not.toContain(title);
  }
};

test("Tasks tab: subtasks stay folded, and a parent that waits on you leads", async () => {
  const app = await show("tasks");
  await app.waitFor("text:Ship the onboarding");
  const texts = app.texts();
  absent(texts, [...subtasks, "Test on Android"]);
  expect(texts).not.toContain("Needs you 1");
  expect(texts).not.toContain("Going 2");
  expect(texts).not.toContain("Waiting 1");
  expect(texts).not.toContain("This bot");
  expect(texts).toContain("1/3");
  // Folded, the parent says what in it waits on you.
  expect(texts).toContain("1 needs you");
  // #1 waits through #3 (five minutes ago), ahead of #7 (an hour ago). #8 moved more
  // recently than #7 and still follows both, because it does not wait on you.
  expect(
    texts.filter((text) =>
      [
        "Ship the onboarding",
        "Write the release notes",
        "Update the favicon",
        "Move CI to new runners",
      ].includes(text),
    ),
  ).toEqual([
    "Ship the onboarding",
    "Write the release notes",
    "Update the favicon",
    "Move CI to new runners",
  ]);
});

test("Tasks tab: opening a parent shows each subtask with its status", async () => {
  const app = await show("tasks");
  await app.waitFor("text:Ship the onboarding");
  await app.press("label:Show subtasks of Ship the onboarding");
  const texts = app.texts();
  for (const title of subtasks) {
    expect(texts).toContain(title);
  }
  expect(texts).toContain("Completed");
  expect(texts).toContain("In review");
  expect(texts).not.toContain("1 needs you");
  // A subtask with subtasks of its own is folded too, until it is opened.
  expect(texts).not.toContain("Test on Android");
  await app.press("label:Show subtasks of Test on phones");
  expect(app.texts()).toContain("Test on Android");

  await app.press("label:Hide subtasks of Ship the onboarding");
  absent(app.texts(), subtasks);
});

test("Tasks tab: a subtask listed without its parent brings the parent, open", async () => {
  const app = await show("tasks");
  await app.waitFor("text:Move CI to new runners");
  expect(app.texts()).toContain("Port the test jobs");
});

test("Tasks tab: a parent is placed by its newest subtask", async () => {
  const app = await show("tasks");
  await app.waitFor("text:Ship the onboarding");
  // #1 itself last moved 5 hours ago; #3, five minutes ago, is what the row says.
  expect(app.texts()).toContain("#1 · Ada · 5 minutes ago");
});

test("Context tab: one row per parent, its subtasks and their statuses when opened", async () => {
  const app = await show("context");
  await app.waitFor("text:Ship the onboarding");
  absent(app.texts(), subtasks);
  expect(app.texts()).toContain("1/3");
  await app.press("label:Show subtasks of Ship the onboarding");
  const texts = app.texts();
  for (const title of subtasks) {
    expect(texts).toContain(title);
  }
  expect(texts).toContain("Completed");
  expect(texts).toContain("In review");
});

test("phone info sheet lists the conversation and not its tasks", async () => {
  const app = await show("phone", 390, 844);
  await app.waitFor("text:Website");
  const texts = app.texts();
  expect(texts).toContain("~/srv/website");
  // The sheet names the conversation and its directory. #133 took the members off it — they are
  // the sidebar's and the composer's — and the panel keeps the conversation-level note alone.
  expect(texts).toContain("Nothing is waiting for you");
  absent(texts, ["Members", "No members yet"]);
  // #112 took tasks off this sheet. Folding stays on the Tasks and Context tabs above.
  absent(texts, [
    "Ship the onboarding",
    ...subtasks,
    "Test on Android",
    "Write the release notes",
    "Move CI to new runners",
  ]);
  expect(app.shows("label:Show subtasks of Ship the onboarding")).toBe(false);
});
