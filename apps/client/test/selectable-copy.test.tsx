import { expect, open, test } from "nsh/test";

test("single global shown-selection copies while RichEditor holds focus and does not hijack Terminal Ctrl+C", async () => {
  const app = await open("./fixtures/selectable-copy.tsx", {
    width: 700,
    height: 500,
  });
  await app.type("id:editor", "draft");
  expect(app.shows("text:http://127.0.0.1:4193")).toBe(true);
  expect(app.shows("text:Nested failure detail")).toBe(true);
  await app.press("id:select-shown");
  expect(app.shows("text:hasShown:true")).toBe(true);

  await app.keyboard.press("mod+c");
  await app.waitUntil(() => app.clipboard() === "ToolOutputLine");
  expect(app.clipboard()).toBe("ToolOutputLine");

  // Focusing Terminal must preserve Ctrl+C as SIGINT (\x03) without overwriting clipboard.
  await app.press("id:focus-terminal");
  await app.keyboard.press("ctrl+c");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes(String.raw`\u0003`)),
  );
  expect(app.texts().some((line) => line.includes(String.raw`\u0003`))).toBe(
    true,
  );

  // Unmounting the owner must clear shownSelection and release the shared mod+c binding.
  await app.press("id:unmount-selectable");
  expect(app.shows("text:hasShown:false")).toBe(true);
});
