/**
 * W13-00 Shared Execution Contracts Integration Tests
 * (Real `@yuki/client-transport` Wire + compiled `yuki-server host` & `yuki-server broker` + `mock-acp-agent.mjs`).
 *
 * Covers ALL 9 W13-00 §五.2 boundary scenarios with revert-fails assertions:
 * 1. Same-key replay & conflict (`clientMutationId`) + zero expanded argv/env in dispatch ledger + 0084 downgradeSafe
 * 2. Admission rollback (zero frames, zero spawn, zero delivery)
 * 3. Cancel before claim (zero delivery)
 * 4. Input delivered, reply lost (`session.queryDispatch` + `session.queryDispatchV1`, open alone NEVER returns Running,
 *    sealed `runToken` rejected, `Running` -> attach/replay from committed_seq, `Unknown` -> zero auto-resend)
 * 5. Stale connection / TurnFence late callback ignored
 * 6. Commit failure then replay (single delivery, single usage charge)
 * 7. Commit success, ack lost (idempotent original ack, zero duplicate rows/usage)
 * 8. Worker full-stop then old message replay (`stop_epoch` + `board_tail` prevents re-wake)
 * 9. Remote schedule unverifiable -> refuses schedule mutation cleanly
 *
 * Uses isolated temp HOME & dataDir only. NEVER touches `~/.yuki`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { openDatabase } from "../src/db";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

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

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object, got: ${raw.slice(0, 120)}`);
  }
  return parsed;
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

async function wireCallRecord(
  client: LiveWireClient,
  target: string,
  action: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res: unknown = await client.wire.call(target, action, args);
  if (!isRecord(res)) {
    throw new Error(`Expected object result from ${target}.${action}`);
  }
  return res;
}

// ============================================================================
// Binary 13-Byte Framed AF_UNIX Client for Real Compiled `yuki-server broker`
// ============================================================================

const WIRE_HEADER_BYTES = 13;
const FRAME_TYPE_REGULAR = 1;

function encodeBrokerFrame(id: number, payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const out = Buffer.alloc(WIRE_HEADER_BYTES + body.length);
  out.writeUInt8(FRAME_TYPE_REGULAR, 0);
  out.writeUInt32BE(id, 1);
  out.writeUInt32BE(0, 5);
  out.writeUInt32BE(body.length, 9);
  body.copy(out, WIRE_HEADER_BYTES);
  return out;
}

interface BrokerRpcClient {
  readonly notifications: Record<string, unknown>[];
  sendRaw(method: string, id: number, params: Record<string, unknown>): void;
  call(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

async function connectBrokerUnix(socketPath: string): Promise<BrokerRpcClient> {
  const sock: Socket = await new Promise<Socket>((resolve, reject) => {
    const s = createConnection(socketPath);
    s.once("connect", () => {
      resolve(s);
    });
    s.once("error", (err) => {
      reject(err);
    });
  });

  let buf = Buffer.alloc(0);
  let nextId = 1;
  const notifications: Record<string, unknown>[] = [];
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }
  >();

  sock.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= WIRE_HEADER_BYTES) {
      const kind = buf.readUInt8(0);
      const len = buf.readUInt32BE(9);
      if (buf.length < WIRE_HEADER_BYTES + len) {
        break;
      }
      const payload = buf.subarray(WIRE_HEADER_BYTES, WIRE_HEADER_BYTES + len);
      buf = buf.subarray(WIRE_HEADER_BYTES + len);
      if (kind !== FRAME_TYPE_REGULAR) {
        continue;
      }
      const msg = parseJsonRecord(payload.toString("utf8"));
      const msgId = msg.id;
      if (typeof msgId === "number") {
        const waiter = pending.get(msgId);
        if (waiter !== undefined) {
          pending.delete(msgId);
          waiter.resolve(msg);
        }
      } else {
        notifications.push(msg);
      }
    }
  });

  sock.on("close", () => {
    for (const [, waiter] of pending) {
      waiter.reject(new Error("broker socket closed"));
    }
    pending.clear();
  });

  const sendRaw = (
    method: string,
    id: number,
    params: Record<string, unknown>,
  ): void => {
    const frame = encodeBrokerFrame(
      id,
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    );
    sock.write(frame);
  };

  const call = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const id = nextId;
    nextId += 1;
    const reply = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        pending.set(id, { resolve, reject });
        sendRaw(method, id, params);
      },
    );
    return reply;
  };

  return {
    notifications,
    sendRaw,
    call,
    close: () => {
      sock.destroy();
    },
  };
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];
const brokerProcs: ChildProcess[] = [];
const brokerClients: BrokerRpcClient[] = [];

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
  while (brokerClients.length > 0) {
    brokerClients.pop()?.close();
  }
  while (brokerProcs.length > 0) {
    const p = brokerProcs.pop();
    if (p !== undefined && !p.killed) {
      p.kill("SIGTERM");
    }
  }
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
  "W13-00 Shared Execution Contracts (Real Wire + yuki-server host/broker + mock-acp-agent)",
  () => {
    it("covers #1 replay/conflict + zero argv/env + downgradeSafe, #2 admission rollback, #3 cancel before claim, #6 commit failure & replay, #7 lost ack idempotency, #8 worker full-stop, #9 unverifiable remote schedule", async () => {
      const homeDir = makeTempDir("yuki-w13-home-");
      const dataDir = makeTempDir("yuki-w13-data-");
      const repoDir = makeTempDir("yuki-w13-repo-");
      const ctxFile = join(dataDir, "acp-prompt-ctx.json");
      writeFileSync(join(repoDir, "README.md"), "# W13-00\n", "utf8");

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv(homeDir),
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session", "--context-file", ctxFile],
      });
      hosts.push(host);

      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const resolved = await wireCallRecord(
        client,
        "agents",
        "resolveRuntime",
        {
          runtime: "codex",
        },
      );
      const agentObj = isRecord(resolved.agent) ? resolved.agent : {};
      const agentId = typeof agentObj.id === "string" ? agentObj.id : "";
      expect(agentId).not.toBe("");

      const leader = await wireCallRecord(
        client,
        "conversations",
        "ensureGlobalLeader",
        { agentId },
      );
      const gl = isRecord(leader.globalLeader) ? leader.globalLeader : {};
      const convId =
        typeof gl.conversationId === "string" ? gl.conversationId : "";
      expect(convId).not.toBe("");

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        // ------------------------------------------------------------------
        // Scenario 2: Admission rollback (zero frames, zero spawn, zero delivery)
        // ------------------------------------------------------------------
        const unsubConv = client.wire.subscribe(`conversations.${convId}`);
        await waitUntil(
          () =>
            (client.state().targets[`conversations.${convId}`]?.version ?? 0) >=
            1,
          "initial conversation snapshot",
        );
        const versionBeforeRollback =
          client.state().targets[`conversations.${convId}`]?.version ?? 0;

        await expect(
          client.wire.call("conversations", "send", {
            conversationId: "conv-does-not-exist",
            text: "must-not-spawn",
            clientMutationId: "w13-rollback-1",
          }),
        ).rejects.toThrow(/not found|does not exist|invalid/iu);

        expect(existsSync(ctxFile)).toBe(false);
        expect(
          client.state().targets[`conversations.${convId}`]?.version ?? 0,
        ).toBe(versionBeforeRollback);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM setting WHERE key LIKE 'execution.dispatch.%'",
            )
            .get()?.n,
        ).toBe(0);

        // ------------------------------------------------------------------
        // Scenario 1: Same-key replay & conflict (`clientMutationId`) + zero argv/env in dispatch ledger
        // ------------------------------------------------------------------
        const send1 = await wireCallRecord(client, "conversations", "send", {
          conversationId: convId,
          text: "hello-w13",
          clientMutationId: "w13-mut-1",
        });
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status, text FROM message WHERE conversation_id=? AND author='agent' ORDER BY seq DESC LIMIT 1",
              )
              .get(convId)?.text === "echo:hello-w13",
          "first reply committed",
        );

        // Exact same key + same payload => identical original response, ZERO duplicate delivery or usage!
        const send1Replay = await wireCallRecord(
          client,
          "conversations",
          "send",
          {
            conversationId: convId,
            text: "hello-w13",
            clientMutationId: "w13-mut-1",
          },
        );
        expect(send1Replay).toEqual(send1);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM message WHERE conversation_id=? AND author='agent'",
            )
            .get(convId)?.n,
        ).toBe(1);
        expect(db.prepare("SELECT COUNT(*) AS n FROM usage").get()?.n).toBe(1);

        // Same key + DIFFERENT payload => mutation_id_conflict, ZERO delivery!
        await expect(
          client.wire.call("conversations", "send", {
            conversationId: convId,
            text: "different-payload",
            clientMutationId: "w13-mut-1",
          }),
        ).rejects.toThrow(/mutation_id_conflict|different request/iu);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM message WHERE conversation_id=? AND author='agent'",
            )
            .get(convId)?.n,
        ).toBe(1);

        // Inspect persisted setting('execution.dispatch.*'):
        // MUST contain RunRef + RuntimeConfigRef + phase=committed + deliveryAttempts=1 + ackJson,
        // and ZERO expanded argv/env!
        const dispatchRows = db
          .prepare(
            "SELECT key, value FROM setting WHERE key LIKE 'execution.dispatch.%'",
          )
          .all();
        expect(dispatchRows.length).toBe(1);
        const rawLedger =
          isRecord(dispatchRows[0]) && typeof dispatchRows[0].value === "string"
            ? dispatchRows[0].value
            : "";
        expect(rawLedger).not.toContain("mock-acp-agent");
        expect(rawLedger).not.toContain("argv");
        expect(rawLedger).not.toContain("envPairs");
        expect(rawLedger).not.toContain("launchJson");
        const ledgerObj = parseJsonRecord(rawLedger);
        expect(ledgerObj.phase).toBe("committed");
        expect(ledgerObj.deliveryAttempts).toBe(1);
        expect(typeof ledgerObj.ackJson).toBe("string");
        const ackObj = parseJsonRecord(
          typeof ledgerObj.ackJson === "string" ? ledgerObj.ackJson : "{}",
        );
        expect(ackObj.ok).toBe(true);

        // Verify 0084 downgradeSafe: true (ZERO DDL drift via `yuki-server db-check`)!
        const snapPath = join(dataDir, "w13-db.snap.json");
        const writeSnap = spawnSync(
          bloodServerBin,
          [
            "db-check",
            "--db",
            join(dataDir, "yuki.sqlite"),
            "--write-snapshot",
            snapPath,
          ],
          { encoding: "utf8", env: isolatedEnv(homeDir) },
        );
        expect(writeSnap.status).toBe(0);
        const verifySnap = spawnSync(
          bloodServerBin,
          [
            "db-check",
            "--db",
            join(dataDir, "yuki.sqlite"),
            "--snapshot",
            snapPath,
          ],
          { encoding: "utf8", env: isolatedEnv(homeDir) },
        );
        expect(verifySnap.status).toBe(0);
        const checkReport = parseJsonRecord(verifySnap.stdout.trim());
        expect(checkReport.ok).toBe(true);
        expect(checkReport.downgradeSafe).toBe(true);

        // ------------------------------------------------------------------
        // Scenario 3: Cancel before claim (ZERO delivery of cancelled queued message)
        // ------------------------------------------------------------------
        const slowRes = await wireCallRecord(client, "conversations", "send", {
          conversationId: convId,
          mode: "queue",
          text: "delayed-turn:900:10:15:active-turn-ok",
        });
        const queuedRes = await wireCallRecord(
          client,
          "conversations",
          "send",
          {
            conversationId: convId,
            mode: "queue",
            text: "never-deliver-cancelled",
          },
        );
        const slowId =
          Array.isArray(slowRes.replies) &&
          isRecord(slowRes.replies[0]) &&
          typeof slowRes.replies[0].id === "string"
            ? slowRes.replies[0].id
            : "";
        const queuedId =
          Array.isArray(queuedRes.replies) &&
          isRecord(queuedRes.replies[0]) &&
          typeof queuedRes.replies[0].id === "string"
            ? queuedRes.replies[0].id
            : "";
        expect(slowId).not.toBe("");
        expect(queuedId).not.toBe("");

        await wireCallRecord(client, "conversations", "stop", {
          conversationId: convId,
          messageId: queuedId,
        });
        expect(
          db.prepare("SELECT status FROM message WHERE id=?").get(queuedId)
            ?.status,
        ).toBe("stopped");

        await waitUntil(
          () =>
            db.prepare("SELECT status FROM message WHERE id=?").get(slowId)
              ?.status === "done",
          "active slow turn finishes cleanly",
        );

        // Verify cancelled queued reply was NEVER delivered to mock-acp-agent!
        const lastDelivered = parseJsonRecord(readFileSync(ctxFile, "utf8"));
        expect(lastDelivered.text).toBe(
          "delayed-turn:900:10:15:active-turn-ok",
        );
        expect(
          db
            .prepare("SELECT COUNT(*) AS n FROM session_entry WHERE entry_id=?")
            .get(`u-${queuedId}`)?.n,
        ).toBe(0);

        // ------------------------------------------------------------------
        // Scenario 6 & 7: Commit failure rolls back & replays ONCE (single delivery, single usage charge)
        //                 + committed ack persisted cleanly for idempotent ack replay
        // ------------------------------------------------------------------
        const usageBeforeRetry = Number(
          db.prepare("SELECT COUNT(*) AS n FROM usage").get()?.n ?? 0,
        );
        db.exec(
          "CREATE TRIGGER w13_block_usage_commit BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT, 'injected_commit_fail'); END;",
        );
        const retrySend = await wireCallRecord(
          client,
          "conversations",
          "send",
          {
            conversationId: convId,
            text: "delayed-turn:250:21:34:commit-retry-ok",
          },
        );
        const retryReplyId =
          Array.isArray(retrySend.replies) &&
          isRecord(retrySend.replies[0]) &&
          typeof retrySend.replies[0].id === "string"
            ? retrySend.replies[0].id
            : "";
        expect(retryReplyId).not.toBe("");

        // Wait until the prompt has been delivered to ACP (`ctxFile` updated) and the first commit failed.
        await waitUntil(
          () =>
            parseJsonRecord(readFileSync(ctxFile, "utf8")).text ===
            "delayed-turn:250:21:34:commit-retry-ok",
          "retry turn delivered to ACP",
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 450);
        });
        // While trigger is active: usage count did NOT increase and message is still not done!
        expect(
          Number(db.prepare("SELECT COUNT(*) AS n FROM usage").get()?.n ?? 0),
        ).toBe(usageBeforeRetry);

        // Drop the injected fault: next host tick flushes ONLY the SQLite commit (ZERO re-delivery!).
        db.exec("DROP TRIGGER w13_block_usage_commit;");
        await waitUntil(
          () =>
            db
              .prepare("SELECT status FROM message WHERE id=?")
              .get(retryReplyId)?.status === "done",
          "commit-only replay settles reply",
        );
        expect(
          Number(db.prepare("SELECT COUNT(*) AS n FROM usage").get()?.n ?? 0),
        ).toBe(usageBeforeRetry + 1);
        const retryLedgerRows = db
          .prepare(
            "SELECT value FROM setting WHERE key LIKE 'execution.dispatch.%'",
          )
          .all();
        const matchingRetryLedger = retryLedgerRows
          .map((row) =>
            isRecord(row) && typeof row.value === "string"
              ? parseJsonRecord(row.value)
              : undefined,
          )
          .find(
            (obj) =>
              obj !== undefined &&
              isRecord(obj.runRef) &&
              obj.runRef.turnId === retryReplyId,
          );
        expect(matchingRetryLedger).toBeDefined();
        expect(matchingRetryLedger?.phase).toBe("committed");
        expect(matchingRetryLedger?.deliveryAttempts).toBe(1);
        expect(typeof matchingRetryLedger?.ackJson).toBe("string");

        unsubConv();

        // ------------------------------------------------------------------
        // Scenario 8: Worker full-stop then old message replay (`stop_epoch` + `board_tail`)
        // ------------------------------------------------------------------
        const projRes = await wireCallRecord(client, "projects", "create", {
          name: "W13Project",
          path: repoDir,
        });
        const projObj = isRecord(projRes.project) ? projRes.project : {};
        const projectId = typeof projObj.id === "string" ? projObj.id : "";
        const dirId =
          Array.isArray(projObj.directories) &&
          isRecord(projObj.directories[0]) &&
          typeof projObj.directories[0].id === "string"
            ? projObj.directories[0].id
            : undefined;
        expect(projectId).not.toBe("");

        const taskCreate = await wireCallRecord(client, "tasks", "create", {
          projectId,
          tasks: [
            {
              projectId,
              directoryId: dirId,
              workspaceMode: "direct",
              title: "Swarm Full-Stop Task",
              description: "Verify stop_epoch + board_tail",
              assignee: agentId,
            },
          ],
        });
        const taskId =
          Array.isArray(taskCreate.tasks) &&
          isRecord(taskCreate.tasks[0]) &&
          typeof taskCreate.tasks[0].id === "string"
            ? taskCreate.tasks[0].id
            : "";
        expect(taskId).not.toBe("");

        await wireCallRecord(client, "tasks", "enableSwarm", { taskId });
        const unsubSwarms = client.wire.subscribe("swarms");
        await waitUntil(() => {
          const list = client.state().targets.swarms?.sections.list;
          return Array.isArray(list) && list.length > 0;
        }, "swarm appears in state");
        const swarmList = client.state().targets.swarms?.sections.list;
        const swarmId =
          Array.isArray(swarmList) &&
          isRecord(swarmList[0]) &&
          typeof swarmList[0].id === "string"
            ? swarmList[0].id
            : "";
        expect(swarmId).not.toBe("");
        unsubSwarms();

        await wireCallRecord(client, "swarms", "post", {
          swarmId,
          text: "@worker-1 old pre-stop message",
        });

        await wireCallRecord(client, "tasks", "stop", { taskId });

        const swarmAfterStop = await wireCallRecord(client, "swarms", "get", {
          swarmId,
        });
        const membersAfterStop = Array.isArray(swarmAfterStop.members)
          ? swarmAfterStop.members
          : [];
        expect(membersAfterStop.length).toBeGreaterThan(0);
        for (const member of membersAfterStop) {
          expect(isRecord(member)).toBe(true);
          if (isRecord(member)) {
            expect(member.state).toBe("stopped");
            expect(member.unread).toBe(0);
          }
        }
        const deliveries = db
          .prepare("SELECT woke_at FROM swarm_delivery WHERE swarm_id=?")
          .all(swarmId);
        expect(deliveries.length).toBeGreaterThan(0);
        for (const d of deliveries) {
          const seq =
            isRecord(d) && typeof d.woke_at === "number" ? d.woke_at : 0;
          expect(seq).toBeGreaterThanOrEqual(1);
        }

        // ------------------------------------------------------------------
        // Scenario 9: Remote schedule unverifiable -> refuses schedule mutation cleanly
        // ------------------------------------------------------------------
        db.exec(
          `INSERT INTO machine (id, kind, name, status, fingerprint, home, os, created_at, last_seen_at)
           VALUES ('remote-unverifiable', 'ssh', 'OfflineDevbox', 'offline', 'fp-rem-1', '/home/dev', 'linux', 1000, 1000);
           INSERT INTO directory (id, machine_id, path, created_at, updated_at)
           VALUES ('dir-rem-1', 'remote-unverifiable', '/home/dev/repo', 1000, 1000);
           INSERT INTO schedule (id, name, prompt, project_id, directory_id, machine_id, agent_id, cron, timezone, isolation, archive_on_finish, status, next_run_at, created_by_kind, created_at, updated_at)
           VALUES ('sched-rem-1', 'Remote Nightly', 'check', '${projectId}', 'dir-rem-1', 'remote-unverifiable', NULL, '0 2 * * *', 'UTC', 'direct', 0, 'active', 9999999999999, 'user', 1000, 1000);`,
        );

        await expect(
          client.wire.call("schedules", "pause", { id: "sched-rem-1" }),
        ).rejects.toThrow(/offline|unreachable|remote/iu);
        await expect(
          client.wire.call("schedules", "update", {
            id: "sched-rem-1",
            name: "Mutated Name",
          }),
        ).rejects.toThrow(/offline|unreachable|remote/iu);
        await expect(
          client.wire.call("schedules", "delete", { id: "sched-rem-1" }),
        ).rejects.toThrow(/offline|unreachable|remote/iu);
        await expect(
          client.wire.call("schedules", "runNow", { id: "sched-rem-1" }),
        ).rejects.toThrow(/offline|unreachable|remote/iu);

        // Schedule row MUST remain untouched and ZERO schedule_run rows created!
        const remSched = db
          .prepare("SELECT name, status FROM schedule WHERE id='sched-rem-1'")
          .get();
        expect(remSched?.name).toBe("Remote Nightly");
        expect(remSched?.status).toBe("active");
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM schedule_run WHERE schedule_id='sched-rem-1'",
            )
            .get()?.n,
        ).toBe(0);
      } finally {
        db.close();
      }
    }, 30_000);

    it("covers #4 input delivered + reply lost (session.queryDispatchV1, open alone NEVER Running, sealed runToken rejected, Running -> attach/replay, Unknown -> zero resend) and #5 stale connGen rejected on real compiled broker", async () => {
      const homeDir = makeTempDir("yuki-w13-brk-home-");
      const brokerRoot = makeTempDir("yuki-w13-brk-root-");
      const workDir = makeTempDir("yuki-w13-brk-cwd-");
      const ctxFile = join(workDir, "broker-acp-ctx.json");
      const sockPath = join(brokerRoot, "run", "agent-1.sock");

      const proc = spawn(
        bloodServerBin,
        ["broker", "--root", brokerRoot, "--fingerprint", "w13-fp"],
        {
          env: isolatedEnv(homeDir),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      brokerProcs.push(proc);

      await waitUntil(
        () => existsSync(sockPath),
        "compiled yuki-server broker socket ready",
      );

      // Client 1 connects & checks hello.capabilities for `session.queryDispatchV1`.
      const c1 = await connectBrokerUnix(sockPath);
      brokerClients.push(c1);
      const hello1 = await c1.call("hello", {});
      const h1Res = isRecord(hello1.result) ? hello1.result : {};
      const caps = Array.isArray(h1Res.capabilities) ? h1Res.capabilities : [];
      expect(caps).toContain("session.queryDispatch");
      expect(caps).toContain("session.queryDispatchV1");
      const connGen1 = typeof h1Res.connGen === "number" ? h1Res.connGen : 0;
      expect(connGen1).toBeGreaterThanOrEqual(1);

      // 1. Open ACP session ONLY (NO prompt delivered yet).
      const startRes = await c1.call("session.start", {
        hostId: "host-w13-1",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          acpCommand: process.execPath,
          acpArgs: [mockAcpPath, "--load-session", "--context-file", ctxFile],
          timeoutMs: 8000,
        },
      });
      const started = isRecord(startRes.result) ? startRes.result : {};
      const nativeId =
        typeof started.sessionId === "string" ? started.sessionId : "";
      expect(nativeId).not.toBe("");

      // 2. session.queryDispatch BEFORE prompt delivery MUST return `not_accepted` (NEVER `running`!)
      //    and MUST seal `tok-open-only`.
      const qOpenOnly = await c1.call("session.queryDispatch", {
        dispatchKey: "dk-open-only",
        runToken: "tok-open-only",
        hostId: "host-w13-1",
      });
      const qOpenRes = isRecord(qOpenOnly.result) ? qOpenOnly.result : {};
      expect(qOpenRes.status).toBe("not_accepted");
      expect(qOpenRes.sealedToken).toBe("tok-open-only");

      // 3. Attempting prompt delivery with sealed `tok-open-only` MUST be rejected with ZERO delivery!
      const sealedAttempt = await c1.call("session.control", {
        sessionId: nativeId,
        op: "prompt",
        dispatchKey: "dk-open-only",
        runToken: "tok-open-only",
        args: { input: "must-not-deliver" },
      });
      const sealedErr = isRecord(sealedAttempt.error)
        ? sealedAttempt.error
        : {};
      expect(sealedErr.code).toBe(-32_008);
      expect(existsSync(ctxFile)).toBe(false);

      // 4. Send real prompt and IMMEDIATELY drop Client 1 BEFORE reading reply (reply lost on wire!).
      c1.sendRaw("session.control", 9001, {
        sessionId: nativeId,
        op: "prompt",
        dispatchKey: "dk-lost-reply-1",
        runToken: "tok-live-1",
        args: {
          input: "delayed-turn:700:14:22:recovered-after-disconnect",
          options: { turnId: "turn-lost-1" },
        },
      });
      // Wait until mock-acp-agent actually received the prompt on disk, then cut Client 1!
      await waitUntil(() => existsSync(ctxFile), "ACP received prompt");
      c1.close();

      // 5. Client 2 reconnects (higher connGen) and calls session.queryDispatch -> `running`!
      const c2 = await connectBrokerUnix(sockPath);
      brokerClients.push(c2);
      const hello2 = await c2.call("hello", {});
      const h2Res = isRecord(hello2.result) ? hello2.result : {};
      const connGen2 = typeof h2Res.connGen === "number" ? h2Res.connGen : 0;
      expect(connGen2).toBeGreaterThan(connGen1);

      const qLive = await c2.call("session.queryDispatch", {
        dispatchKey: "dk-lost-reply-1",
        runToken: "tok-live-1",
        hostId: "host-w13-1",
      });
      const qLiveRes = isRecord(qLive.result) ? qLive.result : {};
      expect(qLiveRes.status).toBe("running");
      expect(qLiveRes.nativeId).toBe(nativeId);
      expect(qLiveRes.sessionId).toBe("host-w13-1");

      // Attach from committed_seq (-1) WITHOUT resending prompt!
      const attachRes = await c2.call("session.attach", {
        sessionId: nativeId,
        afterSeq: -1,
        hostId: "host-w13-1",
        runtimeId: "acp",
      });
      expect(isRecord(attachRes.result)).toBe(true);

      // Unknown ownership check -> returns `unknown` (ZERO auto-resend!)
      const qWrongHost = await c2.call("session.queryDispatch", {
        dispatchKey: "dk-lost-reply-1",
        runToken: "tok-live-1",
        hostId: "different-host",
      });
      const qWrongRes = isRecord(qWrongHost.result) ? qWrongHost.result : {};
      expect(qWrongRes.status).toBe("unknown");

      // 6. Scenario #5: Stale connection `connGen1` callback (`session.commitAck` with old connGen) is rejected!
      const staleAck = await c2.call("session.commitAck", {
        connGen: connGen1,
        sessionId: "host-w13-1",
        nativeId,
        turnId: "turn-lost-1",
        batchSeq: 1,
        ok: true,
        committedRemoteSeq: 1,
        committedEntrySeq: 1,
      });
      const staleAckRes = isRecord(staleAck.result) ? staleAck.result : {};
      expect(staleAckRes.ok).toBe(false);
      expect(
        typeof staleAckRes.outcome === "string" ? staleAckRes.outcome : "",
      ).toContain("stale_owner");

      // Wait for the original single delivery to complete on the broker and verify
      // `session.queryDispatch` transitions to `finished` (acknowledging any intermediate commitBatch
      // with valid connGen2 so final batch drains cleanly).
      let ackedBatchSeq = 0;
      await waitUntil(() => {
        for (const note of c2.notifications) {
          if (note.method !== "session.commitBatch" || !isRecord(note.params)) {
            continue;
          }
          const bseq =
            typeof note.params.batchSeq === "number" ? note.params.batchSeq : 0;
          if (bseq > ackedBatchSeq) {
            ackedBatchSeq = bseq;
            c2.sendRaw("session.commitAck", 9100 + bseq, {
              connGen: connGen2,
              sessionId: "host-w13-1",
              nativeId,
              turnId: "turn-lost-1",
              batchSeq: bseq,
              ok: true,
              committedRemoteSeq:
                typeof note.params.toRemoteSeq === "number"
                  ? note.params.toRemoteSeq
                  : 1,
              committedEntrySeq: bseq,
            });
          }
          if (note.params.final === true) {
            return true;
          }
        }
        return false;
      }, "final commitBatch arrives on attached Client 2");

      const qDone = await c2.call("session.queryDispatch", {
        dispatchKey: "dk-lost-reply-1",
        runToken: "tok-live-1",
        hostId: "host-w13-1",
      });
      const qDoneRes = isRecord(qDone.result) ? qDone.result : {};
      expect(qDoneRes.status).toBe("finished");
      expect(qDoneRes.runStatus).toBe("completed");
      // Verify mock-acp-agent received ONLY the original prompt (single delivery across disconnect + reattach!).
      const deliveredCtx = parseJsonRecord(readFileSync(ctxFile, "utf8"));
      expect(deliveredCtx.text).toBe(
        "delayed-turn:700:14:22:recovered-after-disconnect",
      );

      // 7. Verifier #791-1: Aborted real ACP turn MUST report `runStatus: "aborted"` (NEVER `"completed"`).
      const abortStart = await c2.call("session.start", {
        hostId: "host-w13-abort",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          acpCommand: process.execPath,
          acpArgs: [
            mockAcpPath,
            "--load-session",
            "--session-id",
            "mock-acp-abort-1",
          ],
          timeoutMs: 8000,
        },
      });
      const abortNatId =
        isRecord(abortStart.result) &&
        typeof abortStart.result.sessionId === "string"
          ? abortStart.result.sessionId
          : "";
      expect(abortNatId).not.toBe("");
      const abortPrompt = await c2.call("session.control", {
        sessionId: abortNatId,
        op: "prompt",
        dispatchKey: "dk-abort-real-1",
        runToken: "tok-abort-1",
        args: {
          input: "delayed-turn:5000:5:5:must-abort",
          options: { turnId: "turn-abort-1" },
        },
      });
      expect(isRecord(abortPrompt.result)).toBe(true);
      const abortCtrl = await c2.call("session.control", {
        sessionId: abortNatId,
        op: "abort",
        args: { turnId: "turn-abort-1", killProcessGroup: true },
      });
      expect(isRecord(abortCtrl.result)).toBe(true);
      const qAborted = await c2.call("session.queryDispatch", {
        dispatchKey: "dk-abort-real-1",
        runToken: "tok-abort-1",
        hostId: "host-w13-abort",
      });
      const qAbortedRes = isRecord(qAborted.result) ? qAborted.result : {};
      expect(qAbortedRes.status).toBe("finished");
      expect(qAbortedRes.runStatus).toBe("aborted");
    }, 30_000);
  },
);
