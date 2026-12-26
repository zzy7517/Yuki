/*
 * Agent MCP schedule tools (`apps/host/src/schedules/tools.ts`):
 * - Autonomous create, list/inspect, update, pause, resume, delete directly on `HostSchedules`.
 * - Full reuse of the unified local + SSH scheduler, SQLite store, Inbox, and Wire state.
 * - Safety guardrails: >=5m cadence, per-project & host quotas, duplicate guard, scope & machine
 *   boundaries, creator provenance, structural anti-self-reproduction, and round-budget membership.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Event, Runtime, SessionOptions } from "@botiverse/oar";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import { afterEach, describe, expect, it } from "vitest";
import { Agents } from "../src/agents";
import { Engine } from "../src/conversations/engine";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Machines } from "../src/machines";
import { createWire } from "../src/pipe/wire-service";
import { Projects } from "../src/projects";
import { RuntimeBindings } from "../src/runtime-bindings";
import { HostSchedules, type LocalScheduleRunner } from "../src/schedules";
import {
  sessionScheduleTools,
  type ScheduleGuardrailLimits,
} from "../src/schedules/tools";
import { Settings } from "../src/settings";
import { SshHosts } from "../src/ssh/hosts";
import { Store } from "../src/store";
import { TaskInbox } from "../src/tasks/inbox";
import {
  GLOBAL_LEADER_SURVEY_TOOLS,
  isGlobalLeaderSurveyTool,
} from "../src/tasks/leader-round-budget";
import { projectsLedBy } from "../src/tasks/standing";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SIGNAL = { signal: new AbortController().signal };

async function callTool(
  tools: readonly HostTool[],
  name: string,
  input: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  const result: HostToolResult = await tool.handler(input, SIGNAL);
  if (typeof result === "string") return { text: result, isError: false };
  const text = result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  return { text, isError: result.isError === true };
}

function extractScheduleId(text: string): string {
  const match = /\(id:\s*([^)]+)\)/.exec(text);
  if (!match?.[1]) {
    throw new Error(`Could not extract schedule id from:\n${text}`);
  }
  return match[1].trim();
}

function createHarness(options?: {
  clock?: () => number;
  runner?: LocalScheduleRunner;
  runtimeOf?: (runtimeId: string) => Runtime | undefined;
  limits?: ScheduleGuardrailLimits;
  sshOnline?: boolean;
}) {
  let clock = Date.parse("2026-06-01T08:00:00.000Z");
  const now = options?.clock ?? (() => clock);
  const dir = mkdtempSync(join(tmpdir(), "yuki-schedule-tools-"));
  const alphaDir = join(dir, "alpha");
  const betaDir = join(dir, "beta");
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  dirs.push(dir);

  const db = openDatabase(join(dir, "yuki.sqlite"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  const store = new Store(db);
  const machines = new Machines(store);
  const primary = machines.seed();
  const wire = createWire({ warn: () => undefined });
  const settings = new Settings(store);
  const projects = new Projects(store, { now });
  const sshMachineId = "m-ssh-1";
  store.run(
    "INSERT INTO machine (id, kind, name, status, created_at, last_seen_at) VALUES (?, 'ssh', ?, 'online', ?, ?)",
    sshMachineId,
    "prod-box",
    now(),
    now(),
  );
  store.run(
    "INSERT INTO ssh_host (id, machine_id, label, host, source, created_at, updated_at) VALUES (?, ?, ?, ?, 'manual', ?, ?)",
    "ssh-host-1",
    sshMachineId,
    "prod-box",
    "prod.example.internal",
    now(),
    now(),
  );
  const agents = new Agents(store, projects, {
    primary,
    home: join(dir, "agents"),
    installed: () => true,
    refused: () => undefined,
    ssh: {
      isMachine: (id) => id === sshMachineId,
      requireRuntimes: () => ({ get: () => ({}) }),
    },
    now,
  });
  const bindings = new RuntimeBindings(
    agents,
    settings,
    (() => ({
      agentHome: async (id: string) => {
        const homePath = join(dir, "agents", id);
        mkdirSync(homePath, { recursive: true });
        return { id, path: homePath };
      },
    })) as never,
    () => undefined,
  );
  const inbox = new TaskInbox(store, now, () => wire.pushNow("inbox"));

  const sshRequests: { method: string; params: Record<string, unknown> }[] = [];
  let sshConnected = options?.sshOnline ?? false;
  const fakeSsh = {
    list: () => [{ machineId: sshMachineId, label: "prod-box", host: "prod" }],
    byMachine: (id: string) =>
      id === sshMachineId
        ? { machineId: sshMachineId, label: "prod-box", host: "prod" }
        : undefined,
    program: (id: string) =>
      id === sshMachineId && sshConnected
        ? {
            hello: {
              capabilities: [
                "schedules.sync",
                "schedules.upsert",
                "schedules.delete",
                "schedules.runNow",
                "schedules.pullRuns",
              ],
            },
            request: async (
              method: string,
              params: Record<string, unknown>,
            ) => {
              sshRequests.push({ method, params });
              if (method === "schedules.pullRuns") {
                return { runs: [], schedules: [] };
              }
              return { synced: true, deleted: true };
            },
          }
        : null,
    onChange: () => () => undefined,
    watch: () => () => undefined,
  } as unknown as SshHosts;

  const engine = new Engine({
    store,
    projects,
    agents,
    sessions: {} as never,
    attachments: {} as never,
    projectWorkspace: async () => ({}) as never,
    scheduleFor: () => undefined,
    label: (id) => id,
    changed: () => undefined,
    now,
    warn: () => undefined,
  });

  const localAgent = agents.create({
    name: "Ada",
    runtime: "claude",
    machineId: primary.id,
  });
  const leaderAgent = agents.create({
    name: "Leader",
    runtime: "claude",
    machineId: primary.id,
  });
  const remoteAgent = agents.create({
    name: "RemoteBot",
    runtime: "codex",
    machineId: sshMachineId,
  });

  const alpha = projects.ensure({
    name: "Alpha",
    path: alphaDir,
    machineId: primary.id,
    git: false,
  }).record;
  const beta = projects.ensure({
    name: "Beta",
    path: betaDir,
    machineId: primary.id,
    git: false,
  }).record;
  const remoteProject = projects.ensure({
    name: "ProdApp",
    path: "/srv/prod-app",
    machineId: sshMachineId,
    git: false,
  }).record;

  const alphaChat = engine.conversations.create(
    {
      name: "Alpha Chat",
      directoryIds: [alpha.primary!.id],
      agentIds: [localAgent.id],
      stewardId: localAgent.id,
    },
    {
      project: alpha,
      directories: [alpha.primary!],
      agentOf: (id) => agents.get(id),
    },
  );
  const leaderHome = projects.homeOf(leaderAgent.id)!;
  const leaderChat = engine.conversations.create(
    {
      name: "Global Leader",
      directoryIds: [leaderHome.primary!.id],
      agentIds: [leaderAgent.id],
      stewardId: leaderAgent.id,
    },
    {
      project: leaderHome,
      directories: [leaderHome.primary!],
      agentOf: (id) => agents.get(id),
    },
  );

  const schedules = new HostSchedules({
    store,
    wire,
    projects,
    agents,
    bindings,
    engine,
    inbox,
    ssh: fakeSsh,
    primaryMachineId: primary.id,
    dataDir: dir,
    runtimeOf: options?.runtimeOf ?? (() => undefined),
    localRunner:
      options?.runner ??
      (async (req) => ({
        output: `Ran: ${req.schedule.prompt}`,
        error: null,
        nativeSessionId: null,
      })),
    now,
    timer: false,
    warn: () => undefined,
  });
  const off = schedules.register();

  const machineName = (id: string | null | undefined): string => {
    if (id === primary.id || id == null) return primary.name;
    if (id === sshMachineId) return "prod-box";
    return id;
  };
  const machineOnline = (id: string): boolean =>
    id === primary.id ? true : id === sshMachineId ? sshConnected : false;

  const makeToolsFor = (mode: "project_alpha" | "global_leader") => {
    const isLeader = mode === "global_leader";
    const conv = isLeader ? leaderChat : alphaChat;
    const proj = isLeader ? leaderHome : alpha;
    const agentId = isLeader ? leaderAgent.id : localAgent.id;
    return sessionScheduleTools(
      {
        schedules,
        projects,
        agents,
        primaryId: primary.id,
        machineName,
        machineOnline,
        now,
        limits: options?.limits,
      },
      {
        agentId,
        place: () => ({ conversation: conv, project: proj }),
        isGeneralChat: () => isLeader,
        ledProjects: () =>
          projectsLedBy(
            { agentId, project: proj, conversationId: conv.id },
            { conversationId: leaderChat.id, agentId: leaderAgent.id },
            projects.list(),
          ),
      },
    );
  };

  return {
    primary,
    sshMachineId,
    sshRequests,
    setSshConnected: (connected: boolean) => {
      sshConnected = connected;
    },
    setClock: (ms: number) => {
      clock = ms;
    },
    projects,
    agents,
    inbox,
    schedules,
    localAgent,
    leaderAgent,
    remoteAgent,
    alpha,
    beta,
    remoteProject,
    alphaChat,
    leaderChat,
    makeToolsFor,
    close: () => {
      off();
      db.close();
    },
  };
}

describe("agent MCP schedule tools (unified HostSchedules + safety guardrails)", () => {
  it("supports full create, list/inspect, tick execution, update, pause, resume, and delete lifecycle", async () => {
    const h = createHarness();
    try {
      const tools = h.makeToolsFor("project_alpha");

      // 1. Create schedule in bound project chat (defaults project to Alpha and executor to self Ada).
      const created = await callTool(tools, "create_schedule", {
        name: "Daily repo patrol",
        prompt: "Check git status and summarize recent commits.",
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        max_runs: 5,
      });
      expect(created.isError).toBe(false);
      expect(created.text).toContain("Created schedule.");
      expect(created.text).toContain("Created by: agent:Ada");
      expect(created.text).toContain("Upcoming runs:");
      const id = extractScheduleId(created.text);

      // Persisted on unified HostSchedules with full agent provenance.
      const stored = h.schedules.getView(id)!;
      expect(stored.name).toBe("Daily repo patrol");
      expect(stored.projectId).toBe(h.alpha.id);
      expect(stored.agentId).toBe(h.localAgent.id);
      expect(stored.createdByKind).toBe("agent");
      expect(stored.createdByAgentId).toBe(h.localAgent.id);
      expect(stored.createdByConversationId).toBe(h.alphaChat.id);
      expect(stored.status).toBe("active");

      // 2. Execute via HostSchedules.tick() -> lands in Inbox and records run history.
      h.setClock(Date.parse("2026-06-01T09:00:00.000Z"));
      await h.schedules.tick();
      await h.schedules.waitForIdle();
      expect(h.inbox.list("open", "schedule")).toHaveLength(1);

      // 3. List and inspect single schedule (shows full prompt, next 5 runs, and recent runs).
      const listed = await callTool(tools, "list_schedules", {});
      expect(listed.isError).toBe(false);
      expect(listed.text).toContain("Daily repo patrol");
      expect(listed.text).toContain("by: agent:Ada");

      const detail = await callTool(tools, "list_schedules", { id });
      expect(detail.isError).toBe(false);
      expect(detail.text).toContain(
        "Check git status and summarize recent commits.",
      );
      expect(detail.text).toContain("Recent runs (1):");
      expect(detail.text).toContain("Ran: Check git status");

      // 4. Update schedule cadence, prompt, and switch executor to bare runtime + bare model id
      // (as returned by list_host_runtimes without `<runtime>:` prefix).
      const updated = await callTool(tools, "update_schedule", {
        id,
        name: "Hourly repo patrol",
        cron: "0 * * * *",
        runtime: "codex",
        model: "gpt-5.4",
        thinking_level: "medium",
        max_runs: 10,
      });
      expect(updated.isError, updated.text).toBe(false);
      const afterUpdate = h.schedules.getView(id)!;
      expect(afterUpdate.name).toBe("Hourly repo patrol");
      expect(afterUpdate.cron).toBe("0 * * * *");
      expect(afterUpdate.runtimeId).toBe("codex");
      expect(afterUpdate.model).toBe("codex:gpt-5.4");
      expect(afterUpdate.thinkingLevel).toBe("medium");
      expect(afterUpdate.maxRuns).toBe(10);

      // 5. Pause and resume.
      const paused = await callTool(tools, "pause_schedule", { id });
      expect(paused.isError).toBe(false);
      expect(h.schedules.getView(id)!.status).toBe("paused");

      const resumed = await callTool(tools, "resume_schedule", { id });
      expect(resumed.isError).toBe(false);
      expect(h.schedules.getView(id)!.status).toBe("active");
      expect(h.schedules.getView(id)!.nextRunAt).not.toBeNull();

      // 6. Delete.
      const deleted = await callTool(tools, "delete_schedule", { id });
      expect(deleted.isError).toBe(false);
      expect(h.schedules.getView(id)).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("supports SSH remote projects both online (immediate upsert/delete) and offline (honest pending sync)", async () => {
    const h = createHarness({ sshOnline: false });
    try {
      const leaderTools = h.makeToolsFor("global_leader");

      // Offline SSH creation succeeds and warns honestly that sync is pending reconnect.
      const offlineCreate = await callTool(leaderTools, "create_schedule", {
        name: "Remote health check",
        prompt: "Check prod health",
        cron: "*/15 * * * *",
        timezone: "UTC",
        project: "ProdApp",
      });
      expect(offlineCreate.isError, offlineCreate.text).toBe(false);
      expect(offlineCreate.text).toContain("currently offline");
      expect(h.sshRequests).toHaveLength(0);
      const id = extractScheduleId(offlineCreate.text);
      expect(h.schedules.getView(id)!.machineId).toBe(h.sshMachineId);
      expect(h.schedules.getView(id)!.agentId).toBe(h.remoteAgent.id);
      expect(h.schedules.getView(id)!.remoteSyncedAt).toBeNull();

      // Once SSH comes online, update and delete push immediately to the remote daemon.
      h.setSshConnected(true);
      const onlineUpdate = await callTool(leaderTools, "update_schedule", {
        id,
        cron: "0 * * * *",
      });
      expect(onlineUpdate.isError).toBe(false);
      expect(
        h.sshRequests.some((req) => req.method === "schedules.upsert"),
      ).toBe(true);
      expect(h.schedules.getView(id)!.remoteSyncedAt).not.toBeNull();

      const onlineDelete = await callTool(leaderTools, "delete_schedule", {
        id,
      });
      expect(onlineDelete.isError).toBe(false);
      expect(
        h.sshRequests.some((req) => req.method === "schedules.delete"),
      ).toBe(true);
    } finally {
      h.close();
    }
  });

  it("enforces minimum 5-minute cadence on create, update, and resume (including human-created 1m schedules)", async () => {
    const h = createHarness();
    try {
      const tools = h.makeToolsFor("project_alpha");

      // Reject high-frequency expressions on create.
      for (const badCron of [
        "* * * * *",
        "*/4 * * * *",
        "0,2,4 * * * *",
        "0,59 0,23 * * *",
      ]) {
        const res = await callTool(tools, "create_schedule", {
          name: `Too fast ${badCron}`,
          prompt: "Loop forever",
          cron: badCron,
          timezone: "UTC",
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("5-minute minimum");
      }

      // Reject impossible calendar date and invalid timezone.
      const feb30 = await callTool(tools, "create_schedule", {
        name: "Impossible",
        prompt: "Never runs",
        cron: "0 0 30 2 *",
        timezone: "UTC",
      });
      expect(feb30.isError).toBe(true);
      expect(feb30.text).toContain("never matches");

      const badTz = await callTool(tools, "create_schedule", {
        name: "Bad TZ",
        prompt: "Run",
        cron: "0 9 * * *",
        timezone: "Mars/Olympus",
      });
      expect(badTz.isError).toBe(true);
      expect(badTz.text).toContain("Invalid timezone");

      // Create valid 5-minute schedule, then verify update rejects tightening below 5 minutes.
      const valid = await callTool(tools, "create_schedule", {
        name: "Valid 5m check",
        prompt: "Check CI",
        cron: "*/5 * * * *",
        timezone: "UTC",
      });
      expect(valid.isError).toBe(false);
      const id = extractScheduleId(valid.text);

      const badUpdate = await callTool(tools, "update_schedule", {
        id,
        cron: "*/2 * * * *",
      });
      expect(badUpdate.isError).toBe(true);
      expect(badUpdate.text).toContain("5-minute minimum");

      // Human creates a paused 1-minute schedule; agent must NOT be allowed to resume it.
      const humanFast = await h.schedules.createSchedule({
        name: "Human 1m test",
        prompt: "Fast ping",
        projectId: h.alpha.id,
        cron: "* * * * *",
        timezone: "UTC",
        initialStatus: "paused",
        createdByKind: "user",
      });
      const resumeFast = await callTool(tools, "resume_schedule", {
        id: humanFast.id,
      });
      expect(resumeFast.isError).toBe(true);
      expect(resumeFast.text).toContain("5-minute minimum");
      expect(h.schedules.getView(humanFast.id)!.status).toBe("paused");
    } finally {
      h.close();
    }
  });

  it("enforces duplicate protection and active/total schedule quotas", async () => {
    const h = createHarness({
      limits: {
        maxActivePerProject: 2,
        maxActiveTotal: 3,
        maxNonCompletedTotal: 4,
      },
    });
    try {
      const leaderTools = h.makeToolsFor("global_leader");

      const first = await callTool(leaderTools, "create_schedule", {
        name: "CI patrol",
        prompt: "Inspect CI",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
      });
      expect(first.isError).toBe(false);

      // Duplicate name+cron in same project refused by default.
      const dup = await callTool(leaderTools, "create_schedule", {
        name: "ci patrol",
        prompt: "Different prompt",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
      });
      expect(dup.isError).toBe(true);
      expect(dup.text).toContain("already exists");

      // Duplicate allowed when allow_duplicate: true.
      const second = await callTool(leaderTools, "create_schedule", {
        name: "CI patrol",
        prompt: "Second copy",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
        allow_duplicate: true,
      });
      expect(second.isError).toBe(false);

      // Per-project active cap (2) blocks 3rd active schedule in Alpha.
      const thirdAlpha = await callTool(leaderTools, "create_schedule", {
        name: "Third Alpha",
        prompt: "Too many in Alpha",
        cron: "0 10 * * *",
        timezone: "UTC",
        project: "Alpha",
      });
      expect(thirdAlpha.isError).toBe(true);
      expect(thirdAlpha.text).toContain(
        "Active schedule limit reached for project",
      );

      // Paused creation still works until maxNonCompletedTotal, then resume is blocked by active cap.
      const pausedAlpha = await callTool(leaderTools, "create_schedule", {
        name: "Paused Alpha",
        prompt: "Waiting",
        cron: "0 11 * * *",
        timezone: "UTC",
        project: "Alpha",
        paused: true,
      });
      expect(pausedAlpha.isError).toBe(false);
      const pausedId = extractScheduleId(pausedAlpha.text);
      expect(h.schedules.getView(pausedId)!.status).toBe("paused");

      const resumeBlocked = await callTool(leaderTools, "resume_schedule", {
        id: pausedId,
      });
      expect(resumeBlocked.isError).toBe(true);
      expect(resumeBlocked.text).toContain(
        "Active schedule limit reached for project",
      );

      // Host-wide active cap (3) allows 1 in Beta, then blocks the next total non-completed (cap 4).
      const betaOne = await callTool(leaderTools, "create_schedule", {
        name: "Beta check",
        prompt: "Check Beta",
        cron: "0 12 * * *",
        timezone: "UTC",
        project: "Beta",
      });
      expect(betaOne.isError).toBe(false);

      const overTotal = await callTool(leaderTools, "create_schedule", {
        name: "Over non-completed",
        prompt: "Too many total",
        cron: "0 13 * * *",
        timezone: "UTC",
        project: "Beta",
        paused: true,
      });
      expect(overTotal.isError).toBe(true);
      expect(overTotal.text).toContain("non-completed schedules");
    } finally {
      h.close();
    }
  });

  it("enforces project chat scope isolation, Global Leader project requirement, and machine compatibility", async () => {
    const h = createHarness();
    try {
      const alphaTools = h.makeToolsFor("project_alpha");
      const leaderTools = h.makeToolsFor("global_leader");

      // Global Leader must pass project explicitly (never guess).
      const missingProject = await callTool(leaderTools, "create_schedule", {
        name: "Missing project",
        prompt: "Do work",
        cron: "0 9 * * *",
        timezone: "UTC",
      });
      expect(missingProject.isError).toBe(true);
      expect(missingProject.text).toContain("list_projects");

      // Leader creates a schedule in Beta.
      const betaRes = await callTool(leaderTools, "create_schedule", {
        name: "Beta nightly",
        prompt: "Run beta tests",
        cron: "0 2 * * *",
        timezone: "UTC",
        project: "Beta",
      });
      expect(betaRes.isError).toBe(false);
      const betaId = extractScheduleId(betaRes.text);

      // Project Alpha chat cannot list, create, update, pause, resume, or delete Beta schedules.
      const alphaList = await callTool(alphaTools, "list_schedules", {});
      expect(alphaList.isError).toBe(false);
      expect(alphaList.text).not.toContain("Beta nightly");

      const crossCreate = await callTool(alphaTools, "create_schedule", {
        name: "Sneaky Beta",
        prompt: "Cross project",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Beta",
      });
      expect(crossCreate.isError).toBe(true);
      expect(crossCreate.text).toContain('only manage schedules for "Alpha"');

      for (const [toolName, args] of [
        ["list_schedules", { id: betaId }],
        ["update_schedule", { id: betaId, name: "Hacked" }],
        ["pause_schedule", { id: betaId }],
        ["resume_schedule", { id: betaId }],
        ["delete_schedule", { id: betaId }],
      ] as const) {
        const res = await callTool(alphaTools, toolName, { ...args });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('only manage schedules for "Alpha"');
      }

      // Cross-machine agent mismatch is refused cleanly.
      const wrongMachine = await callTool(leaderTools, "create_schedule", {
        name: "Wrong machine",
        prompt: "Check Alpha with remote bot",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
        agent: "RemoteBot",
      });
      expect(wrongMachine.isError).toBe(true);
      expect(wrongMachine.text).toContain("prod-box");

      // Passing both agent and runtime is refused cleanly.
      const bothExecutors = await callTool(leaderTools, "create_schedule", {
        name: "Ambiguous executor",
        prompt: "Check Alpha",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
        agent: "Ada",
        runtime: "codex",
      });
      expect(bothExecutors.isError).toBe(true);
      expect(bothExecutors.text).toContain("not both");
    } finally {
      h.close();
    }
  });

  it("prevents structural self-reproduction (scheduled sessions mount zero MCP servers) and classifies round budget tools", async () => {
    // 1. Verify round budget classification: list_schedules is survey, writes are exempt.
    expect(GLOBAL_LEADER_SURVEY_TOOLS.has("list_schedules")).toBe(true);
    for (const writeTool of [
      "create_schedule",
      "update_schedule",
      "pause_schedule",
      "resume_schedule",
      "delete_schedule",
    ]) {
      expect(isGlobalLeaderSurveyTool(writeTool)).toBe(false);
    }

    // 2. Verify HostSchedules local OAR runner never attaches mcpServers to scheduled sessions.
    const capturedOptions: SessionOptions[] = [];
    const fakeRuntime = {
      id: "claude",
      installation: async () => ({ kind: "available" as const }),
      session: async (_inst: unknown, options: SessionOptions) => {
        capturedOptions.push(options);
        let observer: ((event: Event) => void) | undefined;
        return {
          id: "sched-sess-1",
          events: (cb: (event: Event) => void) => {
            observer = cb;
            return () => {
              observer = undefined;
            };
          },
          prompt: async () => {
            observer?.({
              seq: 1,
              receivedAt: Date.parse("2026-06-01T09:00:00.000Z"),
              sessionId: "sched-sess-1",
              agentPath: [],
              kind: "text_delta",
              text: "All good",
            });
            observer?.({
              seq: 2,
              receivedAt: Date.parse("2026-06-01T09:00:01.000Z"),
              sessionId: "sched-sess-1",
              agentPath: [],
              kind: "turn_ended",
              outcome: { kind: "completed" },
            });
            return { kind: "accepted" as const };
          },
          abort: async () => undefined,
          dispose: async () => undefined,
        };
      },
    } as unknown as Runtime;

    const dir = mkdtempSync(join(tmpdir(), "yuki-sched-nomcp-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    dirs.push(dir);
    const db = openDatabase(join(dir, "yuki.sqlite"));
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const store = new Store(db);
    const primary = new Machines(store).seed();
    const wire = createWire({ warn: () => undefined });
    const projects = new Projects(store, { now: () => clock });
    const agents = new Agents(store, projects, {
      primary,
      home: join(dir, "agents"),
      installed: () => true,
      refused: () => undefined,
      now: () => clock,
    });
    const inbox = new TaskInbox(
      store,
      () => clock,
      () => undefined,
    );
    const engine = new Engine({
      store,
      projects,
      agents,
      sessions: {} as never,
      attachments: {} as never,
      projectWorkspace: async () => ({}) as never,
      scheduleFor: () => undefined,
      label: (id) => id,
      changed: () => undefined,
      now: () => clock,
      warn: () => undefined,
    });
    const agent = agents.create({
      name: "Runner",
      runtime: "claude",
      machineId: primary.id,
    });
    const project = projects.ensure({
      name: "Repo",
      path: repoDir,
      machineId: primary.id,
      git: false,
    }).record;
    const sched = new HostSchedules({
      store,
      wire,
      projects,
      agents,
      bindings: new RuntimeBindings(
        agents,
        new Settings(store),
        (() => undefined) as never,
        () => undefined,
      ),
      engine,
      inbox,
      ssh: new SshHosts(store, {
        wire,
        dataDir: dir,
        now: () => clock,
        warn: () => undefined,
      }),
      primaryMachineId: primary.id,
      dataDir: dir,
      runtimeOf: (id) => (id === "claude" ? fakeRuntime : undefined),
      now: () => clock,
      timer: false,
      warn: () => undefined,
    });
    try {
      const rec = sched.store.create({
        name: "No MCP check",
        prompt: "Check repo",
        projectId: project.id,
        directoryId: project.primary!.id,
        machineId: primary.id,
        agentId: agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "active",
        nextRunAt: clock,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });
      await sched.tick(clock);
      await sched.waitForIdle();
      expect(capturedOptions).toHaveLength(1);
      // Structural guarantee: scheduled sessions NEVER receive `mcpServers` (no yuki MCP tools).
      expect(capturedOptions[0]!.mcpServers).toBeUndefined();
      expect(sched.store.listRuns(rec.id)[0]!.status).toBe("succeeded");
    } finally {
      sched.stop();
      db.close();
    }
  });
});
