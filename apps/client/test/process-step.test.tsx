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
