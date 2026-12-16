import { expect, open, test } from "nsh/test";
import { border, control, sizes } from "../src/components/tokens";

// A conversation's panel (docs/DESIGN.md §2, the conversation page): the group's state on top,
// the Context tab in the middle, a waiting question answered at the bottom; and the window's keys
// of a card that stands in for the composer (§12). How the panel looks is in the screenshots the
// progress file names, taken in a real browser.

const fixture = "./fixtures/conversation-panel.tsx";
const question = "id:question-q1";

const openAt = (scenario: string, width = 1440, locale = "en-US") =>
  open(fixture, {
    width,
    height: 1000,
    locale,
    platform: "web",
    urlScheme: `eta://fixture/${scenario}`,
  });

test("the panel opens on Context: the group's state on top, no Pending tab, what waits at the bottom", async () => {
  const app = await openAt("single");
  await app.waitFor("label:Context");
  expect(app.shows("label:Tasks")).toBe(true);
  expect(app.count("label:Pending")).toBe(0);
  // The group's state is read instead of a run of lines: there is no Activity tab to open.
  expect(app.count("label:Activity")).toBe(0);
  const status = app.layout("id:group-status")!;
  const tabs = app.layout("label:Context")!;
  const waiting = app.layout("id:panel-waiting")!;
  expect(status.y).toBeLessThan(tabs.y);
  // The middle keeps its room above the bottom, which stays whole on screen.
  expect(tabs.y + tabs.height).toBeLessThan(waiting.y);
  expect(waiting.y + waiting.height).toBeLessThanOrEqual(1000);
  // A question and a task to check.
  expect(app.texts()).toContain("2 waiting for you");
  expect(app.accessibility("id:group-status")?.name).toBe("2 waiting for you");
  // The panel lists what waits: the strip above the transcript does not point at it again.
  expect(app.count("label:Jump to question")).toBe(0);
});

test("in Chinese the panel's tabs read in Chinese, and its line says who is running", async () => {
  const app = await openAt("quiet", 1440, "zh-CN");
  await app.waitFor("label:上下文");
  expect(app.count("label:动态")).toBe(0);
  expect(app.count("label:Activity")).toBe(0);
  // Nothing waits: who is working. Ada is; Grace waits for input, which is still a turn.
  expect(app.texts()).toContain("Ada 和 Grace 在跑");
  expect(app.shows("id:panel-waiting")).toBe(false);
});

test("the tablet's drawer shows the same panel, and its close button puts it away", async () => {
  const app = await openAt("single", 834);
  await app.press("label:Panel");
  await app.waitFor(question);
  expect(app.shows("id:group-status")).toBe(true);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows(question));
});

test("a waiting question is answered in the panel, from its options, and goes", async () => {
  const app = await openAt("single");
  await app.waitFor(question);
  expect(app.shows("id:panel-waiting >> text:Waiting for you 2")).toBe(true);
  // One card of the question, in the panel: the transcript has none, its reply not being in it.
  expect(app.count(question)).toBe(1);
  await app.press("id:panel-waiting >> label:Postgres");
  await app.waitFor(
    'text:Answered q1 {"kind":"selection","selections":["Postgres"]}',
  );
  expect(app.shows(question)).toBe(false);
  // The task to check still waits.
  expect(app.shows("text:Tasks to check 1")).toBe(true);
  await app.press("id:panel-waiting >> label:#12 Implement the login API");
  await app.waitFor("text:Opened task t12");
});

test("with the panel closed the transcript's card takes the keys; open, the panel's card does and no strip points at it", async () => {
  const options = {
    width: 1440,
    height: 1000,
    locale: "en-US",
    platform: "web",
    urlScheme: "eta://fixture/onreply",
  } as const;
  const closed = await open(fixture, {
    ...options,
    storage: { "eta.panel.open": "false" },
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
    storage: { "eta.panel.open": "false" },
    urlScheme: "eta://fixture/single",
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
  await app.type("id:eta-editor", "1");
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
    storage: { "eta.panel.open": "false" },
    urlScheme: "eta://fixture/proposalonly",
  });
  await app.waitFor("id:proposal-status:op-pending");
  expect(app.count("id:proposal-status:op-pending")).toBe(1);
  await app.keyboard.press("enter");
  await app.waitFor("text:Decided op-pending approve");
});

test("however much waits, the bottom of the panel takes no more than half of it", async () => {
  const app = await openAt("crowded");
  await app.waitFor("id:panel-waiting");
  expect(app.texts()).toContain("Waiting for you 11");
  expect(app.count("id:panel-waiting >> id:question-q1")).toBe(1);
  expect(app.texts()).toContain("Tasks to check 6");
  const waiting = app.layout("id:panel-waiting")!;
  const status = app.layout("id:group-status")!;
  // The panel runs from its status line to the bottom of the window.
  expect(waiting.height).toBeLessThanOrEqual((1000 - status.y) / 2 + 1);
  expect(waiting.y + waiting.height).toBeLessThanOrEqual(1000);
  // The middle keeps the rest, and the first question is whole inside the bottom.
  const tabs = app.layout("label:Context")!;
  expect(tabs.y + tabs.height).toBeLessThan(waiting.y);
  const first = app.layout("id:panel-waiting >> id:question-q1")!;
  expect(first.y).toBeGreaterThanOrEqual(waiting.y);
  expect(first.y + first.height).toBeLessThanOrEqual(
    waiting.y + waiting.height,
  );
});

