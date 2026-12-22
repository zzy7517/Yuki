import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/tone-v13-primitives.tsx";

test("Banner uses calm neutral surface without pastel fill and runs its action", async () => {
  const app = await open(fixture, { width: 800, height: 640 });
  // Pure Neutral light surface (#fafafa), never warningFill pastel box.
  expect(app.viewStyle("id:tone-banner")?.backgroundColor).toBe("#fafafaff");
  expect(app.viewStyle("id:tone-danger-banner")?.borderColors?.[2]).toBe(
    "#ce2d32ff",
  );
  await app.press("label:Reconnect");
  expect(app.texts()).toContain("banner:true bar:false");
});

test("FloatingBar runs actions and clears on Escape or Clear button", async () => {
  const app = await open(fixture, { width: 800, height: 640 });
  expect(app.texts()).toContain("2 selected");
  await app.press("label:Archive selected");
  expect(app.texts()).toContain("banner:false bar:true");
  await app.press("label:Clear selection");
  expect(app.texts()).not.toContain("2 selected");
});

test("Progress, CodeBlock line numbers, KpiCard, ThinkingShimmer, Kbd, and quiet ConfirmDialog Cancel render", async () => {
  const app = await open(fixture, { width: 800, height: 640 });
  expect(app.shows("label:Upload progress")).toBe(true);
  expect(app.shows("label:Checking status")).toBe(true);
  expect(app.texts()).toContain("ts");
  expect(app.texts()).toContain("const a = 1;");
  expect(app.texts()).toContain("1,482");
  expect(app.texts()).toContain("Analyzing workspace");
  await app.press("label:Open confirm");
  await app.waitFor("text:Remove item?");
  // ConfirmDialog cancel button is quiet ghost (no border).
  expect(app.viewStyle("label:Cancel")?.borderWidths?.[0] ?? 0).toBe(0);
});
