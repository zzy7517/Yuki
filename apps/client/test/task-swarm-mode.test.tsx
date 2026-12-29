import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

const fixture = "./fixtures/task-swarm-mode.tsx";

async function openTaskFixture(options: {
  layout?: "desktop" | "tablet" | "phone";
  width?: number;
  height?: number;
  scenario:
    | "leaf-switch"
    | "active-swarm"
    | "no-stop"
    | "ineligible-done"
    | "ineligible-parent"
    | "no-enable-op"
    | "legacy";
}) {
  const app = await open(fixture, {
    platform: "linux",
    width: options.width ?? 1280,
    height: options.height ?? 800,
    locale: "en-US",
    clock: {},
    storage: {
      layout: options.layout ?? "desktop",
      scenario: options.scenario,
    },
  });
  await expectPresent(app.clock).runFor(120);
  return app;
}

test("eligible leaf task switches one-way to Swarm mode via ConfirmDialog and renders eager 0-worker SwarmStrip + SwarmPanel", async () => {
  const app = await openTaskFixture({ scenario: "leaf-switch" });
  await app.waitFor("id:task-enable-swarm-button");
  expect(app.shows("id:task-header-swarm-badge")).toBe(false);
  expect(app.shows("id:swarm-strip")).toBe(false);
  expect(app.shows("id:composer-agent-picker")).toBe(true);
  expect(app.shows("text:New subtask")).toBe(true);

  // Cancel leaves task unchanged with zero `tasks.enableSwarm` RPC.
  await app.press("id:task-enable-swarm-button");
  await app.waitFor("text:Switch task to Swarm mode?");
  await app.press("label:Cancel");
  await expectPresent(app.clock).runFor(200);
  expect(app.texts("id:rpc-calls")[0] ?? "").not.toContain("tasks.enableSwarm");

  // Confirm invokes `tasks.enableSwarm`, removes the switch button, shows badge & eager 0-worker strip.
  await app.press("id:task-enable-swarm-button");
  await app.waitFor("text:Switch task to Swarm mode?");
  await app.press("label:Switch to Swarm mode >> nth=1");
  await app.waitFor("id:swarm-strip");

  expect(app.texts("id:rpc-calls")[0] ?? "").toContain("tasks.enableSwarm:t-1");
  expect(app.shows("id:task-enable-swarm-button")).toBe(false);
  expect(app.shows("id:task-header-swarm-badge")).toBe(true);
  expect(app.shows("id:composer-agent-picker")).toBe(false);
  expect(app.shows("text:New subtask")).toBe(false);
  expect(app.shows("text:Ready, no workers yet")).toBe(true);

  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-overview-empty");
  expect(app.shows("text:No workers spawned yet")).toBe(true);

  app.dispose();
});

test("phone layout places Switch to Swarm mode inside Title Details popover", async () => {
  const app = await openTaskFixture({
    layout: "phone",
    width: 390,
    height: 844,
    scenario: "leaf-switch",
  });
  await app.waitFor("label:Task details");
  expect(app.shows("id:task-enable-swarm-button")).toBe(false);

  await app.press("label:Task details");
  await app.waitFor("id:task-enable-swarm-popover-button");
  await app.press("id:task-enable-swarm-popover-button");
  await app.waitFor("text:Switch task to Swarm mode?");
  await app.press("label:Switch to Swarm mode");
  await app.waitFor("id:swarm-strip");
  expect(app.texts("id:rpc-calls")[0] ?? "").toContain("tasks.enableSwarm:t-1");

  app.dispose();
});

test("ineligible tasks and hosts lacking tasks.enableSwarm or swarms.get hide Swarm switch and Swarm chrome", async () => {
  for (const scenario of [
    "ineligible-done",
    "ineligible-parent",
    "no-enable-op",
    "legacy",
  ] as const) {
    const app = await openTaskFixture({ scenario });
    await app.waitFor("id:task-chat-context");
    expect(app.shows("id:task-enable-swarm-button")).toBe(false);
    expect(app.shows("id:swarm-strip")).toBe(false);
    if (scenario === "legacy") {
      expect(app.texts("id:wire-subs")[0] ?? "").not.toContain("swarms");
      expect(app.texts("id:rpc-calls")[0] ?? "").not.toContain("swarms.");
    }
    app.dispose();
  }
});

