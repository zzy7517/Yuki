import { expectPresent } from "../../../test/expect-present";
import type { MachineResourcesView } from "@yuki/client-contracts";
import type { RemoteMachineResourceSnapshot } from "@yuki/remote-protocol";
import { runDaemon } from "@yuki/remote/daemon";
import { paths as remotePaths } from "@yuki/remote/self";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isValidMachineResources,
  MachineResourceService,
} from "../src/machine-resources";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { RemoteProgram } from "../src/ssh/remote";
import { Store } from "@yuki/host-core/store";

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "../src/migrations",
);

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const sampleMachineView = (
  overrides: Partial<MachineResourcesView> = {},
): MachineResourcesView => ({
  sampledAt: 50_000,
  cpu: { logicalCores: 8, usedCores: 2.4, percent: 30, loadAvg1m: 1.5 },
  memory: {
    usedBytes: 12 * GIB,
    totalBytes: 32 * GIB,
    availableBytes: 20 * GIB,
    usedPercent: 38,
    pressure: "normal",
  },
  disk: { freeBytes: 180 * GIB, totalBytes: 500 * GIB, usedPercent: 64 },
  ...overrides,
});

const tempDirs: string[] = [];

function makeTestStore(): { store: Store; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yuki-machine-res-"));
  tempDirs.push(dir);
  const db = openDatabase(join(dir, "yuki.db"));
  applyMigrations(db, loadMigrations(migrationsDir));
  const store = new Store(db);
  return {
    store,
    close: () => {
      db.close();
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MachineResourceService", () => {
  it("enriches remote SSH session resources with host agent and task metadata and updates SSH cache", async () => {
    const { store, close } = makeTestStore();
    try {
      const now = 50_000;
      store.run(
        "INSERT INTO machine (id, kind, name, status, created_at) VALUES (?, 'primary', 'studio', 'online', ?)",
        "m-primary",
        now,
      );
      store.run(
        "INSERT INTO machine (id, kind, name, status, created_at) VALUES (?, 'ssh', 'lab', 'online', ?)",
        "m-ssh",
        now,
      );
      store.run(
        "INSERT INTO agent (id, name, runtime, machine_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "a-1",
        "Worker Alpha",
        "codex",
        "m-ssh",
        now,
        now,
      );
      store.run(
        "INSERT INTO project (id, name, machine_id, kind, created_at, updated_at) VALUES (?, ?, ?, 'project', ?, ?)",
        "p-1",
        "Repo",
        "m-ssh",
        now,
        now,
      );
      store.run(
        "INSERT INTO task (id, number, title, description, status, project_id, assignee_agent, created_at, updated_at) VALUES (?, ?, ?, '', 'in_progress', ?, ?, ?, ?)",
        "t-42",
        42,
        "Optimize build pipeline",
        "p-1",
        "a-1",
        now,
        now,
      );
      store.run(
        "INSERT INTO session (id, agent_id, task_id, runtime, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        "sess-host-1",
        "a-1",
        "t-42",
        "codex",
        "/srv/repo",
        now,
        now,
      );

      const remoteSnapshot: RemoteMachineResourceSnapshot = {
        sampledAt: now,
        platform: "linux",
        machine: sampleMachineView(),
        sessions: [
          {
            sessionId: "remote-sess-1",
            hostId: "sess-host-1",
            runtimeId: "codex",
            cwd: "/srv/repo",
            running: true,
            startedAt: now - 5000,
            memoryBytes: 512 * MIB,
            cpuCores: 1.2,
            cpuPercentOfMachine: 15,
            processCount: 4,
            memoryKind: "rss-sum",
            quality: "estimated-tree",
          },
        ],
        sessionsTruncated: false,
        totalLiveSessions: 1,
        warnings: [],
      };

      const updateResources = vi.fn();
      const request = vi.fn().mockResolvedValue(remoteSnapshot);
      const ssh = {
        requireMachine: vi.fn(),
        program: vi.fn().mockReturnValue({
          hello: { platform: "linux", capabilities: ["machine.resources"] },
          request,
        }),
        cachedResources: vi.fn(),
        updateResources,
      };
      const sessions = {
        liveLocalSessionInputs: vi.fn().mockReturnValue([]),
      };

      const service = new MachineResourceService({
        primaryId: "m-primary",
        store,
        ssh: ssh as never,
        sessions: sessions as never,
        diskPath: tmpdir(),
        timer: false,
        now: () => now,
      });

      const result = await service.sampleMachine("m-ssh");
      expect(request).toHaveBeenCalledWith(
        "machine.resources",
        {},
        expect.any(Number),
      );
      expect(updateResources).toHaveBeenCalledWith(
        "m-ssh",
        remoteSnapshot.machine,
      );
      expect(result.sessionsSupported).toBe(true);
      expect(result.machine?.cpu.percent).toBe(30);
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]).toMatchObject({
        sessionId: "remote-sess-1",
        agentId: "a-1",
        agentName: "Worker Alpha",
        taskId: "t-42",
        taskNumber: 42,
        taskTitle: "Optimize build pipeline",
        memoryBytes: 512 * MIB,
        cpuPercentOfMachine: 15,
        processCount: 4,
      });
      service.stop();
    } finally {
      close();
    }
  });

  it("degrades silently for legacy remote daemons without machine.resources capability", async () => {
    const { store, close } = makeTestStore();
    try {
      const request = vi.fn();
      const ssh = {
        requireMachine: vi.fn(),
        program: vi.fn().mockReturnValue({
          hello: {
            platform: "linux",
            capabilities: ["hello", "daemon.status"],
          },
          request,
        }),
        cachedResources: vi.fn().mockReturnValue(undefined),
        updateResources: vi.fn(),
      };
      const service = new MachineResourceService({
        primaryId: "m-primary",
        store,
        ssh: ssh as never,
        sessions: { liveLocalSessionInputs: () => [] } as never,
        diskPath: tmpdir(),
        timer: false,
        now: () => 10_000,
      });

      const result = await service.sampleMachine("m-legacy-ssh");
      // Must never send an unsupported RPC to an old daemon.
      expect(request).not.toHaveBeenCalled();
      expect(result).toEqual({
        machineId: "m-legacy-ssh",
        sampledAt: 10_000,
        platform: "linux",
        machine: null,
        sessionsSupported: false,
        sessions: [],
        sessionsTruncated: false,
        totalLiveSessions: 0,
        warnings: ["remote_unsupported"],
      });
      service.stop();
    } finally {
      close();
    }
  });

  it("degrades silently when an SSH machine is offline", async () => {
    const { store, close } = makeTestStore();
    try {
      const ssh = {
        requireMachine: vi.fn(),
        program: vi.fn().mockReturnValue(null),
        cachedResources: vi.fn(),
        updateResources: vi.fn(),
      };
      const service = new MachineResourceService({
        primaryId: "m-primary",
        store,
        ssh: ssh as never,
        sessions: { liveLocalSessionInputs: () => [] } as never,
        diskPath: tmpdir(),
        timer: false,
        now: () => 20_000,
      });

      const result = await service.sampleMachine("m-offline-ssh");
      expect(result.machine).toBeNull();
      expect(result.sessionsSupported).toBe(false);
      expect(result.warnings).toEqual(["machine_offline"]);
      service.stop();
    } finally {
      close();
    }
  });

  it("samples primary direct in-process sessions via OAR fallback when no LocalDaemon is active", async () => {
    const { store, close } = makeTestStore();
    try {
      const now = 30_000;
      store.run(
        "INSERT INTO machine (id, kind, name, status, created_at) VALUES (?, 'primary', 'studio', 'online', ?)",
        "m-primary",
        now,
      );
      store.run(
        "INSERT INTO agent (id, name, runtime, machine_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "a-local",
        "Local Agent",
        "claude",
        "m-primary",
        now,
        now,
      );
      store.run(
        "INSERT INTO project (id, name, machine_id, kind, created_at, updated_at) VALUES (?, ?, ?, 'project', ?, ?)",
        "p-local",
        "Local Repo",
        "m-primary",
        now,
        now,
      );
      store.run(
        "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES (?, ?, 'group', ?, ?, ?)",
        "c-1",
        "p-local",
        "Refactor daemon",
        now,
        now,
      );
      store.run(
        "INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        "sess-local-1",
        "a-local",
        "c-1",
        "claude",
        "/work",
        now,
        now,
      );

      const service = new MachineResourceService({
        primaryId: "m-primary",
        store,
        ssh: { requireMachine: vi.fn() } as never,
        sessions: {
          liveLocalSessionInputs: () => [
            {
              sessionId: "native-1",
              hostId: "sess-local-1",
              runtimeId: "claude",
              cwd: "/work",
              running: true,
              startedAt: now - 2000,
              readOarResources: async () => ({ rss: 300 * MIB, processes: 2 }),
            },
          ],
        } as never,
        diskPath: tmpdir(),
        timer: false,
        now: () => now,
      });

      const result = await service.sampleMachine("m-primary");
      expect(result.machineId).toBe("m-primary");
      expect(result.sessionsSupported).toBe(true);
      expect(result.machine).not.toBeNull();
      expect(
        expectPresent(result.machine).cpu.logicalCores,
      ).toBeGreaterThanOrEqual(1);
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]).toMatchObject({
        sessionId: "native-1",
        agentName: "Local Agent",
        conversationId: "c-1",
        conversationTitle: "Refactor daemon",
        memoryBytes: 300 * MIB,
        processCount: 2,
        quality: "oar-rss",
      });
      service.stop();
    } finally {
      close();
    }
  });

  it("reads hello.resources and machine.resources RPC from a live remote daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-daemon-res-"));
    tempDirs.push(dir);
    const at = remotePaths(dir);
    const daemonPromise = runDaemon({
      paths: at,
      loginShell: false,
      idleMs: 30_000,
      resourcePushMs: 0,
    });

    // Wait for the daemon socket to accept connections.
    const socket = await new Promise<ReturnType<typeof createConnection>>(
      (resolve, reject) => {
        const deadline = Date.now() + 5000;
        const attempt = (): void => {
          const conn = createConnection(at.socket);
          conn.once("connect", () => {
            resolve(conn);
          });
          conn.once("error", () => {
            conn.destroy();
            if (Date.now() > deadline) {
              reject(new Error("timed out connecting to test daemon"));
              return;
            }
            setTimeout(attempt, 25);
          });
        };
        attempt();
      },
    );

    const program = await RemoteProgram.openSocket(socket, {
      keepaliveMs: 5000,
      timeoutMs: 10_000,
      helloMs: 5000,
    });
    try {
      expect(program.hello.capabilities).toContain("machine.resources");
      expect(program.hello.resources).toBeDefined();
      expect(program.hello.resources?.cpu.logicalCores).toBeGreaterThanOrEqual(
        1,
      );
      expect(program.hello.resources?.memory.totalBytes).toBeGreaterThan(0);

      const snapshot = await program.request("machine.resources", {}, 5000);
      expect(snapshot.machine.cpu.logicalCores).toBeGreaterThanOrEqual(1);
      expect(snapshot.machine.memory.totalBytes).toBeGreaterThan(0);
      expect(snapshot.sessions).toEqual([]);
      expect(snapshot.totalLiveSessions).toBe(0);
      expect(snapshot.sessionsTruncated).toBe(false);

      await program.request("daemon.stop", { force: true }, 5000);
    } finally {
      program.close();
      await daemonPromise;
    }
  });

  it("rejects malformed or non-finite payloads in isValidMachineResources", () => {
    expect(isValidMachineResources(sampleMachineView())).toBe(true);
    expect(isValidMachineResources(null)).toBe(false);
    expect(
      isValidMachineResources({
        ...sampleMachineView(),
        memory: {
          usedBytes: Number.NaN,
          totalBytes: 100,
          availableBytes: 50,
          usedPercent: 50,
        },
      }),
    ).toBe(false);
    expect(
      isValidMachineResources({
        ...sampleMachineView(),
        disk: { freeBytes: 10, totalBytes: 0, usedPercent: 100 },
      }),
    ).toBe(false);
  });
});
