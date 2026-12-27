/*
 * Agent MCP schedule tools (`list_schedules` + `manage_schedule`) backed directly by `HostSchedules`.
 */
import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Event, Runtime, SessionOptions } from "@botiverse/oar";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import { afterEach, describe, expect, it } from "vitest";
import { Agents } from "../src/agents";
import { Conversations, Timeline } from "../src/conversations/store";
import { Engine } from "../src/conversations/engine";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Machines } from "../src/machines";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Projects } from "../src/projects";
import { RuntimeBindings } from "../src/runtime-bindings";
import { HostSchedules, type LocalScheduleRunner } from "../src/schedules";
import {
  sessionScheduleTools,
  type ScheduleGuardrailLimits,
} from "../src/schedules/tools";
import { Settings } from "../src/settings";
import { Store } from "@yuki/host-core/store";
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

async function call(
  tools: readonly HostTool[],
  name: string,
  input: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const result: HostToolResult = await expectPresent(
    tools.find((t) => t.name === name),
  ).handler(input, SIGNAL);
  if (typeof result === "string") {
    return { text: result, isError: false };
  }
  return {
    text: result.content
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n"),
    isError: result.isError === true,
  };
}

const idOf = (text: string) =>
  expectPresent(expectPresent(/\(id:\s*([^)]+)\)/u.exec(text))[1]).trim();

