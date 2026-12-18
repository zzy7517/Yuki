import { expect, open, test } from "nsh/test";
import { lastObservedAt } from "../../../test/fixtures/member-context";

const fixture = "./fixtures/member-context.tsx";
const ada = "Context 50% · 64,000 / 128,000 tokens";

for (const width of [1440, 834] as const) {
  test(`the composer status bar shows only the active agent's context percentage at ${width}px without duplicating member cards in the right panel`, async () => {
    const app = await open(fixture, { width, height: 900, locale: "en-US" });
    if (width === 834) await app.press("label:Panel");
    expect(app.shows(`label:${ada}`)).toBe(true);
    expect(app.shows("id:composer-metric-context >> text:50%")).toBe(true);
    expect(app.shows("id:participant-ada")).toBe(false);
    expect(app.shows("id:participant-bo")).toBe(false);
    expect(app.shows("id:participant-cy")).toBe(false);
    expect(app.count("id:member-face")).toBe(0);
    expect(app.texts().filter((text) => /^\d+%$/.test(text))).toHaveLength(1);
  });
}

test("the phone sheet keeps only the active agent inspect entry without duplicating context rows", async () => {
  const app = await open(fixture, { width: 390, height: 844, locale: "en-US" });
  expect(app.shows("id:composer-metric-context >> text:50%")).toBe(true);
  await app.press("label:Conversation info");
  expect(app.shows("id:info-member-ada")).toBe(true);
  expect(app.shows("id:info-member-bo")).toBe(false);
  expect(app.texts()).toContain("Inspect session");
});

test("composer context readings update live and hide when unavailable or after session replacement", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  for (const detail of [
    "25% · 32,000 / 128,000 tokens",
    null,
    null,
    null,
    null,
    null,
    "0% · 0 / 128,000 tokens",
    "100% · 128,000 / 128,000 tokens",
    null,
    "≈13% · 16,000 / 128,000 tokens",
    `15% · 19,010 / 128,000 tokens · Last checked ${new Date(lastObservedAt).toLocaleString("en-US")}`,
  ]) {
    await app.press("label:Next reading");
    if (detail === null) {
      expect(app.shows("id:composer-metric-context")).toBe(false);
    } else {
      expect(app.shows(`label:Context ${detail}`)).toBe(true);
    }
  }
  await app.press("label:Replace session");
  await app.press("label:Next reading"); // Late update for the old main session.
  expect(app.shows("id:composer-metric-context")).toBe(false);
  expect(app.shows(`label:${ada}`)).toBe(false);
});
