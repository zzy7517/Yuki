import { expect, open, test } from "nsh/test";
import { chosenEdge, palette } from "../src/components/theme";

// The brand of a palette shows in three places and no fourth (docs/DESIGN.md §3): the ground of
// the primary button, the edge of the row chosen in the sidebar, and the ground of an unread
// count. The neutral and both classic palettes use these same three roles.

const fixture = "./fixtures/brand.tsx";
const palettes = [
  ["default", "#fafafa"],
  ["xp", "#0046bb"],
  ["win98", "#000080"],
] as const;

test("the edge of a chosen row is 2px of the brand, taken out of the row's own left padding; a row not chosen keeps the room and shows none", () => {
  for (const [id, brand] of palettes) {
    const c = palette("dark", id);
    expect(chosenEdge(c, true, 12)).toEqual({
      borderLeftWidth: 2,
      borderLeftColor: brand,
      paddingLeft: 10,
    });
    expect(chosenEdge(c, false, 12)).toEqual({
      borderLeftWidth: 2,
      borderLeftColor: "transparent",
      paddingLeft: 10,
    });
  }
});

for (const [id, brand] of palettes) {
  test(`in ${id}, with a dark preference, the brand is the primary button's ground and the unread count's`, async () => {
    const app = await open(fixture, {
      width: 600,
      height: 600,
      storage: { palette: id },
    });
    expect(palette("dark", id).brand).toBe(brand);
    expect(app.viewStyle("label:Create chat")?.backgroundColor).toBe(
      `${brand}ff`,
    );
    expect(app.viewStyle("id:sidebar-nav-count-pending")?.backgroundColor).toBe(
      `${brand}ff`,
    );
    // A chosen control is the palette's ink, not its brand.
    expect(app.viewStyle("label:Board")?.backgroundColor).toBe(
      `${palette("dark", id).ink}ff`,
    );
    // The chosen row's edge moves nothing in the row: its icon stands where an unchosen row's does.
    const chosen = app.layout("id:sidebar-nav-icon-chat")!;
    const rest = app.layout("id:sidebar-nav-icon-tasks")!;
    expect([chosen.x, rest.x, chosen.clipped]).toEqual([rest.x, rest.x, false]);
  });
}
