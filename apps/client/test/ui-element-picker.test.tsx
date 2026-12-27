import { expect, open, test } from "nsh/test";

test("a clipboard completion from a previous picker lifetime cannot restore its notice", async () => {
  const app = await open("./fixtures/ui-element-picker.tsx", {
    width: 800,
    height: 600,
    platform: "web",
    clock: {},
  });
  await app.press("id:copy-and-restart");
  await app.waitFor("text:finished:1");
  expect(app.clipboard()).toBe("<Demo>\ndemo.tsx#Demo");
  expect(app.shows("text:notice:none")).toBe(true);

  await app.press("id:copy");
  await app.waitFor("text:finished:2");
  expect(app.shows("text:notice:pickerCopied")).toBe(true);
  await app.wait(1500);
  expect(app.shows("text:notice:none")).toBe(true);
});
