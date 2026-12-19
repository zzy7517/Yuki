#!/usr/bin/env node
/**
 * The pinned nsh CLI, for `apps/client`:  node scripts/nsh.mjs <what nsh takes>
 *
 * nsh's Linux binary needs glibc 2.35. Where the system's is older (this project began on a
 * Rocky Linux 9 machine, with 2.34), the pinned binary runs in a container instead: the same
 * paths, the same user, only the C library newer. Where a native nsh runs (macOS, Windows, a
 * newer Linux), that one is used: the one `NSH=` names, the pinned one under `.tools/`, or one
 * on the PATH. The pinned one is fetched from nsh's release into `.tools/` when it is not there,
 * on a platform whose archive has a checksum here; elsewhere nsh is installed by hand.
 *
 * Before a command that opens the app, what the app imports and git does not keep is written
 * (`./client-assets.mjs`). A dev server's port is published on the host's loopback only.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

/** The nsh the client is built and tested with. */
const VERSION = "0.9.0";
/**
 * The release archives of that version, where the checksum of one is known (it is the digest
 * the release publishes for the archive): it is what a new checkout is fetched, and what it is
 * checked against before anything is run from it. Each holds the same `nsh/` directory, with
 * `bin/nsh` and the runtime of its platform beside it. The macOS ones are fetched, checked and
 * unpacked as the Linux one is; a build with them has not been run from here.
 */
const RELEASES = {
  "darwin-arm64": {
    archive: "nsh-macos-arm64.tar.gz",
    sha256: "eed54ce5bdcafee33fcc99d63203b5bfcae478cb805c72df35c8b65aa27a9913",
  },
  "darwin-x64": {
    archive: "nsh-macos-x86_64.tar.gz",
    sha256: "e27d99b9fc0570549ad4589099aa2162baebabd48396e5487ceb6a462c3ee061",
  },
  "linux-x64": {
    archive: "nsh-linux-x86_64.tar.gz",
    sha256: "d6fd87bed647299bafbe81da9b1f5d65a035e4c8af420a237c285cbd632cd200",
  },
};
/** A base image whose glibc loads that binary; nothing else of it is used. */
const IMAGE = process.env.YUKI_NSH_IMAGE ?? "debian:trixie-slim";
/**
 * The commands that open the app; the rest (`--help`, `keygen`, `upgrade`, which replaces nsh
 * itself since 0.9 — `update` only moves the app's nshm now) need nothing written.
 */
const APP_COMMANDS = new Set([
  "run",
  "dev",
  "build",
  "test",
  "check",
  "package",
  "publish",
  "add",
  "remove",
  "update-manifest",
]);

const root = resolve(import.meta.dirname, "..");
const app = join(root, "apps", "client");
const args = process.argv.slice(2);
const home = join(root, ".tools", "nsh-home");
const pinned = join(
  root,
  ".tools",
  `nsh-v${VERSION}`,
  "nsh",
  "bin",
  process.platform === "win32" ? "nsh.exe" : "nsh",
);

function runs(binary) {
  if (!binary) {
    return false;
  }
  try {
    accessSync(binary, constants.X_OK);
  } catch {
    return false;
  }
  return spawnSync(binary, ["--version"], { stdio: "ignore" }).status === 0;
}

/** Whether `archive` is the one `release` published: its digest is the checksum pinned here. */
function isPinnedArchive(archive, release) {
  const sum = createHash("sha256").update(readFileSync(archive)).digest("hex");
  return sum === release.sha256;
}

/**
 * The pinned nsh under `.tools/`, fetched from its release when it is not there. Nothing is done
 * on a platform whose archive has no checksum here: there nsh is installed by hand.
 *
 * The archive is kept from one run to the next under one name for every version. One that is
 * not this version's is dropped and the right one fetched in its place: it is what an older
 * `VERSION` fetched, and saying so would only be the first command after an upgrade failing.
 * What is fetched is checked before anything is run from it, and is not kept if it differs.
 */
