/*
 * Host schedules (`schedules/`): recurring independent sessions that never appear on the task
 * board and always deliver their report to the Inbox, plus idempotent SSH remote run ingestion.
 */
import { expectPresent } from "../../../test/expect-present";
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agents } from "../src/agents";
import { Conversations, Timeline } from "../src/conversations/store";
import { Engine } from "../src/conversations/engine";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Machines } from "../src/machines";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Projects } from "../src/projects";
import { RuntimeProfiles } from "../src/runtime-profiles";
import { RuntimeBindings } from "../src/runtime-bindings";
import { HostSchedules, type LocalScheduleRunner } from "../src/schedules";
import type { ScheduleHosts } from "../src/schedules/transport";
import { Settings } from "../src/settings";
import { SshHosts } from "../src/ssh/hosts";
import { Store, sqlNumber } from "@yuki/host-core/store";
import {
  projectHasWork,
  agentHasWork,
  profileHasWork,
  protectProfileRemoval,
} from "../src/work-in-flight";
import { TaskInbox } from "../src/tasks/inbox";
import { section, until } from "./client";
import { CLAUDE, World, registryOf, runtimeOf } from "./world";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(options: {
  clock: () => number;
  runner?: LocalScheduleRunner;
  runtimeOf?: (runtimeId: string) => Runtime | undefined;
  runTimeoutMs?: number;
  maxConcurrentRuns?: number;
  sshOverride?: ScheduleHosts;
  configureSsh?: (hosts: SshHosts) => void;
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
  const inbox = new TaskInbox(store, options.clock, () => {
    wire.pushNow("inbox");
  });
  const ssh = new SshHosts(store, {
    wire,
    dataDir: dir,
    now: options.clock,
    warn: () => undefined,
  });
  options.configureSsh?.(ssh);
  const engine = new Engine({
    store,
    projects,
    agents,
    sessions: {} as never,
    attachments: {} as never,
    projectWorkspace: async () => ({}) as never,
    conversations: new Conversations(store, { now: options.clock }),
    timeline: new Timeline(store, { now: options.clock }),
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
    runtimeProfiles: new RuntimeProfiles(store, {
      primary,
      dataDir: dir,
      hostHomeDir: dir,
    }),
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
        directoryId: expectPresent(h.project.directories[0]).id,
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
      // A second tick while the first run is still preparing must not fire twice.
      h.schedules.tick(clock);
      h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      expect(calls).toBe(1);
      const updated = expectPresent(h.schedules.store.get(created.id));
      expect(updated.status).toBe("completed");
      expect(updated.nextRunAt).toBeNull();

      const runs = h.schedules.store.listRuns(created.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("succeeded");
      expect(runs[0]?.conversationId).toBeTruthy();

      // Must NOT create any task on the task board.
      const taskCount = h.store.readValue(
        sqlNumber,
        "SELECT COUNT(*) FROM task",
      );
      expect(taskCount).toBe(0);

      // Standalone conversation exists, archived per archiveOnFinish, with prompt + reply.
      const chat = expectPresent(
        h.engine.conversations.get(
          expectPresent(expectPresent(runs[0]).conversationId),
        ),
      );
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

  it.each(["unchanged", "edited", "legacy", "manual", "moved"])(
    "ingests SSH history once without replacing newer progress (%s)",
    async (scenario) => {
      const clock = Date.parse("2026-06-01T09:05:00.000Z");
      const program = {
        hello: {
          capabilities: [
            "schedules.guard",
            "schedules.bind",
            "schedules.upsert",
          ],
        },
        request: async (method: string, params: Record<string, unknown>) => {
          if (method === "schedules.bind") {
            return { bound: true, endpoint: "original" };
          }
          if (method === "schedules.guard") {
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
          return { synced: true };
        },
      };
      const h = createHarness({
        clock: () => clock,
        sshOverride: {
          list: () => [],
          program: () => program,
          onChange: () => () => undefined,
          watch: () => () => undefined,
        },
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
          directoryId: expectPresent(sshProject.directories[0]).id,
          machineId: "ssh-machine-1",
          agentId: null,
          runtimeId: "claude",
          model: null,
          thinkingLevel: null,
          cron: "0 9 * * *",
          timezone: "UTC",
          isolation: "local",
          archiveOnFinish: false,
          maxRuns: scenario === "edited" || scenario === "legacy" ? 1 : null,
          status: "active",
          nextRunAt: Date.parse("2026-06-01T09:00:00.000Z"),
          lastRunAt: null,
          pausedAt: null,
          lastError: null,
          remoteSyncedAt: clock,
          createdAt: clock - 600_000,
          updatedAt: clock - 600_000,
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

        if (scenario !== "legacy" && scenario !== "unchanged") {
          remoteRun.definition = {
            prompt: remoteSched.prompt,
            name: remoteSched.name,
            cron: remoteSched.cron,
            timezone: remoteSched.timezone,
            maxRuns: remoteSched.maxRuns,
            archiveOnFinish: false,
            cwd: remoteRun.cwd,
            owner: {
              projectId: sshProject.id,
              directoryId: remoteSched.directoryId,
              agentId: null,
            },
          };
        }
        if (scenario === "manual") {
          remoteRun.trigger = "manual";
          remoteRun.scheduleStatus = "paused";
          remoteRun.nextRunAt = null;
          await h.schedules.pauseSchedule(remoteSched.id);
          await h.schedules.resumeSchedule(remoteSched.id);
        } else if (scenario === "edited" || scenario === "legacy") {
          remoteRun.nextRunAt = null;
          remoteRun.scheduleStatus = "completed";
          await h.schedules.updateSchedule({
            id: remoteSched.id,
            prompt: "Changed",
            name: "New plan",
            maxRuns: 5,
            cron: "0 12 * * *",
            archiveOnFinish: true,
          });
          // An upsert may already have been acknowledged before the old run is pulled.
          h.schedules.store.update(remoteSched.id, { remoteSyncedAt: clock });
        } else if (scenario === "moved") {
          const other = h.projects.ensure({
            name: "Other",
            path: "/srv/other",
            machineId: "ssh-machine-1",
            git: false,
          }).record;
          await h.schedules.updateSchedule({
            id: remoteSched.id,
            projectId: other.id,
          });
        }
        const before = h.schedules.getView(remoteSched.id);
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
        const after = h.schedules.getView(remoteSched.id);
        expect(after?.status).toBe("active");
        expect(after?.nextRunAt).toBe(
          scenario === "unchanged" ? remoteRun.nextRunAt : before?.nextRunAt,
        );
        const chatId = first?.conversationId;
        if (chatId === undefined || chatId === null || chatId === "") {
          throw new Error("Missing run conversation");
        }
        const chat = h.engine.conversations.get(chatId);
        expect(chat?.projectId).toBe(sshProject.id);
        if (scenario !== "legacy") {
          expect(chat?.archived).toBe(false);
          expect(h.engine.timeline.window(chatId, 10).messages[0]?.text).toBe(
            remoteSched.prompt,
          );
        } else {
          expect(
            h.engine.timeline.window(chatId, 10).messages[0]?.text,
          ).toContain("unavailable");
        }
      } finally {
        h.close();
      }
    },
  );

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
        directoryId: expectPresent(h.project.directories[0]).id,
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

      const recovered = expectPresent(h.schedules.store.get(sched.id));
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
        directoryId: expectPresent(h.project.directories[0]).id,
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
      h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      const updated = expectPresent(h.schedules.store.get(sched.id));
      expect(updated.status).toBe("active");
      expect(updated.lastError).toContain("Permission approval");
      expect(updated.nextRunAt).toBe(Date.parse("2026-06-02T09:00:00.000Z"));

      const runs = h.schedules.store.listRuns(sched.id);
      expect(runs[0]?.status).toBe("failed");
      const chat = expectPresent(
        h.engine.conversations.get(
          expectPresent(expectPresent(runs[0]).conversationId),
        ),
      );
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
        directoryId: expectPresent(h.project.directories[0]).id,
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

      h.schedules.tick(clock);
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
      ).rejects.toThrow(/machine/iu);

      // Omitting agentId on SSH project must NOT fall back to machineId=null local agent.
      await expect(
        world.call("schedules", "create", {
          prompt: "Check remote fallback",
          projectId: remoteProjectId,
          cron: "0 9 * * *",
        }),
      ).rejects.toThrow(/machine/iu);

      // Explicitly assigning a systemRole (captain) agent must fail.
      await expect(
        world.call("schedules", "create", {
          prompt: "Check local with captain",
          projectId: localProject.id,
          agentId: captain.id,
          cron: "0 9 * * *",
        }),
      ).rejects.toThrow(/regular agent/iu);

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
        directoryId: expectPresent(h.project.directories[0]).id,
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

      h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      expect(seenCwds).toHaveLength(1);
      expect(seenCwds[0]).toContain("schedule-worktrees");
      expect(existsSync(expectPresent(seenCwds[0]))).toBe(false);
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
        directoryId: expectPresent(h.project.directories[0]).id,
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

      h.schedules.tick(clock);
      await h.schedules.waitForIdle();

      const updated = expectPresent(h.schedules.store.get(sched.id));
      expect(new Date(expectPresent(updated.nextRunAt)).toISOString()).toBe(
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
        directoryId: expectPresent(h1.project.directories[0]).id,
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

      h1.schedules.tick(clock);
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
        directoryId: expectPresent(h2.project.directories[0]).id,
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

      h2.schedules.tick(clock);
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
        directoryId: expectPresent(h.project.directories[0]).id,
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
      h.schedules.tick(clock);
      await h.schedules.waitForIdle();
      expect(pushedTargets).toContain("archivedConversations");

      pushedTargets.length = 0;
      h.schedules.store.update(archivedSched.id, { status: "paused" });
      h.schedules.store.create({
        name: "Open run",
        prompt: "Keep open",
        projectId: h.project.id,
        directoryId: expectPresent(h.project.directories[0]).id,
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
      h.schedules.tick(clock);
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
        directoryId: expectPresent(h.project.directories[0]).id,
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
        finishedAt: clock + 1000,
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

  function remoteReceipt(
    id: string,
    scheduleId: string,
    clock: number,
  ): RemoteScheduleRun {
    return {
      id,
      scheduleId,
      trigger: "schedule",
      scheduledFor: clock,
      startedAt: clock,
      finishedAt: clock + 1000,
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
  }

  const ownership = [
    "bound",
    "unowned",
    "conflicting",
    "different directory",
    "conflicting receipt",
    "known",
  ] as const;
  function remoteSchedule(
    kind: (typeof ownership)[number],
    onSync?: () => Promise<void>,
  ) {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const runs: unknown[] = [];
    let manual: RemoteScheduleRun | undefined = undefined;
    const machineId = "shared";
    let existing:
      | { id: string; owner?: { projectId: string; directoryId: string } }
      | undefined;
    const program = {
      hello: {
        capabilities: [
          "schedules.sync",
          "schedules.pullRuns",
          "schedules.upsert",
          "schedules.delete",
          "schedules.runNow",
          ...(kind === "bound" ? ["schedules.bind"] : []),
        ],
      },
      request: async (
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        calls.push({ method, params });
        if (method === "schedules.bind") {
          return { bound: true, endpoint: "remote-root" };
        }
        if (method === "schedules.guard") {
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
        if (method === "schedules.runNow") {
          return { run: manual };
        }
        if (method === "schedules.pullRuns") {
          return { runs, schedules: [existing] };
        }
        if (method === "schedules.sync" && Array.isArray(params.schedules)) {
          await onSync?.();
          return { synced: params.schedules.length };
        }
        return { synced: true, deleted: true };
      },
    };
    let notify:
      | ((method: string, params: Record<string, unknown>) => void)
      | undefined = undefined;
    let connected = program;
    const connection = {
      online: true,
      list: () => [{ machineId }],
      watch(_machine: string, handler: NonNullable<typeof notify>) {
        notify = handler;
        return () => {
          notify = undefined;
        };
      },
      discard(runId: string, scope: string): void {
        notify?.("schedules.runDiscarded", { runId, scope });
      },
      update(run: RemoteScheduleRun, scope: string): void {
        notify?.("schedules.runUpdated", { run, scope });
      },
      onChange: () => () => undefined,
      replace(next: typeof program) {
        connected = next;
      },
      program: () => (connection.online ? connected : null),
    };
    const h = createHarness({
      clock: () => 2,
      sshOverride: connection,
    });
    try {
      h.store.run(
        "INSERT INTO machine (id, kind, name, status, created_at, last_seen_at) VALUES (?, 'ssh', ?, 'online', 1, 1)",
        machineId,
        "Shared SSH",
      );
      const project = h.projects.ensure({
        name: "Shared",
        path: "/srv/shared",
        machineId,
        git: false,
      }).record;
      const schedule = h.schedules.store.create({
        name: "Daily",
        prompt: "Report",
        cron: "0 9 * * *",
        projectId: project.id,
        runtimeId: "claude",
        machineId,
        agentId: null,
        directoryId: expectPresent(project.directories[0]).id,
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: false,
        model: null,
        thinkingLevel: null,
        maxRuns: null,
        status: "active",
        nextRunAt: 60_000,
        lastRunAt: null,
        pausedAt: null,
        lastError: null,
        remoteSyncedAt: null,
        createdAt: 1,
        updatedAt: 1,
      });
      const { id } = schedule;
      existing = { id };
      if (kind !== "unowned") {
        existing.owner = {
          projectId: kind === "conflicting" ? "other" : project.id,
          directoryId:
            kind === "different directory"
              ? "other"
              : expectPresent(project.directories[0]).id,
        };
      }
      manual = {
        ...remoteReceipt("manual", id, 2),
        trigger: "manual",
        cwd: "/srv/shared",
      };
      const foreign = {
        name: schedule.name,
        prompt: schedule.prompt,
        cron: schedule.cron,
        timezone: schedule.timezone,
        maxRuns: schedule.maxRuns,
        archiveOnFinish: schedule.archiveOnFinish,
        cwd: "/srv/gone",
        owner: { projectId: "other", directoryId: "other", agentId: null },
      };
      if (kind === "conflicting receipt") {
        runs.push({ ...remoteReceipt("foreign", id, 1), definition: foreign });
      }
      return {
        h,
        machineId,
        project,
        id,
        schedule,
        calls,
        connection,
        program,
        manual,
        runs,
        foreign,
      };
    } catch (error) {
      h.close();
      throw error;
    }
  }

  it.each(["pause", "delete"])(
    "refuses remote %s before changing any state while offline",
    async (action) => {
      const { h, connection, id, schedule, calls } = remoteSchedule("bound");
      try {
        connection.online = false;
        const change =
          action === "pause"
            ? h.schedules.pauseSchedule(id)
            : h.schedules.deleteSchedule(id);
        await expect(change).rejects.toMatchObject({
          problem: { code: "machine_offline" },
        });
        expect(h.schedules.store.get(id)).toEqual(schedule);
        expect(calls).toEqual([]);
        connection.online = true;
        await h.schedules.syncMachine(schedule.machineId);
        expect(h.schedules.store.get(id)?.status).toBe("active");
        expect(calls.some(({ method }) => method === "schedules.delete")).toBe(
          false,
        );
      } finally {
        h.close();
      }
    },
  );

  it("never mistakes a replacement SSH route for the original schedule endpoint", async () => {
    const { h, connection, program, machineId, id, calls } =
      remoteSchedule("bound");
    try {
      program.hello.capabilities.push("schedules.guard");
      await h.schedules.syncMachine(machineId);
      calls.length = 0;
      connection.replace({
        hello: program.hello,
        request: async (method, params) => {
          if (method === "schedules.bind") {
            return { bound: true, endpoint: "other" };
          }
          return program.request(method, params);
        },
      });
      connection.update(
        remoteReceipt("other-machine", id, 2),
        `${h.primary.id}:${machineId}`,
      );
      expect(h.schedules.store.getRun("other-machine")).toBeUndefined();
      await expect(h.schedules.deleteSchedule(id)).rejects.toMatchObject({
        problem: { code: "machine_offline" },
      });
      await h.schedules.syncMachine(machineId);
      expect(calls).toEqual([]);
      expect(h.schedules.getView(id)?.status).toBe("active");
      connection.replace(program);
      await expect(h.schedules.deleteSchedule(id)).resolves.toBe(true);
    } finally {
      h.close();
    }
  });

  it("refuses to mark a changed plan as published even when both writes have the same timestamp", async () => {
    const { h, id, program, machineId, schedule } = remoteSchedule("bound");
    try {
      const request = program.request;
      program.request = async (method, params) => {
        const result = await request(method, params);
        if (method === "schedules.sync") {
          h.schedules.store.update(id, {
            prompt: "Edited",
            updatedAt: schedule.updatedAt,
          });
        }
        return result;
      };
      await h.schedules.syncMachine(machineId);
      expect(h.schedules.store.get(id)?.remoteSyncedAt).toBeNull();
    } finally {
      h.close();
    }
  });

  it("requires a positive publication acknowledgment before syncing or triggering a run", async () => {
    const { h, id, calls, program, machineId } = remoteSchedule("bound");
    try {
      const request = program.request;
      program.request = async (method, params) => {
        if (method === "schedules.upsert") {
          return { synced: false };
        }
        if (method === "schedules.sync") {
          return { synced: 0 };
        }
        return request(method, params);
      };
      await h.schedules.syncMachine(machineId);
      expect(h.schedules.store.get(id)?.remoteSyncedAt).toBeNull();
      await expect(h.schedules.runNow(id)).rejects.toMatchObject({
        problem: { code: "bad_state" },
      });
      expect(calls.some(({ method }) => method === "schedules.runNow")).toBe(
        false,
      );
    } finally {
      h.close();
    }
  });

  it("requires fresh verification even if a legacy record is already paused locally", async () => {
    const { h, id, connection } = remoteSchedule("bound");
    try {
      h.schedules.store.update(id, { status: "paused", nextRunAt: null });
      connection.online = false;
      await expect(h.schedules.pauseSchedule(id)).rejects.toMatchObject({
        problem: { code: "machine_offline" },
      });
    } finally {
      h.close();
    }
  });

  it("rejects a late SSH acknowledgment from a previous connection before writing or acknowledging any history", async () => {
    const { h, connection, program, machineId, id, calls, manual } =
      remoteSchedule("bound");
    try {
      const request = program.request;
      program.request = async (method, params) => {
        const reply = await request(method, params);
        if (method === "schedules.runNow") {
          connection.replace({ ...program });
        }
        return reply;
      };
      await expect(h.schedules.runNow(id)).rejects.toMatchObject({
        problem: { code: "bad_state" },
      });
      expect(h.schedules.store.getRun(manual.id)).toBeUndefined();
      expect(calls.some(({ params }) => "ackRunIds" in params)).toBe(false);
      h.schedules.store.update(id, { remoteSyncedAt: null });
      connection.replace(program);
      program.request = async (method, params) => {
        const reply = await request(method, params);
        if (method === "schedules.sync") {
          connection.replace({ ...program });
        }
        return reply;
      };
      await h.schedules.syncMachine(machineId);
      expect(h.schedules.store.get(id)?.remoteSyncedAt).toBeNull();
    } finally {
      h.close();
    }
  });

  it("requires proof for the original remote definition before transferring a plan to another executor", async () => {
    const { h, connection, id, schedule } = remoteSchedule("bound");
    try {
      connection.online = false;
      await expect(
        h.schedules.updateSchedule({
          id,
          projectId: h.project.id,
          agentId: h.agent.id,
        }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      expect(h.schedules.store.get(id)).toEqual(schedule);
    } finally {
      h.close();
    }
  });

  it("refuses a batch before an archive, memory change or session release on any member", async () => {
    const { h, project, connection, id } = remoteSchedule("bound");
    const commit = vi.fn(() => {
      h.projects.update(project.id, { archived: true });
      h.projects.update(h.project.id, { archived: true });
    });
    try {
      connection.online = false;
      await expect(
        h.schedules.changeProjects(
          [h.project.id, project.id],
          "archive",
          commit,
        ),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      expect(commit).not.toHaveBeenCalled();
      expect(h.projects.require(project.id).archived).toBe(false);
      expect(h.projects.require(h.project.id).archived).toBe(false);
      expect(h.schedules.store.get(id)?.status).toBe("active");
      await h.schedules.changeProjects([h.project.id], "archive", () => {
        h.projects.update(h.project.id, { archived: true });
      });
      expect(h.projects.require(h.project.id).archived).toBe(true);
    } finally {
      h.close();
    }
  });

  it("does not allow domain writers to bypass protection for an offline remote plan", () => {
    const { h, project, machineId, connection, id } = remoteSchedule("bound");
    try {
      connection.online = false;
      h.store.run(
        "INSERT INTO agent(id, machine_id, name, runtime, created_at, updated_at) VALUES ('worker', ?, 'Remote', 'claude', 1, 1)",
        machineId,
      );
      h.schedules.store.update(id, { agentId: "worker" });
      expect(() => h.projects.update(project.id, { archived: true })).toThrow();
      expect(() => {
        h.agents.delete("worker");
      }).toThrow();
      expect(h.agents.get("worker")).toBeDefined();
      expect(h.projects.require(project.id).archived).toBe(false);
      h.store.run("UPDATE project SET archived = 1 WHERE id = ?", project.id);
      expect(() => h.projects.delete([project.id])).toThrow();
      expect(h.projects.require(project.id).archived).toBe(true);
    } finally {
      h.close();
    }
  });

  it("refuses an offline agent deletion and forced account deletion before marking or releasing", async () => {
    const { h, machineId, connection, id } = remoteSchedule("bound");
    const release = vi.fn(async () => undefined);
    const profiles = new RuntimeProfiles(h.store, {
      dataDir: h.dir,
      primary: h.primary,
      ssh: {
        isMachine: () => true,
        requireRuntimes: () => {
          throw new Error("no remote connection");
        },
      },
    });
    try {
      h.store.run(
        "INSERT INTO runtime_profile(id, machine_id, runtime, label, created_at, updated_at) VALUES ('old-profile', ?, 'claude', 'Work', 1, 1)",
        machineId,
      );
      h.store.run(
        "INSERT INTO agent(id, machine_id, name, runtime, profile_id, created_at, updated_at) VALUES ('worker', ?, 'Remote', 'claude', 'old-profile', 1, 1)",
        machineId,
      );
      h.schedules.store.update(id, { agentId: "worker" });
      connection.online = false;
      await expect(
        profiles.delete("old-profile", {
          force: true,
          isRuntimeOnlyAgent: () => true,
          releaseBoundAgents: release,
        }),
      ).rejects.toBeDefined();
      expect(release).not.toHaveBeenCalled();
      expect(profiles.get("old-profile")?.id).toBe("old-profile");
      await expect(
        h.schedules.deleteAgent("worker", () => {
          h.agents.delete("worker");
        }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      expect(h.agents.get("worker")?.id).toBe("worker");
    } finally {
      h.close();
    }
  });

  it("checks an earlier remote account even after the agent switched runtimes", async () => {
    const { h, machineId, id, program } = remoteSchedule("bound");
    const remove = vi.fn();
    program.hello.capabilities.push("schedules.guard");
    const request = program.request;
    program.request = async (method, params) => {
      if (
        method === "schedules.guard" &&
        params.phase === "prepare" &&
        params.profileId === "old-profile"
      ) {
        return { status: "busy", token: params.token };
      }
      return request(method, params);
    };
    try {
      h.store.run(
        "INSERT INTO agent(id, machine_id, name, runtime, created_at, updated_at) VALUES ('worker', ?, 'Remote', 'codex', 1, 1)",
        machineId,
      );
      h.schedules.store.update(id, { agentId: "worker", runtimeId: null });
      await expect(
        protectProfileRemoval(
          h.store,
          {
            id: "old-profile",
            machineId,
            runtime: "claude",
          },
          remove,
        ),
      ).rejects.toMatchObject({ problem: { code: "profile_in_use" } });
      h.schedules.store.update(id, { runtimeId: "codex" });
      h.schedules.stop();
      await expect(
        protectProfileRemoval(
          h.store,
          { id: "old-profile", machineId, runtime: "claude" },
          remove,
        ),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      expect(remove).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it.each(["busy", "unknown", "malformed", "disconnect", "changed", "ok"])(
    "verifies the live daemon immediately before deleting a plan (%s)",
    async (scenario) => {
      const { h, connection, program, id, schedule, calls } =
        remoteSchedule("bound");
      program.hello.capabilities.push("schedules.guard");
      const request = program.request;
      program.request = async (method, params) => {
        const reply = await request(method, params);
        if (params.phase === "prepare") {
          if (scenario === "malformed") {
            return {};
          }
          if (scenario === "unknown" || scenario === "busy") {
            return { status: scenario, token: params.token };
          }
        }
        if (params.phase === "apply") {
          if (scenario === "disconnect") {
            connection.online = false;
          }
          if (scenario === "changed") {
            h.schedules.store.update(id, { prompt: "new" });
          }
        }
        return reply;
      };
      try {
        const deleting = h.schedules.deleteSchedule(id);
        if (scenario === "ok") {
          await expect(deleting).resolves.toBe(true);
          expect(h.schedules.store.get(id)).toBeUndefined();
          expect(
            calls
              .filter(({ method }) => method === "schedules.guard")
              .map(({ params }) => params.phase),
          ).toEqual(["prepare", "apply", "release"]);
        } else {
          await expect(deleting).rejects.toMatchObject({
            problem: { code: expect.any(String) },
          });
          expect(h.schedules.store.get(id)?.prompt).toBe(
            scenario === "changed" ? "new" : schedule.prompt,
          );
        }
      } finally {
        h.close();
      }
    },
  );

  it.each(["bound", "known"] as const)(
    "verifies and sends the paused plan before a manual SSH run (%s)",
    async (kind) => {
      const { h, id, calls, manual } = remoteSchedule(kind);
      try {
        h.schedules.store.update(id, {
          status: "paused",
          pausedAt: 2,
          nextRunAt: null,
        });
        const result = await h.schedules.runNow(id);
        expect(result).toMatchObject({
          schedule: { id, status: "paused", nextRunAt: null, runCount: 0 },
          run: { id: manual.id, trigger: "manual" },
        });
        expect(calls.map((call) => call.method)).toEqual([
          kind === "bound" ? "schedules.bind" : "schedules.pullRuns",
          "schedules.upsert",
          "schedules.runNow",
          "schedules.pullRuns",
        ]);
        expect(calls[1]?.params.schedule).toMatchObject({
          id,
          status: "paused",
        });
        expect(calls.at(-1)?.params).toEqual({ ackRunIds: [manual.id] });
      } finally {
        h.close();
      }
    },
  );

  it.each(["bound", "known"] as const)(
    "does not import or acknowledge a mismatched manual SSH receipt (%s)",
    async (kind) => {
      const { h, id, calls, manual, foreign } = remoteSchedule(kind);
      try {
        if (kind === "bound") {
          manual.scheduleId = "another-plan";
        } else {
          manual.definition = foreign;
        }
        await expect(h.schedules.runNow(id)).rejects.toMatchObject({
          problem: { code: "bad_state" },
        });
        expect(calls.at(-1)?.method).toBe("schedules.runNow");
        expect(h.schedules.store.getRun(manual.id)).toBeUndefined();
      } finally {
        h.close();
      }
    },
  );

  it("rejects an unfinished manual SSH response without acknowledging it", async () => {
    const { h, id, manual, calls } = remoteSchedule("bound");
    try {
      manual.status = "running";
      manual.finishedAt = null;
      await expect(h.schedules.runNow(id)).rejects.toMatchObject({
        problem: { code: "bad_state" },
      });
      expect(calls.at(-1)?.method).toBe("schedules.runNow");
      expect(h.schedules.listRuns(id)).toEqual([]);
    } finally {
      h.close();
    }
  });

  it("releases revoked SSH claims, including when an older pull is in flight", async () => {
    const { h, project, id, machineId, connection, runs, calls, foreign } =
      remoteSchedule("bound");
    try {
      const scope = `${h.primary.id}:${machineId}`;
      const directory = project.directories[0];
      if (!directory) {
        throw new Error("missing directory");
      }
      const run: RemoteScheduleRun = {
        ...remoteReceipt("revoked", id, 20),
        status: "running",
        finishedAt: null,
        output: null,
        definition: {
          ...foreign,
          cwd: directory.path,
          owner: {
            projectId: project.id,
            directoryId: directory.id,
            agentId: null,
          },
        },
      };
      connection.update(run, scope);
      connection.discard(run.id, "another-host");
      expect(projectHasWork(h.store, project.id)).toBe(true);
      runs.push(run);
      const program = connection.program();
      if (!program) {
        throw new Error("missing program");
      }
      const request = program.request;
      program.request = async (method, params) => {
        const result = await request(method, params);
        if (method === "schedules.pullRuns") {
          connection.discard(run.id, scope);
        }
        return result;
      };
      await h.schedules.syncMachine(machineId);
      expect(projectHasWork(h.store, project.id)).toBe(false);
      expect(h.schedules.listRuns(id)).toEqual([]);
      expect(calls.filter((call) => "ackRunIds" in call.params)).toEqual([]);
      connection.update({ ...run, id: "new" }, scope);
      connection.discard("new", scope);
      expect(projectHasWork(h.store, project.id)).toBe(false);
    } finally {
      h.close();
    }
  });

  it("protects verified SSH work until completion without acknowledging or importing a running receipt", async () => {
    const { h, project, id, machineId, runs, calls, connection, foreign } =
      remoteSchedule("bound");
    try {
      const agent = { id: "remote-worker" };
      h.store.run(
        "INSERT INTO runtime_profile(id, machine_id, runtime, label, created_at, updated_at) VALUES ('account', ?, 'claude', 'Work', 1, 1)",
        machineId,
      );
      h.store.run(
        "INSERT INTO agent(id, machine_id, name, runtime, profile_id, created_at, updated_at) VALUES (?, ?, 'Remote', 'claude', 'account', 1, 1)",
        agent.id,
        machineId,
      );
      const directory = project.directories[0];
      if (directory === undefined) {
        throw new Error("missing test directory");
      }
      const scope = `${h.primary.id}:${machineId}`;
      const run: RemoteScheduleRun = {
        ...remoteReceipt("active", id, 20),
        status: "running",
        finishedAt: null,
        output: null,
        definition: {
          ...foreign,
          cwd: directory.path,
          owner: {
            projectId: project.id,
            directoryId: directory.id,
            agentId: agent.id,
          },
        },
      };
      connection.update(run, "another-host");
      expect(projectHasWork(h.store, project.id)).toBe(false);
      runs.push(run);
      await h.schedules.syncMachine(machineId);
      expect(projectHasWork(h.store, project.id)).toBe(true);
      expect(agentHasWork(h.store, agent.id)).toBe(true);
      expect(agentHasWork(h.store, h.agent.id)).toBe(false);
      expect(profileHasWork(h.store, "account")).toBe(true);
      h.store.run("UPDATE agent SET profile_id = NULL WHERE id = ?", agent.id);
      await h.schedules.syncMachine(machineId);
      expect(profileHasWork(h.store, "account")).toBe(true);
      expect(h.schedules.listRuns(id)).toEqual([]);
      expect(calls.filter((call) => "ackRunIds" in call.params)).toEqual([]);
      connection.online = false;
      expect(projectHasWork(h.store, project.id)).toBe(false);
      connection.online = true;
      // A new daemon includes the original account even when the agent
      // switched before the host first saw the claim.
      connection.update({ ...run, id: "other", profileId: "account" }, scope);
      connection.update({ ...run, status: "succeeded", finishedAt: 21 }, scope);
      expect(profileHasWork(h.store, "account")).toBe(true);
      connection.discard("other", scope);
      expect(profileHasWork(h.store, "account")).toBe(false);
      expect(h.schedules.listRuns(id)).toHaveLength(1);
      expect(projectHasWork(h.store, project.id)).toBe(false);
      // A delayed start cannot resurrect a completed run.
      connection.update(run, scope);
      expect(agentHasWork(h.store, agent.id)).toBe(false);
      connection.update({ ...run, id: "next" }, scope);
      expect(agentHasWork(h.store, agent.id)).toBe(true);
      h.schedules.stop();
      expect(agentHasWork(h.store, agent.id)).toBe(false);
    } finally {
      h.close();
    }
  });

  it("skips incomplete SSH receipts without losing the rest of the batch", async () => {
    const { h, id, machineId, runs, calls } = remoteSchedule("bound");
    try {
      runs.push({ id: "invalid" }, remoteReceipt("valid", id, 20));
      await h.schedules.syncMachine(machineId);
      expect(h.schedules.listRuns(id)).toMatchObject([{ id: "valid" }]);
      expect(calls).toContainEqual({
        method: "schedules.pullRuns",
        params: { ackRunIds: ["valid"] },
      });
    } finally {
      h.close();
    }
  });

  it("does not start watching SSH machines again after the scheduler stops", () => {
    const listeners = new Set<(machineId: string, removed?: boolean) => void>();
    const unwatch = vi.fn<() => void>();
    const watch = vi.fn(() => unwatch);
    const h = createHarness({
      clock: () => 1,
      configureSsh(ssh) {
        vi.spyOn(ssh, "watch").mockImplementation(watch);
        vi.spyOn(ssh, "onChange").mockImplementation((handler) => {
          listeners.add(handler);
          return () => {
            listeners.delete(handler);
          };
        });
        vi.spyOn(ssh, "program").mockReturnValue(null);
      },
    });
    try {
      const [notify] = listeners;
      expect(notify).toBeDefined();
      notify?.("shared");
      notify?.("shared");
      expect(watch).toHaveBeenCalledTimes(1);
      notify?.("shared", true);
      expect(unwatch).toHaveBeenCalledTimes(1);
      notify?.("shared");
      expect(watch).toHaveBeenCalledTimes(2);
      h.schedules.stop();
      expect(listeners.size).toBe(0);
      notify?.("shared");
      expect(watch).toHaveBeenCalledTimes(2);
    } finally {
      h.close();
    }
    expect(unwatch).toHaveBeenCalledTimes(2);
  });

  it("resends the bound snapshot when a project is archived during sync", async () => {
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { h, machineId, project, id, calls, program } = remoteSchedule(
      "bound",
      async () => {
        sent.resolve();
        await release.promise;
      },
    );
    try {
      const first = h.schedules.syncMachine(machineId);
      await sent.promise;
      program.hello.capabilities.push("schedules.guard");
      const archived = h.schedules.changeProjects([project.id], "archive", () =>
        h.projects.update(project.id, { archived: true }),
      );
      const repeated = h.schedules.syncMachine(machineId);
      release.resolve();
      await Promise.all([first, archived, repeated]);
      expect(
        calls
          .filter((c) => c.method === "schedules.sync")
          .map((c) => c.params.schedules),
      ).toEqual([[expect.objectContaining({ id, status: "active" })], []]);
    } finally {
      release.resolve();
      h.close();
    }
  });

  it("keeps another project's plan when recovering a legacy offline deletion", async () => {
    const { h, machineId, project, schedule, connection, calls } =
      remoteSchedule("bound");
    try {
      connection.online = false;
      const other = h.projects.ensure({
        name: "Other",
        path: "/srv/other",
        machineId,
        git: false,
      }).record;
      h.schedules.store.create({
        ...schedule,
        id: "other-plan",
        projectId: other.id,
        directoryId: expectPresent(other.directories[0]).id,
      });
      // A host from before guarded changes could commit these rows offline.
      h.store.run(
        "UPDATE project SET archived = 1, deleted_at = 5 WHERE id = ?",
        project.id,
      );
      h.schedules.store.update(schedule.id, {
        status: "paused",
        nextRunAt: null,
      });
      expect(calls).toEqual([]);

      connection.online = true;
      await h.schedules.syncMachine(machineId);
      expect(calls.filter((call) => call.method === "schedules.sync")).toEqual([
        {
          method: "schedules.sync",
          params: {
            schedules: [
              expect.objectContaining({ id: "other-plan", status: "active" }),
            ],
          },
        },
      ]);
    } finally {
      h.close();
    }
  });

  for (const action of ["archive", "soft-delete"] as const) {
    it.each(ownership)(
      `recovers only owned remote schedules after legacy project ${action} (%s)`,
      async (kind) => {
        const { h, project, id, calls, connection } = remoteSchedule(kind);
        try {
          // Keep reconciliation for an archive already committed by a pre-guard host.
          h.store.run(
            "UPDATE project SET archived = 1, deleted_at = ? WHERE id = ?",
            action === "soft-delete" ? 5 : null,
            project.id,
          );
          h.schedules.store.update(id, { status: "paused", nextRunAt: null });
          connection.online = true;
          await h.schedules.syncMachine("shared");
          expect(h.schedules.store.get(id)?.status).toBe("paused");
          expect(
            calls.some((call) => call.params.ackRunIds !== undefined),
          ).toBe(false);
          expect(h.schedules.store.getRun("foreign")).toBeUndefined();
          const writes = calls.filter((c) =>
            ["schedules.sync", "schedules.delete", "schedules.upsert"].includes(
              c.method,
            ),
          );
          const remove = { method: "schedules.delete", params: { id } };
          if (kind === "bound") {
            expect(writes).toEqual([
              { method: "schedules.sync", params: { schedules: [] } },
            ]);
          } else if (kind === "known") {
            expect(writes).toEqual([remove]);
          } else {
            expect(writes).toEqual([]);
          }
        } finally {
          h.close();
        }
      },
    );
  }

  it.each(ownership)(
    "writes only schedules identifiable as this host's (%s)",
    async (kind) => {
      const { h, machineId, id, calls } = remoteSchedule(kind);
      try {
        await h.schedules.syncMachine(machineId);
        await expect(h.schedules.deleteSchedule(id)).rejects.toMatchObject({
          problem: { code: "remote_upgrade_required" },
        });
        expect(h.schedules.getView(id)).toBeDefined();
        const writes = calls.filter(
          (call) =>
            call.method !== "schedules.pullRuns" ||
            call.params.ackRunIds !== undefined,
        );
        if (kind === "bound") {
          expect(calls[0]).toEqual({
            method: "schedules.bind",
            params: { scope: `${h.primary.id}:${machineId}`, localIds: [id] },
          });
          expect(writes.map(({ method }) => method)).toEqual([
            "schedules.bind",
            "schedules.sync",
          ]);
        } else if (kind === "known") {
          expect(writes.map(({ method }) => method)).toEqual([
            "schedules.upsert",
          ]);
        } else {
          expect(writes).toEqual([]);
        }
      } finally {
        h.close();
      }
    },
  );

  it("never replaces an unscoped remote snapshot or ACKs another host's receipt", async () => {
    const calls: string[] = [];
    const program = {
      hello: { capabilities: ["schedules.sync", "schedules.pullRuns"] },
      request: async (method: string, params: Record<string, unknown>) => {
        calls.push(params.ackRunIds ? "ack" : method);
        return {
          runs: [{ id: "foreign", scheduleId: "foreign", status: "succeeded" }],
          schedules: [],
        };
      },
    };
    const ssh = {
      list: () => [],
      onChange: () => () => undefined,
      watch: () => () => undefined,
      program: () => program,
    };
    const h = createHarness({ clock: () => 1, sshOverride: ssh });
    try {
      await h.schedules.syncMachine("shared");
      expect(calls).toEqual(["schedules.pullRuns"]);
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

    const program = {
      hello: { capabilities: ["schedules.bind", "schedules.pullRuns"] },
      request: async (method: string, params: Record<string, unknown>) => {
        ackCalls.push({ method, params });
        return { runs: [], schedules: [] };
      },
    };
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
        machineId === "ssh-deleted-test" ? program : null,
    };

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
      const orphanRun = remoteReceipt(
        "orphan-run-99",
        "deleted-schedule-id",
        clock,
      );

      // A matching scope and ID alone are not enough to discard the daemon's copy.
      watcher?.("schedules.runUpdated", {
        run: { id: orphanRun.id },
        scope: `${h.primary.id}:ssh-deleted-test`,
      });
      expect(ackCalls).toEqual([]);
      watcher?.("schedules.runUpdated", {
        run: orphanRun,
        scope: "another-host",
      });
      expect(ackCalls).toEqual([]);
      watcher?.("schedules.runUpdated", {
        run: orphanRun,
        scope: `${h.primary.id}:ssh-deleted-test`,
      });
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
        directoryId: expectPresent(h.project.directories[0]).id,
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
        h.wire.dispatch(
          { op: "call", target: "schedules", action, args },
          { reply: () => undefined },
        );

      const schedPause = h.schedules.store.create({
        name: "Race pause",
        prompt: "Initial prompt",
        projectId: h.project.id,
        directoryId: expectPresent(h.project.directories[0]).id,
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
        directoryId: expectPresent(h.project.directories[0]).id,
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

      const afterPause = expectPresent(h.schedules.store.get(schedPause.id));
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

  it("allows a paused local plan to run manually just once at a time", async () => {
    const h = createHarness({
      clock: () => Date.parse("2026-06-01T09:00:00Z"),
      runner: async () => ({
        output: "Checked",
        error: null,
        nativeSessionId: null,
      }),
    });
    try {
      const { id } = await h.schedules.createSchedule({
        projectId: h.project.id,
        agentId: h.agent.id,
        prompt: "Check the repo",
        cron: "0 9 * * *",
        initialStatus: "paused",
        maxRuns: 1,
      });
      const [first, duplicate] = await Promise.allSettled([
        h.schedules.runNow(id),
        h.schedules.runNow(id),
      ]);
      expect(first.status).toBe("fulfilled");
      expect(duplicate).toMatchObject({
        status: "rejected",
        reason: { problem: { code: "busy" } },
      });
      expect(h.schedules.runningLocal()).toEqual([]);
      expect(h.schedules.getView(id)).toMatchObject({
        status: "paused",
        nextRunAt: null,
      });
      expect(h.schedules.listRuns(id)).toMatchObject([
        { trigger: "manual", status: "succeeded" },
      ]);
      expect(h.schedules.store.countCompletedRuns(id)).toBe(0);
    } finally {
      h.close();
    }
  });

  it.each([
    {
      scenario: "missing directory",
      status: "completed",
      error: "Working directory no longer exists",
    },
    {
      scenario: "failed worktree",
      status: "active",
      error: "Failed to create isolated git worktree",
    },
    { scenario: "pause before stat returns", status: "active", error: null },
  ])(
    "does not run in the original checkout on local setup failure ($scenario)",
    async ({ scenario, status, error }) => {
      let now = Date.parse("2026-06-01T09:00:00Z");
      const runner = vi.fn(async () => ({
        output: "unexpected",
        error: null,
        nativeSessionId: null,
      }));
      const h = createHarness({ clock: () => now, runner });
      try {
        const schedule = await h.schedules.createSchedule({
          projectId: h.project.id,
          agentId: h.agent.id,
          prompt: "Check in isolation",
          cron: "* * * * *",
          isolation: "worktree",
        });
        if (scenario === "failed worktree") {
          // A new repository has no HEAD to check out.
          execFileSync("git", ["init", "-q"], {
            cwd: h.repoDir,
            env: gitEnv(process.env),
          });
        } else {
          rmSync(h.repoDir, { recursive: true });
        }
        now += 60_000;
        h.schedules.tick(now);
        if (scenario === "pause before stat returns") {
          await h.schedules.pauseSchedule(schedule.id);
          await h.schedules.resumeSchedule(schedule.id);
        }
        await h.schedules.waitForIdle();
        expect(runner).not.toHaveBeenCalled();
        expect(h.schedules.runningLocal()).toEqual([]);
        expect(h.schedules.getView(schedule.id)?.status).toBe(status);
        const runs = h.schedules.listRuns(schedule.id);
        if (error === null) {
          expect(runs).toEqual([]);
        } else {
          expect(runs).toMatchObject([{ status: "failed" }]);
          if (scenario === "failed worktree") {
            expect(runs[0]?.error).toContain(error);
          } else {
            expect(runs[0]?.error).toBe(error);
          }
        }
        expect(h.inbox.list("open")).toMatchObject(
          error === null ? [] : [{ kind: "schedule", status: "failed" }],
        );
      } finally {
        await h.schedules.waitForIdle();
        h.close();
      }
    },
  );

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
          directoryId: expectPresent(h.project.primary).id,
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

      h.schedules.tick(clock);
      await until(() => started.length === 2, "two schedules start");
      // Only 2 of the 3 due schedules start concurrently, ordered oldest-due first.
      expect(started).toEqual(["A-oldest", "B-middle"]);
      expect(expectPresent(h.schedules.store.get(sC.id)).nextRunAt).toBe(clock);

      // Free one slot and tick again: the 3rd due schedule starts immediately.
      expectPresent(resolvers.get("A-oldest"))();
      await until(
        () => h.schedules.runningLocal().length === 1,
        "one slot freed",
      );
      clock += 1000;
      h.schedules.tick(clock);
      await until(() => started.length === 3, "third schedule starts");
      expect(started).toEqual(["A-oldest", "B-middle", "C-latest"]);

      expectPresent(resolvers.get("B-middle"))();
      expectPresent(resolvers.get("C-latest"))();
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

it.each(["installation", "session", "pause-resume"])(
  "rechecks an automatic run paused during %s before sending",
  async (phase) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pauseDuring = async (step: string) => {
      if ((phase === "pause-resume" ? "installation" : phase) !== step) {
        return;
      }
      entered.resolve();
      await release.promise;
    };
    const calls: string[] = [];
    const runtime = runtimeOf("claude", () => {
      calls.push("prompt");
    });
    const install = runtime.installation?.bind(runtime);
    if (!install) {
      throw new Error("Missing installation probe");
    }
    vi.spyOn(runtime, "installation").mockImplementation(async (...args) => {
      await pauseDuring("installation");
      return install(...args);
    });
    const open = runtime.session.bind(runtime);
    vi.spyOn(runtime, "session").mockImplementation(async (...args) => {
      calls.push("session");
      const session = await open(...args);
      const abort = session.abort.bind(session);
      const dispose = session.dispose.bind(session);
      vi.spyOn(session, "abort").mockImplementation(async () => {
        calls.push("abort");
        return abort();
      });
      vi.spyOn(session, "dispose").mockImplementation(async () => {
        calls.push("dispose");
        return dispose();
      });
      await pauseDuring("session");
      return session;
    });
    let now = Date.parse("2026-06-01T09:00:00Z");
    const h = createHarness({ clock: () => now, runtimeOf: () => runtime });
    try {
      const schedule = await h.schedules.createSchedule({
        projectId: h.project.id,
        cron: "* * * * *",
        agentId: h.agent.id,
        prompt: "Do not send after a pause",
      });
      now = expectPresent(schedule.nextRunAt);
      h.schedules.tick(now);
      await entered.promise;
      await h.schedules.pauseSchedule(schedule.id);
      if (phase === "pause-resume") {
        await h.schedules.resumeSchedule(schedule.id);
      }
      release.resolve();
      await h.schedules.waitForIdle();
      expect(calls).toEqual(
        phase === "session" ? ["session", "abort", "dispose"] : [],
      );
      expect(h.schedules.listRuns(schedule.id)).toEqual([]);
      expect(h.inbox.list("open")).toEqual([]);
    } finally {
      release.resolve();
      await h.schedules.waitForIdle();
      h.close();
    }
  },
);

it("merges only supplied schedule fields after resolving an executor", async () => {
  const h = createHarness({ clock: () => Date.parse("2026-06-01T09:00:00Z") });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const { id } = await h.schedules.createSchedule({
      projectId: h.project.id,
      agentId: h.agent.id,
      cron: "0 9 * * *",
      prompt: "Initial prompt",
    });
    h.bindings.resolve = async () => {
      entered.resolve();
      await release.promise;
      return h.agent;
    };
    const pending = h.schedules.updateSchedule({
      id,
      agentId: null,
      runtimeId: "claude",
    });
    await entered.promise;
    const edited = await h.schedules.updateSchedule({
      id,
      prompt: "Changed",
      cron: "0 12 * * *",
    });
    release.resolve();
    await pending;
    expect(h.schedules.getView(id)).toMatchObject({
      prompt: "Changed",
      cron: "0 12 * * *",
      nextRunAt: edited.nextRunAt,
    });
  } finally {
    release.resolve();
    h.close();
  }
});

it.each([
  ["create", "target project is archived"],
  ["move", "target project is archived"],
  ["create", "selected agent is deleted"],
  ["move", "selected agent is deleted"],
] as const)(
  "rejects %s if the %s while the runtime is resolving",
  async (action, change) => {
    const h = createHarness({
      clock: () => Date.parse("2026-06-01T09:00:00Z"),
    });
    const resolving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const origin =
        action === "move"
          ? await h.schedules.createSchedule({
              projectId: h.project.id,
              agentId: h.agent.id,
              cron: "0 9 * * *",
              prompt: "Keep original target",
            })
          : undefined;
      const target = h.projects.ensure({
        name: "Destination",
        path: join(h.dir, "destination"),
        machineId: h.primary.id,
        git: false,
      }).record;
      h.bindings.resolve = async () => {
        resolving.resolve();
        await release.promise;
        return h.agent;
      };
      const selected =
        change === "selected agent is deleted"
          ? h.agents.create({
              name: "Destination reviewer",
              runtime: "claude",
              machineId: h.primary.id,
            })
          : undefined;
      const executor = {
        projectId: target.id,
        agentId: selected?.id ?? null,
        runtimeId: "claude",
      };
      const pending = origin
        ? h.schedules.updateSchedule({ id: origin.id, ...executor })
        : h.schedules.createSchedule({
            ...executor,
            cron: "0 9 * * *",
            prompt: "Never start",
          });
      if (selected) {
        // A named agent is resolved synchronously. Delete it before the
        // awaiting caller resumes and commits the plan.
        await h.schedules.deleteAgent(selected.id, () => {
          h.agents.delete(selected.id);
          h.projects.clearDeletedAgent(selected.id);
        });
      } else {
        await resolving.promise;
        await h.schedules.changeProjects([target.id], "archive", () =>
          h.projects.update(target.id, { archived: true }),
        );
        release.resolve();
      }
      await expect(pending).rejects.toMatchObject({
        problem: { code: "version_conflict" },
      });
      expect(h.schedules.listViews()).toEqual(origin ? [origin] : []);
    } finally {
      release.resolve();
      h.close();
    }
  },
);
