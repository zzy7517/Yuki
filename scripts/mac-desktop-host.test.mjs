import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import {
  DARWIN_NODE,
  NODE_VERSION,
  REMOTE_BINS_MANIFEST,
  REMOTE_BIN_NAME,
  REQUIRED_ARTIFACT_TEMPLATES,
  SERVER_ASSET_PATHS,
  UNIVERSAL_MACOS_ARCHES,
  assertBloodRuntime,
  assertEmbedded,
  assertEmbeddedAdapters,
  assertEmbeddedAssets,
  assertEmbeddedBloodBinaries,
  assertEmbeddedRemoteBins,
  assertUniversalRuntime,
  checkHostEntry,
  createUniversalBinary,
  deployHostArgs,
  embedAdapters,
  embedBloodBinaries,
  embedRemoteBloodBinaries,
  embedServerAssets,
  findMachOBinaries,
  hostLayout,
  isMachOHeader,
  launcherScript,
  refreshRemoteBinsManifest,
  verifyArchive,
  verifyUniversalBinary,
} from "./mac-desktop-host.mjs";
import { stageAdapterBundle } from "./blood-adapter-bundle.mjs";

const MACH_O_64_LE = Buffer.from("cffaedfe00000000", "hex");
const MACH_O_FAT = Buffer.concat([
  Buffer.from("cafebabe00000002", "hex"),
  Buffer.alloc(40),
]);
const JAVA_CLASS = Buffer.concat([
  Buffer.from("cafebabe00000034", "hex"),
  Buffer.alloc(64),
]);
const LINUX_ELF = Buffer.from("7f454c4602010100", "hex");
const LINUX_ELF64_X86_64 = (() => {
  const buf = Buffer.alloc(64);
  Buffer.from("7f454c4602010100", "hex").copy(buf, 0);
  buf.writeUInt16LE(62, 18);
  return buf;
})();
const LINUX_ELF64_ARM64 = (() => {
  const buf = Buffer.alloc(64);
  Buffer.from("7f454c4602010100", "hex").copy(buf, 0);
  buf.writeUInt16LE(183, 18);
  return buf;
})();
const WINDOWS_PE = Buffer.from("4d5a900003000000", "hex");
const WASM_MODULE = Buffer.from("0061736d01000000", "hex");

test("pins the same Node the rest of the product runs", () => {
  assert.equal(NODE_VERSION, "24.22.3");
  assert.match(DARWIN_NODE.arm64.sha256, /^[0-9a-f]{64}$/u);
  assert.match(DARWIN_NODE.x64.sha256, /^[0-9a-f]{64}$/u);
});

