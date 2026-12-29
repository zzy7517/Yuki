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
  TaskResults,
  TimelineSection,
} from "@yuki/client-contracts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
          acpArgs: [mockAcpAgentPath],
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
        const { host: host1, client: client1 } = await boot();
        expect(host1.localDaemon?.program?.hello.pid).toBe(originalPid);
        await followTarget(client1, `conversations.${chat.id}`);
        await until(
          () =>
            timelineOf(client1).some(
              (row) =>
                row.id === approveReplyId &&
                row.status === "waiting_for_input" &&
                readAskRequestId(row) === approveReqId,
            ),
          "original approval restored on Host restart",
        );
        // Answer via real user-reachable `conversations.answerAsk` RPC!
        const ansApprove = await client1.call<{ answered: boolean }>(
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
            timelineOf(client1).some(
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
          host1.localDaemon?.program?.hello.pid,
          "blood broker pid",
        );
        const connGen1 = host1.product.sessions.blood.connGen;
        expect(brokerPid).toBeGreaterThan(0);
        expect(connGen1).toBeGreaterThanOrEqual(1);

        // 3. Formal Chat Denial: `conversations.answerAsk` with declined -> writes 0 files!
        const sentDeny = await client1.call<ConversationResults["send"]>(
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
            timelineOf(client1).some(
              (m) =>
                m.id === denyReplyId &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "chat deny approval card appeared",
          15_000,
        );
        const waitingDenyRow = requirePresent(
          timelineOf(client1).find((m) => m.id === denyReplyId),
          "waiting deny row",
        );
        const denyReqId = requirePresent(
          readAskRequestId(waitingDenyRow),
          "deny request id",
        );
        const ansDeny = await client1.call<{ answered: boolean }>(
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
            timelineOf(client1).some(
              (m) => m.id === denyReplyId && m.status === "done",
            ),
          "chat deny reply done",
          15_000,
        );
        expect(existsSync(join(projectDir, "formal-denied.txt"))).toBe(false);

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
