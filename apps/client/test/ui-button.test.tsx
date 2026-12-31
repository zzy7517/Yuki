import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

for (const mode of ["light", "dark"] as const) {
  test(`destructive, secondary, outline and link actions in ${mode}`, async () => {
    const app = await open("./fixtures/ui-button.tsx", {
      width: 600,
      height: 400,
      colorScheme: mode,
    });
    const colors = palette(mode);
    expect(app.viewStyle("label:Follow")?.backgroundColor).toBe(
      `${colors.surface}ff`,
    );
    expect(app.viewStyle("label:Remove")?.backgroundColor).toBe(
      `${colors.destructiveFill}ff`,
    );
    expect(app.viewStyle("label:Toggle busy")?.borderWidths?.[0]).toBe(1);
    expect(app.viewStyle("label:Details")?.borderWidths?.[0] ?? 0).toBe(0);
    // Only the NSH token changes. The TSX palette provider stays the same.
    await app.press("label:Apply theme");
    await app.waitUntil(
      () =>
        app.viewStyle("label:Follow")?.backgroundColor ===
        `${colors.selected}ff`,
    );
    await app.press("label:Reset theme");
    await app.waitUntil(
      () =>
        app.viewStyle("label:Follow")?.backgroundColor ===
        `${colors.surface}ff`,
    );
    await app.press("label:Details");
    expect(app.shows("text:count:0 nav:details")).toBe(true);
  });
}

test("ui Button uses createPressable to guard busy presses and supports Back/Close", async () => {
  const app = await open("./fixtures/ui-button.tsx", {
    width: 600,
    height: 400,
    locale: "en-US",
  });
  await app.press("Save");
  expect(app.shows("text:count:1 nav:")).toBe(true);

  await app.press("Toggle busy");
  await app.press("Save");
  expect(app.shows("text:count:1 nav:")).toBe(true);

  await app.press("label:Back");
  expect(app.shows("text:count:1 nav:back")).toBe(true);
  await app.press("label:Close");
  expect(app.shows("text:count:1 nav:close")).toBe(true);
});
