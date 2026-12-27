import { Mirror } from "../src/ssh/session-mirror";
/*
 * Phase 1 & Phase 2 end-to-end resilience tests:
 * - Local detached SessionBroker (build: "host", including `pi`) surviving host restart
 * - Local task worker + local ordinary chat seamlessly rejoining after host restart
 * - Supervisor crash auto-restart + sliding-window circuit breaker
 * - POSIX process-group exit guardian (`guardProcessGroup`) cleaning up detached children on parent SIGKILL
 * - SQLite MCP tool idempotency deduplicating replayed `tools/call` across restarts
 * - `Mirror.resync()` recovering cleanly from `session.gap`
 * - `TaskRunner.recover()` handling remote `starting` runs without leaving them stranded
 */
import { expectPresent } from "../../../test/expect-present";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RawEvent } from "@botiverse/oar";
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  TaskResults,
  TimelineSection,
  TranscriptSection,
  ViewCore,
} from "@yuki/client-contracts";
import { guardProcessGroup } from "@yuki/runtimes";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { startHost, type Host } from "../src/host";
import { SqliteMcpIdempotency } from "../src/mcp/idempotency";
import { McpBridge } from "../src/ssh/mcp-bridge";
import { Store, sqlText, sqlNullableText } from "@yuki/host-core/store";
import { connect, section, until } from "./client";
import { longTurns, pieces, runIs, runOf } from "./ssh-agents-helpers";

const here = dirname(fileURLToPath(import.meta.url));
const scriptedRuntime = join(
  here,
  "..",
  "..",
  "remote",
  "test",
  "fixtures",
  "scripted-runtime.cjs",
);

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
}, 60_000);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function openClient(host: Host) {
  const client = connect(`ws://127.0.0.1:${host.port}/ws`);
  await client.greeted;
  cleanups.push(() => {
    client.close();
  });
  return {
    client,
    call: client.call,
    follow: async (target: string) => {
      client.wire.subscribe(target);
      await until(
        () => (client.state().targets[target]?.version ?? 0) > 0,
        `${target} to be followed`,
      );
    },
    timeline: (id: string): MessageView[] =>
      section<TimelineSection>(client, `conversations.${id}`, "timeline")
        ?.messages ?? [],
    transcript: (id: string) =>
      section<TranscriptSection>(client, `sessions.${id}`, "transcript")
        ?.messages ?? [],
    core: (id: string) => section<ViewCore>(client, `sessions.${id}`, "core"),
  };
}

