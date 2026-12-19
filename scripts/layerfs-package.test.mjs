import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pack } from "./layerfs-package.mjs";

test("packages the native layout and pins the exact archive for offline and HTTPS distribution", {
  skip: process.platform === "win32",
}, async () => {
  const source = await mkdtemp(join(tmpdir(), "layer-build-"));
  try {
    const out = join(source, "dist");
    const bin = join(source, "target/release");
    await mkdir(bin, { recursive: true });
    await writeFile(join(source, "LICENSE"), "test");
    for (const name of ["layerfs", "layerfs-daemon"])
      await writeFile(join(bin, name), "test", { mode: 0o755 });
    const platform =
      process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
    const bundle = join(source, "target/bundle", platform);
    await mkdir(bundle, { recursive: true });
    const meta = {
      platform,
      profile: "release",
      source: {
        head: "1a8d46c24de70d217fa95e510c85beb2575ecfc6",
        dirty: false,
      },
    };
    await writeFile(join(bundle, "bundle.json"), JSON.stringify(meta));
    await writeFile(join(bundle, "layerfs-daemon"), "daemon", { mode: 0o755 });
    for (const base of ["", "https://packages.example.invalid"]) {
      const name = await pack(source, out, base);
      const file = join(out, name);
      const sha256 = createHash("sha256")
        .update(await readFile(file))
        .digest("hex");
      const packages = JSON.parse(
        await readFile(join(out, "packages.json"), "utf8"),
      );
      assert.deepEqual(packages[process.platform + "-" + process.arch], {
        sha256,
        url: base ? base + "/" + name : "",
      });
      const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
      assert.match(entries, /bin\/layerfs\n/);
      if (process.platform === "linux")
        assert.ok(entries.includes("bundle/" + platform + "/bundle.json"));
    }
    await assert.rejects(pack(source, out, "http://example.invalid"));
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
