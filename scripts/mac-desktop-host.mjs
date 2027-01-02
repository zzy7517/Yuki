#!/usr/bin/env node
/**
 * The Node 24 runtime and Yuki host a packaged Mac app carries, so opening the
 * app can start a local host without pnpm or a separate install.
 *
 * Layout inside Yuki.app/Contents/Resources:
 *   nsh/yuki-bootstrap         launcher the client starts
 *   host/bin/yuki-server       optional Universal (arm64 + x86_64) Blood server
 *   host/bin/libsqlite3.dylib  optional Universal SQLite >= 3.51.3 beside yuki-server
 *   host/bin/libcrypto.3.dylib optional Universal OpenSSL 3 libcrypto beside yuki-server
 *   host/bin/libssl.3.dylib    optional Universal OpenSSL 3 libssl beside yuki-server
 *   host/assets/               relocated Blood runtime assets (`native/server/assets/`)
 *   host/adapters/             optional verified LodyAI adapters (`codex`, `claude`)
 *   host/node/<arch>/          official Node 24.22.3 for that Mac architecture
 *   host/runtime/              deployed @yuki/host tree + @yuki/browser-engine companion
 *   host/remote-bins/          optional cross-platform Blood yuki-server binaries + manifest.json
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  PINNED_ADAPTERS,
  verifyAdapterBundle,
} from "./blood-adapter-bundle.mjs";

const THIN_MACH_O_MAGICS = new Set([
  "feedface", // MH_MAGIC (32-bit BE)
  "cefaedfe", // MH_CIGAM (32-bit LE)
  "feedfacf", // MH_MAGIC_64 (64-bit BE)
  "cffaedfe", // MH_CIGAM_64 (64-bit LE)
]);

const UNIVERSAL_MACH_O_MAGICS = new Map([
  ["cafebabe", { littleEndian: false, entrySize: 20 }],
  ["cafebabf", { littleEndian: false, entrySize: 32 }],
  ["bebafeca", { littleEndian: true, entrySize: 20 }],
  ["bfbafeca", { littleEndian: true, entrySize: 32 }],
]);

export const NODE_VERSION = "24.22.3";
export const NODE_DIST = `https://nodejs.org/dist/v${NODE_VERSION}`;
export const UNIVERSAL_MACOS_ARCHES = ["arm64", "x86_64"];

/** Official Darwin archives of the pinned Node, checked against SHASUMS256.txt. */
export const DARWIN_NODE = {
  arm64: {
    archive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
    folder: `node-v${NODE_VERSION}-darwin-arm64`,
  },
  x64: {
    archive: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
    folder: `node-v${NODE_VERSION}-darwin-x64`,
  },
};

export const REMOTE_BINS_MANIFEST = "manifest.json";
export const REMOTE_BIN_NAME = "yuki-server";
export const SUPPORTED_REMOTE_BIN_TRIPLES = [
  "linux-x86_64-gnu",
  "linux-arm64-gnu",
  "linux-x86_64-musl",
  "linux-arm64-musl",
  "darwin-arm64",
  "darwin-x86_64",
];
const SUPPORTED_REMOTE_BIN_TRIPLE_SET = new Set(SUPPORTED_REMOTE_BIN_TRIPLES);
const ELF_MAGIC = "7f454c46";
const ELF_CLASS_64 = 2;
const ELF_DATA_LSB = 1;
const ELF_MACHINE_X86_64 = 62; // EM_X86_64 (0x3E)
const ELF_MACHINE_ARM64 = 183; // EM_AARCH64 (0xB7)
const DEFAULT_SERVER_VERSION = "0.1.0-n0";

export const SERVER_ASSET_PATHS = {
  artifactsLibs: "artifacts-libs",
  artifactsTemplates: "artifacts-templates",
  bundledPrices: "bundled-prices.json.gz",
};

export const REQUIRED_ARTIFACT_TEMPLATES = [
  "3d.html",
  "data.html",
  "design.html",
  "docs.html",
  "motion.html",
  "sheets.html",
  "slides.html",
  "whiteboard.html",
];

const SHA256_HEX = /^[0-9a-f]{64}$/u;

export function hostLayout(resources) {
  const host = join(resources, "host");
  const bin = join(host, "bin");
  return {
    launcher: join(resources, "nsh", "yuki-bootstrap"),
    host,
    bin,
    bloodServer: join(bin, "yuki-server"),
    bloodSqlite: join(bin, "libsqlite3.dylib"),
    bloodCrypto: join(bin, "libcrypto.3.dylib"),
    bloodSsl: join(bin, "libssl.3.dylib"),
    assets: join(host, "assets"),
    adapters: join(host, "adapters"),
    runtime: join(host, "runtime"),
    remoteBins: join(host, "remote-bins"),
    node: (arch) => join(host, "node", arch, "bin", "node"),
  };
}

