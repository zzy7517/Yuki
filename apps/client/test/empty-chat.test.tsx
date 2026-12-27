import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/empty-chat.tsx";

test("an empty chat can switch agent, and the row leaves once a message lands", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("text:Chat with Ada");
  await app.waitFor("id:composer-agent-picker >> text:Ada");
  expect(app.shows("label:Switch")).toBe(true);
  expect(app.shows("id:conversation-composer")).toBe(true);

  await app.press("label:Switch");
  await app.waitFor("label:Ben");
  await app.press("label:Ben");
  await app.waitFor("id:composer-agent-picker >> text:Ben");
  expect(app.shows("label:Switch")).toBe(true);

  await app.press("label:Land a message");
  await app.waitFor("text:Hello");
  expect(app.shows("label:Switch")).toBe(false);
  expect(app.shows("text:Ben answers")).toBe(false);
  // The header seat stays.
  expect(app.shows("label:Steward")).toBe(true);
});

test("on a phone the switch is a 44 point target and stays on screen", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:Switch");
  const box = app.layout("label:Switch");
  const composer = app.layout("id:conversation-composer");
  expect(box).toBeTruthy();
  expect(composer).toBeTruthy();
  expect(expectPresent(box).height).toBeGreaterThanOrEqual(44);
  expect(expectPresent(box).width).toBeGreaterThanOrEqual(44);
  expect(expectPresent(box).x).toBeGreaterThanOrEqual(0);
  expect(expectPresent(box).x + expectPresent(box).width).toBeLessThanOrEqual(
    390,
  );
  expect(expectPresent(box).y).toBeGreaterThanOrEqual(
    expectPresent(composer).y,
  );
  expect(expectPresent(box).y + expectPresent(box).height).toBeLessThanOrEqual(
    expectPresent(composer).y + expectPresent(composer).height,
  );
});
