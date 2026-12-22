import { expect, open, test } from "nsh/test";
import { avatar } from "../src/components/tokens";

const fixture = "./fixtures/leader-codex-mark.tsx";
const list = "id:leader-list >> ";
const settings = "id:leader-settings >> ";

async function page(width = 1440) {
  const app = await open(fixture, {
    platform: "web",
    width,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor(list + "id:global-leader-row");
  await app.waitFor(settings + "id:runtime-picker");
  return app;
}

test("Codex Leader shows one mark and keeps the model, thinking and machine", async () => {
  const app = await page();
  expect(app.count(list + "id:global-leader-runtime-mark")).toBe(1);
  expect(
    app.shows(list + "id:global-leader-row >> text:gpt-6.3-astra · high"),
  ).toBe(true);
  expect(app.shows(list + "id:global-leader-row >> text:codex")).toBe(false);
  expect(app.shows(list + "id:global-leader-row >> text:Codex")).toBe(false);
  expect(app.accessibility(list + "id:global-leader-row")?.name).toBe("Leader");

  expect(app.count(settings + "id:runtime-picker-mark")).toBe(1);
  expect(
    app.shows(
      settings + "id:runtime-picker >> text:gpt-6.3-astra · high · dev",
    ),
  ).toBe(true);
  expect(app.shows(settings + "id:runtime-picker >> text:Codex")).toBe(false);
  expect(app.accessibility(settings + "id:runtime-picker")?.name).toBe(
    "Codex · gpt-6.3-astra · high · dev",
  );

  // Another settings button still writes the runtime name.
  expect(
    app.shows("id:other-runtime >> text:Codex · gpt-6.3-astra · high · dev"),
  ).toBe(true);
  expect(app.shows("id:other-runtime >> id:runtime-picker-mark")).toBe(false);
  await app.dispose();
});

test("switching the default Leader keeps a custom name and leaves other runtimes named", async () => {
  const app = await page();
  await app.press(settings + "id:runtime-picker");
  await app.waitFor("role:radio[Ada]");
  expect(app.shows("text:Codex · gpt-6.3-astra · high · dev")).toBe(true);
  await app.press("role:radio[Ada]");
  await app.waitUntil(() =>
    app
      .texts()
      .some((text) =>
        text?.includes(
          'call:conversations.switchGlobalLeader {"conversationId":"global-leader","previousAgentId":"codex-lead","agentId":"ada"}',
        ),
      ),
  );
  await app.waitFor(list + "id:global-leader-row >> text:Ada");
  expect(app.shows(list + "id:global-leader-runtime-mark")).toBe(false);
  expect(app.shows(list + "id:global-leader-row >> text:Ada")).toBe(true);
  // The named agent keeps her name; the Codex runtime word on the button becomes the mark.
  expect(
    app.shows(
      settings + "id:runtime-picker >> text:Ada · gpt-6.3-astra · high · dev",
    ),
  ).toBe(true);
  expect(app.shows(settings + "id:runtime-picker-mark")).toBe(true);
  expect(app.shows(settings + "id:runtime-picker >> text:Codex")).toBe(false);
  expect(app.accessibility(settings + "id:runtime-picker")?.name).toContain(
    "Ada · Codex",
  );

  await app.press("label:Use Codex helper");
  await app.waitFor(list + "id:global-leader-row >> text:Codex helper");
  expect(app.shows(list + "id:global-leader-runtime-mark")).toBe(false);
  expect(
    app.shows(
      settings +
        "id:runtime-picker >> text:Codex helper · gpt-6.3-astra · high · dev",
    ),
  ).toBe(true);

  await app.press("label:Use Grok runtime");
  await app.waitFor(
    list + "id:global-leader-row >> text:grok · grok-4.7 · high",
  );
  expect(app.shows(list + "id:global-leader-runtime-mark")).toBe(false);
  expect(app.shows(settings + "id:runtime-picker-mark")).toBe(false);
  expect(
    app.shows(
      settings + "id:runtime-picker >> text:Grok Build · grok-4.7 · high · dev",
    ),
  ).toBe(true);
  await app.dispose();
});

test("a narrow sidebar hides the Leader caption, and a long model truncates beside the mark", async () => {
  const app = await page();
  await app.press("label:Use long Codex model");
  await app.waitFor(list + "id:global-leader-runtime-mark");
  const row = app.layout(list + "id:global-leader-row")!;
  const logo = app.layout(list + "id:global-leader-runtime-mark")!;
  const model = app.layout(
    list +
      "id:global-leader-row >> text:a-very-long-model-name-that-must-ellipsize-in-the-sidebar · high",
  )!;
  expect(logo.clipped).toBe(false);
  expect(logo.width).toBe(avatar.sm);
  expect(model.x).toBeGreaterThanOrEqual(logo.x + logo.width);
  expect(model.x + model.width).toBeLessThanOrEqual(row.x + row.width + 1);
  expect(row.height).toBe(76);

  await app.press("label:Narrow sidebar");
  await app.waitUntil(
    () => app.shows(list + "id:global-leader-runtime-mark") === false,
  );
  expect(
    app.shows(
      list +
        "id:global-leader-row >> text:a-very-long-model-name-that-must-ellipsize-in-the-sidebar",
    ),
  ).toBe(false);
  expect(app.layout(list + "id:global-leader-row")!.height).toBe(76);
  expect(app.layout(list + "id:global-leader-avatar")!.clipped).toBe(false);
  await app.dispose();
});

test("a phone Leader row shows the Codex mark and not the runtime word", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:Leader");
  expect(app.count("id:global-leader-runtime-mark")).toBe(1);
  expect(app.shows("text:gpt-6.3-astra · high")).toBe(true);
  expect(app.shows("label:Leader >> text:codex")).toBe(false);
  await app.dispose();
});
