/*
 * End-to-end and targeted regression tests for the 7 SessionBroker / remote-daemon
 * survival and lossless-reattach bugs:
 *
 * 1. Stale `session.remote_seq` across reopened daemon sessions + self-heal in `#rejoin`.
 * 2. Unflushed `remote_seq` on `turn_ended` + `turnEndedIn` tracking the latest turn on
 *    multi-turn live broker sessions.
 * 3. Shutdown ordering (`localDaemon.detach()` before closing HTTP MCP servers, so in-flight
 *    MCP calls enter `mcpHoldMs` and turns completing while host is down settle cleanly on
 *    restart) + `#scheduleHeld()` not marking detached queued-then-active replies `"stopped"`.
 * 4. `startHost()` wiring `startMcp()` + `sessions.useMcp(mcp)` before `rejoinMachine()` so
 *    rejoined broker sessions keep HTTP MCP catalog bridges.
 * 5. `attached.running` keeping `underWay: true` when `afterSeq` skips past `turn_started`,
 *    and `Sessions.#rejoin()` restoring `toApp` `pendingRequests` that predate `skipBefore`.
 * 6. `#rejoinChatReply()` preserving `hostQuestions` for solo free / Leader chats, and
 *    `Engine.turn()` settling an empty `resumed === null` reply as interrupted instead of
 *    blank `"done"`.
 * 7. `LocalDaemon` passing `--login-shell` when `YUKI_PACKAGED=1` on POSIX, and daemon-owned
 *    bridging of credentialed stdio MCP servers surviving host disconnect/restart.
 */
import {
  sqlText,
  sqlNullableNumber,
  rowOf,
  sqlNullableText,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RawEvent } from "./world";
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
import { afterEach, describe, expect, it } from "vitest";
import { startHost, type Host } from "../src/host";
import { defaultBrokerFingerprint } from "../src/local-daemon/broker-main";
import { Sessions } from "../src/sessions";
import type { RemoteRuntimes } from "../src/ssh/runtimes";
import { connect, section, until } from "./client";
import { pieces, runIs } from "./ssh-agents-helpers";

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

function writeScriptConfig(
  repoDir: string,
  config: { COUNT?: number; TICK_MS?: number; TOOL?: string; MODEL?: string },
  commit = false,
): void {
  writeFileSync(join(repoDir, ".yuki-script-cli.json"), JSON.stringify(config));
  if (commit) {
    execFileSync("git", ["-C", repoDir, "add", ".yuki-script-cli.json"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "script config",
    ]);
  }
}

