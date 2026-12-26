/*
 * Host schedules (`schedules/`): recurring independent sessions that never appear on the task
 * board and always deliver their report to the Inbox, plus idempotent SSH remote run ingestion.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Event,
  EventObserver,
  Runtime,
  Session,
  SessionOptions,
} from "@botiverse/oar";
import type {
  InboxItemView,
  RemoteScheduleRun,
  ScheduleResults,
  ScheduleView,
} from "@yuki/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import { afterEach, describe, expect, it } from "vitest";
import { Agents } from "../src/agents";
import { Engine } from "../src/conversations/engine";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Machines } from "../src/machines";
import { createWire } from "../src/pipe/wire-service";
import { Projects } from "../src/projects";
import { RuntimeBindings } from "../src/runtime-bindings";
import { HostSchedules, type LocalScheduleRunner } from "../src/schedules";
import { Settings } from "../src/settings";
import { SshHosts } from "../src/ssh/hosts";
import { Store } from "../src/store";
import { TaskInbox } from "../src/tasks/inbox";
import { section, until } from "./client";
import { CLAUDE, World, registryOf } from "./world";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function createHarness(options: {
  clock: () => number;
  runner?: LocalScheduleRunner;
  runtimeOf?: (runtimeId: string) => Runtime | undefined;
  runTimeoutMs?: number;
  maxConcurrentRuns?: number;
  sshOverride?: SshHosts;
}) {
  const dir = mkdtempSync(join(tmpdir(), "yuki-schedules-"));
  const repoDir = join(dir, "my-repo");
  mkdirSync(repoDir, { recursive: true });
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
  const projects = new Projects(store, { now: options.clock });
  const agents = new Agents(store, projects, {
    primary,
    home: join(dir, "agents"),
    installed: () => true,
    refused: () => undefined,
    now: options.clock,
  });
  const bindings = new RuntimeBindings(
    agents,
    settings,
    (() => undefined) as never,
    () => undefined,
  );
  const inbox = new TaskInbox(store, options.clock, () =>
    wire.pushNow("inbox"),
  );
  const ssh = new SshHosts(store, {
    wire,
    dataDir: dir,
    now: options.clock,
    warn: () => undefined,
  });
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
    now: options.clock,
    warn: () => undefined,
  });

  const agent = agents.create({
    name: "Reviewer",
    runtime: "claude",
    machineId: primary.id,
  });
  const project = projects.ensure({
    name: "Demo Repo",
    path: repoDir,
    machineId: primary.id,
    git: false,
  }).record;

  const schedules = new HostSchedules({
    store,
    wire,
    projects,
    agents,
    bindings,
    engine,
    inbox,
    ssh: options.sshOverride ?? ssh,
    primaryMachineId: primary.id,
    dataDir: dir,
    runtimeOf: options.runtimeOf ?? (() => undefined),
    localRunner: options.runner,
    runTimeoutMs: options.runTimeoutMs,
    maxConcurrentRuns: options.maxConcurrentRuns,
    now: options.clock,
    timer: false,
    warn: () => undefined,
  });
  const off = schedules.register();

  return {
    dir,
    repoDir,
    primary,
    db,
    store,
    wire,
    projects,
    agents,
    bindings,
    engine,
    inbox,
    schedules,
    agent,
    project,
    close() {
      off();
      ssh.halt();
      wire.dispose();
      db.close();
    },
  };
}

describe("host schedules", () => {
  it("runs due local schedules in standalone conversations, lands in Inbox, and creates zero tasks", async () => {
    let clock = Date.parse("2026-06-01T08:59:00.000Z");
    let calls = 0;
    const h = createHarness({
      clock: () => clock,
      runner: async (req) => {
        calls += 1;
        return {
          output: `Checked ${req.cwd}: all tests green.`,
          error: null,
          nativeSessionId: "native-1",
        };
      },
    });
    try {
      const created = h.schedules.store.create({
        name: "Morning repo check",
        prompt: "Check repo and report",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: 1,
        status: "active",
        nextRunAt: Date.parse("2026-06-01T09:00:00.000Z"),
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });

      clock = Date.parse("2026-06-01T09:00:01.000Z");
      // Concurrent ticks must only fire once.
      await Promise.all([h.schedules.tick(clock), h.schedules.tick(clock)]);
      await h.schedules.waitForIdle();

      expect(calls).toBe(1);
      const updated = h.schedules.store.get(created.id)!;
      expect(updated.status).toBe("completed");
      expect(updated.nextRunAt).toBeNull();

      const runs = h.schedules.store.listRuns(created.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("succeeded");
      expect(runs[0]?.conversationId).toBeTruthy();

      // Must NOT create any task on the task board.
      const taskCount = h.store.value<number>("SELECT COUNT(*) FROM task");
      expect(taskCount).toBe(0);

      // Standalone conversation exists, archived per archiveOnFinish, with prompt + reply.
      const chat = h.engine.conversations.get(runs[0]!.conversationId!)!;
      expect(chat.taskId).toBeUndefined();
      expect(chat.ownContext).toBe(true);
      expect(chat.archived).toBe(true);
      const messages = h.engine.timeline.window(chat.id, 10).messages;
      expect(messages.map((m) => [m.author, m.text])).toEqual([
        ["user", "Check repo and report"],
        ["agent", `Checked ${h.repoDir}: all tests green.`],
      ]);

      // Unread "schedule" row landed in Inbox pointing at the standalone conversation.
      const openInbox = h.inbox.list("open");
      expect(openInbox).toHaveLength(1);
      expect(openInbox[0]).toMatchObject({
        kind: "schedule",
        taskId: null,
        conversationId: chat.id,
        unread: true,
        title: "Morning repo check",
        status: "succeeded",
      });
    } finally {
      h.close();
    }
  });

  it("ingests remote SSH runs idempotently into standalone conversations and Inbox", () => {
    const clock = Date.parse("2026-06-01T09:05:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "unused",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      h.store.run(
        "INSERT INTO machine (id, kind, name, status, created_at, last_seen_at) VALUES (?, 'ssh', ?, 'online', ?, ?)",
        "ssh-machine-1",
        "Remote Box",
        clock,
        clock,
      );
      const sshProject = h.projects.ensure({
        name: "Remote Repo",
        path: "/srv/remote-repo",
        machineId: "ssh-machine-1",
        git: false,
      }).record;
      const remoteSched = h.schedules.store.create({
        name: "Nightly remote audit",
        prompt: "Audit remote repo",
        projectId: sshProject.id,
        directoryId: sshProject.directories[0]!.id,
        machineId: "ssh-machine-1",
        agentId: null,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: false,
        maxRuns: null,
        status: "active",
        nextRunAt: Date.parse("2026-06-01T09:00:00.000Z"),
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: clock,
        createdAt: clock - 60_000,
        updatedAt: clock - 60_000,
      });

      const remoteRun: RemoteScheduleRun = {
        id: "remote-run-42",
        scheduleId: remoteSched.id,
        trigger: "schedule",
        scheduledFor: Date.parse("2026-06-01T09:00:00.000Z"),
        startedAt: Date.parse("2026-06-01T09:00:01.000Z"),
        finishedAt: Date.parse("2026-06-01T09:02:00.000Z"),
        status: "succeeded",
        runtimeId: "claude",
        cwd: "/srv/remote-repo",
        nativeSessionId: "rem-sess-42",
        output: "Remote audit complete: no issues.",
        error: null,
        targetGone: false,
        nextRunAt: Date.parse("2026-06-02T09:00:00.000Z"),
        scheduleStatus: "active",
        runCount: 1,
      };

      const first = h.schedules.ingestRemoteRun("ssh-machine-1", remoteRun);
      const second = h.schedules.ingestRemoteRun("ssh-machine-1", remoteRun);
      expect(first?.conversationId).toBeTruthy();
      expect(second?.conversationId).toBe(first?.conversationId);
      expect(h.inbox.list("open")).toHaveLength(1);
      expect(h.inbox.list("open")[0]).toMatchObject({
        kind: "schedule",
        taskId: null,
        conversationId: first?.conversationId,
        detail: "Remote audit complete: no issues.",
      });
      const chat = h.engine.conversations.get(first!.conversationId!)!;
      expect(chat.archived).toBe(false);
    } finally {
      h.close();
    }
  });

  it("recovers interrupted local runs on startup and fast-forwards missed nextRunAt", () => {
    let clock = Date.parse("2026-06-01T08:00:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "unused",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      const sched = h.schedules.store.create({
        name: "Daily report",
        prompt: "Report status",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: false,
        maxRuns: null,
        status: "active",
        nextRunAt: Date.parse("2026-06-01T09:00:00.000Z"),
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });
      const interrupted = h.schedules.store.insertRun({
        id: "interrupted-run-1",
        scheduleId: sched.id,
        trigger: "schedule",
        scheduledFor: Date.parse("2026-06-01T09:00:00.000Z"),
        startedAt: Date.parse("2026-06-01T09:00:01.000Z"),
        finishedAt: null,
        status: "running",
        conversationId: null,
        agentId: h.agent.id,
        runtimeId: "claude",
        cwd: h.repoDir,
        output: null,
        error: null,
        syncedFromRemote: false,
      });

      // Host comes back 3 days later: interrupted run marked failed, missed days skipped.
      clock = Date.parse("2026-06-04T10:00:00.000Z");
      h.schedules.recover();

      const runs = h.schedules.store.listRuns(sched.id);
      expect(runs[0]?.id).toBe(interrupted.id);
      expect(runs[0]?.status).toBe("failed");
      expect(runs[0]?.finishedAt).toBe(clock);
      expect(runs[0]?.error).toBeTruthy();

      const recovered = h.schedules.store.get(sched.id)!;
      expect(recovered.nextRunAt).toBe(Date.parse("2026-06-05T09:00:00.000Z"));
    } finally {
      h.close();
    }
  });

  it("handles failed local run with archiveOnFinish=false and delivers error to Inbox", async () => {
    let clock = Date.parse("2026-06-01T08:59:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "Partial log before failure",
        error: "Permission approval is unsupported in unattended schedules",
        nativeSessionId: null,
      }),
    });
    try {
      const sched = h.schedules.store.create({
        name: "Failing check",
        prompt: "Run risky command",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: false,
        maxRuns: null,
        status: "active",
        nextRunAt: Date.parse("2026-06-01T09:00:00.000Z"),
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });

      clock = Date.parse("2026-06-01T09:00:05.000Z");
      await h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      const updated = h.schedules.store.get(sched.id)!;
      expect(updated.status).toBe("active");
      expect(updated.lastError).toContain("Permission approval");
      expect(updated.nextRunAt).toBe(Date.parse("2026-06-02T09:00:00.000Z"));

      const runs = h.schedules.store.listRuns(sched.id);
      expect(runs[0]?.status).toBe("failed");
      const chat = h.engine.conversations.get(runs[0]!.conversationId!)!;
      expect(chat.archived).toBe(false);
      expect(chat.taskId).toBeUndefined();

      const openInbox = h.inbox.list("open");
      expect(openInbox).toHaveLength(1);
      expect(openInbox[0]).toMatchObject({
        kind: "schedule",
        taskId: null,
        status: "failed",
        conversationId: chat.id,
      });
    } finally {
      h.close();
    }
  });

  it("exposes schedules CRUD over the wire without polluting tasks", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      timer: false,
    });
    try {
      world.client.wire.subscribe("schedules");
      world.client.wire.subscribe("inbox");
      const repoDir = join(world.dataDir, "wire-repo");
      mkdirSync(repoDir, { recursive: true });
      const agent = await world.agent("Reviewer", "claude");
      const { project } = await world.call<{
        project: { id: string };
      }>("projects", "create", {
        name: "Wire Repo",
        path: repoDir,
      });

      const created = await world.call<ScheduleResults["create"]>(
        "schedules",
        "create",
        {
          name: "Daily 9am",
          prompt: "Check repo",
          projectId: project.id,
          agentId: agent.id,
          cron: "0 9 * * *",
          timezone: "Asia/Shanghai",
        },
      );
      expect(created.schedule.status).toBe("active");
      expect(created.schedule.cron).toBe("0 9 * * *");

      await until(
        () =>
          (section<ScheduleView[]>(world.client, "schedules", "list") ?? [])
            .length === 1,
        "schedules list to include created schedule",
      );

      const paused = await world.call<ScheduleResults["pause"]>(
        "schedules",
        "pause",
        { id: created.schedule.id },
      );
      expect(paused.schedule.status).toBe("paused");
      expect(paused.schedule.nextRunAt).toBeNull();

      const resumed = await world.call<ScheduleResults["resume"]>(
        "schedules",
        "resume",
        { id: created.schedule.id },
      );
      expect(resumed.schedule.status).toBe("active");
      expect(resumed.schedule.nextRunAt).not.toBeNull();

      const deleted = await world.call<ScheduleResults["delete"]>(
        "schedules",
        "delete",
        { id: created.schedule.id },
      );
      expect(deleted.deleted).toBe(true);

      const inboxItems =
        section<InboxItemView[]>(world.client, "inbox", "items") ?? [];
      expect(inboxItems).toHaveLength(0);
    } finally {
      await world.stop();
    }
  });

  it("strips <runtime>: prefix before passing model to local OAR runtime.session", async () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const seenOptions: SessionOptions[] = [];
    const fakeRuntime = {
      id: "claude",
      installation: async () => ({ kind: "available", version: "1.0.0" }),
      session: async (_installation: unknown, opts: SessionOptions) => {
        seenOptions.push(opts);
        const observers = new Set<EventObserver>();
        const session = {
          id: "local-oar-1",
          events(observer: EventObserver) {
            observers.add(observer);
            return () => {
              observers.delete(observer);
            };
          },
          async prompt() {
            queueMicrotask(() => {
              for (const fn of observers) {
                fn({
                  kind: "text_delta",
                  sessionId: "local-oar-1",
                  agentPath: [],
                  seq: 1,
                  receivedAt: clock,
                  text: "done",
                } as unknown as Event);
                fn({
                  kind: "turn_ended",
                  sessionId: "local-oar-1",
                  agentPath: [],
                  seq: 2,
                  receivedAt: clock,
                  outcome: { kind: "completed" },
                } as unknown as Event);
              }
            });
            return {
              kind: "accepted",
              request: { seq: 0 },
              response: { seq: 0 },
            };
          },
          async abort() {
            return {
              kind: "accepted",
              request: { seq: 0 },
              response: { seq: 0 },
            };
          },
          async dispose() {},
        };
        return session as unknown as Session;
      },
    } as unknown as Runtime;

    const h = createHarness({
      clock: () => clock,
      runtimeOf: (id) => (id === "claude" ? fakeRuntime : undefined),
    });
    try {
      const sched = h.schedules.store.create({
        name: "Prefixed model",
        prompt: "Say hello",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: "claude:claude-sonnet-4-6",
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

      await h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      expect(seenOptions).toHaveLength(1);
      expect(seenOptions[0]?.model).toBe("claude-sonnet-4-6");
      expect(h.schedules.store.listRuns(sched.id)[0]?.status).toBe("succeeded");
    } finally {
      h.close();
    }
  });

  it("rejects machineId=null local agent on SSH project and rejects systemRole agents", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      timer: false,
    });
    try {
      const now = Date.now();
      const repoDir = join(world.dataDir, "local-repo");
      mkdirSync(repoDir, { recursive: true });
      const { project: localProject } = await world.call<{
        project: { id: string };
      }>("projects", "create", {
        name: "Local Repo",
        path: repoDir,
      });

      const localAgent = await world.agent("LegacyLocal", "claude");
      // Simulate legacy row where machine_id is NULL (meaning primary machine).
      world.host.store.run(
        "UPDATE agent SET machine_id = NULL WHERE id = ?",
        localAgent.id,
      );

      // Create a system-role (captain) agent on the primary machine.
      const captain = await world.agent("Captain", "claude");
      world.host.store.run(
        "UPDATE agent SET system_role = 'captain' WHERE id = ?",
        captain.id,
      );

      // Insert an SSH machine and a project on it (no agents on ssh-1).
      world.host.store.run(
        "INSERT INTO machine (id, kind, name, status, created_at, last_seen_at) VALUES (?, 'ssh', ?, 'online', ?, ?)",
        "ssh-1",
        "Remote Box",
        now,
        now,
      );
      const remoteProject = new Projects(world.host.store).ensure({
        name: "Remote Repo",
        path: "/srv/remote",
        machineId: "ssh-1",
        git: false,
      }).record;
      const remoteProjectId = remoteProject.id;

      // Explicitly assigning machineId=null agent to SSH project must fail with agent_other_machine.
      await expect(
        world.call("schedules", "create", {
          prompt: "Check remote",
          projectId: remoteProjectId,
          agentId: localAgent.id,
          cron: "0 9 * * *",
        }),
      ).rejects.toThrow(/machine/i);

      // Omitting agentId on SSH project must NOT fall back to machineId=null local agent.
      await expect(
        world.call("schedules", "create", {
          prompt: "Check remote fallback",
          projectId: remoteProjectId,
          cron: "0 9 * * *",
        }),
      ).rejects.toThrow(/machine/i);

      // Explicitly assigning a systemRole (captain) agent must fail.
      await expect(
        world.call("schedules", "create", {
          prompt: "Check local with captain",
          projectId: localProject.id,
          agentId: captain.id,
          cron: "0 9 * * *",
        }),
      ).rejects.toThrow(/regular agent/i);

      // Using machineId=null agent on the local (primary) project succeeds.
      const ok = await world.call<ScheduleResults["create"]>(
        "schedules",
        "create",
        {
          prompt: "Check local",
          projectId: localProject.id,
          agentId: localAgent.id,
          cron: "0 9 * * *",
        },
      );
      expect(ok.schedule.agentId).toBe(localAgent.id);
    } finally {
      await world.stop();
    }
  });

  it("cleans up local temporary worktrees even when archiveOnFinish is false", async () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const seenCwds: string[] = [];
    const h = createHarness({
      clock: () => clock,
      runner: async (req) => {
        seenCwds.push(req.cwd);
        return { output: "ok", error: null, nativeSessionId: null };
      },
    });
    try {
      const env = gitEnv(process.env);
      execFileSync("git", ["init", "-q"], { cwd: h.repoDir, env });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: h.repoDir,
        env,
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: h.repoDir,
        env,
      });
      writeFileSync(join(h.repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: h.repoDir, env });
      execFileSync("git", ["commit", "-q", "-m", "init"], {
        cwd: h.repoDir,
        env,
      });

      h.schedules.store.create({
        name: "Worktree check",
        prompt: "Check git",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "worktree",
        archiveOnFinish: false,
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

      await h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      expect(seenCwds).toHaveLength(1);
      expect(seenCwds[0]).toContain("schedule-worktrees");
      expect(existsSync(seenCwds[0]!)).toBe(false);
    } finally {
      h.close();
    }
  });

  it("preserves nextAfterClaim across DST fall-back when a local run finishes during the repeated hour", async () => {
    let clock = Date.parse("2026-11-01T05:30:00.000Z"); // 01:30 EDT
    const h = createHarness({
      clock: () => clock,
      runner: async () => {
        // Finish inside repeated 01:05 EST (after 06:00Z fall-back).
        clock = Date.parse("2026-11-01T06:05:00.000Z");
        return { output: "ok", error: null, nativeSessionId: null };
      },
    });
    try {
      const sched = h.schedules.store.create({
        name: "DST job",
        prompt: "Run once on fall-back",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "30 1 * * *",
        timezone: "America/New_York",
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

      await h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      const updated = h.schedules.store.get(sched.id)!;
      expect(new Date(updated.nextRunAt!).toISOString()).toBe(
        "2026-11-02T06:30:00.000Z",
      );
    } finally {
      h.close();
    }
  });

  it("enforces local run timeout and aborts/disposes active sessions on timeout and stop()", async () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    let aborts = 0;
    let disposes = 0;
    let markStarted!: () => void;
    let startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const hangingRuntime = {
      id: "claude",
      installation: async () => ({ kind: "available", version: "1.0.0" }),
      session: async () => {
        const session = {
          id: "hang-local",
          events() {
            return () => undefined;
          },
          async prompt() {
            markStarted();
            return {
              kind: "accepted",
              request: { seq: 0 },
              response: { seq: 0 },
            };
          },
          async abort() {
            aborts += 1;
            return {
              kind: "accepted",
              request: { seq: 0 },
              response: { seq: 0 },
            };
          },
          async dispose() {
            disposes += 1;
          },
        };
        return session as unknown as Session;
      },
    } as unknown as Runtime;

    // 1. Timeout case
    const h1 = createHarness({
      clock: () => clock,
      runtimeOf: (id) => (id === "claude" ? hangingRuntime : undefined),
      runTimeoutMs: 40,
    });
    try {
      const sched = h1.schedules.store.create({
        name: "Timeout job",
        prompt: "Hang",
        projectId: h1.project.id,
        directoryId: h1.project.directories[0]!.id,
        machineId: h1.primary.id,
        agentId: h1.agent.id,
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

      await h1.schedules.tick(clock);
      await h1.schedules.waitForIdle();

      const runs = h1.schedules.store.listRuns(sched.id);
      expect(runs[0]?.status).toBe("failed");
      expect(runs[0]?.error).toContain("timed out");
      expect(aborts).toBe(1);
      expect(disposes).toBe(1);
    } finally {
      h1.close();
    }

    // 2. stop() abort/dispose case
    aborts = 0;
    disposes = 0;
    startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const h2 = createHarness({
      clock: () => clock,
      runtimeOf: (id) => (id === "claude" ? hangingRuntime : undefined),
      runTimeoutMs: 60_000,
    });
    try {
      h2.schedules.store.create({
        name: "Stop job",
        prompt: "Hang until stop",
        projectId: h2.project.id,
        directoryId: h2.project.directories[0]!.id,
        machineId: h2.primary.id,
        agentId: h2.agent.id,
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

      await h2.schedules.tick(clock);
      await startedPromise;
      h2.schedules.stop();
      await h2.schedules.waitForIdle();
      expect(aborts).toBe(1);
      expect(disposes).toBe(1);
    } finally {
      h2.close();
    }
  });

  it("includes running local schedules in product.interruptible()", async () => {
    let finishTurn!: () => void;
    let markStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const controllableRuntime = {
      id: "claude",
      label: "Claude",
      installation: async () => ({ kind: "available", version: "1.0.0" }),
      session: async () => {
        const observers = new Set<EventObserver>();
        const session = {
          id: "interrupt-sess",
          events(observer: EventObserver) {
            observers.add(observer);
            return () => {
              observers.delete(observer);
            };
          },
          async prompt() {
            finishTurn = () => {
              for (const fn of observers) {
                fn({
                  kind: "turn_ended",
                  sessionId: "interrupt-sess",
                  agentPath: [],
                  seq: 1,
                  receivedAt: Date.now(),
                  outcome: { kind: "completed" },
                } as unknown as Event);
              }
            };
            markStarted();
            return {
              kind: "accepted",
              request: { seq: 0 },
              response: { seq: 0 },
            };
          },
          async abort() {
            return {
              kind: "accepted",
              request: { seq: 0 },
              response: { seq: 0 },
            };
          },
          async dispose() {},
        };
        return session as unknown as Session;
      },
    } as unknown as Runtime;

    const world = await World.start({
      runtimes: registryOf(controllableRuntime),
      timer: false,
    });
    try {
      const repoDir = join(world.dataDir, "interrupt-repo");
      mkdirSync(repoDir, { recursive: true });
      const agent = await world.agent("Reviewer", "claude");
      const { project } = await world.call<{ project: { id: string } }>(
        "projects",
        "create",
        { name: "Interrupt Repo", path: repoDir },
      );

      const created = await world.call<ScheduleResults["create"]>(
        "schedules",
        "create",
        {
          name: "Nightly backup",
          prompt: "Backup now",
          projectId: project.id,
          agentId: agent.id,
          cron: "0 9 * * *",
          timezone: "UTC",
        },
      );

      const runPromise = world.call("schedules", "runNow", {
        id: created.schedule.id,
      });
      await startedPromise;

      expect(world.host.product.interruptible()).toContainEqual({
        kind: "reply",
        name: "Nightly backup",
      });

      finishTurn();
      await runPromise;

      expect(world.host.product.interruptible()).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("pushes archivedConversations when archiveOnFinish is true and omits it when false", async () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "done",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      const pushedTargets: string[] = [];
      const origPushNow = h.wire.pushNow.bind(h.wire);
      h.wire.pushNow = (target: string) => {
        pushedTargets.push(target);
        origPushNow(target);
      };

      const archivedSched = h.schedules.store.create({
        name: "Archived run",
        prompt: "Archive me",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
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
      await h.schedules.tick(clock);
      await h.schedules.waitForIdle();
      expect(pushedTargets).toContain("archivedConversations");

      pushedTargets.length = 0;
      h.schedules.store.update(archivedSched.id, { status: "paused" });
      h.schedules.store.create({
        name: "Open run",
        prompt: "Keep open",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: false,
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
      await h.schedules.tick(clock);
      await h.schedules.waitForIdle();
      expect(pushedTargets).not.toContain("archivedConversations");
    } finally {
      h.close();
    }
  });

  it("counts only trigger='schedule' completed runs in countCompletedRuns and statsBySchedule", () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "ok",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      const sched = h.schedules.store.create({
        name: "Manual vs Scheduled",
        prompt: "Check",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: 1,
        status: "active",
        nextRunAt: clock + 60_000,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });

      h.schedules.store.insertRun({
        id: "manual-run-1",
        scheduleId: sched.id,
        trigger: "manual",
        scheduledFor: clock,
        startedAt: clock,
        finishedAt: clock + 1_000,
        status: "succeeded",
        conversationId: null,
        agentId: h.agent.id,
        runtimeId: "claude",
        cwd: h.repoDir,
        output: "ok",
        error: null,
        syncedFromRemote: false,
      });

      expect(h.schedules.store.countCompletedRuns(sched.id)).toBe(0);
      expect(h.schedules.store.statsBySchedule().get(sched.id)?.runCount).toBe(
        0,
      );

      h.schedules.store.insertRun({
        id: "sched-run-1",
        scheduleId: sched.id,
        trigger: "schedule",
        scheduledFor: clock + 60_000,
        startedAt: clock + 60_000,
        finishedAt: clock + 61_000,
        status: "succeeded",
        conversationId: null,
        agentId: h.agent.id,
        runtimeId: "claude",
        cwd: h.repoDir,
        output: "ok",
        error: null,
        syncedFromRemote: false,
      });

      expect(h.schedules.store.countCompletedRuns(sched.id)).toBe(1);
      expect(h.schedules.store.statsBySchedule().get(sched.id)?.runCount).toBe(
        1,
      );
    } finally {
      h.close();
    }
  });

  it("acks remote runUpdated events even when the local schedule has already been deleted", () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const ackCalls: { method: string; params: Record<string, unknown> }[] = [];
    let watcher:
      | ((method: string, params: Record<string, unknown>) => void)
      | undefined;

    const fakeSsh = {
      list: () => [{ machineId: "ssh-deleted-test" }],
      onChange: () => () => undefined,
      watch: (
        _machineId: string,
        fn: (method: string, params: Record<string, unknown>) => void,
      ) => {
        watcher = fn;
        return () => undefined;
      },
      program: (machineId: string) =>
        machineId === "ssh-deleted-test"
          ? {
              hello: { capabilities: ["schedules.pullRuns"] },
              request: async (
                method: string,
                params: Record<string, unknown>,
              ) => {
                ackCalls.push({ method, params });
                return { runs: [], schedules: [] };
              },
            }
          : null,
    } as unknown as SshHosts;

    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "ok",
        error: null,
        nativeSessionId: null,
      }),
      sshOverride: fakeSsh,
    });
    try {
      expect(watcher).toBeDefined();
      const orphanRun: RemoteScheduleRun = {
        id: "orphan-run-99",
        scheduleId: "deleted-schedule-id",
        trigger: "schedule",
        scheduledFor: clock,
        startedAt: clock,
        finishedAt: clock + 1_000,
        status: "succeeded",
        runtimeId: "claude",
        cwd: "/srv/gone",
        nativeSessionId: null,
        output: "done",
        error: null,
        targetGone: false,
        nextRunAt: null,
        scheduleStatus: "active",
        runCount: 1,
      };

      watcher?.("schedules.runUpdated", { run: orphanRun });
      expect(ackCalls).toEqual([
        {
          method: "schedules.pullRuns",
          params: { ackRunIds: ["orphan-run-99"] },
        },
      ]);
    } finally {
      h.close();
    }
  });

  it("orders statsBySchedule deterministically by started_at DESC, rowid DESC on same-millisecond runs", () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "ok",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      const sched = h.schedules.store.create({
        name: "Same ms runs",
        prompt: "Check",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "active",
        nextRunAt: clock + 60_000,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });

      // Give the earlier-inserted run a lexicographically GREATER id ("z-first") than the
      // later-inserted run ("a-second") at the exact same startedAt millisecond.
      h.schedules.store.insertRun({
        id: "z-first",
        scheduleId: sched.id,
        trigger: "schedule",
        scheduledFor: clock,
        startedAt: clock,
        finishedAt: clock,
        status: "failed",
        conversationId: null,
        agentId: h.agent.id,
        runtimeId: "claude",
        cwd: h.repoDir,
        output: null,
        error: "boom",
        syncedFromRemote: false,
      });
      h.schedules.store.insertRun({
        id: "a-second",
        scheduleId: sched.id,
        trigger: "schedule",
        scheduledFor: clock,
        startedAt: clock,
        finishedAt: clock,
        status: "succeeded",
        conversationId: null,
        agentId: h.agent.id,
        runtimeId: "claude",
        cwd: h.repoDir,
        output: "ok",
        error: null,
        syncedFromRemote: false,
      });

      const stats = h.schedules.store.statsBySchedule().get(sched.id);
      const latestFromList = h.schedules.store.listRuns(sched.id, 1)[0];
      expect(latestFromList?.id).toBe("a-second");
      expect(stats?.lastRunStatus).toBe("succeeded");
    } finally {
      h.close();
    }
  });

  it("preserves concurrent pause() and rejects concurrent delete() across await #resolveExecutor in schedules.update (V-46, V-47)", async () => {
    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const h = createHarness({
      clock: () => clock,
      runner: async () => ({
        output: "ok",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      const dispatch = (action: string, args: unknown) =>
        h.wire.registry.dispatch(
          { op: "call", target: "schedules", action, args },
          { reply: () => undefined },
        );

      const schedPause = h.schedules.store.create({
        name: "Race pause",
        prompt: "Initial prompt",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "active",
        nextRunAt: clock + 60_000,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });

      const schedDelete = h.schedules.store.create({
        name: "Race delete",
        prompt: "Initial prompt",
        projectId: h.project.id,
        directoryId: h.project.directories[0]!.id,
        machineId: h.primary.id,
        agentId: h.agent.id,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "active",
        nextRunAt: clock + 60_000,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: clock,
        updatedAt: clock,
      });

      let releaseResolve!: () => void;
      let resolveEntered!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      let entered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      h.bindings.resolve = (async () => {
        resolveEntered();
        await gate;
        return h.agent;
      }) as typeof h.bindings.resolve;

      // V-46: pause() arrives while schedules.update awaits #resolveExecutor.
      const updatingPause = dispatch("update", {
        id: schedPause.id,
        agentId: null,
        runtimeId: "claude",
        prompt: "Updated prompt",
      });
      await entered;
      await dispatch("pause", { id: schedPause.id });
      releaseResolve();
      await updatingPause;

      const afterPause = h.schedules.store.get(schedPause.id)!;
      expect(afterPause.status).toBe("paused");
      expect(afterPause.pausedAt).not.toBeNull();
      expect(afterPause.nextRunAt).toBeNull();
      expect(afterPause.prompt).toBe("Updated prompt");

      // V-47: delete() arrives while schedules.update awaits #resolveExecutor.
      gate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      entered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      const updatingDelete = dispatch("update", {
        id: schedDelete.id,
        agentId: null,
        runtimeId: "claude",
        prompt: "Will not crash",
      });
      await entered;
      await dispatch("delete", { id: schedDelete.id });
      releaseResolve();
      await expect(updatingDelete).rejects.toMatchObject({
        problem: { code: "unknown_schedule" },
      });
      expect(h.schedules.store.get(schedDelete.id)).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("caps concurrent local scheduled runs in tick() and drains remaining due schedules oldest-first", async () => {
    let clock = Date.parse("2026-06-01T09:00:00.000Z");
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const h = createHarness({
      clock: () => clock,
      maxConcurrentRuns: 2,
      runner: async (req) => {
        started.push(req.schedule.name);
        await new Promise<void>((resolve) => {
          resolvers.set(req.schedule.name, resolve);
        });
        return {
          output: `done:${req.schedule.name}`,
          error: null,
          nativeSessionId: null,
        };
      },
    });
    try {
      const makeDue = (name: string, dueAt: number) =>
        h.schedules.store.create({
          name,
          prompt: `Run ${name}`,
          projectId: h.project.id,
          directoryId: h.project.primary!.id,
          machineId: h.primary.id,
          agentId: h.agent.id,
          runtimeId: "claude",
          model: null,
          thinkingLevel: null,
          cron: "0 9 * * *",
          timezone: "UTC",
          isolation: "local",
          archiveOnFinish: true,
          maxRuns: null,
          status: "active",
          nextRunAt: dueAt,
          lastRunAt: null,
          pausedAt: null,
          lastError: null,
          remoteSyncedAt: null,
          createdAt: clock,
          updatedAt: clock,
        });

      const sC = makeDue("C-latest", clock);
      const sA = makeDue("A-oldest", clock - 20_000);
      const sB = makeDue("B-middle", clock - 10_000);

      await h.schedules.tick(clock);
      await until(() => started.length === 2, "two schedules start");
      // Only 2 of the 3 due schedules start concurrently, ordered oldest-due first.
      expect(started).toEqual(["A-oldest", "B-middle"]);
      expect(h.schedules.store.get(sC.id)!.nextRunAt).toBe(clock);

      // Free one slot and tick again: the 3rd due schedule starts immediately.
      resolvers.get("A-oldest")!();
      await until(
        () => h.schedules.runningLocal().length === 1,
        "one slot freed",
      );
      clock += 1_000;
      await h.schedules.tick(clock);
      await until(() => started.length === 3, "third schedule starts");
      expect(started).toEqual(["A-oldest", "B-middle", "C-latest"]);

      resolvers.get("B-middle")!();
      resolvers.get("C-latest")!();
      await h.schedules.waitForIdle();
      expect(h.schedules.store.listRuns(sA.id)).toHaveLength(1);
      expect(h.schedules.store.listRuns(sB.id)).toHaveLength(1);
      expect(h.schedules.store.listRuns(sC.id)).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("supports atomic paused creation and creator provenance on HostSchedules.createSchedule", async () => {
    const clock = Date.parse("2026-06-01T08:00:00.000Z");
    const h = createHarness({ clock: () => clock });
    try {
      const created = await h.schedules.createSchedule({
        name: "Agent draft check",
        prompt: "Check CI",
        projectId: h.project.id,
        cron: "0 9 * * *",
        timezone: "UTC",
        initialStatus: "paused",
        createdByKind: "agent",
        createdByAgentId: h.agent.id,
        createdByConversationId: "conv-123",
      });
      expect(created.status).toBe("paused");
      expect(created.nextRunAt).toBeNull();
      expect(created.pausedAt).toBe(clock);
      expect(created.createdByKind).toBe("agent");
      expect(created.createdByAgentId).toBe(h.agent.id);
      expect(created.createdByConversationId).toBe("conv-123");
    } finally {
      h.close();
    }
  });
});
