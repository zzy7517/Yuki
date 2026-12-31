import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { chosenEdge, palette } from "../src/components/theme";

// The brand of a palette shows in three places and no fourth (docs/DESIGN.md §3): the ground of
// the primary button, the edge of the row chosen in the sidebar, and the ground of an unread
// count.
const fixture = "./fixtures/brand.tsx";
const modes = [
  ["light", "#1c1b18"],
  ["dark", "#e4e5e7"],
] as const;

test("the edge of a chosen row is 2px of the brand, taken out of the row's own left padding; a row not chosen keeps the room and shows none", () => {
  for (const [mode, brand] of modes) {
    const c = palette(mode);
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

for (const [mode, brand] of modes) {
  test(`in ${mode} mode, the brand is the primary button's ground and the unread count's`, async () => {
    const app = await open(fixture, {
      width: 600,
      height: 600,
      colorScheme: mode,
    });
    expect(palette(mode).brand).toBe(brand);
    expect(app.viewStyle("label:Create chat")?.backgroundColor).toBe(
      `${brand}ff`,
    );
    expect(app.viewStyle("id:sidebar-nav-count-chat")?.backgroundColor).toBe(
      `${brand}ff`,
    );
    // The raised segment uses the canvas in light mode and the field in dark mode.
    const c = palette(mode);
    expect(app.accessibility("role:tab[Board]")?.selected).toBe(true);
    expect(app.accessibility("role:tab[List]")?.selected).toBe(false);
    expect(app.viewStyle("label:Board")?.backgroundColor).toBe(
      `${mode === "light" ? c.canvas : c.input}ff`,
    );
    // The chosen row's edge moves nothing in the row: its icon stands where an unchosen row's does.
    const chosen = expectPresent(app.layout("id:sidebar-nav-icon-chat"));
    const rest = expectPresent(app.layout("id:sidebar-nav-icon-tasks"));
    expect([chosen.x, rest.x, chosen.clipped]).toEqual([rest.x, rest.x, false]);
  });
}
