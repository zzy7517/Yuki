import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  DARWIN_NODE,
  NODE_VERSION,
  assertEmbedded,
  assertUniversalRuntime,
  deployHostArgs,
  findMachOBinaries,
  hostLayout,
  isMachOHeader,
  launcherScript,
  verifyArchive,
} from "./mac-desktop-host.mjs";

const MACH_O_64_LE = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
const MACH_O_FAT = Buffer.concat([
  Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]),
  Buffer.alloc(40),
]);
const JAVA_CLASS = Buffer.concat([
  Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 0x34]),
  Buffer.alloc(64),
]);
const LINUX_ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
const WINDOWS_PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0]);
const WASM_MODULE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

test("pins the same Node the rest of the product runs", () => {
  assert.equal(NODE_VERSION, "24.22.3");
  assert.match(DARWIN_NODE.arm64.sha256, /^[0-9a-f]{64}$/);
  assert.match(DARWIN_NODE.x64.sha256, /^[0-9a-f]{64}$/);
});

test("refuses a Node archive whose checksum does not match", () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-node-pin-"));
  try {
    const file = join(dir, "node.tar.gz");
    writeFileSync(file, "not node");
    const digest = createHash("sha256").update("not node").digest("hex");
    verifyArchive(file, digest);
    assert.throws(() => verifyArchive(file, "0".repeat(64)), /checksum/);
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
});

test("the launcher starts the packaged host with the matching Node", () => {
  const script = launcherScript();
  assert.match(script, /yuki-bootstrap|desktop-launch\.mjs/);
  assert.match(script, /--browser-agent/);
  assert.match(script, /browser-agent\.mjs/);
  assert.match(script, /node\/arm64\/bin\/node/);
  assert.match(script, /node\/x64\/bin\/node/);
  const launch = readFileSync(
    resolve(import.meta.dirname, "../apps/host/desktop-launch.mjs"),
    "utf8",
  );
  assert.match(launch, /YUKI_PACKAGED/);
  assert.match(launch, /127\.0\.0\.1:8788/);
  assert.match(launch, /supervisor\.mjs/);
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
  assert.equal(isMachOHeader(JAVA_CLASS), false);
  assert.equal(isMachOHeader(LINUX_ELF), false);
  assert.equal(isMachOHeader(WINDOWS_PE), false);
  assert.equal(isMachOHeader(WASM_MODULE), false);

  const dir = mkdtempSync(join(tmpdir(), "yuki-macho-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pnpmDir = join(dir, "node_modules", ".pnpm");
  mkdirSync(pnpmDir, { recursive: true });
  assert.throws(() => assertUniversalRuntime(dir), /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-arm64@0.28.2"));
  mkdirSync(join(pnpmDir, "@libsql+darwin-arm64@0.5.29"));
  assert.throws(() => assertUniversalRuntime(dir), /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-x64@0.28.2"));
  assert.throws(
    () => assertUniversalRuntime(dir),
    /asymmetric Darwin native.*@libsql\+darwin-<arch>@0\.5\.29/u,
  );

  mkdirSync(join(pnpmDir, "@libsql+darwin-x64@0.5.29"));
  assertUniversalRuntime(dir);
});

test("a bundle without the host payload or universal native packages is not a packaged desktop host", (t) => {
  assert.throws(() => assertEmbedded("/missing/Yuki.app"), /missing/);

  const bundle = mkdtempSync(join(tmpdir(), "yuki-bundle-"));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  for (const file of [
    layout.launcher,
    layout.node("arm64"),
    layout.node("x64"),
    join(layout.runtime, "supervisor.mjs"),
    join(layout.runtime, "desktop-launch.mjs"),
  ]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, "stub");
  }
  assert.throws(() => assertEmbedded(bundle), /native dependency store/u);

  const pnpmDir = join(layout.runtime, "node_modules", ".pnpm");
  mkdirSync(join(pnpmDir, "@esbuild+darwin-arm64@0.28.2"), { recursive: true });
  assert.throws(() => assertEmbedded(bundle), /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-x64@0.28.2"), { recursive: true });
  assert.equal(assertEmbedded(bundle).runtime, layout.runtime);
});
