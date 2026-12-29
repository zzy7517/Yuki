/*
 * Isolated headless test harness for Wave 2 CP1 Blood E2E Session Cutover tests.
 * Uses only temporary directories and NEVER touches live `~/.yuki`.
 */
import {
  createWire,
  type WireTransport,
} from "@yuki/host-core/pipe/wire-service";
import { Store } from "@yuki/host-core/store";
import { offered } from "@yuki/runtimes";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { LocalDaemon } from "../src/local-daemon";
import { Sessions, type SessionRecord } from "../src/sessions";
import { projectRows } from "./project-rows";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const migrationsDir = resolvePath(import.meta.dirname, "../src/migrations");

export const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
export const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);
export const oarAdapterPath = join(
  repoRoot,
  "apps/remote/src/daemon/oar-adapter.ts",
);

export function readProp(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null) {
    return undefined;
  }
  return Reflect.get(target, key);
}

export function isPidAlive(pid: number): boolean {
  if (pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}

export async function waitPidGone(
  pid: number,
  timeoutMs = 2500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return !isPidAlive(pid);
}

export function writeOfflineOarRuntime(dir: string): string {
  const modulePath = join(dir, "offline-oar-cp1.cjs");
  const source = `"use strict";
module.exports = async function offlineOarCp1({ oar, kernel: kernelNs }) {
  const { defineRuntime } = oar;
  const { createSessionKernel, sealSession } = kernelNs;
  const rt = defineRuntime({
    id: "oar-mock",
    brand: { name: "Offline OAR CP1", icon: null },
    execution: "in-process",
    placement: "isolated",
    credentials: {
      scope: "single_account",
      management: "native",
      signInPaste: "code",
      usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
      env: [],
      stores: [],
    },
    installation: async () => ({
      kind: "available",
      via: "executable",
      command: "offline-oar-cp1",
    }),
    session: async (_inst, _options, context) => {
      const kernel = createSessionKernel();
      kernel.opened(context ?? { requested: "auto", placement: "isolated" });
      const base = {
        id: kernel.sessionId,
        capabilities: { queue: { durable: false }, attribution: "none", images: true },
        prompt: async (input) =>
          kernel.control({ kind: "prompt", input }, () => {
            queueMicrotask(() => {
              kernel.frame({
                type: "mock",
                native: {},
                events: [
                  { kind: "text_delta", text: "oar-reply:" + input },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ],
              });
            });
            return { kind: "accepted" };
          }),
        queue: async (input) =>
          kernel.control({ kind: "queue", input }, () => ({
            kind: "rejected",
            code: "unsupported",
            reason: "unused",
          })),
        abort: async () =>
          kernel.control({ kind: "abort" }, () => ({ kind: "accepted" })),
        dispose: async () => {
          await kernel.dispose(async (req) => {
            kernel.respond(req.id, { kind: "accepted" });
          });
        },
        rawEvents: (obs, cur) => kernel.rawEvents(obs, cur),
        records: () => kernel.records(),
        graph: () => kernel.graph(),
      };
      return sealSession(base);
    },
  });
  return [rt];
};
`;
  writeFileSync(modulePath, source, "utf8");
  return modulePath;
}

export interface HostHarness {
  readonly db: ReturnType<typeof openDatabase>;
  readonly store: Store;
  readonly daemon: LocalDaemon;
  readonly sessions: Sessions;
  readonly wire: WireTransport;
  readonly warnings: string[];
  readonly pushCount: Map<string, number>;
}

export class Cp1Sandbox {
  readonly #dirs: string[] = [];
  readonly #sessions: Sessions[] = [];
  readonly #daemons: LocalDaemon[] = [];
  readonly #dbs: ReturnType<typeof openDatabase>[] = [];
  readonly #pids = new Set<number>();

  trackPid(pid: number | null): void {
    if (pid !== null && pid > 0) {
      this.#pids.add(pid);
    }
  }

  makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    this.#dirs.push(dir);
    return dir;
  }

  openHost(
    dir: string,
    dbPath: string,
    fingerprint: string,
    seedBase = true,
  ): HostHarness {
    const db = openDatabase(dbPath);
    this.#dbs.push(db);
    applyMigrations(db, loadMigrations(migrationsDir));
    const store = new Store(db);
    const warnings: string[] = [];
    const now = Date.now();
    if (seedBase) {
      store.run(
        "INSERT OR IGNORE INTO machine (id, kind, name, created_at) VALUES (?, 'primary', 'Primary', ?)",
        "primary-blood-cp1",
        now,
      );
      store.run(
        "INSERT OR IGNORE INTO agent (id, name, runtime, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "agent-acp",
        "Blood ACP Agent",
        "acp.mock",
        "mock-model",
        now,
        now,
      );
      store.run(
        "INSERT OR IGNORE INTO agent (id, name, runtime, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "agent-oar",
        "OAR Agent",
        "oar-mock",
        "oar-model",
        now,
        now,
      );
      projectRows(db, {
        id: "proj-1",
        machineId: "primary-blood-cp1",
        path: dir,
        name: "CP1 Project",
        at: now,
      });
      store.run(
        "INSERT OR IGNORE INTO conversation (id, kind, name, project_id, created_at, updated_at) VALUES (?, 'group', ?, ?, ?, ?)",
        "conv-chat-1",
        "CP1 Chat",
        "proj-1",
        now,
        now,
      );
      store.run(
        "INSERT OR IGNORE INTO task (id, project_id, number, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        "task-1",
        "proj-1",
        1,
        "CP1 Task",
        "in_progress",
        now,
        now,
      );
      store.run(
        "INSERT OR IGNORE INTO conversation (id, kind, name, project_id, task_id, created_at, updated_at) VALUES ('conv-task-1', 'group', 'CP1 Task', 'proj-1', 'task-1', ?, ?)",
        now,
        now,
      );
      store.run(
        "INSERT OR IGNORE INTO task_run (id, task_id, status, created_at) VALUES (?, ?, ?, ?)",
        "task-run-1",
        "task-1",
        "running",
        now,
      );
    }
    const daemon = new LocalDaemon({
      dataDir: dir,
      primaryId: "primary-blood-cp1",
      store,
      warn: (msg) => {
        warnings.push(msg);
      },
      options: {
        root: join(dir, "brokers"),
        fingerprint,
        backend: "blood",
        bloodServerBin,
        idleMs: 60_000,
        unattendedMs: 60_000,
        remote: { helloMs: 5000, requestMs: 10_000 },
      },
    });
    this.#daemons.push(daemon);
    const wire = createWire();
    const pushCount = new Map<string, number>();
    const origPush = wire.push.bind(wire);
    wire.push = (target: string): void => {
      pushCount.set(target, (pushCount.get(target) ?? 0) + 1);
      origPush(target);
    };
    const sessions = new Sessions(store, {
      conversationTools: async (_agent, chat) => {
        const { SessionToolServers } = await import(
          "../src/tasks/session-tools"
        );
        const taskTools = new SessionToolServers(() => ({
          tiers: [],
          prompt: "",
        }));
        return taskTools.serve({
          worker: true,
          artifacts: false,
          roundBudget: undefined,
          extra: undefined,
          tools: [
            {
              name: "get_task",
              description: "Read this execution chat's task title",
              inputSchema: { type: "object", properties: {} },
              handler: () =>
                String(
                  store.value(
                    "SELECT title FROM task JOIN conversation ON task.id = conversation.task_id WHERE conversation.id = ?",
                    chat,
                  ),
                ),
            },
          ],
        });
      },
      wire,
      primary: { id: "primary-blood-cp1" },
      runtimes: offered({
        registry: { get: () => undefined, list: () => [] },
      }),
      remote: () => {
        throw new Error("SSH remote not used in local Blood CP1 test");
      },
      localDaemon: daemon,
      agentOf: (id) => ({
        id,
        name: id,
        runtime: id === "agent-oar" ? "oar-mock" : "acp.mock",
        model: "mock-model",
        instructions: "",
        persona: "",
        thinkingLevel: null,
        machineId: null,
        systemRole: null,
        avatarSeed: null,
        avatarSeeds: [],
        createdAt: now,
        updatedAt: now,
      }),
      bloodLaunch: (record) =>
        record.runtime.startsWith("acp")
          ? {
              driverProtocol: "acp",
              acpCommand: process.execPath,
              acpArgs: [mockAcpAgentPath, "--session-id", `acp-${record.id}`],
              model: record.model ?? "mock-model",
            }
          : null,
      warn: (msg) => {
        warnings.push(msg);
      },
    });
    this.#sessions.push(sessions);
    return { db, store, daemon, sessions, wire, warnings, pushCount };
  }

  async cleanup(): Promise<void> {
    for (const sessions of this.#sessions.splice(0)) {
      await sessions.closeAll();
    }
    for (const d of this.#daemons.splice(0)) {
      await d.stopBroker(true).catch(() => undefined);
      d.detach();
    }
    for (const pid of this.#pids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
    this.#pids.clear();
    for (const db of this.#dbs.splice(0)) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    for (const dir of this.#dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export function insertSessionRow(
  store: Store,
  opts: {
    readonly id: string;
    readonly agentId: string;
    readonly runtime: string;
    readonly cwd: string;
    readonly purpose: "chat" | "task";
    readonly conversationId?: string | null;
    readonly taskId?: string | null;
  },
): SessionRecord {
  const now = Date.now();
  // Migration 0031 moved the task link from session to its execution chat.
  const chat =
    opts.purpose === "task" ? "conv-task-1" : (opts.conversationId ?? null);
  store.run(
    "INSERT INTO session (id, agent_id, conversation_id, project_id, task_id, purpose, runtime, native_id, cwd, model, retired, created_at, updated_at, last_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0)",
    opts.id,
    opts.agentId,
    chat,
    "proj-1",
    null,
    "chat",
    opts.runtime,
    null,
    opts.cwd,
    "mock-model",
    now,
    now,
  );
  return {
    id: opts.id,
    agentId: opts.agentId,
    conversationId: chat,
    projectId: "proj-1",
    taskId: opts.taskId ?? null,
    purpose: "chat",
    runtime: opts.runtime,
    nativeId: null,
    nativeSessionFile: null,
    nativeFileVerifiedAt: null,
    cwd: opts.cwd,
    model: "mock-model",
    retired: false,
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    remoteSeq: null,
    chargedUsage: null,
    usageSeq: null,
    context: null,
  };
}