test("refuses a Node archive whose checksum does not match", () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-node-pin-"));
  try {
    const file = join(dir, "node.tar.gz");
    writeFileSync(file, "not node");
    const digest = createHash("sha256").update("not node").digest("hex");
    verifyArchive(file, digest);
    assert.throws(() => {
      verifyArchive(file, "0".repeat(64));
    }, /checksum/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("places the launcher beside the nsh bundle and Node beside the host", () => {
  const layout = hostLayout("/App/Contents/Resources");
  assert.equal(layout.launcher, "/App/Contents/Resources/nsh/yuki-bootstrap");
  assert.equal(
    layout.node("arm64"),
    "/App/Contents/Resources/host/node/arm64/bin/node",
  );
  assert.equal(layout.runtime, "/App/Contents/Resources/host/runtime");
  assert.equal(layout.remoteBins, "/App/Contents/Resources/host/remote-bins");
  assert.equal(layout.bin, "/App/Contents/Resources/host/bin");
  assert.equal(
    layout.bloodServer,
    "/App/Contents/Resources/host/bin/yuki-server",
  );
  assert.equal(
    layout.bloodSqlite,
    "/App/Contents/Resources/host/bin/libsqlite3.dylib",
  );
  assert.equal(layout.assets, "/App/Contents/Resources/host/assets");
  assert.equal(layout.adapters, "/App/Contents/Resources/host/adapters");
});

test("the launcher starts the packaged host with the matching Node", () => {
  const script = launcherScript();
  assert.match(script, /yuki-bootstrap|desktop-launch\.mjs/u);
  assert.match(script, /--browser-agent/u);
  assert.match(script, /browser-agent\.mjs/u);
  assert.match(script, /node\/arm64\/bin\/node/u);
  assert.match(script, /node\/x64\/bin\/node/u);
  const launch = readFileSync(
    resolve(import.meta.dirname, "../apps/host/desktop-launch.mjs"),
    "utf8",
  );
  assert.match(launch, /YUKI_PACKAGED/u);
  assert.match(launch, /127\.0\.0\.1:8788/u);
  assert.match(launch, /supervisor\.mjs/u);
});

test("deployHostArgs requests both Darwin arm64 and x64 dependencies without swallowing dest", () => {
  const args = deployHostArgs("/tmp/yuki/runtime");
  assert.deepEqual(args, [
    "--filter",
    "@yuki/host",
    "deploy",
    "--prod",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--os=darwin",
    "--cpu=arm64",
    "--cpu=x64",
    "/tmp/yuki/runtime",
  ]);
});

test("detects thin and universal Mach-O binaries while ignoring ELF, PE, WASM, Java class, scripts and symlinks", (t) => {
  assert.equal(isMachOHeader(MACH_O_64_LE), true);
  assert.equal(isMachOHeader(MACH_O_FAT), true);
  for (const [hex, size] of [
    ["cafebabe00000001", 28],
    ["cafebabf00000001", 40],
    ["bebafeca01000000", 28],
    ["bfbafeca01000000", 40],
  ]) {
    const header = Buffer.from(hex, "hex");
    assert.equal(isMachOHeader(header, size), true);
    assert.equal(isMachOHeader(header, size - 1), false);
  }
  assert.equal(isMachOHeader(JAVA_CLASS), false);
  assert.equal(isMachOHeader(LINUX_ELF), false);
  assert.equal(isMachOHeader(WINDOWS_PE), false);
  assert.equal(isMachOHeader(WASM_MODULE), false);

  const dir = mkdtempSync(join(tmpdir(), "yuki-macho-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const nodeBin = join(dir, "host/node/arm64/bin/node");
  const esbuild = join(
    dir,
    "host/runtime/node_modules/.pnpm/@esbuild+darwin-x64@0.28.2/node_modules/@esbuild/darwin-x64/bin/esbuild",
  );
  const fsevents = join(
    dir,
    "host/runtime/node_modules/.pnpm/fsevents@2.3.3/node_modules/fsevents/fsevents.node",
  );
  const elfAddon = join(
    dir,
    "host/runtime/node_modules/pi-tui/linux-platform.node",
  );
  const peAddon = join(
    dir,
    "host/runtime/node_modules/pi-tui/win32-platform.node",
  );
  const wasmExt = join(dir, "host/runtime/node_modules/quickjs/crypto.so");
  const javaClass = join(dir, "host/runtime/node_modules/tool/Main.class");
  const script = join(dir, "nsh/yuki-bootstrap");
  for (const [file, bytes] of [
    [nodeBin, MACH_O_64_LE],
    [esbuild, MACH_O_64_LE],
    [fsevents, MACH_O_FAT],
    [elfAddon, LINUX_ELF],
    [peAddon, WINDOWS_PE],
    [wasmExt, WASM_MODULE],
    [javaClass, JAVA_CLASS],
    [script, Buffer.from("#!/bin/sh\nexit 0\n")],
  ]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
  }
  symlinkSync(nodeBin, join(dir, "host/node/arm64/bin/node-link"));

  const found = findMachOBinaries(dir);
  assert.deepEqual(found, [esbuild, fsevents, nodeBin]);
});

test("assertUniversalRuntime rejects single-arch or empty native stores and accepts symmetric arm64 + x64", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-universal-runtime-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const pnpmDir = join(dir, "node_modules", ".pnpm");
  mkdirSync(pnpmDir, { recursive: true });
  assert.throws(() => {
    assertUniversalRuntime(dir);
  }, /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-arm64@0.28.2"));
  mkdirSync(join(pnpmDir, "@libsql+darwin-arm64@0.5.29"));
  assert.throws(() => {
    assertUniversalRuntime(dir);
  }, /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-x64@0.28.2"));
  assert.throws(() => {
    assertUniversalRuntime(dir);
  }, /asymmetric Darwin native.*@libsql\+darwin-<arch>@0\.5\.29/u);

  mkdirSync(join(pnpmDir, "@libsql+darwin-x64@0.5.29"));
  assertUniversalRuntime(dir);
});

function writeValidRemoteBinsSource(sourceDir) {
  for (const [triple, bytes] of [
    ["linux-x86_64-gnu", LINUX_ELF64_X86_64],
    ["linux-arm64-gnu", LINUX_ELF64_ARM64],
  ]) {
    const dir = join(sourceDir, triple);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, REMOTE_BIN_NAME), bytes, { mode: 0o755 });
  }
}

function setReadOnlyRecursive(rootDir, readOnly) {
  const walk = (dir) => {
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

function writeValidAssetsFixture(assetsDir) {
  const libsDir = join(assetsDir, SERVER_ASSET_PATHS.artifactsLibs);
  const templatesDir = join(assetsDir, SERVER_ASSET_PATHS.artifactsTemplates);
  mkdirSync(libsDir, { recursive: true });
  mkdirSync(templatesDir, { recursive: true });
  writeFileSync(join(libsDir, "fonts.css"), "body{}");
  for (const name of REQUIRED_ARTIFACT_TEMPLATES) {
    writeFileSync(join(templatesDir, name), "<!doctype html><title>T</title>");
  }
  writeFileSync(
    join(assetsDir, SERVER_ASSET_PATHS.bundledPrices),
    Buffer.from([31, 139, 8, 0]),
  );
}

test("a bundle without the host payload, universal native packages, or assets is not a packaged desktop host", (t) => {
  assert.throws(() => assertEmbedded("/missing/Yuki.app"), /missing/u);

  const bundle = mkdtempSync(join(tmpdir(), "yuki-bundle-"));
  t.after(() => {
    rmSync(bundle, { recursive: true, force: true });
  });
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  for (const file of [
    layout.launcher,
    layout.node("arm64"),
    layout.node("x64"),
    join(layout.runtime, "supervisor.mjs"),
    join(layout.runtime, "desktop-launch.mjs"),
    join(layout.runtime, "browser-agent.mjs"),
  ]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, "stub");
  }
  assert.throws(() => assertEmbedded(bundle), /native dependency store/u);

  const pnpmDir = join(layout.runtime, "node_modules", ".pnpm");
  mkdirSync(join(pnpmDir, "@esbuild+darwin-arm64@0.28.2"), { recursive: true });
  assert.throws(() => assertEmbedded(bundle), /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-x64@0.28.2"), { recursive: true });
  assert.throws(() => assertEmbedded(bundle), /missing.*artifacts-libs/u);

  writeValidAssetsFixture(layout.assets);
  assert.equal(assertEmbedded(bundle).runtime, layout.runtime);
  assert.throws(
    () => assertEmbedded(bundle, { requireRemoteBins: true }),
    /missing.*remote-bins/u,
  );
});

test("embedServerAssets copies native/server/assets and packaging uses @yuki/browser-engine companion", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-server-assets-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
  });
  const repoRoot = resolve(import.meta.dirname, "..");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  embedServerAssets(repoRoot, layout.assets);
  assertEmbeddedAssets(layout.host);

  setReadOnlyRecursive(layout.assets, true);
  assertEmbeddedAssets(layout.host);
  setReadOnlyRecursive(layout.assets, false);

  rmSync(join(layout.assets, SERVER_ASSET_PATHS.bundledPrices));
  assert.throws(
    () => assertEmbeddedAssets(layout.host),
    /missing.*bundled-prices\.json\.gz/u,
  );

  const packagingSrc = readFileSync(
    resolve(import.meta.dirname, "./mac-desktop-host.mjs"),
    "utf8",
  );
  assert.ok(
    packagingSrc.includes("packages/browser-engine/bin/browser-agent.mjs"),
  );
  assert.ok(!packagingSrc.includes("apps/host/browser-agent.mjs"));
  assert.ok(!packagingSrc.includes("apps/host/src/browser-companion.ts"));
  assert.ok(!packagingSrc.includes("apps/host/src/artifacts/"));

  const agentBin = readFileSync(
    resolve(repoRoot, "packages/browser-engine/bin/browser-agent.mjs"),
    "utf8",
  );
  assert.ok(agentBin.includes("runBrowserCompanionCli"));
  assert.ok(!agentBin.includes("apps/host/src/browser-companion.ts"));
});

test("embedRemoteBloodBinaries stages verified ELF targets with 0644 mode and SHA-256 manifest, and assertEmbeddedRemoteBins catches tampering", async (t) => {
  const { resolveRemoteBinsInput } = await import("./mac-release.mjs");
  const dir = mkdtempSync(join(tmpdir(), "yuki-remote-bins-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
  });
  const sourceDir = join(dir, "dist-remote-bins");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  mkdirSync(layout.host, { recursive: true });

  // Absent remote-bins is optional unless requireRemoteBins is set.
  assert.deepEqual(assertEmbeddedRemoteBins(layout.host), {
    bundled: false,
    version: null,
    targets: [],
  });
  assert.throws(
    () => assertEmbeddedRemoteBins(layout.host, { requireRemoteBins: true }),
    /missing.*remote-bins/u,
  );

  writeValidRemoteBinsSource(sourceDir);
  const repoRoot = resolve(import.meta.dirname, "..");
  const staged = embedRemoteBloodBinaries({
    sourceRemoteBinsDir: sourceDir,
    stagedHostDir: layout.host,
    root: repoRoot,
  });
  assert.equal(staged.bundled, true);
  assert.equal(staged.remoteBinsDir, layout.remoteBins);
  assert.equal(staged.manifest.version, "0.1.0-n0");
  assert.deepEqual(Object.keys(staged.manifest.targets).toSorted(), [
    "linux-arm64-gnu",
    "linux-x86_64-gnu",
  ]);

  // Linux ELF files must be packaged as non-executable 0644 data resources
  // and skipped by findMachOBinaries so Apple notarization stays clean.
  for (const triple of ["linux-x86_64-gnu", "linux-arm64-gnu"]) {
    const binPath = join(layout.remoteBins, triple, REMOTE_BIN_NAME);
    assert.equal(statSync(binPath).mode & 0o777, 0o644);
  }
  assert.deepEqual(findMachOBinaries(layout.remoteBins), []);

  const verified = assertEmbeddedRemoteBins(layout.host, {
    requireRemoteBins: true,
  });
  assert.deepEqual(verified, {
    bundled: true,
    version: "0.1.0-n0",
    targets: ["linux-arm64-gnu", "linux-x86_64-gnu"],
  });

  // Read-only App Translocation check passes cleanly.
  setReadOnlyRecursive(layout.host, true);
  assertEmbeddedRemoteBins(layout.host, { requireRemoteBins: true });
  setReadOnlyRecursive(layout.host, false);

  // Tampering bytes without changing size triggers checksum mismatch.
  const x64Bin = join(layout.remoteBins, "linux-x86_64-gnu", REMOTE_BIN_NAME);
  const tampered = Buffer.from(LINUX_ELF64_X86_64);
  tampered[63] = 255;
  writeFileSync(x64Bin, tampered);
  assert.throws(
    () => assertEmbeddedRemoteBins(layout.host),
    /checksum mismatch.*linux-x86_64-gnu/u,
  );

  // Wrong ELF architecture for target triple is rejected at staging time.
  const wrongArchSrc = join(dir, "wrong-arch");
  mkdirSync(join(wrongArchSrc, "linux-arm64-gnu"), { recursive: true });
  writeFileSync(
    join(wrongArchSrc, "linux-arm64-gnu", REMOTE_BIN_NAME),
    LINUX_ELF64_X86_64,
  );
  assert.throws(
    () =>
      embedRemoteBloodBinaries({
        sourceRemoteBinsDir: wrongArchSrc,
        stagedHostDir: join(dir, "host-wrong"),
        root: repoRoot,
      }),
    /header does not match target linux-arm64-gnu/u,
  );

  // Thin Mach-O cputype must match darwin-arm64 / darwin-x86_64; universal fat matches both.
  const machOThinArm64 = Buffer.alloc(64);
  machOThinArm64.write("cffaedfe", 0, "hex");
  machOThinArm64.writeUInt32LE(16_777_228, 4);
  const machOThinX64 = Buffer.alloc(64);
  machOThinX64.write("cffaedfe", 0, "hex");
  machOThinX64.writeUInt32LE(16_777_223, 4);
  const machOFatBoth = Buffer.alloc(64);
  machOFatBoth.write("cafebabe", 0, "hex");
  machOFatBoth.writeUInt32BE(2, 4);
  machOFatBoth.writeUInt32BE(16_777_223, 8);
  machOFatBoth.writeUInt32BE(16_777_228, 28);

  const wrongMachOSrc = join(dir, "wrong-macho");
  mkdirSync(join(wrongMachOSrc, "darwin-arm64"), { recursive: true });
  writeFileSync(
    join(wrongMachOSrc, "darwin-arm64", REMOTE_BIN_NAME),
    machOThinX64,
  );
  assert.throws(
    () =>
      embedRemoteBloodBinaries({
        sourceRemoteBinsDir: wrongMachOSrc,
        stagedHostDir: join(dir, "host-wrong-macho"),
        root: repoRoot,
      }),
    /header does not match target darwin-arm64/u,
  );

  const validMachOSrc = join(dir, "valid-macho");
  mkdirSync(join(validMachOSrc, "darwin-arm64"), { recursive: true });
  mkdirSync(join(validMachOSrc, "darwin-x86_64"), { recursive: true });
  writeFileSync(
    join(validMachOSrc, "darwin-arm64", REMOTE_BIN_NAME),
    machOThinArm64,
  );
  writeFileSync(
    join(validMachOSrc, "darwin-x86_64", REMOTE_BIN_NAME),
    machOFatBoth,
  );
  const stagedMachO = embedRemoteBloodBinaries({
    sourceRemoteBinsDir: validMachOSrc,
    stagedHostDir: join(dir, "host-valid-macho"),
    root: repoRoot,
  });
  assert.deepEqual(Object.keys(stagedMachO.manifest.targets).toSorted(), [
    "darwin-arm64",
    "darwin-x86_64",
  ]);

  // Malformed manifest JSON is rejected.
  writeFileSync(join(layout.remoteBins, REMOTE_BINS_MANIFEST), "{bad");
  assert.throws(() => assertEmbeddedRemoteBins(layout.host), /not valid JSON/u);

  // resolveRemoteBinsInput reads YUKI_REMOTE_BINS_DIR cleanly.
  assert.equal(resolveRemoteBinsInput({}), undefined);
  assert.equal(
    resolveRemoteBinsInput({ YUKI_REMOTE_BINS_DIR: sourceDir }),
    resolve(sourceDir),
  );
});

// Stage every production workspace package once, using only relocatable links between them.
function stageHost(root, runtime) {
  const staged = new Set();
  function stage(source, dest) {
    if (staged.has(source)) {
      return;
    }
    staged.add(source);
    const from = join(root, source);
    cpSync(join(from, "src"), join(dest, "src"), { recursive: true });
    const manifest = readFileSync(join(from, "package.json"), "utf8");
    writeFileSync(join(dest, "package.json"), manifest);
    for (const name of Object.keys(JSON.parse(manifest).dependencies ?? {})) {
      const link = join(dest, "node_modules", name);
      mkdirSync(dirname(link), { recursive: true });
      if (name.startsWith("@yuki/")) {
        const folder = name.split("/")[1];
        const pkg = join(
          runtime,
          "node_modules/.pnpm",
          folder,
          "node_modules",
          name,
        );
        stage(`packages/${folder}`, pkg);
        symlinkSync(relative(dirname(link), pkg), link);
      } else {
        symlinkSync(join(from, "node_modules", name), link);
      }
    }
  }

  stage("apps/host", runtime);
}

test("relocated read-only Yuki.app host verifies embedded remote-bins and runs entry outside checkout", (t) => {
  const rawDir = mkdtempSync(join(tmpdir(), "yuki-packaged-ro-e2e-"));
  const dir = realpathSync(rawDir);
  const home = mkdtempSync(join(tmpdir(), "yuki-packaged-home-"));
  const sourceBins = mkdtempSync(join(tmpdir(), "yuki-remote-bins-src-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(sourceBins, { recursive: true, force: true });
  });
  const root = resolve(import.meta.dirname, "..");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));

  stageHost(root, layout.runtime);
  embedServerAssets(root, layout.assets);
  mkdirSync(layout.bin, { recursive: true });
  writeFileSync(layout.bloodServer, MACH_O_FAT, { mode: 0o755 });
  writeValidRemoteBinsSource(sourceBins);
  const staged = embedRemoteBloodBinaries({
    sourceRemoteBinsDir: sourceBins,
    stagedHostDir: layout.host,
    root,
  });

  // Lock the entire packaged app tree read-only (App Translocation simulation).
  setReadOnlyRecursive(join(dir, "Yuki.app"), true);

  const verified = assertEmbeddedRemoteBins(layout.host, {
    requireRemoteBins: true,
  });
  assert.deepEqual(verified.targets, ["linux-arm64-gnu", "linux-x86_64-gnu"]);
  const version = checkHostEntry(process.execPath, layout.runtime, home, {
    expectBloodServer: true,
  });
  assert.match(version, /^\d+\.\d+\.\d+/u);
  const loadedManifest = JSON.parse(
    readFileSync(join(layout.remoteBins, REMOTE_BINS_MANIFEST), "utf8"),
  );
  assert.deepEqual(loadedManifest, staged.manifest);
});

test("checkHostEntry fails closed when expectBloodServer is true and host/bin/yuki-server is missing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-missing-blood-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const root = resolve(import.meta.dirname, "..");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  stageHost(root, layout.runtime);
  assert.throws(
    () =>
      checkHostEntry(process.execPath, layout.runtime, dir, {
        expectBloodServer: true,
      }),
    /missing.*yuki-server/u,
  );
});

