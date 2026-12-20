import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const fixture = "./fixtures/leader-caption.tsx";
const workspaceFixture = "./fixtures/leader-workspace.tsx";
const input = "id:eta-editor";
const side = "id:desktop-sidebar >> ";

/** What the host was asked, in order. */
const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []));
const called = (app: App, start: string) =>
  calls(app).some((call) => call.startsWith(start));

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

test("project rows show no Leader caption: no mark, no model, no prefix", async () => {
  const app = await caption();
  // The project name is there, and nothing of a Leader under it.
  expect(app.shows("label:Setsuna")).toBe(true);
  expect(app.shows("id:project-leader-runtime-setsuna")).toBe(false);
  expect(app.shows("label:Setsuna >> text:gpt-6.3-astra")).toBe(false);
  expect(app.shows("label:oar >> text:mistral-5-0-flash")).toBe(false);
  expect(app.shows("label:named >> text:Ada")).toBe(false);
  expect(app.texts()).not.toContain("Leader · Codex");
  expect(app.shows("label:Setsuna >> text:Leader ·")).toBe(false);
  expect(app.shows("label:bare >> text:No Leader yet")).toBe(false);
});

test("the project name still opens its main chat, and the arrow folds", async () => {
  const app = await caption();
  // The name keeps its own press target, separate from the arrow.
  expect(app.accessibility("label:Setsuna")?.role).toBe("button");
  await app.press("label:Setsuna");
  expect(app.shows("id:opened-project >> text:setsuna")).toBe(true);
});

test("the arrow still folds and unfolds the project", async () => {
  const app = await caption();
  await app.press("label:Expand Setsuna");
  await app.waitFor("label:#150 Codex row");
  expect(app.shows("label:Fold Setsuna")).toBe(true);
  await app.press("label:Fold Setsuna");
  await app.waitFor("label:Expand Setsuna");
  expect(app.shows("label:#150 Codex row")).toBe(false);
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
  expect(app.shows("id:global-leader-row")).toBe(true);
  // No Leader caption under the project's name in the sidebar.
  expect(app.shows(side + "label:site >> text:model")).toBe(false);
  expect(app.shows("id:project-leader-runtime-site")).toBe(false);
});

test("switching a runtime Leader keeps the draft and updates the composer mark", async () => {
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
  // The host took the new configuration; the sidebar shows no caption either way.
  await app.waitUntil(() =>
    called(app, 'call:projects.setRuntime {"projectId":"site"'),
  );
  expect(app.shows("id:runtime-picker-mark")).toBe(true);
  expect(app.shows("id:runtime-picker >> text:Codex")).toBe(false);
  expect(app.shows("id:project-leader-runtime-site")).toBe(false);
  expect(app.shows(side + "label:site >> text:fast")).toBe(false);
  expect(app.value(input)).toBe("Continue the review");
});

test("a phone project row shows no Leader caption", async () => {
  const app = await open(workspaceFixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:api");
  expect(app.shows("label:api >> text:model")).toBe(false);
  expect(app.shows("id:project-leader-runtime-api")).toBe(false);
  expect(app.shows("label:api >> text:Leader · Ada")).toBe(false);
});

test("task rows still show their own runtime marks", async () => {
  const app = await caption();
  await app.press("label:Expand Setsuna");
  await app.waitFor("label:#150 Codex row");
  expect(app.shows("id:task-runtime-task-codex-codex")).toBe(true);
});
