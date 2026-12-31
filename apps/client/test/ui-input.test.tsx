import { expect, open, test } from "nsh/test";

test("Field and FormField render label, hint, and validation error", async () => {
  const app = await open("./fixtures/ui-input.tsx", {
    width: 600,
    height: 400,
  });
  expect(app.shows("text:Project name")).toBe(true);
  expect(app.shows("text:Use at least 3 characters")).toBe(true);
  // FormField labels both the group and the nested control. Target the editable child.
  const control = "role:group >> label:Project name";
  expect(app.accessibility("role:group")?.label).toBe("Project name");
  const normal = app.viewStyle(control);
  await app.type(control, "ab");
  expect(app.shows("text:Too short")).toBe(true);
  expect(app.accessibility("role:group")?.label).toBe(
    "Project name, Too short",
  );
  const invalid = app.viewStyle(control);
  expect(invalid?.backgroundColor).toBe(normal?.backgroundColor);
  expect(invalid?.borderColors?.[0] === normal?.borderColors?.[0]).toBe(false);
  await app.type(control, "eta");
  expect(app.shows("text:Too short")).toBe(false);
  expect(app.shows("text:Use at least 3 characters")).toBe(true);
});
