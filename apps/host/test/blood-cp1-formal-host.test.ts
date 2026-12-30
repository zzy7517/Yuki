/*
 * Formal Host (`startHost`) End-to-End Acceptance Suite for Wave 2 CP1:
 * Uses the REAL production `startHost()` constructor and user-reachable Pipe RPCs
 * (`projects.add`, `agents.create`, `conversations.create/send/answerAsk/stop`, `tasks.create`)
 * WITHOUT injecting any test-only driver selection into `Host`.
 *
 * Proves that Chat (including lazy `prepare(live)` prompt generation, interactive approval,
 * denial, and mid-turn cancel) AND Tasks route through the SAME compiled Blood `yuki-server broker`
 * + `SessionEngine` + `SessionStore.applyCommitBatch` pipeline while legacy TS
 * `Live` / `Fold` / `SessionStore.append` / `Sessions.open` are HARD-DISABLED.
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  RuntimeProfileResults,
  TaskResults,
  TimelineSection,
} from "@yuki/client-contracts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import { Live } from "../src/sessions";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { connect, section, until } from "./client";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function forbidLegacy(): never {
  throw new Error(
    "LEGACY TS FOLD / LIVE / OPEN INVOKED DURING FORMAL BLOOD HOST RUN",
  );
}

function requirePresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function readAskRequestId(row: MessageView): string | undefined {
  const raw: unknown = row.data.ask;
  if (typeof raw !== "object" || raw === null || !("requestId" in raw)) {
    return undefined;
  }
  const reqId: unknown = Reflect.get(raw, "requestId");
  return typeof reqId === "string" ? reqId : undefined;
}

async function followTarget(
  client: ReturnType<typeof connect>,
  target: string,
): Promise<void> {
  client.wire.subscribe(target);
  await until(
    () => (client.state().targets[target]?.version ?? 0) > 0,
    `${target} to be followed`,
  );
}

async function openPipeClient(
  port: number,
  token: string | undefined,
): Promise<ReturnType<typeof connect>> {
  const client = connect(
    `ws://127.0.0.1:${String(port)}/ws`,
    token === undefined ? {} : { authorization: `Bearer ${token}` },
  );
  await client.greeted;
  return client;
}

describe.skipIf(process.platform === "win32")(
  "Wave 2 CP1: Formal Host (startHost) Chat & Task Blood Cutover E2E",
  () => {
    const cleanups: (() => Promise<void> | void)[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const fn of cleanups.splice(0).toReversed()) {
        await fn();
      }
    }, 60_000);

    bloodTest(
      "Blood ACP task opens with its model override, posts to Swarm and reports through its private MCP bridge",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "yuki-acp-task-"));
        const cwd = join(dir, "project");
        mkdirSync(cwd);
        cleanups.push(() => {
          vi.unstubAllEnvs();
          rmSync(dir, { recursive: true, force: true });
        });
        const cli = join(import.meta.dirname, "fixtures/blood-codex.mjs");
        const bin = join(dir, "codex");
        writeFileSync(
          bin,
          `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`,
          { mode: 0o755 },
        );
        vi.stubEnv("HOME", dir);
        vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
        vi.stubEnv("CODEX_PATH", bin);
        const host = await startHost({
          dataDir: join(dir, "data"),
          port: 0,
          timer: false,
          taskRuns: true,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            runtimeAdapters: {
              mode: "acp",
              overrides: {
                codex: { command: process.execPath, args: [cli, "--acp"] },
              },
            },
            root: join(dir, "broker"),
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true);
          await host.stop();
        });
        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Executor", runtime: "codex", model: "codex:base" },
        );
        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: cwd, name: "ACP" },
        );
        const { tasks } = await client.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            status: "backlog",
            tasks: [
              {
                title: "BLOOD_TASK_MCP",
                assignee: agent.id,
                modelOverride: "codex:first",
              },
            ],
          },
        );
        const task = requirePresent(tasks[0], "task");
        await client.call("tasks", "enableSwarm", { taskId: task.id });
        await client.call("tasks", "update", {
          taskId: task.id,
          status: "todo",
        });
        const run = () =>
          host.store.get(
            "SELECT status, error, session_id, reported FROM task_run WHERE task_id = ?",
            task.id,
          );
        await until(
          () =>
            ["completed", "failed", "interrupted"].includes(
              String(run()?.status),
            ),
          "Blood task settled",
        );
        const sessions = host.product.sessions;
        const sessionId = String(run()?.session_id);
        const record = requirePresent(sessions.get(sessionId), "task session");
        const opens = (): unknown[] =>
          readFileSync(join(record.cwd, "opens.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line): unknown => JSON.parse(line));
        expect.soft(opens()).toMatchObject([{ params: { model: "first" } }]);
        expect
          .soft(record)
          .toMatchObject({ model: "first", modelOverride: "codex:first" });
        expect(run()).toMatchObject({ status: "completed", reported: 1 });
        const conversationId = requirePresent(
          task.executionConversationId,
          "task conversation",
        );
        const snapshot = host.product.swarms.snapshot({ conversationId });
        expect(
          "posts" in snapshot &&
            snapshot.posts.some((post) => post.text === "Verified task bridge"),
        ).toBe(true);
        expect(host.product.tasks.board.detail(task.id)?.status).toBe(
          "in_review",
        );
        const program = requirePresent(sessions.blood.program, "broker");
        sessions.blood.detachProgram();
        sessions.blood.attachProgram(program);
        await sessions.blood.reattach(record);
        const rejoined = await sessions.run(
          record,
          { ...agent, modelOverride: "codex:first" },
          "BLOOD_TASK_REBIND",
          "verify tools",
        );
        expect(rejoined.end.status).toBe("completed");
        const endpoint = readFileSync(join(record.cwd, "rejoined.txt"), "utf8");
        expect(existsSync(endpoint)).toBe(true);
        expect(opens()).toHaveLength(1);
        await sessions.blood.dispose(record);
        expect(existsSync(endpoint)).toBe(false);
      },
      40_000,
    );

    bloodTest(
      "Blood starts real ACP Codex in the selected profile and enforces Leader and restrictFork",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "yuki-f6-"));
        const dataDir = join(dir, "data");
        const cwd = join(dir, "project");
        mkdirSync(cwd);
        cleanups.push(() => {
          vi.unstubAllEnvs();
          rmSync(dir, { recursive: true, force: true });
        });
        const acpCodexScript = join(dir, "acp-codex-profile.mjs");
        writeFileSync(
          acpCodexScript,
          `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const sessionId = "acp-codex-" + crypto.randomUUID();
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === "session/new") {
    appendFileSync(
      "opens.jsonl",
      JSON.stringify({
        home: process.env.CODEX_HOME ?? null,
        scrubbed: process.env.OPENAI_API_KEY === undefined,
        leaderMarker: process.env.YUKI_LEADER ?? null,
        sandbox: process.env.YUKI_CODEX_SANDBOX ?? null,
        params,
      }) + "\\n",
    );
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    const text = (params?.prompt ?? []).map((p) => p?.text ?? "").join("\\n");
    const reply = text.includes("你好") ? "你好，Leader" : "ok:" + text;
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
`,
          { mode: 0o755 },
        );
        const codexBin = join(dir, "codex");
        writeFileSync(codexBin, "#!/bin/sh\necho 'codex-cli 0.179.0'\n", {
          mode: 0o755,
        });
        vi.stubEnv("HOME", dir);
        vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
        vi.stubEnv("OPENAI_API_KEY", "fixture-key");
        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            runtimeAdapters: {
              mode: "acp",
              leaderEnforcement: "verified",
              probeVersion: false,
              env: { PATH: `${dir}:${process.env.PATH ?? ""}` },
              overrides: {
                codex: { command: process.execPath, args: [acpCodexScript] },
              },
            },
            root: join(dir, "broker"),
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true);
          await host.stop();
        });
        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });
        const profile = async (label: string): Promise<string> => {
          const created = await client.call<RuntimeProfileResults["create"]>(
            "runtimeProfiles",
            "create",
            { label, runtime: "codex" },
          );
          return created.profile.id;
        };
        const a = await profile("First");
        const b = await profile("Second");
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Profile", runtime: "codex", profileId: a },
        );
        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: cwd, name: "Profiles" },
        );
        const { conversation } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "Profiles",
          agentIds: [agent.id],
        });
        const sessions = host.product.sessions;
        vi.spyOn(sessions, "open").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);
        const first = agent;
        const record = sessions.ensure(first, conversation.id, cwd);
        const opened = await sessions.ensureBloodSession(record, first);
        expect(opened?.nativeId).toBeTruthy();
        expect(await sessions.imageSupport("codex", null, record.id)).toBe(
          false,
        );
        const images = [{ path: join(cwd, "unread.png") }];
        await expect(
          sessions.run(record, first, "image", "image", { images }),
        ).rejects.toThrow(/image input/u);
        await expect(
          sessions.run(
            record,
            first,
            async () => ({ prompt: "image", images }),
            "image",
          ),
        ).rejects.toThrow(/image input/u);
        const one = await sessions.run(
          record,
          first,
          async (live) => {
            expect(live.takesImages).toBe(false);
            return { prompt: "first", images: [] };
          },
          "first",
        );
        expect(one.end.status).toBe("completed");
        const { agent: second } = await client.call<AgentResults["update"]>(
          "agents",
          "update",
          { agentId: agent.id, profileId: b },
        );
        const two = await sessions.run(one.record, second, "second", "second");
        expect(two.end.status).toBe("completed");
        expect(two.record.nativeId).not.toBe(one.record.nativeId);
        const restricted = await sessions.run(
          two.record,
          second,
          "read",
          "read",
          { restrictFork: true },
        );
        expect(restricted.end.status).toBe("completed");
        const home = (id: string): string =>
          join(dataDir, "agent-profiles", "codex", id, "home");
        const opens = readFileSync(join(cwd, "opens.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line));
        expect(opens).toMatchObject([
          {
            home: home(a),
            scrubbed: true,
            leaderMarker: null,
            sandbox: null,
          },
          {
            home: home(b),
            scrubbed: true,
            leaderMarker: null,
            sandbox: null,
          },
          {
            home: home(b),
            scrubbed: true,
            leaderMarker: "1",
            sandbox: "read-only",
          },
        ]);
        // Simulate a stale persisted account binding against the running broker.
        const setProfile = (id: string): void => {
          host.store.run(
            "UPDATE session SET context_sources_json = json_set(context_sources_json, '$.launch.profileId', ?) WHERE id = ?",
            id,
            record.id,
          );
        };
        setProfile(a);
        await expect(
          sessions.blood.reattach(restricted.record),
        ).rejects.toThrow(/identity mismatch/u);
        setProfile(b);
        const { attached } = await sessions.blood.reattach(restricted.record);
        expect(attached).toMatchObject({ profileId: b, restricted: true });
        await sessions.blood.dispose(restricted.record);

        // Global Leader runs through Blood ACP retaining its profile and restricted flag.
        await client.call<AgentResults["update"]>("agents", "update", {
          agentId: agent.id,
          model: "codex:gpt-5.6-luna",
          thinkingLevel: "high",
        });
        const { globalLeader } = await client.call<
          ConversationResults["ensureGlobalLeader"]
        >("conversations", "ensureGlobalLeader", { agentId: agent.id });
        const conversationId = globalLeader.conversationId;
        const target = `conversations.${conversationId}`;
        await followTarget(client, target);
        const sent = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId, text: "你好" },
        );
        const replyId = requirePresent(sent.replies[0], "Leader reply").id;
        await vi.waitFor(
          () => {
            const reply = section<TimelineSection>(
              client,
              target,
              "timeline",
            )?.messages.find((row) => row.id === replyId);
            expect(reply).toMatchObject({
              status: "done",
              text: "你好，Leader",
            });
          },
          { timeout: 10_000 },
        );
        expect(sessions.blood.drivers.list()).toContainEqual(
          expect.objectContaining({
            conversationId,
            profileId: b,
            restricted: true,
          }),
        );
        await sessions.clearConversation(conversationId);
      },
      40_000,
    );

    bloodTest(
      "auto routes Codex Leader through the restricted CLI and checks the actual sandbox",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "yuki-f6-"));
        const dataDir = join(dir, "data");
        const cwd = join(dir, "project");
        mkdirSync(cwd);
        cleanups.push(() => {
          vi.unstubAllEnvs();
          rmSync(dir, { recursive: true, force: true });
        });
        const cli = join(import.meta.dirname, "fixtures/blood-codex.mjs");
        const bin = join(dir, "codex");
        writeFileSync(
          bin,
          `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`,
          { mode: 0o755 },
        );
        vi.stubEnv("HOME", dir);
        vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
        vi.stubEnv("CODEX_PATH", bin);
        vi.stubEnv("OPENAI_API_KEY", "fixture-key");
        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            runtimeAdapters: {
              mode: "auto",
              env: {
                PATH: dir,
                OPENAI_API_KEY: "fixture-key",
                PYTHONPATH: "invalid",
                NODE_PATH: "invalid",
              },
            },
            root: join(dir, "broker"),
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true);
          await host.stop();
        });
        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });
        const profile = async (label: string): Promise<string> => {
          const created = await client.call<RuntimeProfileResults["create"]>(
            "runtimeProfiles",
            "create",
            { label, runtime: "codex" },
          );
          return created.profile.id;
        };
        const a = await profile("First");
        const b = await profile("Second");
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Profile", runtime: "codex", profileId: a },
        );
        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: cwd, name: "Profiles" },
        );
        const { conversation } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "Profiles",
          agentIds: [agent.id],
        });
        const sessions = host.product.sessions;
        vi.spyOn(sessions, "open").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);
        const record = sessions.ensure(agent, conversation.id, cwd);
        const { agent: second } = await client.call<AgentResults["update"]>(
          "agents",
          "update",
          { agentId: agent.id, profileId: b },
        );
        const restricted = await sessions.run(record, second, "read", "read", {
          restrictFork: true,
        });
        expect(restricted.end.status).toBe("completed");
        const home = (id: string): string =>
          join(dataDir, "agent-profiles", "codex", id, "home");
        const opens = readFileSync(join(cwd, "opens.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line));
        expect(opens).toMatchObject([
          {
            method: "thread/start",
            home: home(b),
            scrubbed: true,
            params: {
              approvalPolicy: "never",
              config: { mcp_servers: { writer: { enabled: false } } },
            },
          },
        ]);
        expect(opens[0]).toHaveProperty(
          "args",
          expect.arrayContaining([
            'sandbox_mode="read-only"',
            "shell_tool",
            "multi_agent",
          ]),
        );
        // Simulate a stale persisted account binding against the running broker.
        const setProfile = (id: string): void => {
          host.store.run(
            "UPDATE session SET context_sources_json = json_set(context_sources_json, '$.launch.profileId', ?) WHERE id = ?",
            id,
            record.id,
          );
        };
        setProfile(a);
        await expect(
          sessions.blood.reattach(restricted.record),
        ).rejects.toThrow(/identity mismatch/u);
        setProfile(b);
        const { attached } = await sessions.blood.reattach(restricted.record);
        expect(attached).toMatchObject({ profileId: b, restricted: true });
        await sessions.blood.dispose(restricted.record);
        // An installed but unattested adapter cannot replace Codex's verified
        // read-only path. A Leader must retain its profile and private tools.
        await client.call<AgentResults["update"]>("agents", "update", {
          agentId: agent.id,
          model: "codex:gpt-5.6-luna",
          thinkingLevel: "high",
        });
        const { globalLeader } = await client.call<
          ConversationResults["ensureGlobalLeader"]
        >("conversations", "ensureGlobalLeader", { agentId: agent.id });
        const conversationId = globalLeader.conversationId;
        const target = `conversations.${conversationId}`;
        await followTarget(client, target);
        for (const installed of [false, true]) {
          if (installed) {
            writeFileSync(
              join(dir, "acp-extension-codex"),
              "#!/bin/sh\nexit 1\n",
              { mode: 0o755 },
            );
          }
          const sent = await client.call<ConversationResults["send"]>(
            "conversations",
            "send",
            { conversationId, text: "你好" },
          );
          const replyId = requirePresent(sent.replies[0], "Leader reply").id;
          await vi.waitFor(
            () => {
              const reply = section<TimelineSection>(
                client,
                target,
                "timeline",
              )?.messages.find((row) => row.id === replyId);
              expect(reply).toMatchObject({
                status: "done",
                text: "你好，Leader",
              });
            },
            { timeout: 10_000 },
          );
          expect(sessions.blood.drivers.list()).toContainEqual(
            expect.objectContaining({
              conversationId,
              profileId: b,
              restricted: true,
            }),
          );
          await sessions.clearConversation(conversationId);
        }
        writeFileSync(join(cwd, "unsafe"), "");
        const leader = sessions.ensure(
          second,
          globalLeader.conversationId,
          cwd,
        );
        await expect(
          sessions.run(leader, second, "blocked", "blocked"),
        ).rejects.toThrow(/Leader read-only sandbox/u);
      },
      40_000,
    );

    async function receiptChat() {
      const dir = mkdtempSync(join(tmpdir(), "acp-receipts-"));
      const cwd = join(dir, "project");
      mkdirSync(cwd);
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      const host = await startHost({
        dataDir: join(dir, "data"),
        port: 0,
        timer: false,
        localDaemon: {
          backend: "blood",
          bloodServerBin,
          loginShell: false,
          root: join(dir, "broker"),
          acpCommand: process.execPath,
          acpArgs: [
            join(import.meta.dirname, "fixtures/acp-extensions/agent.mjs"),
            "--receipts",
          ],
        },
      });
      cleanups.push(async () => {
        await host.localDaemon?.stopBroker(true);
        await host.stop();
      });
      const client = await openPipeClient(host.port, host.token);
      cleanups.push(() => {
        client.close();
      });
      const { project } = await client.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: cwd, name: "Receipts" },
      );
      const { agent } = await client.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Peer", runtime: "acp" },
      );
      const { conversation } = await client.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: project.id,
          name: "Chat",
          agentIds: [agent.id],
        },
      );
      const conversationId = conversation.id;
      const target = `conversations.${conversationId}`;
      await followTarget(client, target);
      const sessions = host.product.sessions;
      const record = sessions.ensure(agent, conversationId, cwd);
      await sessions.ensureBloodSession(record, agent);
      const timeline = (): MessageView[] =>
        section<TimelineSection>(client, target, "timeline")?.messages ?? [];
      const send = async (text: string) =>
        client.call<ConversationResults["send"]>("conversations", "send", {
          conversationId,
          text,
        });
      const start = async (): Promise<void> => {
        const first = await send("wait");
        const id = requirePresent(first.replies[0]?.id, "reply");
        await until(
          () =>
            sessions.blood.isRunning(record.id) &&
            timeline().some((row) => row.id === id && row.status === "working"),
          "agent ready for steering",
        );
      };
      const stop = async (taskId: string) =>
        client.call<{ stopped: boolean }>("sessions", "stopTask", {
          session: record.id,
          taskId,
        });
      return { sessions, record, agent, timeline, send, start, stop };
    }

    bloodTest(
      "ACP refuses a steer and chat delivers it once in a new turn",
      async () => {
        const { start, send, timeline } = await receiptChat();
        await start();
        const follow = await send("rejected-follow-up");
        expect(follow.joined).toEqual([]);
        expect(follow.message.data.joinedReplies).toBeUndefined();
        await until(
          () =>
            timeline().some(
              (row) => row.text === "retried" && row.status === "done",
            ),
          "queued reply",
        );
        expect(
          timeline().filter((row) => row.replyToId === follow.message.id),
        ).toHaveLength(1);
      },
    );

    bloodTest(
      "ACP never retries a steer injected without confirmation",
      async () => {
        const { start, send, timeline } = await receiptChat();
        await start();
        const unknown = await send("uncertain-follow-up");
        expect(unknown.joined).toEqual([]);
        await until(
          () => timeline().some((row) => row.data.code === "delivery_unknown"),
          "delivery unknown",
        );
        expect(
          timeline().filter((row) => row.replyToId === unknown.message.id),
        ).toHaveLength(1);
      },
    );

    bloodTest(
      "ACP ignores an idle pause reply after a newer goal snapshot",
      async () => {
        const { start, sessions, record, send, agent } = await receiptChat();
        const blood = sessions.blood;
        expect(await blood.controls.goalCommand(record, "pause")).toMatchObject(
          {
            controlText: "Goal change requested.",
          },
        );
        await start();
        const joined = await send("accepted-follow-up");
        expect(joined.joined).toEqual([agent.id]);
        expect(await blood.controls.readGoal(record)).toMatchObject({
          objective: "work",
          status: "active",
        });
        expect(blood.controls.goalOf(record.id)).toMatchObject({
          objective: "work",
          status: "active",
        });
      },
    );

    bloodTest(
      "ACP stopTask confirms cancellation by request and fails on disconnect",
      async () => {
        const { start, stop } = await receiptChat();
        await start();
        const results = await Promise.all([stop("refused"), stop("ok")]);
        expect(results).toEqual([{ stopped: false }, { stopped: true }]);
        expect(await stop("disconnect")).toEqual({ stopped: false });
      },
    );

    bloodTest(
      "ACP stopTask fails on an unanswered cancellation",
      async () => {
        const { stop } = await receiptChat();
        expect(await stop("silent")).toEqual({ stopped: false });
      },
      25_000,
    );

    bloodTest(
      "formal startHost drives Chat (lazy prepare, approval, denial, cancel) + Task + Host restart reconnect through Blood yuki-server with legacy TS Fold/Live/open hard-disabled",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tmpdir(), "yuki-cp1-formal-host-"));
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        // HARD-DISABLE legacy TS Fold / Live / SessionStore.append BEFORE booting Host!
        vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
        vi.spyOn(Fold.prototype, "user").mockImplementation(forbidLegacy);
        vi.spyOn(Fold.prototype, "end").mockImplementation(forbidLegacy);
        vi.spyOn(Fold.prototype, "peekRows").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);
        vi.spyOn(SessionStore.prototype, "append").mockImplementation(
          forbidLegacy,
        );

        const daemonOpts = {
          backend: "blood" as const,
          bloodServerBin,
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--unique-session"],
          root: join(dir, "brokers"),
          fingerprint: "fp-formal-cp1",
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 5000, requestMs: 10_000 },
        };

        async function boot() {
          const host = await startHost({
            dataDir,
            port: 0,
            timer: false,
            taskRuns: true,
            localDaemon: daemonOpts,
          });
          cleanups.push(async () => {
            await host.localDaemon?.stopBroker(true).catch(() => undefined);
            await host.stop().catch(() => undefined);
          });
          // Hard-disable legacy TS `Sessions.open()` on the formal Host instance too!
          vi.spyOn(host.product.sessions, "open").mockImplementation(
            forbidLegacy,
          );

          const client = await openPipeClient(host.port, host.token);
          cleanups.push(() => {
            client.close();
          });

          return { host, client };
        }

        const { host: originalHost, client: originalClient } = await boot();
        // 1. User-reachable project & agent creation through formal Host Pipe RPC.
        const { project } = await originalClient.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "FormalCP1" },
        );
        const { agent } = await originalClient.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "BloodAcpAgent", runtime: "acp" },
        );

        // 2. Formal Chat: create direct conversation -> send message -> lazy prepare(live) ->
        //    interactive approval via `conversations.answerAsk` (allow_once -> writes 1 file).
        const { conversation: chat } = await originalClient.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "FormalChat",
          agentIds: [agent.id],
        });
        await followTarget(originalClient, `conversations.${chat.id}`);
        const timelineOf = (
          client: ReturnType<typeof connect>,
        ): MessageView[] =>
          section<TimelineSection>(
            client,
            `conversations.${chat.id}`,
            "timeline",
          )?.messages ?? [];

        const sentApprove = await originalClient.call<
          ConversationResults["send"]
        >("conversations", "send", {
          conversationId: chat.id,
          text: "create-file:formal-approved.txt",
        });
        const approveReplyId = requirePresent(
          sentApprove.replies[0]?.id,
          "approve reply id",
        );

        // Wait for interactive approval card to appear in the Chat timeline (`waiting_for_input`).
        await until(
          () =>
            timelineOf(originalClient).some(
              (m) =>
                m.id === approveReplyId &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "chat approval card appeared",
          15_000,
        );
        const waitingApproveRow = requirePresent(
          timelineOf(originalClient).find((m) => m.id === approveReplyId),
          "waiting approve row",
        );
        const approveReqId = requirePresent(
          readAskRequestId(waitingApproveRow),
          "approve request id",
        );

        // Shut down only the Host. The original request must survive on the broker.
        const originalPid = originalHost.localDaemon?.program?.hello.pid;
        originalClient.close();
        await originalHost.stop();
        const { host: approvalHost, client: approvalClient } = await boot();
        expect(approvalHost.localDaemon?.program?.hello.pid).toBe(originalPid);
        await followTarget(approvalClient, `conversations.${chat.id}`);
        await until(
          () =>
            timelineOf(approvalClient).some(
              (row) =>
                row.id === approveReplyId &&
                row.status === "waiting_for_input" &&
                readAskRequestId(row) === approveReqId,
            ),
          "original approval restored on Host restart",
        );
        // Answer via real user-reachable `conversations.answerAsk` RPC!
        const ansApprove = await approvalClient.call<{ answered: boolean }>(
          "conversations",
          "answerAsk",
          {
            conversationId: chat.id,
            messageId: approveReplyId,
            requestId: approveReqId,
            answer: {
              kind: "answered",
              answers: { decision: { selected: ["allow_once"] } },
            },
          },
        );
        expect(ansApprove.answered).toBe(true);
        await until(
          () =>
            timelineOf(approvalClient).some(
              (m) => m.id === approveReplyId && m.status === "done",
            ),
          "chat approve reply done",
          15_000,
        );
        expect(existsSync(join(projectDir, "formal-approved.txt"))).toBe(true);
        expect(
          readFileSync(join(projectDir, "formal-approved.txt"), "utf8"),
        ).toContain("approved:formal-approved.txt");

        // Record actual Blood Broker PID and connGen from formal Host!
        const brokerPid = requirePresent(
          approvalHost.localDaemon?.program?.hello.pid,
          "blood broker pid",
        );
        const connGen1 = approvalHost.product.sessions.blood.connGen;
        expect(brokerPid).toBeGreaterThan(0);
        expect(connGen1).toBeGreaterThanOrEqual(1);

        // 3. Formal Chat Denial: `conversations.answerAsk` with declined -> writes 0 files!
        const sentDeny = await approvalClient.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "create-file:formal-denied.txt" },
        );
        const denyReplyId = requirePresent(
          sentDeny.replies[0]?.id,
          "deny reply id",
        );
        await until(
          () =>
            timelineOf(approvalClient).some(
              (m) =>
                m.id === denyReplyId &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "chat deny approval card appeared",
          15_000,
        );
        const waitingDenyRow = requirePresent(
          timelineOf(approvalClient).find((m) => m.id === denyReplyId),
          "waiting deny row",
        );
        const denyReqId = requirePresent(
          readAskRequestId(waitingDenyRow),
          "deny request id",
        );
        const ansDeny = await approvalClient.call<{ answered: boolean }>(
          "conversations",
          "answerAsk",
          {
            conversationId: chat.id,
            messageId: denyReplyId,
            requestId: denyReqId,
            answer: { kind: "declined" },
          },
        );
        expect(ansDeny.answered).toBe(true);
        await until(
          () =>
            timelineOf(approvalClient).some(
              (m) => m.id === denyReplyId && m.status === "done",
            ),
          "chat deny reply done",
          15_000,
        );
        expect(existsSync(join(projectDir, "formal-denied.txt"))).toBe(false);

        const form = await approvalClient.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "ask-for-selection" },
        );
        const formId = requirePresent(form.replies[0]?.id, "form reply");
        const formRow = (client: typeof approvalClient) =>
          timelineOf(client).find((row) => row.id === formId);
        await until(
          () => formRow(approvalClient)?.status === "waiting_for_input",
          "form visible",
        );
        const pendingForm = requirePresent(formRow(approvalClient), "form");
        const requestId = requirePresent(
          readAskRequestId(pendingForm),
          "form request id",
        );
        // A permission reply must not consume a form before the next Host attaches.
        const sessions = approvalHost.product.sessions;
        const sessionId = String(
          approvalHost.store.value(
            "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
            chat.id,
            agent.id,
          ),
        );
        const approvals = sessions.blood.approvals;
        const formRequest = requirePresent(
          approvals
            .pendingApprovals(sessionId)
            .find((r) => r.requestId === requestId),
          "pending form",
        );
        const wrongReply = await approvals.answerApproval(
          requirePresent(sessions.get(sessionId), "form session"),
          requestId,
          formRequest.turnId,
          "allow_once",
        );
        expect(wrongReply).toMatchObject({
          kind: "rejected",
          code: "stale_approval",
        });
        approvalClient.close();
        await approvalHost.stop();
        const { host: host1, client: client1 } = await boot();
        expect(host1.localDaemon?.program?.hello.pid).toBe(originalPid);
        await followTarget(client1, `conversations.${chat.id}`);
        await until(
          () => formRow(client1)?.status === "waiting_for_input",
          "form restored",
        );
        const row = requirePresent(formRow(client1), "restored form");
        expect(readAskRequestId(row)).toBe(requestId);
        expect(row.data.ask).toMatchObject({
          questions: [
            {
              id: "choice",
              multiSelect: true,
              options: [{ label: "a" }, { label: "b" }],
            },
            { id: "note", header: "Note", optional: true },
          ],
        });
        await client1.call("conversations", "answerAsk", {
          conversationId: chat.id,
          messageId: formId,
          requestId,
          answer: {
            kind: "answered",
            answers: { choice: { selected: ["b", "a"] } },
          },
        });
        await until(() => formRow(client1)?.status === "done", "form answered");
        expect(JSON.stringify(formRow(client1))).toContain("input-received");

        // 4. Formal Chat Mid-Turn Cancel via user-reachable `conversations.stop`!
        const sentCancel = await client1.call<ConversationResults["send"]>(
          "conversations",
          "send",
          {
            conversationId: chat.id,
            text: "delayed-turn:800:10:5:should-abort",
          },
        );
        const cancelReplyId = requirePresent(
          sentCancel.replies[0]?.id,
          "cancel reply id",
        );
        await until(
          () =>
            timelineOf(client1).some(
              (m) => m.id === cancelReplyId && m.status === "working",
            ),
          "cancel reply working",
          10_000,
        );
        await client1.call("conversations", "stop", {
          conversationId: chat.id,
          messageId: cancelReplyId,
        });
        await until(
          () =>
            timelineOf(client1).some(
              (m) =>
                m.id === cancelReplyId &&
                (m.status === "stopped" || m.status === "done"),
            ),
          "cancel reply ended",
          15_000,
        );

        // Verify persisted Chat session cursor in SQLite.
        const chatSessionId = String(
          requirePresent(
            host1.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            ),
            "chat session id",
          ),
        );
        const chatRemoteSeq = Number(
          host1.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            chatSessionId,
          ) ?? -1,
        );
        expect(chatRemoteSeq).toBeGreaterThan(0);

        // 5. Formal Task: create assigned task via `tasks.create` -> runs through the SAME Blood SessionEngine!
        const madeTask = await client1.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "FormalBloodTask",
                description: "delayed-turn:40:310:65:formal-task-completed",
                assignee: agent.id,
              },
            ],
          },
        );
        const task = requirePresent(madeTask.tasks[0], "created task");
        await until(
          () =>
            host1.store.value(
              `SELECT 1 FROM usage u JOIN task_run tr ON tr.id = u.task_run_id
              JOIN session s ON s.id = tr.session_id WHERE tr.task_id = ? AND s.remote_seq > 0`,
              task.id,
            ) === 1,
          "formal task Blood usage committed with task_run_id",
          20_000,
        );
        const taskRunId = String(
          requirePresent(
            host1.store.value(
              "SELECT id FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
              task.id,
            ),
            "task_run id",
          ),
        );
        const taskSessionId = String(
          requirePresent(
            host1.store.value(
              "SELECT session_id FROM task_run WHERE id = ?",
              taskRunId,
            ),
            "task session id",
          ),
        );
        const taskRemoteSeq = Number(
          host1.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            taskSessionId,
          ) ?? -1,
        );
        expect(taskRunId).not.toBe("");
        expect(taskRemoteSeq).toBeGreaterThan(0);
        const taskInputTokens = Number(
          host1.store.value(
            "SELECT SUM(input) FROM usage WHERE task_run_id = ?",
            taskRunId,
          ) ?? 0,
        );
        expect(taskInputTokens).toBe(310);

        // 6. Formal Host Restart Reconnect: stop host1 (broker stays alive!) -> start host2 ->
        //    same broker PID, incremented connGen, persisted remote_seq intact, and next chat turn succeeds!
        client1.close();
        await host1.stop();

        const { host: host2, client: client2 } = await boot();
        expect(host2.localDaemon?.program?.hello.pid).toBe(brokerPid);
        expect(host2.product.sessions.blood.connGen).toBeGreaterThan(connGen1);

        await followTarget(client2, `conversations.${chat.id}`);
        const beforeRestart = requirePresent(
          host2.product.sessions.get(chatSessionId),
          "reloaded chat session",
        );
        // Fail the first usage insert after reconnect. The chat must finish without
        // a second send, and retry only the frozen database batch.
        let inserts = 0;
        host2.store.db.function("fail_first_usage", () =>
          ++inserts === 1 ? 1 : 0,
        );
        host2.store.db.exec(`
          CREATE TEMP TRIGGER fail_usage BEFORE INSERT ON usage
          WHEN fail_first_usage() BEGIN SELECT RAISE(ABORT,'temporary failure'); END;
        `);
        const sentAfterRestart = await client2.call<
          ConversationResults["send"]
        >("conversations", "send", {
          conversationId: chat.id,
          text: "delayed-turn:30:40:10:post-restart-ok",
        });
        const postRestartReplyId = requirePresent(
          sentAfterRestart.replies[0]?.id,
          "post-restart reply id",
        );
        await until(
          () =>
            (
              section<TimelineSection>(
                client2,
                `conversations.${chat.id}`,
                "timeline",
              )?.messages ?? []
            ).some((m) => m.id === postRestartReplyId && m.status === "done"),
          "post-restart chat reply done",
          15_000,
        );
        const remoteSeqAfterRestart = Number(
          host2.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            chatSessionId,
          ) ?? -1,
        );
        expect(remoteSeqAfterRestart).toBeGreaterThan(chatRemoteSeq);
        expect(inserts).toBe(2);
        expect(host2.product.sessions.get(chatSessionId)?.nativeId).toBe(
          beforeRestart.nativeId,
        );
      },
      60_000,
    );
  },
);
