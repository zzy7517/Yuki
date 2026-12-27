import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// The timeline does not move the page under the reader (DESIGN §12): at its end it follows a reply
// that grows and a viewport that shrinks; higher up it keeps the reader where they are, and an
// older row arriving above never moves them; once the end is a screen away, the way back is
// offered. `./fixtures/timeline-follow.tsx`: forty turns, and buttons that grow the last reply or
// bring an older row.

const fixture = "./fixtures/timeline-follow.tsx";
const messages = "id:conversation-messages";
const back = "label:Back to the latest";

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
  return expectPresent(found);
};
/** Whether `selector` lies whole inside the message area. */
const inView = (app: App, selector: string) => {
  const area = box(app, messages);
  const one = box(app, selector);
  return (
    !one.clipped &&
    one.y >= area.y &&
    one.y + one.height <= area.y + area.height
  );
};

async function page() {
  const app = await open(fixture, { width: 1280, height: 800 });
  await app.waitFor("text:Turn 40");
  // It starts at the end, with no way back offered.
  expect(inView(app, "text:Turn 40")).toBe(true);
  expect(app.shows(back)).toBe(false);
  return app;
}

test("the outline jumps beyond the most recent twelve prompts without following new output", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    platform: "macos",
  });
  await app.waitFor("text:Turn 40");
  const rail = "id:conversation-outline";
  expect(app.count(rail)).toBe(1);
  expect(box(app, rail).x).toBeLessThan(box(app, messages).x);
  expect(box(app, "id:turn-tick-m39").width).toBe(24);
  expect(box(app, "id:turn-tick-m1").height).toBe(2);
  await app.hover("label:Prompt 2");
  await app.waitFor("id:turn-preview");
  expect(app.texts().join(" ")).toContain("Turn 3 Turn line 1");
  expect(app.texts().join(" ")).toContain("Turn 4 Turn line 1");
  await app.press("label:Prompt 2");
  await app.waitUntil(
    () => app.shows("text:Turn 3") && inView(app, "text:Turn 3"),
  );
  await app.waitUntil(() => box(app, "id:turn-tick-m3").width === 24);
  await app.press("label:Grow last");
  expect(inView(app, "text:Turn 3")).toBe(true);
  await app.press(back);
  await app.waitFor("text:More 1");
  await app.waitUntil(() => box(app, "id:turn-tick-m39").width === 24);
  app.dispose();
});

test("the bottom fade appears above more content and clears on returning to the end", async () => {
  const app = await page();
  const fade = "id:timeline-bottom-fade";
  expect(app.shows(fade)).toBe(false);
  await app.scroll(messages, -300);
  await app.waitFor(fade);
  expect(expectPresent(app.layout(fade)).height).toBe(40);
  await app.press("label:Grow last");
  expect(app.shows(fade)).toBe(true);
  await app.scroll(messages, 3000);
  await app.waitUntil(() => !app.shows(fade));
  expect(inView(app, "text:More 1")).toBe(true);
  app.dispose();
});

test("at the end, a reply that grows is followed", async () => {
  const app = await page();
  await app.press("label:Grow last");
  await app.waitFor("text:More 1");
  // What grew is on screen: the list went down with it.
  expect(inView(app, "text:More 1")).toBe(true);
  await app.press("label:Grow last");
  await app.waitFor("text:More 2");
  expect(inView(app, "text:More 2")).toBe(true);
});

test("higher up, the reader is left where they are as a reply grows and as older rows arrive", async () => {
  const app = await page();
  await app.scroll(messages, -300);
  await app.wait(100);
  // The last turn that is whole on screen now, the one lowest down the reader is at.
  const heading = Array.from({ length: 40 }, (_, i) => `Turn ${40 - i}`).find(
    (selector) => inView(app, `text:${selector}`),
  );
  expect(heading).toBeDefined();
  const before = box(app, `text:${heading}`);
  await app.press("label:Grow last");
  await app.waitFor("text:More 1");
  expect(box(app, `text:${heading}`).y).toBe(before.y);
  await app.press("label:Older");
  // The older row is forty turns above the screen, where the list draws nothing: wait for the
  // app to be quiet, then the reader's turn is where it was.
  await app.wait(200);
  expect(box(app, `text:${heading}`).y).toBe(before.y);
});

