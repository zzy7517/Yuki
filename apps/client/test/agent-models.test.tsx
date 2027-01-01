import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const spinner = "label:Loading models…";
const model = "label:Model";
const creator = (
  variant: string,
  width = 1200,
  colorScheme: "light" | "dark" = "light",
) =>
  open("./fixtures/agent-models.tsx", {
    width,
    height: 900,
    locale: "en-US",
    colorScheme,
    urlScheme: `yuki://fixture/${variant}`,
    clock: {},
  });

test("the model spinner stays inside the field across modes and widths", async () => {
  for (const mode of ["light", "dark"] as const) {
    for (const width of [1200, 320]) {
      const app = await creator("default", width, mode);
      const before = expectPresent(app.layout(model));
      await expectPresent(app.clock).runFor(500);
      const field = expectPresent(app.layout(model));
      const busy = expectPresent(app.layout(spinner));
      expect(field.height).toBe(28);
      expect(field.width).toBe(before.width);
      expect(busy.x).toBeGreaterThan(field.x + field.width - 32);
      expect(busy.x + busy.width).toBeLessThan(field.x + field.width);
      expect(busy.y).toBeGreaterThanOrEqual(field.y);
      expect(busy.y + busy.height).toBeLessThanOrEqual(field.y + field.height);
      await expectPresent(app.clock).runFor(2600);
      expect(app.shows(spinner)).toBe(false);
      expect(expectPresent(app.layout(model)).height).toBe(field.height);
      expect(expectPresent(app.layout(model)).width).toBe(field.width);
      app.dispose();
    }
  }
});

test("a slow machine leaves the name and manual model editable, including after an empty list", async () => {
  const app = await creator("empty");
  await expectPresent(app.clock).runFor(500);
  expect(app.shows(spinner)).toBe(true);
  await app.type("label:Name", "Ada");
  await app.type(model, "custom");
  await expectPresent(app.clock).runFor(2600);
  expect(app.shows(spinner)).toBe(false);
  await app.press("label:Next");
  await app.press("label:Create");
  expect(app.texts().join(" ")).toContain('"name":"Ada"');
  expect(app.texts().join(" ")).toContain('"model":"claude:custom"');
});

test("a failed probe and failed retry stop the spinner and leave Retry available", async () => {
  const app = await creator("fail");
  await expectPresent(app.clock).runFor(3100);
  expect(app.shows(spinner)).toBe(false);
  expect(app.texts()).toContain(
    "Can't ask this machine which runtimes it has right now.",
  );
  await app.press("label:Retry");
  await expectPresent(app.clock).runFor(500);
  expect(app.shows(spinner)).toBe(true);
  await expectPresent(app.clock).runFor(2600);
  expect(app.shows(spinner)).toBe(false);
  expect(app.texts()).toContain("Probe failed");
  expect(app.enabled("label:Retry")).toBe(true);
});

test("a retry keeps the selected model visible and leaves the runtime default selectable", async () => {
  const app = await creator("retry", 320);
  await expectPresent(app.clock).runFor(3100);
  await app.press(model);
  await app.press("label:Opus");
  await app.press("label:Retry");
  await expectPresent(app.clock).runFor(500);
  const value = expectPresent(app.layout("text:Opus"));
  expect(value.x + value.width).toBeLessThan(
    expectPresent(app.layout(spinner)).x,
  );
  await expectPresent(app.clock).runFor(2600);
  expect(app.shows(spinner)).toBe(false);
  expect(app.shows("label:Retry")).toBe(false);
  expect(app.texts()).toContain("Opus");
  await app.press(model);
  await app.press("label:Runtime default");
  expect(app.texts()).toContain("Runtime default");
});

test("a late retry failure cannot overwrite another machine's successful response", async () => {
  const app = await creator("fail");
  await expectPresent(app.clock).runFor(3100);
  await app.press("label:Retry");
  await expectPresent(app.clock).runFor(500);
  await app.press("label:Runs on");
  await app.press("label:Lab");
  expect(app.texts()).toContain("batch");
  await expectPresent(app.clock).runFor(500);
  expect(app.shows(spinner)).toBe(true);
  await expectPresent(app.clock).runFor(550);
  expect(app.shows(spinner)).toBe(false);
  await expectPresent(app.clock).runFor(3000);
  expect(app.shows("label:Retry")).toBe(false);
  expect(app.texts()).not.toContain("Probe failed");
  await app.type(model, "lab-model");
});

