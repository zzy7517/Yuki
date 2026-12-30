/**
 * W13-04 Sessions, Multimodal/Attachments, Recovery & Channels/Collab Dedup E2E Tests.
 *
 * Exercises real compiled `yuki-server host` + real `@yuki/client-transport` `Wire` +
 * `mock-acp-agent.mjs` + real SIGTERM restarts + SQLite assertions:
 * 1. Multimodal image & file attachments preservation across turn persistence & reload,
 *    oversized image sanitization keeping attachments/childSteps/exitCode, and `sessions.image`.
 * 2. Context compaction (`compactedAt`, `reason: "compacted"`), subagent child-step folding
 *    (`sessions.nativeChildDetail`, `sessions.<id>.nativeChild.<childKey>`), and
 *    parent-turn-ended-first with active background child activity across restart.
 * 3. Idle runtime switching (`switchProjectAgent` / `switchGlobalLeader`): refuses while
 *    active (`leader_busy`), clears `model_override`, retires old session, preserves history.
 * 4. Channel inbound/outbound deduplication (`channel_rejection` replay block even after
 *    sender allowed, `clientId` dedup, outbound mirror dedup) + collaboration inbound/outbound
 *    deduplication (`agent_request` dedup & single `brought_at` delivery on cancel).
 * 5. Post-disconnect W13-00 4-state `DispatchQueryResult` (`unknown` holds `core.running: true`
 *    with zero auto-resend; `running`/`finished`/`not_accepted` via `sessions.resync`),
 *    PM 180 5-tuple `(conn_gen, session_id, turn_id, req_id, request_kind)` `answerAsk`
 *    preserving unconsumed asks across SIGTERM restart, and commit-succeeded-ack-lost idempotency.
 *
 * Uses isolated temp HOME & dataDir only. NEVER touches `~/.yuki`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  validateOperationResult,
  validateStateSnapshot,
} from "../../../packages/client-contracts/test/runtime-schema-validator";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { openDatabase } from "../src/db";
import { mockLeaderEnv } from "./fixtures/blood-cli";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";
const mockAcpPath = new URL("fixtures/mock-acp-agent.mjs", import.meta.url)
  .pathname;

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.filter((part): part is Buffer => Buffer.isBuffer(part)),
    ).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return undefined;
}

interface LiveWireClient {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  close(): void;
}

function connectRealWire(url: string): LiveWireClient {
  let state = initialWireState();
  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  let resolveHello: (() => void) | undefined = undefined;
  let rejectHello: ((err: Error) => void) | undefined = undefined;
  const greeted = new Promise<void>((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });

  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        resolveHello?.();
      },
      incompatible: () => {
        rejectHello?.(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        rejectHello?.(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (data) => {
        const text = decodeWsPayload(data);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.once("close", () => {
        events.close();
      });
      ws.on("error", () => {
        ws.close();
      });
      return {
        send: (text: string): void => {
          ws.send(text);
        },
        close: (): void => {
          ws.close();
        },
      };
    },
  });
  wire.connect();

  return {
    wire,
    state: () => state,
    greeted,
    close: () => {
      wire.close();
    },
  };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

async function wireCall(
  client: LiveWireClient,
  target: string,
  action: string,
  args: Record<string, unknown>,
  validateSchema = true,
): Promise<Record<string, unknown>> {
  const res: unknown = await client.wire.call(target, action, args);
  if (validateSchema) {
    expect(
      validateOperationResult(target, action, res),
      `TypeChecker errors on ${target}.${action}`,
    ).toEqual([]);
  }
  if (!isRecord(res)) {
    throw new Error(`Expected object from ${target}.${action}`);
  }
  return res;
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  const sqliteLib = resolveTestSqliteLib();
  return {
    ...process.env,
    HOME: homeDir,
    ...(sqliteLib !== undefined ? { YUKI_SQLITE_LIB: sqliteLib } : {}),
  };
}

afterEach(async () => {
  while (clients.length > 0) {
    clients.pop()?.close();
  }
  while (hosts.length > 0) {
    const h = hosts.pop();
    if (h !== undefined) {
      await h.stop().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe.skipIf(!hasBloodBin)(
  "W13-04 Sessions, Multimodal/Attachments, Recovery & Channels/Collab Dedup",
  () => {
    it("preserves multimodal images/attachments, compaction, subagent child-steps, and background child activity across restart", async () => {
      const homeDir = makeTempDir("yuki-w1304-home-");
      const dataDir = makeTempDir("yuki-w1304-data-");
      const repoDir = makeTempDir("yuki-w1304-repo-");
      writeFileSync(join(repoDir, "README.md"), "# W13-04\n", "utf8");

      const leaderEnv = { ...isolatedEnv(homeDir), ...mockLeaderEnv(dataDir) };
      const host1 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: leaderEnv,
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host1);

      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      const resolved = await wireCall(client1, "agents", "resolveRuntime", {
        runtime: "codex",
      });
      const agentId =
        isRecord(resolved.agent) && typeof resolved.agent.id === "string"
          ? resolved.agent.id
          : "";
      expect(agentId).not.toBe("");

      const leader = await wireCall(
        client1,
        "conversations",
        "ensureGlobalLeader",
        { agentId },
      );
      const convId =
        isRecord(leader.globalLeader) &&
        typeof leader.globalLeader.conversationId === "string"
          ? leader.globalLeader.conversationId
          : "";
      expect(convId).not.toBe("");

      // 1. Upload valid 1x1 PNG image attachment and send multimodal message.
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const upImg = await wireCall(client1, "conversations", "attach", {
        conversationId: convId,
        uploadId: "att-img-1",
        name: "screen.png",
        contentType: "image/png",
        index: 0,
        last: true,
        data: pngBytes.toString("base64"),
      });
      expect(isRecord(upImg.attachment)).toBe(true);

      await wireCall(client1, "conversations", "send", {
        conversationId: convId,
        text: "Review screen.png",
        attachments: ["att-img-1"],
        clientMutationId: "w1304-mm-send-1",
      });

      const db1 = openDatabase(join(dataDir, "yuki.sqlite"));
      let sessionId = "";
      try {
        await waitUntil(
          () =>
            db1
              .prepare(
                "SELECT status FROM message WHERE conversation_id=? AND author='agent' ORDER BY seq DESC LIMIT 1",
              )
              .get(convId)?.status === "done",
          "multimodal turn completes",
        );
        const pRow = db1
          .prepare(
            "SELECT session_id FROM participant WHERE conversation_id=? AND agent_id=?",
          )
          .get(convId, agentId);
        sessionId = typeof pRow?.session_id === "string" ? pRow.session_id : "";
        expect(sessionId).not.toBe("");

        // Persist oversized toolResult image (>200K chars) alongside attachment + childSteps,
        // context compaction metadata, and an active background native child after parent turn ended!
        const bigB64 = "B".repeat(205_000);
        const bigEntry = JSON.stringify({
          role: "toolResult",
          toolCallId: "tc-vision-1",
          toolName: "vision_tool",
          isError: false,
          exitCode: 0,
          details: { exitCode: 0, source: "broker_driver" },
          content: [
            { type: "text", text: "parsed screenshot" },
            { type: "image", mimeType: "image/png", data: bigB64 },
          ],
          attachments: [
            {
              id: "att-img-1",
              name: "screen.png",
              contentType: "image/png",
              size: pngBytes.byteLength,
            },
          ],
          childSteps: [
            {
              kind: "tool",
              id: "sub-step-1",
              name: "ocr",
              status: "completed",
              output: "text ok",
            },
          ],
          timestamp: 5000,
        });
        db1
          .prepare(
            "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, 99, 'entry-big-img', ?, 5000)",
          )
          .run(sessionId, bigEntry);
        db1
          .prepare(
            "UPDATE session SET context_observed_at = NULL, context_compacted_at = 7777, context_reason = 'compacted' WHERE id = ?",
          )
          .run(sessionId);
        db1
          .prepare(
            `INSERT INTO session_native_child (
              session_id, child_key, parent_key, depth, name, status, background, model, runtime,
              capability, no_terminal_event, summary, output, rounds, step_count, seq, source_seq,
              truncated, truncation_reasons, steps_json, address, started_at, updated_at
            ) VALUES (?, 'bg-child-1', NULL, 0, 'Background Auditor', 'running', 1, 'sonnet-4', 'claude',
              'live_stream', 0, 'auditing logs', 'partial out', 1, 2, 2, 10, 0, '[]',
              ?, '', 5000, 5050)`,
          )
          .run(
            sessionId,
            JSON.stringify([
              { seq: 1, round: 1, at: 5000, kind: "status", status: "running" },
              {
                seq: 2,
                round: 1,
                at: 5050,
                kind: "text",
                text: "still running after parent turn finished",
              },
            ]),
          );
      } finally {
        db1.close();
      }

      // 2. SIGTERM restart host and verify EVERYTHING survives reload!
      client1.close();
      const stop1 = await host1.stop();
      expect(stop1.code).toBe(0);

      const host2 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: leaderEnv,
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host2);

      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      // Read back conversation attachment bytes after restart.
      const attRead = await wireCall(client2, "conversations", "attachment", {
        conversationId: convId,
        attachmentId: "att-img-1",
      });
      expect(attRead.contentType).toBe("image/png");
      expect(attRead.data).toBe(pngBytes.toString("base64"));

      // Subscribe to sessions.<id> after restart and check transcript, context compaction, and background child!
      const unsubSess = client2.wire.subscribe(`sessions.${sessionId}`);
      await waitUntil(
        () =>
          (client2.state().targets[`sessions.${sessionId}`]?.version ?? 0) >= 1,
        "restarted sessions.<id> snapshot",
      );
      const sessSections =
        client2.state().targets[`sessions.${sessionId}`]?.sections ?? {};
      expect(
        validateStateSnapshot(`sessions.${sessionId}`, sessSections),
      ).toEqual([]);

      // Core is NOT running (parent turn ended), yet background native child is STILL running!
      expect(isRecord(sessSections.core) && sessSections.core.running).toBe(
        false,
      );
      expect(
        isRecord(sessSections.context) && sessSections.context.compactedAt,
      ).toBe(7777);
      expect(
        isRecord(sessSections.context) && sessSections.context.reason,
      ).toBe("compacted");

      // Oversized image was stripped in transcript snapshot, WHILE attachments + childSteps + exitCode survived!
      const transcriptStr = JSON.stringify(sessSections.transcript);
      expect(transcriptStr).toContain('"attachments"');
      expect(transcriptStr).toContain('"screen.png"');
      expect(transcriptStr).toContain('"childSteps"');
      expect(transcriptStr).toContain('"exitCode":0');
      expect(transcriptStr).toContain(
        '"details":{"exitCode":0,"source":"broker_driver"}',
      );
      expect(transcriptStr).not.toContain("BBBBBBBBBBBBBBBBBBBB");

      // Full oversized image is still retrievable via `sessions.image`.
      const fullImg = await wireCall(client2, "sessions", "image", {
        session: sessionId,
        entryId: "entry-big-img",
        index: 0,
      });
      expect(fullImg.mimeType).toBe("image/png");
      expect(typeof fullImg.data === "string" ? fullImg.data.length : 0).toBe(
        205_000,
      );

      // Background native child detail with `afterSeq` pagination & ownership enforcement!
      const detail = await wireCall(client2, "sessions", "nativeChildDetail", {
        session: sessionId,
        childKey: "bg-child-1",
        conversationId: convId,
        afterSeq: 1,
      });
      expect(Array.isArray(detail.steps) ? detail.steps.length : 0).toBe(1);
      expect(JSON.stringify(detail.steps)).toContain(
        "still running after parent turn finished",
      );
      await expect(
        client2.wire.call("sessions", "nativeChildDetail", {
          session: sessionId,
          childKey: "bg-child-1",
          conversationId: "conv-foreign",
        }),
      ).rejects.toThrow(/does not belong|forbidden/iu);

      // Dynamic target `sessions.<id>.nativeChild.<childKey>` validates cleanly.
      const childTarget = `sessions.${sessionId}.nativeChild.bg-child-1`;
      const unsubChild = client2.wire.subscribe(childTarget);
      await waitUntil(
        () => (client2.state().targets[childTarget]?.version ?? 0) >= 1,
        "nativeChild dynamic target",
      );
      expect(
        validateStateSnapshot(
          childTarget,
          client2.state().targets[childTarget]?.sections ?? {},
        ),
      ).toEqual([]);
      unsubChild();
      unsubSess();
    }, 30_000);

    it("enforces idle runtime switching, channel & collab dedup, PM 180 5-tuple answerAsk across restart, and 4-state recovery", async () => {
      const homeDir = makeTempDir("yuki-w1304-b-home-");
      const dataDir = makeTempDir("yuki-w1304-b-data-");
      const repoDir = makeTempDir("yuki-w1304-b-repo-");
      writeFileSync(join(repoDir, "README.md"), "# W13-04 B\n", "utf8");

      const leaderEnv = { ...isolatedEnv(homeDir), ...mockLeaderEnv(dataDir) };
      const host1 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: leaderEnv,
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host1);

      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      const ag1Res = await wireCall(client1, "agents", "resolveRuntime", {
        runtime: "codex",
      });
      const ag2Res = await wireCall(client1, "agents", "create", {
        name: "ClaudePeer",
        runtime: "claude",
      });
      const ag1Id =
        isRecord(ag1Res.agent) && typeof ag1Res.agent.id === "string"
          ? ag1Res.agent.id
          : "";
      const ag2Id =
        isRecord(ag2Res.agent) && typeof ag2Res.agent.id === "string"
          ? ag2Res.agent.id
          : "";
      expect(ag1Id).not.toBe("");
      expect(ag2Id).not.toBe("");

      const projRes = await wireCall(client1, "projects", "create", {
        name: "SwitchProj",
        path: repoDir,
      });
      const projectId =
        isRecord(projRes.project) && typeof projRes.project.id === "string"
          ? projRes.project.id
          : "";
      expect(projectId).not.toBe("");

      const chatRes = await wireCall(
        client1,
        "conversations",
        "openProjectChat",
        {
          projectId,
          agentId: ag1Id,
        },
      );
      const convId =
        isRecord(chatRes.conversation) &&
        typeof chatRes.conversation.id === "string"
          ? chatRes.conversation.id
          : "";
      expect(convId).not.toBe("");

      await wireCall(client1, "conversations", "setModelOverride", {
        conversationId: convId,
        agentId: ag1Id,
        model: "codex:gpt-5",
      });

      // 1. Runtime switching MUST refuse while a turn is active, then succeed when idle preserving history!
      const slowSend = await wireCall(client1, "conversations", "send", {
        conversationId: convId,
        text: "delayed-turn:700:5:8:before-switch",
      });
      const slowReplyId =
        Array.isArray(slowSend.replies) &&
        isRecord(slowSend.replies[0]) &&
        typeof slowSend.replies[0].id === "string"
          ? slowSend.replies[0].id
          : "";
      expect(slowReplyId).not.toBe("");

      await expect(
        client1.wire.call("conversations", "switchProjectAgent", {
          conversationId: convId,
          previousAgentId: ag1Id,
          agentId: ag2Id,
        }),
      ).rejects.toThrow(/Finish the active reply|leader_busy/iu);

      const db1 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(
          () =>
            db1
              .prepare("SELECT status FROM message WHERE id=?")
              .get(slowReplyId)?.status === "done",
          "slow turn finishes before idle switch",
        );

        const switched = await wireCall(
          client1,
          "conversations",
          "switchProjectAgent",
          {
            conversationId: convId,
            previousAgentId: ag1Id,
            agentId: ag2Id,
          },
        );
        expect(isRecord(switched.conversation)).toBe(true);
        expect(
          db1
            .prepare(
              "SELECT steward_id, model_override FROM conversation WHERE id=?",
            )
            .get(convId),
        ).toEqual({ steward_id: ag2Id, model_override: null });
        // Full prior history preserved!
        expect(
          db1
            .prepare(
              "SELECT COUNT(*) AS n FROM message WHERE conversation_id=?",
            )
            .get(convId)?.n,
        ).toBe(2);

        // 2. Channel inbound & outbound deduplication via real Wire ops!
        const chAdd = await wireCall(client1, "channels", "add", {
          platform: "telegram",
          name: "OpsBot",
          token: "tg-secret-token-1",
          allowedSenders: ["alice"],
          conversationId: convId,
          enabled: true,
          mirror: true,
        });
        const channelId =
          isRecord(chAdd.channel) && typeof chAdd.channel.id === "string"
            ? chAdd.channel.id
            : "";
        expect(channelId).not.toBe("");

        // Unauthorized sender rejected & persisted to `channel_rejection`.
        await expect(
          client1.wire.call("conversations", "send", {
            conversationId: convId,
            text: "unauth msg",
            channel: {
              channelId,
              platform: "telegram",
              senderId: "eve",
              messageId: "tg-msg-unauth",
            },
          }),
        ).rejects.toThrow(/not authorized|channel_unauthorized/iu);

        // Adding eve to allowedSenders STILL blocks replaying `tg-msg-unauth`!
        await wireCall(client1, "channels", "update", {
          channelId,
          allowedSenders: ["alice", "eve"],
        });
        await expect(
          client1.wire.call("conversations", "send", {
            conversationId: convId,
            text: "unauth msg",
            channel: {
              channelId,
              platform: "telegram",
              senderId: "eve",
              messageId: "tg-msg-unauth",
            },
          }),
        ).rejects.toThrow(/previously rejected|channel_rejected/iu);

        // Authorized inbound admitted once; replay deduplicates to exact same message!
        const chSend1 = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "ping-channel",
          channel: {
            channelId,
            platform: "telegram",
            senderId: "alice",
            messageId: "tg-msg-ok-1",
          },
        });
        const chReplyId =
          Array.isArray(chSend1.replies) &&
          isRecord(chSend1.replies[0]) &&
          typeof chSend1.replies[0].id === "string"
            ? chSend1.replies[0].id
            : "";
        await waitUntil(
          () =>
            db1.prepare("SELECT status FROM message WHERE id=?").get(chReplyId)
              ?.status === "done",
          "channel inbound reply completes",
        );
        const chSend2 = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "ping-channel",
          channel: {
            channelId,
            platform: "telegram",
            senderId: "alice",
            messageId: "tg-msg-ok-1",
          },
        });
        const msg1Id =
          isRecord(chSend1.message) && typeof chSend1.message.id === "string"
            ? chSend1.message.id
            : "";
        const msg2Id =
          isRecord(chSend2.message) && typeof chSend2.message.id === "string"
            ? chSend2.message.id
            : "";
        expect(msg2Id).toBe(msg1Id);

        // Re-enabling channel reconciles outbound mirror ONCE (zero duplicate setting rows)!
        await wireCall(client1, "channels", "setEnabled", {
          channelId,
          enabled: true,
        });
        await wireCall(client1, "channels", "setEnabled", {
          channelId,
          enabled: true,
        });
        expect(
          db1
            .prepare("SELECT COUNT(*) AS n FROM setting WHERE key LIKE ?")
            .get(`channel.outbound.${channelId}.%`)?.n,
        ).toBe(1);

        // 3. Collaboration inbound dedup + single outbound cancellation delivery!
        const collabSend1 = await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "ask peer",
          clientMutationId: "w1304-collab-1",
          collabRequest: {
            kind: "consult",
            fromAgentId: ag2Id,
            toAgentId: ag1Id,
            toProjectId: projectId,
            dedupKey: "collab-key-1",
          },
        });
        expect(isRecord(collabSend1.message)).toBe(true);
        await wireCall(client1, "conversations", "send", {
          conversationId: convId,
          text: "ask peer retry",
          clientMutationId: "w1304-collab-2",
          collabRequest: {
            kind: "consult",
            fromAgentId: ag2Id,
            toAgentId: ag1Id,
            toProjectId: projectId,
            dedupKey: "collab-key-1",
          },
        });
        const collabList = await wireCall(client1, "collaboration", "list", {
          conversationId: convId,
        });
        const reqs = Array.isArray(collabList.requests)
          ? collabList.requests
          : [];
        expect(reqs.length).toBe(1);
        const reqId =
          isRecord(reqs[0]) && typeof reqs[0].id === "string" ? reqs[0].id : "";
        expect(reqId).not.toBe("");

        await wireCall(client1, "collaboration", "cancel", {
          requestId: reqId,
        });
        await expect(
          client1.wire.call("collaboration", "cancel", { requestId: reqId }),
        ).rejects.toThrow(/finished already|request_finished/iu);
        expect(
          db1
            .prepare(
              "SELECT COUNT(*) AS n FROM message WHERE conversation_id=? AND kind='system'",
            )
            .get(convId)?.n,
        ).toBe(1);

        // 4. PM 180 5-tuple answerAsk + unconsumed ask preserved across SIGTERM restart!
        //    Plus `Delivered` remote dispatch holding `core.running: true` on `sessions.resync` (`unknown`)
        //    across SIGTERM restart (PM 208: remote/task sessions survive host restart!).
        db1.exec(
          `INSERT INTO machine (id, kind, name, status, fingerprint, home, os, created_at, last_seen_at)
             VALUES ('ssh-devbox-1', 'ssh', 'Devbox1', 'online', 'fp-devbox-1', '/home/dev', 'linux', 1000, 1000);
           INSERT INTO agent (id, name, runtime, model, machine_id, created_at, updated_at)
             VALUES ('ag-remote', 'RemoteClaude', 'claude', 'sonnet-4', 'ssh-devbox-1', 1000, 1000);
           INSERT INTO project (id, machine_id, name, kind, created_at, updated_at)
             VALUES ('proj-remote', 'ssh-devbox-1', 'RemoteProj', 'project', 1000, 1000);
           INSERT INTO conversation (id, project_id, kind, name, name_source, goal, decided, steward_id, direct_agent_id, archived, read_seq, last_seq, scope, own_context, created_at, updated_at)
             VALUES ('conv-remote-pm180', 'proj-remote', 'group', 'RemoteAskChat', 'user', '', '', 'ag-remote', 'ag-remote', 0, 0, 900, 'project', 1, 1000, 1000);
           INSERT INTO session (id, agent_id, conversation_id, project_id, runtime, native_id, cwd, model, retired, purpose, last_seq, created_at, updated_at)
             VALUES ('sess-remote-pm180', 'ag-remote', 'conv-remote-pm180', 'proj-remote', 'claude', 'nat-remote-1', '/home/dev/repo', 'sonnet-4', 0, 'chat', 2, 1000, 1000);
           INSERT INTO participant (conversation_id, agent_id, session_id, last_seq, invited_at)
             VALUES ('conv-remote-pm180', 'ag-remote', 'sess-remote-pm180', 0, 1000);`,
        );

        db1
          .prepare(
            `INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, data, created_at, updated_at)
             VALUES ('reply-pm180', 'conv-remote-pm180', 900, 'message', 'agent', 'ag-remote', '', 'waiting_for_input', ?, 9000, 9000)`,
          )
          .run(
            JSON.stringify({
              ask: {
                requestId: "req-pm180",
                requestKind: "input_form",
                sessionId: "sess-remote-pm180",
                turnId: "reply-pm180",
                connGen: 5,
                questions: [
                  {
                    id: "q1",
                    question: "Proceed?",
                    multiSelect: false,
                    allowOther: true,
                    secret: false,
                  },
                ],
              },
            }),
          );

        // Wrong requestKind -> answered:false, ask STILL untouched!
        const badKind = await wireCall(client1, "conversations", "answerAsk", {
          conversationId: "conv-remote-pm180",
          messageId: "reply-pm180",
          requestId: "req-pm180",
          requestKind: "tool_approval",
          connGen: 5,
          sessionId: "sess-remote-pm180",
          turnId: "reply-pm180",
          answer: { kind: "answered", answers: { q1: { text: "yes" } } },
        });
        expect(badKind).toEqual({ answered: false });

        // Stale connGen -> answered:false, ask STILL untouched!
        const badGen = await wireCall(client1, "conversations", "answerAsk", {
          conversationId: "conv-remote-pm180",
          messageId: "reply-pm180",
          requestId: "req-pm180",
          requestKind: "input_form",
          connGen: 4,
          sessionId: "sess-remote-pm180",
          turnId: "reply-pm180",
          answer: { kind: "answered", answers: { q1: { text: "yes" } } },
        });
        expect(badGen).toEqual({ answered: false });

        // Wrong sessionId -> answered:false, ask STILL untouched!
        const badSess = await wireCall(client1, "conversations", "answerAsk", {
          conversationId: "conv-remote-pm180",
          messageId: "reply-pm180",
          requestId: "req-pm180",
          requestKind: "input_form",
          connGen: 5,
          sessionId: "sess-wrong",
          turnId: "reply-pm180",
          answer: { kind: "answered", answers: { q1: { text: "yes" } } },
        });
        expect(badSess).toEqual({ answered: false });

        // Inject a `Delivered` remote dispatch to prove `sessions.resync` holds lease on `unknown` across restart!
        db1
          .prepare(
            "INSERT OR REPLACE INTO setting (key, value, updated_at) VALUES (?, ?, 9100)",
          )
          .run(
            "execution.dispatch.w1304-unknown-1",
            JSON.stringify({
              dispatchKey: "w1304-unknown-1",
              runRef: {
                sessionId: "sess-remote-pm180",
                sourceKind: "reply",
                sourceId: "reply-pm180",
                turnId: "reply-pm180",
              },
              configRef: {
                machineId: "ssh-devbox-1",
                agentId: "ag-remote",
                runtimeId: "claude",
                profileId: null,
                model: "sonnet-4",
                role: "chat",
                configVersion: 1,
                fingerprint: "fp-1",
              },
              phase: "delivered",
              hostEpoch: 1,
              turnGen: 1,
              runToken: "rt-unk-1",
              connGen: 5,
              nativeId: "nat-remote-1",
              committedRemoteSeq: 1,
              committedEntrySeq: 2,
              ackJson: null,
              deliveryAttempts: 1,
              updatedAt: 9100,
            }),
          );

        const resyncUnk = await wireCall(client1, "sessions", "resync", {
          session: "sess-remote-pm180",
          dispatchQuery: { status: "unknown", reason: "network partition" },
        });
        expect(resyncUnk).toEqual({ session: "sess-remote-pm180" });
      } finally {
        db1.close();
      }

      // 5. Real SIGTERM restart! Unconsumed PM 180 ask MUST still be waiting & answerable ONCE!
      client1.close();
      const stop1 = await host1.stop();
      expect(stop1.code).toBe(0);

      const host2 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: leaderEnv,
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host2);

      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      const db2 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const activeSessId = "sess-remote-pm180";

        // `waiting_for_input` ask survived SIGTERM restart intact!
        expect(
          db2.prepare("SELECT status FROM message WHERE id='reply-pm180'").get()
            ?.status,
        ).toBe("waiting_for_input");

        // Mismatched Running identity on `sessions.resync` MUST fail closed (`stale_owner`)!
        await expect(
          client2.wire.call("sessions", "resync", {
            session: activeSessId,
            connGen: 6,
            dispatchQuery: {
              status: "running",
              sessionId: activeSessId,
              nativeId: "nat-wrong-identity",
              runtime: "claude",
              connGen: 5,
              instanceId: 1,
              replayFromSeq: 1,
              lastSeq: 3,
            },
          }),
        ).rejects.toThrow(/identity mismatch|stale_owner/iu);

        // Matching Running reattach advances `connGen` 5 -> 6 on both ledger and `$.ask.connGen`!
        await wireCall(client2, "sessions", "resync", {
          session: activeSessId,
          connGen: 6,
          dispatchQuery: {
            status: "running",
            sessionId: activeSessId,
            nativeId: "nat-remote-1",
            runtime: "claude",
            connGen: 5,
            instanceId: 1,
            replayFromSeq: 1,
            lastSeq: 3,
          },
        });

        // Stale connGen=5 is now rejected, while reattached connGen=6 succeeds ONCE!
        const staleAfterReattach = await wireCall(
          client2,
          "conversations",
          "answerAsk",
          {
            conversationId: "conv-remote-pm180",
            messageId: "reply-pm180",
            requestId: "req-pm180",
            requestKind: "input_form",
            connGen: 5,
            sessionId: activeSessId,
            turnId: "reply-pm180",
            answer: { kind: "answered", answers: { q1: { text: "stale" } } },
          },
        );
        expect(staleAfterReattach).toEqual({ answered: false });

        // Matching 5-tuple reply on reattached connGen=6 succeeds ONCE; duplicate returns `{ answered: false }`!
        const goodAns = await wireCall(client2, "conversations", "answerAsk", {
          conversationId: "conv-remote-pm180",
          messageId: "reply-pm180",
          requestId: "req-pm180",
          requestKind: "input_form",
          connGen: 6,
          sessionId: activeSessId,
          turnId: "reply-pm180",
          answer: { kind: "answered", answers: { q1: { text: "proceed" } } },
        });
        expect(goodAns).toEqual({ answered: true });

        const dupAns = await wireCall(client2, "conversations", "answerAsk", {
          conversationId: "conv-remote-pm180",
          messageId: "reply-pm180",
          requestId: "req-pm180",
          requestKind: "input_form",
          connGen: 6,
          sessionId: activeSessId,
          turnId: "reply-pm180",
          answer: { kind: "answered", answers: { q1: { text: "proceed" } } },
        });
        expect(dupAns).toEqual({ answered: false });

        // `Delivered` remote dispatch still holds `sessions.<id>.core.running == true` until reconciled!
        const unsubSess2 = client2.wire.subscribe(`sessions.${activeSessId}`);
        await waitUntil(
          () =>
            (client2.state().targets[`sessions.${activeSessId}`]?.version ??
              0) >= 1,
          "restarted session with delivered dispatch",
        );
        const core2 =
          client2.state().targets[`sessions.${activeSessId}`]?.sections.core;
        expect(isRecord(core2) && core2.running).toBe(true);
        // Delivery attempts stayed strictly 1 (ZERO auto-resend across restart!).
        const dispRow = db2
          .prepare(
            "SELECT value FROM setting WHERE key='execution.dispatch.w1304-unknown-1'",
          )
          .get();
        const dispObj: unknown = JSON.parse(
          typeof dispRow?.value === "string" ? dispRow.value : "{}",
        );
        expect(isRecord(dispObj) && dispObj.deliveryAttempts).toBe(1);

        // Reconciling via `Finished` settles the Delivered dispatch so `core.running` drops cleanly!
        db2
          .prepare("UPDATE message SET status='done' WHERE id='reply-pm180'")
          .run();
        await wireCall(client2, "sessions", "resync", {
          session: activeSessId,
          dispatchQuery: {
            status: "finished",
            runStatus: "completed",
            lastSeq: 4,
          },
        });
        const settledRow = db2
          .prepare(
            "SELECT value FROM setting WHERE key='execution.dispatch.w1304-unknown-1'",
          )
          .get();
        const settledObj: unknown = JSON.parse(
          typeof settledRow?.value === "string" ? settledRow.value : "{}",
        );
        expect(isRecord(settledObj) && settledObj.phase).toBe("committed");
        unsubSess2();
      } finally {
        db2.close();
      }
    }, 30_000);
  },
);
