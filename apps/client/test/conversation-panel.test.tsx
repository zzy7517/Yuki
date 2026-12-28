import { expectPresent } from "../../../test/expect-present";
import { expect, open } from "nsh/test";
import { test } from "./async-test";

// A conversation's panel (docs/DESIGN.md §2, the conversation page): the group's state on top,
// the Context tab in the middle, a waiting question answered at the bottom; and the window's keys
// of a card that stands in for the composer (§12). How the panel looks is in the screenshots the
// progress file names, taken in a real browser.

const fixture = "./fixtures/conversation-panel.tsx";
const question = "id:question-q1";

test("a question on a parked task stays quiet in the source chat with or without the panel", async () => {
  for (const panel of ["true", "false"]) {
    const app = await open(fixture, {
      width: 1440,
      height: 1000,
      locale: "en-US",
      platform: "web",
      urlScheme: "yuki://fixture/parked",
      storage: { "yuki.panel.open": panel },
    });
    await app.waitFor("text:Website redesign");
    expect(app.shows("id:panel-waiting")).toBe(false);
    expect(app.shows("label:Jump to question")).toBe(false);
    expect(app.shows("id:panel-header-toggle")).toBe(false);
  }
});

const openAt = (scenario: string, width = 1440, locale = "en-US") =>
  open(fixture, {
    width,
    height: 1000,
    locale,
    platform: "web",
    urlScheme: `yuki://fixture/${scenario}`,
  });

test("an ordinary chat panel shows what waits without a Context tab, task list, or duplicate status line", async () => {
  const app = await openAt("single");
  await app.waitFor("id:panel-waiting");
  expect(app.shows("id:group-status")).toBe(false);
  expect(app.shows("label:Tasks")).toBe(false);
  expect(app.shows("label:Context")).toBe(false);
  expect(app.count("label:Pending")).toBe(0);
  expect(app.count("label:Activity")).toBe(0);
  const waiting = expectPresent(app.layout("id:panel-waiting"));
  expect(waiting.y + waiting.height).toBeLessThanOrEqual(1000);
  expect(app.shows("label:Tasks to check")).toBe(false);
  // The panel lists what waits: the strip above the transcript does not point at it again.
  expect(app.count("label:Jump to question")).toBe(0);
});

test("in Chinese a quiet ordinary chat with no files, artifacts, or waiting items hides the right panel and toggle", async () => {
  const app = await openAt("quiet", 1440, "zh-CN");
  await app.waitFor("text:Website redesign");
  expect(app.shows("label:上下文")).toBe(false);
  expect(app.shows("label:任务")).toBe(false);
  expect(app.count("label:动态")).toBe(0);
  expect(app.count("label:Activity")).toBe(0);
  expect(app.shows("id:group-status")).toBe(false);
  expect(app.shows("id:panel-waiting")).toBe(false);
  expect(app.shows("id:panel-header-toggle")).toBe(false);
});

test("an ordinary chat with Files and Artifacts shows only those two tabs (defaulting to Files), and single-tab Artifacts hides the outer tab bar", async () => {
  const both = await openAt("files-artifacts");
  await both.waitFor("id:panel-header-toggle");
  expect(both.shows("label:Context")).toBe(false);
  expect(both.shows("id:group-status")).toBe(false);
  expect(both.shows("label:Files")).toBe(true);
  expect(both.shows("label:Artifacts")).toBe(true);
  expect(both.shows("id:artifact-list-panel")).toBe(false);
  await both.press("label:Artifacts");
  await both.waitFor("id:artifact-list-panel");
  both.dispose();

  const onlyArtifacts = await openAt("artifacts-only");
  await onlyArtifacts.waitFor("id:artifact-list-panel");
  expect(onlyArtifacts.shows("label:Context")).toBe(false);
  expect(onlyArtifacts.shows("id:group-status")).toBe(false);
  expect(onlyArtifacts.shows("label:Files")).toBe(false);
  expect(onlyArtifacts.shows("label:Artifacts")).toBe(false);
  onlyArtifacts.dispose();
});

test("when the open panel does not render panel-waiting (Leader inbox.review), transcript question cards still take keys", async () => {
  const app = await openAt("leader-inbox");
  await app.waitFor(question);
  expect(app.shows("id:panel-waiting")).toBe(false);
  await app.keyboard.press("2");
  await app.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["SQLite"]}',
  );
});

test("the tablet's drawer shows the same panel, and its close button puts it away", async () => {
  const app = await openAt("single", 834);
  await app.press("label:Panel");
  await app.waitFor(question);
  expect(app.shows("id:group-status")).toBe(false);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows(question));
});

test("the global Leader keeps questions and approvals actionable below all tabs", async () => {
  const app = await openAt("leader");
  await app.waitFor("id:leader-tasks");
  await app.waitFor(question);
  await app.press("label:Files");
  await app.press("id:panel-waiting >> label:Postgres");
  await app.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["Postgres"]}',
  );
  expect(app.shows("label:BTW")).toBe(false);
  await app.press("label:Tasks");
  await app.press("id:panel-waiting >> label:Create");
  await app.waitFor("text:Decided op-pending approve");
  expect(app.shows("id:panel-waiting")).toBe(false);
});