test("a screen or more from the end, the way back is offered and brings the end", async () => {
  const app = await page();
  // A little way up is not a screen: nothing is offered.
  await app.scroll(messages, -200);
  await app.wait(100);
  expect(app.shows(back)).toBe(false);
  await app.scroll(messages, -900);
  await app.waitFor(back);
  await app.press(back);
  await app.waitFor(back, { state: "gone" });
  expect(app.shows(back)).toBe(false);
  expect(inView(app, "text:Turn 40")).toBe(true);
});

test("a short upward scroll pauses streaming until the reader returns to the end", async () => {
  const app = await page();
  const last = "text:Turn 40";
  const end = box(app, last).y;
  // Exceeds the 24px upward-scroll detach deadzone while staying well below one screen / readThreshold.
  await app.scroll(messages, -32);
  await app.wait(250);
  const reading = box(app, last).y;
  expect(reading).toBeGreaterThan(end);
  for (let i = 1; i <= 3; i++) {
    await app.press("label:Grow last");
    await app.waitFor(`text:More ${i}`);
    await app.wait(200);
    expect(box(app, last).y).toBe(reading);
  }
  await app.scroll(messages, 3000);
  await app.wait(200);
  await app.press("label:Grow last");
  await app.waitFor("text:More 4");
  expect(inView(app, "text:More 4")).toBe(true);
});

test("opening the live thinking panel keeps the header still, then resumes following new thinking steps until scrolled up", async () => {
  const app = await page();
  await app.press("label:Start thinking");
  await app.waitFor("id:process-window");
  expect(inView(app, "id:process-window")).toBe(true);

  const beforeOpen = box(app, "label:Thinking process").y;
  await app.press("label:Thinking process");
  await app.wait(300);
  // DESIGN §12: opening a fold does not jump the clicked row out of view.
  expect(box(app, "label:Thinking process").y).toBe(beforeOpen);

  // Subsequent thinking process growth resumes following to the bottom.
  await app.press("label:Thinking step");
  await app.waitFor("text:Thinking note 1");
  await app.wait(100);
  expect(inView(app, "id:process-window")).toBe(true);

  await app.press("label:Thinking step");
  await app.waitFor("text:Thinking note 2");
  await app.wait(100);
  expect(inView(app, "id:process-window")).toBe(true);

  // Manually scrolling up stops following subsequent thinking updates.
  await app.scroll(messages, -300);
  await app.wait(150);
  const anchor = box(app, "text:Thinking note 1").y;
  await app.press("label:Thinking step");
  await app.wait(200);
  expect(box(app, "text:Thinking note 1").y).toBe(anchor);
});

test("sending a message from higher up follows the arriving reply and thinking updates until scrolled up", async () => {
  const app = await page();
  await app.scroll(messages, -400);
  await app.wait(150);

  await app.type("role:textbox", "Check this issue");
  await app.press("label:Send");
  await app.waitFor("id:process-window");
  await app.wait(200);
  expect(inView(app, "id:process-window")).toBe(true);

  await app.press("label:Thinking step");
  await app.waitFor("text:Thinking note 1");
  await app.wait(100);
  expect(inView(app, "id:process-window")).toBe(true);

  await app.scroll(messages, -300);
  await app.wait(150);
  const anchor = box(app, "text:Check this issue").y;
  await app.press("label:Thinking step");
  await app.wait(200);
  expect(box(app, "text:Check this issue").y).toBe(anchor);
});

test("clicking in the timeline during streaming does not permanently stop following thinking updates", async () => {
  const app = await page();
  await app.press("label:Start thinking");
  await app.waitFor("id:process-window");

  // Trigger holdFollow via a press inside the timeline (open and immediately close the panel so
  // content height is unchanged), then stream inside the hold window followed by another update.
  await app.press("label:Thinking process");
  await app.press("label:Thinking process");
  await app.press("label:Thinking step");
  await app.wait(250);
  await app.press("label:Thinking step");
  await app.waitFor("text:Thinking note 2");
  await app.wait(100);
  expect(inView(app, "id:process-window")).toBe(true);
});

