import { existsSync } from "node:fs";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import {
  isValidMachineResources,
  MachineResourceService,
} from "../src/machine-resources";
import { SshHosts } from "../src/ssh/hosts";
import {
  bloodServerBin,
  Cp1Sandbox,
  insertSessionRow,
  mockAcpAgentPath,
} from "./blood-cp1-harness";

it.skipIf(
  process.platform !== "linux" ||
    (process.env.YUKI_REQUIRE_BLOOD_BIN !== "1" && !existsSync(bloodServerBin)),
)(
  "Linux Blood broker samples one live ACP tree through the Host resource service",
  async () => {
    const sandbox = new Cp1Sandbox();
    try {
      const dir = sandbox.makeTempDir("ys-res-");
      const host = sandbox.openHost(dir, join(dir, "host.sqlite"), "fp-res");
      const broker = await host.daemon.ensureConnected();
      sandbox.trackPid(broker.hello.pid);
      expect(broker.hello.capabilities).toContain("machine.resources");
      const empty = await broker.request("machine.resources", {});
      expect(isValidMachineResources(empty.machine)).toBe(true);
      expect(empty).toMatchObject({
        platform: "linux",
        sessions: [],
        totalLiveSessions: 0,
        sessionsTruncated: false,
        warnings: [],
      });
      expect(empty.machine.cpu.usedCores).toBeNull();
      const rec = insertSessionRow(host.store, {
        id: "s-res",
        agentId: "agent-acp",
        runtime: "acp.mock",
        cwd: dir,
        purpose: "chat",
        conversationId: "conv-chat-1",
      });
      const started = await host.sessions.blood.drivers.start(rec, {
        driverProtocol: "acp",
        acpCommand: process.execPath,
        acpArgs: [mockAcpAgentPath, "--session-id", "acp-res"],
      });
      sandbox.trackPid(started.childPid);
      const sample = await broker.request("machine.resources", {});
      expect(sample.sessions).toHaveLength(1);
      expect(sample.sessions[0]).toMatchObject({
        sessionId: started.nativeId,
        hostId: rec.id,
        runtimeId: rec.runtime,
        cwd: dir,
        running: false,
        memoryKind: "rss-sum",
        quality: "estimated-tree",
        cpuCores: null,
        cpuPercentOfMachine: null,
      });
      expect(sample.sessions[0]?.processCount).toBeGreaterThan(0);
      expect(sample.sessions[0]?.memoryBytes).toBeGreaterThan(0);
      expect(sample.machine.cpu.percent).toBeGreaterThanOrEqual(0);
      expect(
        sample.machine.memory.usedBytes + sample.machine.memory.availableBytes,
      ).toBe(sample.machine.memory.totalBytes);

      const service = new MachineResourceService({
        primaryId: "primary-blood-cp1",
        store: host.store,
        ssh: new SshHosts(host.store, {
          wire: host.wire,
          dataDir: dir,
          configDir: join(dir, "empty-ssh"),
          warn: () => undefined,
        }),
        sessions: host.sessions,
        localDaemon: host.daemon,
        diskPath: dir,
        timer: false,
      });
      const result = await service.sampleMachine("primary-blood-cp1");
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]).toMatchObject({
        sessionId: started.nativeId,
        agentId: "agent-acp",
        conversationId: "conv-chat-1",
      });
      expect(result.sessions[0]?.cpuCores).toBeGreaterThanOrEqual(0);
      await host.sessions.blood.dispose(rec);
      const disposed = await broker.request("machine.resources", {});
      expect(disposed.totalLiveSessions).toBe(0);
      // A draining pre-upgrade broker advertised the method without the machine fields.
      vi.spyOn(broker, "request").mockImplementationOnce(
        vi.fn().mockResolvedValue({ sampledAt: 0, sessions: [] }),
      );
      const recovered = await service.sampleMachine("primary-blood-cp1");
      expect(isValidMachineResources(recovered.machine)).toBe(true);
      expect(recovered.sampledAt).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
      await sandbox.cleanup();
    }
  },
  20_000,
);
