import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, EventObserver, Runtime, Session } from "@botiverse/oar";
import type {
  RemoteScheduleRun,
  RemoteScheduleSpec,
} from "@yuki/client-contracts";
import type { Registry } from "@yuki/runtimes";
import { afterEach, describe, expect, it } from "vitest";
import { createRemoteSchedules } from "../src/daemon/schedules";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function makeFakeRegistry(
  replyText: string,
  mode: "ok" | "ask" = "ok",
): Registry {
  const runtime = {
    id: "claude",
    installation: async () => ({ kind: "available", version: "1.0.0" }),
    session: async () => {
      const observers = new Set<EventObserver>();
      const sessionId = "remote-sess-1";
      const session = {
        id: sessionId,
        events(observer: EventObserver) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt() {
          queueMicrotask(() => {
            const emit = (event: Event) => {
              for (const fn of observers) fn(event);
            };
            if (mode === "ask") {
              emit({
                kind: "app_request",
                sessionId,
                agentPath: [],
                seq: 1,
                receivedAt: Date.now(),
                requestId: "req-1",
                type: "ask_user",
              } as unknown as Event);
              return;
            }
            emit({
              kind: "text_delta",
              sessionId,
              agentPath: [],
              seq: 1,
              receivedAt: Date.now(),
              text: replyText,
            } as unknown as Event);
            emit({
              kind: "turn_ended",
              sessionId,
              agentPath: [],
              seq: 2,
              receivedAt: Date.now(),
              outcome: { kind: "completed" },
            } as unknown as Event);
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

  return {
    get: (id: string) => (id === "claude" ? runtime : undefined),
    list: () => [runtime],
  } as unknown as Registry;
}

const emptyLogin = {
  status: "fallback" as const,
  shell: "/bin/sh",
  ms: 0,
  timedOut: false,
  changed: [],
  overlay: {},
  env: {},
  pathSegments: [],
};

describe("remote independent schedules", () => {
  it("triggers independently while offline, keeps daemon alive, and clears runs only after ack", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let clock = Date.parse("2026-06-01T08:59:00.000Z");
    const emitted: RemoteScheduleRun[] = [];
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("Repository is clean: 0 failing checks."),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: (run) => emitted.push(run),
    });
    await manager.init();

    const spec: RemoteScheduleSpec = {
      id: "sched-1",
      name: "Daily check",
      prompt: "Check repo status",
      cwd,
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
      runCount: 0,
      updatedAt: clock,
    };
    await manager.sync([spec]);
    expect(manager.hasActiveWork()).toBe(true);

    // Advance past 09:00 UTC with no host connected.
    clock = Date.parse("2026-06-01T09:00:05.000Z");
    await manager.tick(clock);
    await manager.stop();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      scheduleId: "sched-1",
      status: "succeeded",
      output: "Repository is clean: 0 failing checks.",
      scheduleStatus: "completed",
      nextRunAt: null,
      runCount: 1,
    });

    // Reopen on simulated reconnect and pull/ack the pending run.
    const reloaded = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("unused"),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await reloaded.init();
    expect(reloaded.hasActiveWork()).toBe(true);

    const pulled = await reloaded.pullRuns();
    expect(pulled.runs).toHaveLength(1);
    expect(pulled.runs[0]?.output).toBe(
      "Repository is clean: 0 failing checks.",
    );

    const afterAck = await reloaded.pullRuns([pulled.runs[0]!.id]);
    expect(afterAck.runs).toHaveLength(0);
    expect(reloaded.hasActiveWork()).toBe(false);
    await reloaded.stop();
  });

  it("fails fast when an unattended scheduled session asks for interactive input", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-ask-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("", "ask"),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager.init();
    await manager.upsert({
      id: "sched-ask",
      name: "Interactive trap",
      prompt: "Ask user",
      cwd,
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
      runCount: 0,
      updatedAt: clock,
    });

    const { run } = await manager.runNow("sched-ask");
    expect(run.status).toBe("failed");
    expect(run.error).toContain("interactive input");
    await manager.stop();
  });

  it("marks interrupted running runs failed on restart and completes schedules whose cwd is gone", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-recover-"));
    dirs.push(root);
    mkdirSync(join(root, "schedules"), { recursive: true });
    writeFileSync(
      join(root, "schedules", "state.json"),
      JSON.stringify({
        version: 1,
        schedules: [
          {
            id: "sched-gone",
            name: "Missing repo",
            prompt: "Check repo",
            cwd: join(root, "deleted-dir"),
            runtimeId: "claude",
            model: null,
            thinkingLevel: null,
            cron: "0 9 * * *",
            timezone: "UTC",
            isolation: "local",
            archiveOnFinish: true,
            maxRuns: null,
            status: "active",
            nextRunAt: Date.parse("2026-05-01T09:00:00.000Z"),
            runCount: 0,
            updatedAt: Date.parse("2026-05-01T08:00:00.000Z"),
          },
        ],
        pendingRuns: [
          {
            id: "run-interrupted",
            scheduleId: "sched-gone",
            trigger: "schedule",
            scheduledFor: Date.parse("2026-05-01T09:00:00.000Z"),
            startedAt: Date.parse("2026-05-01T09:00:00.000Z"),
            finishedAt: null,
            status: "running",
            runtimeId: "claude",
            cwd: join(root, "deleted-dir"),
            nativeSessionId: null,
            output: null,
            error: null,
            targetGone: false,
            nextRunAt: null,
            scheduleStatus: "active",
            runCount: 0,
          },
        ],
      }),
    );

    const nowMs = Date.parse("2026-06-01T10:00:00.000Z");
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("ok"),
      login: emptyLogin,
      now: () => nowMs,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager.init();

    const pulled = await manager.pullRuns();
    expect(pulled.runs[0]).toMatchObject({
      id: "run-interrupted",
      status: "failed",
      error: "Remote daemon restarted before the scheduled run completed",
    });
    expect(pulled.schedules[0]?.nextRunAt).toBe(
      Date.parse("2026-06-02T09:00:00.000Z"),
    );

    const { run } = await manager.runNow("sched-gone");
    expect(run.status).toBe("failed");
    expect(run.targetGone).toBe(true);
    expect(run.scheduleStatus).toBe("completed");
    await manager.stop();
  });
});
