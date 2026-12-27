import { weight } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { faceColor } from "../src/components/face-color";
import { palette } from "../src/components/theme";

import { revealed } from "../src/pages/chat/reveal";

// A reply's actions (copy, insert) show on hover where the pointer can hover, always on a
// touch screen and in a narrow layout, and whenever the keyboard focus is inside the row
// (docs/DESIGN.md §12). How that looks is shown in the PR with a real browser.

const fixture = "./fixtures/reveal-actions.tsx";
const actions = "id:reply-actions";
const insert = "id:message-actions";
/** How visible a view is: its own opacity times that of every view around it. */
const opacity = (app: Awaited<ReturnType<typeof open>>, selector: string) =>
  expectPresent(app.viewStyle(selector)).effectiveOpacity;

test("a thing shown on hover is shown always where the pointer cannot hover or the layout is narrow", () => {
  const state = {
    canHover: false,
    narrow: false,
    hovered: false,
    focused: false,
  };
  expect(revealed(state)).toBe(true);
  expect(revealed({ ...state, canHover: true })).toBe(false);
  expect(revealed({ ...state, canHover: true, narrow: true })).toBe(true);
  expect(revealed({ ...state, canHover: true, hovered: true })).toBe(true);
  expect(revealed({ ...state, canHover: true, focused: true })).toBe(true);
});

test("with a mouse the actions stay out of sight until the pointer rests on the row, and leave with it", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    platform: "macos",
    locale: "en-US",
  });
  // In place: the row keeps its room, and only the actions are invisible.
  expect(app.shows("label:Copy")).toBe(true);
  expect(opacity(app, actions)).toBe(0);
  expect(opacity(app, insert)).toBe(0);

  await app.hover("text:The baseUrl is missing /v1.");
  expect(opacity(app, actions)).toBe(1);
  expect(app.shows("label:Retry")).toBe(false);
  expect(opacity(app, insert)).toBe(0);

  await app.hover("text:Why does the model return 401?");
  expect(opacity(app, actions)).toBe(0);
  expect(opacity(app, insert)).toBe(1);

  // The pointer leaves both rows: nothing is shown.
  await app.hover("label:Outside");
  expect(opacity(app, actions)).toBe(0);
  expect(opacity(app, insert)).toBe(0);
});

test("a touch screen, which cannot hover, shows the actions always", async () => {
  const app = await open(fixture, {
    width: 834,
    height: 900,
    platform: "ios",
    locale: "en-US",
  });
  expect(opacity(app, actions)).toBe(1);
  expect(app.shows("label:Retry")).toBe(false);
  expect(opacity(app, insert)).toBe(1);
});

test("a narrow layout shows the actions always, with a mouse too", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 900,
    platform: "macos",
    locale: "en-US",
  });
  expect(opacity(app, actions)).toBe(1);
  expect(app.shows("label:Retry")).toBe(false);
  expect(opacity(app, insert)).toBe(1);
});

test("the keyboard reaches the actions, and the focus inside the row shows them", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    platform: "macos",
    locale: "en-US",
  });
  // Tab walks the rows as a pointer never rested on them: the user's Insert, then inside the
  // reply the folded steps and Copy. Each is a stop, and the focus shows the row's actions.
  await app.keyboard.press("tab");
  expect(opacity(app, insert)).toBe(1);
  expect(opacity(app, actions)).toBe(0);
  await app.keyboard.press("tab");
  expect(opacity(app, actions)).toBe(1);
  expect(app.shows("label:Retry")).toBe(false);
  // On to the copy button, still inside the row: still shown.
  await app.keyboard.press("tab");
  expect(opacity(app, actions)).toBe(1);
  expect(app.shows("label:Retry")).toBe(false);
  // Return copies the reply.
  await app.keyboard.press("enter");
  expect(app.clipboard()).toBe("The baseUrl is missing /v1.");
  expect(app.texts()).toContain("Retried: 0");
  // The focus leaves the row for the control after it, and the pointer is off it.
  await app.keyboard.press("tab");
  expect(opacity(app, actions)).toBe(0);
});

test("a member's name is drawn in the hue of its face, at the row's weight, with the time beside it in muted", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    platform: "macos",
    locale: "en-US",
  });
  const name = app.spanStyle("text:Ada");
  expect(name.color).toBe(`${faceColor("ada", palette("light").canvas)}ff`);
  expect(name.fontWeight).toBe(weight.medium);
  // The time: a caption in the muted colour, not in capitals.
  const time = app.spanStyle("id:reply-meta >> text:Nov 21 9:30 AM");
  expect(time.fontSize).toBe(12);
  expect(time.color).not.toBe(name.color);
  expect(app.texts()).toContain("Nov 21 9:30 AM");
});
