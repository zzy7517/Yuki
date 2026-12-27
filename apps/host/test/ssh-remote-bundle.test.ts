/*
 * Regression tests for resolving and loading the prebuilt `@yuki/remote` bundle
 * in both a read-only packaged macOS app (`Yuki.app/Contents/Resources/host/`)
 * and a normal source checkout (`apps/host` -> `<repo>/apps/remote/dist`).
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundleOf, remoteBundleRootOf } from "../src/ssh/deploy";

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

function writeRemoteDist(root: string): {
  program: string;
  relay: string;
  sha256: string;
  relaySha256: string;
} {
  const dist = join(root, "apps", "remote", "dist");
  mkdirSync(dist, { recursive: true });
  const programBody = "module.exports = 'packaged-remote-program';\n";
  const relayBody = "module.exports = 'packaged-remote-relay';\n";
  const program = join(dist, "yuki-remote.cjs");
  const relay = join(dist, "yuki-remote-relay.cjs");
  writeFileSync(program, programBody);
  writeFileSync(relay, relayBody);
  const programHash = sha256(programBody);
  const relayHash = sha256(relayBody);
  writeFileSync(
    join(dist, "yuki-remote.meta.json"),
    `${JSON.stringify(
      {
        file: "apps/remote/dist/yuki-remote.cjs",
        sha256: programHash,
        relay: {
          file: "apps/remote/dist/yuki-remote-relay.cjs",
          sha256: relayHash,
        },
      },
      null,
      2,
    )}\n`,
  );
  return {
    program,
    relay,
    sha256: programHash,
    relaySha256: relayHash,
  };
}

function setReadOnlyRecursive(rootDir: string, readOnly: boolean): void {
  const walk = (dir: string): void => {
    if (!readOnly) {
      chmodSync(dir, 0o755);
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        chmodSync(full, readOnly ? 0o444 : 0o644);
      }
    }
    if (readOnly) {
      chmodSync(dir, 0o555);
    }
  };
  walk(rootDir);
}

describe("packaged and checkout remote bundle resolution", () => {
  it("loads embedded apps/remote/dist directly from a read-only Yuki.app bundle with zero writes", async () => {
    const temp = mkdtempSync(join(tmpdir(), "yuki-packaged-ro-"));
    const appBundle = join(temp, "Yuki.app");
    try {
      const resources = join(appBundle, "Contents", "Resources");
      const hostDir = join(resources, "host");
      const runtimeDir = join(hostDir, "runtime");
      const hostsFile = join(runtimeDir, "src", "ssh", "hosts.ts");
      mkdirSync(dirname(hostsFile), { recursive: true });
      writeFileSync(hostsFile, "// packaged hosts.ts placeholder\n");
      const expected = writeRemoteDist(hostDir);

      // Simulate macOS App Translocation read-only mount (no scripts/ dir, read-only tree).
      setReadOnlyRecursive(appBundle, true);

      // Reproduce the exact root calculation `hosts.ts` performs from its own path.
      const resolvedHostDir = join(dirname(hostsFile), "..", "..");
      const bundleRoot = remoteBundleRootOf(resolvedHostDir);
      expect(bundleRoot).toBe(hostDir);
      expect(existsSync(join(bundleRoot, "scripts", "remote.mjs"))).toBe(false);

      const loaded = await bundleOf(bundleRoot)();
      expect(loaded).toEqual(expected);
    } finally {
      setReadOnlyRecursive(appBundle, false);
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("keeps source-checkout auto-build behavior when running from apps/host", async () => {
    const temp = mkdtempSync(join(tmpdir(), "yuki-checkout-build-"));
    try {
      const hostsFile = join(temp, "apps", "host", "src", "ssh", "hosts.ts");
      mkdirSync(dirname(hostsFile), { recursive: true });
      writeFileSync(hostsFile, "// checkout hosts.ts placeholder\n");

      const inputs = [
        "packages/host-core/src/json-columns.ts",
        "packages/machine-library/src/migrations/0062-library-sync-applied.sql",
      ];
      for (const path of inputs) {
        mkdirSync(dirname(join(temp, path)), { recursive: true });
        writeFileSync(join(temp, path), "initial");
      }
      const marker = join(temp, "build-invoked");
      mkdirSync(join(temp, "scripts"), { recursive: true });
      writeFileSync(
        join(temp, "scripts", "remote.mjs"),
        `import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "apps", "remote", "dist");
mkdirSync(dist, { recursive: true });
const programBody = "module.exports = 'built-from-checkout';\\n";
const relayBody = "module.exports = 'built-relay-from-checkout';\\n";
writeFileSync(join(dist, "yuki-remote.cjs"), programBody);
writeFileSync(join(dist, "yuki-remote-relay.cjs"), relayBody);
const sha = (s) => createHash("sha256").update(s).digest("hex");
writeFileSync(
  join(dist, "yuki-remote.meta.json"),
  JSON.stringify({
    file: "apps/remote/dist/yuki-remote.cjs",
    sha256: sha(programBody),
    inputs:Object.fromEntries(${JSON.stringify(inputs)}.map(path=>[path,sha(readFileSync(join(root,path)))])),
    relay: {
      file: "apps/remote/dist/yuki-remote-relay.cjs",
      sha256: sha(relayBody),
    },
  }, null, 2) + "\\n",
);
writeFileSync(join(root, "build-invoked"), "1");
`,
      );

      const resolvedHostDir = join(dirname(hostsFile), "..", "..");
      const bundleRoot = remoteBundleRootOf(resolvedHostDir);
      expect(bundleRoot).toBe(temp);

      // 1) Missing dist triggers checkout build via scripts/remote.mjs.
      const built = await bundleOf(bundleRoot)();
      expect(existsSync(marker)).toBe(true);
      expect(built.program).toBe(
        join(temp, "apps", "remote", "dist", "yuki-remote.cjs"),
      );
      expect(built.relay).toBe(
        join(temp, "apps", "remote", "dist", "yuki-remote-relay.cjs"),
      );

      const bundle = bundleOf(bundleRoot);
      rmSync(marker);
      await bundle();
      expect(existsSync(marker)).toBe(false);
      for (const path of inputs) {
        writeFileSync(join(temp, path), "changed");
        await Promise.all([bundle(), bundle()]);
        expect(existsSync(marker), path).toBe(true);
        rmSync(marker);
      }

      // 2) Missing relay file alone also triggers rebuild rather than returning a broken path.
      rmSync(built.relay);
      const rebuilt = await bundleOf(bundleRoot)();
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(rebuilt.relay)).toBe(true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