export function launcherScript() {
  return `#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
host="$here/../host"
arch=$(uname -m)
case "$arch" in
  arm64|aarch64) node="$host/node/arm64/bin/node" ;;
  x86_64) node="$host/node/x64/bin/node" ;;
  *)
    printf '%s\\n' '{"failure":"start","detail":"This Mac architecture is not supported."}'
    exit 1
    ;;
esac
if [ ! -x "$node" ]; then
  printf '%s\\n' '{"failure":"start","detail":"The packaged Node runtime is missing."}'
  exit 1
fi
if [ ! -f "$host/runtime/supervisor.mjs" ]; then
  printf '%s\\n' '{"failure":"start","detail":"The packaged Yuki host is missing."}'
  exit 1
fi
if [ "\${1:-}" = "--browser-agent" ]; then
  shift
  if [ ! -f "$host/runtime/browser-agent.mjs" ]; then
    printf '%s\\n' '{"type":"fatal","message":"The packaged browser companion is missing."}'
    exit 1
  fi
  exec "$node" "$host/runtime/browser-agent.mjs" "$@"
fi
exec "$node" "$host/runtime/desktop-launch.mjs"
`;
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function verifyArchive(path, expected) {
  const got = sha256(path);
  if (got !== expected) {
    throw new Error(`${path} checksum ${got} does not match ${expected}`);
  }
}

export async function fetchDarwinNode(cacheDir, arch) {
  const pin = DARWIN_NODE[arch];
  if (!pin) {
    throw new Error(`No Darwin Node pin for ${arch}`);
  }
  mkdirSync(cacheDir, { recursive: true });
  const archive = join(cacheDir, pin.archive);
  if (!existsSync(archive)) {
    run("curl", [
      "-fsSL",
      "--proto",
      "=https",
      "--retry",
      "3",
      "-o",
      archive,
      `${NODE_DIST}/${pin.archive}`,
    ]);
  }
  verifyArchive(archive, pin.sha256);
  return { archive, pin };
}

export function unpackNode(archive, pin, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run("tar", ["-xzf", archive, "-C", dest]);
  const unpacked = join(dest, pin.folder);
  if (!existsSync(join(unpacked, "bin", "node"))) {
    throw new Error(`Node archive did not contain ${pin.folder}/bin/node`);
  }
  return unpacked;
}

/**
 * pnpm deploy arguments that install production dependencies for both Apple
 * Silicon and Intel macOS so a universal Yuki.app runs on either architecture.
 * Uses `--flag=value` so pnpm's variadic `--cpu` option never swallows `dest`.
 */
export function deployHostArgs(dest) {
  return [
    "--filter",
    "@yuki/host",
    "deploy",
    "--prod",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--os=darwin",
    "--cpu=arm64",
    "--cpu=x64",
    dest,
  ];
}

export function isMachOHeader(header, fileSize = header.length) {
  if (header.length < 4 || fileSize < 4) {
    return false;
  }
  const magic = header.toString("hex", 0, 4);
  if (THIN_MACH_O_MAGICS.has(magic)) {
    return true;
  }
  if (header.length < 8) {
    return false;
  }
  // Universal Mach-O shares 0xcafebabe with Java .class files (whose bytes 4..7
  // encode minor/major version with major >= 45). Mach-O fat headers store a
  // small positive architecture count in bytes 4..7.
  const format = UNIVERSAL_MACH_O_MAGICS.get(magic);
  if (!format) {
    return false;
  }
  const archCount = format.littleEndian
    ? header.readUInt32LE(4)
    : header.readUInt32BE(4);
  return (
    archCount >= 1 &&
    archCount <= 32 &&
    fileSize >= 8 + archCount * format.entrySize
  );
}

export function isMachOFile(filePath) {
  let fd;
  try {
    const stats = lstatSync(filePath);
    if (!stats.isFile() || stats.size < 4) {
      return false;
    }
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(Math.min(8, stats.size));
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    return isMachOHeader(buf.subarray(0, bytesRead), stats.size);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * Find every Mach-O binary under `rootDir` without following symlinks, sorted
 * deepest-first for inside-out code signing.
 */
export function findMachOBinaries(rootDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isMachOFile(full)) {
        found.push(full);
      }
    }
  };
  if (existsSync(rootDir)) {
    walk(rootDir);
  }
  return found.sort((a, b) => {
    const depthDiff = b.split(sep).length - a.split(sep).length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });
}

/**
 * Verify that deployed `@yuki/host` carries symmetric `darwin-arm64` and
 * `darwin-x64` optional native packages in its `.pnpm` store.
 */
