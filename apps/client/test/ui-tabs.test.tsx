import { expect, open, test } from "nsh/test";

test("Tabs and Segmented switch active selection", async () => {
  const app = await open("./fixtures/ui-tabs.tsx", {
    width: 600,
    height: 400,
  });
  expect(app.shows("text:tab:models view:board")).toBe(true);
  expect(app.viewStyle("label:Models")?.borderWidths?.[2]).toBe(2);
  const chosen = app.viewStyle("label:Models")?.borderColors?.[2];
  await app.press("label:Connection");
  expect(app.shows("text:tab:connection view:board")).toBe(true);
  expect(app.viewStyle("label:Connection")?.borderColors?.[2]).toBe(chosen);
  expect(app.viewStyle("label:Models")?.borderColors?.[2]).not.toBe(chosen);
  const frame = () =>
    ["Board", "List", "Plan"].map((label) => {
      const box = app.layout(`label:${label}`);
      return [box?.x, box?.width];
    });
  const before = frame();
  await app.press("label:Plan");
  expect(frame()).toEqual(before);
  expect(app.shows("text:tab:connection view:plan")).toBe(true);
});

test("segmented form choices expose checked state without changing navigation tabs", async () => {
  const app = await open("./fixtures/ui-tabs.tsx", {
    width: 600,
    height: 400,
    platform: "web",
  });
  expect(app.accessibility("role:radio[Send now]")?.checked).toBe("true");
  expect(app.enabled("role:radio[Unavailable]")).toBe(false);
  await app.press("role:radio[Queue]");
  expect(app.shows("text:delivery:later")).toBe(true);
  expect(app.accessibility("role:radio[Queue]")?.checked).toBe("true");
  expect(app.accessibility("role:tab[Board]")?.selected).toBe(true);
});
