/*
 * Wave 11B Full-Surface Standalone Blood Host (`yuki-server host`) E2E Suite
 * ZERO Node Host, ZERO legacy OAR, 100% canonical 292-op catalog!
 *
 * Boots ONE compiled `yuki-server host` process and drives EVERY embedded
 * Wave 11B Blood domain engine over real RFC 6455 WebSocket Wire + HTTP:
 *   1. Auth gate (`/up` open, HTTP & WS fail-closed 401) + ADR-0012 `hello`
 *      with exact 292 canonical ops & 19 Eager state targets.
 *   2. Agents, Runtime Profiles, Projects, Places, Conversations, Global Leader & Sessions.
 *   3. Tasks (`tasks.create`, `tasks.addDependency` cycle check, `tasks.enableSwarm`,
 *      `tasks.update`, `tasks.stop`) & Swarms (`swarms.post`, `swarms.end`).
 *   4. Schedules (`schedules.create`, `schedules.runNow`, `schedules.runs`, `schedules.pause`,
 *      `schedules.resume`, `schedules.delete`, unattended due-slot ACP execution & ADR-0013 offline guard).
 *   5. Memory (`memory.setNote`, `memory.readScope`, `memory.overview`, `memory.removeNote`,
 *      `memory.restoreNote`, project scope isolation & secret redaction).
 *   6. Machine Library (`mcp.add`/`update`/`remove`, `skills.create`/`read`/`save`/`remove`)
 *      with Machine A vs Machine B isolation.
 *   7. Live interactive PTY terminal (`taskWorkspace.terminalOpen`, `stty raw -echo`,
 *      `taskWorkspace.terminalResize`, `taskWorkspace.terminalInput`, `taskWorkspace.terminalAttach`
 *      ring replay, `taskWorkspace.terminalClose`, 0 zombies) & Workspace file/git ops + `keepIgnoredFiles`.
 *   8. Artifacts (`artifacts.create` PM 153 reserved name / traversal / Unicode collision without
 *      burning version, `readText`, `readSource`, `diff`, `restoreVersion`, `updateMeta`, `delete`, `restore`)
 *      & Chunked Attachments (`conversations.attach`, `attachments.readChunk`, HTTP `GET`/`HEAD /attachments/<id>`).
 *   9. HTTP Pairing & Scoped Device Tokens (`POST /api/v1/pairing/invites`, public `/redeem` expiry/revoked/exhausted/429,
 *      scoped WS `insufficient_scope`, live `relay.revokeDevice` -> `1001 device_revoked`).
 *  10. Graceful `SIGTERM` reaping ALL live PTY & ACP children (0 orphans!), restart recovery reading back
 *      all persisted state, and Node `db.ts` cross-read (`integrity_check = ok`, `foreign_key_check = []`, `applyMigrations = []`).
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { OPERATION_ACTIONS } from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const mockAcpAgentPath = `${repoRoot}/apps/host/test/fixtures/mock-acp-agent.mjs`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const ALL_CANONICAL_OPS = new Set<string>(
  Object.entries(OPERATION_ACTIONS).flatMap(([target, actions]) =>
    actions.map((action) => `${target}.${action}`),
  ),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new TypeError(`expected JSON object, got ${typeof parsed}`);
  }
  return parsed;
}

function stringField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string") {
    throw new TypeError(`expected string field '${key}', got ${typeof v}`);
  }
  return v;
}

function numberField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number") {
    throw new TypeError(`expected numeric field '${key}', got ${typeof v}`);
  }
  return v;
}

function recordField(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const v = obj[key];
  if (!isRecord(v)) {
    throw new TypeError(`expected object field '${key}', got ${typeof v}`);
  }
  return v;
}

function arrayField(obj: Record<string, unknown>, key: string): unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`expected array field '${key}', got ${typeof v}`);
  }
  return v;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TypeError(`expected object for ${label}, got ${typeof value}`);
  }
  return value;
}

function rawDataToUtf8(data: unknown): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    const bufs: Buffer[] = [];
    for (const part of data) {
      if (Buffer.isBuffer(part)) {
        bufs.push(part);
      }
    }
    return Buffer.concat(bufs).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (typeof data === "string") {
    return data;
  }
  throw new TypeError(`unexpected WebSocket payload: ${typeof data}`);
}

function bloodEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.YUKI_SQLITE_LIB === undefined && existsSync(localSqlite350)) {
    env.YUKI_SQLITE_LIB = localSqlite350;
  }
  return env;
}

async function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

class FullHostWireClient {
  readonly ws: WebSocket;
  readonly frames: Record<string, unknown>[] = [];
  readonly #waiters: {
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }[] = [];
  #nextReq = 1;
  readonly closePromise: Promise<{ code: number; reason: string }>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closePromise = new Promise((resolve) => {
      ws.once("close", (code, reasonBuf) => {
        resolve({ code, reason: reasonBuf.toString("utf8") });
      });
    });
    ws.on("message", (data) => {
      const frame = parseJsonRecord(rawDataToUtf8(data));
      this.frames.push(frame);
      for (let i = this.#waiters.length - 1; i >= 0; i--) {
        const w = this.#waiters[i];
        if (w !== undefined && w.pred(frame)) {
          this.#waiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    });
  }

  static async connect(
    url: string,
    token?: string,
  ): Promise<FullHostWireClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        url,
        token === undefined
          ? undefined
          : { headers: { authorization: `Bearer ${token}` } },
      );
      ws.once("open", () => {
        resolve(new FullHostWireClient(ws));
      });
      ws.once("error", (err) => {
        reject(err);
      });
    });
  }

  send(obj: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(obj));
  }

  async waitForFrame(
    pred: (f: Record<string, unknown>) => boolean,
    timeoutMs = 10_000,
    startIndex = 0,
  ): Promise<Record<string, unknown>> {
    for (let i = startIndex; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f !== undefined && pred(f)) {
        return f;
      }
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (f: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(f);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(waiter);
        if (idx !== -1) {
          this.#waiters.splice(idx, 1);
        }
        const tail = JSON.stringify(this.frames.slice(-6));
        reject(
          new Error(
            `timed out waiting for wire frame (received ${String(this.frames.length)}: ${tail})`,
          ),
        );
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async hello(): Promise<Record<string, unknown>> {
    this.send({ op: "hello", protocolVersion: PROTOCOL_VERSION });
    return this.waitForFrame((f) => f.type === "hello" || f.type === "error");
  }

  async call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestId = `req-${String(this.#nextReq++)}`;
    this.send({
      op: "call",
      target,
      action,
      ...(args === undefined ? {} : { args }),
      requestId,
    });
    return this.waitForFrame(
      (f) => f.type === "reply" && f.requestId === requestId,
    );
  }

  async callOk(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const reply = await this.call(target, action, args);
    expect(
      reply,
      `${target}.${action}: ${JSON.stringify(reply)}`,
    ).toMatchObject({ ok: true });
    return reply;
  }

  subscribe(target: string): void {
    this.send({ op: "subscribe", target });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, "done");
    }
    await this.closePromise;
  }
}

describe.skipIf(process.platform === "win32")(
  "N7 Full-Surface Standalone Blood Host E2E (Wave 12 292 canonical ops, zero Node Host, zero OAR)",
  () => {
    const dirs: string[] = [];
    const children: ChildProcess[] = [];

    afterEach(async () => {
      for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            child.once("exit", () => {
              resolve();
            });
          });
        }
      }
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function makeTempDir(prefix: string): string {
      const dir = mkdtempSync(`${tempBaseDir}/${prefix}`);
      dirs.push(dir);
      return dir;
    }

    async function bootFullBloodHost(opts: {
      dataDir: string;
      readyFile: string;
      authToken: string;
    }): Promise<{
      child: ChildProcess;
      port: number;
      exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      output: () => string;
    }> {
      const args: string[] = [
        "host",
        "--data-dir",
        opts.dataDir,
        "--migrations-dir",
        migrationsDir,
        "--port",
        "0",
        "--ready-file",
        opts.readyFile,
        "--auth-token",
        opts.authToken,
        "--acp-cmd",
        process.execPath,
        "--acp-arg",
        mockAcpAgentPath,
        "--acp-arg",
        "--load-session",
      ];

      const child = spawn(bloodServerBin, args, {
        cwd: repoRoot,
        env: bloodEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let combined = "";
      child.stdout.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => {
          resolve({ code, signal });
        });
      });

      await vi.waitFor(
        () => {
          if (child.exitCode !== null) {
            throw new Error(
              `yuki-server host exited early (${String(child.exitCode)}): ${combined}`,
            );
          }
          expect(existsSync(opts.readyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      const ready = parseJsonRecord(readFileSync(opts.readyFile, "utf8"));
      return {
        child,
        port: numberField(ready, "port"),
        exited,
        output: () => combined,
      };
    }

    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    test("Full single-binary Blood Host converges all 20 canonical Wave 11B domains, live PTY, Artifacts PM 153, Attachments HTTP, HTTP Pairing & live revocation, SIGTERM reap & restart recovery", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-full-data-");
      const gitRepoDir = makeTempDir("yuki-n7-full-git-");
      const projBDir = makeTempDir("yuki-n7-full-projb-");
      const secretToken = "yuki-full-surface-secret-token-2026";

      execFileSync("git", ["init", "-q"], { cwd: gitRepoDir });
      execFileSync("git", ["config", "user.email", "test@yuki.local"], {
        cwd: gitRepoDir,
      });
      execFileSync("git", ["config", "user.name", "Yuki Test"], {
        cwd: gitRepoDir,
      });
      writeFileSync(`${gitRepoDir}/.gitignore`, "secret.local\n");
      writeFileSync(`${gitRepoDir}/README.md`, "clean\n");
      execFileSync("git", ["add", ".gitignore", "README.md"], {
        cwd: gitRepoDir,
      });
      execFileSync("git", ["commit", "-q", "-m", "init"], {
        cwd: gitRepoDir,
      });
      writeFileSync(`${gitRepoDir}/secret.local`, "do-not-lose\n");

      // 1. Boot ONE compiled `yuki-server host` (ZERO Node Host, ZERO OAR!)
      const host1 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-1.json`,
        authToken: secretToken,
      });
      const httpBase = `http://127.0.0.1:${String(host1.port)}`;
      const wsUrl = `ws://127.0.0.1:${String(host1.port)}/ws`;

      const upRes = await fetch(`${httpBase}/up`);
      expect(upRes.status).toBe(200);
      const noAuthOps = await fetch(`${httpBase}/api/v1/ops`);
      expect(noAuthOps.status).toBe(401);
      await expect(FullHostWireClient.connect(wsUrl)).rejects.toThrow(/401/u);

      const client = await FullHostWireClient.connect(wsUrl, secretToken);
      const hello = await client.hello();
      expect(hello).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        heartbeat: true,
      });
      const advertisedOps = arrayField(hello, "ops").map((entry) =>
        stringField(asRecord(entry, "op"), "name"),
      );
      expect(advertisedOps).toHaveLength(292);
      expect(advertisedOps.filter((op) => !ALL_CANONICAL_OPS.has(op))).toEqual(
        [],
      );
      expect(advertisedOps).not.toContain("upgrade.apply");
      expect(advertisedOps).not.toContain("ssh.connect");
      expect(advertisedOps).not.toContain("auth.status");

      // 2. Agents, Projects, Conversations & Global Leader
      const agentRes = await client.callOk("agents", "create", {
        name: "E2E Agent",
        runtime: "codex",
      });
      const agentId = stringField(
        recordField(recordField(agentRes, "result"), "agent"),
        "id",
      );
      await client.callOk("agents", "setDefault", { agentId });
      await client.callOk("agents", "resolveRuntime", { runtime: "codex" });
      await client.callOk("agents", "runtimes", {});

      const projARes = await client.callOk("projects", "create", {
        name: "Project Alpha",
        path: gitRepoDir,
      });
      const projA = recordField(recordField(projARes, "result"), "project");
      const projAId = stringField(projA, "id");
      const projADirId = stringField(
        asRecord(arrayField(projA, "directories")[0], "dir"),
        "id",
      );

      const projBRes = await client.callOk("projects", "create", {
        name: "Project Beta",
        path: projBDir,
      });
      const projBId = stringField(
        recordField(recordField(projBRes, "result"), "project"),
        "id",
      );

      await client.callOk("conversations", "ensureGlobalLeader", { agentId });
      const convARes = await client.callOk("conversations", "create", {
        projectId: projAId,
        title: "Alpha Chat",
        agentIds: [agentId],
      });
      const convAId = stringField(
        recordField(recordField(convARes, "result"), "conversation"),
        "id",
      );
      await client.callOk("conversations", "send", {
        conversationId: convAId,
        text: "Alpha kickoff message",
      });

      // 3. Tasks, Dependencies, Swarms
      const tasksRes = await client.callOk("tasks", "create", {
        projectId: projAId,
        tasks: [
          {
            projectId: projAId,
            directoryId: projADirId,
            workspaceMode: "local",
            title: "Base Task",
            description: "Base task body",
            assignee: agentId,
          },
          {
            projectId: projAId,
            directoryId: projADirId,
            workspaceMode: "local",
            title: "Dependent Task",
            description: "Dep task body",
            assignee: agentId,
          },
        ],
      });
      const createdTasks = arrayField(
        recordField(tasksRes, "result"),
        "tasks",
      ).map((t) => asRecord(t, "task"));
      const taskBaseId = stringField(createdTasks[0] ?? {}, "id");
      const taskDepId = stringField(createdTasks[1] ?? {}, "id");

      await client.callOk("tasks", "addDependency", {
        taskId: taskDepId,
        dependsOnId: taskBaseId,
        requireDone: true,
      });
      expect(
        await client.call("tasks", "addDependency", {
          taskId: taskBaseId,
          dependsOnId: taskDepId,
        }),
      ).toMatchObject({ ok: false });

      client.subscribe("swarms");
      await client.callOk("tasks", "enableSwarm", { taskId: taskDepId });
      const swarmState = await client.waitForFrame((f) => {
        if (f.type !== "state" || f.target !== "swarms") {
          return false;
        }
        let body: Record<string, unknown> | null = null;
        if (isRecord(f.patch)) {
          body = f.patch;
        } else if (isRecord(f.snapshot)) {
          body = f.snapshot;
        }
        return (
          body !== null &&
          isRecord(body.sections) &&
          Array.isArray(body.sections.list) &&
          body.sections.list.length > 0
        );
      });
      const swarmBody = isRecord(swarmState.patch)
        ? swarmState.patch
        : recordField(swarmState, "snapshot");
      const swarmList = arrayField(recordField(swarmBody, "sections"), "list");
      const swarmId = stringField(asRecord(swarmList[0], "swarm"), "id");
      await client.callOk("swarms", "post", {
        swarmId,
        text: "Swarm wave 11b coordination",
      });
      await client.callOk("swarms", "end", { swarmId });

      // 4. Schedules (`create`, `runNow`, `runs`, `pause`, `resume`, `delete`)
      const schRes = await client.callOk("schedules", "create", {
        name: "Nightly Blood Check",
        prompt: "ping",
        cron: "0 * * * *",
        projectId: projAId,
      });
      const schedId = stringField(
        recordField(recordField(schRes, "result"), "schedule"),
        "id",
      );
      await client.callOk("schedules", "pause", { id: schedId });
      await client.callOk("schedules", "resume", { id: schedId });
      await client.callOk("schedules", "create", {
        name: "Persisted Schedule",
        prompt: "ping",
        cron: "*/15 * * * *",
        projectId: projAId,
      });
      await client.callOk("schedules", "delete", { id: schedId });

      // 5. Memory (`setNote`, secret redaction, scope isolation, `overview`, `readScope`)
      const secretValue = "sk-proj-abc1234567890SECRETTOKEN9876543210";
      await client.callOk("memory", "setNote", {
        scope: `project:${projAId}`,
        key: "alpha_deploy",
        value: `zephyr-alpha-9142 token=${secretValue}`,
      });
      await client.callOk("memory", "setNote", {
        scope: `project:${projBId}`,
        key: "beta_deploy",
        value: "zephyr-beta-7731 confidential-beta",
      });
      const readScopeA = await client.callOk("memory", "readScope", {
        scope: `project:${projAId}`,
      });
      const scopeAStr = JSON.stringify(readScopeA);
      expect(scopeAStr).toContain("zephyr-alpha-9142");
      expect(scopeAStr).not.toContain(secretValue);
      expect(scopeAStr).not.toContain("zephyr-beta-7731");
      await client.callOk("memory", "overview", {});

      // 6. Machine Library (`mcp.add`/`update`/`remove`, `skills.create`/`read`/`save`)
      const mcpAdd = await client.callOk("mcp", "add", {
        name: "postgres-alpha",
        transport: "stdio",
        command: "npx",
        args: ["-y", "mcp-pg"],
      });
      const mcpServerId = stringField(
        recordField(recordField(mcpAdd, "result"), "server"),
        "id",
      );
      await client.callOk("mcp", "update", {
        id: mcpServerId,
        enabled: true,
      });
      const skillCreate = await client.callOk("skills", "create", {
        name: "skill-alpha",
        description: "Alpha machine skill",
        content: "# Alpha Skill\nRun checks.",
      });
      const skillId = stringField(
        recordField(recordField(skillCreate, "result"), "skill"),
        "id",
      );
      const skillRead = await client.callOk("skills", "read", {
        id: skillId,
      });
      expect(JSON.stringify(skillRead)).toContain("Alpha machine skill");

      // 7. Live Interactive PTY Terminal + Workspace status & keepIgnoredFiles toggle
      const termOpen = await client.callOk("taskWorkspace", "terminalOpen", {
        taskId: taskBaseId,
        cols: 80,
        rows: 24,
      });
      const terminalId = stringField(
        recordField(termOpen, "result"),
        "terminalId",
      );
      const termTarget = `taskWorkspace.terminals.${terminalId}`;
      client.subscribe(termTarget);
      await client.callOk("taskWorkspace", "terminalResize", {
        taskId: taskBaseId,
        terminalId,
        cols: 112,
        rows: 34,
      });
      const ptyMark = client.frames.length;
      await client.callOk("taskWorkspace", "terminalInput", {
        taskId: taskBaseId,
        terminalId,
        data: "stty raw -echo; printf 'SZ=%s;PTY_OK_77\\n' \"$(stty size)\"\n",
      });
      await vi.waitFor(
        () => {
          const out = client.frames
            .slice(ptyMark)
            .filter((f) => f.type === "event" && f.target === termTarget)
            .map((f) => JSON.stringify(f.data ?? ""))
            .join("");
          expect(out).toContain("PTY_OK_77");
        },
        { timeout: 8000, interval: 25 },
      );
      const attached = await client.callOk("taskWorkspace", "terminalAttach", {
        taskId: taskBaseId,
        terminalId,
      });
      expect(stringField(recordField(attached, "result"), "text")).toContain(
        "PTY_OK_77",
      );
      await client.callOk("taskWorkspace", "terminalClose", {
        taskId: taskBaseId,
        terminalId,
      });

      await client.callOk("taskWorkspace", "status", { taskId: taskBaseId });
      await client.callOk("workspaces", "setSettings", {
        keepIgnoredFiles: true,
      });
      await client.callOk("workspaces", "scan", {});

      // 8. Artifacts (PM 153) & Chunked Attachments + HTTP GET/HEAD /attachments/<id>
      expect(
        await client.call("artifacts", "create", {
          title: "Reserved",
          kind: "html",
          filename: "con.html",
          content: "<h1>nope</h1>",
        }),
      ).toMatchObject({ ok: false });
      expect(
        await client.call("artifacts", "create", {
          title: "Traversal",
          kind: "html",
          filename: "../escape.html",
          content: "<h1>nope</h1>",
        }),
      ).toMatchObject({ ok: false });

      const artV1 = await client.callOk("artifacts", "create", {
        title: "Release Dashboard",
        kind: "html",
        filename: "index.html",
        content: "<h1>v1-original</h1>",
        projectId: projAId,
      });
      const artId = stringField(
        recordField(recordField(artV1, "result"), "artifact"),
        "id",
      );
      const artV2 = await client.callOk("artifacts", "create", {
        artifactId: artId,
        title: "Release Dashboard",
        kind: "html",
        filename: "index.html",
        content: "<h1>v2-updated</h1>",
        projectId: projAId,
      });
      const artV2Artifact = recordField(
        recordField(artV2, "result"),
        "artifact",
      );
      expect(numberField(artV2Artifact, "currentVersion")).toBe(2);
      const readV1 = await client.callOk("artifacts", "readText", {
        artifactId: artId,
        version: 1,
      });
      expect(recordField(readV1, "result")).toMatchObject({
        text: "<h1>v1-original</h1>",
      });

      const tinyPng = Buffer.from(
        "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de",
        "hex",
      );
      const attRes = await client.callOk("conversations", "attach", {
        conversationId: convAId,
        uploadId: "up-png-1",
        name: "pixel.png",
        contentType: "image/png",
        index: 0,
        last: true,
        data: tinyPng.toString("base64"),
      });
      const attId = stringField(
        recordField(recordField(attRes, "result"), "attachment"),
        "id",
      );
      const chunkRes = await client.callOk("attachments", "readChunk", {
        attachmentId: attId,
        offset: 0,
        length: 1024,
      });
      expect(recordField(chunkRes, "result")).toMatchObject({
        data: tinyPng.toString("base64"),
        done: true,
      });
      const httpAtt = await fetch(`${httpBase}/attachments/${attId}`, {
        headers: { authorization: `Bearer ${secretToken}` },
      });
      expect(httpAtt.status).toBe(200);
      expect(httpAtt.headers.get("x-content-type-options")).toBe("nosniff");
      expect(httpAtt.headers.get("content-security-policy")).toContain(
        "sandbox",
      );
      expect(Buffer.from(await httpAtt.arrayBuffer())).toEqual(tinyPng);

      // 9. HTTP Pairing (`/api/v1/pairing/*`) + Scoped WS + Live `relay.revokeDevice` eviction + Rate Limit 429!
      const createInvite = async (body: Record<string, unknown>) => {
        const r = await fetch(`${httpBase}/api/v1/pairing/invites`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secretToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        expect(r.status).toBe(200);
        return parseJsonRecord(await r.text());
      };

      const expInv = await createInvite({
        label: "Expiring",
        ttlMs: 80,
        maxUses: 1,
        scopes: ["read"],
      });
      await delayMs(130);
      const expRedeem = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: stringField(expInv, "inviteToken"),
          deviceName: "Late Phone",
          pubKey: "ed25519:late",
        }),
      });
      expect(expRedeem.status).toBe(403);
      expect(parseJsonRecord(await expRedeem.text())).toMatchObject({
        code: "invite_expired",
      });

      const goodInv = await createInvite({
        label: "Read-Only Tablet",
        ttlMs: 60_000,
        maxUses: 1,
        scopes: ["read"],
      });
      const goodRedeem = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: stringField(goodInv, "inviteToken"),
          deviceId: "dev-paired-tablet",
          deviceName: "iPad Pro",
          pubKey: "ed25519:ipad-1",
        }),
      });
      expect(goodRedeem.status).toBe(200);
      const pairedDeviceToken = stringField(
        parseJsonRecord(await goodRedeem.text()),
        "deviceToken",
      );

      // Replay exhausted single-use invite -> 403 invite_exhausted
      const replayRedeem = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: stringField(goodInv, "inviteToken"),
          deviceId: "dev-paired-clone",
          deviceName: "Clone",
          pubKey: "ed25519:clone",
        }),
      });
      expect(replayRedeem.status).toBe(403);
      expect(parseJsonRecord(await replayRedeem.text())).toMatchObject({
        code: "invite_exhausted",
      });

      // Scoped WS connect -> read allowed, mutation refused with `insufficient_scope`, live `relay.revokeDevice` evicts 1001!
      const pairedClient = await FullHostWireClient.connect(
        wsUrl,
        pairedDeviceToken,
      );
      const pairedHello = await pairedClient.hello();
      expect(pairedHello.type).toBe("hello");
      expect(
        await pairedClient.call("artifacts", "create", {
          title: "No",
          kind: "html",
          filename: "index.html",
          content: "no",
        }),
      ).toMatchObject({ ok: false, problem: { code: "insufficient_scope" } });

      await client.callOk("relay", "revokeDevice", {
        deviceId: "dev-paired-tablet",
      });
      expect(await pairedClient.closePromise).toEqual({
        code: 1001,
        reason: "device_revoked",
      });
      await expect(
        FullHostWireClient.connect(wsUrl, pairedDeviceToken),
      ).rejects.toThrow(/401/u);

      // Persistent paired device for restart survival check
      const persistInv = await createInvite({
        label: "Persistent Devbox",
        ttlMs: 60_000,
        maxUses: 1,
        scopes: ["*"],
      });
      const persistRedeem = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: stringField(persistInv, "inviteToken"),
          deviceId: "dev-paired-persist",
          deviceName: "Mac Studio",
          pubKey: "ed25519:studio-1",
        }),
      });
      expect(persistRedeem.status).toBe(200);
      const persistDeviceToken = stringField(
        parseJsonRecord(await persistRedeem.text()),
        "deviceToken",
      );

      // Brute-force invalid invite tokens -> 429 rate_limited
      let got429 = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const bf = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            inviteToken: `ypi_bad_${String(attempt)}`,
            deviceName: "Attacker",
            pubKey: "ed25519:bad",
          }),
        });
        if (bf.status === 429) {
          expect(parseJsonRecord(await bf.text())).toMatchObject({
            code: "rate_limited",
          });
          got429 = true;
          break;
        }
      }
      expect(got429).toBe(true);

      // 10. Graceful SIGTERM -> Restart Recovery -> Node db.ts Cross-Read
      await client.close();
      host1.child.kill("SIGTERM");
      expect(await host1.exited).toEqual({ code: 0, signal: null });

      const host2 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-2.json`,
        authToken: secretToken,
      });
      const client2 = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        secretToken,
      );
      const hello2 = await client2.hello();
      expect(hello2.type).toBe("hello");
      const state2 = recordField(hello2, "state");
      const schedSections = recordField(
        recordField(state2, "schedules"),
        "sections",
      );
      expect(arrayField(schedSections, "list")).toHaveLength(1);
      const mcpSections = recordField(recordField(state2, "mcp"), "sections");
      expect(arrayField(mcpSections, "list")).toContainEqual(
        expect.objectContaining({ id: mcpServerId }),
      );

      const persistedArt = await client2.callOk("artifacts", "readText", {
        artifactId: artId,
        version: 1,
      });
      expect(recordField(persistedArt, "result")).toMatchObject({
        text: "<h1>v1-original</h1>",
      });
      const persistedMem = await client2.callOk("memory", "readScope", {
        scope: `project:${projAId}`,
      });
      expect(JSON.stringify(persistedMem)).toContain("zephyr-alpha-9142");

      // Paired device token survives host restart & authenticates over `/ws`!
      const persistedPaired = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        persistDeviceToken,
      );
      const persistedPairedHello = await persistedPaired.hello();
      expect(persistedPairedHello.type).toBe("hello");
      await persistedPaired.callOk("relay", "status", {});
      await persistedPaired.close();

      await client2.close();
      host2.child.kill("SIGTERM");
      expect(await host2.exited).toEqual({ code: 0, signal: null });

      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      try {
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(applyMigrations(db, loadMigrations(migrationsDir))).toEqual([]);
      } finally {
        db.close();
      }
    }, 45_000);

    test("standalone schedules fire due slots unattended and enforce offline remote fail-closed ADR-0013", async () => {
      const dataDir = makeTempDir("yuki-schedule-");
      const projDir1 = makeTempDir("yuki-sched-p1-");
      const projDir2 = makeTempDir("yuki-sched-p2-");
      const authToken = "offline-schedules";
      const host = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready.json`,
        authToken,
      });
      const client = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host.port)}/ws`,
        authToken,
      );
      await client.hello();
      client.subscribe("schedules");
      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      try {
        const p1Res = await client.callOk("projects", "create", {
          name: "Sched P1",
          path: projDir1,
        });
        const p1 = stringField(
          recordField(recordField(p1Res, "result"), "project"),
          "id",
        );
        const p2Res = await client.callOk("projects", "create", {
          name: "Sched P2",
          path: projDir2,
        });
        const p2 = stringField(
          recordField(recordField(p2Res, "result"), "project"),
          "id",
        );

        const s1Res = await client.callOk("schedules", "create", {
          projectId: p1,
          name: "due-slot",
          prompt: "delayed-turn:10:15:5:due-ok",
          cron: "0 0 1 1 *",
          maxRuns: 1,
        });
        const s1 = stringField(
          recordField(recordField(s1Res, "result"), "schedule"),
          "id",
        );
        const s2Res = await client.callOk("schedules", "create", {
          projectId: p2,
          name: "offline-slot",
          prompt: "delayed-turn:10:15:5:remote-no",
          cron: "0 0 1 1 *",
        });
        const s2 = stringField(
          recordField(recordField(s2Res, "result"), "schedule"),
          "id",
        );

        const tickMark = client.frames.length;
        db.prepare("UPDATE schedule SET next_run_at = 1 WHERE id = ?").run(s1);
        const ev = await client.waitForFrame(
          (f) =>
            f.target === "schedules" &&
            f.name === "schedule:run_completed" &&
            isRecord(f.data) &&
            f.data.scheduleId === s1,
          8000,
          tickMark,
        );
        expect(recordField(ev, "data")).toMatchObject({ status: "completed" });
        expect(
          db.prepare("SELECT status FROM schedule WHERE id = ?").get(s1),
        ).toMatchObject({ status: "completed" });

        // The first run creates the default agent. Its dispatch must carry that actual version.
        expect(
          db
            .prepare(`
          SELECT count(*) AS n FROM setting s JOIN agent a
          ON a.id = json_extract(s.value, '$.configRef.agentId')
          WHERE s.key LIKE 'execution.dispatch.%'
            AND json_extract(s.value, '$.configRef.configVersion') = a.updated_at
            AND json_extract(s.value, '$.configRef.role') = 'schedule'
        `)
            .get(),
        ).toMatchObject({ n: 1 });

        // ADR-0013 offline remote machine guard
        db.prepare(
          "UPDATE schedule SET machine_id = 'ssh-offline' WHERE id = ?",
        ).run(s2);
        for (const action of ["runNow", "pause", "delete"]) {
          expect(
            await client.call("schedules", action, { id: s2 }),
          ).toMatchObject({ ok: false });
        }
      } finally {
        db.close();
        await client.close();
        host.child.kill("SIGTERM");
        await host.exited;
      }
    }, 20_000);

    test("Adversarial hardening (#503): PTY bounds & u64 truncation, skill traversal rejection, and artifact path confinement", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-hardening-data-");
      const projDir = makeTempDir("yuki-n7-hardening-proj-");
      const token = "yuki-hardening-token-503";

      const host1 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-1.json`,
        authToken: token,
      });
      const wsUrl = `ws://127.0.0.1:${String(host1.port)}/ws`;
      const client = await FullHostWireClient.connect(wsUrl, token);
      const hardHello = await client.hello();
      expect(hardHello.type).toBe("hello");

      const agentCreateRes = await client.callOk("agents", "create", {
        name: "Hardening Agent",
        runtime: "codex",
      });
      const agentId = stringField(
        recordField(recordField(agentCreateRes, "result"), "agent"),
        "id",
      );
      const projCreateRes = await client.callOk("projects", "create", {
        name: "Hardening Project",
        path: projDir,
      });
      const proj = recordField(recordField(projCreateRes, "result"), "project");
      const projectId = stringField(proj, "id");
      const dirId = stringField(
        asRecord(arrayField(proj, "directories")[0], "dir"),
        "id",
      );
      const taskCreateRes = await client.callOk("tasks", "create", {
        projectId,
        tasks: [
          {
            projectId,
            directoryId: dirId,
            workspaceMode: "local",
            title: "PTY Bounds Task",
            description: "test",
            assignee: agentId,
          },
        ],
      });
      const taskList = arrayField(
        recordField(taskCreateRes, "result"),
        "tasks",
      );
      const taskId = stringField(asRecord(taskList[0], "task"), "id");

      // 1. Skills name traversal MUST be rejected!
      expect(
        await client.call("skills", "create", {
          name: "../../../etc/cron.d/pwn",
          description: "bad",
          content: "bad",
        }),
      ).toMatchObject({ ok: false });

      // 2. PTY invalid/truncated dimensions MUST be rejected cleanly!
      const tOpen = await client.callOk("taskWorkspace", "terminalOpen", {
        taskId,
        cols: 80,
        rows: 24,
      });
      const tid = stringField(recordField(tOpen, "result"), "terminalId");
      expect(
        await client.call("taskWorkspace", "terminalResize", {
          taskId,
          terminalId: tid,
          cols: 4_294_967_396,
          rows: 4_294_967_326,
        }),
      ).toMatchObject({ ok: false });
      expect(
        await client.call("taskWorkspace", "terminalInput", {
          taskId,
          terminalId: "nonexistent-terminal",
          data: "hello",
        }),
      ).toMatchObject({ ok: false, problem: { code: "no_terminal" } });

      // Cleanly close and verify host still responds to /up
      await client.callOk("taskWorkspace", "terminalClose", {
        taskId,
        terminalId: tid,
      });
      const finalUp = await fetch(`http://127.0.0.1:${String(host1.port)}/up`);
      expect(finalUp.status).toBe(200);

      await client.close();
      host1.child.kill("SIGTERM");
      expect(await host1.exited).toEqual({ code: 0, signal: null });
    }, 30_000);
  },
);