export function assertUniversalRuntime(runtimeDir) {
  const pnpmDir = join(runtimeDir, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) {
    throw new Error(
      `Deployed host is missing native dependency store at ${pnpmDir}`,
    );
  }
  const arm64 = new Set();
  const x64 = new Set();
  for (const entry of readdirSync(pnpmDir)) {
    if (entry.includes("darwin-arm64")) {
      arm64.add(entry.replaceAll("darwin-arm64", "darwin-<arch>"));
    }
    if (entry.includes("darwin-x64")) {
      x64.add(entry.replaceAll("darwin-x64", "darwin-<arch>"));
    }
  }
  if (arm64.size === 0 || x64.size === 0) {
    throw new Error(
      `Deployed host is missing Darwin native packages (arm64: ${arm64.size}, x64: ${x64.size})`,
    );
  }
  const missingX64 = [...arm64].filter((pkg) => !x64.has(pkg)).sort();
  const missingArm64 = [...x64].filter((pkg) => !arm64.has(pkg)).sort();
  if (missingX64.length > 0 || missingArm64.length > 0) {
    const details = [
      missingX64.length > 0 ? `missing x64: ${missingX64.join(", ")}` : "",
      missingArm64.length > 0
        ? `missing arm64: ${missingArm64.join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("; ");
    throw new Error(
      `Deployed host has asymmetric Darwin native packages (${details})`,
    );
  }
}

/**
 * Load all startup imports with the bundled Node, before opening any ports.
 * When `Contents/Resources/host/bin/yuki-server` is staged (or `expectBloodServer`
 * is requested), also verify `resolveBloodServerBinary()` resolves the packaged
 * binary and `resolvePackagedHostEnv()` resolves sibling `host/assets/` without
 * any explicit env overrides.
 */
export function checkHostEntry(
  node,
  runtime,
  home,
  { expectBloodServer = false } = {},
) {
  const version = execFileSync(
    node,
    ["--import", "tsx", "src/main.ts", "--version"],
    {
      cwd: runtime,
      env: { HOME: home, PATH: "/usr/bin:/bin", YUKI_PACKAGED: "1" },
      encoding: "utf8",
      timeout: 60_000,
    },
  ).trim();
  const expectedBlood = resolve(runtime, "../bin/yuki-server");
  if (expectBloodServer || existsSync(expectedBlood)) {
    if (!existsSync(expectedBlood)) {
      throw new Error(`Packaged host is missing ${expectedBlood}`);
    }
    const expectedRealBlood = realpathSync(expectedBlood);
    const assetsDir = resolve(runtime, "../assets");
    const expectedRealAssets = existsSync(assetsDir)
      ? realpathSync(assetsDir)
      : "";
    const probe = `
      import { realpathSync } from "node:fs";
      import { join } from "node:path";
      import { resolveBloodServerBinary } from "./src/blood-server.ts";
      import { resolvePackagedHostEnv } from "./src/blood-host-launcher.ts";
      const resolved = resolveBloodServerBinary(undefined, process.env, process.platform);
      const expected = ${JSON.stringify(expectedRealBlood)};
      if (resolved === null || realpathSync(resolved) !== expected) {
        throw new Error(\`Expected packaged yuki-server \${expected}, got \${String(resolved)}\`);
      }
      const expectedAssets = ${JSON.stringify(expectedRealAssets)};
      if (expectedAssets !== "") {
        const defaults = resolvePackagedHostEnv(resolved, process.env);
        const checks = [
          ["YUKI_ARTIFACTS_LIBS_DIR", join(expectedAssets, "artifacts-libs")],
          ["YUKI_ARTIFACTS_TEMPLATES_DIR", join(expectedAssets, "artifacts-templates")],
          ["YUKI_BUNDLED_PRICES_PATH", join(expectedAssets, "bundled-prices.json.gz")],
        ];
        for (const [key, want] of checks) {
          const got = defaults[key];
          if (typeof got !== "string" || realpathSync(got) !== want) {
            throw new Error(\`Expected \${key}=\${want}, got \${String(got)}\`);
          }
        }
      }
    `;
    execFileSync(
      node,
      ["--import", "tsx", "--input-type=module", "-e", probe],
      {
        cwd: runtime,
        env: { HOME: home, PATH: "/usr/bin:/bin", YUKI_PACKAGED: "1" },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
  }
  return version;
}

/** Missing both optional PTY packages would pass the symmetry check. */
export function assertBloodRuntime(runtime) {
  const modules = join(runtime, "node_modules");
  for (const file of ["core.gen.mjs", "frame.gen.mjs"]) {
    accessSync(join(modules, "@yuki/native/src", file), constants.R_OK);
  }
  const packages = resolve(modules, ".pnpm");
  for (const arch of ["arm64", "x64"]) {
    const name = `node-pty-darwin-${arch}`;
    const entry = readdirSync(packages).find((file) =>
      file.startsWith(`@lydell+${name}@`),
    );
    if (entry === undefined) {
      throw new Error(`Missing ${name}`);
    }
    const dir = join(
      packages,
      entry,
      "node_modules",
      "@lydell",
      name,
      "prebuilds",
      `darwin-${arch}`,
    );
    accessSync(join(dir, "pty.node"), constants.R_OK);
    accessSync(join(dir, "spawn-helper"), constants.X_OK);
  }
}

export function deployHost(root, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run("pnpm", deployHostArgs(dest), root);
  copyFileSync(
    join(root, "apps/host/desktop-launch.mjs"),
    join(dest, "desktop-launch.mjs"),
  );
  chmodSync(join(dest, "desktop-launch.mjs"), 0o755);
  copyFileSync(
    join(root, "packages/browser-engine/bin/browser-agent.mjs"),
    join(dest, "browser-agent.mjs"),
  );
  chmodSync(join(dest, "browser-agent.mjs"), 0o755);
  if (!existsSync(join(dest, "supervisor.mjs"))) {
    throw new Error("Deployed host is missing supervisor.mjs");
  }
  assertUniversalRuntime(dest);
  assertBloodRuntime(dest);
}

const MACH_O_CPU_ARM64 = 16_777_228; // 0x0100000c (CPU_TYPE_ARM64)
const MACH_O_CPU_X86_64 = 16_777_223; // 0x01000007 (CPU_TYPE_X86_64)

function expectedMachOCpuType(triple) {
  if (triple === "darwin-arm64") {
    return MACH_O_CPU_ARM64;
  }
  if (triple === "darwin-x86_64") {
    return MACH_O_CPU_X86_64;
  }
  return 0;
}

function matchesMachOTripleHeader(header, fileSize, triple) {
  const expectedCpu = expectedMachOCpuType(triple);
  if (expectedCpu === 0 || header.length < 8 || fileSize < 8) {
    return false;
  }
  const magic = header.toString("hex", 0, 4);
  if (magic === "cffaedfe") {
    return header.readUInt32LE(4) === expectedCpu;
  }
  if (magic === "feedfacf") {
    return header.readUInt32BE(4) === expectedCpu;
  }
  const format = UNIVERSAL_MACH_O_MAGICS.get(magic);
  if (!format) {
    return false;
  }
  const archCount = format.littleEndian
    ? header.readUInt32LE(4)
    : header.readUInt32BE(4);
  if (
    archCount < 1 ||
    archCount > 32 ||
    fileSize < 8 + archCount * format.entrySize
  ) {
    return false;
  }
  for (let i = 0; i < archCount; i += 1) {
    const offset = 8 + i * format.entrySize;
    if (offset + 4 > header.length) {
      break;
    }
    const cpu = format.littleEndian
      ? header.readUInt32LE(offset)
      : header.readUInt32BE(offset);
    if (cpu === expectedCpu) {
      return true;
    }
  }
  return false;
}

function matchesRemoteTripleHeader(header, fileSize, triple) {
  if (triple.startsWith("darwin-")) {
    return matchesMachOTripleHeader(header, fileSize, triple);
  }
  if (!triple.startsWith("linux-") || header.length < 20 || fileSize < 20) {
    return false;
  }
  if (
    header.toString("hex", 0, 4) !== ELF_MAGIC ||
    header[4] !== ELF_CLASS_64 ||
    header[5] !== ELF_DATA_LSB
  ) {
    return false;
  }
  const machine = header.readUInt16LE(18);
  if (triple.startsWith("linux-x86_64-")) {
    return machine === ELF_MACHINE_X86_64;
  }
  if (triple.startsWith("linux-arm64-")) {
    return machine === ELF_MACHINE_ARM64;
  }
  return false;
}

function isMatchingRemoteBinary(filePath, triple) {
  let fd = -1;
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size < 20) {
      return false;
    }
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(Math.min(512, stats.size));
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    return matchesRemoteTripleHeader(
      buf.subarray(0, bytesRead),
      stats.size,
      triple,
    );
  } finally {
    if (fd >= 0) {
      closeSync(fd);
    }
  }
}

function readBloodServerVersion(root) {
  if (!root) {
    return DEFAULT_SERVER_VERSION;
  }
  const mainBlood = join(root, "native", "server", "main.blood");
  if (!existsSync(mainBlood)) {
    return DEFAULT_SERVER_VERSION;
  }
  const source = readFileSync(mainBlood, "utf8");
  const match = /pub const SERVER_VERSION:\s*str\s*=\s*"([^"]+)"/u.exec(source);
  return match?.[1] ?? DEFAULT_SERVER_VERSION;
}

/**
 * Copy verified cross-platform Blood `yuki-server` binaries from
 * `sourceRemoteBinsDir/<triple>/yuki-server` into
 * `<stagedHostDir>/remote-bins/<triple>/yuki-server` (mode 0644 data resource
 * so Apple notarization skips Linux ELF files) and write a SHA-256 `manifest.json`.
 */
export function embedRemoteBloodBinaries({
  sourceRemoteBinsDir,
  stagedHostDir,
  root,
  serverVersion,
}) {
  const srcRoot = resolve(sourceRemoteBinsDir);
  if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) {
    throw new Error(`Remote Blood binaries directory not found: ${srcRoot}`);
  }
  const destRoot = join(stagedHostDir, "remote-bins");
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });

  const targets = {};
  const entries = readdirSync(srcRoot, { withFileTypes: true }).toSorted(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!SUPPORTED_REMOTE_BIN_TRIPLE_SET.has(entry.name)) {
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(
        `Remote binary target entry must be a regular directory: ${join(srcRoot, entry.name)}`,
      );
    }
    const triple = entry.name;
    const srcBin = join(srcRoot, triple, REMOTE_BIN_NAME);
    if (!existsSync(srcBin) || lstatSync(srcBin).isSymbolicLink()) {
      throw new Error(
        `Missing or symlinked remote binary for ${triple}: ${srcBin}`,
      );
    }
    if (!isMatchingRemoteBinary(srcBin, triple)) {
      throw new Error(
        `Remote binary header does not match target ${triple}: ${srcBin}`,
      );
    }
    const destTripleDir = join(destRoot, triple);
    mkdirSync(destTripleDir, { recursive: true });
    const destBin = join(destTripleDir, REMOTE_BIN_NAME);
    copyFileSync(srcBin, destBin);
    chmodSync(destBin, 0o644);
    targets[triple] = {
      sha256: sha256(destBin),
      size: statSync(destBin).size,
    };
  }

  const targetNames = Object.keys(targets);
  if (targetNames.length === 0) {
    throw new Error(
      `No supported remote Blood binaries found under ${srcRoot}`,
    );
  }
  const version = serverVersion ?? readBloodServerVersion(root);
  const manifest = { version, targets };
  const manifestPath = join(destRoot, REMOTE_BINS_MANIFEST);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o644,
  });
  return {
    bundled: true,
    remoteBinsDir: destRoot,
    manifestPath,
    manifest,
  };
}

