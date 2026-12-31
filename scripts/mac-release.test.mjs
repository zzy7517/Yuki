import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  REMOTE_BINS_MANIFEST,
  REMOTE_BIN_NAME,
  assertEmbeddedRemoteBins,
  embedRemoteBloodBinaries,
  hostLayout,
} from "./mac-desktop-host.mjs";
import { releaseConfig } from "./mac-release-config.mjs";
import {
  NODE_RUNTIME_ENTITLEMENTS,
  resignBundle,
  resolveOptions,
  stage,
} from "./mac-release.mjs";

const MACH_O_64_LE = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);

const root = resolve(import.meta.dirname, "..");
const repository = "example/yuki-downloads";
const version = "1.2.0";
const build = 2;
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();

test("require a GitHub repository, stable version, commit and signing key", () => {
  for (const invalid of [
    { repository: undefined, feed: "https://example.invalid/releases" },
    { repository: "a/.." },
    { repository: "example/name?token" },
    { repository: "https://example.invalid" },
    { version: "0.2.0-rc.1" },
    { build: 0 },
    { commit: "main" },
    { publicKey: "" },
  ]) {
    assert.throws(() =>
      releaseConfig({
        version,
        build,
        repository,
        commit,
        publicKey: "key",
        ...invalid,
      }),
    );
  }
});

test("pin GitHub assets to the source commit", () => {
  const { config, assets } = releaseConfig({
    version,
    build,
    commit,
    repository,
    publicKey: "key",
  });
  assert.deepEqual(config.updater, { github: repository, publicKey: "key" });
  assert.equal(
    assets,
    `https://github.com/${repository}/releases/download/v${version}-${commit}`,
  );
});

test("nsh stages a release and signs the exact platform paths, refusing a different key", async () => {
  const tools = join(root, ".tools");
  mkdirSync(tools, { recursive: true });
  const dir = mkdtempSync(join(tools, "mac-release-test-"));
  const nsh = (...args) =>
    execFileSync(process.execPath, ["scripts/nsh.mjs", ...args], {
      cwd: root,
      stdio: "pipe",
    });
  try {
    const key = join(dir, "test");
    nsh("keygen", key);
    const { config, tag, assets } = releaseConfig({
      version,
      build,
      repository,
      commit,
      publicKey: readFileSync(`${key}.pub`, "utf8"),
    });
    const app = await stage(dir, commit, config);
    const json = JSON.parse(readFileSync(join(app, "nsh.json"), "utf8"));
    assert.equal(json.updater.github, repository);
    assert.equal(json.build, build);
    assert.ok(
      readFileSync(join(app, "src/services/mac-release.ts"), "utf8").includes(
        commit,
      ),
    );
    const files = ["aarch64", "x86_64"].map((arch) => {
      const archive = join(dir, `Yuki-${version}-macos-${arch}.tar.gz`);
      writeFileSync(archive, "test archive");
      return archive;
    });
    const sign = (secret) =>
      nsh(
        "update-manifest",
        "--entry",
        app,
        "--key",
        secret,
        "--base-url",
        assets,
        "--out",
        dir,
        ...files,
      );
    sign(`${key}.secret`);
    const manifest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    assert.equal(manifest.version, version);
    assert.equal(tag, `v${version}-${commit}`);
    for (const arch of ["aarch64", "x86_64"]) {
      assert.equal(
        manifest.platforms[`macos-${arch}`].url,
        `https://github.com/${repository}/releases/download/${tag}/Yuki-${version}-macos-${arch}.tar.gz`,
      );
    }
    assert.ok(readFileSync(join(dir, "latest.json.sig"), "utf8").trim());
    nsh("keygen", `${key}-other`);
    assert.throws(() => sign(`${key}-other.secret`), /not the key/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Developer ID re-signing applies hardened runtime, Node JIT entitlements, and seals Yuki.app last", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-release-sign-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const bundle = join(dir, "build", "Yuki.app");
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  const armNode = layout.node("arm64");
  const x64Node = layout.node("x64");
  const esbuild = join(
    layout.runtime,
    "node_modules/.pnpm/@esbuild+darwin-arm64@0.28.2/node_modules/@esbuild/darwin-arm64/bin/esbuild",
  );
  const libsql = join(
    layout.runtime,
    "node_modules/.pnpm/@libsql+darwin-x64@0.5.29/node_modules/@libsql/darwin-x64/index.node",
  );
  for (const file of [armNode, x64Node, esbuild, libsql]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, MACH_O_64_LE);
  }

  const identity = "Developer ID Application: Example Corp (TEAM123456)";
  const calls = [];
  resignBundle({
    bundle,
    identity,
    entitlementsDir: dir,
    exec: (cmd, ...args) => {
      calls.push([cmd, ...args]);
    },
  });

  const plistPath = join(dir, "node-entitlements.plist");
  assert.equal(existsSync(plistPath), true);
  assert.equal(readFileSync(plistPath, "utf8"), NODE_RUNTIME_ENTITLEMENTS);
  assert.match(
    NODE_RUNTIME_ENTITLEMENTS,
    /com\.apple\.security\.cs\.allow-jit/u,
  );
  assert.match(
    NODE_RUNTIME_ENTITLEMENTS,
    /com\.apple\.security\.cs\.allow-unsigned-executable-memory/u,
  );
  assert.match(
    NODE_RUNTIME_ENTITLEMENTS,
    /com\.apple\.security\.cs\.disable-library-validation/u,
  );

  assert.deepEqual(calls, [
    [
      "codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      identity,
      esbuild,
    ],
    [
      "codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      identity,
      libsql,
    ],
    [
      "codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      plistPath,
      "--sign",
      identity,
      armNode,
    ],
    [
      "codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      plistPath,
      "--sign",
      identity,
      x64Node,
    ],
    [
      "codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--preserve-metadata=entitlements",
      "--sign",
      identity,
      bundle,
    ],
  ]);
});

test("resolveOptions validates smoke and Developer ID release environments", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "yuki-opts-"));
  t.after(() => {
    rmSync(temp, { recursive: true, force: true });
  });
  writeFileSync(join(temp, "yuki.secret"), "secret-key\n");
  writeFileSync(join(temp, "yuki.pub"), "public-key\n");

  const smoke = resolveOptions(commit, {
    argv: ["node", "scripts/mac-release.mjs", "--smoke"],
    env: {
      RUNNER_TEMP: temp,
      VERSION: "0.0.0",
      BUILD: "1",
      YUKI_MAC_RELEASE_REPO: repository,
    },
  });
  assert.equal(smoke.smoke, true);
  assert.equal(smoke.identity, undefined);
  assert.equal(smoke.temp, temp);

  const release = resolveOptions(commit, {
    argv: ["node", "scripts/mac-release.mjs"],
    env: {
      RUNNER_TEMP: temp,
      VERSION: version,
      BUILD: String(build),
      YUKI_MAC_RELEASE_REPO: repository,
      YUKI_MAC_IDENTITY: "Developer ID Application: Example Corp (TEAM123456)",
    },
  });
  assert.equal(release.smoke, false);
  assert.equal(
    release.identity,
    "Developer ID Application: Example Corp (TEAM123456)",
  );

  assert.throws(
    () =>
      resolveOptions(commit, {
        argv: ["node", "scripts/mac-release.mjs"],
        env: {
          RUNNER_TEMP: temp,
          VERSION: version,
          BUILD: String(build),
          YUKI_MAC_RELEASE_REPO: repository,
          YUKI_MAC_IDENTITY: "Apple Development: Someone",
        },
      }),
    /Developer ID Application/u,
  );
});