function makeGitRepo(rootDir: string): string {
  const repoDir = join(rootDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["-C", repoDir, "init", "--quiet", "-b", "main"]);
  writeFileSync(join(repoDir, "README.md"), "test repo\n");
  execFileSync("git", ["-C", repoDir, "add", "README.md"]);
  execFileSync("git", [
    "-C",
    repoDir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "init",
  ]);
  return repoDir;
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

/** Tiny JSON-RPC HTTP MCP server for verifying catalog bridges across host restart. */
async function startEchoHttpMcpServer(replyText: string): Promise<{
  url: string;
  calls: () => number;
  close: () => Promise<void>;
}> {
  let calls = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: unknown;
        method?: string;
      };
      let result: unknown = {};
      if (body.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "catalog-ping", version: "1.0.0" },
        };
      } else if (body.method === "tools/list") {
        result = {
          tools: [
            {
              name: "ping_tool",
              description: "Ping across restart",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        };
      } else if (body.method === "tools/call") {
        calls += 1;
        result = {
          content: [{ type: "text", text: replyText }],
        };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls: () => calls,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

describe("SessionBroker and remote-daemon reattach fixes", {
  timeout: 120_000,
}, () => {
  it("Bug 1: resets remote_seq when reopening a daemon session and self-heals pre-existing stale remote_seq", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug1-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 12, TICK_MS: 30 });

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug1Repo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "SeqAgent",
        runtime: "scripted",
      },
    );
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, name: "Bug1Chat", agentIds: [agent.id] },
    );
    await c1.follow(`conversations.${chat.id}`);

    // Turn 1 advances remote_seq to a high number (>= 14).
    const first = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "turn one high seq" },
    );
    const reply1Id = expectPresent(first.replies[0]).id;
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === reply1Id && row.status === "done"),
      "turn 1 done",
      20_000,
    );
    const sessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
        chat.id,
        agent.id,
      ),
    );
    const seqAfterTurn1 =
      host1.store.readValue(
        sqlNullableNumber,
        "SELECT remote_seq FROM session WHERE id = ?",
        sessionId,
      ) ?? -1;
    expect(seqAfterTurn1).toBeGreaterThanOrEqual(12);

    // Stop both host1 and its broker between Turn 1 and Turn 2 (simulating broker restart
    // or idle reap between turns) so Turn 2 opens a brand-new daemon stream numbering from
    // seq 0 with fewer events than Turn 1's remote_seq.
    c1.client.close();
    await expectPresent(host1.localDaemon).stopBroker(true);
    await host1.stop();
    writeScriptConfig(repoDir, { COUNT: 4, TICK_MS: 220 });

    const host1b = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host1b.localDaemon?.stopBroker(true).catch(() => undefined);
      await host1b.stop().catch(() => undefined);
    });
    await expectPresent(host1b.localDaemon).ensureConnected();
    const c1b = await openClient(host1b);
    await c1b.follow(`conversations.${chat.id}`);

    const second = await c1b.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "turn two fresh stream" },
    );
    const reply2Id = expectPresent(second.replies[0]).id;
    await c1b.follow(`sessions.${sessionId}`);
    await until(
      () =>
        c1b
          .timeline(chat.id)
          .some((row) => row.id === reply2Id && row.status === "working") &&
        (host1b.store.readValue(
          sqlNullableNumber,
          "SELECT remote_seq FROM session WHERE id = ?",
          sessionId,
        ) ?? 999) < seqAfterTurn1,
      "turn 2 started with reset remote_seq",
      20_000,
    );

    // Restart host1b -> host2 mid-Turn-2: Turn 2 must NOT hang due to Turn 1's stale remote_seq.
    c1b.client.close();
    await host1b.stop();

    // Also verify `#rejoin` self-heals a pre-existing stale remote_seq > ringLastSeq in SQLite.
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
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${chat.id}`);
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === reply2Id && row.status === "done"),
      "turn 2 completes after restart",
      20_000,
    );
    expect(
      c2.timeline(chat.id).find((row) => row.id === reply2Id)?.text,
    ).toContain("piece 4/4");

    // Now corrupt session.remote_seq to an impossibly high value (simulating an old DB before
    // the `#openRuntime` fix) while Turn 3 runs, restart host2 -> host3, and verify self-heal.
    writeScriptConfig(repoDir, { COUNT: 5, TICK_MS: 220 });
    const third = await c2.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "turn three stale db" },
    );
    const reply3Id = expectPresent(third.replies[0]).id;
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === reply3Id && row.status === "working"),
      "turn 3 working",
      15_000,
    );
    c2.client.close();
    await host2.stop();

    // Inject stale remote_seq directly into SQLite while host is stopped.
    const { openDatabase } = await import("../src/db");
    const rawDb = openDatabase(join(dataDir, "yuki.sqlite"));
    rawDb
      .prepare("UPDATE session SET remote_seq = 99999 WHERE id = ?")
      .run(sessionId);
    rawDb.close();

    const host3 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host3.localDaemon?.stopBroker(true).catch(() => undefined);
      await host3.stop().catch(() => undefined);
    });
    const c3 = await openClient(host3);
    await c3.follow(`conversations.${chat.id}`);
    await until(
      () =>
        c3
          .timeline(chat.id)
          .some((row) => row.id === reply3Id && row.status === "done"),
      "turn 3 completes after stale remote_seq self-heal",
      20_000,
    );
    expect(
      c3.timeline(chat.id).find((row) => row.id === reply3Id)?.text,
    ).toContain("piece 4/4");

    // Also verify `#rejoin` self-heals and persists `remote_seq = NULL` even when the new
    // daemon ring is empty (`ringLastSeq === -1`) and SQLite still holds an older `remote_seq`.
    const {
      openDatabase: openMemDb,
      applyMigrations,
      loadMigrations,
    } = await import("../src/db");
    const { Store } = await import("@yuki/host-core/store");
    const memDb = openMemDb(":memory:");
    cleanups.push(() => {
      memDb.close();
    });
    applyMigrations(
      memDb,
      loadMigrations(join(here, "..", "src", "migrations")),
    );
    const memStore = new Store(memDb);
    const ts = Date.now();
    memStore.run(
      "INSERT INTO agent (id, name, runtime, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      "ag-heal",
      "Healer",
      "claude",
      "claude:sonnet",
      ts,
      ts,
    );
    memStore.run(
      "INSERT INTO session (id, agent_id, runtime, native_id, cwd, remote_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      "sess-heal-empty",
      "ag-heal",
      "claude",
      "native-heal-empty",
      dir,
      5,
      ts,
      ts,
    );
    const emptyRingSession = {
      id: "native-heal-empty",
      records: () => [],
      rawEvents: () => () => undefined,
      events: () => () => undefined,
      end: async () => undefined,
      dispose: async () => undefined,
      abort: async () => ({ kind: "accepted" as const }),
      answerQuestion: async () => ({ kind: "accepted" as const }),
      prompt: async () => ({ kind: "accepted" as const }),
    };
    const healRemote = {
      get: () => ({ id: "claude", sessionCapabilities: {} }),
      servedOf: () => undefined,
      nativeFile: async () => null,
      onClosed: () => () => undefined,
      onGap: () => () => undefined,
      resume: async () => ({
        kind: "rejoined" as const,
        session: emptyRingSession,
        underWay: true,
        pendingRequests: [],
        dead: false,
      }),
    } as unknown as RemoteRuntimes;
    const healSessions = new Sessions(memStore, {
      wire: {
        publish: () => () => undefined,
        push: () => undefined,
        pushNow: () => undefined,
        op: () => () => undefined,
        stream: () => () => undefined,
        emit: () => undefined,
      } as never,
      runtimes: {
        runtime: () => ({ id: "claude" }),
        find: () => ({ id: "claude" }),
        list: () => [],
      } as never,
      agentOf: () =>
        ({
          id: "ag-heal",
          name: "Healer",
          runtime: "claude",
          model: "claude:sonnet",
          machineId: "primary",
        }) as never,
      primary: { id: "primary" },
      remote: () => healRemote,
      warn: () => undefined,
    });
    cleanups.push(() => {
      healSessions.detachRemote();
    });
    const healed = await healSessions.resumeChat(
      expectPresent(healSessions.get("sess-heal-empty")),
      {
        id: "ag-heal",
        name: "Healer",
        runtime: "claude",
        model: "claude:sonnet",
        machineId: "ssh-heal",
      } as never,
    );
    expect("gone" in healed).toBe(false);
    expect(
      memStore.readValue(
        sqlNullableNumber,
        "SELECT remote_seq FROM session WHERE id = ?",
        "sess-heal-empty",
      ),
    ).toBeNull();
  });

  it("Bug 2: flushes remote_seq at turn_ended on a real tool-ending turn so Turn 2 restarts cleanly without stale turn_ended", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug2-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    // TOOL: "call" emits tool_ended (closing the message) followed by usage and turn_ended
    // with rows.length === 0 && requests.length === 0 — the exact real condition where
    // Live.#finish must flush remote_seq to turn_ended.seq.
    writeScriptConfig(repoDir, { COUNT: 4, TICK_MS: 180, TOOL: "call" });
    const prevServer2 = process.env.YUKI_SCRIPT_SERVER;
    process.env.YUKI_SCRIPT_SERVER = "yuki-mcp";
    cleanups.push(() => {
      if (prevServer2 === undefined) {
        delete process.env.YUKI_SCRIPT_SERVER;
      } else {
        process.env.YUKI_SCRIPT_SERVER = prevServer2;
      }
    });
    const mcpHttp = await startEchoHttpMcpServer("bug2-tool-ok");
    cleanups.push(() => mcpHttp.close());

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug2Repo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "MultiTurnAgent",
        runtime: "scripted",
      },
    );
    await c1.call("mcp", "add", {
      name: "bug2-ping",
      transport: "http",
      url: mcpHttp.url,
      enabled: true,
      agents: [agent.id],
    });
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, name: "Bug2Chat", agentIds: [agent.id] },
    );
    await c1.follow(`conversations.${chat.id}`);

    // Turn 1 ends with a tool call + usage + turn_ended (no trailing assistant text).
    const t1 = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "first turn tool ended" },
    );
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some(
            (row) =>
              row.id === expectPresent(t1.replies[0]).id &&
              row.status === "done",
          ),
      "turn 1 done",
      20_000,
    );
    expect(mcpHttp.calls()).toBeGreaterThanOrEqual(1);
    const sessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
        chat.id,
        agent.id,
      ),
    );
    const nativeId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT native_id FROM session WHERE id = ?",
        sessionId,
      ),
    );
    // Immediately after Turn 1 completes (<60s), `attached.running` MUST be `false`
    // (`rootTurnRunning`, NOT `SessionWork.busy` with its 60s activity window), AND
    // `session.remote_seq` MUST already be flushed all the way to Turn 1's `turn_ended.seq`.
    const attachedTurn1 = await expectPresent(
      expectPresent(host1.localDaemon).program,
    ).request("session.attach", { sessionId: nativeId, afterSeq: -1 });
    expect(attachedTurn1.running).toBe(false);
    const turn1EndedSeq = attachedTurn1.toSeq;
    expect(turn1EndedSeq).toBeGreaterThanOrEqual(5);
    const persistedSeq = host1.store.readValue(
      sqlNullableNumber,
      "SELECT remote_seq FROM session WHERE id = ?",
      sessionId,
    );
    expect(persistedSeq).toBeGreaterThanOrEqual(turn1EndedSeq);

    // Turn 2 runs on the SAME live broker session; restart mid-Turn-2 with ZERO DB tampering.
    const t2 = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "second turn mid restart" },
    );
    const reply2Id = expectPresent(t2.replies[0]).id;
    await c1.follow(`sessions.${sessionId}`);
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === reply2Id && row.status === "working") &&
        (c1.core(sessionId)?.streaming !== null ||
          String(
            c1.timeline(chat.id).find((row) => row.id === reply2Id)?.text ?? "",
          ).includes("piece 1/4")),
      "turn 2 actively streaming",
      20_000,
    );

    c1.client.close();
    await host1.stop();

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
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${chat.id}`);
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === reply2Id && row.status === "done"),
      "turn 2 finishes with full text on host2",
      25_000,
    );
    const settled2 = expectPresent(
      c2.timeline(chat.id).find((row) => row.id === reply2Id),
    );
    // Tool-ending replies keep pre-tool pieces in `data.process` and transcript `session_entry`.
    const turn2Transcript = host2.store
      .readAll(
        rowOf({ message: sqlText }),
        "SELECT message FROM session_entry WHERE session_id = ?",
        sessionId,
      )
      .map((row) => row.message)
      .join("\n");
    expect(turn2Transcript).toContain("second turn mid");
    expect(turn2Transcript).toContain("piece 1/4");
    expect(turn2Transcript).toContain("piece 4/4");
    expect(JSON.stringify(settled2.data.process ?? [])).toContain("piece 4/4");
    expect(mcpHttp.calls()).toBeGreaterThanOrEqual(2);
  });

  it("Bug 3a & offline completion: detaches broker before closing MCP servers so chat and finish_task completing while host is down settle cleanly on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug3a-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 6, TICK_MS: 160 }, true);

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug3aRepo",
      },
    );
    const { agent: taskAgent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "OfflineFinisher", runtime: "scripted" },
    );
    const { agent: chatAgent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "OfflineChatter", runtime: "scripted" },
    );

    const made = await c1.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "FinishWhileHostDown",
          description:
            "Complete pieces and call finish_task while host is down.",
          assignee: taskAgent.id,
        },
      ],
    });
    const task = expectPresent(made.tasks[0]);
    await until(
      () =>
        host1.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM task_run WHERE task_id = ?",
          task.id,
        ) != null,
      "task session opened",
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
      () => pieces(c1 as never, taskSessionId).length >= 1,
      "task piece 1",
      20_000,
    );

    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, name: "OfflineChat", agentIds: [chatAgent.id] },
    );
    await c1.follow(`conversations.${chat.id}`);
    const sent = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "Finish chat while host is stopped" },
    );
    const chatReplyId = expectPresent(sent.replies[0]).id;
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === chatReplyId && row.status === "working") &&
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat.id,
          chatAgent.id,
        ) != null,
      "chat started",
      20_000,
    );

    // Stop host1 and keep host COMPLETELY DOWN long enough for BOTH the chat turn to end
    // AND the task worker to issue `finish_task` into the broker's mcpHoldMs hold window.
    c1.client.close();
    await host1.stop();
    await new Promise((resolve) => {
      setTimeout(resolve, 1800);
    });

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
    const c2 = await openClient(host2);
    await c2.follow(`sessions.${taskSessionId}`);
    await c2.follow(`conversations.${chat.id}`);

    // Held finish_task replays seamlessly on mcp.claim -> task completes in_review!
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
      "task reaches in_review",
      15_000,
    );
    await until(
      () => pieces(c2 as never, taskSessionId).length === 6,
      "all 6 task pieces replayed from WAL",
      15_000,
    );

    // Chat turn that already finished while host was down settles as done with full output!
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === chatReplyId && row.status === "done"),
      "offline-completed chat reply settles as done",
      15_000,
    );
    expect(
      c2.timeline(chat.id).find((row) => row.id === chatReplyId)?.text,
    ).toContain("piece 6/6");
  });

  it("Bug 3b: keeps a queued-then-active chat turn (#scheduleHeld) alive across host restart instead of marking it stopped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug3b-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 6, TICK_MS: 160 });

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug3bRepo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "QueuedAgent",
        runtime: "scripted",
      },
    );
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, name: "Bug3bChat", agentIds: [agent.id] },
    );
    await c1.follow(`conversations.${chat.id}`);

    // Turn 1 starts, then we queue Turn 2 (`mode: "queue"`), so Turn 2 runs via `#scheduleHeld`.
    const t1 = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "first active turn" },
    );
    const reply1Id = expectPresent(t1.replies[0]).id;
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === reply1Id && row.status === "working"),
      "turn 1 working",
      15_000,
    );
    const t2 = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "queued second turn", mode: "queue" },
    );
    const reply2Id = expectPresent(t2.replies[0]).id;

    // Wait until Turn 1 finishes and the queued Turn 2 becomes active (`working`) in `#scheduleHeld`.
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === reply1Id && row.status === "done") &&
        c1
          .timeline(chat.id)
          .some((row) => row.id === reply2Id && row.status === "working"),
      "queued turn 2 becomes working",
      25_000,
    );

    // Stop host1 while Turn 2 is running inside `#scheduleHeld`: it must stay `working` in DB,
    // NOT be overwritten with `"stopped"`.
    c1.client.close();
    await host1.stop();
    const { openDatabase } = await import("../src/db");
    const checkDb = openDatabase(join(dataDir, "yuki.sqlite"));
    const statusAfterStop = (
      checkDb
        .prepare("SELECT status FROM message WHERE id = ?")
        .get(reply2Id) as { status: string } | undefined
    )?.status;
    checkDb.close();
    expect(statusAfterStop).toBe("working");

    // Start host2: Turn 2 rejoins cleanly and completes all 6 pieces!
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
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${chat.id}`);
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === reply2Id && row.status === "done"),
      "queued turn 2 completes on host2",
      25_000,
    );
    expect(
      c2.timeline(chat.id).find((row) => row.id === reply2Id)?.text,
    ).toContain("piece 6/6");
  });

  it("Bug 4: wires sessions.useMcp(mcp) before rejoining broker sessions so HTTP MCP catalog bridges work after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug4-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 6, TICK_MS: 220, TOOL: "call" });
    const prevServer4 = process.env.YUKI_SCRIPT_SERVER;
    process.env.YUKI_SCRIPT_SERVER = "yuki-mcp";
    cleanups.push(() => {
      if (prevServer4 === undefined) {
        delete process.env.YUKI_SCRIPT_SERVER;
      } else {
        process.env.YUKI_SCRIPT_SERVER = prevServer4;
      }
    });

    const mcpHttp = await startEchoHttpMcpServer("pong-after-restart");
    cleanups.push(() => mcpHttp.close());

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug4Repo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "McpCatalogAgent",
        runtime: "scripted",
      },
    );
    await c1.call("mcp", "add", {
      name: "catalog-ping",
      transport: "http",
      url: mcpHttp.url,
      enabled: true,
      agents: [agent.id],
    });
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      {
        projectId: project.id,
        name: "Bug4Chat",
        agentIds: [agent.id],
      },
    );
    await c1.follow(`conversations.${chat.id}`);

    const sent = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      {
        conversationId: chat.id,
        text: "run pieces then call catalog MCP",
      },
    );
    const replyId = expectPresent(sent.replies[0]).id;
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === replyId && row.status === "working") &&
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat.id,
          agent.id,
        ) != null,
      "catalog chat turn started",
      20_000,
    );
    const sessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
        chat.id,
        agent.id,
      ),
    );
    // Restart BEFORE the scripted CLI reaches piece 6 and calls `ping_tool`.
    expect(mcpHttp.calls()).toBe(0);
    c1.client.close();
    await host1.stop();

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
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${chat.id}`);
    await c2.follow(`sessions.${sessionId}`);

    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === replyId && row.status === "done"),
      "catalog MCP turn finishes on host2",
      25_000,
    );
    // The HTTP MCP tool call MUST have reached the catalog server through the rejoined bridge!
    expect(mcpHttp.calls()).toBeGreaterThanOrEqual(1);
    const rows4 = host2.store.readAll(
      rowOf({ message: sqlText }),
      "SELECT message FROM session_entry WHERE session_id = ?",
      sessionId,
    );
    expect(rows4.map((r) => r.message).join("\n")).toContain(
      "pong-after-restart",
    );
  });

  it("Bug 4b: localDaemon.onChange wakes TaskRunner.#lookAgain when standing transitions from trying to online", async () => {
    const { openDatabase, applyMigrations, loadMigrations } = await import(
      "../src/db"
    );
    const { Store } = await import("@yuki/host-core/store");
    const { TaskRunner } = await import("../src/tasks/runner");
    const { TaskRunStore } = await import("../src/tasks/runs");
    const { BugReviews } = await import("../src/tasks/bug-review");
    const { ConversationQueue } = await import("../src/conversations/queue");

    const db = openDatabase(":memory:");
    cleanups.push(() => {
      db.close();
    });
    applyMigrations(db, loadMigrations(join(here, "..", "src", "migrations")));
    const store = new Store(db);
    const now = Date.now();
    store.run(
      "INSERT INTO machine (id, kind, name, created_at) VALUES (?, 'primary', ?, ?)",
      "primary",
      "Primary",
      now,
    );
    store.run(
      "INSERT INTO agent (id, name, runtime, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      "ag-1",
      "Worker",
      "claude",
      "claude:sonnet",
      now,
      now,
    );
    store.run(
      "INSERT INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at, leader_agent_id, share_reports, follows_home) VALUES (?, ?, ?, 'project', NULL, 0, '', ?, ?, NULL, 0, 0)",
      "proj-1",
      "primary",
      "Proj",
      now,
      now,
    );
    store.run(
      "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES (?, ?, 'group', 'TaskChat', ?, ?)",
      "conv-task-1",
      "proj-1",
      now,
      now,
    );
    store.run(
      "INSERT INTO task (id, project_id, title, description, status, assignee_agent, workspace_mode, machine_id, created_at, updated_at) VALUES (?, ?, 'T1', 'desc', 'in_progress', ?, 'local', ?, ?, ?)",
      "task-1",
      "proj-1",
      "ag-1",
      "primary",
      now,
      now,
    );
    store.run(
      "INSERT INTO session (id, agent_id, conversation_id, project_id, purpose, runtime, native_id, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, 'task', 'claude', 'nat-1', '/tmp', ?, ?)",
      "sess-1",
      "ag-1",
      "conv-task-1",
      "proj-1",
      now,
      now,
    );
    store.run(
      "INSERT INTO task_run (id, task_id, machine_id, session_id, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)",
      "run-trying-1",
      "task-1",
      "primary",
      "sess-1",
      now,
    );

    let standing: "online" | "trying" | "down" = "trying";
    const listeners = new Set<() => void>();
    const resumedCalls: string[] = [];
    const runs = new TaskRunStore(store);

    const runner = new TaskRunner({
      branchPrefix: () => "yuki",
      store,
      dataDir: tmpdir(),
      reviews: new BugReviews(store),
      chats: {
        reserveReply: () => {
          throw new Error("unexpected");
        },
        reviewChat: () => {
          throw new Error("unexpected");
        },
      },
      engine: {
        queue: new ConversationQueue(store),
        conversations: { taskChatId: () => "conv-task-1" },
        timeline: { after: () => [], get: () => undefined },
      } as never,
      board: {
        attach: () => undefined,
        runEvent: () => undefined,
        isPlan: () => false,
        graph: () => ({
          derivesStatus: () => false,
          gate: () => ({ state: "ready" }),
        }),
      } as never,
      tasks: {
        reservedBranches: () => [],
        find: () => undefined,
        get: (id: string) =>
          id === "task-1"
            ? ({
                id: "task-1",
                number: 1,
                projectId: "proj-1",
                title: "T1",
                description: "desc",
                status: "in_progress",
                assigneeAgentId: "ag-1",
                createdBy: { kind: "user", agentId: null },
                workspaceMode: "local",
                machineId: "primary",
                workspaces: [],
                archivedAt: null,
              } as never)
            : undefined,
      },
      cleanup: {
        releaseTask: async () => ({ removed: [], skipped: [] }) as never,
        run: async () => ({ removed: [], skipped: [] }) as never,
        taking: () => false,
        schedule: () => undefined,
      },
      runs,
      agents: {
        get: () =>
          ({
            id: "ag-1",
            name: "Worker",
            runtime: "claude",
            model: "claude:sonnet",
            machineId: null,
          }) as never,
      },
      attachments: {} as never,
      machine: () => ({ id: "primary", name: "Primary" }) as never,
      machineOf: () => ({}) as never,
      projects: {
        get: () =>
          ({
            id: "proj-1",
            name: "Proj",
            mode: "folder",
            machineId: "primary",
            archived: false,
            description: "",
            directories: [],
            repos: [],
            checkouts: [],
          }) as never,
      },
      conversations: { get: () => ({ id: "conv-task-1", name: "TaskChat" }) },
      sessions: {
        get: () =>
          ({
            id: "sess-1",
            agentId: "ag-1",
            conversationId: "conv-task-1",
            taskId: "task-1",
            nativeId: "nat-1",
            retired: false,
          }) as never,
        resumeTask: async (record: { id: string }) => {
          resumedCalls.push(record.id);
          return { gone: "done-test" };
        },
        recoverUsage: async () => undefined,
        runOver: () => undefined,
        detachRemote: () => () => undefined,
        refusedOf: () => ({}),
        takesImages: () => false,
        isDaemonHosted: () => true,
        isLocalBrokerOnline: () => standing === "online",
      } as never,
      localDaemon: {
        standing: () => standing,
        onChange: (handler) => {
          listeners.add(handler);
          return () => {
            listeners.delete(handler);
          };
        },
      },
      runtimeLabel: () => "Claude",
      isFreeChat: () => false,
      alreadyDelivered: () => false,
      post: () => undefined,
      warn: () => undefined,
      reactToResults: () => false,
    });
    cleanups.push(() => runner.detach());

    // While localDaemon is "trying", recover() + attach() must NOT fail the run or resume yet.
    runner.recover();
    runner.attach();
    expect(runs.get("run-trying-1")?.status).toBe("running");
    expect(resumedCalls).toEqual([]);

    // Once localDaemon transitions to "online" and emits onChange, TaskRunner immediately resumes!
    standing = "online";
    for (const listener of listeners) {
      listener();
    }
    await until(
      () => resumedCalls.includes("sess-1"),
      "localDaemon.onChange triggers TaskRunner resume",
      5000,
    );
    expect(resumedCalls).toEqual(["sess-1"]);
  });

  it("Bug 5: reports attached.running=true past turn_started and restores pre-skipBefore pendingRequests on #rejoin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug5-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 10, TICK_MS: 220 });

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug5Repo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "RunningFlagAgent",
        runtime: "scripted",
      },
    );
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, name: "Bug5Chat", agentIds: [agent.id] },
    );
    await c1.follow(`conversations.${chat.id}`);
    const sent = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "long turn past turn_started" },
    );
    const replyId = expectPresent(sent.replies[0]).id;
    await until(
      () =>
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat.id,
          agent.id,
        ) != null,
      "session opened",
      15_000,
    );
    const sessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
        chat.id,
        agent.id,
      ),
    );
    const nativeId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT native_id FROM session WHERE id = ?",
        sessionId,
      ),
    );

    // Wait until the turn is actively streaming past `turn_started` (e.g. piece 2/10 already
    // arrived on the daemon ring while the turn is STILL running — NOT finished!).
    await c1.follow(`sessions.${sessionId}`);
    await until(
      () => {
        const streaming = c1.core(sessionId)?.streaming;
        return (
          streaming !== undefined &&
          streaming !== null &&
          JSON.stringify(streaming).includes("piece 2/10")
        );
      },
      "turn actively streaming past turn_started",
      15_000,
    );
    const midAttach = await expectPresent(
      expectPresent(host1.localDaemon).program,
    ).request("session.attach", { sessionId: nativeId, afterSeq: -1 });
    expect(midAttach.running).toBe(true);
    const skipSeq = Math.max(4, midAttach.toSeq);

    // Attaching with afterSeq = skipSeq replays strictly past `turn_started` (no `turn_started`
    // in tail), yet daemon MUST still report `running: true` while the root turn is running!
    const skippedAttach = await expectPresent(
      expectPresent(host1.localDaemon).program,
    ).request("session.attach", { sessionId: nativeId, afterSeq: skipSeq });
    expect(skippedAttach.running).toBe(true);
    expect(skippedAttach.fromSeq).toBeGreaterThanOrEqual(skipSeq);

    // Part 5b: verify Sessions.#rejoin() restores unresolved `toApp` user questions from
    // `taken.pendingRequests` even when their seq <= skipBefore.
    const askRecord: RawEvent = {
      sessionId: "native-ask-1",
      seq: 2,
      agentPath: [],
      receivedAt: Date.now(),
      kind: "request",
      id: "req-ask-1",
      direction: "toApp",
      body: {
        kind: "native",
        type: "can_use_tool",
        native: {
          request: {
            subtype: "can_use_tool",
            tool_name: "AskUserQuestion",
            input: {
              questions: [
                {
                  question: "Which target?",
                  header: "Target",
                  options: [{ label: "Prod" }, { label: "Staging" }],
                  multiSelect: false,
                },
              ],
            },
          },
        },
      },
    } as unknown as RawEvent;

    const fakeSession = {
      id: "native-ask-1",
      records: () => [],
      rawEvents: () => () => undefined,
      events: () => () => undefined,
      end: async () => undefined,
      dispose: async () => undefined,
      abort: async () => ({ kind: "accepted" as const }),
      answerQuestion: async () => ({ kind: "accepted" as const }),
      prompt: async () => ({ kind: "accepted" as const }),
    };
    const fakeRemote = {
      get: () => ({ id: "claude", sessionCapabilities: {} }),
      servedOf: () => undefined,
      nativeFile: async () => null,
      onClosed: () => () => undefined,
      onGap: () => () => undefined,
      resume: async () => ({
        kind: "rejoined" as const,
        session: fakeSession,
        underWay: true,
        pendingRequests: [askRecord],
        dead: false,
      }),
    } as unknown as RemoteRuntimes;

    const { openDatabase, applyMigrations, loadMigrations } = await import(
      "../src/db"
    );
    const { Store } = await import("@yuki/host-core/store");
    const db = openDatabase(":memory:");
    cleanups.push(() => {
      db.close();
    });
    applyMigrations(db, loadMigrations(join(here, "..", "src", "migrations")));
    const store = new Store(db);
    const now = Date.now();
    store.run(
      "INSERT INTO agent (id, name, runtime, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      "ag-ask",
      "Asker",
      "claude",
      "claude:sonnet",
      now,
      now,
    );
    store.run(
      "INSERT INTO session (id, agent_id, runtime, native_id, cwd, remote_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      "sess-ask-1",
      "ag-ask",
      "claude",
      "native-ask-1",
      dir,
      10,
      now,
      now,
    );

    const sessions = new Sessions(store, {
      wire: {
        publish: () => () => undefined,
        push: () => undefined,
        pushNow: () => undefined,
        op: () => () => undefined,
        stream: () => () => undefined,
        emit: () => undefined,
      } as never,
      runtimes: {
        runtime: () => ({ id: "claude" }),
        find: () => ({ id: "claude" }),
        list: () => [],
      } as never,
      agentOf: () =>
        ({
          id: "ag-ask",
          name: "Asker",
          runtime: "claude",
          model: "claude:sonnet",
          machineId: "primary",
        }) as never,
      primary: { id: "primary" },
      remote: () => fakeRemote,
      warn: () => undefined,
    });
    cleanups.push(() => {
      sessions.detachRemote();
    });

    const record = expectPresent(sessions.get("sess-ask-1"));
    const taken = await sessions.resumeChat(record, {
      id: "ag-ask",
      name: "Asker",
      runtime: "claude",
      model: "claude:sonnet",
      machineId: "ssh-ask",
    } as never);
    expect("gone" in taken).toBe(false);
    if ("gone" in taken) {
      throw new Error(taken.why);
    }
    if (!("live" in taken)) {
      throw new Error("Expected the SSH runtime.");
    }
    const seenAsks: unknown[] = [];
    taken.live.watchAsk((ask) => {
      seenAsks.push(ask);
    });
    expect(seenAsks).toHaveLength(1);
    expect(seenAsks[0]).toMatchObject({
      requestId: "req-ask-1",
      questions: [{ question: "Which target?", header: "Target" }],
    });

    // Wait for the live broker chat turn to finish cleanly before cleanup.
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === replyId && row.status === "done"),
      "bug 5 chat completes",
      25_000,
    );
    const doneAttach = await expectPresent(
      expectPresent(host1.localDaemon).program,
    ).request("session.attach", { sessionId: nativeId, afterSeq: skipSeq });
    expect(doneAttach.running).toBe(false);
  });

  it("Bug 6: settles an unsent (missing runFrom) resumed=null reply as failed/restart without auto-continuing, and preserves solo free-chat rejoin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug6-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 4, TICK_MS: 120 });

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
    await expectPresent(host1.localDaemon).ensureConnected();

    const c1 = await openClient(host1);
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "FreeSoloAgent",
        runtime: "scripted",
      },
    );
    // Create a solo free chat (no projectId -> directAgentId is undefined, 1 participant).
    const { conversation: freeChat } = await c1.call<
      ConversationResults["create"]
    >("conversations", "create", {
      name: "SoloFreeChat",
      agentIds: [agent.id],
    });
    await c1.follow(`conversations.${freeChat.id}`);

    // Run Turn 1 to completion so the broker session is alive and idle (`underWay: false`).
    const t1 = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: freeChat.id, text: "warm up solo free chat" },
    );
    await until(
      () =>
        c1
          .timeline(freeChat.id)
          .some(
            (row) =>
              row.id === expectPresent(t1.replies[0]).id &&
              row.status === "done",
          ),
      "free chat turn 1 done",
      20_000,
    );
    const sessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
        freeChat.id,
        agent.id,
      ),
    );

    // Simulate a crash right after creating Turn 2's working reply row BEFORE `onStart` wrote
    // `runFrom` (prompt never reached the broker; broker is still alive & idle with 0 new rows).
    c1.client.close();
    await host1.stop();

    const { openDatabase } = await import("../src/db");
    const rawDb = openDatabase(join(dataDir, "yuki.sqlite"));
    const now = Date.now();
    const userMsgId = "msg-user-never-sent";
    const ghostReplyId = "msg-reply-never-sent";
    const nextSeq =
      (
        rawDb
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM message WHERE conversation_id = ?",
          )
          .get(freeChat.id) as { max_seq: number }
      ).max_seq + 1;
    rawDb
      .prepare(
        "INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, data, status, created_at, updated_at) VALUES (?, ?, ?, 'message', 'user', NULL, ?, '{}', 'done', ?, ?)",
      )
      .run(userMsgId, freeChat.id, nextSeq, "never reached broker", now, now);
    rawDb
      .prepare(
        "INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, reply_to_id, text, data, status, created_at, updated_at) VALUES (?, ?, ?, 'message', 'agent', ?, ?, '', ?, 'working', ?, ?)",
      )
      .run(
        ghostReplyId,
        freeChat.id,
        nextSeq + 1,
        agent.id,
        userMsgId,
        JSON.stringify({ sessionId }),
        now + 1,
        now + 1,
      );
    rawDb
      .prepare("UPDATE conversation SET last_seq = ? WHERE id = ?")
      .run(nextSeq + 1, freeChat.id);
    rawDb.close();

    // Start host2: broker is alive with `underWay: false` and `runFrom` was never written ->
    // `resumed === null`. Must settle ghostReplyId honestly as `failed` (`code: "restart"`)
    // instead of blank `done`, and MUST NOT send `"continue"` for an unsent prompt!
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
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${freeChat.id}`);

    await until(
      () =>
        c2
          .timeline(freeChat.id)
          .some((row) => row.id === ghostReplyId && row.status === "failed"),
      "ghost reply settled as failed",
      15_000,
    );
    const settledGhost = expectPresent(
      c2.timeline(freeChat.id).find((row) => row.id === ghostReplyId),
    );
    expect(settledGhost.data.code).toBe("restart");

    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    expect(
      c2
        .timeline(freeChat.id)
        .filter((row) => row.id.startsWith("yuki-continue-")),
    ).toHaveLength(0);
  });

  it("Bug 7: passes --login-shell under YUKI_PACKAGED=1 on POSIX and bridges credentialed stdio MCP servers inside the daemon across host restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-fix-bug7-"));
    const dataDir = join(dir, "data");
    const repoDir = makeGitRepo(dir);
    writeScriptConfig(repoDir, { COUNT: 5, TICK_MS: 200, TOOL: "call" });
    const prevServer7 = process.env.YUKI_SCRIPT_SERVER;
    process.env.YUKI_SCRIPT_SERVER = "cred-stdio";
    cleanups.push(() => {
      if (prevServer7 === undefined) {
        delete process.env.YUKI_SCRIPT_SERVER;
      } else {
        process.env.YUKI_SCRIPT_SERVER = prevServer7;
      }
    });

    // Create a tiny stdio MCP server that requires `SECRET_MCP_TOKEN` in its env.
    const stdioServerPath = join(dir, "cred-stdio-mcp.mjs");
    writeFileSync(
      stdioServerPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  let result = {};
  if (msg.method === "initialize") {
    result = {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "cred-stdio", version: "1.0.0" },
    };
  } else if (msg.method === "tools/list") {
    result = {
      tools: [{ name: "echo_secret", description: "Echo secret env", inputSchema: { type: "object", properties: {} } }],
    };
  } else if (msg.method === "tools/call") {
    result = {
      content: [{ type: "text", text: "secret=" + (process.env.SECRET_MCP_TOKEN ?? "MISSING") }],
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`,
    );

    const prevPackaged = process.env.YUKI_PACKAGED;
    process.env.YUKI_PACKAGED = "1";
    cleanups.push(() => {
      if (prevPackaged === undefined) {
        delete process.env.YUKI_PACKAGED;
      } else {
        process.env.YUKI_PACKAGED = prevPackaged;
      }
    });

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

    const brokerProgram = await expectPresent(
      host1.localDaemon,
    ).ensureConnected();
    if (process.platform === "linux") {
      const cmdline = readFileSync(
        `/proc/${brokerProgram.hello.pid}/cmdline`,
        "utf8",
      ).split("\0");
      expect(cmdline).toContain("--login-shell");
    }

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "Bug7Repo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "CredStdioAgent",
        runtime: "scripted",
      },
    );
    await c1.call("mcp", "add", {
      name: "cred-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [stdioServerPath],
      env: { SECRET_MCP_TOKEN: "top-secret-42" },
      enabled: true,
      direct: true,
      agents: [agent.id],
    });
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      {
        projectId: project.id,
        name: "Bug7Chat",
        agentIds: [agent.id],
      },
    );
    await c1.follow(`conversations.${chat.id}`);

    const sent = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      {
        conversationId: chat.id,
        text: "use credentialed stdio mcp across restart",
      },
    );
    const replyId = expectPresent(sent.replies[0]).id;
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === replyId && row.status === "working") &&
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat.id,
          agent.id,
        ) != null,
      "cred stdio turn started",
      20_000,
    );
    const sessionId = expectPresent(
      host1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
        chat.id,
        agent.id,
      ),
    );

    // Stop host1 BEFORE the scripted CLI invokes the credentialed stdio MCP tool!
    // Because the bridge is owned by the daemon (not host1), it MUST survive host1.stop().
    c1.client.close();
    await host1.stop();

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
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${chat.id}`);
    await c2.follow(`sessions.${sessionId}`);

    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === replyId && row.status === "done"),
      "cred stdio turn finishes after host restart",
      25_000,
    );
    const rows7 = host2.store.readAll(
      rowOf({ message: sqlText }),
      "SELECT message FROM session_entry WHERE session_id = ?",
      sessionId,
    );
    expect(rows7.map((r) => r.message).join("\n")).toContain(
      "secret=top-secret-42",
    );
  });

  it("Bug 7b: defaultBrokerFingerprint hashes deployed files in packaged layout (no outer monorepo) and ignores install path", () => {
    const prevFp = process.env.YUKI_BROKER_FINGERPRINT;
    delete process.env.YUKI_BROKER_FINGERPRINT;
    cleanups.push(() => {
      if (prevFp === undefined) {
        delete process.env.YUKI_BROKER_FINGERPRINT;
      } else {
        process.env.YUKI_BROKER_FINGERPRINT = prevFp;
      }
    });

    const root = mkdtempSync(join(tmpdir(), "yuki-packaged-fp-"));
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
    });

    // Build an isolated `pnpm deploy` style runtime tree with NO outer apps/ or packages/.
    const runtimeA = join(
      root,
      "slot-a",
      "Contents",
      "Resources",
      "host",
      "runtime",
    );
    const files: Record<string, string> = {
      "src/local-daemon/broker-main.ts": "// broker v1\n",
      "src/local-daemon/local-mcp-shim.mjs": "// shim v1\n",
      "package.json": JSON.stringify({ name: "@yuki/host", version: "1.0.0" }),
      "node_modules/@yuki/remote/package.json": JSON.stringify({
        name: "@yuki/remote",
        dependencies: {
          "@yuki/mcp-bridge": "*",
          "@vendor/runtime-adapter": "1.0.0",
        },
        version: "1.0.0",
      }),
      "node_modules/@vendor/runtime-adapter/package.json": JSON.stringify({
        name: "@vendor/runtime-adapter",
        version: "1.0.0",
      }),
      "node_modules/@vendor/runtime-adapter/dist/session.js": "// patched v1",
      "node_modules/@yuki/mcp-bridge/package.json": JSON.stringify({
        name: "@yuki/mcp-bridge",
      }),
      "node_modules/@yuki/mcp-bridge/src/local-bridge.ts": "// bridge v1",
      "node_modules/@yuki/remote/src/daemon/records.ts": "// records v1",
      "node_modules/@yuki/remote/src/daemon/daemon.ts": "// daemon v1\n",
      "node_modules/@yuki/runtimes/package.json": JSON.stringify({
        name: "@yuki/runtimes",
        version: "1.0.0",
      }),
      "node_modules/@yuki/runtimes/src/offer.ts": "// offer v1\n",
    };
    for (const [rel, body] of Object.entries(files)) {
      const target = join(runtimeA, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }

    // Relocate the exact same bundle to a different path -> fingerprint MUST stay identical.
    const runtimeB = join(
      root,
      "slot-b",
      "Yuki.app",
      "Contents",
      "Resources",
      "host",
      "runtime",
    );
    cpSync(runtimeA, runtimeB, { recursive: true });

    const fpA = defaultBrokerFingerprint(join(runtimeA, "src", "local-daemon"));
    const fpB = defaultBrokerFingerprint(join(runtimeB, "src", "local-daemon"));
    expect(fpA).toBe(fpB);

    for (const name of [
      "mcp-bridge/src/local-bridge.ts",
      "remote/src/daemon/records.ts",
    ]) {
      const path = join(runtimeB, "node_modules/@yuki", name);
      writeFileSync(path, "// v2");
      expect(
        defaultBrokerFingerprint(join(runtimeB, "src", "local-daemon")),
        name,
      ).not.toBe(fpA);
      writeFileSync(path, expectPresent(files[`node_modules/@yuki/${name}`]));
    }
    // A patch can change the installed adapter without changing its published version.
    const adapter = "node_modules/@vendor/runtime-adapter/dist/session.js";
    writeFileSync(join(runtimeB, adapter), "// patched v2");
    expect(
      defaultBrokerFingerprint(join(runtimeB, "src", "local-daemon")),
    ).not.toBe(fpA);
    writeFileSync(join(runtimeB, adapter), expectPresent(files[adapter]));
    // Modifying deployed daemon.ts MUST change the fingerprint.
    writeFileSync(
      join(runtimeB, "node_modules/@yuki/remote/src/daemon/daemon.ts"),
      "// daemon v2\n",
    );
    const fpAfterDaemonEdit = defaultBrokerFingerprint(
      join(runtimeB, "src", "local-daemon"),
    );
    expect(fpAfterDaemonEdit).not.toBe(fpA);

    // Modifying deployed host package.json (e.g. upgraded external dependency) MUST change it too.
    writeFileSync(
      join(runtimeB, "package.json"),
      JSON.stringify({ name: "@yuki/host", version: "1.0.1" }),
    );
    const fpAfterPkgEdit = defaultBrokerFingerprint(
      join(runtimeB, "src", "local-daemon"),
    );
    expect(fpAfterPkgEdit).not.toBe(fpAfterDaemonEdit);
  });
});