function validateRemoteBinEntry(remoteBinsDir, triple, entry) {
  if (!SUPPORTED_REMOTE_BIN_TRIPLE_SET.has(triple)) {
    throw new Error(`Unsupported remote binary target in manifest: ${triple}`);
  }
  if (
    typeof entry !== "object" ||
    entry === null ||
    typeof entry.sha256 !== "string" ||
    !SHA256_HEX.test(entry.sha256)
  ) {
    throw new Error(`Invalid sha256 in remote-bins manifest for ${triple}`);
  }
  if (!Number.isSafeInteger(entry.size) || entry.size <= 0) {
    throw new Error(`Invalid size in remote-bins manifest for ${triple}`);
  }
  const tripleDir = join(remoteBinsDir, triple);
  if (
    !existsSync(tripleDir) ||
    lstatSync(tripleDir).isSymbolicLink() ||
    !statSync(tripleDir).isDirectory()
  ) {
    throw new Error(
      `Packaged remote binary directory is missing: ${tripleDir}`,
    );
  }
  const binPath = join(tripleDir, REMOTE_BIN_NAME);
  if (!existsSync(binPath) || lstatSync(binPath).isSymbolicLink()) {
    throw new Error(
      `Packaged remote binary is missing or symlinked: ${binPath}`,
    );
  }
  const stats = statSync(binPath);
  if (!stats.isFile() || stats.size !== entry.size) {
    throw new Error(
      `Packaged remote binary size mismatch for ${triple}: got ${String(stats.size)}, expected ${String(entry.size)}`,
    );
  }
  if (!isMatchingRemoteBinary(binPath, triple)) {
    throw new Error(
      `Packaged remote binary header does not match ${triple}: ${binPath}`,
    );
  }
  const actualSha = sha256(binPath);
  if (actualSha !== entry.sha256) {
    throw new Error(
      `Packaged remote binary checksum mismatch for ${triple}: got ${actualSha}, expected ${entry.sha256}`,
    );
  }
}

