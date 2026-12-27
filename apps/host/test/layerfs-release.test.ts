import { sqlText } from "@yuki/host-core/store";
import { layerArchive } from "../../../packages/reposcan/test/fixtures/layerfs-package";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { CLAUDE, registryOf, World } from "./world";

const release = vi.hoisted(() => ({}));
vi.mock("../src/layerfs-packages.json", () => ({ default: release }));
vi.mock("../../../packages/reposcan/src/layerfs/checks", async (original) => ({
  ...(await original<
    typeof import("../../../packages/reposcan/src/layerfs/checks")
  >()),
  layerChecks: async () => ({ system: "test" }),
}));

it.skipIf(!["linux", "darwin"].includes(process.platform))(
  "a clean primary gets the pinned native package only on click, then reuses the verified installation",
  async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const target = {
        machineId: world.host.store.readValue(
          sqlText,
          "SELECT id FROM machine WHERE kind = 'primary'",
        ),
      };
      const bytes = layerArchive(world.dataDir);
      const url = "https://packages.example.invalid/native";
      Object.assign(release, {
        [`${process.platform}-${process.arch}`]: {
          url,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      });
      const fetcher = vi.fn(async () => new Response(new Uint8Array(bytes)));
      vi.stubGlobal("fetch", fetcher);
      vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
      vi.stubEnv("YUKI_LAYERFS_PACKAGES", undefined);
      vi.stubEnv("PATH", `${dirname(process.execPath)}:/usr/bin:/bin`);
      const dir = join(world.dataDir, "tools/layerfs");
      expect(await world.call("layerfs", "guide", target)).toMatchObject({
        status: "installable",
      });
      expect(existsSync(dir)).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();
      expect(await world.call("layerfs", "install", target)).toBe("enabled");
      expect(fetcher).toHaveBeenCalledWith(
        url,
        expect.objectContaining({ redirect: "error" }),
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "packages.json"), "broken");
      expect(await world.call("layerfs", "install", target)).toBe("enabled");
      expect(await world.call("layerfs", "disable", target)).toBe("disabled");
      expect(await world.call("layerfs", "install", target)).toBe("enabled");
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await world.stop();
    }
  },
  30_000,
);