test("switching runtimes uses the current machine request and never spins for cached models", async () => {
  const app = await creator("switch");
  await expectPresent(app.clock).runFor(500);
  await app.press("label:Runtime");
  expect(app.shows("label:eta (built-in)")).toBe(false);
  await app.press("label:Codex");
  expect(app.shows(spinner)).toBe(true);
  await expectPresent(app.clock).runFor(2600);
  expect(app.shows(spinner)).toBe(false);
  await app.press(model);
  expect(app.shows("label:Opus")).toBe(false);
  await app.press("label:GPT");
  await app.press("label:Runtime");
  await app.press("label:Claude Code");
  await expectPresent(app.clock).runFor(500);
  expect(app.shows(spinner)).toBe(false);
  await app.press(model);
  expect(app.shows("label:Opus")).toBe(true);
});

test("a new agent defaults to an available runtime and saves its default model", async () => {
  const app = await creator("codex-only");
  await expectPresent(app.clock).runFor(3100);
  expect(app.texts()).toContain("Codex");
  expect(app.texts()).toContain("Runtime default");
  await app.type("label:Name", "Cody");
  await app.press("label:Next");
  await app.press("label:Create");
  expect(app.texts().join(" ")).toContain('"runtime":"codex"');
  expect(app.texts().join(" ")).toContain('"model":null');
});

test("returning to the first machine ignores both earlier replies", async () => {
  const app = await creator("switch");
  await expectPresent(app.clock).runFor(500);
  for (const machine of ["Lab", "Studio"]) {
    await app.press("label:Runs on");
    await app.press(`label:${machine}`);
    await expectPresent(app.clock).runFor(500);
  }
  await expectPresent(app.clock).runFor(1600);
  expect(app.shows(spinner)).toBe(true);
  await expectPresent(app.clock).runFor(1000);
  expect(app.shows(spinner)).toBe(false);
  await app.press(model);
  expect(app.shows("label:Opus")).toBe(true);
});

test("a runtime that has answered can be chosen while another is still listing", async () => {
  const app = await creator("partial");
  await expectPresent(app.clock).runFor(500);
  await app.press(model);
  expect(app.shows("label:Opus")).toBe(true);
  await app.press("label:Opus");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await expectPresent(app.clock).runFor(500);
  expect(app.shows(spinner)).toBe(true);
  const value = expectPresent(app.layout("text:Runtime default"));
  expect(value.x + value.width).toBeLessThan(
    expectPresent(app.layout(spinner)).x,
  );
  await app.press(model);
  expect(app.shows("label:Runtime default")).toBe(true);
  expect(app.shows("label:Opus")).toBe(false);
  expect(app.shows("label:GPT")).toBe(false);
  await app.press("label:Runtime default");
  await app.press("label:Runtime");
  await app.press("label:Claude Code");
  await expectPresent(app.clock).runFor(500);
  expect(app.shows(spinner)).toBe(false);
  await app.press(model);
  expect(app.shows("label:Opus")).toBe(true);
  expect(app.shows("label:GPT")).toBe(false);
  await app.press("label:Opus");
  await expectPresent(app.clock).runFor(10_000);
  await app.press(model);
  expect(app.shows("label:Opus")).toBe(true);
  expect(app.shows("label:GPT")).toBe(false);
});

test("the spinner on a runtime still listing stays off the value", async () => {
  for (const mode of ["light", "dark"] as const) {
    for (const width of [1200, 320]) {
      const app = await creator("partial", width, mode);
      await expectPresent(app.clock).runFor(500);
      await app.press("label:Runtime");
      await app.press("label:Codex");
      await expectPresent(app.clock).runFor(500);
      const field = expectPresent(app.layout(model));
      const busy = expectPresent(app.layout(spinner));
      const value = expectPresent(app.layout("text:Runtime default"));
      expect(value.x + value.width).toBeLessThan(busy.x);
      expect(busy.x).toBeGreaterThan(field.x + field.width - 32);
      expect(busy.x + busy.width).toBeLessThanOrEqual(field.x + field.width);
      expect(busy.y).toBeGreaterThanOrEqual(field.y);
      expect(busy.y + busy.height).toBeLessThanOrEqual(field.y + field.height);
      app.dispose();
    }
  }
});

test("neither absent probes nor editing an existing agent spin the model field", async () => {
  for (const variant of ["idle", "edit"]) {
    const app = await creator(variant);
    await expectPresent(app.clock).runFor(1000);
    expect(app.shows(model)).toBe(true);
    expect(app.shows(spinner)).toBe(false);
    app.dispose();
  }
});
