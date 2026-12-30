/**
 * Wave 11B Real Client Bootstrap Parity Test (`@yuki/client-transport` `Wire` <-> live `yuki-server host`).
 *
 * Proves that a real Yuki client can boot cleanly against standalone Blood Host with ZERO Node Host
 * and ZERO schema drift:
 * 1. `hello.ops` == exact 292 canonical static ops (`agents.resolveRuntime` present so `<Onboard />` never traps).
 * 2. All 16 Eager `hello.state` targets validate with 0 TypeChecker errors (`runtime-schema-validator.ts`).
 * 3. Full Global Leader & workspace flow:
 *    `agents.resolveRuntime` -> `agents.create` -> `conversations.ensureGlobalLeader` -> `conversations.send` ->
 *    `projects.create` -> `tasks.create` -> `taskWorkspace.status` -> `taskWorkspace.terminalOpen` /
 *    `terminalAttach` / `terminalClose` -> `tasks.enableSwarm` -> `swarms.post` -> `relay.status` ->
 *    `attachments.putChunk` + HTTP `GET`/`HEAD /attachments/<id>` (sandbox + nosniff).
 * 4. Clean `SIGTERM` restart + reconnect + `sessions.resync` + reactive state push validation.
 * 5. EVERY op result and EVERY static/dynamic state snapshot validates against `runtime-schema-validator.ts` (0 errors).
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { OPERATION_ACTIONS } from "@yuki/client-contracts";
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  validateOperationResult,
  validateStateSnapshot,
} from "../../../packages/client-contracts/test/runtime-schema-validator";
import { mockLeaderEnv } from "./fixtures/blood-cli";
import { openDatabase } from "./host-database";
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

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface LiveWireClient {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  close(): void;
}

function join(...parts: readonly string[]): string {
  return parts.join("/").replaceAll(/\/+/gu, "/");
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
      ws.addEventListener("open", () => {
        events.open();
      });
      ws.addEventListener("message", (event) => {
        const text = decodeWsPayload(event.data);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.addEventListener("close", () => {
        events.close();
      });
      ws.addEventListener("error", () => {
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
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

const CANONICAL_OP_SET = new Set<string>(
  Object.entries(OPERATION_ACTIONS).flatMap(([target, actions]) =>
    actions.map((action) => `${target}.${action}`),
  ),
);

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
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
  "Wave 11B Client Bootstrap Parity (Real @yuki/client-transport Wire <-> Live yuki-server host)",
  () => {
    it.each([true, false])(
      "executes queued tasks and manual schedules with a configured adapter=%s",
      async (configured) => {
        const dataDir = makeTempDir("ys-jobs-");
        const repoDir = makeTempDir("ys-repo-");
        const host = await launchStandaloneBloodHost({
          dataDir,
          port: 0,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          acpCmd: configured ? process.execPath : join(dataDir, "absent"),
          acpArgs: [
            new URL("fixtures/mock-acp-agent.mjs", import.meta.url).pathname,
          ],
        });
        hosts.push(host);
        const client = connectRealWire(host.wsUrl);
        clients.push(client);
        await client.greeted;
        const call = async (
          target: string,
          action: string,
          args: Record<string, unknown>,
        ) => {
          const r = await client.wire.call(target, action, args);
          if (!isRecord(r)) {
            throw new Error(`Missing ${target}.${action} result`);
          }
          return r;
        };
        const { agent } = await call("agents", "resolveRuntime", {
          runtime: "codex",
        });
        const { project } = await call("projects", "create", {
          name: "Jobs",
          path: repoDir,
        });
        if (
          !isRecord(agent) ||
          !isRecord(project) ||
          !Array.isArray(project.directories)
        ) {
          throw new Error("Missing agent or project");
        }
        const dir: unknown = project.directories[0];
        const { tasks } = await call("tasks", "create", {
          projectId: project.id,
          tasks: [
            {
              projectId: project.id,
              directoryId: isRecord(dir) ? dir.id : undefined,
              workspaceMode: "direct",
              title: "Run",
              description: "verify",
              assignee: agent.id,
            },
          ],
        });
        if (!Array.isArray(tasks) || !isRecord(tasks[0])) {
          throw new Error("Missing task");
        }
        const taskId = tasks[0].id;
        if (typeof taskId !== "string") {
          throw new TypeError("Missing task ID");
        }
        const { schedule } = await call("schedules", "create", {
          name: "Manual",
          projectId: project.id,
          cron: "0 1 1 1 *",
          prompt: "ping",
          agentId: agent.id,
        });
        if (!isRecord(schedule) || typeof schedule.id !== "string") {
          throw new Error("Missing schedule");
        }
        const db = openDatabase(join(dataDir, "yuki.sqlite"));
        try {
          const state = configured ? "completed" : "failed";
          const schedState = configured ? "succeeded" : "failed";
          // M-065 auto-starts queued tasks on create; wait for initial auto-run to settle before testing rerun idempotency.
          await waitUntil(
            () =>
              db
                .prepare("SELECT status FROM task_run WHERE task_id=?")
                .get(taskId)?.status === state,
            "initial auto-queued task settlement",
          );
          const task = await call("tasks", "rerun", {
            taskId,
            clientMutationId: "job-replay",
          });
          await call("schedules", "runNow", { id: schedule.id });
          await waitUntil(
            () =>
              db
                .prepare(
                  "SELECT status FROM task_run WHERE task_id=? ORDER BY rowid DESC LIMIT 1",
                )
                .get(taskId)?.status === state &&
              db
                .prepare("SELECT COUNT(*) AS n FROM task_run WHERE task_id=?")
                .get(taskId)?.n === 2,
            "rerun task settlement",
          );
          expect(
            await call("tasks", "rerun", {
              taskId,
              clientMutationId: "job-replay",
            }),
          ).toEqual(task);
          expect(
            db
              .prepare("SELECT COUNT(*) AS n FROM task_run WHERE task_id=?")
              .get(taskId)?.n,
          ).toBe(2);
          await waitUntil(
            () =>
              db
                .prepare(
                  "SELECT status FROM schedule_run WHERE trigger='manual'",
                )
                .get()?.status === schedState,
            "manual settlement",
          );
          if (configured) {
            expect(
              db.prepare("SELECT output FROM schedule_run").get()?.output,
            ).toBe("echo:ping");
            db.prepare("UPDATE schedule SET next_run_at=? WHERE id=?").run(
              Date.now() - 500,
              schedule.id,
            );
            await waitUntil(
              () =>
                db
                  .prepare(
                    "SELECT output FROM schedule_run WHERE trigger='schedule'",
                  )
                  .get()?.output === "echo:ping",
              "automatic settlement",
            );
          } else {
            const { globalLeader } = await call(
              "conversations",
              "ensureGlobalLeader",
              { agentId: agent.id },
            );
            if (
              !isRecord(globalLeader) ||
              typeof globalLeader.conversationId !== "string"
            ) {
              throw new Error("Missing leader");
            }
            const conversationId = globalLeader.conversationId;
            await call("conversations", "send", {
              conversationId: globalLeader.conversationId,
              text: "hello",
            });
            await waitUntil(
              () =>
                db
                  .prepare(
                    "SELECT status FROM message WHERE conversation_id=? AND author='agent'",
                  )
                  .get(conversationId)?.status === "failed",
              "reply failure",
            );
          }
        } finally {
          db.close();
        }
      },
      30_000,
    );
    it("boots Global Leader, workspace/PTY, swarm, relay, attachments HTTP, and restart + sessions.resync with 0 TypeChecker errors", async () => {
      const dataDir = makeTempDir("yuki-w11b-boot-data-");
      const repoDir = makeTempDir("yuki-w11b-boot-repo-");
      writeFileSync(join(repoDir, "README.md"), "# Bootstrap Repo\n", "utf8");
      execFileSync("git", ["init", "-q", repoDir]);
      execFileSync("git", ["add", "README.md"], { cwd: repoDir });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-qm",
          "init",
        ],
        { cwd: repoDir },
      );

      const leaderEnv = { ...process.env, ...mockLeaderEnv(dataDir) };
      const host1 = await launchStandaloneBloodHost({
        env: leaderEnv,
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      hosts.push(host1);

      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      // 1. 325 canonical core ops + 6 default-enabled built-in plugin ops = 331; `agents.resolveRuntime` MUST be advertised so <Onboard /> never traps.
      const helloState = client1.state();
      const defaultPluginOps = new Set([
        "generativeUi.resolveDiff",
        "codeReview.get",
        "codeReview.run",
        "codeReview.setFindingStatus",
        "codeReview.pullRequests",
        "codeReview.reviewPullRequests",
      ]);
      expect(helloState.ops.length).toBe(331);
      expect(
        helloState.ops.filter(
          (op) => !CANONICAL_OP_SET.has(op) && !defaultPluginOps.has(op),
        ),
      ).toEqual([]);
      expect(client1.wire.can("agents.resolveRuntime")).toBe(true);
      expect(client1.wire.can("conversations.ensureGlobalLeader")).toBe(true);

      // 2. Validate ALL 19 Eager hello.state targets against TypeChecker (0 errors).
      const eagerTargets = Object.keys(helloState.targets);
      expect(eagerTargets.length).toBe(19);
      for (const target of eagerTargets) {
        const sections = helloState.targets[target]?.sections ?? {};
        expect(
          validateStateSnapshot(target, sections),
          `hello.state.${target}`,
        ).toEqual([]);
      }

      // Helper that invokes Wire op AND validates its result against TypeChecker!
      const checkedCall = async (
        target: string,
        action: string,
        args: Record<string, unknown> = {},
      ): Promise<Record<string, unknown>> => {
        const res = await client1.wire.call(target, action, args);
        const errors = validateOperationResult(target, action, res);
        expect(errors, `TypeChecker errors on ${target}.${action}`).toEqual([]);
        expect(isRecord(res)).toBe(true);
        return isRecord(res) ? res : {};
      };

      // 3. Onboard + Global Leader boot: agents.resolveRuntime -> conversations.ensureGlobalLeader -> conversations.send.
      const resolvedRt = await checkedCall("agents", "resolveRuntime", {
        runtime: "codex",
      });
      expect(isRecord(resolvedRt.agent)).toBe(true);
      const leaderAgentId =
        isRecord(resolvedRt.agent) && typeof resolvedRt.agent.id === "string"
          ? resolvedRt.agent.id
          : "";
      expect(leaderAgentId).not.toBe("");

      const leaderRes = await checkedCall(
        "conversations",
        "ensureGlobalLeader",
        { agentId: leaderAgentId },
      );
      const globalLeader = isRecord(leaderRes.globalLeader)
        ? leaderRes.globalLeader
        : {};
      const convId =
        typeof globalLeader.conversationId === "string"
          ? globalLeader.conversationId
          : "";
      expect(convId).not.toBe("");

      // Subscribe to conversations.<id> and verify reactive push on conversations.send.
      const unsubConv = client1.wire.subscribe(`conversations.${convId}`);
      await waitUntil(
        () =>
          (client1.state().targets[`conversations.${convId}`]?.version ?? 0) >=
          1,
        "conversations.<id> initial snapshot",
      );
      expect(
        validateStateSnapshot(
          `conversations.${convId}`,
          client1.state().targets[`conversations.${convId}`]?.sections ?? {},
        ),
      ).toEqual([]);

      await checkedCall("conversations", "send", {
        conversationId: convId,
        text: "Hello Global Leader on Blood Host",
        clientMutationId: "boot-msg-1",
      });
      await waitUntil(
        () =>
          (client1.state().targets[`conversations.${convId}`]?.version ?? 0) >=
          2,
        "conversations.<id> reactive update after send",
      );
      const convSectionsAfter =
        client1.state().targets[`conversations.${convId}`]?.sections ?? {};
      expect(
        validateStateSnapshot(`conversations.${convId}`, convSectionsAfter),
      ).toEqual([]);
      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      let liveSessionId = "";
      try {
        await waitUntil(() => {
          const raw = JSON.stringify(
            client1.state().targets[`conversations.${convId}`]?.sections,
          );
          return (
            raw.includes("echo:") &&
            raw.includes("Hello Global Leader on Blood Host")
          );
        }, "ACP reply in subscriber snapshot");
        await checkedCall("conversations", "send", {
          conversationId: convId,
          text: "Hello Global Leader on Blood Host",
          clientMutationId: "boot-msg-1",
        });
        const msgs = db
          .prepare(
            "SELECT author, status, text FROM message WHERE conversation_id=? ORDER BY seq",
          )
          .all(convId);
        expect(msgs).toMatchObject([
          {
            author: "user",
            status: "done",
            text: "Hello Global Leader on Blood Host",
          },
          {
            author: "agent",
            status: "done",
          },
        ]);
        const replyRow = msgs[1];
        expect(
          isRecord(replyRow) &&
            typeof replyRow.text === "string" &&
            replyRow.text.startsWith("echo:") &&
            replyRow.text.includes("Hello Global Leader on Blood Host"),
        ).toBe(true);
        const row = db
          .prepare(
            "SELECT session_id FROM participant WHERE conversation_id=? AND agent_id=?",
          )
          .get(convId, leaderAgentId);
        if (typeof row?.session_id !== "string") {
          throw new TypeError("Missing live session");
        }
        liveSessionId = row.session_id;
      } finally {
        db.close();
      }
      unsubConv();

      // 4. Project + Task + TaskWorkspace status + live PTY terminal lifecycle.
      const projRes = await checkedCall("projects", "create", {
        name: "BootstrapProject",
        path: repoDir,
      });
      const proj = isRecord(projRes.project) ? projRes.project : {};
      const projectId = typeof proj.id === "string" ? proj.id : "";
      const dirId =
        Array.isArray(proj.directories) &&
        proj.directories.length > 0 &&
        isRecord(proj.directories[0]) &&
        typeof proj.directories[0].id === "string"
          ? proj.directories[0].id
          : undefined;
      expect(projectId).not.toBe("");

      const taskRes = await checkedCall("tasks", "create", {
        projectId,
        tasks: [
          {
            projectId,
            directoryId: dirId,
            workspaceMode: "direct",
            title: "Bootstrap Task",
            description: "Verify live workspace, terminal, and swarm",
            assignee: leaderAgentId,
          },
        ],
      });
      const tasksArr = Array.isArray(taskRes.tasks) ? taskRes.tasks : [];
      const taskId =
        tasksArr.length > 0 &&
        isRecord(tasksArr[0]) &&
        typeof tasksArr[0].id === "string"
          ? tasksArr[0].id
          : "";
      expect(taskId).not.toBe("");

      const wsStatus = await checkedCall("taskWorkspace", "status", {
        taskId,
      });
      expect(isRecord(wsStatus)).toBe(true);

      const termOpen = await checkedCall("taskWorkspace", "terminalOpen", {
        taskId,
        cols: 80,
        rows: 24,
      });
      const terminalId =
        typeof termOpen.terminalId === "string" ? termOpen.terminalId : "";
      expect(terminalId).not.toBe("");

      const unsubTerm = client1.wire.subscribe(
        `taskWorkspace.terminals.${terminalId}`,
      );
      await waitUntil(
        () =>
          (client1.state().targets[`taskWorkspace.terminals.${terminalId}`]
            ?.version ?? 0) >= 1,
        "terminal snapshot",
      );
      expect(
        validateStateSnapshot(
          `taskWorkspace.terminals.${terminalId}`,
          client1.state().targets[`taskWorkspace.terminals.${terminalId}`]
            ?.sections ?? {},
        ),
      ).toEqual([]);

      await checkedCall("taskWorkspace", "terminalAttach", {
        taskId,
        terminalId,
      });
      await checkedCall("taskWorkspace", "terminalClose", {
        taskId,
        terminalId,
      });
      unsubTerm();

      // 5. Swarm enable + reactive `swarms` state push + swarms.post + relay.status.
      const unsubSwarms = client1.wire.subscribe("swarms");
      await waitUntil(
        () => (client1.state().targets.swarms?.version ?? 0) >= 1,
        "initial swarms snapshot",
      );
      await checkedCall("tasks", "enableSwarm", {
        taskId,
      });
      await waitUntil(() => {
        const list = client1.state().targets.swarms?.sections.list;
        return Array.isArray(list) && list.length > 0;
      }, "swarms list after enableSwarm");
      const swarmsSections = client1.state().targets.swarms?.sections ?? {};
      expect(
        validateStateSnapshot("swarms", swarmsSections),
        "TypeChecker errors on swarms state after enableSwarm",
      ).toEqual([]);
      const swarmsList = Array.isArray(swarmsSections.list)
        ? swarmsSections.list
        : [];
      const swarmId =
        swarmsList.length > 0 &&
        isRecord(swarmsList[0]) &&
        typeof swarmsList[0].id === "string"
          ? swarmsList[0].id
          : "";
      expect(swarmId).not.toBe("");
      unsubSwarms();

      await checkedCall("swarms", "post", {
        swarmId,
        text: "Bootstrap swarm check-in",
      });

      const relayStatus = await checkedCall("relay", "status", {});
      expect(relayStatus.status).toBe("disabled");

      // 6. Canonical `conversations.attach` + `attachments.readChunk` + HTTP GET/HEAD /attachments/<id> with sandbox + nosniff.
      const payloadText = "hello from Wave 11B attachment";
      const putRes = await checkedCall("conversations", "attach", {
        conversationId: convId,
        uploadId: "upl-boot-1",
        name: "notes.txt",
        contentType: "text/plain",
        index: 0,
        last: true,
        data: Buffer.from(payloadText, "utf8").toString("base64"),
      });
      const attId =
        isRecord(putRes.attachment) && typeof putRes.attachment.id === "string"
          ? putRes.attachment.id
          : "";
      expect(attId).not.toBe("");

      const chunkRes = await checkedCall("attachments", "readChunk", {
        attachmentId: attId,
        offset: 0,
        length: 64,
      });
      expect(typeof chunkRes.data).toBe("string");

      const attGet = await fetch(`${host1.baseUrl}/attachments/${attId}`);
      expect(attGet.status).toBe(200);
      expect(attGet.headers.get("content-security-policy")).toBe("sandbox");
      expect(attGet.headers.get("x-content-type-options")).toBe("nosniff");
      expect(attGet.headers.get("content-disposition")).toContain("attachment");
      expect(await attGet.text()).toBe(payloadText);

      const attHead = await fetch(`${host1.baseUrl}/attachments/${attId}`, {
        method: "HEAD",
      });
      expect(attHead.status).toBe(200);
      expect(attHead.headers.get("content-security-policy")).toBe("sandbox");

      const enqueue = async (text: string) => {
        const { replies } = await checkedCall("conversations", "send", {
          conversationId: convId,
          mode: "queue",
          text,
        });
        if (
          !Array.isArray(replies) ||
          !isRecord(replies[0]) ||
          typeof replies[0].id !== "string"
        ) {
          throw new Error("Expected queued reply");
        }
        return replies[0].id;
      };
      const before = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const running = await enqueue("delayed-turn:900:2:3:still-active");
        const dropped = await enqueue("drop me");
        await checkedCall("conversations", "stop", {
          conversationId: convId,
          messageId: dropped,
        });
        const status = before.prepare("SELECT status FROM message WHERE id=?");
        expect(status.get(dropped)?.status).toBe("stopped");
        await waitUntil(
          () => status.get(running)?.status === "done",
          "active turn survives cancelling queued reply",
        );
        const interrupted = await enqueue("delayed-turn:60000:2:3:interrupted");
        await waitUntil(
          () => status.get(interrupted)?.status === "working",
          "turn running before shutdown",
        );
        const pending = await enqueue("after restart");
        expect(status.get(pending)?.status).toBe("queued");
      } finally {
        before.close();
      }

      // 7. Clean SIGTERM restart + retain the real ACP transcript + reconnect + sessions.resync + TypeChecker validation.
      client1.close();
      const exit1 = await host1.stop();
      expect(exit1.code).toBe(0);

      const host2 = await launchStandaloneBloodHost({
        env: leaderEnv,
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      hosts.push(host2);

      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      const after = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const replies = after.prepare(
          "SELECT status,text FROM message WHERE conversation_id=? AND author='agent' ORDER BY seq",
        );
        await waitUntil(() => {
          const last = replies.all(convId).at(-1);
          return (
            last?.status === "done" &&
            typeof last.text === "string" &&
            last.text.startsWith("echo:") &&
            last.text.includes("after restart")
          );
        }, "unstarted turn resumes on restart");
        expect(replies.all(convId).map((row) => row.status)).toEqual([
          "done",
          "done",
          "stopped",
          "failed",
          "done",
        ]);
      } finally {
        after.close();
      }
      const state2 = client2.state();
      for (const target of Object.keys(state2.targets)) {
        expect(
          validateStateSnapshot(target, state2.targets[target]?.sections ?? {}),
          `post-restart hello.state.${target}`,
        ).toEqual([]);
      }
      expect(state2.targets.projects?.sections.list).toContainEqual(
        expect.objectContaining({ id: projectId, name: "BootstrapProject" }),
      );
      expect(state2.targets.tasks?.sections.list).toContainEqual(
        expect.objectContaining({ id: taskId, title: "Bootstrap Task" }),
      );

      const resyncRes = await client2.wire.call("sessions", "resync", {
        session: liveSessionId,
      });
      expect(
        validateOperationResult("sessions", "resync", resyncRes),
        "TypeChecker errors on sessions.resync",
      ).toEqual([]);
      const unsubSess = client2.wire.subscribe(`sessions.${liveSessionId}`);
      await waitUntil(
        () =>
          (client2.state().targets[`sessions.${liveSessionId}`]?.version ??
            0) >= 1,
        "post-restart sessions.<id> snapshot",
      );
      expect(
        validateStateSnapshot(
          `sessions.${liveSessionId}`,
          client2.state().targets[`sessions.${liveSessionId}`]?.sections ?? {},
        ),
      ).toEqual([]);
      const transcriptJson = JSON.stringify(
        client2.state().targets[`sessions.${liveSessionId}`]?.sections
          .transcript,
      );
      expect(transcriptJson).toContain("echo:");
      expect(transcriptJson).toContain("Hello Global Leader on Blood Host");
      unsubSess();
    }, 30_000);
  },
);

// Wave 12 subscription.refresh through the standalone host and real Wire.
it.skipIf(!hasBloodBin)(
  "samples local and SSH subscription quotas and retains the last offline reading",
  async () => {
    const dataDir = makeTempDir("ys-sub-");
    const fixture = new URL("fixtures/subscription-acp.ts", import.meta.url)
      .pathname;
    for (const cmd of ["codex", "claude", "ssh"]) {
      const name = cmd === "ssh" ? cmd : `acp-extension-${cmd}`;
      writeFileSync(
        join(dataDir, name),
        `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${cmd} "$@"\n`,
        { mode: 0o700 },
      );
    }
    const host = await launchStandaloneBloodHost({
      dataDir,
      bloodServerBin,
      sqliteLib: resolveTestSqliteLib(),
      env: {
        HOME: dataDir,
        PATH: dataDir,
        OPENAI_API_KEY: "must-stay-local",
        YUKI_SSH_BLOOD_BIN: "",
      },
    });
    hosts.push(host);
    const client = connectRealWire(host.wsUrl);
    clients.push(client);
    await client.greeted;
    const refresh = async (
      machineId: string,
      source = "codex",
      profileId?: string,
    ) => {
      const result = await client.wire.call("subscription", "refresh", {
        machineId,
        source,
        profileId,
        force: true,
      });
      expect(JSON.stringify(result)).not.toContain("private@invalid.test");
      if (!isRecord(result)) {
        throw new Error("missing subscription result");
      }
      const readings =
        profileId === undefined ? result.readings : result.profileReadings;
      if (!Array.isArray(readings)) {
        throw new TypeError("missing readings");
      }
      const reading: unknown = readings.find(
        (r: unknown) => isRecord(r) && r.source === source,
      );
      if (!isRecord(reading)) {
        throw new Error("missing reading");
      }
      return reading;
    };
    const [local, concurrent] = await Promise.all([
      refresh("primary"),
      refresh("primary"),
    ]);
    expect(local).toMatchObject({
      status: "ok",
      plan: "plus",
      pools: [
        {
          windows: [
            {
              usedRatio: 0,
              durationMs: 18_000_000,
              resetsAt: 1_700_000_001_000,
            },
            { usedRatio: 0 },
          ],
        },
      ],
    });
    expect(concurrent).toEqual(local);
    expect(await refresh("primary")).toEqual(local);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(dataDir, "asked-codex"), "utf8")).toBe("1");
    const profile = await client.wire.call("runtimeProfiles", "create", {
      runtime: "codex",
      label: "isolated",
    });
    if (
      !isRecord(profile) ||
      !isRecord(profile.profile) ||
      typeof profile.profile.id !== "string"
    ) {
      throw new Error("missing profile");
    }
    expect(await refresh("primary", "codex", profile.profile.id)).toMatchObject(
      {
        status: "ok",
        pools: [{ windows: [{ usedRatio: 0.19 }, { usedRatio: 0.19 }] }],
      },
    );
    expect(await refresh("primary", "claude")).toMatchObject({
      status: "error",
      reason: "rate_limited",
    });
    expect(await refresh("primary", "vibe")).toMatchObject({
      status: "unavailable",
      reason: "not_installed",
    });
    const added = await client.wire.call("sshHosts", "add", {
      host: "quota.invalid",
    });
    if (
      !isRecord(added) ||
      !isRecord(added.host) ||
      typeof added.host.machineId !== "string"
    ) {
      throw new Error("missing SSH machine");
    }
    const machineId = added.host.machineId;
    const hostId = added.host.id;
    client.wire.subscribe("sshHosts");
    expect(
      await client.wire.call("sshHosts", "connect", { hostId }),
    ).toMatchObject({
      host: { connection: { status: "connecting", stage: "connecting" } },
    });
    await waitUntil(() => {
      const list: unknown = client.state().targets.sshHosts?.sections.list;
      if (!Array.isArray(list)) {
        return false;
      }
      const row: unknown = list.find(
        (item: unknown) => isRecord(item) && item.id === hostId,
      );
      return (
        isRecord(row) &&
        isRecord(row.connection) &&
        row.connection.status === "connected"
      );
    }, "ssh host connected");
    const online = await refresh(machineId);
    expect(online).toMatchObject({
      status: "ok",
      pools: [{ windows: [{ usedRatio: 0.73 }, { usedRatio: 0.73 }] }],
    });
    const inFlight = refresh(machineId, "claude");
    await waitUntil(() => existsSync(join(dataDir, "started")), "quota query");
    await client.wire.call("sshHosts", "disconnect", { hostId });
    writeFileSync(join(dataDir, "release"), "");
    expect(await inFlight).toMatchObject({
      status: "error",
      reason: "machine_offline",
      pools: [],
    });
    // Expire just the per-source request floor without replacing the real sample.
    const db = openDatabase(join(dataDir, "yuki.sqlite"));
    try {
      db.prepare(
        "UPDATE subscription_machine_cache SET readings_json=json_set(readings_json,'$[0].askedAt',1) WHERE machine_id=?",
      ).run(machineId);
    } finally {
      db.close();
    }
    expect(await refresh(machineId)).toMatchObject({
      status: "error",
      reason: "machine_offline",
      sampledAt: online.sampledAt,
      pools: online.pools,
      plan: "plus",
    });
    expect(readFileSync(join(dataDir, "asked-ssh"), "utf8")).toBe("1");
  },
  15_000,
);

async function magpieClient(home: string, config?: string) {
  const host = await launchStandaloneBloodHost({
    dataDir: home,
    bloodServerBin,
    sqliteLib: resolveTestSqliteLib(),
    env: { HOME: home, PATH: home, XDG_CONFIG_HOME: config },
  });
  hosts.push(host);
  const client = connectRealWire(host.wsUrl);
  clients.push(client);
  await client.greeted;
  client.wire.subscribe("subscription");
  return client;
}

it.skipIf(!hasBloodBin)(
  "reads only fresh Magpie file quotas for the default account",
  async () => {
    const home = makeTempDir("ys-mp-file-");
    const dir = join(home, ".config", "magpie");
    mkdirSync(dir, { recursive: true });
    const sampledAt = Date.now() - 1000;
    const card = (provider: string, age = 0) => ({
      at: new Date(sampledAt - age).toISOString(),
      quota: {
        provider,
        user: "private@invalid.test",
        windows: [{ name: "5 hours", used: 0 }],
      },
    });
    writeFileSync(
      join(dir, "quotas.json"),
      JSON.stringify({
        fresh: card("codex"),
        stale: card("claude", 300_000),
      }),
    );
    const { wire } = await magpieClient(home);
    const machineId = "primary";
    const created = await wire.call("runtimeProfiles", "create", {
      runtime: "codex",
      label: "isolated",
    });
    if (!isRecord(created) || !isRecord(created.profile)) {
      throw new Error("missing profile");
    }
    const result = await wire.call("subscription", "refresh", { machineId });
    if (!isRecord(result) || !Array.isArray(result.readings)) {
      throw new Error("missing readings");
    }
    expect(result).toMatchObject({
      magpieDetected: true,
      useMagpie: true,
      profileReadings: [{ profileId: created.profile.id, pools: [] }],
    });
    expect(
      result.readings.filter(
        (r: unknown) => isRecord(r) && r.viaMagpie === true,
      ),
    ).toMatchObject([
      {
        source: "codex",
        status: "ok",
        sampledAt,
        pools: [{ windows: [{ usedRatio: 0, durationMs: 18_000_000 }] }],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("private@invalid.test");
  },
);

it.skipIf(!hasBloodBin)(
  "projects live Magpie cards, refreshes one account and honours opt-out",
  async () => {
    const home = makeTempDir("ys-mp-http-");
    const dir = join(home, "xdg", "magpie");
    mkdirSync(dir, { recursive: true });
    const requests: string[] = [];
    const user = "private+tag@invalid.test";
    const gateway = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push(`${req.method} ${url.pathname}`);
      const refresh = req.method === "POST";
      if (
        refresh &&
        (url.searchParams.get("provider") !== "grok" ||
          url.searchParams.get("user") !== user)
      ) {
        res.writeHead(400).end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: [
            {
              user,
              provider: "grok",
              asOf: new Date().toISOString(),
              windows: [{ name: "Week", used: refresh ? 49 : 32 }],
            },
          ],
        }),
      );
    });
    try {
      await new Promise<void>((resolve, reject) => {
        gateway.once("error", reject);
        gateway.listen(0, "127.0.0.1", resolve);
      });
      const addr = gateway.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("missing port");
      }
      writeFileSync(
        join(dir, "gateway.json"),
        JSON.stringify({ addr: `127.0.0.1:${addr.port}` }),
      );
      writeFileSync(
        join(dir, "quotas.json"),
        JSON.stringify({
          extra: {
            at: new Date().toISOString(),
            quota: { provider: "other", windows: [{ name: "Day", used: 25 }] },
          },
        }),
      );
      const client = await magpieClient(home, join(home, "xdg"));
      const machineId = "primary";
      const { wire } = client;
      const result = await wire.call("subscription", "refresh", { machineId });
      expect(result).toMatchObject({
        magpieDetected: true,
        useMagpie: true,
        profileReadings: [
          {
            source: "magpie",
            profileLabel: "Grok",
            viaMagpie: true,
            pools: [{ windows: [{ usedRatio: 0.32 }] }],
          },
        ],
      });
      expect(
        validateOperationResult("subscription", "refresh", result),
      ).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("private");
      expect(requests).toEqual(["GET /v1/magpie/quotas/cards"]);
      await waitUntil(
        () =>
          JSON.stringify(client.state().targets.subscription?.sections.list) ===
          JSON.stringify([result]),
        "Magpie footer",
      );
      if (!isRecord(result) || !Array.isArray(result.profileReadings)) {
        throw new Error("no cards");
      }
      const card: unknown = result.profileReadings[0];
      if (!isRecord(card)) {
        throw new Error("no card");
      }
      const target = {
        machineId,
        source: "magpie",
        profileId: card.profileId,
        force: true,
      };
      await wire.call("subscription", "refresh", { ...target, force: false });
      expect(requests.some((r) => r.startsWith("POST"))).toBe(false);
      expect(await wire.call("subscription", "refresh", target)).toMatchObject({
        profileReadings: [
          {
            profileId: card.profileId,
            pools: [{ windows: [{ usedRatio: 0.49 }] }],
          },
        ],
      });
      await wire.call("subscription", "refresh", target);
      expect(requests.filter((r) => r.startsWith("POST"))).toEqual([
        "POST /v1/magpie/quotas/refresh",
      ]);
      const count = requests.length;
      const toggle = async (enabled: boolean) =>
        wire.call("subscription", "setMagpie", { machineId, enabled });
      const off = await toggle(false);
      expect(off).toMatchObject({ magpieDetected: true, useMagpie: false });
      expect(JSON.stringify(off)).not.toContain("Grok");
      await wire.call("subscription", "refresh", { machineId, force: true });
      expect(requests).toHaveLength(count);
      expect(await toggle(true)).toMatchObject({
        useMagpie: true,
        profileReadings: [{ profileLabel: "Grok" }],
      });
      expect(requests.length).toBeGreaterThan(count);
    } finally {
      gateway.close();
    }
  },
);