test("embedAdapters stages verified Lody adapters into host/adapters and assertEmbeddedAdapters catches tampering", async (t) => {
  const { resolveAdaptersInput } = await import("./mac-release.mjs");
  const dir = mkdtempSync(join(tmpdir(), "yuki-adapters-pkg-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
  });
  const srcRoot = join(dir, "dist-adapters");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  mkdirSync(layout.host, { recursive: true });

  assert.deepEqual(assertEmbeddedAdapters(layout.host), {
    bundled: false,
    runtimes: [],
  });
  assert.throws(
    () => assertEmbeddedAdapters(layout.host, { requireAdapters: true }),
    /missing.*adapters/u,
  );

  const codexEntry = join(dir, "codex-entry.js");
  const claudeEntry = join(dir, "claude-entry.js");
  writeFileSync(codexEntry, "console.log('codex');\n");
  writeFileSync(claudeEntry, "console.log('claude');\n");
  stageAdapterBundle({
    runtime: "codex",
    entryFile: codexEntry,
    outDir: join(srcRoot, "codex"),
  });
  stageAdapterBundle({
    runtime: "claude",
    entryFile: claudeEntry,
    outDir: join(srcRoot, "claude"),
  });

  const staged = embedAdapters({
    sourceAdaptersDir: srcRoot,
    stagedHostDir: layout.host,
  });
  assert.equal(staged.bundled, true);
  assert.equal(staged.adaptersDir, layout.adapters);
  assert.deepEqual(staged.runtimes, ["claude", "codex"]);

  // Read-only App Translocation check passes cleanly.
  setReadOnlyRecursive(layout.host, true);
  assert.deepEqual(
    assertEmbeddedAdapters(layout.host, { requireAdapters: true }),
    { bundled: true, runtimes: ["claude", "codex"] },
  );
  setReadOnlyRecursive(layout.host, false);

  // Tampering staged adapter entrypoint triggers SHA-256 mismatch.
  writeFileSync(
    join(layout.adapters, "codex", "dist", "index.js"),
    "console.log('tampered');\n",
  );
  assert.throws(
    () => assertEmbeddedAdapters(layout.host, { requireAdapters: true }),
    /SHA-256 mismatch/u,
  );

  // resolveAdaptersInput reads YUKI_ADAPTERS_DIR cleanly.
  assert.equal(resolveAdaptersInput({}), undefined);
  assert.equal(
    resolveAdaptersInput({ YUKI_ADAPTERS_DIR: srcRoot }),
    resolve(srcRoot),
  );
});

