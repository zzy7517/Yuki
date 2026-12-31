import { expect, open, test } from "nsh/test";

test("an esmrun step shows the start of its script", async () => {
  const app = await open("./fixtures/process-step.tsx", {
    width: 800,
    height: 400,
  });
  expect(app.shows("esmrun · const files = await eta.fs.list('src');")).toBe(
    true,
  );
});

test("an esmrun step with one view effect shows the viewed path", async () => {
  const app = await open("./fixtures/process-step.tsx", {
    width: 800,
    height: 400,
  });
  expect(app.shows("view · src/foo.ts")).toBe(true);
});

test("a Bash step shows its command", async () => {
  const app = await open("./fixtures/process-step.tsx", {
    width: 800,
    height: 400,
  });
  expect(app.shows("Bash · ls -la")).toBe(true);
});

test("a tool with output opens and closes by its accessible name", async () => {
  const app = await open("./fixtures/process-step.tsx", {
    width: 390,
    height: 640,
  });
  const step = "label:view · src/foo.ts";
  expect(app.texts()).not.toContain("Rendered result");
  await app.press(step);
  expect(app.texts()).toContain("Rendered result");
  await app.press(step);
  expect(app.texts()).not.toContain("Rendered result");
});

test("structured tool results expose only web links and render SQL nulls", async () => {
  const app = await open("./fixtures/process-step.tsx", {
    width: 800,
    height: 900,
  });
  await app.press("label:web_search · docs");
  expect(app.texts()).toContain("Unsafe URL");
  expect(app.count("role:link")).toBe(1);
  await app.press("label:Documentation");
  expect(app.openedUrls()).toEqual(["https://example.org/docs"]);
  await app.press("label:sql · select name from users");
  expect(app.shows("id:sql-preview")).toBe(true);
  expect(app.texts()).toContain("Ada");
  expect(app.texts()).toContain("NULL");
  expect(app.texts()).toContain("Rows 2 · Columns 1");
});

test("SQL preserves duplicate aliases and multiline values", async () => {
  const app = await open("./fixtures/process-step.tsx", {
    width: 800,
    height: 900,
  });
  await app.press("label:sql · select a.id, b.id");
  expect(app.shows("id:sql-preview >> text:7")).toBe(true);
  expect(app.shows("id:sql-preview >> text:42")).toBe(true);
  await app.press("label:sql · select body");
  expect(app.texts()).toContain("one\ntwo");
  expect(app.count("id:sql-preview")).toBe(1);
});