/**
 * Verify `<hostDir>/remote-bins/manifest.json` and every declared
 * `<triple>/yuki-server` binary (header magic, size, symlink-free path, SHA-256).
 */
export function assertEmbeddedRemoteBins(
  hostDir,
  { requireRemoteBins = false } = {},
) {
  const remoteBinsDir = join(hostDir, "remote-bins");
  if (!existsSync(remoteBinsDir)) {
    if (requireRemoteBins) {
      throw new Error(`Packaged host is missing ${remoteBinsDir}`);
    }
    return { bundled: false, version: null, targets: [] };
  }
  if (
    lstatSync(remoteBinsDir).isSymbolicLink() ||
    !statSync(remoteBinsDir).isDirectory()
  ) {
    throw new Error(
      `Packaged remote-bins must be a regular directory: ${remoteBinsDir}`,
    );
  }
  const manifestPath = join(remoteBinsDir, REMOTE_BINS_MANIFEST);
  if (
    !existsSync(manifestPath) ||
    lstatSync(manifestPath).isSymbolicLink() ||
    !statSync(manifestPath).isFile()
  ) {
    throw new Error(`Packaged host is missing ${manifestPath}`);
  }
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Packaged remote-bins manifest ${manifestPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    typeof manifest.version !== "string" ||
    manifest.version.length === 0 ||
    typeof manifest.targets !== "object" ||
    manifest.targets === null ||
    Array.isArray(manifest.targets)
  ) {
    throw new Error(`Invalid remote-bins manifest structure: ${manifestPath}`);
  }
  const targetEntries = Object.entries(manifest.targets);
  if (targetEntries.length === 0) {
    throw new Error(
      `Packaged remote-bins manifest has no targets: ${manifestPath}`,
    );
  }
  for (const [triple, entry] of targetEntries) {
    validateRemoteBinEntry(remoteBinsDir, triple, entry);
  }
  return {
    bundled: true,
    version: manifest.version,
    targets: targetEntries.map(([triple]) => triple).toSorted(),
  };
}

/**
 * Recompute `sha256` and byte `size` in `<hostDir>/remote-bins/manifest.json`
 * from the current on-disk binaries (e.g., immediately after `codesign` signs
 * packaged `darwin-*` Mach-O payloads during `resignBundle`) and re-verify
 * the refreshed manifest fail-closed.
 */
export function refreshRemoteBinsManifest(hostDir) {
  const remoteBinsDir = join(hostDir, "remote-bins");
  if (
    !existsSync(remoteBinsDir) ||
    lstatSync(remoteBinsDir).isSymbolicLink() ||
    !statSync(remoteBinsDir).isDirectory()
  ) {
    throw new Error(
      `Packaged remote-bins must be a regular directory: ${remoteBinsDir}`,
    );
  }
  const manifestPath = join(remoteBinsDir, REMOTE_BINS_MANIFEST);
  if (
    !existsSync(manifestPath) ||
    lstatSync(manifestPath).isSymbolicLink() ||
    !statSync(manifestPath).isFile()
  ) {
    throw new Error(`Packaged host is missing ${manifestPath}`);
  }
  let existing = null;
  try {
    existing = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Packaged remote-bins manifest ${manifestPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (
    typeof existing !== "object" ||
    existing === null ||
    typeof existing.version !== "string" ||
    existing.version.length === 0 ||
    typeof existing.targets !== "object" ||
    existing.targets === null ||
    Array.isArray(existing.targets)
  ) {
    throw new Error(`Invalid remote-bins manifest structure: ${manifestPath}`);
  }
  const targetTriples = Object.keys(existing.targets).toSorted();
  if (targetTriples.length === 0) {
    throw new Error(
      `Packaged remote-bins manifest has no targets: ${manifestPath}`,
    );
  }
  const targets = {};
  for (const triple of targetTriples) {
    if (!SUPPORTED_REMOTE_BIN_TRIPLE_SET.has(triple)) {
      throw new Error(
        `Unsupported remote binary target in manifest: ${triple}`,
      );
    }
    const tripleDir = join(remoteBinsDir, triple);
    if (
      !existsSync(tripleDir) ||
      lstatSync(tripleDir).isSymbolicLink() ||
      !statSync(tripleDir).isDirectory()
    ) {
      throw new Error(
        `Packaged remote binary directory is missing: ${tripleDir}`,
      );
    }
    const binPath = join(tripleDir, REMOTE_BIN_NAME);
    if (!existsSync(binPath) || lstatSync(binPath).isSymbolicLink()) {
      throw new Error(
        `Packaged remote binary is missing or symlinked: ${binPath}`,
      );
    }
    if (!isMatchingRemoteBinary(binPath, triple)) {
      throw new Error(
        `Packaged remote binary header does not match ${triple}: ${binPath}`,
      );
    }
    chmodSync(binPath, 0o644);
    targets[triple] = {
      sha256: sha256(binPath),
      size: statSync(binPath).size,
    };
  }
  const manifest = { version: existing.version, targets };
  const tmpManifest = join(
    remoteBinsDir,
    `.${REMOTE_BINS_MANIFEST}.${String(process.pid)}.tmp`,
  );
  writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o644,
  });
  renameSync(tmpManifest, manifestPath);
  assertEmbeddedRemoteBins(hostDir, { requireRemoteBins: true });
  return { manifestPath, manifest };
}

