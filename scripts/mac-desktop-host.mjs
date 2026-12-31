#!/usr/bin/env node
/**
 * The Node 24 runtime and Yuki host a packaged Mac app carries, so opening the
 * app can start a local host without pnpm or a separate install.
 *
 * Layout inside Yuki.app/Contents/Resources:
 *   nsh/yuki-bootstrap         launcher the client starts
 *   host/bin/yuki-server       optional Universal (arm64 + x86_64) Blood server
 *   host/bin/libsqlite3.dylib  optional Universal SQLite >= 3.51.3 beside yuki-server
 *   host/assets/               relocated Blood runtime assets (`native/server/assets/`)
 *   host/node/<arch>/          official Node 24.22.3 for that Mac architecture
 *   host/runtime/              deployed @yuki/host tree + @yuki/browser-engine companion
 *   host/apps/remote/dist/     prebuilt @yuki/remote bundle for SSH deploys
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
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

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

export const REMOTE_BUNDLE_FILES = {
  meta: "yuki-remote.meta.json",
  program: "yuki-remote.cjs",
  relay: "yuki-remote-relay.cjs",
};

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
    assets: join(host, "assets"),
    runtime: join(host, "runtime"),
    remoteDist: join(host, "apps", "remote", "dist"),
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

/** Load all startup imports with the bundled Node, before opening any ports. */
export function checkHostEntry(node, runtime, home) {
  return execFileSync(node, ["--import", "tsx", "src/main.ts", "--version"], {
    cwd: runtime,
    env: { HOME: home, PATH: "/usr/bin:/bin", YUKI_PACKAGED: "1" },
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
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

/**
 * Build fresh `@yuki/remote` SSH deployment artifacts directly into the
 * packaged `host/apps/remote/dist` directory without modifying the checkout.
 */
export function buildEmbeddedRemote(root, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run(
    process.execPath,
    [
      join(root, "scripts", "remote.mjs"),
      "build",
      "--out",
      dest,
      "--as",
      "apps/remote/dist",
    ],
    root,
  );
}

/**
 * Verify that `host/apps/remote/dist` contains a complete, hash-verified
 * `@yuki/remote` bundle that `bundleOf` can read directly on a read-only app.
 */
export function assertEmbeddedRemote(hostDir) {
  const remoteDist = join(hostDir, "apps", "remote", "dist");
  const metaPath = join(remoteDist, REMOTE_BUNDLE_FILES.meta);
  if (!existsSync(metaPath)) {
    throw new Error(`Packaged host is missing ${metaPath}`);
  }
  let meta;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Packaged remote metadata ${metaPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const checks = [
    {
      label: "program",
      file: meta?.file,
      expectedSha256: meta?.sha256,
      expectedPath: resolve(remoteDist, REMOTE_BUNDLE_FILES.program),
    },
    {
      label: "relay",
      file: meta?.relay?.file,
      expectedSha256: meta?.relay?.sha256,
      expectedPath: resolve(remoteDist, REMOTE_BUNDLE_FILES.relay),
    },
  ];
  for (const { label, file, expectedSha256, expectedPath } of checks) {
    if (typeof file !== "string" || file.length === 0 || isAbsolute(file)) {
      throw new Error(
        `Packaged remote metadata has invalid ${label} path: ${String(file)}`,
      );
    }
    const resolvedFile = resolve(hostDir, file);
    if (resolvedFile !== expectedPath) {
      throw new Error(
        `Packaged remote metadata ${label} path ${file} resolves to ${resolvedFile}, expected ${expectedPath}`,
      );
    }
    if (
      typeof expectedSha256 !== "string" ||
      !SHA256_HEX.test(expectedSha256)
    ) {
      throw new Error(
        `Packaged remote metadata has invalid ${label} sha256: ${String(expectedSha256)}`,
      );
    }
    if (!existsSync(resolvedFile) || !statSync(resolvedFile).isFile()) {
      throw new Error(`Packaged host is missing ${resolvedFile}`);
    }
    if (statSync(resolvedFile).size === 0) {
      throw new Error(`Packaged remote ${label} is empty: ${resolvedFile}`);
    }
    const actualSha256 = sha256(resolvedFile);
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Packaged remote ${label} checksum ${actualSha256} does not match metadata ${expectedSha256}`,
      );
    }
  }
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
 * Bundle Universal `yuki-server` and optional sibling Universal `libsqlite3.dylib`
 * into `Contents/Resources/host/bin/`. Keeps the existing Node 24 rollback runtime
 * untouched (`YUKI_HOST_BACKEND=node`).
 */
export function embedBloodBinaries({
  resources,
  bloodServer,
  bloodSqlite,
  verifyUniversal = true,
  exec = run,
}) {
  if (!bloodServer && !bloodSqlite) {
    return { bundled: false, bloodServer: null, bloodSqlite: null };
  }
  if (!bloodServer) {
    throw new Error("Cannot bundle libsqlite3.dylib without yuki-server");
  }
  if (!existsSync(bloodServer) || !isMachOFile(bloodServer)) {
    throw new Error(
      `Blood server binary is missing or not a Mach-O file: ${bloodServer}`,
    );
  }
  if (bloodSqlite && (!existsSync(bloodSqlite) || !isMachOFile(bloodSqlite))) {
    throw new Error(
      `Blood libsqlite3.dylib is missing or not a Mach-O file: ${bloodSqlite}`,
    );
  }
  if (verifyUniversal) {
    verifyUniversalBinary(bloodServer, { exec });
    if (bloodSqlite) {
      verifyUniversalBinary(bloodSqlite, { exec });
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
  return {
    bundled: true,
    bloodServer: layout.bloodServer,
    bloodSqlite: bundledSqlite,
  };
}

/**
 * Validate `Contents/Resources/host/bin/{yuki-server,libsqlite3.dylib}` when
 * bundled (or fail closed if `requireBlood` is set and missing).
 */
export function assertEmbeddedBloodBinaries(
  bundle,
  { requireBlood = false, verifyUniversal = false, exec = run } = {},
) {
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  const hasServer = existsSync(layout.bloodServer);
  const hasSqlite = existsSync(layout.bloodSqlite);
  if (!hasServer && !hasSqlite) {
    if (requireBlood) {
      throw new Error(`Packaged host is missing ${layout.bloodServer}`);
    }
    return { bundled: false, bloodServer: null, bloodSqlite: null };
  }
  if (hasSqlite && !hasServer) {
    throw new Error(
      `Packaged host has ${layout.bloodSqlite} without ${layout.bloodServer}`,
    );
  }
  if (!isMachOFile(layout.bloodServer)) {
    throw new Error(
      `Packaged yuki-server is not a valid Mach-O binary: ${layout.bloodServer}`,
    );
  }
  accessSync(layout.bloodServer, constants.X_OK);
  if (hasSqlite && !isMachOFile(layout.bloodSqlite)) {
    throw new Error(
      `Packaged libsqlite3.dylib is not a valid Mach-O binary: ${layout.bloodSqlite}`,
    );
  }
  if (verifyUniversal) {
    verifyUniversalBinary(layout.bloodServer, { exec });
    if (hasSqlite) {
      verifyUniversalBinary(layout.bloodSqlite, { exec });
    }
  }
  return {
    bundled: true,
    bloodServer: layout.bloodServer,
    bloodSqlite: hasSqlite ? layout.bloodSqlite : null,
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
  buildEmbeddedRemote(root, layout.remoteDist);
  embedBloodBinaries({
    resources,
    bloodServer,
    bloodSqlite,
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
  assertEmbeddedRemote(layout.host);
  assertEmbeddedBloodBinaries(bundle, options);
  return layout;
}
