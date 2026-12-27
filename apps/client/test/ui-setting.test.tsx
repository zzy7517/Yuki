import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// The setting rows of Settings (ui/setting.tsx): a group is one card with a hairline between
// its cells and its title outside the card; a row is a name, a line under it where the name
// alone does not say it, and its control at the row's end; on a phone a wide control stands
// across the row under the name, a switch stays at the end; what is refused is said for the hint.

const fixture = "./fixtures/ui-setting.tsx";

async function page(phone = false) {
  const app = await open(fixture, {
    width: phone ? 390 : 1024,
    height: 800,
    locale: "en-US",
    storage: { phone: phone ? "1" : "0" },
  });
  await app.waitFor("text:Extra cell");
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
/** The middle of `a` is at the height of the middle of `b`. */
const midway = (a: Box, b: Box) =>
  Math.abs(a.y + a.height / 2 - (b.y + b.height / 2)) < 3;

test("a group is one card ruled between its cells, titled outside it", async () => {
  const app = await page();
  const card = box(app, "id:group");
  const first = box(app, "id:row-images");
  const second = box(app, "id:row-rail");
  const third = box(app, "id:cell-extra");
  // The title, and what the group offers, stand above the card, on one line.
  const title = box(app, "text:Reading");
  const offer = box(app, "text:Export");
  expect(title.y + title.height).toBeLessThan(card.y);
  expect(midway(title, offer)).toBe(true);
  expect(offer.x).toBeGreaterThan(title.x);
  // The cells run on without a gap: the first starts under the card's own top border, which
  // is its rule (every cell carries one, and the card clips the first one's under its border),
  // and the last ends at the card's bottom border.
  expect(first.y).toBe(card.y);
  expect(second.y).toBe(first.y + first.height);
  expect(third.y).toBe(second.y + second.height);
  expect(third.y + third.height).toBe(card.y + card.height - 1);
  // A row's height is its text, the line under the name, and 8 around, and the hairline.
  expect(second.height).toBe(20 + 2 + 18 + 8 + 8 + 1);
  // The card is 16 in from the page's sides.
  expect(card.x).toBe(16);
  expect(card.width).toBe(544 - 16 - 16);
});

test("a row is a name, a line under it, and its control at the end", async () => {
  const app = await page();
  const card = box(app, "id:group");
  const name = box(app, "text:Images");
  const hint = box(app, "text:How images in messages are shown");
  const menu = box(app, "label:Images");
  // The hint is under the name, to the left of the control.
  expect(hint.y).toBeGreaterThan(name.y);
  expect(hint.x).toBe(name.x);
  expect(hint.x + hint.width).toBeLessThan(menu.x);
  // The control stands at the row's end, midway up the row, 16 in from the card's edge, and
  // is 24 tall with 8 over it and under: the row is at least 40.
  const row = box(app, "id:row-images");
  expect(midway(menu, row)).toBe(true);
  expect(menu.x + menu.width).toBe(card.x + card.width - 16 - 1);
  expect(menu.height).toBe(24);
  expect(row.height).toBeGreaterThanOrEqual(40);
  // A switch stands the same way.
  const toggle = box(app, "label:Conversation rail");
  expect(midway(toggle, box(app, "id:row-rail"))).toBe(true);
  expect(toggle.x + toggle.width).toBe(card.x + card.width - 16 - 1);
  // The choice is made from the menu.
  await app.press("label:Images");
  await app.press("label:Expanded");
  expect(app.count("label:Expanded")).toBe(1);
  expect(app.texts()).toContain("Expanded");
});

test("what is refused is said in the hint's place, and a group without a title is a card alone", async () => {
  const app = await page();
  expect(app.texts()).toContain("Enter a whole number");
  expect(app.texts()).not.toContain("Whole minutes");
  // The typed value stands in the box a menu's trigger does.
  const field = box(app, "label:Minutes");
  const card = box(app, "id:group-minutes");
  expect(field.width).toBe(72);
  expect(field.height).toBe(24);
  expect(field.x + field.width).toBe(card.x + card.width - 16 - 1);
  expect(card.y).toBeGreaterThan(
    box(app, "id:group").y + box(app, "id:group").height,
  );
});

test("on a phone a wide control stands across the row under the name, a switch at the end", async () => {
  const app = await page(true);
  const card = box(app, "id:group");
  const row = box(app, "id:row-images");
  const menu = box(app, "label:Images");
  // Across the row, 16 in from the card on each side, 32 tall for a finger; the row at least 44.
  expect(menu.y).toBeGreaterThan(
    box(app, "text:How images in messages are shown").y,
  );
  expect(menu.x).toBe(card.x + 16 + 1);
  expect(menu.width).toBe(card.width - 16 - 16 - 2);
  expect(menu.height).toBe(32);
  expect(row.height).toBeGreaterThanOrEqual(44);
  // The typed value too.
  const field = box(app, "label:Minutes");
  expect(field.y).toBeGreaterThan(box(app, "text:Minutes").y);
  expect(field.x).toBe(16 + 1 + 16);
  expect(field.width).toBe(390 - 16 - 16 - 2 - 32);
  expect(field.height).toBe(32);
  // The switch stays beside its name, at the row's end, 16 in from the card's edge.
  const toggle = box(app, "label:Conversation rail");
  expect(midway(toggle, box(app, "id:row-rail"))).toBe(true);
  expect(toggle.x + toggle.width).toBe(card.x + card.width - 16 - 1);
});
