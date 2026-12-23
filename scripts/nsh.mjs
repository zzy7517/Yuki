#!/usr/bin/env node
/**
 * The pinned nsh CLI, for `apps/client`:  node scripts/nsh.mjs <what nsh takes>
 *
 * nsh's Linux binary needs glibc 2.35. Where the system's is older (this project began on a
 * Rocky Linux 9 machine, with 2.34), the pinned binary runs in a container instead: the same
 * paths, the same user, only the C library newer. Where a native nsh runs (macOS, Windows, a
 * newer Linux), that one is used: the one `NSH=` names, the pinned one in the shared cache
 * (`YUKI_NSH_CACHE_DIR` or the user cache directory), a legacy `.tools/` copy, or one on the PATH.
 * The pinned one is fetched from nsh's release into the shared cache when it is not there, on a
 * platform whose archive has a checksum here; elsewhere nsh is installed by hand. Keeping the
 * unpacked toolchain in one shared cache (and removing the downloaded tarball afterwards) avoids
 * duplicating hundreds of megabytes across every git worktree.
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
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** The nsh the client is built and tested with. */
export const VERSION = "0.10.1";
/**
 * The release archives of that version, where the checksum of one is known (it is the digest
 * the release publishes for the archive): it is what a new checkout is fetched, and what it is
 * checked against before anything is run from it. Each holds the same `nsh/` directory, with
 * `bin/nsh` and the runtime of its platform beside it. The macOS ones are fetched, checked and
 * unpacked as the Linux one is; a build with them has not been run from here.
 */
