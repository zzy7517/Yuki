/*
 * Host schedules (`schedules/`): recurring independent sessions that never appear on the task
 * board and always deliver their report to the Inbox, plus idempotent SSH remote run ingestion.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  InboxItemView,
  RemoteScheduleRun,
  ScheduleResults,
  ScheduleView,
} from "@yuki/client-contracts";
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
  runner: LocalScheduleRunner;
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
    ssh,
    primaryMachineId: primary.id,
    dataDir: dir,
    runtimeOf: () => undefined,
    localRunner: options.runner,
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
});
