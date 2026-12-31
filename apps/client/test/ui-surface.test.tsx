import { mix } from "../src/ui/colors";
import { light } from "../src/ui/theme";
import { expect, open, test } from "nsh/test";

test("Card supports static and pressable interactive states with Separator", async () => {
  const app = await open("./fixtures/ui-surface.tsx", {
    width: 600,
    height: 400,
  });
  expect(app.shows("text:Static card")).toBe(true);
  expect(app.shows("text:Outline only")).toBe(true);
  expect(app.viewStyle("id:outline")?.backgroundColor).toBeUndefined();
  expect(app.viewStyle("id:outline")?.borderWidths?.[0]).toBe(1);
  expect(app.shows("text:Unpicked")).toBe(true);
  const ground = () => app.viewStyle("label:Pick me")?.backgroundColor;
  expect(ground()).toBe(`${light.canvas}ff`);
  await app.press("label:Pick me");
  expect(ground()).toBe(`${mix(light.ink, light.canvas, 0.04)}ff`);
  expect(app.shows("text:Picked")).toBe(true);
});
