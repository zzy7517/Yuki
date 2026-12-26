import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/prompts-settings.tsx";

test("legacy host without prompts ops hides Prompts in Settings", async () => {
  const app = await open(fixture, {
    width: 1360,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.waitFor("label:Chats");
  expect(app.shows("label:Prompts")).toBe(false);
  app.dispose();
});

test("lists all prompts including archived project and offline machine, supports search and CRUD", async () => {
  const app = await open(fixture, {
    width: 1360,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:prompt-row-code-review");
  await app.waitFor("id:prompt-row-deploy");

  // Archived project and offline SSH machine badges are still listed for inspection/repair.
  expect(app.texts()).toContain("/code-review");
  expect(app.texts()).toContain("/deploy");
  expect(app.texts()).toContain("发布检查");
  expect(app.texts()).toContain("Legacy (archived)");
  expect(app.texts()).toContain("box (offline)");
  expect(app.texts()).toContain("Codex");

  // Search filters by slug, name, and description.
  const search = "label:Search by /command, name, or description";
  await app.type(search, "deploy");
  await app.waitUntil(() => !app.shows("id:prompt-row-code-review"));
  expect(app.shows("id:prompt-row-deploy")).toBe(true);
  await app.clear(search);
  await app.waitFor("id:prompt-row-code-review");

  // Create a new prompt: Name auto-generates /slug, manual edit locks it, conflict shows inline.
  await app.press("label:New prompt");
  await app.waitFor("label:Create prompt");
  await app.type("label:Name", "Bug Triage");
  await app.waitUntil(() => app.value("label:Slash command") === "bug-triage");

  // Typing a conflicting slug triggers inline conflict error without closing dialog.
  await app.clear("label:Slash command");
  await app.type("label:Slash command", "code-review");
  await app.type("label:Prompt", "Inspect logs and reproduce first.");
  await app.press("label:Create prompt");
  await app.waitFor("text:Command /code-review is already in use");
  expect(app.shows("label:Create prompt")).toBe(true);

  // Fix slug to a valid unique one and save.
  await app.clear("label:Slash command");
  await app.type("label:Slash command", "bug-triage");
  await app.press("label:Create prompt");
  await app.waitFor("id:prompt-row-bug-triage");

  // Edit existing prompt: renaming never silently drifts /slug.
  await app.press("id:prompt-row-bug-triage >> label:/bug-triage");
  await app.waitFor("label:Save prompt");
  await app.clear("label:Name");
  await app.type("label:Name", "Root Cause Check");
  expect(app.value("label:Slash command")).toBe("bug-triage");
  await app.press("label:Save prompt");
  await app.waitUntil(() => !app.shows("label:Save prompt"));
  expect(app.texts()).toContain("Root Cause Check");

  // Delete prompt via ConfirmDialog.
  await app.press("id:prompt-row-bug-triage >> label:Delete prompt");
  await app.waitFor("text:Delete “Root Cause Check”?");
  await app.press("role:dialog >> label:Delete prompt");
  await app.waitUntil(() => !app.shows("id:prompt-row-bug-triage"));
  app.dispose();
});

test("renders Prompts settings in Chinese across phone layout", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "zh-CN",
  });
  await app.waitFor("id:prompt-row-deploy");
  expect(app.texts()).toContain("Legacy（已归档）");
  expect(app.texts()).toContain("box（离线）");
  expect(app.shows("label:新建提示词")).toBe(true);
  app.dispose();
});
