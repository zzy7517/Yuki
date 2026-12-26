import type { AgentView } from "@yuki/client-contracts";
import { expect, open, test } from "nsh/test";
import { scheduleFormAgents } from "../src/pages/schedules/schedule-form";

const fixture = "./fixtures/schedules.tsx";

type App = Awaited<ReturnType<typeof open>>;

const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => text.split("\n"))
    .filter((line) => line.length > 0);

test("hides Schedules navigation when host omits schedules capability", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.waitFor("label:Inbox");
  expect(app.shows("label:Schedules")).toBe(false);
  app.dispose();
});

test("lists schedules, supports pause/resume and opens run session from history", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Schedules");
  await app.press("label:Schedules");
  await app.waitFor("text:Daily repo check");

  await app.press("label:More");
  await app.waitFor("label:Pause");
  await app.press("label:Pause");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("schedules.pause ")),
  );

  await app.press("label:More");
  await app.waitFor("label:Resume");
  await app.press("label:Resume");
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("schedules.resume ")),
  );

  await app.press("label:More");
  await app.waitFor("label:Run history");
  await app.press("label:Run history");
  await app.waitFor("label:Open session");
  await app.press("label:Open session");
  await app.waitFor("text:All checks green on main.");
  app.dispose();
});

test("creates a new schedule via the modal form", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Schedules");
  await app.press("label:Schedules");
  await app.waitFor("label:New schedule");
  await app.press("label:New schedule");
  await app.waitFor("label:Create");

  await app.type("label:Name", "Weekly audit");
  await app.type("label:Prompt", "Check open dependencies");
  await app.press("label:Create");

  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("schedules.create ")),
  );
  await app.waitFor("text:Weekly audit");
  app.dispose();
});

test("clicking a schedule Inbox row opens its standalone conversation", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:desktop-sidebar >> label:Daily repo check");
  await app.press("id:desktop-sidebar >> label:Daily repo check");
  await app.waitFor("text:All checks green on main.");
  expect(app.shows("id:task-chat")).toBe(false);
  app.dispose();
});

test("filters schedule form agents by machine via agentsForMachine and excludes systemRole", () => {
  const base = {
    runtime: "claude",
    machineName: "studio",
    avatar: null,
    status: "idle",
    home: "/home/dev/.yuki/agents/a",
    model: null,
    thinkingLevel: null,
    canLead: true,
    isHomeLeader: false,
    createdAt: 0,
    updatedAt: 0,
  };
  const legacyLocal = {
    ...base,
    id: "agent-legacy",
    name: "Legacy Local",
    machineId: null,
    systemRole: null,
  } as unknown as AgentView;
  const captain = {
    ...base,
    id: "agent-captain",
    name: "El Capitan",
    machineId: "m-local",
    systemRole: "captain",
  } as unknown as AgentView;
  const sshAgent = {
    ...base,
    id: "agent-ssh",
    name: "Remote Runner",
    machineId: "m-ssh",
    systemRole: null,
  } as unknown as AgentView;
  const runtimeOnly = {
    ...base,
    id: "agent-rt",
    name: "Runtime Only",
    machineId: "m-ssh",
    runtimeOnly: true,
    systemRole: null,
  } as unknown as AgentView;

  const all = [legacyLocal, captain, sshAgent, runtimeOnly];

  // Primary machine project includes legacy machineId=null agent, excludes captain & SSH agent.
  expect(
    scheduleFormAgents(all, "m-local", "m-local").map((a) => a.id),
  ).toEqual(["agent-legacy"]);

  // SSH machine project must NOT include legacy machineId=null primary agent, captain, or runtimeOnly.
  expect(scheduleFormAgents(all, "m-ssh", "m-local").map((a) => a.id)).toEqual([
    "agent-ssh",
  ]);
});

test("ignores stale slow runs response when switching between schedule run history modals", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/runs-race",
  });
  await app.waitFor("label:Schedules");
  await app.press("label:Schedules");
  await app.waitFor("text:Daily repo check");
  await app.waitFor("text:Fast schedule");

  // Open run history for first (slow) schedule; its request stays pending.
  await app.press("label:More >> nth=0");
  await app.waitFor("label:Run history");
  await app.press("label:Run history");
  await app.waitUntil(() =>
    calls(app).some((line) => line.includes('"id":"sched-1"')),
  );

  // Close modal and immediately open run history for second (fast) schedule.
  await app.press("label:Close");
  await app.press("label:More >> nth=1");
  await app.waitFor("label:Run history");
  await app.press("label:Run history");
  await app.waitFor("text:Fast schedule output");

  // Wait until the slow response for sched-1 finishes resolving.
  await app.waitUntil(() =>
    calls(app).some((line) => line.startsWith("runs.slow_resolved")),
  );

  // Current modal must still show sched-2's runs, never overwritten by sched-1's stale response.
  expect(app.shows("text:Fast schedule output")).toBe(true);
  expect(app.shows("text:Stale slow output")).toBe(false);
  app.dispose();
});

test("displays agent creator attribution badge only on agent-created schedules", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/runs-race",
  });
  await app.waitFor("label:Schedules");
  await app.press("label:Schedules");
  await app.waitFor("text:Daily repo check");
  await app.waitFor("text:Fast schedule");

  // sched-2 has createdByKind="agent", createdByAgentId="agent-1" ("Reviewer")
  expect(app.shows("text:Created by Reviewer")).toBe(true);
  app.dispose();
});