test("a waiting question is answered in the panel, from its options, and goes", async () => {
  const app = await openAt("single");
  await app.waitFor(question);
  expect(app.shows("id:panel-waiting >> text:Waiting for you 1")).toBe(true);
  // One card of the question, in the panel: the transcript has none, its reply not being in it.
  expect(app.count(question)).toBe(1);
  await app.press("id:panel-waiting >> label:Postgres");
  await app.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["Postgres"]}',
  );
  expect(app.shows(question)).toBe(false);
  expect(app.shows("text:Tasks to check 1")).toBe(false);
});

test("with the panel closed the transcript's card takes the keys; open, the panel's card does and no strip points at it", async () => {
  const options = {
    width: 1440,
    height: 1000,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/onreply",
  } as const;
  const closed = await open(fixture, {
    ...options,
    storage: { "yuki.panel.open": "false" },
  });
  await closed.waitFor(question);
  expect(closed.shows("id:panel-waiting")).toBe(false);
  await closed.keyboard.press("2");
  await closed.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["SQLite"]}',
  );

  const opened = await open(fixture, options);
  await opened.waitFor("id:panel-waiting >> id:question-q1");
  // Asked in a reply on screen, the transcript keeps its card; the panel lists it too.
  expect(opened.count(question)).toBe(2);
  expect(opened.count("label:Jump to question")).toBe(0);
  await opened.keyboard.press("1");
  await opened.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["Postgres"]}',
  );
});

test("a question with no reply in the transcript is pointed at by the strip only while the panel is closed", async () => {
  const closed = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "en-US",
    platform: "web",
    storage: { "yuki.panel.open": "false" },
    urlScheme: "yuki://fixture/single",
  });
  await closed.waitFor("label:Jump to question");
  await closed.press("label:Jump to question");
  // Nowhere in the transcript to take the reader: the dialog answers it.
  await closed.waitFor("text:Send answer");
});

test("a digit picks that option, and Enter picks nothing when one answer is awaited", async () => {
  const app = await openAt("single");
  await app.waitFor(question);
  await app.keyboard.press("enter");
  expect(app.shows("text:Nothing answered")).toBe(true);
  await app.keyboard.press("2");
  await app.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["SQLite"]}',
  );
});

test("Esc answers No answer", async () => {
  const app = await openAt("single");
  await app.waitFor(question);
  await app.keyboard.press("escape");
  await app.waitFor('text:Answered q1 {"kind":"none"}');
});

test("Esc goes to an open dialog first, and the question keeps waiting", async () => {
  const app = await openAt("single");
  await app.waitFor(question);
  await app.press("label:Open dialog");
  await app.waitFor("text:A dialog is open");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:A dialog is open"));
  expect(app.shows("text:Nothing answered")).toBe(true);
  expect(app.shows(question)).toBe(true);
  // With the dialog gone, Esc is the card's.
  await app.keyboard.press("escape");
  await app.waitFor('text:Answered q1 {"kind":"none"}');
});

test("the keys wait while the composer has the focus", async () => {
  const app = await openAt("single");
  await app.waitFor(question);
  await app.type("id:editor", "1");
  await app.wait(100);
  expect(app.shows("text:Nothing answered")).toBe(true);
  await app.keyboard.press("enter");
  // The composer's Enter sent the message; the card is untouched.
  expect(app.shows("text:Nothing answered")).toBe(true);
});

test("several options are picked with digits and sent together with Enter", async () => {
  const app = await openAt("multi");
  await app.waitFor(question);
  await app.keyboard.press("1");
  await app.keyboard.press("2");
  expect(app.shows("text:Nothing answered")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["Postgres","SQLite"]}',
  );
});

test("a focused control's own Enter comes before the card's", async () => {
  const app = await openAt("multi");
  await app.waitFor(question);
  await app.keyboard.press("1");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  // The first control of the page took the Enter; the selection was not sent.
  await app.waitFor("text:First pressed");
  expect(app.shows("text:Nothing answered")).toBe(true);
  expect(app.accessibility("label:Postgres")?.selected).toBe(true);
});

test("a proposal waiting takes the keys once no question does: Enter approves it, Esc declines", async () => {
  const app = await openAt("proposal");
  await app.waitFor(question);
  await app.keyboard.press("enter");
  // A question waits first: its Enter sends nothing unpicked, and the proposal is left alone.
  expect(app.shows("text:Nothing decided")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor('text:Answered q1 {"kind":"none"}');
  await app.keyboard.press("enter");
  await app.waitFor("text:Decided op-pending approve");

  const other = await openAt("proposalonly");
  await other.waitFor("id:panel-waiting");
  await other.keyboard.press("escape");
  await other.waitFor("text:Decided op-pending reject");
});

test("with the panel closed the transcript's proposal card takes the keys", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "en-US",
    platform: "web",
    storage: { "yuki.panel.open": "false" },
    urlScheme: "yuki://fixture/proposalonly",
  });
  await app.waitFor("id:proposal-status:op-pending");
  expect(app.count("id:proposal-status:op-pending")).toBe(1);
  await app.keyboard.press("enter");
  await app.waitFor("text:Decided op-pending approve");
});