test("active Swarm task opens worker in swarmWorker central tab with branch/workdir bar, returns to coordinator, closes view-only, and separates Full Stop from single-worker stop", async () => {
  const app = await openTaskFixture({ scenario: "active-swarm" });
  await app.waitFor("id:swarm-strip");
  expect(app.shows("id:task-header-swarm-badge")).toBe(true);
  expect(app.shows("id:task-enable-swarm-button")).toBe(false);
  expect(app.shows("id:composer-agent-picker")).toBe(false);
  expect(app.shows("text:New subtask")).toBe(false);

  // Open SwarmPanel -> Members -> click worker `api` -> opens inside TaskDetail as `swarmWorker` central tab.
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");
  await app.press("role:tab >> text:Members");
  await app.waitFor("id:swarm-member-row-api");
  await app.press("id:swarm-member-row-api");
  await app.waitFor("id:swarm-worker-bar");

  // Worker tab bar & context bar display worker name, branch, workdir, and Back to coordinator button.
  expect(app.shows("id:center-tab-main")).toBe(true);
  expect(app.shows("id:center-tab-swarmWorker:conv-api")).toBe(true);
  expect(app.shows("id:swarm-worker-branch")).toBe(true);
  expect(app.shows("text:swarm/api-1")).toBe(true);
  expect(app.shows("id:swarm-worker-workdir")).toBe(true);
  expect(app.texts("id:swarm-worker-workdir")[0] ?? "").toBe(
    "/workspace/site/.worktrees/t-1-api",
  );

  // Inside the worker tab, pressing Stop stops ONLY that worker (`conversations.stop:conv-api`), NOT `tasks.stop`.
  await app.press("label:Stop reply");
  await expectPresent(app.clock).runFor(100);
  expect(app.texts("id:rpc-calls")[0] ?? "").toContain(
    "conversations.stop:conv-api",
  );
  expect(app.texts("id:rpc-calls")[0] ?? "").not.toContain("tasks.stop:");

  // Clicking Back to coordinator returns to the main Coordinator tab cleanly.
  await app.press("id:swarm-worker-back");
  await expectPresent(app.clock).runFor(100);

  // Open inherit worker `web` (`workdir: null`, no branch) and confirm Gap 1 fallback shows task workspace path & hides branch.
  await app.press("id:swarm-strip");
  await app.waitFor("id:swarm-panel");
  await app.press("role:tab >> text:Members");
  await app.waitFor("id:swarm-member-row-web");
  await app.press("id:swarm-member-row-web");
  await app.waitFor("id:swarm-worker-bar");
  expect(app.shows("id:center-tab-swarmWorker:conv-web")).toBe(true);
  expect(app.shows("id:swarm-worker-branch")).toBe(false);
  expect(app.shows("id:swarm-worker-workdir")).toBe(true);
  expect(app.texts("id:swarm-worker-workdir")[0] ?? "").toBe(
    "/workspace/site/.worktrees/t-1",
  );
  await app.press("id:swarm-worker-back");
  await expectPresent(app.clock).runFor(100);

  // Closing the worker tab closes ONLY the view and NEVER calls `swarms.kill`.
  await app.press("id:center-tab-close-swarmWorker:conv-api");
  await expectPresent(app.clock).runFor(100);
  expect(app.shows("id:center-tab-swarmWorker:conv-api")).toBe(false);
  expect(app.texts("id:rpc-calls")[0] ?? "").not.toContain("swarms.kill");

  // Even while Coordinator itself is idle (`status: "idle"`), active worker keeps Full Stop (`Stop swarm`) active and calls `tasks.stop`.
  await app.waitFor("label:Stop swarm");
  await app.press("label:Stop swarm");
  await expectPresent(app.clock).runFor(100);
  expect(app.texts("id:rpc-calls")[0] ?? "").toContain("tasks.stop:t-1");

  app.dispose();
});

test("an active swarm without a declared stop operation has no stop action", async () => {
  const app = await openTaskFixture({ scenario: "no-stop" });
  await app.waitFor("id:swarm-strip");
  expect(app.shows("label:Stop swarm")).toBe(false);
  app.dispose();
});
