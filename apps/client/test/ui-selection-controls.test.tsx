import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

test("CheckControl and ToggleSwitch toggle state cleanly", async () => {
  const app = await open("./fixtures/ui-selection-controls.tsx", {
    width: 600,
    height: 400,
  });
  expect(app.shows("text:agreed:false enabled:true")).toBe(true);
  expect(app.accessibility("id:agree")?.role).toBe("checkbox");
  await app.press("label:Agree");
  expect(app.accessibility("id:agree")?.checked).toBe("true");
  expect(app.shows("text:agreed:true enabled:true")).toBe(true);
  await app.press("label:Enable sync");
  expect(app.shows("text:agreed:true enabled:false")).toBe(true);
});

test("radio cards move focus past disabled options and commit only on activation", async () => {
  const app = await open("./fixtures/ui-selection-controls.tsx", {
    width: 600,
    height: 400,
    platform: "macos",
  });
  expect(app.shows("role:radiogroup[Agent]")).toBe(true);
  expect(app.enabled("role:radio[Bo]")).toBe(false);
  expect(app.accessibility("role:radio[Ada]")?.checked).toBe("true");
  await app.keyboard.press("tab");
  await app.keyboard.press("down");
  expect(app.shows("text:chosen:Ada presses:0")).toBe(true);
  await app.keyboard.press("space");
  expect(app.shows("text:chosen:Ivy presses:1")).toBe(true);
  expect(app.accessibility("role:radio[Ada]")?.checked).toBe("false");
  expect(app.accessibility("role:radio[Ivy]")?.checked).toBe("true");
  await app.press("role:radio[Ivy]");
  expect(app.shows("text:chosen:Ivy presses:2")).toBe(true);
});

test("labelled shadcn-nsh controls report changes and follow external state", async () => {
  const app = await open("./fixtures/ui-selection-controls.tsx", {
    width: 390,
    height: 520,
  });
  const toggle = "role:switch[Sync files]";
  const checkbox = "role:checkbox[Include logs]";
  expect(app.count(toggle)).toBe(1);
  expect(app.count(checkbox)).toBe(1);
  expect(app.shows("text:Includes shared folders")).toBe(true);
  // Only the track is the switch. The text beside it still toggles the value.
  const title = expectPresent(app.layout("text:Sync files"));
  expect(app.layout(toggle)?.x).toBeGreaterThan(title.x + title.width);
  await app.press("text:Sync files");
  expect(app.accessibility(toggle)?.checked).toBe("false");
  await app.press("text:Sync files");
  expect(app.accessibility(toggle)?.checked).toBe("true");
  await app.press(checkbox);
  expect(app.shows("text:agreed:true enabled:true")).toBe(true);
  await app.press(toggle);
  expect(app.shows("text:agreed:true enabled:false")).toBe(true);
  expect(app.enabled(checkbox)).toBe(false);
  await app.press("label:Enable sync");
  expect(app.enabled(checkbox)).toBe(true);
  expect(app.accessibility(toggle)?.checked).toBe("true");
  await app.press("id:agree");
  expect(app.accessibility(checkbox)?.checked).toBe("false");
});
