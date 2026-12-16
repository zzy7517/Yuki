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
  return found!;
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
  await app.scroll(messages, -20);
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