function assertTreeSymlinkFree(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink rejected inside adapter bundle: ${full}`);
    }
    if (entry.isDirectory()) {
      assertTreeSymlinkFree(full);
    }
  }
}

function normalizeAdapterModes(dir) {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      normalizeAdapterModes(full);
    } else if (entry.isFile()) {
      chmodSync(full, 0o644);
    }
  }
}

/**
 * Copy verified LodyAI adapters (`codex`, `claude`) from
 * `sourceAdaptersDir/<runtime>/` into `<stagedHostDir>/adapters/<runtime>/`,
 * enforcing pinned versions, commit SHAs, zero symlinks, zero credentials, and
 * SHA-256 integrity (symmetric with `embedRemoteBloodBinaries`).
 */
export function embedAdapters({ sourceAdaptersDir, stagedHostDir }) {
  const srcRoot = resolve(sourceAdaptersDir);
  if (
    !existsSync(srcRoot) ||
    lstatSync(srcRoot).isSymbolicLink() ||
    !statSync(srcRoot).isDirectory()
  ) {
    throw new Error(`Adapters directory not found: ${srcRoot}`);
  }
  const destRoot = join(stagedHostDir, "adapters");
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });

  const manifests = {};
  const entries = readdirSync(srcRoot, { withFileTypes: true }).toSorted(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const pin = PINNED_ADAPTERS[entry.name];
    if (pin === undefined) {
      continue;
    }
    const srcRuntimeDir = join(srcRoot, entry.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(
        `Adapter entry must be a regular directory: ${srcRuntimeDir}`,
      );
    }
    assertTreeSymlinkFree(srcRuntimeDir);
    verifyAdapterBundle(srcRuntimeDir, {
      runtime: pin.runtime,
      expectedVersion: pin.version,
      expectedCommit: pin.upstreamCommit,
    });
    const destRuntimeDir = join(destRoot, pin.runtime);
    cpSync(srcRuntimeDir, destRuntimeDir, {
      recursive: true,
      dereference: false,
    });
    normalizeAdapterModes(destRuntimeDir);
    const verified = verifyAdapterBundle(destRuntimeDir, {
      runtime: pin.runtime,
      expectedVersion: pin.version,
      expectedCommit: pin.upstreamCommit,
    });
    manifests[pin.runtime] = verified.manifest;
  }

  const runtimes = Object.keys(manifests).toSorted();
  if (runtimes.length === 0) {
    throw new Error(`No supported Lody adapters found under ${srcRoot}`);
  }
  return {
    bundled: true,
    adaptersDir: destRoot,
    runtimes,
    manifests,
  };
}

/**
 * Verify `<hostDir>/adapters/<runtime>/` carries valid, symlink-free,
 * SHA-256 verified pinned LodyAI adapter bundles.
 */
export function assertEmbeddedAdapters(
  hostDir,
  { requireAdapters = false } = {},
) {
  const adaptersDir = join(hostDir, "adapters");
  if (!existsSync(adaptersDir)) {
    if (requireAdapters) {
      throw new Error(`Packaged host is missing ${adaptersDir}`);
    }
    return { bundled: false, runtimes: [] };
  }
  if (
    lstatSync(adaptersDir).isSymbolicLink() ||
    !statSync(adaptersDir).isDirectory()
  ) {
    throw new Error(
      `Packaged adapters must be a regular directory: ${adaptersDir}`,
    );
  }
  const runtimes = [];
  const entries = readdirSync(adaptersDir, { withFileTypes: true }).toSorted(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = join(adaptersDir, entry.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Invalid entry inside packaged adapters: ${full}`);
    }
    const pin = PINNED_ADAPTERS[entry.name];
    if (pin === undefined) {
      throw new Error(`Unsupported packaged adapter runtime: ${entry.name}`);
    }
    assertTreeSymlinkFree(full);
    verifyAdapterBundle(full, {
      runtime: pin.runtime,
      expectedVersion: pin.version,
      expectedCommit: pin.upstreamCommit,
    });
    runtimes.push(pin.runtime);
  }
  if (runtimes.length === 0) {
    throw new Error(
      `Packaged adapters directory has no runtimes: ${adaptersDir}`,
    );
  }
  return { bundled: true, runtimes: runtimes.toSorted() };
}

/**
 * Verify via `lipo -verify_arch` that a Mach-O binary carries every required
 * Universal macOS architecture slice (`arm64` and `x86_64` by default).
 */
export function verifyUniversalBinary(
  binaryPath,
  { exec = run, arches = UNIVERSAL_MACOS_ARCHES } = {},
) {
  if (!existsSync(binaryPath)) {
    throw new Error(`Universal Mach-O binary is missing: ${binaryPath}`);
  }
  if (!isMachOFile(binaryPath)) {
    throw new Error(`File is not a valid Mach-O binary: ${binaryPath}`);
  }
  exec("lipo", [binaryPath, "-verify_arch", ...arches]);
}

/**
 * Combine thin architecture slices (`arm64`, `x86_64`) into a Universal Mach-O
 * binary using `lipo -create` and immediately verify all slices.
 */
export function createUniversalBinary(
  inputs,
  outputPath,
  { exec = run, arches = UNIVERSAL_MACOS_ARCHES } = {},
) {
  if (!Array.isArray(inputs) || inputs.length < 2) {
    throw new Error(
      "createUniversalBinary requires at least two thin Mach-O inputs",
    );
  }
  for (const input of inputs) {
    if (!existsSync(input) || !isMachOFile(input)) {
      throw new Error(`Invalid Mach-O slice input: ${String(input)}`);
    }
  }
  mkdirSync(resolve(outputPath, ".."), { recursive: true });
  exec("lipo", ["-create", ...inputs, "-output", outputPath]);
  verifyUniversalBinary(outputPath, { exec, arches });
  return outputPath;
}

/**
 * Bundle Universal `yuki-server` and optional sibling Universal dylibs
 * (`libsqlite3.dylib`, `libcrypto.3.dylib`, `libssl.3.dylib`)
 * into `Contents/Resources/host/bin/`. Keeps the existing Node 24 rollback runtime
 * untouched (`YUKI_HOST_BACKEND=node`).
 */
