import { sqlText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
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
import { layerArchive } from "../../../packages/reposcan/test/fixtures/layerfs-package";
import { sendLayerPackage } from "../src/ssh/transfer";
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
        machineId: expectPresent(
          world.host.store.readValue(
            sqlText,
            "SELECT id FROM machine WHERE kind = 'primary'",
          ),
        ),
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
      expect(
        await world.call("layerfs", "setLimit", {
          ...local,
          maxWorkspaces: 0,
        }),
      ).toEqual({ ok: false, reason: "invalid" });
      expect(
        await world.call("layerfs", "setLimit", {
          ...local,
          maxWorkspaces: 257,
        }),
      ).toEqual({ ok: false, reason: "invalid" });
      expect(
        await world.call("layerfs", "setLimit", {
          ...remote,
          maxWorkspaces: 32,
        }),
      ).toEqual({ ok: false, reason: "offline" });
      expect(
        await world.call("layerfs", "setLimit", {
          ...local,
          maxWorkspaces: 32,
        }),
      ).toEqual({
        ok: true,
        maxWorkspaces: 32,
        slots: { mountedCount: 0, maxWorkspaces: 32, daemonRunning: false },
      });
      await lab.connect(host.id);
      await until(
        () => lab.connection(host.id)?.program?.status === "running",
        "the SSH daemon",
        30_000,
      );
      expect(
        world.host.ssh.requireProgram(host.machineId).hello.capabilities,
      ).toEqual(
        expect.arrayContaining([
          "worktree.layerGuide",
          "worktree.layerLimit",
          "worktree.unmountLayer",
        ]),
      );
      expect(await world.call("layerfs", "guide", remote)).toMatchObject({
        status: await world.call("layerfs", "status", remote),
      });
      const bytes = Buffer.alloc(333_333, 0x7f);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const name = `${digest}.tar.gz`;
      writeFileSync(join(world.dataDir, name), bytes);
      const link = expectPresent(world.host.ssh.linkOf(host.machineId));
      await expect(
        sendLayerPackage(link, world.dataDir, "../bad"),
      ).rejects.toThrow();
      lab.ssh.plan({ truncate: 42 });
      await expect(
        sendLayerPackage(link, world.dataDir, digest),
      ).rejects.toThrow();
      expect(
        existsSync(join(lab.home, ".yuki-remote/tools/layerfs", name)),
      ).toBe(false);
      lab.ssh.plan({});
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
      // Hold the remote preflight across a disconnect. No second request may
      // install on a replacement connection, even with an available archive.
      const program = world.host.ssh.requireProgram(host.machineId);
      const target = `${program.hello.platform}-${program.hello.arch}`;
      vi.stubEnv("YUKI_LAYERFS_PACKAGES", world.dataDir);
      writeFileSync(
        join(world.dataDir, "packages.json"),
        JSON.stringify({
          [target]: { url: "", sha256: digest },
        }),
      );
      const preflight = Promise.withResolvers<"noPackage">();
      const forward = program.request.bind(program);
      const request = vi
        .spyOn(program, "request")
        .mockImplementation((method, params, timeout) =>
          method === "worktree.layerfs"
            ? preflight.promise
            : forward(method, params, timeout),
        );
      const layerCalls = () =>
        request.mock.calls.filter(([method]) => method === "worktree.layerfs");
      const installing = world.call("layerfs", "install", remote);
      await until(() => layerCalls().length > 0, "remote preflight");
      expect(await world.call("layerfs", "install", remote)).toBe("installing");
      await lab.disconnect(host.id);
      await until(
        () => !world.host.ssh.online(host.machineId),
        "SSH disconnected",
      );
      preflight.resolve("noPackage");
      expect(await installing).toBe("offline");
      expect(layerCalls()).toEqual([
        ["worktree.layerfs", { action: "status", packages: {} }, 15_000],
      ]);
      request.mockRestore();
      expect(await world.call("layerfs", "install", remote)).toBe("offline");
      expect(await world.call("layerfs", "disable", remote)).toBe("offline");
      expect(await world.call("layerfs", "status", local)).toBe("enabled");
    } finally {
      vi.unstubAllEnvs();
      await lab.close();
    }
  },
  60_000,
);

// Requires a machine that passes the real platform, disk and FUSE checks.
// sshyard runs the real remote program under a temporary home. Only the CLI
// fixture from the archive may be used for the mount.
it.skipIf(process.env.YUKI_TEST_LAYERFS_SSH !== "1")(
  "transfers an offline package to a clean SSH daemon and enables it there",
  async () => {
    const lab = await yard({}, usual);
    const { world } = lab;
    try {
      const { host } = await lab.lab();
      const remote = { machineId: host.machineId };
      const bytes = layerArchive(world.dataDir);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const key = `${process.platform}-${process.arch}`;
      vi.stubEnv("YUKI_LAYERFS_PACKAGES", world.dataDir);
      writeFileSync(join(world.dataDir, `${sha256}.tar.gz`), bytes);
      writeFileSync(
        join(world.dataDir, "packages.json"),
        JSON.stringify({ [key]: { url: "", sha256 } }),
      );
      await lab.connect(host.id);
      await until(
        () => world.host.ssh.online(host.machineId),
        "SSH daemon",
        30_000,
      );
      expect(await world.call("layerfs", "guide", remote)).toMatchObject({
        status: "installable",
        checks: { installed: false },
      });
      const settings = "worktrees/.layerfs/settings.json";
      const file = join(lab.home, ".yuki-remote", settings);
      expect(existsSync(file)).toBe(false);
      expect(await world.call("layerfs", "install", remote)).toBe("enabled");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        enabled: true,
        packageId: sha256,
      });
      expect(await world.call("layerfs", "guide", remote)).toMatchObject({
        status: "enabled",
        checks: { installed: true },
      });
      expect(existsSync(join(world.dataDir, settings))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await lab.close();
    }
  },
  60_000,
);