export const RELEASES = {
  "darwin-arm64": {
    archive: "nsh-macos-arm64.tar.gz",
    sha256: "cc5d47a2b914517ccf87d1077562daf8c4f1849ae2bd5a885290642f1aa50678",
  },
  "darwin-x64": {
    archive: "nsh-macos-x86_64.tar.gz",
    sha256: "c30785be36c32b79ab788fd0aa60a2b316a4bb188a43daf3311490b36f7835e3",
  },
  "linux-x64": {
    archive: "nsh-linux-x86_64.tar.gz",
    sha256: "2db39dbf996459f477d34d7ab95e730ec4af1902965fd0b6cb9ea34bc1a18ed6",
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

/**
 * Shared cache directory for the pinned nsh toolchain so parallel git worktrees reuse one unpacked
 * copy instead of downloading ~350 MB into each worktree's `.tools/`.
 */
export function resolveToolsDir({
  root,
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
}) {
  const override = env.YUKI_NSH_CACHE_DIR?.trim();
  if (override) return resolve(override);
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return join(localAppData, "yuki-nsh");
    if (homeDir) return join(homeDir, "AppData", "Local", "yuki-nsh");
    return join(root, ".tools");
  }
  if (platform === "darwin") {
    return homeDir
      ? join(homeDir, "Library", "Caches", "yuki-nsh")
      : join(root, ".tools");
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  if (xdgCache) return join(xdgCache, "yuki-nsh");
  return homeDir ? join(homeDir, ".cache", "yuki-nsh") : join(root, ".tools");
}

/** Path to the pinned nsh executable inside `toolsDir`. */
export function pinnedBinaryPath(
  toolsDir,
  version = VERSION,
  platform = process.platform,
) {
  return join(
    toolsDir,
    `nsh-v${version}`,
    "nsh",
    "bin",
    platform === "win32" ? "nsh.exe" : "nsh",
  );
}

/** Whether `child` lies inside (or equals) `parent`. */
function isInsideDir(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const root = resolve(import.meta.dirname, "..");
const app = join(root, "apps", "client");
const args = process.argv.slice(2);
const sharedTools = resolveToolsDir({ root });
const sharedPinned = pinnedBinaryPath(sharedTools);
const legacyPinned = pinnedBinaryPath(join(root, ".tools"));

function runs(binary) {
  if (!binary) return false;
  try {
    accessSync(binary, constants.X_OK);
  } catch {
    return false;
  }
  return spawnSync(binary, ["--version"], { stdio: "ignore" }).status === 0;
}

/** Whether `archive` is the one `release` published: its digest is the checksum pinned here. */
export function isPinnedArchive(archive, release) {
  const sum = createHash("sha256").update(readFileSync(archive)).digest("hex");
  return sum === release.sha256;
}

/**
 * Verify `archivePath` against `release.sha256`, unpack into a staging directory under `toolsDir`,
 * atomically rename into `nsh-v<version>`, and remove any staging artifacts (plus `archivePath`
 * when `removeArchive` is true). Safe when multiple worktrees install concurrently.
 */
export function installArchiveToCache({
  toolsDir,
  archivePath,
  release,
  version = VERSION,
  platform = process.platform,
  removeArchive = true,
}) {
  const targetDir = join(toolsDir, `nsh-v${version}`);
  const targetBin = pinnedBinaryPath(toolsDir, version, platform);
  const stageDir = join(
    toolsDir,
    `.nsh-v${version}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    if (!isPinnedArchive(archivePath, release)) {
      throw new Error(
        `${release.archive} is not nsh ${version}'s release archive (its checksum differs): it was removed. Fetch it again.`,
      );
    }
    mkdirSync(stageDir, { recursive: true });
    const tar = spawnSync("tar", ["-xzf", archivePath, "-C", stageDir], {
      stdio: "inherit",
    });
    if (tar.error !== undefined || tar.status !== 0) {
      throw new Error(
        `nsh ${version}: the release archive could not be unpacked.`,
      );
    }
    try {
      renameSync(stageDir, targetDir);
    } catch (error) {
      if (!existsSync(targetBin)) throw error;
    }
    return targetBin;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    if (removeArchive) rmSync(archivePath, { force: true });
  }
}

/**
 * The pinned nsh in the shared cache, fetched from its release when neither the shared cache nor
 * a legacy `.tools/` copy exists. Nothing is done on a platform whose archive has no checksum
 * here: there nsh is installed by hand.
 *
 * Downloads go to a unique temporary file, are verified against the pinned SHA-256 digest, are
 * unpacked via an atomic staging rename (safe for parallel worktrees), and the temporary tarball
 * is deleted afterwards so ~117 MB is not left sitting on disk.
 */
function ensurePinned() {
  if (existsSync(sharedPinned) || existsSync(legacyPinned)) return;
  const release = RELEASES[`${process.platform}-${process.arch}`];
  if (release === undefined) return;
  mkdirSync(sharedTools, { recursive: true });
  const tempArchive = join(
    sharedTools,
    `.${release.archive}.${process.pid}.${Date.now()}.tmp`,
  );
  console.error(`Fetching nsh ${VERSION} (${release.archive})…`);
  const curl = spawnSync(
    "curl",
    [
      "-fsSL",
      "--retry",
      "3",
      "-o",
      tempArchive,
      `https://github.com/longbridge/nsh/releases/download/v${VERSION}/${release.archive}`,
    ],
    { stdio: "inherit" },
  );
  if (curl.error !== undefined || curl.status !== 0) {
    rmSync(tempArchive, { force: true });
    throw new Error(
      `nsh ${VERSION} could not be fetched: install nsh ${VERSION} by hand and set NSH=<path to the nsh binary>.`,
    );
  }
  installArchiveToCache({
    toolsDir: sharedTools,
    archivePath: tempArchive,
    release,
    version: VERSION,
    removeArchive: true,
  });
}

function onPath(name) {
  for (const dir of (process.env.PATH ?? "").split(
    process.platform === "win32" ? ";" : ":",
  )) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Options of `nsh test` that consume a separate following value when not written `--flag=value`.
 * Taken from `nsh test --help` in nsh 0.10.1 (`--attach` uses `require_equals = true`).
 */
const TEST_VALUE_FLAGS = new Set([
  "--filter",
  "--junit",
  "-j",
  "--jobs",
  "--target",
  "--browser",
  "--web-host",
  "--device",
  "--sign",
  "--profile",
  "--display",
]);

/**
 * Keep `nsh test --target macos|windows|gpui` off the user's desktop by default (`--headless`),
 * unless the caller already asked for a visible window (`--foreground`, `--display`, `--attach`)
 * or `--help`. Linux `--headless` spawns `Xvfb`, so Linux stays untouched unless requested.
 */
export function nshArgsFor(argv, platform = process.platform) {
  if (argv[0] !== "test") {
    return [...argv];
  }
  let end = argv.length;
  let target = "";
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      end = i;
      break;
    }
    if (
      arg === "-h" ||
      arg === "--help" ||
      arg === "--headless" ||
      arg === "--foreground" ||
      arg === "--attach" ||
      arg?.startsWith("--attach=") ||
      arg === "--display" ||
      arg?.startsWith("--display=")
    ) {
      return [...argv];
    }
    if (arg === "--target") {
      target = argv[i + 1] ?? "";
      i += 1;
      continue;
    }
    if (arg?.startsWith("--target=")) {
      target = arg.slice("--target=".length);
      continue;
    }
    if (arg !== undefined && TEST_VALUE_FLAGS.has(arg)) {
      i += 1;
    }
  }
  const hostHeadless =
    target === "macos" ||
    target === "windows" ||
    (target === "gpui" && platform !== "linux");
  if (!hostHeadless) {
    return [...argv];
  }
  return [...argv.slice(0, end), "--headless", ...argv.slice(end)];
}

/** `--port N` or `--port=N` among the arguments. */
function portOf(argv) {
  const at = argv.findIndex(
    (arg) => arg === "--port" || arg.startsWith("--port="),
  );
  if (at === -1) return undefined;
  const value = argv[at].startsWith("--port=")
    ? argv[at].slice("--port=".length)
    : argv[at + 1];
  return /^\d+$/.test(value ?? "") ? value : undefined;
}

