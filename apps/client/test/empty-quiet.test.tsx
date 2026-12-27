import { light } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// The empty state's look (DESIGN §10, §13), the only one since 2026-12-02: a page is grey text in
// the regular weight with one button under it; a card and a row are a quiet card with a hairline;
// a failure keeps an ink title with Retry and Details. There is no art anywhere.

const fixture = "./fixtures/empty-quiet.tsx";

async function page(locale: "en-US" | "zh-CN" = "en-US") {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale,
    colorScheme: "light",
  });
  await app.waitFor("text:No notes yet");
  return app;
}

type Box = { x: number; y: number; width: number; height: number };
type App = Awaited<ReturnType<typeof page>>;
/** The box of `selector`, which is on the page. */
const box = (app: App, selector: string): Box => {
  const found = app.layout(selector);
  expect(found).not.toBeNull();
  return expectPresent(found);
};

test("a page is grey text in the regular weight, with no art and one button", async () => {
  const app = await page();
  const title = app.spanStyle("text:No notes yet");
  expect(title.fontWeight).toBe(400);
  expect(title.color).toBe(`${light.muted}ff`);
  expect(app.shows("text:Make one; each note keeps its own history.")).toBe(
    true,
  );
  // Two ways out are offered; the first is drawn, as the primary button.
  expect(app.count("id:page >> label:First way out")).toBe(1);
  expect(app.count("id:page >> label:Second way out")).toBe(0);
  expect(app.viewStyle("id:page >> label:First way out")?.backgroundColor).toBe(
    `${light.brand}ff`,
  );
  // The button is under the text, centred with it.
  const text = box(app, "id:page");
  const button = box(app, "id:page >> label:First way out");
  expect(button.y).toBeGreaterThan(text.y + 100);
  expect(
    Math.abs(button.x + button.width / 2 - (text.x + text.width / 2)),
  ).toBeLessThan(3);
  await app.press("id:page >> label:First way out");
  expect(app.shows("text:presses:1")).toBe(true);
});

test("a card and a row are quiet cards with a hairline, their one button at the end", async () => {
  const app = await page();
  for (const which of ["card", "row"]) {
    // The card is transparent: what shows it is its hairline, 1 wide, and 12 of padding inside
    // it before the text. A row is as tall as its button (28) and the padding and line around it.
    expect(app.viewStyle(`id:${which}`)?.backgroundColor).toBeUndefined();
    const card = box(app, `id:${which}`);
    const first = box(
      app,
      `id:${which} >> text:${which === "card" ? "No sources yet" : "No hosts yet"}`,
    );
    expect(first.x - card.x).toBe(13);
    if (which === "row") {
      expect(card.height).toBe(54);
    }
    expect(app.count(`id:${which} >> label:Second way out`)).toBe(0);
    // A ghost button: no background of its own, and it does not take the primary's.
    expect(
      app.viewStyle(`id:${which} >> label:First way out`)?.backgroundColor,
    ).toBeUndefined();
    // The text is grey, and the button stands to the right of it, midway up the card.
    const button = box(app, `id:${which} >> label:First way out`);
    expect(
      app.spanStyle(
        `id:${which} >> text:${which === "card" ? "No sources yet" : "No hosts yet"}`,
      ).color,
    ).toBe(`${light.muted}ff`);
    expect(button.x).toBeGreaterThan(first.x + first.width);
    expect(
      Math.abs(button.y + button.height / 2 - (card.y + card.height / 2)),
    ).toBeLessThan(3);
  }
  // A card says its line under the name; a row is one line.
  expect(app.shows("text:Add one so agents have a model.")).toBe(true);
  expect(box(app, "text:Add one so agents have a model.").y).toBeGreaterThan(
    box(app, "text:No sources yet").y,
  );
});

test("a failure keeps an ink title, Retry and Details; a row keeps Retry", async () => {
  const app = await page();
  await app.press("label:Set failed");
  await app.waitFor("id:page >> text:Notes didn't load");
  expect(app.spanStyle("id:page >> text:Notes didn't load").color).toBe(
    `${light.ink}ff`,
  );
  expect(app.count("id:page >> label:First way out")).toBe(0);
  await app.press("id:page >> label:Retry");
  expect(app.shows("text:presses:1")).toBe(true);
  // The raw problem is under Details, never the message itself.
  expect(app.shows("text:ECONNREFUSED")).toBe(false);
  await app.press("id:page >> label:Details");
  expect(app.shows("text:ECONNREFUSED 127.0.0.1:8787")).toBe(true);
  // The row failed too: an ink title and Retry, no second button.
  await app.waitFor("id:row >> text:Notes didn't load");
  expect(app.spanStyle("id:row >> text:Notes didn't load").color).toBe(
    `${light.ink}ff`,
  );
  expect(app.count("id:row >> label:Retry")).toBe(1);
  await app.press("id:row >> label:Retry");
  expect(app.shows("text:presses:2")).toBe(true);
});

test("Empty on its own is grey text centred over what is put under it", async () => {
  const app = await page();
  const style = app.spanStyle("text:Nothing here");
  expect(style.fontWeight).toBe(400);
  expect(style.color).toBe(`${light.muted}ff`);
  const room = box(app, "id:bare");
  const title = box(app, "text:Nothing here");
  const under = box(app, "text:One button at most");
  expect(
    Math.abs(title.x + title.width / 2 - (room.x + room.width / 2)),
  ).toBeLessThan(3);
  expect(under.y).toBeGreaterThan(title.y);
});

test("in Chinese the button that retries says so", async () => {
  const app = await page("zh-CN");
  await app.press("label:Set failed");
  await app.waitFor("id:page >> label:重试");
  await app.press("id:page >> label:重试");
  expect(app.shows("text:presses:1")).toBe(true);
});