function setup(opts?: {
  runner?: LocalScheduleRunner | null;
  runtimeOf?: (id: string) => Runtime | undefined;
  limits?: ScheduleGuardrailLimits;
  sshOnline?: boolean;
}) {
  let clock = Date.parse("2026-06-01T08:00:00.000Z");
  const now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), "yuki-schedule-tools-"));
  const [alphaDir, betaDir] = [join(dir, "alpha"), join(dir, "beta")];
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
    "INSERT INTO machine (id, kind, name, status, created_at, last_seen_at) VALUES (?, 'ssh', 'prod-box', 'online', ?, ?)",
    sshMachineId,
    now(),
    now(),
  );
  store.run(
    "INSERT INTO ssh_host (id, machine_id, label, host, source, created_at, updated_at) VALUES ('ssh-host-1', ?, 'prod-box', 'prod.internal', 'manual', ?, ?)",
    sshMachineId,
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
        const p = join(dir, "agents", id);
        mkdirSync(p, { recursive: true });
        return { id, path: p };
      },
    })) as never,
    () => undefined,
  );
  const inbox = new TaskInbox(store, now, () => {
    wire.pushNow("inbox");
  });

  const sshRequests: string[] = [];
  let sshConnected = opts?.sshOnline ?? false;
  const program = {
    hello: {
      capabilities: [
        "schedules.bind",
        "schedules.guard",
        "schedules.sync",
        "schedules.upsert",
        "schedules.delete",
        "schedules.runNow",
        "schedules.pullRuns",
      ],
    },
    request: async (method: string, params: Record<string, unknown>) => {
      sshRequests.push(method);
      if (method === "schedules.bind") {
        return { bound: true, endpoint: "prod" };
      }
      if (method === "schedules.sync" && Array.isArray(params.schedules)) {
        return { synced: params.schedules.length };
      }
      if (method === "schedules.guard") {
        sshRequests.push(`guard.${String(params.phase)}`);
        return {
          token: params.token,
          status:
            params.phase === "prepare"
              ? "ready"
              : params.phase === "apply"
                ? "applied"
                : "released",
        };
      }
      return method === "schedules.pullRuns"
        ? { runs: [], schedules: [] }
        : { synced: true, deleted: true };
    },
  };
  const fakeSsh = {
    list: () => [{ machineId: sshMachineId, label: "prod-box", host: "prod" }],
    byMachine: (id: string) =>
      id === sshMachineId
        ? { machineId: sshMachineId, label: "prod-box", host: "prod" }
        : undefined,
    program: (id: string) =>
      id === sshMachineId && sshConnected ? program : null,
    onChange: () => () => undefined,
    watch: () => () => undefined,
  };

  const engine = new Engine({
    store,
    projects,
    agents,
    sessions: {} as never,
    attachments: {} as never,
    projectWorkspace: async () => ({}) as never,
    conversations: new Conversations(store, { now }),
    timeline: new Timeline(store, { now }),
    label: (id) => id,
    changed: () => undefined,
    now,
    warn: () => undefined,
  });

  const ada = agents.create({
    name: "Ada",
    runtime: "claude",
    machineId: primary.id,
  });
  const leader = agents.create({
    name: "Leader",
    runtime: "claude",
    machineId: primary.id,
  });
  const remoteBot = agents.create({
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
      directoryIds: [expectPresent(alpha.primary).id],
      agentIds: [ada.id],
      stewardId: ada.id,
    },
    {
      project: alpha,
      directories: [expectPresent(alpha.primary)],
      agentOf: (id) => agents.get(id),
    },
  );
  const leaderHome = expectPresent(projects.homeOf(leader.id));
  const leaderChat = engine.conversations.create(
    {
      name: "Global Leader",
      directoryIds: [expectPresent(leaderHome.primary).id],
      agentIds: [leader.id],
      stewardId: leader.id,
    },
    {
      project: leaderHome,
      directories: [expectPresent(leaderHome.primary)],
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
    runtimeOf: opts?.runtimeOf ?? (() => undefined),
    localRunner:
      opts?.runner === null
        ? undefined
        : (opts?.runner ??
          (async (req) => ({
            output: `Ran: ${req.schedule.prompt}`,
            error: null,
            nativeSessionId: null,
          }))),
    now,
    timer: false,
    warn: () => undefined,
  });
  const off = schedules.register();

  const toolsFor = (mode: "alpha" | "leader") => {
    const isLeader = mode === "leader";
    const conv = isLeader ? leaderChat : alphaChat;
    const proj = isLeader ? leaderHome : alpha;
    const agentId = isLeader ? leader.id : ada.id;
    return sessionScheduleTools(
      {
        schedules,
        projects,
        agents,
        runtimeOnly: (id) => bindings.has(id),
        primaryId: primary.id,
        machineName: (id) => (id === sshMachineId ? "prod-box" : primary.name),
        machineOnline: (id) => (id === sshMachineId ? sshConnected : true),
        now,
        limits: opts?.limits,
      },
      {
        agentId,
        place: () => ({ conversation: conv, project: proj }),
        isGeneralChat: () => isLeader,
        ledProjects: () =>
          projectsLedBy(
            { agentId, project: proj, conversationId: conv.id },
            { conversationId: leaderChat.id, agentId: leader.id },
            projects.list(),
          ),
      },
    );
  };

  return {
    sshMachineId,
    sshRequests,
    setSsh: (on: boolean) => {
      sshConnected = on;
    },
    setClock: (ms: number) => {
      clock = ms;
    },
    inbox,
    schedules,
    ada,
    remoteBot,
    alpha,
    alphaChat,
    toolsFor,
    close: () => {
      off();
      db.close();
    },
  };
}

