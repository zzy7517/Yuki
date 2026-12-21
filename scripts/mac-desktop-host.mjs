#!/usr/bin/env node
/**
 * The Node 24 runtime and Yuki host a packaged Mac app carries, so opening the
 * app can start a local host without pnpm or a separate install.
 *
 * Layout inside Yuki.app/Contents/Resources:
 *   nsh/yuki-bootstrap     launcher the client starts
 *   host/node/<arch>/      official Node 24.22.3 for that Mac architecture
 *   host/runtime/          deployed @yuki/host tree, run by that Node
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const NODE_VERSION = "24.22.3";
export const NODE_DIST = `https://nodejs.org/dist/v${NODE_VERSION}`;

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

export function hostLayout(resources) {
  return {
    launcher: join(resources, "nsh", "yuki-bootstrap"),
    host: join(resources, "host"),
    runtime: join(resources, "host", "runtime"),
    node: (arch) => join(resources, "host", "node", arch, "bin", "node"),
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
  if (!pin) throw new Error(`No Darwin Node pin for ${arch}`);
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

export function deployHost(root, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run("pnpm", ["--filter", "@yuki/host", "deploy", "--prod", dest], root);
  copyFileSync(
    join(root, "apps/host/desktop-launch.mjs"),
    join(dest, "desktop-launch.mjs"),
  );
  chmodSync(join(dest, "desktop-launch.mjs"), 0o755);
  if (!existsSync(join(dest, "supervisor.mjs"))) {
    throw new Error("Deployed host is missing supervisor.mjs");
  }
}

export async function embedDesktopHost({ root, bundle, cacheDir }) {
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
  writeFileSync(layout.launcher, launcherScript());
  chmodSync(layout.launcher, 0o755);
  return layout;
}

export function assertEmbedded(bundle) {
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  for (const path of [
    layout.launcher,
    layout.node("arm64"),
    layout.node("x64"),
    join(layout.runtime, "supervisor.mjs"),
    join(layout.runtime, "desktop-launch.mjs"),
  ]) {
    if (!existsSync(path)) throw new Error(`Packaged host is missing ${path}`);
  }
  return layout;
}