test("resignBundle refreshes remote-bins/manifest.json after codesign mutates darwin-* Mach-O payloads and before sealing Yuki.app", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-release-resign-remote-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const bundle = join(dir, "build", "Yuki.app");
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  const armNode = layout.node("arm64");
  const x64Node = layout.node("x64");
  for (const file of [armNode, x64Node]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, MACH_O_64_LE);
  }

  const srcBins = join(dir, "remote-bins-src");
  const darwinArm64 = Buffer.alloc(64);
  darwinArm64.write("cffaedfe", 0, "hex");
  darwinArm64.writeUInt32LE(16_777_228, 4);
  const linuxX64 = Buffer.alloc(64);
  Buffer.from("7f454c4602010100", "hex").copy(linuxX64, 0);
  linuxX64.writeUInt16LE(62, 18);
  mkdirSync(join(srcBins, "darwin-arm64"), { recursive: true });
  mkdirSync(join(srcBins, "linux-x86_64-gnu"), { recursive: true });
  writeFileSync(join(srcBins, "darwin-arm64", REMOTE_BIN_NAME), darwinArm64);
  writeFileSync(join(srcBins, "linux-x86_64-gnu", REMOTE_BIN_NAME), linuxX64);

  const initial = embedRemoteBloodBinaries({
    sourceRemoteBinsDir: srcBins,
    stagedHostDir: layout.host,
    root,
  });

  const identity = "Developer ID Application: Example Corp (TEAM123456)";
  const signedTargets = [];
  let manifestValidBeforeOuterSeal = false;
  resignBundle({
    bundle,
    identity,
    entitlementsDir: dir,
    exec: (cmd, ...args) => {
      assert.equal(cmd, "codesign");
      const target = args.at(-1);
      signedTargets.push(target);
      if (target === bundle) {
        // Manifest MUST already match post-signed darwin binaries before outer bundle seal!
        assertEmbeddedRemoteBins(layout.host, { requireRemoteBins: true });
        manifestValidBeforeOuterSeal = true;
      } else {
        // Simulate real codesign appending a code signature blob to Mach-O files.
        const current = readFileSync(target);
        writeFileSync(
          target,
          Buffer.concat([current, Buffer.from("CODESIGN-BLOB")]),
        );
      }
    },
  });

  const darwinBin = join(layout.remoteBins, "darwin-arm64", REMOTE_BIN_NAME);
  const linuxBin = join(layout.remoteBins, "linux-x86_64-gnu", REMOTE_BIN_NAME);
  assert.equal(signedTargets.includes(darwinBin), true);
  assert.equal(signedTargets.includes(linuxBin), false);
  assert.equal(signedTargets.at(-1), bundle);
  assert.equal(manifestValidBeforeOuterSeal, true);

  // Post-sign verification passes and reflects the mutated darwin binary size & sha256.
  assertEmbeddedRemoteBins(layout.host, { requireRemoteBins: true });
  const updated = JSON.parse(
    readFileSync(join(layout.remoteBins, REMOTE_BINS_MANIFEST), "utf8"),
  );
  assert.equal(
    updated.targets["darwin-arm64"].size,
    darwinArm64.length + "CODESIGN-BLOB".length,
  );
  assert.notEqual(
    updated.targets["darwin-arm64"].sha256,
    initial.manifest.targets["darwin-arm64"].sha256,
  );
  assert.deepEqual(
    updated.targets["linux-x86_64-gnu"],
    initial.manifest.targets["linux-x86_64-gnu"],
  );
});
