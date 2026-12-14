import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/external-runtime-bounds.tsx";

function openPage(page: string, locale: "en-US" | "zh-CN" = "en-US") {
  return open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale,
    urlScheme: `eta://fixture/${page}`,
  });
}

test("agent creator auto-pins primary, hides Follow the project and Persona on external runtime, and creates pinned agent", async () => {
  const app = await openPage("new-agent");
  expect(app.shows("label:Runs on")).toBe(true);
  expect(app.texts()).not.toContain("Follow the project");
  expect(app.texts()).toContain("studio");
  expect(app.shows("label:Persona")).toBe(false);

  await app.type("label:Name", "NewCody");
  await app.press("label:Runtime");
  await app.waitFor("label:Claude Code");
  await app.press("label:Claude Code");

  // Follow the project is omitted; primary machine is auto-selected; Persona stays hidden in both steps.
  expect(app.shows("label:Runs on")).toBe(true);
  expect(app.texts()).not.toContain("Follow the project");
  expect(app.texts()).toContain("studio");
  expect(app.shows("label:Persona")).toBe(false);
  await app.press("label:Next");
  await app.waitFor("label:Create");
  expect(app.shows("label:Persona")).toBe(false);

  await app.press("label:Create");
  await app.waitUntil(() =>
    app.texts().some((line) => line.startsWith("agents.create ")),
  );
  const callLine = app
    .texts()
    .find((line) => line.startsWith("agents.create "))!;
  const args = JSON.parse(callLine.slice("agents.create ".length));
  expect(args).toMatchObject({
    name: "NewCody",
    runtime: "claude",
    machineId: "m-primary",
    persona: "",
  });
});

test("a saved external agent keeps its machine too: the row says which, and nothing else can be picked", async () => {
  const app = await openPage("edit-ext");
  await app.waitFor("label:studio (primary)");
  expect(app.enabled("label:studio (primary)")).toBe(false);
  expect(app.shows("label:gpu-box")).toBe(false);
  expect(app.shows("label:Follow the project")).toBe(false);
  expect(app.texts()).toContain(
    "An agent keeps the machine it was made on: its folder, its conversations and its sessions are there. To run on another machine, make another agent.",
  );
});

test("agent editor disables Save if a broken external agent has null machineId until pinned", async () => {
  const app = await openPage("edit-null-ext");
  expect(app.shows("label:Follow the project")).toBe(false);
  expect(app.enabled("label:Save")).toBe(false);

  await app.press("label:studio (primary)");
  expect(app.enabled("label:Save")).toBe(true);
});

test("agent setting subtitle and Captain proposal card omit persona for external runtimes", async () => {
  const app = await openPage("list-and-proposals");
  const texts = app.texts();
  // Phone AgentSetting shows instructions, never legacy persona string.
  expect(texts).not.toContain("legacy-should-hide");
  expect(texts.some((t) => t.includes("Work on studio"))).toBe(true);
  expect(texts).not.toContain("legacy-hidden");
});

test("ConversationMembers lists the agents of the project's machine alone, in en-US and zh-CN", async () => {
  const en = await openPage("conv-members", "en-US");
  expect(en.enabled("label:PrimaryClaude")).toBe(true);
  // An agent of another machine is not listed at all, not even closed.
  expect(en.shows("label:DaemonAcp")).toBe(false);

  await en.press("label:Pick gpu-box");
  await en.waitFor("label:DaemonAcp");
  expect(en.shows("label:PrimaryClaude")).toBe(false);
  expect(en.enabled("label:DaemonAcp")).toBe(true);
  expect(en.texts().some((text) => text.includes("gpu-box"))).toBe(true);

  const zh = await openPage("conv-members", "zh-CN");
  await zh.press("label:Pick gpu-box");
  await zh.waitFor("label:DaemonAcp");
  expect(zh.shows("label:PrimaryClaude")).toBe(false);
});

test("NewGroup lists a project's machine's agents alone, and another project's when the project changes", async () => {
  const app = await openPage("new-conv");
  await app.waitFor("text:Studio App");
  await app.press("label:Studio App");
  await app.press("label:Next: pick members");
  await app.waitFor("label:PrimaryClaude");
  expect(app.shows("label:DaemonAcp")).toBe(false);

  // Back to the project step, another host picked above the list, and one of its projects:
  // its agents alone, and nothing kept of before.
  await app.press("label:Back");
  await app.press("label:Host");
  await app.press("label:gpu-box");
  await app.waitFor("label:GPU Job");
  await app.press("label:GPU Job");
  await app.press("label:Next: pick members");
  await app.waitFor("label:DaemonAcp");
  expect(app.shows("label:PrimaryClaude")).toBe(false);
  expect(app.enabled("label:Start")).toBe(true);
});

test("InviteAgents disables cross-machine external agents with Only on <machine>", async () => {
  const app = await openPage("invite");
  await app.waitFor("label:PrimaryClaude");
  expect(app.enabled("label:PrimaryClaude")).toBe(true);
  expect(app.enabled("label:DaemonAcp")).toBe(false);
  expect(app.texts()).toContain("Only on gpu-box");
  // A runtime is named as its maker does, as the agent form names it, not by its id.
  expect(app.texts()).toContain("Claude Code");
  expect(app.texts().includes("claude")).toBe(false);
});

test("NewTask excludes cross-machine external agents from Executor choices", async () => {
  const app = await openPage("new-task");
  await app.waitFor("label:Executor");
  await app.press("label:Executor");
  await app.waitFor("label:PrimaryClaude");
  expect(app.shows("label:Ada")).toBe(true);
  expect(app.shows("label:PrimaryClaude")).toBe(true);
  expect(app.shows("label:DaemonAcp")).toBe(false);
});

test("task comment @ mentions exclude cross-machine external agents", async () => {
  const app = await openPage("task-detail");
  await app.waitFor("label:Comment");
  await app.type("label:Comment", "@");
  await app.waitFor("label:Mention Ada");
  expect(app.shows("label:Mention Ada")).toBe(true);
  expect(app.shows("label:Mention PrimaryClaude")).toBe(true);
  expect(app.shows("label:Mention DaemonAcp")).toBe(false);
});

test("modelWarning shows See it in Runtimes instead of Go to model services for external runtimes", async () => {
  const ext = await openPage("edit-ext-missing-model");
  await ext.waitFor(
    "text:This model is no longer available. Choose another one.",
  );
  expect(ext.shows("label:Go to model services")).toBe(false);
  expect(ext.shows("label:See it in Runtimes")).toBe(true);
  await ext.press("label:See it in Runtimes");
  await ext.waitFor("text:open Runtimes");
  expect(ext.texts()).not.toContain("open modelServices");
});