test("refreshRemoteBinsManifest recomputes sha256 and size after post-stage binary mutation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-refresh-manifest-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const srcDir = join(dir, "src");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  mkdirSync(layout.host, { recursive: true });
  const darwinArm64 = Buffer.alloc(64);
  darwinArm64.write("cffaedfe", 0, "hex");
  darwinArm64.writeUInt32LE(16_777_228, 4);
  mkdirSync(join(srcDir, "darwin-arm64"), { recursive: true });
  writeFileSync(join(srcDir, "darwin-arm64", REMOTE_BIN_NAME), darwinArm64);
  const initial = embedRemoteBloodBinaries({
    sourceRemoteBinsDir: srcDir,
    stagedHostDir: layout.host,
    root: resolve(import.meta.dirname, ".."),
  });

  // Mutate the darwin Mach-O payload as codesign does.
  const stagedBin = join(layout.remoteBins, "darwin-arm64", REMOTE_BIN_NAME);
  const mutated = Buffer.concat([darwinArm64, Buffer.from("SIG-TRAILER")]);
  writeFileSync(stagedBin, mutated);
  assert.throws(
    () => assertEmbeddedRemoteBins(layout.host, { requireRemoteBins: true }),
    /size mismatch/u,
  );

  const refreshed = refreshRemoteBinsManifest(layout.host);
  assert.equal(refreshed.manifest.targets["darwin-arm64"].size, mutated.length);
  assert.notEqual(
    refreshed.manifest.targets["darwin-arm64"].sha256,
    initial.manifest.targets["darwin-arm64"].sha256,
  );
  assertEmbeddedRemoteBins(layout.host, { requireRemoteBins: true });
});