describe("agent MCP schedule tools (list_schedules + manage_schedule)", () => {
  it("supports create, list/inspect, tick run, update (bare model), pause, resume, and delete", async () => {
    const h = setup();
    try {
      const tools = h.toolsFor("alpha");
      expect(tools.map((t) => t.name)).toEqual([
        "list_schedules",
        "manage_schedule",
      ]);

      const created = await call(tools, "manage_schedule", {
        action: "create",
        name: "Daily patrol",
        prompt: "Check git status.",
        cron: "0 9 * * *",
        timezone: "UTC",
        max_runs: 5,
      });
      expect(created.isError, created.text).toBe(false);
      expect(created.text).toContain("Created by: agent:Ada");
      const id = idOf(created.text);
      expect(h.schedules.getView(id)).toMatchObject({
        projectId: h.alpha.id,
        agentId: h.ada.id,
        createdByKind: "agent",
        createdByAgentId: h.ada.id,
        createdByConversationId: h.alphaChat.id,
        status: "active",
      });

      h.setClock(Date.parse("2026-06-01T09:00:00.000Z"));
      h.schedules.tick();
      await h.schedules.waitForIdle();
      expect(h.inbox.list("open", "schedule")).toHaveLength(1);

      expect((await call(tools, "list_schedules")).text).toContain(
        "Daily patrol",
      );
      const detail = await call(tools, "list_schedules", { id });
      expect(detail.text).toContain("Check git status.");
      expect(detail.text).toContain("Recent runs (1):");

      const updated = await call(tools, "manage_schedule", {
        action: "update",
        id,
        name: "Hourly patrol",
        cron: "0 * * * *",
        runtime: "codex",
        model: "gpt-5.4",
        thinking_level: "medium",
        max_runs: 10,
      });
      expect(updated.isError, updated.text).toBe(false);
      expect(h.schedules.getView(id)).toMatchObject({
        name: "Hourly patrol",
        cron: "0 * * * *",
        runtimeId: "codex",
        model: "codex:gpt-5.4",
        thinkingLevel: "medium",
        maxRuns: 10,
      });

      expect(
        (await call(tools, "manage_schedule", { action: "pause", id })).isError,
      ).toBe(false);
      expect(expectPresent(h.schedules.getView(id)).status).toBe("paused");

      expect(
        (await call(tools, "manage_schedule", { action: "resume", id }))
          .isError,
      ).toBe(false);
      expect(expectPresent(h.schedules.getView(id)).status).toBe("active");

      expect(
        (await call(tools, "manage_schedule", { action: "delete", id }))
          .isError,
      ).toBe(false);
      expect(h.schedules.getView(id)).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("supports SSH remote projects offline (pending sync notice) and online (upsert/delete)", async () => {
    const h = setup({ sshOnline: false });
    try {
      const tools = h.toolsFor("leader");
      const created = await call(tools, "manage_schedule", {
        action: "create",
        name: "Remote health",
        prompt: "Check prod",
        cron: "*/15 * * * *",
        timezone: "UTC",
        project: "ProdApp",
      });
      expect(created.isError, created.text).toBe(false);
      expect(created.text).toContain("currently offline");
      expect(h.sshRequests).toEqual([]);
      const id = idOf(created.text);
      expect(h.schedules.getView(id)).toMatchObject({
        machineId: h.sshMachineId,
        agentId: h.remoteBot.id,
        remoteSyncedAt: null,
      });

      for (const action of ["pause", "delete"]) {
        expect(
          (await call(tools, "manage_schedule", { action, id })).isError,
        ).toBe(true);
        expect(h.schedules.getView(id)?.status).toBe("active");
      }
      h.setSsh(true);
      expect(
        (
          await call(tools, "manage_schedule", {
            action: "update",
            id,
            cron: "0 * * * *",
          })
        ).isError,
      ).toBe(false);
      expect(h.sshRequests).toContain("schedules.upsert");
      expect(
        (await call(tools, "manage_schedule", { action: "delete", id }))
          .isError,
      ).toBe(false);
      expect(h.sshRequests).toContain("guard.apply");
      expect(h.schedules.getView(id)).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("enforces >= 5-minute cadence on create, update, and resume (including human 1m schedules)", async () => {
    const h = setup();
    try {
      const tools = h.toolsFor("alpha");
      for (const bad of [
        "* * * * *",
        "*/4 * * * *",
        "0,2,4 * * * *",
        "0,59 0,23 * * *",
      ]) {
        const res = await call(tools, "manage_schedule", {
          action: "create",
          name: `Fast ${bad}`,
          prompt: "Loop",
          cron: bad,
          timezone: "UTC",
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("5-minute minimum");
      }
      expect(
        (
          await call(tools, "manage_schedule", {
            action: "create",
            name: "Feb 30",
            prompt: "Never",
            cron: "0 0 30 2 *",
            timezone: "UTC",
          })
        ).isError,
      ).toBe(true);

      const id = idOf(
        (
          await call(tools, "manage_schedule", {
            action: "create",
            name: "Valid 5m",
            prompt: "CI",
            cron: "*/5 * * * *",
            timezone: "UTC",
          })
        ).text,
      );
      expect(
        (
          await call(tools, "manage_schedule", {
            action: "update",
            id,
            cron: "*/2 * * * *",
          })
        ).text,
      ).toContain("5-minute minimum");

      const humanFast = await h.schedules.createSchedule({
        name: "Human 1m",
        prompt: "Ping",
        projectId: h.alpha.id,
        cron: "* * * * *",
        timezone: "UTC",
        initialStatus: "paused",
        createdByKind: "user",
      });
      const resumed = await call(tools, "manage_schedule", {
        action: "resume",
        id: humanFast.id,
      });
      expect(resumed.isError).toBe(true);
      expect(resumed.text).toContain("5-minute minimum");
      expect(expectPresent(h.schedules.getView(humanFast.id)).status).toBe(
        "paused",
      );
    } finally {
      h.close();
    }
  });

  it("enforces duplicate guard, quotas, project scope isolation, and machine compatibility", async () => {
    const h = setup({
      limits: {
        maxActivePerProject: 2,
        maxActiveTotal: 3,
        maxNonCompletedTotal: 4,
      },
    });
    try {
      const alphaTools = h.toolsFor("alpha");
      const leaderTools = h.toolsFor("leader");

      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "No proj",
            prompt: "Work",
            cron: "0 9 * * *",
            timezone: "UTC",
          })
        ).text,
      ).toContain("list_projects");

      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "CI patrol",
            prompt: "Inspect",
            cron: "0 9 * * *",
            timezone: "UTC",
            project: "Alpha",
          })
        ).isError,
      ).toBe(false);

      // Duplicate refused unless allow_duplicate: true.
      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "ci patrol",
            prompt: "Other",
            cron: "0 9 * * *",
            timezone: "UTC",
            project: "Alpha",
          })
        ).text,
      ).toContain("already exists");

      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "CI patrol",
            prompt: "Copy",
            cron: "0 9 * * *",
            timezone: "UTC",
            project: "Alpha",
            allow_duplicate: true,
          })
        ).isError,
      ).toBe(false);

      // Per-project active cap (2) blocks 3rd active, allows paused, blocks resume.
      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "Third",
            prompt: "Over",
            cron: "0 10 * * *",
            timezone: "UTC",
            project: "Alpha",
          })
        ).text,
      ).toContain("Active schedule limit reached");

      const pausedId = idOf(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "Paused",
            prompt: "Wait",
            cron: "0 11 * * *",
            timezone: "UTC",
            project: "Alpha",
            paused: true,
          })
        ).text,
      );
      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "resume",
            id: pausedId,
          })
        ).text,
      ).toContain("Active schedule limit reached");

      // Beta active fills host total (4 non-completed); next non-completed hits host cap.
      const betaId = idOf(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "Beta nightly",
            prompt: "Beta",
            cron: "0 2 * * *",
            timezone: "UTC",
            project: "Beta",
          })
        ).text,
      );
      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "Over cap",
            prompt: "Cap",
            cron: "0 13 * * *",
            timezone: "UTC",
            project: "Beta",
            paused: true,
          })
        ).text,
      ).toContain("non-completed schedules");

      // Project Alpha chat cannot list/create/mutate Beta schedules.
      expect((await call(alphaTools, "list_schedules")).text).not.toContain(
        "Beta nightly",
      );
      for (const [tool, args] of [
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
        const res = await call(alphaTools, tool, { ...args });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('only manage schedules for "Alpha"');
      }

      // Cross-machine agent and agent+runtime conflict refused.
      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "Wrong host",
            prompt: "Check",
            cron: "0 9 * * *",
            timezone: "UTC",
            project: "Alpha",
            agent: "RemoteBot",
          })
        ).text,
      ).toContain("prod-box");
      expect(
        (
          await call(leaderTools, "manage_schedule", {
            action: "create",
            name: "Both",
            prompt: "Check",
            cron: "0 9 * * *",
            timezone: "UTC",
            project: "Alpha",
            agent: "Ada",
            runtime: "codex",
          })
        ).text,
      ).toContain("not both");
    } finally {
      h.close();
    }
  });

  it("mounts zero MCP servers on scheduled runs (anti-self-reproduction) and classifies round budget", async () => {
    expect(GLOBAL_LEADER_SURVEY_TOOLS.has("list_schedules")).toBe(true);
    expect(isGlobalLeaderSurveyTool("manage_schedule")).toBe(false);

    const captured: SessionOptions[] = [];
    const fakeRuntime = {
      id: "claude",
      installation: async () => ({ kind: "available" as const }),
      session: async (_inst: unknown, options: SessionOptions) => {
        captured.push(options);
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
              receivedAt: 0,
              sessionId: "sched-sess-1",
              agentPath: [],
              kind: "text_delta",
              text: "OK",
            });
            observer?.({
              seq: 2,
              receivedAt: 0,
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

    const h = setup({
      runner: null,
      runtimeOf: (id) => (id === "claude" ? fakeRuntime : undefined),
    });
    try {
      const due = Date.parse("2026-06-01T09:00:00.000Z");
      const rec = h.schedules.store.create({
        name: "No MCP",
        prompt: "Check",
        projectId: h.alpha.id,
        directoryId: expectPresent(h.alpha.primary).id,
        machineId: expectPresent(h.alpha.machineId),
        agentId: h.ada.id,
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
      h.schedules.tick(due);
      await h.schedules.waitForIdle();
      expect(captured).toHaveLength(1);
      expect(expectPresent(captured[0]).mcpServers).toBeUndefined();
      expect(expectPresent(h.schedules.store.listRuns(rec.id)[0]).status).toBe(
        "succeeded",
      );
    } finally {
      h.close();
    }
  });
});

it("counts a completed plan against the limit when an agent reactivates it", async () => {
  const h = setup({ limits: { maxNonCompletedTotal: 1 } });
  try {
    const input = {
      projectId: h.alpha.id,
      cron: "0 9 * * *",
      prompt: "Review the release",
    };
    const plan = await h.schedules.createSchedule({ ...input, maxRuns: 1 });
    h.setClock(Date.parse("2026-06-01T09:00:00Z"));
    h.schedules.tick();
    await h.schedules.waitForIdle();
    expect(h.schedules.getView(plan.id)?.status).toBe("completed");

    await h.schedules.createSchedule({ ...input, initialStatus: "paused" });
    const result = await call(h.toolsFor("alpha"), "manage_schedule", {
      action: "update",
      id: plan.id,
      max_runs: 2,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("non-completed schedules");
    expect(h.schedules.getView(plan.id)).toMatchObject({
      status: "completed",
      maxRuns: 1,
    });
  } finally {
    h.close();
  }
});

it.each(["duplicate", "quota"])(
  "enforces the %s guard across concurrent schedule creators",
  async (guard) => {
    const h = setup({
      limits: { maxActivePerProject: guard === "quota" ? 1 : 2 },
    });
    try {
      const create = {
        action: "create",
        name: "Daily check",
        prompt: "Inspect the build",
        cron: "0 9 * * *",
        timezone: "UTC",
      };
      const attempts = await Promise.all([
        call(h.toolsFor("alpha"), "manage_schedule", create),
        call(h.toolsFor("leader"), "manage_schedule", {
          ...create,
          project: "Alpha",
          ...(guard === "quota"
            ? { name: "Other job", prompt: "Inspect the release" }
            : {}),
        }),
      ]);
      expect(attempts.filter((result) => !result.isError)).toHaveLength(1);
      expect(attempts.find((result) => result.isError)?.text).toContain(
        guard === "quota" ? "Active schedule limit reached" : "already exists",
      );
      expect(h.schedules.listViews()).toHaveLength(1);
    } finally {
      h.close();
    }
  },
);
