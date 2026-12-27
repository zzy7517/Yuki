import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

// Desktop chat: one panel switch beside refresh, files inside the panel, and the
// switch stays put while files, running state, collapse and resize change.

const chat = (scenario: string, width = 1440, locale = "en-US") =>
  open("./fixtures/task-workspace.tsx", {
    width,
    height: 900,
    locale,
    platform: "web",
    storage: { scenario },
  });

test("desktop chat keeps one header switch while opening files directly, collapsing and resizing", async () => {
  const app = await chat("home");
  await app.waitFor("id:panel-header-toggle");
  expect(app.shows("id:chat-workspace-toggle")).toBe(false);
  expect(app.shows("id:panel-edge")).toBe(false);
  expect(app.count("label:Hide panel")).toBe(1);
  expect(app.accessibility("label:Hide panel")?.expanded).toBe(true);
  // Single-tab ordinary chat opens Files directly without a redundant Context or outer Files tab bar.
  await app.waitFor("text:Agent directory");
  expect(app.shows("label:Context")).toBe(false);
  expect(app.shows("text:Files")).toBe(false);
  expect(app.shows("id:workspace-tab-files")).toBe(true);
  expect(app.shows("id:workspace-tab-artifacts")).toBe(false);
  expect(app.shows("id:group-status")).toBe(false);
  const toggle = expectPresent(app.layout("id:panel-header-toggle"));
  expect(app.count("label:Hide panel")).toBe(1);
  expect(expectPresent(app.layout("id:panel-header-toggle")).x).toBe(toggle.x);
  expect(expectPresent(app.layout("id:panel-header-toggle")).y).toBe(toggle.y);
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  expect(app.shows("text:Agent directory")).toBe(false);
  expect(expectPresent(app.layout("id:panel-header-toggle")).y).toBe(toggle.y);
  expect(app.accessibility("label:Show panel")?.expanded).toBe(false);
  await app.press("label:Show panel");
  await app.waitFor("text:Agent directory");
  expect(app.accessibility("label:Hide panel")?.expanded).toBe(true);
  expect(app.shows("label:Resize panel")).toBe(true);
  app.dispose();
});

test("a tablet chat still opens files from the folder button", async () => {
  const app = await chat("home", 834);
  await app.waitFor("id:chat-workspace-toggle");
  expect(app.shows("label:Files")).toBe(false);
  await app.press("id:chat-workspace-toggle");
  await app.waitFor("text:Agent directory");
  app.dispose();
});

test("a task chat keeps its workspace switch and does not grow a second panel switch", async () => {
  const app = await chat("changes");
  await app.waitFor("id:task-workspace-toggle");
  expect(app.shows("id:chat-workspace-toggle")).toBe(false);
  expect(app.shows("id:panel-header-toggle")).toBe(false);
  expect(app.shows("id:workspace-panel")).toBe(true);
  const toggle = expectPresent(app.layout("id:task-workspace-toggle"));
  await app.press("id:task-workspace-toggle");
  await app.waitUntil(() => !app.shows("id:workspace-panel"));
  expect(expectPresent(app.layout("id:task-workspace-toggle")).y).toBe(
    toggle.y,
  );
  expect(app.shows("id:panel-header-toggle")).toBe(false);
  await app.press("id:task-workspace-toggle");
  await app.waitFor("id:workspace-panel");
  app.dispose();
});

test("the global Leader opens files from the Files tab without a folder button", async () => {
  const app = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "yuki://fixture/direct-project-single-leader-global-home-bound-leader-panel-/",
  });
  await app.waitFor("label:Files");
  expect(app.shows("id:chat-workspace-toggle")).toBe(false);
  expect(app.count("label:Hide panel")).toBe(1);
  const toggle = expectPresent(app.layout("id:panel-header-toggle"));
  await app.press("label:Files");
  await app.waitFor("label:README.md");
  expect(expectPresent(app.layout("id:panel-header-toggle")).x).toBe(toggle.x);
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  await app.press("label:Show panel");
  await app.waitFor("label:README.md");
  app.dispose();
});