test("the relocated host loads its real entry, Blood launcher, and plugin worker outside the workspace", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki isolated "));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const runtime = join(dir, "runtime");
  const root = resolve(import.meta.dirname, "..");
  stageHost(root, runtime);
  const moved = join(dir, "installed");
  renameSync(runtime, moved);
  const version = checkHostEntry(process.execPath, moved, dir);
  assert.match(version, /^\d+\.\d+\.\d+/u);
  if (process.platform !== "win32") {
    const launcherCheck = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
        import { resolveHostBackend } from "./src/blood-host-launcher.ts";
        import { PLUGIN_MODULE_INVALID_CODE } from "./src/plugins/blood-plugin-host.ts";
        const resolved = resolveHostBackend(
          { YUKI_HOST_BACKEND: "blood" },
          { bloodServerBin: process.execPath, platform: "linux" },
        );
        if (resolved.backend !== "blood" || PLUGIN_MODULE_INVALID_CODE !== -32004) {
          throw new Error("Unexpected Blood launcher or plugin host state");
        }
      `,
      ],
      {
        cwd: moved,
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(launcherCheck.status, 0, launcherCheck.stderr);
  }
});

test("desktop launch keeps the first startup error before a long stack trace", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-launch-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  cpSync(
    resolve(import.meta.dirname, "../apps/host/desktop-launch.mjs"),
    join(dir, "desktop-launch.mjs"),
  );
  writeFileSync(
    join(dir, "supervisor.mjs"),
    `
    console.error("Error [ERR_MODULE_NOT_FOUND]: cannot find host/src/store");
    console.error("    at loader".repeat(600));
    process.exitCode = 1;
  `,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript,globalThis.fetch=async()=>({ok:false})",
      "desktop-launch.mjs",
    ],
    { cwd: dir, encoding: "utf8", env: { HOME: dir }, timeout: 10_000 },
  );
  assert.equal(result.status, 1, result.stderr);
  const frame = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(frame.failure, "start");
  assert.match(frame.detail, /ERR_MODULE_NOT_FOUND.*host\/src\/store/u);
  assert.ok(frame.detail.length < 6000);
});

test("checks the embedded Wasm and both PTY prebuilds before signing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-blood-runtime-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const modules = join(dir, "node_modules");
  const core = join(modules, "@yuki/native/src");
  mkdirSync(core, { recursive: true });
  assert.throws(() => assertBloodRuntime(dir), /core\.gen/u);
  writeFileSync(join(core, "core.gen.mjs"), "module");
  assert.throws(() => assertBloodRuntime(dir), /frame\.gen/u);
  writeFileSync(join(core, "frame.gen.mjs"), "module");
  mkdirSync(join(modules, ".pnpm"));
  for (const arch of ["arm64", "x64"]) {
    const name = `node-pty-darwin-${arch}`;
    assert.throws(() => assertBloodRuntime(dir), /Missing node-pty/u);
    const bin = join(
      modules,
      ".pnpm",
      `@lydell+${name}@1.0`,
      "node_modules",
      "@lydell",
      name,
      "prebuilds",
      `darwin-${arch}`,
    );
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pty.node"), "module");
    assert.throws(() => assertBloodRuntime(dir), /spawn-helper/u);
    writeFileSync(join(bin, "spawn-helper"), "helper", { mode: 0o755 });
  }
  assertBloodRuntime(dir);
});

test("bundles Universal yuki-server + libsqlite3.dylib + OpenSSL 3 dylibs into host/bin and verifies arm64 + x86_64 via lipo", async (t) => {
  const { resolveBloodUniversalInputs } = await import("./mac-release.mjs");
  const dir = mkdtempSync(join(tmpdir(), "yuki-blood-universal-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const srcDir = join(dir, "src");
  const bundle = join(dir, "Yuki.app");
  const resources = join(bundle, "Contents", "Resources");
  mkdirSync(srcDir, { recursive: true });

  const arm64Slice = join(srcDir, "yuki-server-arm64");
  const x64Slice = join(srcDir, "yuki-server-x64");
  const universalServer = join(srcDir, "yuki-server");
  const universalSqlite = join(srcDir, "libsqlite3.dylib");
  const universalCrypto = join(srcDir, "libcrypto.3.dylib");
  const universalSsl = join(srcDir, "libssl.3.dylib");
  const notMachO = join(srcDir, "not-macho.txt");
  writeFileSync(arm64Slice, MACH_O_64_LE);
  writeFileSync(x64Slice, MACH_O_64_LE);
  writeFileSync(universalSqlite, MACH_O_FAT);
  writeFileSync(universalCrypto, MACH_O_FAT);
  writeFileSync(universalSsl, MACH_O_FAT);
  writeFileSync(notMachO, "#!/bin/sh\n");

  const lipoCalls = [];
  const fakeLipo = (cmd, args) => {
    lipoCalls.push({ cmd, args });
    if (args[0] === "-create") {
      const outIdx = args.indexOf("-output");
      writeFileSync(args[outIdx + 1], MACH_O_FAT);
    }
  };

  createUniversalBinary([arm64Slice, x64Slice], universalServer, {
    exec: fakeLipo,
  });
  assert.equal(lipoCalls.length, 2);
  assert.deepEqual(lipoCalls[0], {
    cmd: "lipo",
    args: ["-create", arm64Slice, x64Slice, "-output", universalServer],
  });
  assert.deepEqual(lipoCalls[1], {
    cmd: "lipo",
    args: [universalServer, "-verify_arch", ...UNIVERSAL_MACOS_ARCHES],
  });

  // Rejects non-Mach-O, orphan dylibs, or half-paired OpenSSL 3 dylibs before calling lipo.
  assert.throws(
    () => verifyUniversalBinary(notMachO, { exec: fakeLipo }),
    /not a valid Mach-O/u,
  );
  assert.throws(
    () =>
      embedBloodBinaries({
        resources,
        bloodSqlite: universalSqlite,
        exec: fakeLipo,
      }),
    /without yuki-server/u,
  );
  assert.throws(
    () =>
      embedBloodBinaries({
        resources,
        bloodCrypto: universalCrypto,
        bloodSsl: universalSsl,
        exec: fakeLipo,
      }),
    /without yuki-server/u,
  );
  assert.throws(
    () =>
      embedBloodBinaries({
        resources,
        bloodServer: universalServer,
        bloodCrypto: universalCrypto,
        exec: fakeLipo,
      }),
    /both libcrypto\.3\.dylib and libssl\.3\.dylib/u,
  );
  assert.throws(
    () =>
      embedBloodBinaries({
        resources,
        bloodServer: universalServer,
        bloodSsl: universalSsl,
        exec: fakeLipo,
      }),
    /both libcrypto\.3\.dylib and libssl\.3\.dylib/u,
  );

  // Bundles Universal yuki-server, libsqlite3.dylib, libcrypto.3.dylib, and libssl.3.dylib into host/bin.
  lipoCalls.length = 0;
  const embedded = embedBloodBinaries({
    resources,
    bloodServer: universalServer,
    bloodSqlite: universalSqlite,
    bloodCrypto: universalCrypto,
    bloodSsl: universalSsl,
    verifyUniversal: true,
    exec: fakeLipo,
  });
  const layout = hostLayout(resources);
  assert.equal(embedded.bundled, true);
  assert.equal(embedded.bloodServer, layout.bloodServer);
  assert.equal(embedded.bloodSqlite, layout.bloodSqlite);
  assert.equal(embedded.bloodCrypto, layout.bloodCrypto);
  assert.equal(embedded.bloodSsl, layout.bloodSsl);
  assert.deepEqual(
    lipoCalls.map((c) => c.args),
    [
      [universalServer, "-verify_arch", "arm64", "x86_64"],
      [universalSqlite, "-verify_arch", "arm64", "x86_64"],
      [universalCrypto, "-verify_arch", "arm64", "x86_64"],
      [universalSsl, "-verify_arch", "arm64", "x86_64"],
    ],
  );

  // Validation passes with verifyUniversal and rejects half-paired or orphan dylibs.
  lipoCalls.length = 0;
  const checked = assertEmbeddedBloodBinaries(bundle, {
    requireBlood: true,
    verifyUniversal: true,
    exec: fakeLipo,
  });
  assert.equal(checked.bundled, true);
  assert.equal(checked.bloodCrypto, layout.bloodCrypto);
  assert.equal(checked.bloodSsl, layout.bloodSsl);
  assert.deepEqual(
    lipoCalls.map((c) => c.args),
    [
      [layout.bloodServer, "-verify_arch", "arm64", "x86_64"],
      [layout.bloodSqlite, "-verify_arch", "arm64", "x86_64"],
      [layout.bloodCrypto, "-verify_arch", "arm64", "x86_64"],
      [layout.bloodSsl, "-verify_arch", "arm64", "x86_64"],
    ],
  );

  // Half-paired OpenSSL 3 dylibs fail closed.
  rmSync(layout.bloodSsl);
  assert.throws(
    () => assertEmbeddedBloodBinaries(bundle),
    /must bundle both.*libcrypto\.3\.dylib and .*libssl\.3\.dylib/u,
  );
  rmSync(layout.bloodCrypto);
  rmSync(layout.bloodServer);
  assert.throws(
    () => assertEmbeddedBloodBinaries(bundle),
    /without.*yuki-server/u,
  );
  rmSync(layout.bloodSqlite);
  assert.equal(assertEmbeddedBloodBinaries(bundle).bundled, false);
  assert.throws(
    () => assertEmbeddedBloodBinaries(bundle, { requireBlood: true }),
    /missing.*yuki-server/u,
  );

  // resolveBloodUniversalInputs enforces pairing & resolves paths.
  assert.deepEqual(resolveBloodUniversalInputs({}), {
    bloodServer: undefined,
    bloodSqlite: undefined,
    bloodCrypto: undefined,
    bloodSsl: undefined,
  });
  assert.throws(
    () =>
      resolveBloodUniversalInputs({
        YUKI_BLOOD_UNIVERSAL_SQLITE: universalSqlite,
      }),
    /requires YUKI_BLOOD_UNIVERSAL_BIN/u,
  );
  assert.throws(
    () =>
      resolveBloodUniversalInputs({
        YUKI_BLOOD_UNIVERSAL_CRYPTO: universalCrypto,
        YUKI_BLOOD_UNIVERSAL_SSL: universalSsl,
      }),
    /requires YUKI_BLOOD_UNIVERSAL_BIN/u,
  );
  assert.throws(
    () =>
      resolveBloodUniversalInputs({
        YUKI_BLOOD_UNIVERSAL_BIN: universalServer,
        YUKI_BLOOD_UNIVERSAL_CRYPTO: universalCrypto,
      }),
    /must be set together/u,
  );
  assert.throws(
    () =>
      resolveBloodUniversalInputs({
        YUKI_BLOOD_UNIVERSAL_BIN: universalServer,
        YUKI_BLOOD_UNIVERSAL_SSL: universalSsl,
      }),
    /must be set together/u,
  );
  assert.deepEqual(
    resolveBloodUniversalInputs({
      YUKI_BLOOD_UNIVERSAL_BIN: universalServer,
      YUKI_BLOOD_UNIVERSAL_SQLITE: universalSqlite,
      YUKI_BLOOD_UNIVERSAL_CRYPTO: universalCrypto,
      YUKI_BLOOD_UNIVERSAL_SSL: universalSsl,
    }),
    {
      bloodServer: resolve(universalServer),
      bloodSqlite: resolve(universalSqlite),
      bloodCrypto: resolve(universalCrypto),
      bloodSsl: resolve(universalSsl),
    },
  );
});

test("resignBundle signs yuki-server, libsqlite3.dylib, and OpenSSL 3 dylibs with Hardened Runtime and ZERO JIT entitlements while keeping Node rollback runtime entitlements isolated", async (t) => {
  const { NODE_RUNTIME_ENTITLEMENTS, resignBundle } = await import(
    "./mac-release.mjs"
  );
  const dir = mkdtempSync(join(tmpdir(), "yuki-resign-blood-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const bundle = join(dir, "Yuki.app");
  const resources = join(bundle, "Contents", "Resources");
  const entDir = join(dir, "entitlements");
  mkdirSync(entDir, { recursive: true });

  const layout = hostLayout(resources);
  for (const [file, bytes] of [
    [layout.node("arm64"), MACH_O_64_LE],
    [layout.node("x64"), MACH_O_64_LE],
    [layout.bloodServer, MACH_O_FAT],
    [layout.bloodSqlite, MACH_O_FAT],
    [layout.bloodCrypto, MACH_O_FAT],
    [layout.bloodSsl, MACH_O_FAT],
  ]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o555 });
  }

  const calls = [];
  const fakeExec = (cmd, ...args) => {
    calls.push({ cmd, args });
  };
  const devId = "Developer ID Application: Yuki Test (TEAM123456)";
  resignBundle({
    bundle,
    identity: devId,
    entitlementsDir: entDir,
    exec: fakeExec,
  });

  // 6 embedded Mach-O binaries + 1 outer Yuki.app bundle = 7 codesign invocations,
  // with outer bundle signed LAST (inside-out signing).
  assert.equal(calls.length, 7);
  assert.equal(calls.at(-1).args.at(-1), bundle);

  const byTarget = new Map(calls.map((c) => [c.args.at(-1), c.args]));

  // Both embedded Node 24 binaries retain NODE_RUNTIME_ENTITLEMENTS for rollback / worker use.
  for (const arch of ["arm64", "x64"]) {
    const nodeArgs = byTarget.get(layout.node(arch));
    assert.ok(nodeArgs, `expected codesign for node ${arch}`);
    assert.ok(nodeArgs.includes("--options") && nodeArgs.includes("runtime"));
    assert.ok(nodeArgs.includes("--timestamp"));
    const entIdx = nodeArgs.indexOf("--entitlements");
    assert.notEqual(entIdx, -1, `node ${arch} must keep Node entitlements`);
    const plist = readFileSync(nodeArgs[entIdx + 1], "utf8");
    assert.equal(plist, NODE_RUNTIME_ENTITLEMENTS);
  }

  // Native Blood yuki-server and sibling dylibs (libsqlite3, libcrypto.3, libssl.3) MUST have
  // Hardened Runtime + timestamp and ZERO entitlements!
  for (const bloodTarget of [
    layout.bloodServer,
    layout.bloodSqlite,
    layout.bloodCrypto,
    layout.bloodSsl,
  ]) {
    const bloodArgs = byTarget.get(bloodTarget);
    assert.ok(bloodArgs, `expected codesign for ${bloodTarget}`);
    assert.deepEqual(bloodArgs, [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      devId,
      bloodTarget,
    ]);
    assert.equal(
      bloodArgs.includes("--entitlements"),
      false,
      `${bloodTarget} must NOT receive JIT or disable-library-validation entitlements`,
    );
  }
});