/** Build docker run arguments, mounting `toolsDir` read-only when it sits outside `repoRoot`. */
export function dockerArgsFor({
  repoRoot,
  appDir,
  toolsDir,
  homeDir,
  pinnedPath,
  argv,
  image = IMAGE,
  uid = process.getuid?.() ?? 0,
  gid = process.getgid?.() ?? 0,
}) {
  const port = portOf(argv);
  const mountTools = !isInsideDir(repoRoot, toolsDir)
    ? [`--volume=${toolsDir}:${toolsDir}:ro`]
    : [];
  return [
    "run",
    "--rm",
    "--init",
    `--user=${uid}:${gid}`,
    "--env=HOME=/home/nsh",
    `--volume=${repoRoot}:${repoRoot}`,
    ...mountTools,
    `--volume=${homeDir}:/home/nsh`,
    ...(port ? [`--publish=127.0.0.1:${port}:${port}`] : []),
    `--workdir=${appDir}`,
    image,
    pinnedPath,
    ...argv,
  ];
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
    for (const [signal, listener] of listeners) process.off(signal, listener);
  });
}

function unescapeMountInfoPath(raw) {
  return raw.replace(/\\([0-7]{3})/g, (_, octal) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/**
 * Inspect Linux `/proc/self/mountinfo` text to see whether `targetPath` lies on a
 * user-only FUSE mount (lacking `allow_other` / `allow_root`), which root `dockerd`
 * cannot stat or bind-mount (`EACCES`, surfaced by Docker as `mkdir ...: file exists`).
 */
export function findUserOnlyFuseMount(mountinfo, targetPath) {
  const target = resolve(targetPath);
  let best;
  for (const line of mountinfo.split(/\r?\n/)) {
    if (line === "") continue;
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(" ");
    const right = line.slice(sep + 3).split(" ");
    const rawMountPoint = left[4];
    const mountOptions = left[5] ?? "";
    const fsType = right[0] ?? "";
    const superOptions = right[2] ?? "";
    if (!rawMountPoint || !fsType) continue;
    const mountPoint = unescapeMountInfoPath(rawMountPoint);
    const matches =
      mountPoint === "/"
        ? target.startsWith("/")
        : target === mountPoint || target.startsWith(`${mountPoint}/`);
    if (!matches) continue;
    if (!best || mountPoint.length > best.mountPoint.length) {
      best = { mountPoint, fsType, mountOptions, superOptions };
    }
  }
  if (!best) return undefined;
  if (best.fsType !== "fuse" && !best.fsType.startsWith("fuse."))
    return undefined;
  const options = new Set([
    ...best.mountOptions.split(","),
    ...best.superOptions.split(","),
  ]);
  if (options.has("allow_other") || options.has("allow_root")) return undefined;
  return { mountPoint: best.mountPoint, fsType: best.fsType };
}

function run(command, argv, onNonZeroExit) {
  const child = spawn(command, argv, { cwd: app, stdio: "inherit" });
  forwardSignals(child);
  child.once("error", (error) => {
    // Named for what was missing: the program, or the directory it was to run in.
    const missing = existsSync(app) ? command : app;
    console.error(`nsh: ${missing} was not found (${error.message})`);
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else {
      if ((code ?? 1) !== 0 && onNonZeroExit) onNonZeroExit();
      process.exit(code ?? 1);
    }
  });
}

async function main() {
  const argv = nshArgsFor(args.length > 0 ? args : ["--help"]);
  if (APP_COMMANDS.has(args[0])) {
    if (!existsSync(join(app, "node_modules")))
      throw new Error(
        "apps/client has no node_modules: run `pnpm install` first.",
      );
    const { writeAssets } = await import("./client-assets.mjs");
    await writeAssets(root);
  }

  if (process.env.NSH === undefined) ensurePinned();
  const activePinned = existsSync(sharedPinned) ? sharedPinned : legacyPinned;
  const activeToolsDir = existsSync(sharedPinned)
    ? sharedTools
    : join(root, ".tools");
  const native = [
    process.env.NSH,
    sharedPinned,
    legacyPinned,
    onPath("nsh"),
  ].find(runs);
  if (native) {
    run(native, argv);
    return;
  }

  if (
    !onPath("docker") ||
    spawnSync("docker", ["--version"], { stdio: "ignore" }).status !== 0
  )
    throw new Error(
      `No nsh runs here: the pinned nsh ${VERSION} needs glibc 2.35 and there is no docker.\n` +
        "Install nsh on a machine that can run it and set NSH=<path to the nsh binary>.",
    );
  const home = join(sharedTools, "nsh-home");
  mkdirSync(home, { recursive: true });
  const docker = dockerArgsFor({
    repoRoot: root,
    appDir: app,
    toolsDir: activeToolsDir,
    homeDir: home,
    pinnedPath: activePinned,
    argv,
  });
  run("docker", docker, () => {
    if (process.platform !== "linux") return;
    try {
      const target = realpathSync(root);
      const fuse = findUserOnlyFuseMount(
        readFileSync("/proc/self/mountinfo", "utf8"),
        target,
      );
      if (fuse) {
        console.error(
          `nsh: docker cannot bind-mount user-only FUSE workspace ${fuse.mountPoint} (${fuse.fsType}, missing allow_other). ` +
            "Provide a glibc-compatible native nsh via NSH=<path>, use rootless Docker, or mount with allow_other.",
        );
      }
    } catch {
      // Best-effort diagnostic only.
    }
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error) => {
    console.error(`nsh: ${error.message}`);
    process.exit(1);
  });
}
