import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RemoteScheduleRun,
  RemoteScheduleSpec,
} from "@yuki/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import type { Registry } from "@yuki/runtimes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRemoteSchedules } from "../src/daemon/schedules";

type Runtime = ReturnType<Registry["list"]>[number];
type Session = Awaited<ReturnType<Runtime["session"]>>;
type SessionOptions = Parameters<Runtime["session"]>[1];
type EventObserver = Parameters<Session["events"]>[0];
type Event = Parameters<EventObserver>[0];

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeRegistry(
  replyText: string,
  mode: "ok" | "ask" = "ok",
  onPrompt?: (text: string) => Promise<void> | void,
  onInstall?: () => Promise<void>,
): Registry {
  let seq = 0;
  const runtime = {
    id: "claude",
    installation: async () => {
      await onInstall?.();
      return { kind: "available", version: "1.0.0" };
    },
    session: async () => {
      const observers = new Set<EventObserver>();
      const sessionId = `remote-sess-${++seq}`;
      const session = {
        id: sessionId,
        events(observer: EventObserver) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(text: string) {
          void Promise.resolve(onPrompt?.(text)).then(() => {
            const emit = (event: Event) => {
              for (const fn of observers) {
                fn(event);
              }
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

function hostSchedule(root: string, clock: number): RemoteScheduleSpec {
  return {
    id: "a",
    name: "Daily check",
    prompt: "Check this",
    cwd: root,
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
    runCount: 0,
    updatedAt: clock,
  };
}

describe("remote independent schedules", () => {
  it("guards the prepared schedule against both manual and automatic starts until release", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-schedule-change-"));
    dirs.push(root);
    const clock = Date.parse("2026-06-01T09:00:00Z");
    const spec = hostSchedule(root, clock);
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("done"),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager.init();
    const prepare = {
      phase: "prepare",
      token: "first",
      operation: "delete",
      ids: [spec.id],
    } as const;
    try {
      await manager.upsert(spec, "host");
      await expect(manager.guard("other", 2, prepare)).resolves.toMatchObject({
        status: "unknown",
      });
      await expect(manager.guard("host", 1, prepare)).resolves.toMatchObject({
        status: "ready",
      });
      await manager.tick(clock);
      expect(manager.hasInFlightRuns()).toBe(false);
      await expect(manager.runNow(spec.id, "host")).rejects.toThrow();
      await expect(
        manager.guard("host", 2, { phase: "apply", token: "first" }),
      ).resolves.toMatchObject({ status: "unknown" });
      await expect(manager.upsert(spec, "host")).rejects.toThrow();
      manager.releaseGuards(1);
      await expect(manager.runNow(spec.id, "host")).resolves.toMatchObject({
        run: { status: "succeeded" },
      });
      await expect(manager.guard("host", 2, prepare)).resolves.toMatchObject({
        status: "ready",
      });
      await manager.guard("host", 2, { phase: "apply", token: "first" });
      await manager.guard("host", 2, { phase: "release", token: "first" });
      const snapshot = await manager.pullRuns(undefined, "host");
      expect(snapshot.schedules).toEqual([]);
      expect(snapshot.runs).toHaveLength(1);
      await expect(manager.runNow(spec.id, "host")).rejects.toThrow();
    } finally {
      await manager.stop();
    }
  });

  it("denies deletion during setup but permits revoking the automatic claim by pausing", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-schedule-revoke-"));
    dirs.push(root);
    const clock = Date.parse("2026-06-01T09:00:00Z");
    const spec = hostSchedule(root, clock);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const discarded = Promise.withResolvers<void>();
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("done", "ok", undefined, async () => {
        entered.resolve();
        await release.promise;
      }),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => undefined,
      onRunDiscarded: () => {
        discarded.resolve();
      },
    });
    await manager.init();
    try {
      await manager.upsert(spec, "host");
      await manager.tick(clock);
      await entered.promise;
      const prepare = {
        phase: "prepare",
        token: "hold",
        ids: [spec.id],
      } as const;
      await expect(
        manager.guard("host", 1, { ...prepare, operation: "delete" }),
      ).resolves.toMatchObject({ status: "busy" });
      await expect(
        manager.guard("host", 1, { ...prepare, operation: "pause" }),
      ).resolves.toMatchObject({ status: "ready" });
      await manager.guard("host", 1, { phase: "apply", token: "hold" });
      await manager.guard("host", 1, { phase: "release", token: "hold" });
      release.resolve();
      await discarded.promise;
      expect(await manager.pullRuns(undefined, "host")).toMatchObject({
        schedules: [{ status: "paused" }],
        runs: [],
      });
    } finally {
      release.resolve();
      await manager.stop();
    }
  });

  it("keeps an in-flight notification with its owner when another host reuses the schedule ID after ACK", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-schedule-rebind-"));
    dirs.push(root);
    const clock = Date.parse("2026-06-01T09:00:00Z");
    const spec = hostSchedule(root, clock);
    const finishing = Promise.withResolvers<void>();
    const notify = vi.fn<(run: RemoteScheduleRun, scope?: string) => void>();
    let prompted = false;
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("private result", "ok", async () => {
        await manager.remove(spec.id, "hostA");
        prompted = true;
      }),
      login: emptyLogin,
      now: () => {
        // The finishing timestamp marks the start of the receipt's save.
        if (prompted) {
          finishing.resolve();
        }
        return clock;
      },
      log: () => undefined,
      onRunUpdated: notify,
    });
    await manager.init();
    try {
      await manager.upsert(spec, "hostA");
      const running = manager.runNow(spec.id, "hostA");
      await finishing.promise;
      const { runs } = await manager.pullRuns(undefined, "hostA");
      const [receipt] = runs;
      if (!receipt) {
        throw new Error("Expected a pending receipt");
      }
      expect(receipt.status).toBe("succeeded");
      await Promise.all([
        manager.pullRuns([receipt.id], "hostA"),
        manager.upsert(spec, "hostB"),
        running,
      ]);
      expect(notify).toHaveBeenCalledExactlyOnceWith(receipt, "hostA");
    } finally {
      await manager.stop();
    }
  });

  it("preserves damaged receipts across restart without publishing or releasing their owner", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-schedule-damaged-"));
    dirs.push(root);
    const clock = Date.parse("2026-06-01T09:00:00Z");
    const spec = hostSchedule(root, clock);
    const receipt = { id: "broken", scheduleId: spec.id, status: "running" };
    const state = join(root, "schedules", "state.json");
    mkdirSync(join(root, "schedules"));
    writeFileSync(
      state,
      JSON.stringify({
        version: 2,
        schedules: [],
        owners: { [spec.id]: "hostA" },
        pendingRuns: [receipt],
      }),
    );

    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("unused"),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => {
        throw new Error("Invalid receipt published");
      },
    });
    await manager.init();
    try {
      const { runs } = await manager.pullRuns(undefined, "hostA");
      expect(runs).toEqual([]);
      expect(manager.hasActiveWork()).toBe(false);
      await manager.sync([], "hostA");
      await expect(manager.upsert(spec, "hostB")).rejects.toThrow();
      expect(JSON.parse(readFileSync(state, "utf8"))).toMatchObject({
        owners: { [spec.id]: "hostA" },
        pendingRuns: [receipt],
      });
    } finally {
      await manager.stop();
    }
  });

  it("partitions snapshots and pending runs by host, including deletion and restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-schedule-owners-"));
    dirs.push(root);
    const clock = Date.parse("2026-06-01T09:00:00Z");
    const spec = hostSchedule(root, clock);
    const emitted = Promise.withResolvers<RemoteScheduleRun>();
    const create = () =>
      createRemoteSchedules({
        root,
        registry: makeFakeRegistry("done"),
        login: emptyLogin,
        now: () => clock,
        log: () => undefined,
        onRunUpdated: emitted.resolve,
      });
    const first = create();
    await first.init();
    await first.sync([spec], "hostA");
    await first.tick(clock);
    const run = await emitted.promise;
    await first.stop();
    expect(run.status).toBe("succeeded");
    const second = create();
    await second.init();
    try {
      expect(await second.pullRuns(undefined, "hostB")).toEqual({
        schedules: [],
        runs: [],
      });
      expect(await second.sync([], "hostB")).toEqual({ synced: 0 });
      await second.pullRuns([run.id], "hostB");
      await expect(second.upsert(spec, "hostB")).rejects.toThrow();
      await expect(second.runNow(spec.id, "hostB")).rejects.toThrow();
      expect(await second.remove(spec.id, "hostB")).toEqual({ deleted: false });
      expect(
        (await second.pullRuns(undefined, "hostA")).schedules,
      ).toHaveLength(1);
      await second.remove(spec.id, "hostA");
      await second.pullRuns([run.id], "hostB");
    } finally {
      await second.stop();
    }
    const third = create();
    await third.init();
    try {
      expect((await third.pullRuns(undefined, "hostA")).runs).toEqual([run]);
      expect((await third.pullRuns([run.id], "hostA")).runs).toEqual([]);
      await third.upsert(spec);
      await third.bind("hostB", []);
      await third.sync([], "hostB");
      expect((await third.pullRuns()).schedules).toHaveLength(1);
      await third.bind("hostA", [spec.id]);
      await third.bind("hostB", [spec.id]);
      expect((await third.pullRuns(undefined, "hostA")).schedules).toHaveLength(
        1,
      );
      expect((await third.pullRuns(undefined, "hostB")).schedules).toEqual([]);
    } finally {
      await third.stop();
    }
  });

  it("triggers independently while offline, keeps daemon alive, and clears runs only after ack", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let clock = Date.parse("2026-06-01T08:59:00.000Z");
    const emitted: RemoteScheduleRun[] = [];
    let firstRunDone!: () => void;
    const firstRunPromise = new Promise<void>((resolve) => {
      firstRunDone = resolve;
    });
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("Repository is clean: 0 failing checks."),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: (run) => {
        emitted.push(run);
        firstRunDone();
      },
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
    await firstRunPromise;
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
    expect(pulled.runs[0]?.definition).toMatchObject({
      prompt: spec.prompt,
      cron: spec.cron,
      maxRuns: 1,
    });
    expect(pulled.runs[0]?.output).toBe(
      "Repository is clean: 0 failing checks.",
    );

    const afterAck = await reloaded.pullRuns([
      expectPresent(pulled.runs[0]).id,
    ]);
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

  it("strips <runtime>: prefix from model before passing to OAR runtime.session", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-model-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    const seenOptions: SessionOptions[] = [];
    const baseRegistry = makeFakeRegistry("ok");
    const baseRuntime = expectPresent(baseRegistry.get("claude"));
    const wrappedRuntime = {
      ...baseRuntime,
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        seenOptions.push(options);
        return baseRuntime.session(installation, options);
      },
    } as unknown as Runtime;
    const registry = {
      get: (id: string) => (id === "claude" ? wrappedRuntime : undefined),
      list: () => [wrappedRuntime],
    } as unknown as Registry;

    const nowMs = Date.parse("2026-06-01T09:00:00.000Z");
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => nowMs,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager.init();
    await manager.upsert({
      id: "sched-model",
      name: "Model test",
      prompt: "Say hi",
      cwd,
      runtimeId: "claude",
      model: "claude:claude-sonnet-4-6",
      thinkingLevel: null,
      cron: "0 9 * * *",
      timezone: "UTC",
      isolation: "local",
      archiveOnFinish: true,
      maxRuns: null,
      status: "active",
      nextRunAt: nowMs + 60_000,
      runCount: 0,
      updatedAt: nowMs,
    });

    const { run } = await manager.runNow("sched-model");
    expect(run.status).toBe("succeeded");
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.model).toBe("claude-sonnet-4-6");
    await manager.stop();
  });

  function worktreeSchedule() {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-wt-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    dirs.push(root);

    const env = gitEnv(process.env);
    execFileSync("git", ["init", "-q"], { cwd: repo, env });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
      env,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, env });
    writeFileSync(join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, env });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, env });

    const nowMs = Date.parse("2026-06-01T09:00:00.000Z");
    const spec: RemoteScheduleSpec = {
      id: "sched-wt",
      name: "Worktree cleanup",
      prompt: "Check",
      cwd: repo,
      runtimeId: "claude",
      model: null,
      thinkingLevel: null,
      cron: "0 9 * * *",
      timezone: "UTC",
      isolation: "worktree",
      archiveOnFinish: false,
      maxRuns: null,
      status: "active",
      nextRunAt: nowMs + 60_000,
      runCount: 0,
      updatedAt: nowMs,
    };
    return { root, nowMs, spec };
  }

  it("preserves an occupied schedule worktree directory when creation fails", async () => {
    const { root, nowMs, spec } = worktreeSchedule();
    const prompted = vi.fn();
    let draft = "";
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("unused", "ok", prompted),
      login: emptyLogin,
      now: () => nowMs,
      log: () => undefined,
      onRunUpdated: () => undefined,
      statCwd: async () => {
        // Occupy this run's path after the claim, before Git creates the worktree.
        const { runs } = await manager.pullRuns();
        const [claim] = runs;
        if (!claim) {
          throw new Error("Expected a pending claim");
        }
        const path = join(
          root,
          "schedule-worktrees",
          `sched-${claim.id.slice(0, 12)}`,
        );
        mkdirSync(path, { recursive: true });
        draft = join(path, "draft.txt");
        writeFileSync(draft, "keep me");
        return { isDirectory: () => true };
      },
    });
    await manager.init();
    try {
      await manager.upsert(spec);
      const { run } = await manager.runNow(spec.id);
      expect(run.status).toBe("failed");
      expect(prompted).not.toHaveBeenCalled();
      expect(existsSync(draft)).toBe(true);
      expect(readFileSync(draft, "utf8")).toBe("keep me");
    } finally {
      await manager.stop();
    }
  });

  it("cleans up temporary worktrees in finally even when archiveOnFinish is false", async () => {
    const { root, nowMs, spec } = worktreeSchedule();
    const seenCwds: string[] = [];
    const baseRegistry = makeFakeRegistry("ok");
    const baseRuntime = expectPresent(baseRegistry.get("claude"));
    const wrappedRuntime = {
      ...baseRuntime,
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        if (options.cwd) {
          seenCwds.push(options.cwd);
        }
        return baseRuntime.session(installation, options);
      },
    } as unknown as Runtime;
    const registry = {
      get: (id: string) => (id === "claude" ? wrappedRuntime : undefined),
      list: () => [wrappedRuntime],
    } as unknown as Registry;

    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => nowMs,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager.init();
    await manager.upsert(spec);

    const { run } = await manager.runNow("sched-wt");
    expect(run.status).toBe("succeeded");
    expect(seenCwds).toHaveLength(1);
    const worktreePath = expectPresent(seenCwds[0]);
    expect(worktreePath).toContain("schedule-worktrees");
    expect(existsSync(worktreePath)).toBe(false);
    await manager.stop();
  });

  it("does not double-fire across DST fall-back when a run finishes in the repeated hour", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-dst-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let clock = Date.parse("2026-11-01T05:30:00.000Z"); // 01:30 EDT (first occurrence)
    const baseRegistry = makeFakeRegistry("ok");
    const baseRuntime = expectPresent(baseRegistry.get("claude"));
    const wrappedRuntime = {
      ...baseRuntime,
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        // Advance clock into repeated 01:05 EST (after 06:00Z fall-back) before finishing.
        clock = Date.parse("2026-11-01T06:05:00.000Z");
        return baseRuntime.session(installation, options);
      },
    } as unknown as Runtime;
    const registry = {
      get: (id: string) => (id === "claude" ? wrappedRuntime : undefined),
      list: () => [wrappedRuntime],
    } as unknown as Registry;

    const emitted: RemoteScheduleRun[] = [];
    let dstRunDone!: () => void;
    const dstRunPromise = new Promise<void>((resolve) => {
      dstRunDone = resolve;
    });
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: (run) => {
        emitted.push(run);
        dstRunDone();
      },
    });
    await manager.init();
    await manager.sync([
      {
        id: "sched-dst",
        name: "DST fallback",
        prompt: "Check",
        cwd,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "30 1 * * *",
        timezone: "America/New_York",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "active",
        nextRunAt: Date.parse("2026-11-01T05:30:00.000Z"),
        runCount: 0,
        updatedAt: clock,
      },
    ]);

    await manager.tick(clock);
    await dstRunPromise;
    await manager.stop();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.status).toBe("succeeded");
    const nextRunAt = expectPresent(expectPresent(emitted[0]).nextRunAt);
    expect(new Date(nextRunAt).toISOString()).toBe("2026-11-02T06:30:00.000Z");
  });

  it("enforces run timeout and aborts/disposes active sessions on timeout and stop()", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-timeout-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let aborts = 0;
    let disposes = 0;
    let sessionStarted!: () => void;
    let startedPromise = new Promise<void>((resolve) => {
      sessionStarted = resolve;
    });

    const hangingRuntime = {
      id: "claude",
      installation: async () => ({ kind: "available", version: "1.0.0" }),
      session: async () => {
        const session = {
          id: "hang-sess",
          events() {
            return () => undefined;
          },
          async prompt() {
            sessionStarted();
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
    const registry = {
      get: (id: string) => (id === "claude" ? hangingRuntime : undefined),
      list: () => [hangingRuntime],
    } as unknown as Registry;

    const nowMs = Date.parse("2026-06-01T09:00:00.000Z");
    const timeoutMgr = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => nowMs,
      runTimeoutMs: 40,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await timeoutMgr.init();
    await timeoutMgr.upsert({
      id: "sched-timeout",
      name: "Hung job",
      prompt: "Hang forever",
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
      nextRunAt: nowMs + 60_000,
      runCount: 0,
      updatedAt: nowMs,
    });

    const { run } = await timeoutMgr.runNow("sched-timeout");
    expect(run.status).toBe("failed");
    expect(run.error).toContain("timed out");
    expect(aborts).toBe(1);
    expect(disposes).toBe(1);
    await timeoutMgr.stop();

    // Now test stop() aborting/disposing an in-flight session without waiting for timeout.
    aborts = 0;
    disposes = 0;
    startedPromise = new Promise<void>((resolve) => {
      sessionStarted = resolve;
    });
    const stopMgr = createRemoteSchedules({
      root: join(root, "stop-case"),
      registry,
      login: emptyLogin,
      now: () => nowMs,
      runTimeoutMs: 60_000,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await stopMgr.init();
    await stopMgr.sync([
      {
        id: "sched-stop",
        name: "Stop job",
        prompt: "Hang until stop",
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
        nextRunAt: nowMs,
        runCount: 0,
        updatedAt: nowMs,
      },
    ]);

    await stopMgr.tick(nowMs);
    await startedPromise;
    await stopMgr.stop();
    expect(aborts).toBe(1);
    expect(disposes).toBe(1);
  });

  it("does not increment runCount on manual runNow", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-manual-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let clock = Date.parse("2026-06-01T08:59:00.000Z");
    let scheduledRunDone!: () => void;
    const scheduledRunPromise = new Promise<void>((resolve) => {
      scheduledRunDone = resolve;
    });
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("ok"),
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: (run) => {
        if (run.trigger === "schedule") {
          scheduledRunDone();
        }
      },
    });
    await manager.init();
    await manager.sync([
      {
        id: "sched-manual",
        name: "Manual check",
        prompt: "Check",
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
      },
    ]);

    const manual = await manager.runNow("sched-manual");
    expect(manual.run.status).toBe("succeeded");
    expect(manual.run.runCount).toBe(0);
    expect(manual.run.scheduleStatus).toBe("active");

    // Scheduled tick should still fire once and then mark completed with runCount === 1.
    clock = Date.parse("2026-06-01T09:00:01.000Z");
    await manager.tick(clock);
    await scheduledRunPromise;
    await manager.stop();

    const pulled = await manager.pullRuns();
    const sched = pulled.schedules.find((s) => s.id === "sched-manual");
    expect(sched?.runCount).toBe(1);
    expect(sched?.status).toBe("completed");
    expect(pulled.runs.every((r) => r.status === "succeeded")).toBe(true);
  });

  it("backs up corrupt state.json to state.json.corrupt.<ts> on startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-corrupt-"));
    dirs.push(root);
    const schedDir = join(root, "schedules");
    mkdirSync(schedDir, { recursive: true });
    const stateFile = join(schedDir, "state.json");
    writeFileSync(stateFile, "{corrupt json");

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

    const backupFile = `${stateFile}.corrupt.${String(nowMs)}`;
    expect(existsSync(stateFile)).toBe(false);
    expect(existsSync(backupFile)).toBe(true);
    expect(readFileSync(backupFile, "utf8")).toBe("{corrupt json");
    await manager.stop();
  });

  it("preserves claimed nextRunAt for running schedules and max runCount during sync()", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-sync-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let finishTurn!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const controllableRuntime = {
      id: "claude",
      installation: async () => ({ kind: "available", version: "1.0.0" }),
      session: async () => {
        const observers = new Set<EventObserver>();
        const session = {
          id: "sync-sess",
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
                  sessionId: "sync-sess",
                  agentPath: [],
                  seq: 1,
                  receivedAt: Date.now(),
                  outcome: { kind: "completed" },
                } as unknown as Event);
              }
            };
            started();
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
    const registry = {
      get: (id: string) => (id === "claude" ? controllableRuntime : undefined),
      list: () => [controllableRuntime],
    } as unknown as Registry;

    const t0 = Date.parse("2026-06-01T09:00:00.000Z");
    let runDone!: () => void;
    const runDonePromise = new Promise<void>((resolve) => {
      runDone = resolve;
    });
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => t0,
      log: () => undefined,
      onRunUpdated: () => {
        runDone();
      },
    });
    await manager.init();
    const spec: RemoteScheduleSpec = {
      id: "sched-sync",
      name: "Daily sync race",
      prompt: "Check",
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
      nextRunAt: t0,
      runCount: 3,
      updatedAt: t0,
    };
    await manager.sync([spec]);

    // Trigger run; nextRunAt is advanced on claim to 2026-06-02T09:00:00Z.
    await manager.tick(t0);
    await startedPromise;

    // While running, host sends a sync with stale nextRunAt (t0) and smaller runCount (1).
    await manager.sync([
      {
        ...spec,
        nextRunAt: t0,
        runCount: 1,
        updatedAt: t0 + 1000,
      },
    ]);

    const midRun = (await manager.pullRuns()).schedules.find(
      (s) => s.id === "sched-sync",
    );
    expect(midRun?.nextRunAt).toBe(Date.parse("2026-06-02T09:00:00.000Z"));
    expect(midRun?.runCount).toBe(3);

    finishTurn();
    await runDonePromise;
    await manager.stop();

    // Even after completion (not running), sync with a smaller runCount keeps Math.max.
    await manager.sync([
      {
        ...spec,
        nextRunAt: Date.parse("2026-06-02T09:00:00.000Z"),
        runCount: 2,
        updatedAt: t0 + 10_000,
      },
    ]);
    const postSync = (await manager.pullRuns()).schedules.find(
      (s) => s.id === "sched-sync",
    );
    expect(postSync?.runCount).toBe(4);
  });

  it("refuses to silently fall back to main checkout when worktree isolation fails on non-git or unborn repositories", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-wt-fail-"));
    const plainDir = join(root, "plain-dir");
    const unbornRepo = join(root, "unborn-repo");
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(unbornRepo, { recursive: true });
    dirs.push(root);

    const env = gitEnv(process.env);
    execFileSync("git", ["init", "-q"], { cwd: unbornRepo, env });

    let sessionCalls = 0;
    const baseRegistry = makeFakeRegistry("should-never-run");
    const baseRuntime = expectPresent(baseRegistry.get("claude"));
    const spyingRuntime = {
      ...baseRuntime,
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        sessionCalls += 1;
        return baseRuntime.session(installation, options);
      },
    } as unknown as Runtime;
    const registry = {
      get: (id: string) => (id === "claude" ? spyingRuntime : undefined),
      list: () => [spyingRuntime],
    } as unknown as Registry;

    let clock = Date.parse("2026-06-01T09:00:00.000Z");
    const emitted: RemoteScheduleRun[] = [];
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: (run) => {
        emitted.push(run);
      },
    });
    await manager.init();

    // 1. Plain non-git directory with `isolation: "worktree"` fails the run, never calls runtime.session,
    // and keeps the periodic schedule active for future ticks.
    await manager.upsert({
      id: "sched-non-git",
      name: "Worktree on non-git",
      prompt: "Modify files",
      cwd: plainDir,
      runtimeId: "claude",
      model: null,
      thinkingLevel: null,
      cron: "0 9 * * *",
      timezone: "UTC",
      isolation: "worktree",
      archiveOnFinish: true,
      maxRuns: null,
      status: "active",
      nextRunAt: clock,
      runCount: 0,
      updatedAt: clock,
    });
    await manager.tick(clock);
    await manager.stop();

    expect(sessionCalls).toBe(0);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      scheduleId: "sched-non-git",
      status: "failed",
      targetGone: false,
      scheduleStatus: "active",
      runCount: 1,
      nextRunAt: Date.parse("2026-06-02T09:00:00.000Z"),
    });
    expect(emitted[0]?.error).toContain(
      "Cannot run worktree-isolated schedule",
    );

    // 2. Git repository with unborn HEAD (`git worktree add --detach ... HEAD` fails) also fails without running in main checkout.
    const manager2 = createRemoteSchedules({
      root: join(root, "unborn-case"),
      registry,
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager2.init();
    await manager2.upsert({
      id: "sched-unborn",
      name: "Worktree on unborn HEAD",
      prompt: "Modify files",
      cwd: unbornRepo,
      runtimeId: "claude",
      model: null,
      thinkingLevel: null,
      cron: "0 9 * * *",
      timezone: "UTC",
      isolation: "worktree",
      archiveOnFinish: true,
      maxRuns: null,
      status: "active",
      nextRunAt: clock + 60_000,
      runCount: 0,
      updatedAt: clock,
    });
    const { run } = await manager2.runNow("sched-unborn");
    await manager2.stop();

    expect(sessionCalls).toBe(0);
    expect(run.status).toBe("failed");
    expect(run.targetGone).toBe(false);
    expect(run.scheduleStatus).toBe("active");
    expect(run.error).toContain("Failed to create isolated Git worktree");
  });

  it("distinguishes transient filesystem stat errors (EIO/EACCES) from permanently deleted directories (ENOENT/file)", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-stat-"));
    const cwd = join(root, "repo");
    const regularFile = join(root, "not-a-dir.txt");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(regularFile, "file\n");
    dirs.push(root);

    let clock = Date.parse("2026-06-01T09:00:00.000Z");
    let statMode: "eio" | "eacces" | "ok" | "enoent" = "eio";
    const emitted: RemoteScheduleRun[] = [];
    let notifyRun: (() => void) | undefined;

    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("Recovered after transient mount glitch"),
      login: emptyLogin,
      now: () => clock,
      statCwd: async (target) => {
        if (target === regularFile) {
          return { isDirectory: () => false };
        }
        if (statMode === "eio") {
          const err = Object.assign(new Error("EIO: i/o error, stat"), {
            code: "EIO",
          });
          throw err;
        }
        if (statMode === "eacces") {
          const err = Object.assign(new Error("EACCES: permission denied"), {
            code: "EACCES",
          });
          throw err;
        }
        if (statMode === "enoent") {
          const err = Object.assign(new Error("ENOENT: no such file"), {
            code: "ENOENT",
          });
          throw err;
        }
        return { isDirectory: () => true };
      },
      log: () => undefined,
      onRunUpdated: (run) => {
        emitted.push(run);
        notifyRun?.();
      },
    });
    await manager.init();

    await manager.sync([
      {
        id: "sched-transient",
        name: "NFS repo check",
        prompt: "Check repo",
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
        nextRunAt: clock,
        runCount: 0,
        updatedAt: clock,
      },
      {
        id: "sched-file",
        name: "Regular file target",
        prompt: "Check",
        cwd: regularFile,
        runtimeId: "claude",
        model: null,
        thinkingLevel: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "local",
        archiveOnFinish: true,
        maxRuns: null,
        status: "paused",
        nextRunAt: null,
        runCount: 0,
        updatedAt: clock,
      },
    ]);

    // 1. Scheduled tick encounters transient EIO: run fails with targetGone=false, schedule stays active.
    const waitTick = () =>
      new Promise<void>((resolve) => {
        notifyRun = () => {
          setTimeout(resolve, 0);
        };
      });
    let done = waitTick();
    await manager.tick(clock);
    await done;
    expect(emitted[0]).toMatchObject({
      scheduleId: "sched-transient",
      status: "failed",
      targetGone: false,
      scheduleStatus: "active",
      runCount: 1,
      nextRunAt: Date.parse("2026-06-02T09:00:00.000Z"),
    });
    expect(emitted[0]?.error).toContain("EIO");

    // 2. Manual run encountering EACCES also marks only the run failed without retiring the schedule.
    statMode = "eacces";
    const eaccesRun = await manager.runNow("sched-transient");
    expect(eaccesRun.run).toMatchObject({
      status: "failed",
      targetGone: false,
      scheduleStatus: "active",
    });

    // 3. Next day when mount recovers (`statMode = "ok"`), the periodic schedule fires and succeeds!
    statMode = "ok";
    clock = Date.parse("2026-06-02T09:00:05.000Z");
    done = waitTick();
    await manager.tick(clock);
    await done;
    expect(emitted.at(-1)).toMatchObject({
      scheduleId: "sched-transient",
      status: "succeeded",
      output: "Recovered after transient mount glitch",
      targetGone: false,
      scheduleStatus: "active",
      runCount: 2,
    });

    // 4. Non-directory regular file and permanent ENOENT both retire the schedule with targetGone=true.
    const fileRun = await manager.runNow("sched-file");
    expect(fileRun.run).toMatchObject({
      status: "failed",
      targetGone: true,
      scheduleStatus: "completed",
      nextRunAt: null,
    });

    statMode = "enoent";
    const enoentRun = await manager.runNow("sched-transient");
    expect(enoentRun.run).toMatchObject({
      status: "failed",
      targetGone: true,
      scheduleStatus: "completed",
      nextRunAt: null,
    });

    await manager.stop();
  });

  it("preserves remote runCount and completed state on stale upsert() so maxRuns is never exceeded (V-15)", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-upsert-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let sessionCalls = 0;
    const baseRegistry = makeFakeRegistry("ok");
    const baseRuntime = expectPresent(baseRegistry.get("claude"));
    const spyingRuntime = {
      ...baseRuntime,
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        sessionCalls += 1;
        return baseRuntime.session(installation, options);
      },
    } as unknown as Runtime;
    const registry = {
      get: (id: string) => (id === "claude" ? spyingRuntime : undefined),
      list: () => [spyingRuntime],
    } as unknown as Registry;

    let clock = Date.parse("2026-06-01T09:00:00.000Z");
    let firstDone!: () => void;
    const firstRunPromise = new Promise<void>((resolve) => {
      firstDone = resolve;
    });
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => {
        firstDone();
      },
    });
    await manager.init();

    const spec: RemoteScheduleSpec = {
      id: "sched-once",
      name: "Run once",
      prompt: "Check once",
      cwd,
      runtimeId: "claude",
      model: null,
      thinkingLevel: null,
      cron: "* * * * *",
      timezone: "UTC",
      isolation: "local",
      archiveOnFinish: true,
      maxRuns: 1,
      status: "active",
      nextRunAt: clock,
      runCount: 0,
      updatedAt: clock,
    };
    await manager.upsert(spec);
    await manager.tick(clock);
    await firstRunPromise;
    expect(sessionCalls).toBe(1);

    // Host sends a stale upsert() with runCount: 0 and status: "active" before ingesting the remote run.
    clock = Date.parse("2026-06-01T09:02:00.000Z");
    await manager.upsert({
      ...spec,
      status: "active",
      nextRunAt: clock,
      runCount: 0,
      updatedAt: clock,
    });
    await manager.tick(clock);
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(sessionCalls).toBe(1);
    const pulled = await manager.pullRuns();
    expect(pulled.schedules[0]).toMatchObject({
      id: "sched-once",
      status: "completed",
      runCount: 1,
      nextRunAt: null,
    });

    // Explicitly raising maxRuns reopens the schedule while preserving runCount = 1.
    await manager.upsert({
      ...spec,
      maxRuns: 2,
      status: "active",
      nextRunAt: clock + 60_000,
      runCount: 0,
      updatedAt: clock + 1,
    });
    const reopened = (await manager.pullRuns()).schedules[0];
    expect(reopened).toMatchObject({
      status: "active",
      runCount: 1,
      maxRuns: 2,
    });
    await manager.stop();
  });

  it("rolls back a failed reservation before accepting the next run (V-44)", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-persist-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const tickFailed = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<RemoteScheduleRun>();
    const manager = createRemoteSchedules({
      root,
      registry: makeFakeRegistry("ok"),
      login: emptyLogin,
      now: () => clock,
      log: (event) => {
        if (event === "schedules.run_failed") {
          tickFailed.resolve();
        }
      },
      onRunUpdated: (run) => {
        if (run.trigger === "schedule") {
          completed.resolve(run);
        }
      },
    });
    await manager.init();
    await manager.upsert({
      id: "sched-persist-fail",
      name: "Persist failure recovery",
      prompt: "Check",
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
      nextRunAt: clock,
      runCount: 0,
      updatedAt: clock,
    });

    // Replace state.json with a non-empty directory so rename() fails deterministically.
    const statePath = join(root, "schedules", "state.json");
    rmSync(statePath, { force: true });
    mkdirSync(statePath, { recursive: true });
    writeFileSync(join(statePath, "blocker"), "x");

    await expect(manager.runNow("sched-persist-fail")).rejects.toThrow();
    expect(manager.hasInFlightRuns()).toBe(false);

    await manager.tick(clock);
    await tickFailed.promise;
    expect(manager.hasInFlightRuns()).toBe(false);
    expect(await manager.pullRuns()).toMatchObject({
      runs: [],
      schedules: [{ nextRunAt: clock, runCount: 0 }],
    });

    // Restore normal filesystem state: subsequent runNow must succeed instead of staying wedged as busy.
    rmSync(statePath, { recursive: true, force: true });
    const { run } = await manager.runNow("sched-persist-fail");
    expect(run.status).toBe("succeeded");
    await manager.tick(clock);
    expect(await completed.promise).toMatchObject({
      status: "succeeded",
      scheduledFor: clock,
      runCount: 1,
    });
    await manager.stop();
  });

  it("re-reads schedule status in tick() after awaiting persist() and never runs a paused schedule (V-45)", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-pause-race-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let sessionCalls = 0;
    const baseRegistry = makeFakeRegistry("should-not-run");
    const baseRuntime = expectPresent(baseRegistry.get("claude"));
    const spyingRuntime = {
      ...baseRuntime,
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        sessionCalls += 1;
        return baseRuntime.session(installation, options);
      },
    } as unknown as Runtime;
    const registry = {
      get: (id: string) => (id === "claude" ? spyingRuntime : undefined),
      list: () => [spyingRuntime],
    } as unknown as Registry;

    const clock = Date.parse("2026-06-01T09:00:00.000Z");
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => clock,
      log: () => undefined,
      onRunUpdated: () => undefined,
    });
    await manager.init();

    const specA: RemoteScheduleSpec = {
      id: "sched-a",
      name: "Completing A",
      prompt: "A",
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
      nextRunAt: clock,
      runCount: 1,
      updatedAt: clock,
    };
    const specB: RemoteScheduleSpec = {
      id: "sched-b",
      name: "Paused concurrently B",
      prompt: "B",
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
      nextRunAt: clock,
      runCount: 0,
      updatedAt: clock,
    };
    await manager.sync([specA, specB]);

    // Start tick(): it marks A completed and awaits persist(). Concurrently pause B before B is checked.
    const ticking = manager.tick(clock);
    const pausing = manager.upsert({
      ...specB,
      status: "paused",
      nextRunAt: null,
      updatedAt: clock + 1,
    });
    await Promise.all([ticking, pausing]);
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });

    expect(sessionCalls).toBe(0);
    const pulled = await manager.pullRuns();
    const afterB = pulled.schedules.find((s) => s.id === "sched-b");
    expect(afterB).toMatchObject({ status: "paused", nextRunAt: null });
    await manager.stop();
  });

  it("bounds concurrent scheduled runs in tick() and drains remaining due schedules on subsequent ticks", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-cap-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    dirs.push(root);

    let clock = Date.parse("2026-06-01T09:00:00.000Z");
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const completedRuns: string[] = [];
    const waitFor = async (pred: () => boolean, label: string) => {
      const deadline = Date.now() + 3000;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out: ${label}`);
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
      }
    };
    const registry = makeFakeRegistry("ok", "ok", (text) => {
      started.push(text);
      return new Promise<void>((resolve) => {
        resolvers.set(text, resolve);
      });
    });
    const manager = createRemoteSchedules({
      root,
      registry,
      login: emptyLogin,
      now: () => clock,
      maxConcurrentRuns: 2,
      log: () => undefined,
      onRunUpdated: (run) => {
        if (run.status !== "running") {
          completedRuns.push(run.scheduleId);
        }
      },
    });
    await manager.init();

    const makeSpec = (
      id: string,
      prompt: string,
      nextRunAt: number,
    ): RemoteScheduleSpec => ({
      id,
      name: prompt,
      prompt,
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
      nextRunAt,
      runCount: 0,
      updatedAt: clock,
    });
    await manager.sync([
      makeSpec("s3", "third", clock),
      makeSpec("s1", "first", clock - 20_000),
      makeSpec("s2", "second", clock - 10_000),
    ]);

    await manager.tick(clock);
    await waitFor(() => started.length === 2, "two runs started");
    expect(started).toEqual(["first", "second"]);
    expect(
      (await manager.pullRuns()).schedules.find((s) => s.id === "s3")
        ?.nextRunAt,
    ).toBe(clock);

    expectPresent(resolvers.get("first"))();
    await waitFor(() => completedRuns.includes("s1"), "first run finished");
    clock += 1000;
    await manager.tick(clock);
    await waitFor(() => started.length === 3, "third run started");
    expect(started).toEqual(["first", "second", "third"]);

    expectPresent(resolvers.get("second"))();
    expectPresent(resolvers.get("third"))();
    await manager.stop();
  });

  it.each(["statCwd", "installation", "missingDirectory", "pause-resume"])(
    "revokes a run paused during %s",
    async (phase) => {
      const root = mkdtempSync(join(tmpdir(), "yuki-remote-sched-revoke-"));
      const cwd = join(root, "repo");
      mkdirSync(cwd, { recursive: true });
      dirs.push(root);

      const clock = Date.parse("2026-06-01T09:00:00.000Z");
      let prompted = 0;
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const wait = async () => {
        entered.resolve();
        await gate.promise;
      };
      const started = vi.fn<(run: RemoteScheduleRun, scope?: string) => void>();
      const discarded = vi.fn<(runId: string, scope?: string) => void>();
      const finished =
        vi.fn<(run: RemoteScheduleRun, scope?: string) => void>();
      const manager = createRemoteSchedules({
        root,
        registry: makeFakeRegistry(
          "ok",
          "ok",
          () => {
            prompted += 1;
          },
          phase === "installation" ? wait : undefined,
        ),
        login: emptyLogin,
        now: () => clock,
        statCwd: async () => {
          if (phase !== "installation") {
            await wait();
          }
          if (phase === "missingDirectory") {
            throw Object.assign(new Error("gone"), { code: "ENOENT" });
          }
          return { isDirectory: () => true };
        },
        log: () => undefined,
        onRunUpdated: finished,
        onRunStarted: started,
        onRunDiscarded: discarded,
      });
      await manager.init();

      const spec: RemoteScheduleSpec = {
        id: "sched-revoke",
        ...(phase === "statCwd"
          ? { profile: { id: "fe6da7a7-3772-49c0-b653-d0088393a708" } }
          : {}),
        name: "Revoked mid-setup",
        prompt: "Check repo",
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
        nextRunAt: clock,
        runCount: 0,
        updatedAt: clock,
      };
      const scope = "owner";
      await manager.sync([spec], scope);
      await manager.tick(clock);
      await entered.promise;
      await manager.upsert(
        {
          ...spec,
          status: "paused",
          nextRunAt: null,
          updatedAt: clock + 1,
        },
        scope,
      );
      const nextRunAt = clock + 86_400_000;
      if (phase === "pause-resume") {
        await manager.upsert(
          { ...spec, nextRunAt, updatedAt: clock + 2 },
          scope,
        );
      }
      gate.resolve();
      try {
        await vi.waitFor(() => {
          expect(manager.hasInFlightRuns()).toBe(false);
        });
      } finally {
        await manager.stop();
      }

      expect(prompted).toBe(0);
      expect(started).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "running",
          profileId: spec.profile?.id ?? null,
        }),
        scope,
      );
      expect(discarded).toHaveBeenCalledExactlyOnceWith(
        started.mock.calls[0]?.[0].id,
        scope,
      );
      expect(finished).not.toHaveBeenCalled();
      const pulled = await manager.pullRuns(undefined, scope);
      expect(pulled.runs).toEqual([]);
      if (phase === "pause-resume") {
        expect(pulled.schedules[0]?.nextRunAt).toBe(nextRunAt);
      }
    },
  );
});
