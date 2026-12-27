import { expectPresent } from "../../../test/expect-present";
import { layerArchive } from "./fixtures/layerfs-package";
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
import {
  createLayerGuard,
  layerGuide,
  layerPackages,
  manageLayer,
  manageLayerDetailed,
  managedLayerBuildDir,
  managedLayerDir,
} from "../src/layerfs";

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
  20_000,
);

it.skipIf(process.platform === "win32")(
  "rejects a 2.0.0 CLI on activation without changing access for existing tasks",
  async () => {
    await manageLayer(root, "disable");
    const runtime = join(root, ".layerfs/runtime");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "old-version"), "");
    const result = await manageLayerDetailed(root, "install");
    expect(result.status).toBe("verifyFailed");
    expect(result.detail).toContain("2.0.1");
    expect(await layerBinary(root)).toBeUndefined();
    expect(await layerBinary(root, true)).toBe(join(root, "layerfs"));
  },
);

it.skipIf(process.platform === "win32")(
  "checks pinned bytes before extracting and activates the tested executable only",
  async () => {
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    vi.stubEnv("PATH", `${dirname(process.execPath)}:/usr/bin:/bin`);
    const archive = layerArchive(root);
    const fetcher = vi.fn(async () => new Response(new Uint8Array(archive)));
    vi.stubGlobal("fetch", fetcher);
    const key = `${process.platform}-${process.arch}`;
    const pkg = {
      url: "https://packages.example.invalid/v2.tar.gz",
      sha256: "0".repeat(64),
    };
    const packages = { [key]: pkg };
    vi.stubEnv("YUKI_LAYERFS_PACKAGES", undefined);
    fetcher.mockRejectedValueOnce(new Error("disconnected"));
    expect(
      await manageLayer(root, "install", packages, async () => undefined),
    ).toBe("downloadFailed");
    expect(existsSync(join(root, ".layerfs/settings.json"))).toBe(false);
    expect(
      await manageLayer(root, "install", packages, async () => undefined),
    ).toBe("checksumFailed");
    expect(existsSync(join(root, ".layerfs/settings.json"))).toBe(false);
    pkg.sha256 = createHash("sha256").update(archive).digest("hex");
    const shipped = await layerPackages(root, packages);
    expect(existsSync(join(root, "tools"))).toBe(false);
    const installed = manageLayer(
      root,
      "install",
      shipped,
      async () => undefined,
    );
    expect(await manageLayer(root, "status", packages)).toBe("installing");
    expect(await manageLayer(root, "install", shipped)).toBe("installing");
    expect(await installed).toBe("enabled");
    writeFileSync(join(root, ".layerfs/runtime/fail-mount"), "");
    expect(await manageLayer(root, "install", {}, async () => undefined)).toBe(
      "enabled",
    );
    const offline = join(root, "offline");
    writeFileSync(join(root, `${pkg.sha256}.tar.gz`), archive);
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
    expect(fetcher).toHaveBeenCalledTimes(3);
    const active = expectPresent(await layerBinary(root, true));
    expect(readFileSync(active, "utf8")).toContain("host CLI");
  },
  20_000,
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

it("uses Yuki's reviewed pins only on a clean host and honors offline policy", async () => {
  vi.stubEnv("YUKI_LAYERFS_PACKAGES", undefined);
  const pin = {
    url: "https://packages.example.invalid/tool",
    sha256: "1".repeat(64),
  };
  const release = { "darwin-arm64": pin };
  expect(await layerPackages(root, release)).toEqual(release);
  const dir = join(root, "tools/layerfs");
  expect(existsSync(dir)).toBe(false);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${pin.sha256}.tar.gz`), "offline");
  expect(await layerPackages(root, release)).toEqual({
    "darwin-arm64": { ...pin, url: "" },
  });
  writeFileSync(join(dir, "packages.json"), "{}");
  expect(await layerPackages(root, release)).toEqual({});
  writeFileSync(join(dir, "packages.json"), "broken");
  await expect(layerPackages(root, release)).rejects.toThrow();
  vi.stubEnv("YUKI_LAYERFS_PACKAGES", join(root, "missing"));
  expect(await layerPackages(root, release)).toEqual({});
});

it("keeps the administrator lock and rejects unsupported machines before fetching", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  vi.stubEnv("YUKI_LAYERFS_BIN", "");
  expect(await manageLayer(root, "install")).toBe("locked");
  vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
  expect(
    await manageLayer(root, "install", {}, async () => "unsupported" as const),
  ).toBe("unsupported");
  expect(existsSync(join(root, ".layerfs"))).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "linux")(
  "rejects an incomplete Linux bundle even with a matching archive digest",
  async () => {
    vi.stubEnv("PATH", `${dirname(process.execPath)}:/usr/bin:/bin`);
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    const bytes = layerArchive(root, false);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(root, `${sha256}.tar.gz`), bytes);
    const packages = { [`linux-${process.arch}`]: { url: "", sha256 } };
    expect(
      await manageLayer(root, "install", packages, async () => undefined, root),
    ).toBe("checksumFailed");
    expect(existsSync(join(root, ".layerfs/settings.json"))).toBe(false);
  },
);

it.skipIf(process.platform !== "linux")(
  "does not strand existing workspaces when a PATH bundle lacks the sandbox image",
  async () => {
    layerArchive(root, false);
    const bin = join(root, "staging", "bin");
    vi.stubEnv("PATH", bin);
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    expect(await manageLayer(root, "status", {}, async () => undefined)).toBe(
      "noPackage",
    );
    expect(await layerBinary(root, true)).toBe(join(bin, "layerfs"));
  },
);

it.skipIf(process.platform === "win32")(
  "discovers LayerFS from Yuki's managed local directory without PATH and reports guide directories",
  async () => {
    layerArchive(root);
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    vi.stubEnv("PATH", "");
    const guideBefore = await layerGuide(root, {});
    expect(guideBefore.installDir).toBe(managedLayerDir(root));
    expect(guideBefore.buildDir).toBe(managedLayerBuildDir(root));
    expect(guideBefore.checks?.installed).toBe(false);

    const staging = join(root, "staging");
    const target = managedLayerDir(root);
    mkdirSync(join(target, "bin"), { recursive: true });
    copyFileSync(join(staging, "bin/layerfs"), join(target, "bin/layerfs"));
    copyFileSync(
      join(staging, "bin/layerfs-daemon"),
      join(target, "bin/layerfs-daemon"),
    );
    chmodSync(join(target, "bin/layerfs"), 0o700);
    chmodSync(join(target, "bin/layerfs-daemon"), 0o700);
    if (process.platform === "linux") {
      const arch = process.arch === "x64" ? "x86_64" : "aarch64";
      const srcBundle = join(staging, "bundle", `linux-${arch}`);
      const dstBundle = join(target, "bundle", `linux-${arch}`);
      mkdirSync(dstBundle, { recursive: true });
      for (const name of [
        "layerfs",
        "layerfs-daemon",
        "layerfs-sandbox-helper",
        "bundle.json",
        "sandbox-image.tar",
      ]) {
        copyFileSync(join(srcBundle, name), join(dstBundle, name));
        if (!name.includes(".")) {
          chmodSync(join(dstBundle, name), 0o700);
        }
      }
    }

    const expectedStatus =
      process.platform === "linux" ? "automatic" : "available";
    expect(await manageLayer(root, "status", {}, async () => undefined)).toBe(
      expectedStatus,
    );
    expect(await layerBinary(root, true)).toBe(join(target, "bin/layerfs"));
  },
);

it.skipIf(process.platform === "win32")(
  "surfaces mount verification failure details via manageLayerDetailed",
  async () => {
    await manageLayer(root, "disable");
    mkdirSync(join(root, ".layerfs/runtime"), { recursive: true });
    writeFileSync(join(root, ".layerfs/runtime/fail-mount"), "");
    const outcome = await manageLayerDetailed(root, "install");
    expect(outcome.status).toBe("verifyFailed");
    expect(outcome.detail).toBeTruthy();
  },
  20_000,
);

it("isolates in-progress state when separate LayerGuard instances are supplied", async () => {
  const firstGuard = createLayerGuard();
  const secondGuard = createLayerGuard();
  let release!: () => void;
  const hold = new Promise<undefined>((resolve) => {
    release = () => {
      resolve(undefined);
    };
  });
  const pending = manageLayer(
    root,
    "install",
    {},
    () => hold,
    root,
    firstGuard,
  );
  // Same guard observes installing; an isolated guard does not leak busy state.
  expect(
    await manageLayer(root, "status", {}, undefined, root, firstGuard),
  ).toBe("installing");
  expect(
    await manageLayer(root, "status", {}, undefined, root, secondGuard),
  ).not.toBe("installing");
  release();
  await pending;
});