function ensurePinned() {
  if (existsSync(pinned)) {
    return;
  }
  const release = RELEASES[`${process.platform}-${process.arch}`];
  if (release === undefined) {
    return;
  }
  const tools = join(root, ".tools");
  const archive = join(tools, release.archive);
  mkdirSync(tools, { recursive: true });
  if (existsSync(archive) && !isPinnedArchive(archive, release)) {
    rmSync(archive, { force: true });
  }
  if (!existsSync(archive)) {
    console.error(`Fetching nsh ${VERSION} (${release.archive})…`);
    const curl = spawnSync(
      "curl",
      [
        "-fsSL",
        "--retry",
        "3",
        "-o",
        archive,
        `https://github.com/longbridge/nsh/releases/download/v${VERSION}/${release.archive}`,
      ],
      { stdio: "inherit" },
    );
    if (curl.error !== undefined || curl.status !== 0) {
      rmSync(archive, { force: true });
      throw new Error(
        `nsh ${VERSION} could not be fetched: install nsh ${VERSION} by hand and set NSH=<path to the nsh binary>.`,
      );
    }
  }
  // Before anything is run from it: the archive is the one that was pinned, or it is not kept.
  if (!isPinnedArchive(archive, release)) {
    rmSync(archive, { force: true });
    throw new Error(
      `${release.archive} is not nsh ${VERSION}'s release archive (its checksum differs): it was removed. Fetch it again.`,
    );
  }
  const into = join(tools, `nsh-v${VERSION}`);
  mkdirSync(into, { recursive: true });
  const tar = spawnSync("tar", ["-xzf", archive, "-C", into], {
    stdio: "inherit",
  });
  if (tar.error !== undefined || tar.status !== 0) {
    throw new Error(
      `nsh ${VERSION}: the release archive could not be unpacked.`,
    );
  }
}

function onPath(name) {
  for (const dir of (process.env.PATH ?? "").split(
    process.platform === "win32" ? ";" : ":",
  )) {
    if (!dir) {
      continue;
    }
    const candidate = join(dir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** `--port N` or `--port=N` among the arguments. */
function portOf(argv) {
  const at = argv.findIndex(
    (arg) => arg === "--port" || arg.startsWith("--port="),
  );
  if (at === -1) {
    return undefined;
  }
  const value = argv[at].startsWith("--port=")
    ? argv[at].slice("--port=".length)
    : argv[at + 1];
  return /^\d+$/.test(value ?? "") ? value : undefined;
}

function forwardSignals(child) {
  const stop = (signal) => () => child.kill(signal);
  const listeners = [];
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const listener = stop(signal);
    process.once(signal, listener);
    listeners.push([signal, listener]);
  }
  child.once("exit", () => {
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
  });
}

function run(command, argv) {
  const child = spawn(command, argv, { cwd: app, stdio: "inherit" });
  forwardSignals(child);
  child.once("error", (error) => {
    // Named for what was missing: the program, or the directory it was to run in.
    const missing = existsSync(app) ? command : app;
    console.error(`nsh: ${missing} was not found (${error.message})`);
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
}

async function main() {
  const argv = args.length > 0 ? args : ["--help"];
  if (APP_COMMANDS.has(args[0])) {
    if (!existsSync(join(app, "node_modules"))) {
      throw new Error(
        "apps/client has no node_modules: run `pnpm install` first.",
      );
    }
    const { writeAssets } = await import("./client-assets.mjs");
    await writeAssets(root);
  }

  if (process.env.NSH === undefined) {
    ensurePinned();
  }
  const native = [process.env.NSH, pinned, onPath("nsh")].find(runs);
  if (native) {
    run(native, argv);
    return;
  }

  if (
    !onPath("docker") ||
    spawnSync("docker", ["--version"], { stdio: "ignore" }).status !== 0
  ) {
    throw new Error(
      `No nsh runs here: the pinned nsh ${VERSION} needs glibc 2.35 and there is no docker.\n` +
        "Install nsh on a machine that can run it and set NSH=<path to the nsh binary>.",
    );
  }
  mkdirSync(home, { recursive: true });
  const port = portOf(args);
  const docker = [
    "run",
    "--rm",
    "--init",
    `--user=${process.getuid()}:${process.getgid()}`,
    "--env=HOME=/home/nsh",
    `--volume=${root}:${root}`,
    `--volume=${home}:/home/nsh`,
    ...(port ? [`--publish=127.0.0.1:${port}:${port}`] : []),
    `--workdir=${app}`,
    IMAGE,
    pinned,
    ...argv,
  ];
  run("docker", docker);
}

main().catch((error) => {
  console.error(`nsh: ${error.message}`);
  process.exit(1);
});