test("however much waits, the bottom of the panel takes no more than half of it", async () => {
  const app = await openAt("crowded");
  await app.waitFor("id:panel-waiting");
  expect(app.texts()).toContain("Waiting for you 5");
  expect(app.count("id:panel-waiting >> id:question-q1")).toBe(1);
  expect(app.texts()).not.toContain("Tasks to check 6");
  const waiting = expectPresent(app.layout("id:panel-waiting"));
  expect(waiting.height).toBeLessThanOrEqual(501);
  expect(waiting.y + waiting.height).toBeLessThanOrEqual(1000);
  const first = expectPresent(app.layout("id:panel-waiting >> id:question-q1"));
  expect(first.y).toBeGreaterThanOrEqual(waiting.y);
  expect(first.y + first.height).toBeLessThanOrEqual(
    waiting.y + waiting.height,
  );
});

test("the desktop header switch folds and expands the panel", async () => {
  const options = {
    width: 1440,
    height: 1000,
    locale: "en-US",
    platform: "web",
    urlScheme: "yuki://fixture/single",
  } as const;
  const app = await open(fixture, options);
  await app.waitFor("id:panel-header-toggle");
  const toggle = expectPresent(app.layout("id:panel-header-toggle"));
  expect(toggle.clipped).toBe(false);
  expect(app.accessibility("label:Hide panel")?.expanded).toBe(true);
  expect(app.shows("id:panel-edge")).toBe(false);
  expect(app.shows("id:panel-strip")).toBe(false);
  const y = toggle.y;
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  const folded = expectPresent(app.layout("id:panel-header-toggle"));
  expect(Math.abs(folded.y - y)).toBeLessThanOrEqual(1);
  expect(app.shows("id:panel-waiting")).toBe(false);
  expect(app.shows("label:Resize panel")).toBe(false);
  expect(app.accessibility("label:Show panel")?.expanded).toBe(false);
  expect(app.storage()["yuki.panel.open"]).toBe("false");
  await app.press("label:Show panel");
  await app.waitFor("id:panel-waiting");
  expect(app.accessibility("label:Hide panel")?.expanded).toBe(true);
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  const stored = app.storage();
  app.dispose();
  const again = await open(fixture, { ...options, storage: stored });
  await again.waitFor("label:Show panel");
  expect(again.shows("id:panel-waiting")).toBe(false);
  await again.press("label:Show panel");
  await again.waitFor("id:panel-waiting");
  expect(again.storage()["yuki.panel.open"]).toBe("true");
});

test("in Chinese the header switch reads 收起面板", async () => {
  const app = await openAt("single", 1440, "zh-CN");
  await app.waitFor("id:panel-header-toggle");
  expect(app.accessibility("label:收起面板")?.expanded).toBe(true);
  expect(expectPresent(app.layout("id:panel-header-toggle")).clipped).toBe(
    false,
  );
  expect(app.shows("label:任务")).toBe(false);
  expect(app.shows("label:上下文")).toBe(false);
  expect(app.shows("id:panel-edge")).toBe(false);
});

test("a tablet drawer and a phone info page do not gain the panel edge button", async () => {
  const tablet = await openAt("single", 834);
  expect(tablet.shows("id:panel-edge")).toBe(false);
  expect(tablet.shows("id:panel-strip")).toBe(false);
  await tablet.press("label:Panel");
  await tablet.waitFor("label:Close");
  expect(tablet.shows("id:panel-edge")).toBe(false);
  expect(tablet.shows("id:panel-waiting")).toBe(true);
  expect(tablet.shows("label:Tasks")).toBe(false);
  await tablet.press("label:Close");
  await tablet.waitUntil(() => !tablet.shows("id:panel-waiting"));

  const phone = await openAt("single", 390);
  expect(phone.shows("id:panel-edge")).toBe(false);
  expect(phone.shows("id:panel-strip")).toBe(false);
  expect(phone.shows("label:Conversation info")).toBe(true);
});

test("on a phone Captain can review a proposal from another chat in place", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
    platform: "ios",
    urlScheme: "yuki://fixture/captain",
  });
  await app.waitFor("label:Review");
  await app.press("label:Review");
  await app.waitFor("id:panel-waiting >> label:Create");
  await app.press("id:panel-waiting >> label:Create");
  await app.waitFor("text:Decided op-pending approve");
  expect(app.shows("id:panel-waiting")).toBe(false);
  expect(app.shows("label:Review")).toBe(false);
});