test("the desktop panel's edge button folds it to a strip and shares the header switch", async () => {
  const options = {
    width: 1440,
    height: 1000,
    locale: "en-US",
    platform: "web",
    urlScheme: "eta://fixture/single",
  } as const;
  const app = await open(fixture, options);
  await app.waitFor("label:Context");
  const edge = app.layout("id:panel-edge")!;
  const tab = app.layout("label:Context")!;
  const tasks = app.layout("label:Tasks")!;
  expect(edge.width).toBe(control.md);
  expect(edge.height).toBe(control.md);
  expect(edge.clipped).toBe(false);
  expect(tab.clipped).toBe(false);
  expect(tasks.clipped).toBe(false);
  expect(edge.x + edge.width).toBeLessThanOrEqual(tab.x);
  expect(app.accessibility("id:panel-edge")?.label).toBe("Hide panel");
  expect(app.accessibility("id:panel-edge")?.expanded).toBe(true);
  expect(app.shows("id:panel-header-toggle >> label:Hide panel")).toBe(true);
  const y = edge.y;
  await app.press("id:panel-edge");
  await app.waitFor("id:panel-strip");
  const strip = app.layout("id:panel-strip")!;
  const folded = app.layout("id:panel-edge")!;
  expect(strip.width).toBe(control.md + border.hair);
  expect(strip.width).toBeLessThan(sizes.rail);
  expect(Math.abs(folded.y - y)).toBeLessThanOrEqual(1);
  expect(folded.width).toBe(control.md);
  expect(folded.clipped).toBe(false);
  expect(folded.x).toBeGreaterThanOrEqual(strip.x);
  expect(folded.x + folded.width).toBeLessThanOrEqual(strip.x + strip.width);
  expect(app.shows("label:Context")).toBe(false);
  expect(app.shows("id:group-status")).toBe(false);
  expect(app.shows("label:Resize panel")).toBe(false);
  expect(app.accessibility("id:panel-edge")?.label).toBe("Show panel");
  expect(app.accessibility("id:panel-edge")?.expanded).toBe(false);
  expect(app.shows("id:panel-header-toggle >> label:Show panel")).toBe(true);
  expect(app.storage()["eta.panel.open"]).toBe("false");
  await app.press("id:panel-header-toggle >> label:Show panel");
  await app.waitFor("label:Context");
  expect(app.shows("id:panel-strip")).toBe(false);
  expect(app.accessibility("id:panel-edge")?.label).toBe("Hide panel");
  await app.press("id:panel-header-toggle >> label:Hide panel");
  await app.waitFor("id:panel-strip");
  const stored = app.storage();
  app.dispose();
  const again = await open(fixture, { ...options, storage: stored });
  await again.waitFor("id:panel-strip");
  expect(again.shows("label:Context")).toBe(false);
  await again.press("id:panel-edge");
  await again.waitFor("label:Context");
  expect(again.storage()["eta.panel.open"]).toBe("true");
});

test("in Chinese the edge button reads 收起面板 and does not cover the tab", async () => {
  const app = await openAt("quiet", 1440, "zh-CN");
  await app.waitFor("label:上下文");
  const edge = app.layout("id:panel-edge")!;
  const tab = app.layout("label:上下文")!;
  expect(app.accessibility("id:panel-edge")?.label).toBe("收起面板");
  expect(tab.clipped).toBe(false);
  expect(edge.clipped).toBe(false);
  expect(edge.x + edge.width).toBeLessThanOrEqual(tab.x);
});

for (const skin of ["win98", "xp"] as const) {
  test(`${skin}: the panel's own button stays on the panel, not only in the caption`, async () => {
    const app = await open(fixture, {
      width: 1440,
      height: 1000,
      locale: "en-US",
      platform: "web",
      urlScheme: `eta://fixture/single?skin=${skin}`,
    });
    await app.waitFor("id:panel-strip");
    expect(app.shows("id:fixture-caption")).toBe(true);
    expect(app.shows("id:fixture-caption >> id:panel-edge")).toBe(false);
    expect(app.shows("id:panel-edge")).toBe(true);
    expect(app.shows("label:Context")).toBe(false);
    expect(app.accessibility("id:panel-edge")?.label).toBe("Show panel");
    expect(app.shows("id:fixture-caption >> label:Show panel")).toBe(true);
    await app.press("id:panel-edge");
    await app.waitFor("label:Context");
    expect(app.shows("id:panel-strip")).toBe(false);
    expect(app.shows("id:fixture-caption >> id:panel-edge")).toBe(false);
    expect(app.shows("id:panel-edge")).toBe(true);
    expect(app.storage()["eta.panel.explorer.open"]).toBe("true");
    expect(app.storage()["eta.panel.open"]).toBe(undefined);
    const edge = app.layout("id:panel-edge")!;
    const tab = app.layout("label:Context")!;
    expect(edge.clipped).toBe(false);
    expect(tab.clipped).toBe(false);
    expect(edge.x + edge.width).toBeLessThanOrEqual(tab.x);
    await app.press("id:fixture-caption >> label:Hide panel");
    await app.waitFor("id:panel-strip");
    expect(app.accessibility("id:panel-edge")?.label).toBe("Show panel");
    expect(app.storage()["eta.panel.explorer.open"]).toBe("false");
  });
}

test("a tablet drawer and a phone info page do not gain the panel edge button", async () => {
  const tablet = await openAt("single", 834);
  expect(tablet.shows("id:panel-edge")).toBe(false);
  expect(tablet.shows("id:panel-strip")).toBe(false);
  await tablet.press("label:Panel");
  await tablet.waitFor("label:Close");
  expect(tablet.shows("id:panel-edge")).toBe(false);
  expect(tablet.shows("label:Context")).toBe(true);
  await tablet.press("label:Close");
  await tablet.waitUntil(() => !tablet.shows("label:Context"));

  const phone = await openAt("single", 390);
  expect(phone.shows("id:panel-edge")).toBe(false);
  expect(phone.shows("id:panel-strip")).toBe(false);
  expect(phone.shows("label:Conversation info")).toBe(true);
});
