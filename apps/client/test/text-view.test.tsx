import { expect, open, test } from "nsh/test";

// A text shown (`TextSystem.View`, nsh TextView) with the view half of its plugins: the blocks the
// editor makes come back as the same blocks, and a plugin's two halves both take effect.

test("a shown text has its mentions, folded pastes and files as blocks, as the editor has", async () => {
  const app = await open("./fixtures/text-compare.tsx", {
    width: 1280,
    height: 1400,
    locale: "en-US",
  });
  await app.waitFor("label:View");
  // Once in the editor, once where it is shown.
  await app.waitUntil(() => app.count("label:Mention Ada") === 2);
  expect(app.count("label:Unfold pasted text (24 lines)")).toBe(2);
  // In the editor a file is its name; shown, a press saves it.
  expect(app.count("label:File notes.pdf")).toBe(1);
  expect(app.count("label:Save notes.pdf · 47.1 KB")).toBe(1);
  expect(app.count("label:Copy code")).toBe(1);
  // Each line of a paragraph is a line where it is shown too, in a quote as well.
  expect(app.texts()).toContain("Keep the old flag\nuntil week 3.");
});

test("a plugin's editor half and view half both take effect", async () => {
  const app = await open("./fixtures/text-view.tsx", {
    width: 600,
    height: 400,
    locale: "en-US",
  });
  await app.waitFor("label:Ticket 12");
  await app.waitUntil(() => app.shows("text:editors: 1"));
  expect(app.shows("text:editor-looks: 1")).toBe(true);
  expect(app.shows("text:view-looks: 2")).toBe(true);
});

test("chat paragraphs have breathing room without padding single breaks or compact text", async () => {
  const app = await open("./fixtures/reading.tsx", {
    width: 600,
    height: 600,
    locale: "zh-CN",
  });
  await app.waitFor("label:List");
  const height = (label: string) => app.layout(`label:${label}`)!.height;
  expect(height("Lines")).toBe(48);
  expect(height("Paragraphs") - height("Lines")).toBe(12);
  expect(height("Streaming")).toBe(height("Paragraphs"));
  expect(height("Compact")).toBe(44);
  expect(height("List") - height("Lines")).toBe(2);
  app.dispose();
});