export function embedBloodBinaries({
  resources,
  bloodServer,
  bloodSqlite,
  bloodCrypto,
  bloodSsl,
  verifyUniversal = true,
  exec = run,
}) {
  if (!bloodServer && !bloodSqlite && !bloodCrypto && !bloodSsl) {
    return {
      bundled: false,
      bloodServer: null,
      bloodSqlite: null,
      bloodCrypto: null,
      bloodSsl: null,
    };
  }
  if (!bloodServer) {
    throw new Error(
      "Cannot bundle Blood sibling dylibs (libsqlite3/libcrypto/libssl) without yuki-server",
    );
  }
  if (!existsSync(bloodServer) || !isMachOFile(bloodServer)) {
    throw new Error(
      `Blood server binary is missing or not a Mach-O file: ${bloodServer}`,
    );
  }
  if ((bloodCrypto && !bloodSsl) || (!bloodCrypto && bloodSsl)) {
    throw new Error(
      "OpenSSL 3 sibling dylibs must be bundled together (both libcrypto.3.dylib and libssl.3.dylib)",
    );
  }
  const optionalLibs = [
    ["libsqlite3.dylib", bloodSqlite],
    ["libcrypto.3.dylib", bloodCrypto],
    ["libssl.3.dylib", bloodSsl],
  ];
  for (const [label, src] of optionalLibs) {
    if (src && (!existsSync(src) || !isMachOFile(src))) {
      throw new Error(`Blood ${label} is missing or not a Mach-O file: ${src}`);
    }
  }
  if (verifyUniversal) {
    verifyUniversalBinary(bloodServer, { exec });
    for (const [, src] of optionalLibs) {
      if (src) {
        verifyUniversalBinary(src, { exec });
      }
    }
  }
  const layout = hostLayout(resources);
  mkdirSync(layout.bin, { recursive: true });
  copyFileSync(bloodServer, layout.bloodServer);
  chmodSync(layout.bloodServer, 0o755);
  let bundledSqlite = null;
  if (bloodSqlite) {
    copyFileSync(bloodSqlite, layout.bloodSqlite);
    chmodSync(layout.bloodSqlite, 0o755);
    bundledSqlite = layout.bloodSqlite;
  }
  let bundledCrypto = null;
  if (bloodCrypto) {
    copyFileSync(bloodCrypto, layout.bloodCrypto);
    chmodSync(layout.bloodCrypto, 0o755);
    bundledCrypto = layout.bloodCrypto;
  }
  let bundledSsl = null;
  if (bloodSsl) {
    copyFileSync(bloodSsl, layout.bloodSsl);
    chmodSync(layout.bloodSsl, 0o755);
    bundledSsl = layout.bloodSsl;
  }
  return {
    bundled: true,
    bloodServer: layout.bloodServer,
    bloodSqlite: bundledSqlite,
    bloodCrypto: bundledCrypto,
    bloodSsl: bundledSsl,
  };
}

/**
 * Validate `Contents/Resources/host/bin/{yuki-server,libsqlite3.dylib,libcrypto.3.dylib,libssl.3.dylib}`
 * when bundled (or fail closed if `requireBlood` is set and missing).
 */
export function assertEmbeddedBloodBinaries(
  bundle,
  { requireBlood = false, verifyUniversal = false, exec = run } = {},
) {
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  const hasServer = existsSync(layout.bloodServer);
  const hasSqlite = existsSync(layout.bloodSqlite);
  const hasCrypto = existsSync(layout.bloodCrypto);
  const hasSsl = existsSync(layout.bloodSsl);
  if (!hasServer && !hasSqlite && !hasCrypto && !hasSsl) {
    if (requireBlood) {
      throw new Error(`Packaged host is missing ${layout.bloodServer}`);
    }
    return {
      bundled: false,
      bloodServer: null,
      bloodSqlite: null,
      bloodCrypto: null,
      bloodSsl: null,
    };
  }
  if (!hasServer) {
    let orphan = layout.bloodSsl;
    if (hasSqlite) {
      orphan = layout.bloodSqlite;
    } else if (hasCrypto) {
      orphan = layout.bloodCrypto;
    }
    throw new Error(
      `Packaged host has ${orphan} without ${layout.bloodServer}`,
    );
  }
  if (hasCrypto !== hasSsl) {
    throw new Error(
      `Packaged host must bundle both ${layout.bloodCrypto} and ${layout.bloodSsl} together`,
    );
  }
  if (!isMachOFile(layout.bloodServer)) {
    throw new Error(
      `Packaged yuki-server is not a valid Mach-O binary: ${layout.bloodServer}`,
    );
  }
  accessSync(layout.bloodServer, constants.X_OK);
  for (const [present, label, filePath] of [
    [hasSqlite, "libsqlite3.dylib", layout.bloodSqlite],
    [hasCrypto, "libcrypto.3.dylib", layout.bloodCrypto],
    [hasSsl, "libssl.3.dylib", layout.bloodSsl],
  ]) {
    if (present && !isMachOFile(filePath)) {
      throw new Error(
        `Packaged ${label} is not a valid Mach-O binary: ${filePath}`,
      );
    }
  }
  if (verifyUniversal) {
    verifyUniversalBinary(layout.bloodServer, { exec });
    for (const [present, , filePath] of [
      [hasSqlite, "libsqlite3.dylib", layout.bloodSqlite],
      [hasCrypto, "libcrypto.3.dylib", layout.bloodCrypto],
      [hasSsl, "libssl.3.dylib", layout.bloodSsl],
    ]) {
      if (present) {
        verifyUniversalBinary(filePath, { exec });
      }
    }
  }
  return {
    bundled: true,
    bloodServer: layout.bloodServer,
    bloodSqlite: hasSqlite ? layout.bloodSqlite : null,
    bloodCrypto: hasCrypto ? layout.bloodCrypto : null,
    bloodSsl: hasSsl ? layout.bloodSsl : null,
  };
}

