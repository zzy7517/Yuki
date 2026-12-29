import { existsSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, it, expect, vi } from "vitest";
import { usual, yard } from "./sshyard";
import { bloodServerBin, isPidAlive, waitPidGone } from "./blood-cp1-harness";

const bloodBinTest = it.skipIf(
  process.platform !== "linux" ||
    process.arch !== "x64" ||
    !existsSync(bloodServerBin),
);
afterEach(() => {
  vi.unstubAllEnvs();
});

bloodBinTest(
  "an SSH Host uses the Blood bridge and keeps the full Node daemon protocol",
  async () => {
    vi.stubEnv("YUKI_SSH_BACKEND", undefined);
    vi.stubEnv("YUKI_SSH_BLOOD_BIN", bloodServerBin);
    const lab = await yard({}, usual);
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { log } = await lab.details(host.id);
      expect(log).toContain("Blood SSH bridge");
      const program = lab.world.host.ssh.requireProgram(host.machineId);
      expect(program.hello.runtimes).toContain("scripted");
      const { sessions } = await program.request("daemon.status", {});
      expect(sessions).toEqual([]);

      // A version-only stub must never replace the last bridge that passed hello.
      const current = join(
        lab.home,
        ".yuki-remote",
        "bridge",
        "versions",
        "current",
      );
      const prior = readlinkSync(current);
      const invalid = join(lab.dir, "broken-bridge");
      writeFileSync(invalid, "#!/bin/sh\necho yuki-server broken\n");
      vi.stubEnv("YUKI_SSH_BLOOD_BIN", invalid);
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      expect(readlinkSync(current)).toBe(prior);
      const fallback = lab.world.host.ssh.requireProgram(host.machineId);
      expect(fallback.hello.pid).toBe(program.hello.pid);
      const details = await lab.details(host.id);
      expect(details.log).toContain("using Node relay");
    } finally {
      await lab.close();
    }
  },
  120_000,
);

bloodBinTest(
  "native SSH reconnects to the daemon that owns the journal across a build change",
  async () => {
    vi.stubEnv("YUKI_SSH_BACKEND", "blood");
    vi.stubEnv("YUKI_SSH_BLOOD_BIN", bloodServerBin);
    const lab = await yard(
      {
        bundle: async () => {
          throw new Error("unexpected JS deployment");
        },
      },
      usual,
    );
    let pid = 0;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const ssh = lab.world.host.ssh;
      const first = ssh.requireProgram(host.machineId);
      expect(first.hello.name).toBe("yuki-remote-blood");
      pid = first.hello.pid;
      const next = join(lab.dir, "new-version");
      writeFileSync(
        next,
        Buffer.concat([readFileSync(bloodServerBin), Buffer.from([0])]),
      );
      vi.stubEnv("YUKI_SSH_BLOOD_BIN", next);
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      const second = ssh.requireProgram(host.machineId);
      expect(second).not.toBe(first);
      expect(second.hello.sha256).toBe(first.hello.sha256);
      expect(second.hello.pid).toBe(pid);
      await lab.disconnect(host.id);
      expect(await waitPidGone(pid, 3000)).toBe(true);
    } finally {
      if (pid > 0 && isPidAlive(pid)) {
        process.kill(pid, "SIGTERM");
      }
      await lab.close();
    }
  },
  120_000,
);
