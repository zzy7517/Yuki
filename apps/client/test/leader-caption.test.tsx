import { expect, open, test } from "nsh/test";
import { avatar } from "../src/components/tokens";

const fixture = "./fixtures/leader-caption.tsx";
const workspaceFixture = "./fixtures/leader-workspace.tsx";
const input = "id:eta-editor";
const side = "id:desktop-sidebar >> ";

async function caption(
  options: { scheme?: "light" | "dark"; width?: number; locale?: string } = {},
) {
  const app = await open(fixture, {
    platform: "web",
    width: options.width ?? 1440,
    height: 900,
    locale: options.locale ?? "en-US",
    colorScheme: options.scheme ?? "light",
  });
  await app.waitFor("label:Setsuna");
  return app;
}

test("project Leader rows show the runtime mark and model only", async () => {
  const app = await caption();
  expect(app.shows("label:Setsuna >> text:gpt-6.3-astra")).toBe(true);
  expect(app.shows("id:project-leader-runtime-setsuna")).toBe(true);
  expect(app.shows("label:oar >> text:mistral-5-0-flash")).toBe(true);
  expect(app.shows("id:project-leader-runtime-oar")).toBe(true);
  expect(app.shows("label:named >> text:gpt-6.3-astra")).toBe(true);
  expect(app.shows("label:named >> text:Ada")).toBe(false);
  expect(app.texts()).not.toContain("Leader · Codex");
  expect(app.shows("label:Setsuna >> text:high")).toBe(false);
  expect(app.shows("label:Setsuna >> text:dev")).toBe(false);
  expect(app.shows("label:Setsuna >> text:Leader ·")).toBe(false);
  expect(app.layout("id:project-leader-runtime-setsuna")!.width).toBe(
    avatar.sm,
  );
});

test("missing marks, models, Leaders and agent records stay operable", async () => {
  const app = await caption();
  expect(app.shows("id:project-leader-runtime-nologo")).toBe(false);
  expect(app.shows("label:nologo >> text:gemini-flash")).toBe(true);
  expect(app.shows("id:project-leader-runtime-nomodel")).toBe(true);
  expect(app.shows("label:nomodel >> text:claude")).toBe(false);
  expect(app.shows("label:bare >> text:No Leader yet")).toBe(true);
  expect(app.shows("id:project-leader-runtime-bare")).toBe(false);
  expect(app.shows("label:missing >> text:gone")).toBe(false);
  await app.press("label:Drop agents");
  await app.waitUntil(
    () => app.shows("id:project-leader-runtime-setsuna") === false,
  );
  expect(app.shows("label:Setsuna >> text:gpt-6.3-astra")).toBe(false);
  await app.press("label:Setsuna");
  expect(app.shows("id:opened-project >> text:setsuna")).toBe(true);
});

test("clicking and keyboard still open the project Leader chat", async () => {
  const app = await caption();
  await app.press("label:oar");
  expect(app.shows("id:opened-project >> text:oar")).toBe(true);
  await app.press("label:Setsuna");
  await app.keyboard.press("enter");
  expect(app.shows("id:opened-project >> text:setsuna")).toBe(true);
});

test("the composer trigger swaps the runtime name for its mark", async () => {
  const app = await caption();
  expect(app.shows("id:runtime-picker-mark")).toBe(true);
  expect(
    app.shows("id:composer-runtime >> text:gpt-6.3-astra · high · dev"),
  ).toBe(true);
  expect(app.shows("id:composer-runtime >> text:Codex")).toBe(false);
  expect(
    app.shows("id:settings-runtime >> text:Codex · gpt-6.3-astra · high · dev"),
  ).toBe(true);
  expect(app.shows("id:settings-runtime >> id:runtime-picker-mark")).toBe(
    false,
  );
  await app.press("id:composer-runtime >> id:runtime-picker");
  await app.waitFor("text:Runtime configuration");
  expect(app.shows("text:Codex")).toBe(true);
  await app.press("label:Close");
  await app.type("label:Draft", " and more");
  await app.press("label:Use Vibe runtime");
  await app.waitFor(
    "id:composer-runtime >> text:mistral-5-0-flash · max · dev",
  );
  expect(app.shows("id:composer-runtime >> text:gpt-6.3-astra")).toBe(false);
  expect(app.value("label:Draft")).toBe("Keep this draft and more");
});

test("a named Leader chat still shows the agent name in the composer", async () => {
  const app = await open(workspaceFixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "eta://fixture/leader-direct-project-switchable-single-leader-global-home-bound-first-picker-runtime-mode/?conversation=main-site",
  });
  await app.waitFor("id:composer-agent-name >> text:Ada");
  expect(app.shows("id:runtime-picker")).toBe(false);
  expect(app.shows(side + "label:site >> text:model")).toBe(true);
  expect(app.shows("id:global-leader-row")).toBe(true);
});

test("switching a runtime Leader keeps the draft and updates the mark", async () => {
  const app = await open(workspaceFixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "eta://fixture/leader-direct-project-switchable-single-leader-global-home-bound-first-picker-runtime-mode-runtime-ada/?conversation=main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.waitFor("id:runtime-picker-mark");
  expect(app.shows("id:runtime-picker >> text:Codex")).toBe(false);
  await app.type(input, "Continue the review");
  await app.press("id:runtime-picker");
  await app.waitFor("text:Runtime configuration");
  expect(app.shows("text:Codex")).toBe(true);
  await app.type("label:Model", "fast");
  await app.press("label:Apply");
  await app.waitFor(side + "label:site >> text:fast");
  expect(app.shows("id:runtime-picker-mark")).toBe(true);
  expect(app.shows("text:fast")).toBe(true);
  expect(app.shows("id:runtime-picker >> text:Codex")).toBe(false);
  expect(app.value(input)).toBe("Continue the review");
});

test("a phone project row shows the runtime mark and model", async () => {
  const app = await open(workspaceFixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:api");
  expect(app.shows("label:api >> text:model")).toBe(true);
  expect(app.shows("id:project-leader-runtime-api")).toBe(true);
  expect(app.shows("label:api >> text:Leader · Ada")).toBe(false);
});

for (const scheme of ["light", "dark"] as const) {
  test(`narrow sidebar keeps the Leader mark and model (${scheme})`, async () => {
    const app = await caption({ scheme, width: 1440 });
    const row = app.layout("label:long")!;
    const logo = app.layout("id:project-leader-runtime-long")!;
    const model = app.layout(
      "label:long >> text:a-very-long-model-name-that-must-ellipsize-in-the-sidebar",
    )!;
    expect(logo.clipped).toBe(false);
    expect(logo.width).toBe(avatar.sm);
    expect(model.x).toBeGreaterThanOrEqual(logo.x + logo.width);
    expect(model.x + model.width).toBeLessThanOrEqual(row.x + row.width + 1);
  });
}

test("task rows still show their own runtime marks", async () => {
  const app = await caption();
  await app.press("label:Expand Setsuna");
  await app.waitFor("label:#150 Codex row");
  expect(app.shows("id:task-runtime-task-codex-codex")).toBe(true);
});
