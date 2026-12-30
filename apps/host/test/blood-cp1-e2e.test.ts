/*
 * Wave 2 CP1 End-to-End Acceptance Suite:
 * Real Yuki Host (`Sessions` + `SessionStore` + `SessionViews` + real SQLite)
 * <-> `LocalDaemon` (`backend: "blood"`)
 * <-> Real compiled native Blood `yuki-server broker` (`session.engineV1` + `session.commitBatchV1`)
 * <-> Real Blood Native ACP (`mock-acp-agent.mjs`).
 *
 * Headless only; isolated temp dirs; NEVER touches `~/.yuki`.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import {
  BLOOD_COMMIT_BATCH_CAPABILITY,
  BLOOD_ENGINE_CAPABILITY,
  type BloodCommitBatch,
  Live,
} from "../src/sessions";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { PriceCatalog } from "../src/usage/pricing";
import {
  bloodServerBin,
  Cp1Sandbox,
  insertSessionRow,
  mockAcpAgentPath,
  readProp,
  waitPidGone,
} from "./blood-cp1-harness";

function forbidLegacy(): never {
  throw new Error(
    "LEGACY TS FOLD / LIVE ENTRY INVOKED DURING BLOOD-ENGINE RUN",
  );
}

const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

describe.skipIf(process.platform === "win32")(
  "Wave 2 CP1: Real Blood yuki-server E2E Session Cutover",
  () => {
    const sandbox = new Cp1Sandbox();

    afterEach(async () => {
      vi.restoreAllMocks();
      await sandbox.cleanup();
    });

    bloodTest(
      "1 & 2. Chat + Task + Tool approval (1 file) / denial (0 files) + Mid-turn cancel (0 orphans) with legacy TS Fold/Live HARD-DISABLED",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = sandbox.makeTempDir("yuki-cp1-chat-task-");
        const workDir = join(dir, "work");
        mkdirSync(workDir, { recursive: true });
        const dbPath = join(dir, "host.sqlite");

        // HARD-DISABLE legacy TS Fold / Live / SessionStore.append BEFORE running anything!
        // Any invocation of the old TS folding or turn state machine throws immediately.
        vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
        vi.spyOn(Fold.prototype, "user").mockImplementation(forbidLegacy);
        vi.spyOn(Fold.prototype, "end").mockImplementation(forbidLegacy);
        vi.spyOn(Fold.prototype, "peekRows").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);
        vi.spyOn(SessionStore.prototype, "append").mockImplementation(
          forbidLegacy,
        );

        const host = sandbox.openHost(dir, dbPath, "fp-cp1-1");
        vi.spyOn(host.sessions, "open").mockImplementation(forbidLegacy);
        const program = await host.daemon.ensureConnected();
        sandbox.trackPid(program.hello.pid);

        const acpAgent = {
          id: "agent-acp",
          name: "Blood ACP Agent",
          runtime: "acp.mock",
          model: "mock-model",
          instructions: "",
          persona: "",
          thinkingLevel: null,
          machineId: null,
          systemRole: null,
          avatarSeed: null,
          avatarSeeds: [],
          createdAt: 1,
          updatedAt: 1,
        };

        // Verify Blood Broker advertises session.engineV1 + session.commitBatchV1.
        expect(program.hello.name).toBe("yuki-broker-blood");
        expect(program.hello.capabilities).toContain(BLOOD_ENGINE_CAPABILITY);
        expect(program.hello.capabilities).toContain(
          BLOOD_COMMIT_BATCH_CAPABILITY,
        );
        expect(host.sessions.blood.ready).toBe(true);

        // Pure Blood ACP broker: no legacy OAR adapter field exists on daemon.status.
        const statusBefore = await program.request("daemon.status", {});
        expect(readProp(statusBefore, "oarAdapterPid")).toBeUndefined();

        // --- Part A: Chat session via REAL production `Sessions.run()` ---
        // Approved tool writes 1 file; denied tool writes 0 files.
        const chatRec = insertSessionRow(host.store, {
          id: "sess-cp1-chat",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        host.sessions.require(chatRec.id);

        let chatDecision: "allow_once" | "reject_once" = "allow_once";
        const offChatApproval = host.sessions.blood.approvals.onApproval(
          chatRec.id,
          async (req) => {
            const cur = expectPresent(host.sessions.get(chatRec.id));
            await host.sessions.blood.approvals.answerApproval(
              cur,
              req.requestId,
              req.turnId,
              chatDecision,
            );
          },
        );
        try {
          // 1a. Approved tool call -> writes exactly 1 file (`approved.txt`).
          const approvedRes = await host.sessions.run(
            chatRec,
            acpAgent,
            "create-file:approved.txt",
            "CP1 Chat",
            { chat: "conv-chat-1" },
          );
          expect(approvedRes.end.status).toBe("completed");
          expect(approvedRes.rows.length).toBeGreaterThanOrEqual(3);
          expect(existsSync(join(workDir, "approved.txt"))).toBe(true);
          expect(readFileSync(join(workDir, "approved.txt"), "utf8")).toContain(
            "approved:approved.txt",
          );

          // 1b. Denied tool call -> writes 0 files (`denied.txt` MUST NOT exist).
          chatDecision = "reject_once";
          const deniedRes = await host.sessions.run(
            expectPresent(host.sessions.get(chatRec.id)),
            acpAgent,
            "create-file:denied.txt",
            "CP1 Chat",
            { chat: "conv-chat-1" },
          );
          expect(deniedRes.end.status).toBe("completed");
          expect(existsSync(join(workDir, "denied.txt"))).toBe(false);
        } finally {
          offChatApproval();
        }

        // Verify committed SQLite transcript + read-only SessionViews projection.
        const persistedChat = expectPresent(host.sessions.get(chatRec.id));
        expect(persistedChat.remoteSeq).toBeGreaterThan(0);
        const chatTranscript = host.sessions.transcript(persistedChat);
        const roles = chatTranscript.messages.map((m) => m.message.role);
        expect(roles).toContain("user");
        expect(roles).toContain("assistant");
        expect(roles).toContain("toolResult");
        expect(
          host.pushCount.get(`sessions.${chatRec.id}`) ?? 0,
        ).toBeGreaterThan(0);
        const viewSnap = host.wire.snapshot(`sessions.${chatRec.id}`);
        expect(viewSnap).toBeDefined();
        expect(readProp(viewSnap?.sections.core, "running")).toBe(false);

        // --- Part B: Task session via REAL production `Sessions.run()` with atomic usage_turn + usage + session_entry ---
        const taskRec = insertSessionRow(host.store, {
          id: "sess-cp1-task",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "task",
          taskId: "task-1",
        });
        const offTaskApproval = host.sessions.blood.approvals.onApproval(
          taskRec.id,
          async (req) => {
            const cur = expectPresent(host.sessions.get(taskRec.id));
            await host.sessions.blood.approvals.answerApproval(
              cur,
              req.requestId,
              req.turnId,
              "allow_once",
            );
          },
        );
        try {
          const taskRes = await host.sessions.run(
            taskRec,
            acpAgent,
            "usage-tool:task-artifact.txt:420:80",
            "CP1 Task",
            { taskRunId: "task-run-1" },
          );
          expect(taskRes.end.status).toBe("completed");
        } finally {
          offTaskApproval();
        }
        expect(existsSync(join(workDir, "task-artifact.txt"))).toBe(true);
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ? AND task_run_id = ?",
            taskRec.id,
            "task-run-1",
          ),
        ).toBe(1);
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM usage_turn WHERE session_id = ? AND task_run_id = ?",
            taskRec.id,
            "task-run-1",
          ),
        ).toBe(1);
        const taskUsage = host.sessions.usage(
          expectPresent(host.sessions.get(taskRec.id)),
        );
        expect(taskUsage.input).toBe(420);
        expect(taskUsage.output).toBe(80);
        expect(taskUsage.totalTokens).toBe(500);

        // --- Part C: Mid-turn cancel with grandchild -> 0 orphans & 0 pending approvals & late approval rejected ---
        const cancelRec = insertSessionRow(host.store, {
          id: "sess-cp1-cancel",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const cancelStart = await host.sessions.blood.drivers.start(cancelRec, {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-cancel-1"],
        });
        const agentPid = cancelStart.childPid ?? 0;
        expect(agentPid).toBeGreaterThan(0);
        sandbox.trackPid(agentPid);

        const gcPidFile = join(workDir, "grandchild.pid");
        let capturedReqId = "";
        let capturedTurnId = "";
        const approvalArrived = Promise.withResolvers<void>();
        const cancelPromptPromise = host.sessions.blood.prompt(
          cancelRec,
          `slow-subchild:${gcPidFile}`,
          {
            turnId: "turn-cancel-1",
            onApproval: (req) => {
              capturedReqId = req.requestId;
              capturedTurnId = req.turnId;
              approvalArrived.resolve();
            },
          },
        );
        await approvalArrived.promise;
        expect(existsSync(gcPidFile)).toBe(true);
        const gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
        expect(gcPid).toBeGreaterThan(0);
        sandbox.trackPid(gcPid);

        // Graceful mid-turn cancel via REAL `Sessions.stop()` clears pending approvals & aborts grandchild!
        await host.sessions.stop(cancelRec.id);
        const cancelTurnRes = await cancelPromptPromise;
        expect(cancelTurnRes.end.status).toBe("aborted");
        expect(await waitPidGone(gcPid, 2500)).toBe(true);
        expect(
          host.sessions.blood.approvals.pendingApprovals(cancelRec.id),
        ).toHaveLength(0);
        const lateApproval = await host.sessions.blood.approvals.answerApproval(
          cancelRec,
          capturedReqId,
          capturedTurnId,
          "allow_once",
        );
        expect(readProp(lateApproval, "kind")).toBe("rejected");
        expect(readProp(lateApproval, "code")).toBe("stale_approval");

        // Disposing reaps the ACP agent process group completely (0 orphans).
        await host.sessions.blood.dispose(cancelRec);
        expect(await waitPidGone(agentPid, 2500)).toBe(true);

        // Verify broker status remains pure Blood ACP throughout the run.
        const statusAfter = await program.request("daemon.status", {});
        expect(readProp(statusAfter, "oarAdapterPid")).toBeUndefined();
        expect(capturedReqId).not.toBe("");
        expect(capturedTurnId).toBe("turn-cancel-1");

        // Clean up chat & task ACP sessions.
        await host.sessions.blood.dispose(chatRec);
        await host.sessions.blood.dispose(taskRec);
      },
      30_000,
    );

    bloodTest(
      "3. Real SQLite DB rollback freezes cursor then recovers atomically, lost commitAck deduplicates with zero double billing, and Host-restart reattach replays mid-turn losslessly",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = sandbox.makeTempDir("yuki-cp1-resilience-");
        const workDir = join(dir, "work");
        mkdirSync(workDir, { recursive: true });
        const dbPath = join(dir, "resilience.sqlite");

        // Disable legacy TS Fold/Live throughout resilience tests too!
        vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);

        const commits = vi.spyOn(SessionStore.prototype, "applyCommitBatch");
        const host1 = sandbox.openHost(dir, dbPath, "fp-cp1-resilience");
        const prog1 = await host1.daemon.ensureConnected();
        const brokerPid = prog1.hello.pid;
        sandbox.trackPid(brokerPid);

        // --- 3a. Real SQLite failure mid-turn -> cursor stays frozen -> recovery commits atomically ONCE ---
        const rbRec = insertSessionRow(host1.store, {
          id: "sess-cp1-rollback",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const rbStart = await host1.sessions.blood.drivers.start(rbRec, {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-rb-1"],
        });
        sandbox.trackPid(rbStart.childPid);

        const rbPrompt = host1.sessions.blood.prompt(
          rbRec,
          "usage-tool:rollback-ok.txt:500:100",
          {
            turnId: "turn-rb-1",
            onApproval: async (req) => {
              // Wait until initial user prompt batch is committed, THEN inject real SQLite failure!
              await vi.waitFor(() => {
                expect(
                  host1.sessions.get(rbRec.id)?.lastSeq,
                ).toBeGreaterThanOrEqual(1);
              });
              host1.db.exec(`
              CREATE TRIGGER fail_cp1_session_update
              BEFORE UPDATE ON session
              WHEN NEW.id = 'sess-cp1-rollback'
              BEGIN
                SELECT RAISE(ABORT, 'simulated disk full mid-turn');
              END;
            `);
              await host1.sessions.blood.approvals.answerApproval(
                rbRec,
                req.requestId,
                req.turnId,
                "allow_once",
              );
            },
          },
        );

        // Wait until Blood emits the post-approval batch and SQLite rolls it back (ok: false ack sent!).
        await vi.waitFor(
          () => {
            expect(commits).toHaveReturnedWith(
              expect.objectContaining({ sessionId: rbRec.id, ok: false }),
            );
          },
          { timeout: 10_000 },
        );

        // Cursor MUST stay frozen at pre-failure value; usage count MUST remain 0!
        const frozenRow = host1.sessions.get(rbRec.id);
        expect(frozenRow?.remoteSeq).toBe(0);
        expect(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            rbRec.id,
          ),
        ).toBe(0);

        // A serial chat cannot submit another prompt until this one has settled.
        host1.db.exec("DROP TRIGGER fail_cp1_session_update;");

        const rbDone = await rbPrompt;
        expect(rbDone.end.status).toBe("completed");
        const recoveredRow = expectPresent(host1.sessions.get(rbRec.id));
        expect(recoveredRow.remoteSeq).toBeGreaterThan(0);
        expect(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            rbRec.id,
          ),
        ).toBe(1);
        const rbUsage = host1.sessions.usage(recoveredRow);
        expect(rbUsage.input).toBe(500);
        expect(rbUsage.output).toBe(100);
        expect(rbUsage.totalTokens).toBe(600);
        await host1.sessions.blood.dispose(rbRec);

        // --- 3b. Lost commitAck -> reconnect replays batch -> idempotent dedupe, zero double billing ---
        const lostRec = insertSessionRow(host1.store, {
          id: "sess-cp1-lost-ack",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const lostStart = await host1.sessions.blood.drivers.start(lostRec, {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-lost-1"],
        });
        sandbox.trackPid(lostStart.childPid);

        // Drop the final `session.commitAck` notification AFTER SQLite has already committed!
        const origNotify = prog1.notify.bind(prog1);
        let droppedFinalAck = false;
        vi.spyOn(prog1, "notify").mockImplementation((method, params) => {
          if (
            method === "session.commitAck" &&
            params !== undefined &&
            params.sessionId === lostRec.id &&
            params.ok === true &&
            !droppedFinalAck &&
            commits.mock.calls.some(
              ([batch]) =>
                batch.sessionId === lostRec.id &&
                batch.final &&
                batch.batchSeq === params.batchSeq,
            )
          ) {
            droppedFinalAck = true;
            return;
          }
          origNotify(method, params);
        });

        const lostDone = await host1.sessions.blood.prompt(
          lostRec,
          "usage-tool:lost-ack.txt:300:75",
          {
            turnId: "turn-lost-1",
            onApproval: async (req) => {
              await host1.sessions.blood.approvals.answerApproval(
                lostRec,
                req.requestId,
                req.turnId,
                "allow_once",
              );
            },
          },
        );
        expect(lostDone.end.status).toBe("completed");
        expect(droppedFinalAck).toBe(true);
        const entriesBeforeReplay = host1.store.value(
          "SELECT COUNT(*) FROM session_entry WHERE session_id = ?",
          lostRec.id,
        );
        expect(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            lostRec.id,
          ),
        ).toBe(1);

        // --- 3c. Simultaneously start a delayed turn on a 3rd session, THEN detach/restart Host mid-turn! ---
        const reattachRec = insertSessionRow(host1.store, {
          id: "sess-cp1-reattach",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const reattachStart = await host1.sessions.blood.drivers.start(
          reattachRec,
          {
            driverProtocol: "acp",
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-reattach-1"],
          },
        );
        sandbox.trackPid(reattachStart.childPid);

        // Send prompt directly so we can detach mid-turn while Blood Broker + ACP agent keep running!
        await prog1.control({
          sessionId: reattachStart.nativeId,
          op: "prompt",
          args: {
            input: "delayed-turn:300:700:150:finished-while-detached",
          },
        });
        // Detach Host 1 while turn is actively running in mock-acp-agent.mjs!
        host1.daemon.detach();
        host1.db.close();

        // Wait while Blood Broker + mock-acp-agent.mjs finish the turn with NO Host connected!
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 500);
        });

        // Boot Host 2 against the SAME SQLite file & reconnect to the SAME live Blood Broker!
        commits.mockClear();
        const host2 = sandbox.openHost(dir, dbPath, "fp-cp1-resilience", false);
        const joined = await host2.daemon.tryConnectExisting();
        expect(joined).toBe(true);
        const prog2 = host2.daemon.program;
        expect(prog2).not.toBeNull();
        // Exact same broker PID (zero respawn) and strictly incremented connGen!
        expect(prog2?.hello.pid).toBe(brokerPid);
        expect(host2.sessions.blood.connGen).toBeGreaterThan(1);

        // Reattach lost-ack session -> Blood replays unacked batch -> Host dedupes with 0 dup rows & 0 double billing!
        const reloadedLost = expectPresent(host2.sessions.get(lostRec.id));
        await host2.sessions.blood.reattach(reloadedLost);
        await vi.waitFor(() => {
          expect(commits).toHaveReturnedWith(
            expect.objectContaining({ sessionId: lostRec.id, ok: true }),
          );
        });
        expect(
          host2.store.value(
            "SELECT COUNT(*) FROM session_entry WHERE session_id = ?",
            lostRec.id,
          ),
        ).toBe(entriesBeforeReplay);
        expect(
          host2.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            lostRec.id,
          ),
        ).toBe(1);
        const lostUsage = host2.sessions.usage(
          expectPresent(host2.sessions.get(lostRec.id)),
        );
        expect(lostUsage.input).toBe(300);
        expect(lostUsage.output).toBe(75);
        expect(lostUsage.totalTokens).toBe(375);

        // Reattach mid-turn detached session -> lossless replay commits full reply + exact usage!
        const reloadedReattach = expectPresent(
          host2.sessions.get(reattachRec.id),
        );
        const reattached = await host2.sessions.blood.reattach(
          reloadedReattach,
          {
            waitForFinal: "pending",
          },
        );
        const reattachRes = await reattached.finalResult;
        expect(reattachRes?.end.status).toBe("completed");
        const finalTranscript = host2.sessions.transcript(
          expectPresent(host2.sessions.get(reattachRec.id)),
        );
        const allText = JSON.stringify(finalTranscript.messages);
        expect(allText).toContain("finished-while-detached");
        const reattachUsage = host2.sessions.usage(
          expectPresent(host2.sessions.get(reattachRec.id)),
        );
        expect(reattachUsage.input).toBe(700);
        expect(reattachUsage.output).toBe(150);
        expect(reattachUsage.totalTokens).toBe(850);
        const idle = await host2.sessions.blood.reattach(reloadedReattach, {
          waitForFinal: "pending",
        });
        expect(idle.finalResult).toBeNull();

        await host2.sessions.blood.dispose(reloadedLost);
        await host2.sessions.blood.dispose(reloadedReattach);
      },
      30_000,
    );

    bloodTest(
      "4. Sibling ACP Isolation: SIGKILLing one Blood ACP subprocess leaves a sibling active Blood ACP session untouched and completing cleanly, and legacy driverProtocol='oar' fails closed",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = sandbox.makeTempDir("yuki-cp1-acp-iso-");
        const workDir = join(dir, "work");
        mkdirSync(workDir, { recursive: true });
        const dbPath = join(dir, "acp-iso.sqlite");

        const host = sandbox.openHost(dir, dbPath, "fp-cp1-iso");
        const program = await host.daemon.ensureConnected();
        sandbox.trackPid(program.hello.pid);

        // 0. Legacy driverProtocol: "oar" MUST be rejected fail-closed.
        await expect(
          program.request("session.start", {
            hostId: "sess-legacy-oar-rejected",
            runtimeId: "codex",
            installation: null,
            options: { cwd: workDir },
            blood: { driverProtocol: "oar" },
          }),
        ).rejects.toThrow(
          /legacy OAR driver removed; use Blood ACP or external Lody adapter/u,
        );

        // 1. Start Survivor Blood ACP session.
        const survivorRec = insertSessionRow(host.store, {
          id: "sess-cp1-iso-acp-survivor",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const survivorStart = await host.sessions.blood.drivers.start(
          survivorRec,
          {
            driverProtocol: "acp",
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-iso-survivor"],
          },
        );
        expect(survivorStart.driverKind).toBe("acp");
        const survivorPid = survivorStart.childPid ?? 0;
        expect(survivorPid).toBeGreaterThan(0);
        sandbox.trackPid(survivorPid);

        // 2. Start isolated sibling Blood ACP session in its own subprocess.
        const siblingRec = insertSessionRow(host.store, {
          id: "sess-cp1-iso-acp-sibling",
          agentId: "agent-acp-sibling",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const siblingStart = await host.sessions.blood.drivers.start(
          siblingRec,
          {
            driverProtocol: "acp",
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-iso-sibling"],
          },
        );
        expect(siblingStart.driverKind).toBe("acp");
        const siblingPid = siblingStart.childPid ?? 0;
        expect(siblingPid).toBeGreaterThan(0);
        expect(siblingPid).not.toBe(survivorPid);
        sandbox.trackPid(siblingPid);

        // Verify sibling ACP session works end-to-end through Blood SessionEngine -> SQLite.
        const siblingTurn = await host.sessions.blood.prompt(
          siblingRec,
          "hello-sibling",
          { turnId: "turn-sibling-1" },
        );
        expect(siblingTurn.end.status).toBe("completed");
        const siblingSaved = expectPresent(host.sessions.get(siblingRec.id));
        const siblingTranscript = host.sessions.transcript(siblingSaved);
        expect(JSON.stringify(siblingTranscript.messages)).toContain(
          "echo:hello-sibling",
        );

        // 3. Start a live turn on the survivor ACP session AND SIGKILL the sibling ACP subprocess mid-turn!
        const survivorTurnPromise = host.sessions.blood.prompt(
          survivorRec,
          "delayed-turn:250:200:50:acp-survived-sibling-sigkill",
          { turnId: "turn-acp-survive" },
        );
        process.kill(siblingPid, "SIGKILL");
        expect(await waitPidGone(siblingPid, 2500)).toBe(true);

        // Active survivor ACP session MUST finish cleanly, untouched by sibling subprocess death!
        const survivorTurn = await survivorTurnPromise;
        expect(survivorTurn.end.status).toBe("completed");
        const survivorSaved = expectPresent(host.sessions.get(survivorRec.id));
        const survivorTranscript = host.sessions.transcript(survivorSaved);
        const survivorText = JSON.stringify(survivorTranscript.messages);
        expect(survivorText).toContain("acp-survived-sibling-sigkill");

        // Broker reports sibling session dead while survivor ACP session remains live!
        await vi.waitFor(async () => {
          const st = await program.request("daemon.status", {});
          const rawSessions = readProp(st, "sessions");
          const sessList: readonly unknown[] = Array.isArray(rawSessions)
            ? rawSessions
            : [];
          const sibStatus = sessList.find(
            (s) => readProp(s, "sessionId") === siblingStart.nativeId,
          );
          const survStatus = sessList.find(
            (s) => readProp(s, "sessionId") === survivorStart.nativeId,
          );
          expect(readProp(sibStatus, "live")).toBe(false);
          expect(readProp(survStatus, "live")).toBe(true);
        });

        await host.sessions.blood.dispose(survivorRec);
      },
      30_000,
    );

    bloodTest(
      "5. Audit regressions: extraUsage + identical same-ms rows idempotency (P0-2), concurrent prompt busy refusal preserves immutable taskRunId (review-cp1), approval restoration, and disconnect waiter rejection",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = sandbox.makeTempDir("yuki-cp1-reg-");
        const workDir = join(dir, "work");
        mkdirSync(workDir, { recursive: true });
        const dbPath = join(dir, "reg.sqlite");

        const host = sandbox.openHost(dir, dbPath, "fp-cp1-reg");
        const program = await host.daemon.ensureConnected();
        sandbox.trackPid(program.hello.pid);

        // --- P0-2: SessionStore.applyCommitBatch persists identical same-ms rows AND extraUsage idempotently ---
        const storeRec = insertSessionRow(host.store, {
          id: "sess-cp1-extra",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "task",
          taskId: "task-1",
        });
        host.store.run(
          "UPDATE session SET native_id = ? WHERE id = ?",
          "nat-extra-1",
          storeRec.id,
        );
        const sameTs = 1_700_000_000_123;
        const batch: BloodCommitBatch = {
          connGen: 1,
          sessionId: storeRec.id,
          nativeId: "nat-extra-1",
          turnId: "turn-extra-1",
          batchSeq: 1,
          fromRemoteSeq: 10,
          toRemoteSeq: 12,
          commitCursorSeq: 12,
          rows: [
            {
              role: "user",
              content: [{ type: "text", text: "repeat-me" }],
              timestamp: sameTs,
            },
            {
              role: "user",
              content: [{ type: "text", text: "repeat-me" }],
              timestamp: sameTs,
            },
          ],
          usageDeltas: [],
          extraUsage: [
            {
              model: "mock-model",
              usage: {
                input: 111,
                output: 22,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 133,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              cacheReported: false,
              cacheWrite1h: null,
              status: "ok",
              error: null,
              at: sameTs,
            },
          ],
          chargedBaseline: null,
          final: true,
          end: { status: "completed" },
        };
        const sessionStore = new SessionStore(
          host.store,
          () => Date.now(),
          new PriceCatalog(),
          undefined,
        );
        const ack1 = sessionStore.applyCommitBatch(batch, "task-run-1");
        expect(ack1.ok).toBe(true);
        expect(ack1.committedEntrySeq).toBe(2);
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM session_entry WHERE session_id = ?",
            storeRec.id,
          ),
        ).toBe(2);
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ? AND task_run_id = ?",
            storeRec.id,
            "task-run-1",
          ),
        ).toBe(1);
        const extraUsageView = host.sessions.usage(
          expectPresent(host.sessions.get(storeRec.id)),
        );
        expect(extraUsageView.input).toBe(111);
        expect(extraUsageView.output).toBe(22);

        // Replay exact same batch -> idempotent dedupe (still 2 rows, still 1 usage row)!
        const ack2 = sessionStore.applyCommitBatch(batch, "task-run-1");
        expect(ack2.ok).toBe(true);
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM session_entry WHERE session_id = ?",
            storeRec.id,
          ),
        ).toBe(2);
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            storeRec.id,
          ),
        ).toBe(1);

        // --- P1-2: Concurrent prompt refused (-32007), prior approval handler restored, and detachProgram rejects waiters ---
        const concRec = insertSessionRow(host.store, {
          id: "sess-cp1-conc",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const concStart = await host.sessions.blood.drivers.start(concRec, {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-conc-1"],
        });
        sandbox.trackPid(concStart.childPid);

        // Register a session-level approval handler; prompt-scoped handler must NOT clobber it!
        let sessionHandlerCalls = 0;
        const offSessionApproval = host.sessions.blood.approvals.onApproval(
          concRec.id,
          async (req) => {
            sessionHandlerCalls += 1;
            await host.sessions.blood.approvals.answerApproval(
              concRec,
              req.requestId,
              req.turnId,
              "allow_once",
            );
          },
        );
        let scopedHandlerCalls = 0;
        const scopedTurn = await host.sessions.blood.prompt(
          concRec,
          "create-file:scoped-ok.txt",
          {
            onApproval: async (req) => {
              scopedHandlerCalls += 1;
              await host.sessions.blood.approvals.answerApproval(
                concRec,
                req.requestId,
                req.turnId,
                "allow_once",
              );
            },
          },
        );
        expect(scopedTurn.end.status).toBe("completed");
        expect(scopedHandlerCalls).toBe(1);
        expect(sessionHandlerCalls).toBe(0);

        // Next prompt without options.onApproval MUST invoke the restored session-level handler!
        const restoredTurn = await host.sessions.blood.prompt(
          concRec,
          "create-file:restored-ok.txt",
        );
        expect(restoredTurn.end.status).toBe("completed");
        expect(sessionHandlerCalls).toBe(1);
        offSessionApproval();

        // Start delayed turn WITH taskRunId, then attempt concurrent second prompt (without taskRunId)
        // -> rejected with -32007 WITHOUT overwriting Turn 1's immutable task_run_id or breaking Turn 1!
        const firstTurn = host.sessions.blood.prompt(
          concRec,
          "delayed-turn:300:100:25:first-turn-wins",
          { turnId: "turn-conc-1", taskRunId: "task-run-1" },
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 60);
        });
        await expect(
          host.sessions.blood.prompt(concRec, "second-concurrent", {
            turnId: "turn-conc-2",
          }),
        ).rejects.toMatchObject({ remoteCode: -32_007 });
        const firstRes = await firstTurn;
        expect(firstRes.end.status).toBe("completed");
        expect(
          host.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ? AND task_run_id = ?",
            concRec.id,
            "task-run-1",
          ),
        ).toBe(1);
        const concSaved = expectPresent(host.sessions.get(concRec.id));
        const concTranscript = host.sessions.transcript(concSaved);
        expect(JSON.stringify(concTranscript.messages)).toContain(
          "first-turn-wins",
        );

        // Detaching mid-turn MUST reject pending prompt waiter instead of hanging forever!
        const detachedTurn = host.sessions.blood.prompt(
          concRec,
          "delayed-turn:600:10:5:will-detach",
          { turnId: "turn-detach-waiter" },
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
        host.sessions.blood.detachProgram();
        await expect(detachedTurn).rejects.toThrow("Blood broker disconnected");
      },
      30_000,
    );

    bloodTest(
      "6. Rollback followed by Turn 2 preserves Turn 1 billing & rows without re-executing tool, and raw broker refuses uncommitted prompt (-32007)",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = sandbox.makeTempDir("yuki-cp1-rb-t2-");
        const workDir = join(dir, "work");
        mkdirSync(workDir, { recursive: true });
        const dbPath = join(dir, "rb-t2.sqlite");

        vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);

        const commits = vi.spyOn(SessionStore.prototype, "applyCommitBatch");
        const host = sandbox.openHost(dir, dbPath, "fp-cp1-rb-t2");
        const prog = await host.daemon.ensureConnected();
        sandbox.trackPid(prog.hello.pid);

        const rec = insertSessionRow(host.store, {
          id: "sess-cp1-rb-t2",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const started = await host.sessions.blood.drivers.start(rec, {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-rb-t2"],
        });
        sandbox.trackPid(started.childPid);

        const t1Promise = host.sessions.blood.prompt(
          rec,
          "usage-tool:rb-once.txt:500:100",
          {
            turnId: "turn-rb2-1",
            onApproval: async (req) => {
              await vi.waitFor(() => {
                expect(
                  host.sessions.get(rec.id)?.lastSeq,
                ).toBeGreaterThanOrEqual(1);
              });
              host.db.exec(`
                CREATE TRIGGER fail_cp1_rb_t2
                BEFORE UPDATE ON session
                WHEN NEW.id = 'sess-cp1-rb-t2'
                BEGIN
                  SELECT RAISE(ABORT, 'simulated disk full');
                END;
              `);
              await host.sessions.blood.approvals.answerApproval(
                rec,
                req.requestId,
                req.turnId,
                "allow_once",
              );
            },
          },
        );
        let t1Resolved = false;
        const t1Tracked = (async (): Promise<Awaited<typeof t1Promise>> => {
          const result = await t1Promise;
          t1Resolved = true;
          return result;
        })();

        await vi.waitFor(
          () => {
            expect(commits).toHaveReturnedWith(
              expect.objectContaining({ sessionId: rec.id, ok: false }),
            );
          },
          { timeout: 10_000 },
        );
        expect(existsSync(join(workDir, "rb-once.txt"))).toBe(true);

        for (const op of ["prompt", "queue", "steer"] as const) {
          await expect(
            prog.control({
              sessionId: started.nativeId,
              op,
              args: { input: "raw-overwrite-attempt" },
            }),
          ).rejects.toMatchObject({ remoteCode: -32_007 });
        }

        // Recover SQLite and run Turn 2 through BloodSessionClient -> Turn 1 commits FIRST, then Turn 2!
        host.db.exec("DROP TRIGGER fail_cp1_rb_t2;");
        const t2Res = await host.sessions.blood.prompt(
          rec,
          "delayed-turn:80:20:5:turn2-ok",
          { turnId: "turn-rb2-2" },
        );
        const t1Res = await t1Tracked;
        expect(t1Resolved).toBe(true);
        expect(t1Res.end.status).toBe("completed");
        expect(t2Res.end.status).toBe("completed");

        const saved = expectPresent(host.sessions.get(rec.id));
        const usage = host.sessions.usage(saved);
        expect(usage.input).toBe(520);
        expect(usage.output).toBe(105);
        expect(usage.totalTokens).toBe(625);
        expect(saved.remoteSeq).toBeGreaterThan(0);
        const msgs = host.sessions.transcript(saved).messages;
        expect(msgs.length).toBeGreaterThanOrEqual(6);

        // A persistent outage releases the caller, but keeps billing frozen until recovery.
        host.db.exec(`
          CREATE TEMP TRIGGER no_usage BEFORE INSERT ON usage
          BEGIN SELECT RAISE(ABORT, 'persistent failure'); END;
        `);
        const failed = await host.sessions.blood.prompt(
          rec,
          "delayed-turn:25:30:3:failed",
        );
        expect(failed.end.status).toBe("failed");
        expect(host.sessions.blood.isRunning(rec.id)).toBe(false);
        host.db.exec("DROP TRIGGER no_usage;");
        const next = await host.sessions.blood.prompt(
          rec,
          "delayed-turn:25:2:1:next",
        );
        expect(next.end.status).toBe("completed");
        const afterOutage = expectPresent(host.sessions.get(rec.id));
        expect(host.sessions.usage(afterOutage).totalTokens).toBe(661);
        await host.sessions.blood.dispose(rec);
      },
      30_000,
    );

    bloodTest(
      "7. Stale takeover cancel rejected, pending approvals restored on reattach, fail-closed approvals reject missing turnId/decision, and stop-during-start aborts with 0 rows/billing",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = sandbox.makeTempDir("yuki-cp1-stale-");
        const workDir = join(dir, "work");
        mkdirSync(workDir, { recursive: true });
        const dbPath = join(dir, "stale.sqlite");

        vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
        vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);

        const host1 = sandbox.openHost(dir, dbPath, "fp-cp1-stale");
        const prog1 = await host1.daemon.ensureConnected();
        sandbox.trackPid(prog1.hello.pid);

        const rec = insertSessionRow(host1.store, {
          id: "sess-cp1-stale",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const started = await host1.sessions.blood.drivers.start(rec, {
          driverProtocol: "acp",
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--session-id", "acp-cp1-stale-1"],
        });
        sandbox.trackPid(started.childPid);

        await prog1.control({
          sessionId: started.nativeId,
          op: "prompt",
          args: { input: "create-file:must-not-auto-allow.txt" },
        });
        await vi.waitFor(() => {
          expect(
            host1.sessions.blood.approvals.pendingApprovals(rec.id),
          ).toHaveLength(1);
        });
        const req1 = expectPresent(
          host1.sessions.blood.approvals.pendingApprovals(rec.id)[0],
        );

        // Fail-closed approvals (Blocker 4): missing turnId, empty answers, invalid decision MUST all be rejected!
        const missingTurnReply: unknown = await prog1.control({
          sessionId: started.nativeId,
          op: "answerQuestion",
          args: {
            requestId: req1.requestId,
            answer: { kind: "answered", answers: {} },
          },
        });
        expect(readProp(missingTurnReply, "kind")).toBe("rejected");
        expect(readProp(missingTurnReply, "code")).toBe("invalid_approval");

        const noDecisionReply: unknown = await prog1.control({
          sessionId: started.nativeId,
          op: "answerQuestion",
          args: {
            requestId: req1.requestId,
            answer: {
              kind: "answered",
              answers: { turnId: { text: req1.turnId } },
            },
          },
        });
        expect(readProp(noDecisionReply, "kind")).toBe("rejected");
        expect(readProp(noDecisionReply, "code")).toBe("invalid_approval");
        // The driver knows this alias, but it is not an explicit one-time decision on the Host wire.
        const invalid = await host1.sessions.blood.approvals.answerQuestion(
          rec,
          req1.requestId,
          {
            kind: "answered",
            answers: { decision: { selected: ["approve"] } },
          },
        );
        expect(invalid).toMatchObject({ kind: "rejected", code: "error" });
        expect(host1.sessions.blood.approvals.pendingApprovals(rec.id)).toEqual(
          [req1],
        );
        expect(existsSync(join(workDir, "must-not-auto-allow.txt"))).toBe(
          false,
        );

        // Client 2 takes over -> pending approval restored immediately with connGen=2!
        const host2 = sandbox.openHost(dir, dbPath, "fp-cp1-stale", false);
        expect(await host2.daemon.tryConnectExisting()).toBe(true);
        const reattached = await host2.sessions.blood.reattach(rec);
        expect(host2.sessions.blood.connGen).toBeGreaterThan(
          host1.sessions.blood.connGen,
        );
        expect(
          host2.sessions.blood.approvals.pendingApprovals(rec.id),
        ).toHaveLength(1);
        expect(reattached.attached.running).toBe(true);

        // Stale Client 1 cancel MUST be rejected (`stale_owner`), leaving Client 2's turn & approval intact!
        await expect(host1.sessions.blood.reattach(rec)).rejects.toMatchObject({
          remoteCode: -32_008,
        });
        const staleCancel = await host1.sessions.blood.cancel(rec);
        expect(staleCancel.kind).toBe("rejected");
        expect(staleCancel.code).toBe("stale_owner");
        expect(host2.sessions.blood.isRunning(rec.id)).toBe(true);
        expect(
          host2.sessions.blood.approvals.pendingApprovals(rec.id),
        ).toHaveLength(1);

        await expect(
          host1.sessions.blood.prompt(rec, "stale input"),
        ).rejects.toThrow("stale_owner");
        await expect(
          host2.sessions.blood.program?.control({
            sessionId: started.nativeId,
            op: "abort",
            args: {},
          }),
        ).rejects.toMatchObject({ remoteCode: -32_008 });
        expect(
          host2.sessions.blood.approvals.pendingApprovals(rec.id),
        ).toHaveLength(1);

        // Client 2 explicitly rejects the pending approval -> turn finishes cleanly with 0 files written!
        const req2 = expectPresent(
          host2.sessions.blood.approvals.pendingApprovals(rec.id)[0],
        );
        const ans2 = await host2.sessions.blood.approvals.answerApproval(
          rec,
          req2.requestId,
          req2.turnId,
          "reject_once",
        );
        expect(ans2.kind).toBe("answered");
        await vi.waitFor(() => {
          expect(host2.sessions.blood.isRunning(rec.id)).toBe(false);
        });
        expect(existsSync(join(workDir, "must-not-auto-allow.txt"))).toBe(
          false,
        );
        await host2.sessions.blood.dispose(rec);

        // Stop-during-start race (`review-stale.test.ts` test 2): go=false + stop() -> aborted with 0 rows & 0 billing!
        const startStopRec = insertSessionRow(host2.store, {
          id: "sess-cp1-stop-start",
          agentId: "agent-acp",
          runtime: "acp.mock",
          cwd: workDir,
          purpose: "chat",
          conversationId: "conv-chat-1",
        });
        const acpAgent = {
          id: "agent-acp",
          name: "Blood ACP Agent",
          runtime: "acp.mock",
          model: "mock-model",
          instructions: "",
          persona: "",
          thinkingLevel: null,
          machineId: null,
          systemRole: null,
          avatarSeed: null,
          avatarSeeds: [],
          createdAt: 1,
          updatedAt: 1,
        };
        let go = true;
        const p = host2.sessions.run(
          startStopRec,
          acpAgent,
          "delayed-turn:50:10:1:post-stop",
          "chat",
          { go: () => go },
        );
        go = false;
        await host2.sessions.stop(startStopRec.id);
        const stopRes = await p;
        expect(stopRes.end.status).toBe("aborted");
        expect(stopRes.rows).toHaveLength(0);
        expect(
          host2.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            startStopRec.id,
          ),
        ).toBe(0);
        const again = await host2.sessions.run(
          startStopRec,
          acpAgent,
          "delayed-turn:50:10:1:next",
          "chat",
          { go: () => true },
        );
        expect(again.end.status).toBe("completed");
        await host2.sessions.blood.dispose(startStopRec);
      },
      30_000,
    );
  },
);
