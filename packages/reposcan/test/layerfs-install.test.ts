import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { layerBinary } from "../src/layerfs/cli";
import { layerGuide, layerPackages, manageLayer } from "../src/layerfs";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-layer-test-"));
  const bin = join(root, "layerfs");
  copyFileSync(join(import.meta.dirname, "fixtures/layerfs.cjs"), bin);
  chmodSync(bin, 0o700);
  vi.stubEnv("YUKI_LAYERFS_BIN", bin);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")(
  "disables only new tasks and rechecks a mount before enabling",
  async () => {
    const bin = join(root, "layerfs");
    expect(await manageLayer(root, "disable")).toBe("disabled");
    expect(await layerBinary(root)).toBeUndefined();
    expect(await layerBinary(root, true)).toBe(bin);
    expect(await manageLayer(root, "install")).toBe("enabled");
    expect(await layerBinary(root)).toBe(bin);
    await manageLayer(root, "disable");
    writeFileSync(join(root, ".layerfs/runtime/fail-mount"), "");
    expect(await manageLayer(root, "install")).toBe("verifyFailed");
    expect(
      readdirSync(join(root, ".layerfs")).filter((name) =>
        name.startsWith("check-"),
      ),
    ).toEqual([]);
    expect(await layerBinary(root)).toBeUndefined();
    expect(await layerBinary(root, true)).toBe(bin);
  },
  20000,
);

it.skipIf(process.platform === "win32")(
  "checks pinned bytes before extracting and activates the tested executable only",
  async () => {
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    const build = join(root, "package");
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    const folder = join(build, "bundle", "linux-" + arch);
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(build, "bin"));
    for (const dir of [folder, join(build, "bin")])
      copyFileSync(join(root, "layerfs"), join(dir, "layerfs-daemon"));
    copyFileSync(join(root, "layerfs"), join(build, "bin/layerfs"));
    writeFileSync(join(folder, "bundle.json"), "{}");
    const archive = execFileSync("tar", [
      "-czf",
      "-",
      "-C",
      build,
      "bin",
      "bundle",
    ]);
    const fetcher = vi.fn(async () => new Response(new Uint8Array(archive)));
    vi.stubGlobal("fetch", fetcher);
    const key = process.platform + "-" + process.arch;
    const pkg = {
      url: "https://packages.example.invalid/v2.tar.gz",
      sha256: "0".repeat(64),
    };
    const packages = { [key]: pkg };
    vi.stubEnv("PATH", dirname(process.execPath) + ":/usr/bin:/bin");
    expect(
      await manageLayer(root, "install", packages, async () => undefined),
    ).toBe("checksumFailed");
    expect(existsSync(join(root, ".layerfs/settings.json"))).toBe(false);
    pkg.sha256 = createHash("sha256").update(archive).digest("hex");
    const installed = manageLayer(
      root,
      "install",
      packages,
      async () => undefined,
    );
    expect(await manageLayer(root, "status", packages)).toBe("installing");
    expect(await installed).toBe("enabled");
    const offline = join(root, "offline");
    writeFileSync(join(root, pkg.sha256 + ".tar.gz"), archive);
    pkg.url = "";
    expect(
      await manageLayer(
        offline,
        "install",
        packages,
        async () => undefined,
        root,
      ),
    ).toBe("enabled");
    expect(await layerBinary(offline, true)).toContain(pkg.sha256);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(readFileSync((await layerBinary(root, true))!, "utf8")).toContain(
      "host CLI",
    );
  },
  20000,
);

it("rejects untrusted package URLs and reports missing prerequisites", async () => {
  vi.stubEnv("YUKI_LAYERFS_PACKAGES", root);
  vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
  expect(await layerPackages(root)).toEqual({});
  writeFileSync(
    join(root, "packages.json"),
    JSON.stringify({
      "linux-x64": { url: "file:///tmp/unsafe", sha256: "0".repeat(64) },
    }),
  );
  await expect(layerPackages(root)).rejects.toThrow();
  expect(
    await manageLayer(root, "install", {}, async () => "needsFuse" as const),
  ).toBe("needsFuse");
});

it("checks an unused task root without creating it, downloading packages or changing settings", async () => {
  vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
  vi.stubEnv("PATH", "");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const directory = join(root, "new", "worktrees");
  const guide = await layerGuide(directory, {});
  expect(guide.status).toBe(await manageLayer(directory, "status"));
  expect(guide.checks).toMatchObject({
    installed: false,
    system: expect.any(String),
  });
  expect(existsSync(join(root, "new"))).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});
