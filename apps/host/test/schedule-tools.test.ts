/*
 * Agent MCP schedule tools (`apps/host/src/schedules/tools.ts`):
 * - `list_schedules` & `manage_schedule` (create/update/pause/resume/delete) directly on `HostSchedules`.
 * - Full reuse of the unified local + SSH scheduler, SQLite store, Inbox, and Wire state.
 * - Safety guardrails: >= 5m cadence, per-project & host quotas, duplicate guard, scope & machine
 *   boundaries, bare model normalization, structural anti-self-reproduction, and round budget.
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
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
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
  return {
    text: result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n"),
    isError: result.isError === true,
  };
}

function extractId(text: string): string {
  const match = /\(id:\s*([^)]+)\)/.exec(text);
  if (!match?.[1]) throw new Error(`No schedule id in:\n${text}`);
  return match[1].trim();
}

function createHarness(options?: {
  runner?: LocalScheduleRunner | null;
  runtimeOf?: (runtimeId: string) => Runtime | undefined;
  limits?: ScheduleGuardrailLimits;
  sshOnline?: boolean;
}) {
  let clock = Date.parse("2026-06-01T08:00:00.000Z");
  const now = () => clock;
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
  const primary = new Machines(store).seed();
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
              return method === "schedules.pullRuns"
                ? { runs: [], schedules: [] }
                : { synced: true, deleted: true };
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
  projects.ensure({
    name: "Beta",
    path: betaDir,
    machineId: primary.id,
    git: false,
  });
  projects.ensure({
    name: "ProdApp",
    path: "/srv/prod-app",
    machineId: sshMachineId,
    git: false,
  });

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

  const localRunner: LocalScheduleRunner | undefined =
    options?.runner === null
      ? undefined
      : (options?.runner ??
        (async (req) => ({
          output: `Ran: ${req.schedule.prompt}`,
          error: null,
          nativeSessionId: null,
        })));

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
    localRunner,
    now,
    timer: false,
    warn: () => undefined,
  });
  const off = schedules.register();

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
        runtimeOnly: (id) => bindings.has(id),
        primaryId: primary.id,
        machineName: (id) =>
          id === primary.id || id == null
            ? primary.name
            : id === sshMachineId
              ? "prod-box"
              : id,
        machineOnline: (id) =>
          id === primary.id ? true : id === sshMachineId ? sshConnected : false,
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
    sshMachineId,
    sshRequests,
    setSshConnected: (connected: boolean) => {
      sshConnected = connected;
    },
    setClock: (ms: number) => {
      clock = ms;
    },
    inbox,
    schedules,
    localAgent,
    remoteAgent,
    alpha,
    alphaChat,
    makeToolsFor,
    close: () => {
      off();
      db.close();
    },
  };
}

describe("agent MCP schedule tools (list_schedules + manage_schedule)", () => {
  it("supports full create, list/inspect, tick execution, update (with bare model), pause, resume, and delete", async () => {
    const h = createHarness();
    try {
      const tools = h.makeToolsFor("project_alpha");
      expect(tools.map((t) => t.name)).toEqual([
        "list_schedules",
        "manage_schedule",
      ]);

      const created = await callTool(tools, "manage_schedule", {
        action: "create",
        name: "Daily repo patrol",
        prompt: "Check git status and summarize recent commits.",
        cron: "0 9 * * *",
        timezone: "UTC",
        max_runs: 5,
      });
      expect(created.isError, created.text).toBe(false);
      expect(created.text).toContain("Created by: agent:Ada");
      expect(created.text).toContain("Upcoming runs:");
      const id = extractId(created.text);

      const stored = h.schedules.getView(id)!;
      expect(stored).toMatchObject({
        name: "Daily repo patrol",
        projectId: h.alpha.id,
        agentId: h.localAgent.id,
        createdByKind: "agent",
        createdByAgentId: h.localAgent.id,
        createdByConversationId: h.alphaChat.id,
        status: "active",
      });

      h.setClock(Date.parse("2026-06-01T09:00:00.000Z"));
      await h.schedules.tick();
      await h.schedules.waitForIdle();
      expect(h.inbox.list("open", "schedule")).toHaveLength(1);

      const listed = await callTool(tools, "list_schedules", {});
      expect(listed.isError).toBe(false);
      expect(listed.text).toContain("Daily repo patrol");
      expect(listed.text).toContain("by: agent:Ada");

      const detail = await callTool(tools, "list_schedules", { id });
      expect(detail.isError).toBe(false);
      expect(detail.text).toContain("Check git status");
      expect(detail.text).toContain("Recent runs (1):");

      // Bare model id (from list_host_runtimes) normalizes to `<runtime>:<model>`.
      const updated = await callTool(tools, "manage_schedule", {
        action: "update",
        id,
        name: "Hourly repo patrol",
        cron: "0 * * * *",
        runtime: "codex",
        model: "gpt-5.4",
        thinking_level: "medium",
        max_runs: 10,
      });
      expect(updated.isError, updated.text).toBe(false);
      expect(h.schedules.getView(id)).toMatchObject({
        name: "Hourly repo patrol",
        cron: "0 * * * *",
        runtimeId: "codex",
        model: "codex:gpt-5.4",
        thinkingLevel: "medium",
        maxRuns: 10,
      });

      const paused = await callTool(tools, "manage_schedule", {
        action: "pause",
        id,
      });
      expect(paused.isError).toBe(false);
      expect(h.schedules.getView(id)!.status).toBe("paused");

      const resumed = await callTool(tools, "manage_schedule", {
        action: "resume",
        id,
      });
      expect(resumed.isError).toBe(false);
      expect(h.schedules.getView(id)!.status).toBe("active");

      const deleted = await callTool(tools, "manage_schedule", {
        action: "delete",
        id,
      });
      expect(deleted.isError).toBe(false);
      expect(h.schedules.getView(id)).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("supports SSH remote projects offline (pending sync notice) and online (immediate upsert/delete)", async () => {
    const h = createHarness({ sshOnline: false });
    try {
      const leaderTools = h.makeToolsFor("global_leader");

      const offlineCreate = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Remote health check",
        prompt: "Check prod health",
        cron: "*/15 * * * *",
        timezone: "UTC",
        project: "ProdApp",
      });
      expect(offlineCreate.isError, offlineCreate.text).toBe(false);
      expect(offlineCreate.text).toContain("currently offline");
      expect(h.sshRequests).toHaveLength(0);
      const id = extractId(offlineCreate.text);
      expect(h.schedules.getView(id)).toMatchObject({
        machineId: h.sshMachineId,
        agentId: h.remoteAgent.id,
        remoteSyncedAt: null,
      });

      h.setSshConnected(true);
      const onlineUpdate = await callTool(leaderTools, "manage_schedule", {
        action: "update",
        id,
        cron: "0 * * * *",
      });
      expect(onlineUpdate.isError).toBe(false);
      expect(h.sshRequests.some((r) => r.method === "schedules.upsert")).toBe(
        true,
      );
      expect(h.schedules.getView(id)!.remoteSyncedAt).not.toBeNull();

      const onlineDelete = await callTool(leaderTools, "manage_schedule", {
        action: "delete",
        id,
      });
      expect(onlineDelete.isError).toBe(false);
      expect(h.sshRequests.some((r) => r.method === "schedules.delete")).toBe(
        true,
      );
    } finally {
      h.close();
    }
  });

  it("enforces >= 5-minute cadence on create, update, and resume (including human-created 1m schedules)", async () => {
    const h = createHarness();
    try {
      const tools = h.makeToolsFor("project_alpha");
      for (const badCron of [
        "* * * * *",
        "*/4 * * * *",
        "0,2,4 * * * *",
        "0,59 0,23 * * *",
      ]) {
        const res = await callTool(tools, "manage_schedule", {
          action: "create",
          name: `Too fast ${badCron}`,
          prompt: "Loop",
          cron: badCron,
          timezone: "UTC",
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("5-minute minimum");
      }

      const feb30 = await callTool(tools, "manage_schedule", {
        action: "create",
        name: "Impossible",
        prompt: "Never",
        cron: "0 0 30 2 *",
        timezone: "UTC",
      });
      expect(feb30.isError).toBe(true);
      expect(feb30.text).toContain("never matches");

      const valid = await callTool(tools, "manage_schedule", {
        action: "create",
        name: "Valid 5m",
        prompt: "Check CI",
        cron: "*/5 * * * *",
        timezone: "UTC",
      });
      expect(valid.isError).toBe(false);
      const id = extractId(valid.text);

      const badUpdate = await callTool(tools, "manage_schedule", {
        action: "update",
        id,
        cron: "*/2 * * * *",
      });
      expect(badUpdate.isError).toBe(true);
      expect(badUpdate.text).toContain("5-minute minimum");

      const humanFast = await h.schedules.createSchedule({
        name: "Human 1m",
        prompt: "Fast ping",
        projectId: h.alpha.id,
        cron: "* * * * *",
        timezone: "UTC",
        initialStatus: "paused",
        createdByKind: "user",
      });
      const resumeFast = await callTool(tools, "manage_schedule", {
        action: "resume",
        id: humanFast.id,
      });
      expect(resumeFast.isError).toBe(true);
      expect(resumeFast.text).toContain("5-minute minimum");
      expect(h.schedules.getView(humanFast.id)!.status).toBe("paused");
    } finally {
      h.close();
    }
  });

  it("enforces duplicate guard, quotas, project scope isolation, and machine compatibility", async () => {
    const h = createHarness({
      limits: {
        maxActivePerProject: 2,
        maxActiveTotal: 3,
        maxNonCompletedTotal: 4,
      },
    });
    try {
      const alphaTools = h.makeToolsFor("project_alpha");
      const leaderTools = h.makeToolsFor("global_leader");

      // Global Leader must explicitly pass project.
      const missingProj = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "No project",
        prompt: "Work",
        cron: "0 9 * * *",
        timezone: "UTC",
      });
      expect(missingProj.isError).toBe(true);
      expect(missingProj.text).toContain("list_projects");

      const first = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "CI patrol",
        prompt: "Inspect CI",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
      });
      expect(first.isError).toBe(false);

      // Duplicate refused unless allow_duplicate: true.
      const dup = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "ci patrol",
        prompt: "Other",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
      });
      expect(dup.isError).toBe(true);
      expect(dup.text).toContain("already exists");

      const dupOk = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "CI patrol",
        prompt: "Copy",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
        allow_duplicate: true,
      });
      expect(dupOk.isError).toBe(false);

      // Per-project active cap (2) blocks 3rd active in Alpha, paused still allowed, resume blocked.
      const overAlpha = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Third Alpha",
        prompt: "Too many",
        cron: "0 10 * * *",
        timezone: "UTC",
        project: "Alpha",
      });
      expect(overAlpha.isError).toBe(true);
      expect(overAlpha.text).toContain("Active schedule limit reached");

      const pausedAlpha = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Paused Alpha",
        prompt: "Wait",
        cron: "0 11 * * *",
        timezone: "UTC",
        project: "Alpha",
        paused: true,
      });
      expect(pausedAlpha.isError).toBe(false);
      const resumeBlocked = await callTool(leaderTools, "manage_schedule", {
        action: "resume",
        id: extractId(pausedAlpha.text),
      });
      expect(resumeBlocked.isError).toBe(true);
      expect(resumeBlocked.text).toContain("Active schedule limit reached");

      // Beta active (total 3 active, 4 non-completed); next non-completed hits host cap (4).
      const betaOne = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Beta nightly",
        prompt: "Run beta",
        cron: "0 2 * * *",
        timezone: "UTC",
        project: "Beta",
      });
      expect(betaOne.isError).toBe(false);
      const betaId = extractId(betaOne.text);

      const overTotal = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Over cap",
        prompt: "Cap",
        cron: "0 13 * * *",
        timezone: "UTC",
        project: "Beta",
        paused: true,
      });
      expect(overTotal.isError).toBe(true);
      expect(overTotal.text).toContain("non-completed schedules");

      // Project Alpha chat cannot access or mutate Beta schedules.
      expect(
        (await callTool(alphaTools, "list_schedules", {})).text,
      ).not.toContain("Beta nightly");
      for (const [toolName, args] of [
        ["list_schedules", { id: betaId }],
        [
          "manage_schedule",
          {
            action: "create",
            name: "X",
            prompt: "Y",
            cron: "0 9 * * *",
            project: "Beta",
          },
        ],
        ["manage_schedule", { action: "update", id: betaId, name: "Hacked" }],
        ["manage_schedule", { action: "pause", id: betaId }],
        ["manage_schedule", { action: "resume", id: betaId }],
        ["manage_schedule", { action: "delete", id: betaId }],
      ] as const) {
        const res = await callTool(alphaTools, toolName, { ...args });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('only manage schedules for "Alpha"');
      }

      // Cross-machine agent and agent+runtime conflict refused.
      const wrongMachine = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Wrong host",
        prompt: "Check",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
        agent: "RemoteBot",
      });
      expect(wrongMachine.isError).toBe(true);
      expect(wrongMachine.text).toContain("prod-box");

      const bothExec = await callTool(leaderTools, "manage_schedule", {
        action: "create",
        name: "Both",
        prompt: "Check",
        cron: "0 9 * * *",
        timezone: "UTC",
        project: "Alpha",
        agent: "Ada",
        runtime: "codex",
      });
      expect(bothExec.isError).toBe(true);
      expect(bothExec.text).toContain("not both");
    } finally {
      h.close();
    }
  });

  it("prevents self-reproduction (scheduled sessions mount zero MCP servers) and classifies round budget tools", async () => {
    expect(GLOBAL_LEADER_SURVEY_TOOLS.has("list_schedules")).toBe(true);
    expect(isGlobalLeaderSurveyTool("manage_schedule")).toBe(false);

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

    const h = createHarness({
      runner: null,
      runtimeOf: (id) => (id === "claude" ? fakeRuntime : undefined),
    });
    try {
      const due = Date.parse("2026-06-01T09:00:00.000Z");
      const rec = h.schedules.store.create({
        name: "No MCP check",
        prompt: "Check repo",
        projectId: h.alpha.id,
        directoryId: h.alpha.primary!.id,
        machineId: h.alpha.machineId!,
        agentId: h.localAgent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "active",
        nextRunAt: due,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: due,
        updatedAt: due,
      });
      await h.schedules.tick(due);
      await h.schedules.waitForIdle();
      expect(capturedOptions).toHaveLength(1);
      expect(capturedOptions[0]!.mcpServers).toBeUndefined();
      expect(h.schedules.store.listRuns(rec.id)[0]!.status).toBe("succeeded");
    } finally {
      h.close();
    }
  });
});
