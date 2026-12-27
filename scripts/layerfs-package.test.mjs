import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { catalog, buildSteps } from "./layerfs-release.mjs";
import { pack, digest } from "./layerfs-package.mjs";

test("packages the native layout and pins the exact archive for offline and HTTPS distribution", {
  skip: process.platform === "win32",
}, async () => {
  const source = await mkdtemp(join(tmpdir(), "layer-build-"));
  try {
    const out = join(source, "dist");
    const bin = join(source, "target/release");
    await mkdir(bin, { recursive: true });
    await writeFile(join(source, "LICENSE"), "test");
    for (const name of ["layerfs", "layerfs-daemon"]) {
      await writeFile(join(bin, name), "test", { mode: 0o755 });
    }
    const platform =
      process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
    const bundle = join(source, "target/bundle", platform);
    await mkdir(bundle, { recursive: true });
    const files = {};
    for (const entry of [
      "layerfs",
      "layerfs-daemon",
      "layerfs-sandbox-helper",
      "sandbox-image.tar",
      "licenses/SOURCES",
      "runtime/bin/bash",
      "runtime/bin/busybox",
    ]) {
      const path = join(bundle, entry);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "binary", { mode: 0o755 });
      files[entry] = await digest(path);
    }
    const meta = {
      files,
      version: "2.0.1",
      platform,
      profile: "release",
      source: {
        head: "55f2f59f06e53a1b86b1828aaf352ad904d6f15e",
        dirty: false,
      },
    };
    await writeFile(join(bundle, "bundle.json"), JSON.stringify(meta));
    let previous;
    for (const base of ["", "https://packages.example.invalid"]) {
      const name = await pack(source, out, base);
      if (previous) {
        assert.equal(name, previous);
      }
      previous = name;
      const file = join(out, name);
      const sha256 = createHash("sha256")
        .update(await readFile(file))
        .digest("hex");
      const packages = JSON.parse(
        await readFile(join(out, "packages.json"), "utf8"),
      );
      assert.deepEqual(packages[`${process.platform}-${process.arch}`], {
        sha256,
        url: base ? `${base}/${name}` : "",
      });
      if (base) {
        assert.deepEqual(await catalog([out]), packages);
        await assert.rejects(catalog([out, out]), /duplicate/u);
      } else {
        await assert.rejects(catalog([out]));
      }
      const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
      assert.match(entries, /bin\/layerfs\n/u);
      if (process.platform === "linux") {
        assert.ok(entries.includes("bundle/" + platform + "/bundle.json"));
      }
    }
    await assert.rejects(pack(source, out, "http://example.invalid"));
    await writeFile(join(out, previous), "changed");
    await assert.rejects(catalog([out]), /Invalid release package/u);
    if (process.platform === "linux") {
      for (const mismatch of [
        { version: "2.0.0" },
        { source: { ...meta.source, head: "0".repeat(40) } },
      ]) {
        await writeFile(
          join(bundle, "bundle.json"),
          JSON.stringify({ ...meta, ...mismatch }),
        );
        await assert.rejects(pack(source, out), /matching LayerFS/u);
      }
      await writeFile(join(bundle, "bundle.json"), JSON.stringify(meta));
      await rm(join(bundle, "sandbox-image.tar"));
      await assert.rejects(pack(source, out));
    }
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

test("stages native locked builds and seals Linux including corresponding sources", () => {
  const id = `sha256:${"1".repeat(64)}`;
  assert.throws(() => buildSteps("linux", "/src", "latest", id));
  assert.throws(() => buildSteps("win32", "/src"));
  const mac = buildSteps("darwin", "/src");
  assert.equal(mac.length, 1);
  assert.ok(mac[0].includes("--locked"));
  const sandbox = `sha256:${"2".repeat(64)}`;
  const linux = buildSteps("linux", "/src", id, sandbox);
  for (const [cargo] of [mac, linux]) {
    assert.equal(cargo[cargo.indexOf("--features") + 1], "layerfs-cli/tls");
  }
  assert.deepEqual(
    linux.slice(1).map((step) => step[2]),
    ["fetch", "daemon", "worker", "helper", "runtime", "seal", "sources"],
  );
  for (const step of linux.slice(1)) {
    assert.equal(step[1], "tools/linux_bundle.py");
    assert.equal(step[step.indexOf("--build-image") + 1], id);
    assert.equal(step[step.indexOf("--sandbox-image") + 1], sandbox);
  }
});