/**
 * Copy relocated server runtime assets (`native/server/assets/`) into
 * `Contents/Resources/host/assets/` so packaged Blood builds carry offline
 * artifact libraries, HTML templates, and bundled model prices without
 * depending on legacy `apps/host/src/` paths.
 */
export function embedServerAssets(root, dest) {
  const srcRoot = join(root, "native", "server", "assets");
  const libsSrc = join(srcRoot, SERVER_ASSET_PATHS.artifactsLibs);
  const templatesSrc = join(srcRoot, SERVER_ASSET_PATHS.artifactsTemplates);
  const pricesSrc = join(srcRoot, SERVER_ASSET_PATHS.bundledPrices);
  for (const path of [libsSrc, templatesSrc, pricesSrc]) {
    if (!existsSync(path)) {
      throw new Error(`Missing server runtime asset source: ${path}`);
    }
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(libsSrc, join(dest, SERVER_ASSET_PATHS.artifactsLibs), {
    recursive: true,
  });
  cpSync(templatesSrc, join(dest, SERVER_ASSET_PATHS.artifactsTemplates), {
    recursive: true,
  });
  copyFileSync(pricesSrc, join(dest, SERVER_ASSET_PATHS.bundledPrices));
  return dest;
}

/**
 * Verify `Contents/Resources/host/assets/` carries non-empty artifact libs,
 * all 8 HTML artifact templates, and `bundled-prices.json.gz`.
 */
export function assertEmbeddedAssets(hostDir) {
  const assetsDir = join(hostDir, "assets");
  const libsDir = join(assetsDir, SERVER_ASSET_PATHS.artifactsLibs);
  const templatesDir = join(assetsDir, SERVER_ASSET_PATHS.artifactsTemplates);
  const pricesPath = join(assetsDir, SERVER_ASSET_PATHS.bundledPrices);
  if (!existsSync(libsDir) || !statSync(libsDir).isDirectory()) {
    throw new Error(`Packaged host is missing ${libsDir}`);
  }
  if (readdirSync(libsDir).length === 0) {
    throw new Error(
      `Packaged host artifact libs directory is empty: ${libsDir}`,
    );
  }
  if (!existsSync(templatesDir) || !statSync(templatesDir).isDirectory()) {
    throw new Error(`Packaged host is missing ${templatesDir}`);
  }
  for (const template of REQUIRED_ARTIFACT_TEMPLATES) {
    const file = join(templatesDir, template);
    if (
      !existsSync(file) ||
      !statSync(file).isFile() ||
      statSync(file).size === 0
    ) {
      throw new Error(`Packaged host is missing artifact template ${file}`);
    }
  }
  if (
    !existsSync(pricesPath) ||
    !statSync(pricesPath).isFile() ||
    statSync(pricesPath).size === 0
  ) {
    throw new Error(`Packaged host is missing ${pricesPath}`);
  }
  return assetsDir;
}

export async function embedDesktopHost({
  root,
  bundle,
  cacheDir,
  bloodServer,
  bloodSqlite,
  bloodCrypto,
  bloodSsl,
  remoteBinsDir,
  adaptersDir,
  verifyUniversal = true,
  exec = run,
}) {
  const resources = join(bundle, "Contents", "Resources");
  const layout = hostLayout(resources);
  mkdirSync(join(resources, "nsh"), { recursive: true });
  mkdirSync(layout.host, { recursive: true });
  const cache = cacheDir ?? join(tmpdir(), "yuki-node-runtime");
  for (const arch of ["arm64", "x64"]) {
    const { archive, pin } = await fetchDarwinNode(cache, arch);
    const unpacked = unpackNode(
      archive,
      pin,
      join(layout.host, `unpack-${arch}`),
    );
    const dest = join(layout.host, "node", arch);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(join(layout.host, "node"), { recursive: true });
    run("cp", ["-R", unpacked, dest]);
    rmSync(join(layout.host, `unpack-${arch}`), {
      recursive: true,
      force: true,
    });
    chmodSync(layout.node(arch), 0o755);
  }
  deployHost(root, layout.runtime);
  embedServerAssets(root, layout.assets);
  const resolvedRemoteBinsDir =
    remoteBinsDir ??
    (existsSync(join(root, "dist", "remote-bins"))
      ? join(root, "dist", "remote-bins")
      : undefined);
  if (resolvedRemoteBinsDir !== undefined) {
    embedRemoteBloodBinaries({
      sourceRemoteBinsDir: resolvedRemoteBinsDir,
      stagedHostDir: layout.host,
      root,
    });
  }
  const resolvedAdaptersDir =
    adaptersDir ??
    (existsSync(join(root, "dist", "adapters"))
      ? join(root, "dist", "adapters")
      : undefined);
  if (resolvedAdaptersDir !== undefined) {
    embedAdapters({
      sourceAdaptersDir: resolvedAdaptersDir,
      stagedHostDir: layout.host,
    });
  }
  embedBloodBinaries({
    resources,
    bloodServer,
    bloodSqlite,
    bloodCrypto,
    bloodSsl,
    verifyUniversal,
    exec,
  });
  writeFileSync(layout.launcher, launcherScript());
  chmodSync(layout.launcher, 0o755);
  return layout;
}

export function assertEmbedded(bundle, options = {}) {
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  for (const path of [
    layout.launcher,
    layout.node("arm64"),
    layout.node("x64"),
    join(layout.runtime, "supervisor.mjs"),
    join(layout.runtime, "desktop-launch.mjs"),
    join(layout.runtime, "browser-agent.mjs"),
  ]) {
    if (!existsSync(path)) {
      throw new Error(`Packaged host is missing ${path}`);
    }
  }
  assertUniversalRuntime(layout.runtime);
  assertEmbeddedAssets(layout.host);
  assertEmbeddedAdapters(layout.host, options);
  assertEmbeddedRemoteBins(layout.host, options);
  assertEmbeddedBloodBinaries(bundle, options);
  return layout;
}
