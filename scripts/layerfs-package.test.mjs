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
      version: "2.0.0",
      platform,
      profile: "release",
      source: {
        head: "1a8d46c24de70d217fa95e510c85beb2575ecfc6",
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
  const linux = buildSteps("linux", "/src", id, id);
  assert.deepEqual(
    linux.slice(1).map((step) => step[2]),
    [
      "register",
      "prepare",
      "daemon",
      "worker",
      "helper",
      "runtime",
      "seal",
      "sources",
    ],
  );
});