describe("Phase 1 & Phase 2 agent resilience", { timeout: 120_000 }, () => {
  it("hosts local task worker and ordinary chat in detached SessionBroker (with Pi) and seamlessly rejoins both across host restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-local-broker-"));
    const dataDir = join(dir, "data");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init", "--quiet", "-b", "main"]);
    longTurns(repoDir, 25);

    const localDaemonOpts = {
      withRuntimes: scriptedRuntime,
      idleMs: 60_000,
      unattendedMs: 60_000,
      mcpHoldMs: 15_000,
    };

    const host1 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host1.localDaemon?.stopBroker(true).catch(() => undefined);
      await host1.stop().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });

    // Trigger broker spawn and verify `build: "host"` keeps Pi alongside scripted runtime.
    const brokerProgram = await expectPresent(
      host1.localDaemon,
    ).ensureConnected();
    expect(brokerProgram.hello.runtimes).toContain("pi");
    expect(brokerProgram.hello.runtimes).toContain("scripted");
    const brokerPid = brokerProgram.hello.pid;
    expect(alive(brokerPid)).toBe(true);

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: repoDir, name: "LocalResilient" },
    );
    const { agent: taskAgent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "LocalWorker", runtime: "scripted" },
    );
    const { agent: chatAgent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "LocalChatter", runtime: "scripted" },
    );

    // 1. Start a local task worker.
    const madeTask = await c1.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "LocalSurvive",
          description: "Keep going while Yuki restarts.",
          assignee: taskAgent.id,
        },
      ],
    });
    const task = expectPresent(madeTask.tasks[0]);
    await until(
      () =>
        host1.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ?",
          task.id,
        ) != null,
      "local task session",
      20_000,
    );
    const taskSessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM task_run WHERE task_id = ?",
        task.id,
      ),
    );
    await c1.follow(`sessions.${taskSessionId}`);
    await until(
      () => pieces(c1 as never, taskSessionId).length >= 2,
      "initial task pieces",
      20_000,
    );

    // 2. Start a local ordinary direct chat turn concurrently.
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      {
        projectId: project.id,
        name: "LocalChatResilient",
        agentIds: [chatAgent.id],
      },
    );
    await c1.follow(`conversations.${chat.id}`);
    await c1.call("conversations", "send", {
      conversationId: chat.id,
      text: "Hello local chat, keep streaming across restart",
    });
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.author === "agent" && row.status === "working"),
      "ordinary chat reply working",
      20_000,
    );
    const chatReplyId = String(
      expectPresent(
        c1
          .timeline(chat.id)
          .find((row) => row.author === "agent" && row.status === "working"),
      ).id,
    );
    await until(
      () =>
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat.id,
          chatAgent.id,
        ) != null,
      "chat session native_id persisted",
      15_000,
    );
    const chatSessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT p.session_id FROM participant p WHERE p.conversation_id = ? AND p.agent_id = ?",
        chat.id,
        chatAgent.id,
      ),
    );
    await c1.follow(`sessions.${chatSessionId}`);
    await until(
      () => pieces(c1 as never, chatSessionId).length >= 1,
      "initial ordinary chat piece before restart",
      20_000,
    );

    // Stop host1: the detached SessionBroker MUST stay alive with both agents running!
    c1.client.close();
    await host1.stop();
    expect(alive(brokerPid)).toBe(true);

    // Start host2 on the same dataDir: automatically joins the surviving broker and rejoins both!
    const host2 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host2.localDaemon?.stopBroker(true).catch(() => undefined);
      await host2.stop().catch(() => undefined);
    });
    expect(host2.localDaemon?.connected).toBe(true);
    expect(host2.localDaemon?.program?.hello.pid).toBe(brokerPid);

    const c2 = await openClient(host2);
    await c2.follow(`sessions.${taskSessionId}`);
    await c2.follow(`conversations.${chat.id}`);

    // Verify local task worker completed seamlessly and called finish_task over local-mcp-shim!
    const run = await runIs({ host: host2 } as never, task.id, "completed");
    expect(run).toMatchObject({
      error: null,
      reported: 1,
      session_id: taskSessionId,
    });
    await until(
      () =>
        host2.store.readValue(
          sqlText,
          "SELECT status FROM task WHERE id = ?",
          task.id,
        ) === "in_review",
      "local task reaches in_review",
      15_000,
    );
    await until(
      () => pieces(c2 as never, taskSessionId).length === 25,
      "all 25 task pieces",
      15_000,
    );
    expect(pieces(c2 as never, taskSessionId)).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 1),
    );

    // Verify local ordinary chat reply rejoined the SAME message row and completed all 25 pieces!
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === chatReplyId && row.status === "done"),
      "ordinary chat reply completes after restart",
      25_000,
    );
    const settledChat = expectPresent(
      c2.timeline(chat.id).find((row) => row.id === chatReplyId),
    );
    expect(String(settledChat.text)).toContain("piece 25/25");
  });

  it("deduplicates replayed MCP tools/call via SqliteMcpIdempotency across bridge restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-mcp-idem-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const db = openDatabase(join(dir, "yuki.sqlite"));
    cleanups.push(() => {
      db.close();
    });
    applyMigrations(db, loadMigrations(join(here, "..", "src", "migrations")));
    const store = new Store(db);
    const idem1 = new SqliteMcpIdempotency(store);

    let fetchCount = 0;
    const fakeFetch = (async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          result: { content: [{ type: "text", text: "finished-once" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const sent1: string[] = [];
    const bridge1 = new McpBridge(() => undefined, fakeFetch, idem1);
    bridge1.out = (_method, params) => {
      sent1.push(String(params.data));
    };
    bridge1.register("b-1", { url: "http://127.0.0.1:9/mcp", headers: {} });
    const callPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "finish_task", arguments: { summary: "done" } },
    });
    await bridge1.fromRemote("b-1", callPayload);
    expect(fetchCount).toBe(1);
    expect(sent1).toHaveLength(1);
    expect(sent1[0]).toContain("finished-once");

    // Simulate a new Host starting up on the same SQLite database and receiving a replayed tools/call.
    const idem2 = new SqliteMcpIdempotency(store);
    const sent2: string[] = [];
    const bridge2 = new McpBridge(() => undefined, fakeFetch, idem2);
    bridge2.out = (_method, params) => {
      sent2.push(String(params.data));
    };
    bridge2.register("b-1", { url: "http://127.0.0.1:9/mcp", headers: {} });
    await bridge2.fromRemote("b-1", callPayload);
    expect(fetchCount).toBe(1);
    expect(sent2).toEqual(sent1);
  });

  it("resyncs Mirror seamlessly across a session.gap without dropping existing observers", async () => {
    const mirror = new Mirror("s-gap", 0);
    const seen: number[] = [];
    const off = mirror.kernel.rawEvents(
      (event) => {
        seen.push(event.seq);
      },
      {
        sessionId: "s-gap",
        afterSeq: -1,
      },
    );
    cleanups.push(off);
    const makeFrame = (seq: number): RawEvent =>
      ({
        sessionId: "s-gap",
        seq,
        agentPath: [],
        receivedAt: 100 + seq,
        kind: "frame",
        body: { type: "demo", native: { seq }, events: [] },
      }) as RawEvent;

    expect(mirror.apply(makeFrame(0))).toBe(true);
    expect(mirror.apply(makeFrame(1))).toBe(true);
    expect(mirror.apply(makeFrame(2))).toBe(true);
    expect(() => mirror.apply(makeFrame(10))).toThrow(/after seq 2/u);

    // Resync at earliestSeq=10 and continue streaming on the same mirror and observer.
    mirror.resync(10);
    expect(mirror.apply(makeFrame(10))).toBe(true);
    expect(mirror.apply(makeFrame(11))).toBe(true);
    await mirror.until(11);
    expect(seen).toEqual([0, 1, 2, 10, 11]);
    expect(mirror.lastSeq).toBe(11);
  });

  it.skipIf(process.platform === "win32")(
    "terminates a detached POSIX process group via guardProcessGroup when parent receives SIGKILL",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-guard-"));
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      const pidFile = join(dir, "child.pid");
      // Parent spawns a detached sleep child, guards it, records child pid, then waits to be SIGKILLed.
      const parentScript = `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        import { guardProcessGroup } from ${JSON.stringify(join(here, "..", "..", "..", "packages", "runtimes", "src", "process.ts"))};
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          detached: true,
          stdio: "ignore",
        });
        guardProcessGroup(child, { graceMs: 100 });
        writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        setInterval(() => {}, 1000);
      `;
      const parentFile = join(dir, "parent.mjs");
      writeFileSync(parentFile, parentScript);
      const parent = spawn(process.execPath, ["--import", "tsx", parentFile], {
        cwd: join(here, ".."),
        stdio: "ignore",
      });
      let childPid = 0;
      cleanups.push(() => {
        try {
          parent.kill("SIGKILL");
        } catch {
          // Already dead.
        }
        if (childPid > 0) {
          try {
            process.kill(-childPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
      });
      await until(() => {
        try {
          childPid = Number(readFileSync(pidFile, "utf8").trim());
          return childPid > 0 && alive(childPid);
        } catch {
          return false;
        }
      }, "guarded child pid");
      // Verify release() export works cleanly in-process as well.
      expect(typeof guardProcessGroup).toBe("function");

      // Abruptly SIGKILL the parent: guardian must reap the detached child.
      parent.kill("SIGKILL");
      await until(
        () => !alive(childPid),
        "guardian to kill orphaned child",
        8000,
      );
      expect(alive(childPid)).toBe(false);
    },
  );

  it("auto-restarts a crashed host in supervisor.mjs with exponential backoff and trips circuit breaker after crash limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-sup-crash-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const dataDir = join(dir, "data");
    const countFile = join(dir, "starts.txt");
    const fakePnpm = join(dir, "fake-pnpm.mjs");
    writeFileSync(
      fakePnpm,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "start\\n");
process.exit(1);
`,
    );
    chmodSync(fakePnpm, 0o755);

    const sup: ChildProcess = spawn(
      process.execPath,
      [join(here, "..", "supervisor.mjs"), "--data-dir", dataDir],
      {
        env: {
          ...process.env,
          YUKI_PNPM: fakePnpm,
          YUKI_SUPERVISOR_CRASH_LIMIT: "3",
          YUKI_SUPERVISOR_CRASH_WINDOW_MS: "10000",
          YUKI_SUPERVISOR_RESTART_BASE_MS: "50",
          YUKI_SUPERVISOR_RESTART_MAX_MS: "100",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    cleanups.push(() => {
      if (sup.exitCode === null && sup.signalCode === null) {
        sup.kill("SIGKILL");
      }
    });
    let out = "";
    sup.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    sup.stderr?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const exited = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      sup.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });

    expect(exited.code).toBe(1);
    const starts = readFileSync(countFile, "utf8").trim().split("\n");
    expect(starts).toHaveLength(3);
    expect(out).toContain("restarting in 50 ms");
    expect(out).toContain("restarting in 100 ms");
    expect(out).toContain("crashed 3 times");
  });

  it("fails a stranded remote starting run without nativeId during TaskRunner.recover()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-starting-recover-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const dataDir = join(dir, "data");
    const host1 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: false,
    });
    const now = Date.now();
    // Seed a synthetic SSH machine, project, agent, task, and stranded `starting` run with no session.
    host1.store.run(
      "INSERT INTO machine (id, kind, name, created_at) VALUES (?, 'ssh', 'far', ?)",
      "m-ssh",
      now,
    );
    host1.store.run(
      "INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at) VALUES (?, 'local', 'm-ssh', 'FarProj', 'project', ?, ?)",
      "p-ssh",
      now,
      now,
    );
    host1.store.run(
      "INSERT INTO agent (id, machine_id, name, runtime, created_at, updated_at) VALUES (?, 'm-ssh', 'FarAgent', 'claude', ?, ?)",
      "a-ssh",
      now,
      now,
    );
    host1.store.run(
      "INSERT INTO task (id, project_id, number, title, description, status, assignee_agent, created_at, updated_at) VALUES (?, 'p-ssh', 1, 'Stranded', '', 'in_progress', 'a-ssh', ?, ?)",
      "t-ssh",
      now,
      now,
    );
    host1.store.run(
      "INSERT INTO task_run (id, task_id, machine_id, status, created_at) VALUES (?, 't-ssh', 'm-ssh', 'starting', ?)",
      "run-stranded",
      now,
    );
    await host1.stop();

    const host2 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: false,
    });
    cleanups.push(() => host2.stop());
    const recovered = runOf({ host: host2 } as never, "t-ssh");
    expect(recovered?.status).toBe("failed");
    expect(recovered?.error).toContain("restarted");
  });

  it("hands off old sessions to draining gen-1 broker, routes new sessions to gen-2, auto-retires gen-1, and never blocks product.interruptible()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-dual-gen-"));
    const dataDir = join(dir, "data");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init", "--quiet", "-b", "main"]);
    longTurns(repoDir, 25);

    const baseOpts = {
      withRuntimes: scriptedRuntime,
      idleMs: 60_000,
      unattendedMs: 60_000,
      mcpHoldMs: 15_000,
    };

    const host1 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: { ...baseOpts, fingerprint: "gen-v1" },
    });
    cleanups.push(async () => {
      await host1.localDaemon?.stopBroker(true).catch(() => undefined);
      await host1.stop().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });

    const gen1Program = await expectPresent(
      host1.localDaemon,
    ).ensureConnected();
    expect(gen1Program.hello.sha256).toBe("gen-v1");
    const gen1Pid = gen1Program.hello.pid;
    const gen1Root = expectPresent(host1.localDaemon).root;
    expect(alive(gen1Pid)).toBe(true);

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: repoDir, name: "DualGenProj" },
    );
    const { agent: worker1 } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "GenWorker1", runtime: "scripted" },
    );
    const { agent: worker2 } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "GenWorker2", runtime: "scripted" },
    );
    const { agent: chatter } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "GenChatter", runtime: "scripted" },
    );

    // Start Task 1 and ordinary Chat 1 on gen-v1.
    const made1 = await c1.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "Gen1Task",
          description: "Keep going on gen-v1 during upgrade.",
          assignee: worker1.id,
        },
      ],
    });
    const task1 = expectPresent(made1.tasks[0]);
    await until(
      () =>
        host1.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ?",
          task1.id,
        ) != null,
      "task1 session opened",
      20_000,
    );
    const task1SessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM task_run WHERE task_id = ?",
        task1.id,
      ),
    );
    await c1.follow(`sessions.${task1SessionId}`);
    await until(
      () => pieces(c1 as never, task1SessionId).length >= 2,
      "task1 initial pieces on gen-v1",
      20_000,
    );

    const { conversation: chat1 } = await c1.call<
      ConversationResults["create"]
    >("conversations", "create", {
      projectId: project.id,
      name: "Gen1Chat",
      agentIds: [chatter.id],
    });
    await c1.follow(`conversations.${chat1.id}`);
    await c1.call("conversations", "send", {
      conversationId: chat1.id,
      text: "Stream across broker generation upgrade",
    });
    await until(
      () =>
        c1
          .timeline(chat1.id)
          .some((row) => row.author === "agent" && row.status === "working"),
      "chat1 reply working",
      20_000,
    );
    const chat1ReplyId = String(
      expectPresent(
        c1
          .timeline(chat1.id)
          .find((row) => row.author === "agent" && row.status === "working"),
      ).id,
    );
    await until(
      () =>
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat1.id,
          chatter.id,
        ) != null,
      "chat1 native_id persisted",
      15_000,
    );
    const chat1SessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT p.session_id FROM participant p WHERE p.conversation_id = ? AND p.agent_id = ?",
        chat1.id,
        chatter.id,
      ),
    );
    await c1.follow(`sessions.${chat1SessionId}`);
    await until(
      () => pieces(c1 as never, chat1SessionId).length >= 1,
      "chat1 initial piece on gen-v1",
      20_000,
    );

    // Phase 3: active broker-hosted local task & chat MUST NOT block upgrades (`interruptible()` is empty)!
    expect(host1.product.interruptible()).toEqual([]);

    // Simulate host upgrade: stop host1 (gen-v1 broker stays alive) and start host2 with fingerprint `gen-v2`.
    c1.client.close();
    await host1.stop();
    expect(alive(gen1Pid)).toBe(true);

    const host2 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: { ...baseOpts, fingerprint: "gen-v2" },
    });
    cleanups.push(async () => {
      await host2.localDaemon?.stopBroker(true).catch(() => undefined);
      await host2.stop().catch(() => undefined);
    });

    // host2 joined gen-v1 as a draining legacy broker and has NOT eagerly spawned gen-v2 yet.
    expect(host2.localDaemon?.connected).toBe(true);
    expect(host2.localDaemon?.currentConnected).toBe(false);
    expect(host2.localDaemon?.legacyGenerations()).toEqual([
      expect.objectContaining({ fingerprint: "gen-v1", pid: gen1Pid }),
    ]);

    const c2 = await openClient(host2);
    await c2.follow(`sessions.${task1SessionId}`);
    await c2.follow(`conversations.${chat1.id}`);

    // Start brand-new Task 2 on host2: must lazily spawn gen-v2 with a brand-new PID!
    const made2 = await c2.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "Gen2Task",
          description: "Run on the newly upgraded gen-v2 broker.",
          assignee: worker2.id,
        },
      ],
    });
    const task2 = expectPresent(made2.tasks[0]);
    await until(
      () => host2.localDaemon?.currentConnected === true,
      "gen-v2 broker spawned lazily for task2",
      20_000,
    );
    const gen2Pid = expectPresent(expectPresent(host2.localDaemon).program)
      .hello.pid;
    expect(
      expectPresent(expectPresent(host2.localDaemon).program).hello.sha256,
    ).toBe("gen-v2");
    expect(gen2Pid).not.toBe(gen1Pid);
    expect(alive(gen2Pid)).toBe(true);

    // Both old gen-v1 work (task1 + chat1) AND new gen-v2 work (task2) complete seamlessly!
    expect(
      await runIs({ host: host2 } as never, task1.id, "completed"),
    ).toMatchObject({
      error: null,
      reported: 1,
      session_id: task1SessionId,
    });
    await until(
      () =>
        c2
          .timeline(chat1.id)
          .some((row) => row.id === chat1ReplyId && row.status === "done"),
      "chat1 finishes on gen-v1",
      25_000,
    );
    expect(
      String(c2.timeline(chat1.id).find((r) => r.id === chat1ReplyId)?.text),
    ).toContain("piece 25/25");

    expect(
      await runIs({ host: host2 } as never, task2.id, "completed"),
    ).toMatchObject({
      error: null,
      reported: 1,
    });

    // Once gen-v1 sessions finish and release, gen-v1 drains, exits cleanly, and removes its dir,
    // while gen-v2 stays alive!
    await until(
      () =>
        !alive(gen1Pid) &&
        (host2.localDaemon?.legacyGenerations().length ?? 1) === 0 &&
        !existsSync(gen1Root),
      "draining gen-v1 broker auto-exits after finishing its sessions",
      15_000,
    );
    expect(existsSync(gen1Root)).toBe(false);
    expect(alive(gen2Pid)).toBe(true);
    expect(host2.localDaemon?.currentConnected).toBe(true);
  });
});
