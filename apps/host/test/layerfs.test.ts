import { it, expect, vi } from "vitest";
import { join } from "node:path";
import {
  copyFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { sendLayerPackage } from "../src/ssh/deploy";
import { usual, yard } from "./sshyard";
import { until } from "./world";

it.skipIf(process.platform === "win32")(
  "scopes LayerFS controls to the primary machine or the linked SSH daemon",
  async () => {
    const lab = await yard({}, usual);
    const { world } = lab;
    try {
      const { host } = await lab.lab();
      const remote = { machineId: host.machineId };
      const local = {
        machineId: world.host.store.value<string>(
          "SELECT id FROM machine WHERE kind = 'primary'",
        )!,
      };
      expect(await world.call("layerfs", "status", remote)).toBe("offline");
      expect(await world.call("layerfs", "guide", remote)).toEqual({
        status: "offline",
      });
      vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
      const before = await world.call("layerfs", "status", local);
      expect(await world.call("layerfs", "guide", local)).toMatchObject({
        status: before,
        checks: { system: expect.any(String), installed: expect.any(Boolean) },
      });
      await expect(
        world.call("layerfs", "disable", { machineId: "missing" }),
      ).rejects.toThrow();
      const bin = join(world.dataDir, "layerfs");
      copyFileSync(
        join(
          import.meta.dirname,
          "../../../packages/reposcan/test/fixtures/layerfs.cjs",
        ),
        bin,
      );
      chmodSync(bin, 0o700);
      vi.stubEnv("YUKI_LAYERFS_BIN", bin);
      expect(await world.call("layerfs", "disable", local)).toBe("disabled");
      expect(await world.call("layerfs", "install", local)).toBe("enabled");
      await lab.connect(host.id);
      await until(
        () => lab.connection(host.id)?.program?.status === "running",
        "the SSH daemon",
        30000,
      );
      expect(
        world.host.ssh.requireProgram(host.machineId).hello.capabilities,
      ).toContain("worktree.layerGuide");
      expect(await world.call("layerfs", "guide", remote)).toMatchObject({
        status: await world.call("layerfs", "status", remote),
      });
      const bytes = Buffer.alloc(333333, 0x7f);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const name = digest + ".tar.gz";
      writeFileSync(join(world.dataDir, name), bytes);
      const link = world.host.ssh.linkOf(host.machineId)!;
      await expect(
        sendLayerPackage(link, world.dataDir, "../bad"),
      ).rejects.toThrow();
      await sendLayerPackage(link, world.dataDir, digest);
      expect(
        readFileSync(join(lab.home, ".yuki-remote/tools/layerfs", name)).equals(
          bytes,
        ),
      ).toBe(true);
      expect(await world.call("layerfs", "disable", remote)).toBe("disabled");
      expect(
        existsSync(
          join(lab.home, ".yuki-remote/worktrees/.layerfs/settings.json"),
        ),
      ).toBe(true);
      expect(await world.call("layerfs", "status", local)).toBe("enabled");
    } finally {
      vi.unstubAllEnvs();
      await lab.close();
    }
  },
  60000,
);
