import { expect, open, test } from "nsh/test";
import { light } from "../src/ui/theme";

test("Badge and StatusDot render semantic tones and explicit icons", async () => {
  const app = await open("./fixtures/ui-badge.tsx", {
    width: 600,
    height: 400,
  });
  expect(app.shows("text:Running")).toBe(true);
  expect(app.viewStyle("id:running-badge")?.backgroundColor).toBe(
    `${light.surface}ff`,
  );
  expect(app.spanStyle("text:Running").color).toBe(`${light.blue}ff`);
  expect(app.shows("text:Needs setup")).toBe(true);
  expect(app.shows("text:Locked")).toBe(true);
});
