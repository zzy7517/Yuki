import { expect, open, test } from "nsh/test";

// Only AppKit reports the start of the marked range. Headless compose() has
// no range and cannot distinguish a fresh candidate from an unflushed edit.
for (const prefix of ["你", "你好"]) {
  for (const clear of ["send", "backspace"]) {
    test(`AppKit commits the whole candidate after ${clear} (${prefix.length} shared)`, async () => {
      const app = await open("../fixtures/inbox-navigation.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
      });
      const editor = "id:editor";
      await app.press("label:Expand Website");
      await app.waitFor("id:project-task-task-a");
      await app.press("label:#481 Row A");
      await app.type(editor, prefix);
      expect(app.texts()).toContain(prefix);
      if (clear === "send") {
        await app.keyboard.press("enter");
      } else {
        for (let remaining = prefix.length; remaining > 0; remaining--) {
          await app.keyboard.press("backspace");
        }
      }

      await app.compose(editor, "你好啊");
      await app.keyboard.press("enter");
      await app.keyboard.press("b");
      expect(app.texts()).toContain("你好啊b");
      await app.press("label:#482 Row B");
      await app.keyboard.press("x");
      expect(app.texts()).toContain("x");
      await app.press("label:#481 Row A");
      await app.keyboard.press("c");
      expect(app.texts()).toContain("你好啊bc");
    });
  }
}