test("streaming thinking text inside an expanded process window stays scrolled to the latest lines", async () => {
  const app = await page();
  await app.press("label:Start thinking");
  await app.waitFor("id:process-window");
  await app.press("label:Stream thought");
  await app.waitFor("id:process-window >> text:Thinking…");
  await app.press("label:Thinking process");
  await app.scroll(messages, 500);
  await app.wait(150);
  await app.press("label:Thinking");
  await app.wait(100);

  const windowBox = () => box(app, "id:process-window");
  for (let i = 2; i <= 4; i++) {
    await app.press("label:Stream thought");
    await app.wait(100);
  }
  const thoughtText = app.texts().find((t) => t.startsWith("Thought chunk 1"));
  expect(thoughtText).toBeDefined();
  const thoughtBox = box(app, `text:${thoughtText}`);
  // The bottom of the growing thought block stays inside the process window.
  expect(thoughtBox.y + thoughtBox.height).toBeLessThanOrEqual(
    windowBox().y + windowBox().height,
  );
  // And its top scrolled above the process window as it grew taller than 176px.
  expect(thoughtBox.y).toBeLessThan(windowBox().y);
});

test("sending from far up (while Back to the latest is shown) scrolls to the bottom, hides the pill, and manual scroll up restores the pill on new output", async () => {
  const app = await page();
  await app.scroll(messages, -1200);
  await app.waitFor(back);
  expect(app.shows(back)).toBe(true);

  await app.type("role:textbox", "Back to bottom on send");
  await app.press("label:Send");
  await app.waitFor("id:process-window");
  await app.waitFor(back, { state: "gone" });
  await app.wait(200);
  expect(app.shows(back)).toBe(false);
  expect(inView(app, "id:process-window")).toBe(true);

  // Subsequent streaming updates keep following without surfacing Back to the latest.
  await app.press("label:Thinking step");
  await app.waitFor("text:Thinking note 1");
  await app.wait(100);
  expect(app.shows(back)).toBe(false);
  expect(inView(app, "id:process-window")).toBe(true);

  // Manual upward scroll detaches without pulling back on thinking updates,
  // and surfaces Back to the latest once new tail output arrives.
  await app.scroll(messages, -300);
  await app.wait(150);
  const anchor = box(app, "text:Back to bottom on send").y;
  await app.press("label:Thinking step");
  await app.wait(150);
  expect(box(app, "text:Back to bottom on send").y).toBe(anchor);
  await app.press("label:Grow last");
  await app.waitFor(back);
  expect(app.shows(back)).toBe(true);
  expect(box(app, "text:Back to bottom on send").y).toBe(anchor);
});

test("sending a multi-line message (composer grows then shrinks) stays at the bottom without popping up Back to the latest", async () => {
  const app = await page();
  const initialHeight = box(app, messages).height;
  await app.type("role:textbox", "Multi-line prompt 1");
  for (let i = 2; i <= 6; i++) {
    await app.keyboard.press("shift+enter");
    await app.type("role:textbox", `Multi-line prompt ${i}`);
  }
  await app.wait(100);
  expect(box(app, messages).height).toBeLessThan(initialHeight);

  await app.press("label:Send");
  await app.waitFor("id:process-window");
  await app.wait(200);
  expect(app.shows(back)).toBe(false);
  expect(inView(app, "id:process-window")).toBe(true);

  await app.press("label:Thinking step");
  await app.waitFor("text:Thinking note 1");
  await app.wait(100);
  expect(app.shows(back)).toBe(false);
  expect(inView(app, "id:process-window")).toBe(true);
});

test("sending right after tapping inside the timeline clears tap-hold and follows the arriving reply", async () => {
  const app = await page();
  await app.press("label:Start thinking");
  await app.waitFor("id:process-window");
  // Tap inside the timeline (arms 150ms tapHolding), then send immediately.
  await app.press("label:Thinking process");
  await app.type("role:textbox", "Immediate send after tap");
  await app.press("label:Send");
  await app.waitFor("text:Immediate send after tap");
  await app.wait(250);
  expect(app.shows(back)).toBe(false);
  expect(inView(app, "text:Immediate send after tap")).toBe(true);
});
