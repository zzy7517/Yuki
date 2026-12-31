#!/usr/bin/env node
/**
 * The pinned nsh CLI, for `apps/client`:  node scripts/nsh.mjs <what nsh takes>
 *
 * nsh's Linux binary needs glibc 2.35. Where the system's is older (this project began on a
 * Rocky Linux 9 machine, with 2.34), the pinned binary runs in a container instead: the same
 * paths, the same user, a newer C library and Rust for the ELY components. Where a native nsh runs
 * (macOS, Windows, newer Linux), try `NSH=`, then the pinned one in the shared cache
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
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { availableParallelism, homedir, totalmem } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** The nsh the client is built and tested with. */
export const VERSION = "0.11.1";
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
    sha256: "d9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd",
  },
  "darwin-x64": {
    archive: "nsh-macos-x86_64.tar.gz",
    sha256: "e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607",
  },
  "linux-x64": {
    archive: "nsh-linux-x86_64.tar.gz",
    sha256: "2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5",
  },
};
/**
 * Heavy nsh commands that must run serially across worktrees on the same host
 * to avoid exhausting RAM/Swap when multiple worktrees build or test at once.
 */
export const HEAVY_COMMANDS = new Set(["test", "check", "package", "build"]);

const GLOBAL_FLAGS = new Set(["-v", "--verbose"]);
const GIB = 1024 ** 3;
const DEFAULT_LOCK_POLL_MS = 150;
const DEFAULT_CORRUPT_GRACE_MS = 5000;
/** The Linux fallback needs both a newer glibc and the ELY build toolchain. */
const IMAGE = "rust:1.97.0-trixie";

/** The stock Rust image lacks the wasm target and clang. Use a separate
 * build context containing only the Dockerfile. */
function dockerImage(argv) {
  if (process.env.YUKI_NSH_IMAGE) {
    return process.env.YUKI_NSH_IMAGE;
  }
  const web = argv.some(
    (arg, i) =>
      arg === "--target=web" || (arg === "--target" && argv[i + 1] === "web"),
  );
  if (!web) {
    return IMAGE;
  }
  const build = spawnSync(
    "docker",
    [
      "build",
      "--quiet",
      "--build-arg",
      `RUST_IMAGE=${IMAGE}`,
      join(import.meta.dirname, "nsh-web"),
    ],
    {
      stdio: ["ignore", "pipe", "inherit"],
      encoding: "utf8",
    },
  );
  if (build.status !== 0 || !build.stdout?.trim()) {
    throw new Error(
      "Cannot prepare the NSH Web build image. Set YUKI_NSH_IMAGE to an image with Rust, wasm32-unknown-unknown, clang and LLVM.",
    );
  }
  return build.stdout.trim();
}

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
  if (override) {
    return resolve(override);
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return join(localAppData, "yuki-nsh");
    }
    if (homeDir) {
      return join(homeDir, "AppData", "Local", "yuki-nsh");
    }
    return join(root, ".tools");
  }
  if (platform === "darwin") {
    return homeDir
      ? join(homeDir, "Library", "Caches", "yuki-nsh")
      : join(root, ".tools");
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  if (xdgCache) {
    return join(xdgCache, "yuki-nsh");
  }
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
      if (!existsSync(targetBin)) {
        throw error;
      }
    }
    return targetBin;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    if (removeArchive) {
      rmSync(archivePath, { force: true });
    }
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
  if (existsSync(sharedPinned) || existsSync(legacyPinned)) {
    return;
  }
  const release = RELEASES[`${process.platform}-${process.arch}`];
  if (release === undefined) {
    return;
  }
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

/**
 * Options of `nsh` heavy commands that consume a separate following value when not written
 * `--flag=value`. Taken from `nsh <cmd> --help` in nsh 0.11.0 (`--attach` uses
 * `require_equals = true`; `--bail` and `--changed` take optional values).
 */
const TEST_VALUE_FLAGS = new Set([
  "--filter",
  "--retry",
  "--reporter",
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

const VALUE_FLAGS_BY_COMMAND = new Map([
  ["test", TEST_VALUE_FLAGS],
  ["check", new Set(["--tsc", "--format"])],
  ["build", new Set(["-o", "--out"])],
  [
    "package",
    new Set([
      "--target",
      "-o",
      "--out",
      "--name",
      "--id",
      "--app-version",
      "--build",
      "--icon",
      "--sign",
      "--profile",
      "--installer-sign",
      "--keystore",
      "--key-alias",
      "--keystore-password",
      "--abi",
      "--format",
      "--arch",
      "--device",
      "--asset-url",
    ]),
  ],
]);

function findSubcommandIndex(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") {
      return -1;
    }
    if (GLOBAL_FLAGS.has(arg)) {
      continue;
    }
    if (arg.startsWith("-")) {
      return -1;
    }
    return i;
  }
  return -1;
}

function isHelpFlag(arg) {
  return arg === "-h" || arg === "--help" || /^-[v]+h$/u.test(arg);
}

function isHelpInvocation(argv, subIdx) {
  const valueFlags = VALUE_FLAGS_BY_COMMAND.get(argv[subIdx] ?? "");
  for (let i = subIdx + 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--") {
      break;
    }
    if (isHelpFlag(arg)) {
      return true;
    }
    if (valueFlags?.has(arg)) {
      i += 1;
    }
  }
  return false;
}

/**
 * Derive a conservative default `-j` / `--jobs` concurrency cap for headless `nsh test` runs from
 * host memory and CPU count, unless overridden with a positive integer in `YUKI_NSH_TEST_JOBS`.
 */
export function defaultTestJobs({
  totalMemBytes = totalmem(),
  cpuCount = availableParallelism(),
  env = process.env,
} = {}) {
  const override = env.YUKI_NSH_TEST_JOBS?.trim();
  if (override !== undefined && /^[1-9]\d*$/u.test(override)) {
    const parsed = Number.parseInt(override, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  let memCap;
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 8 * GIB) {
    memCap = 1;
  } else if (totalMemBytes <= 16 * GIB) {
    memCap = 2;
  } else if (totalMemBytes <= 32 * GIB) {
    memCap = 4;
  } else {
    memCap = 8;
  }
  const safeCpus =
    Number.isFinite(cpuCount) && cpuCount >= 1 ? Math.floor(cpuCount) : 1;
  return Math.max(1, Math.min(memCap, safeCpus));
}

/**
 * Rewrite `nsh test` arguments:
 * 1. Keep `--target macos|windows|gpui` off the user's desktop by default (`--headless`), unless
 *    the caller asked for a visible window (`--foreground`, `--display`, `--attach`) or `--help`.
 *    Linux `--headless` spawns `Xvfb`, so Linux stays untouched unless requested.
 * 2. Inject a conservative `-j <N>` for headless runs (without `--target`, `--trace`, `--attach`,
 *    an explicit `-j`/`--jobs`, or `--help`) so `nsh test` does not spawn one engine per core and
 *    exhaust RAM/Swap on 16 GiB multi-core machines.
 */
export function nshArgsFor(argv, platformOrOptions = process.platform) {
  const opts =
    typeof platformOrOptions === "string"
      ? { platform: platformOrOptions }
      : (platformOrOptions ?? {});
  const platform = opts.platform ?? process.platform;
  const subIdx = findSubcommandIndex(argv);
  if (subIdx === -1 || argv[subIdx] !== "test") {
    return [...argv];
  }
  let end = argv.length;
  let target = "";
  let skipHeadless = false;
  let hasJobs = false;
  let hasTrace = false;
  let hasAttach = false;
  for (let i = subIdx + 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--") {
      end = i;
      break;
    }
    if (isHelpFlag(arg)) {
      return [...argv];
    }
    if (arg === "--headless" || arg === "--foreground") {
      skipHeadless = true;
      continue;
    }
    if (arg === "--attach" || arg.startsWith("--attach=")) {
      skipHeadless = true;
      hasAttach = true;
      continue;
    }
    if (arg === "--display" || arg.startsWith("--display=")) {
      skipHeadless = true;
      if (arg === "--display") {
        i += 1;
      }
      continue;
    }
    if (arg === "--trace") {
      hasTrace = true;
      continue;
    }
    if (arg === "-j" || arg === "--jobs" || /^-[v]+j$/u.test(arg)) {
      hasJobs = true;
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--jobs=") ||
      (arg.startsWith("-j") && arg.length > 2) ||
      /^-[v]+j.+$/u.test(arg)
    ) {
      hasJobs = true;
      continue;
    }
    if (arg === "--target") {
      target = argv[i + 1] ?? "";
      i += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
      continue;
    }
    if (TEST_VALUE_FLAGS.has(arg)) {
      i += 1;
    }
  }
  const injected = [];
  const hostHeadless =
    !skipHeadless &&
    (target === "macos" ||
      target === "windows" ||
      (target === "gpui" && platform !== "linux"));
  if (hostHeadless) {
    injected.push("--headless");
  }
  if (!hasJobs && target === "" && !hasTrace && !hasAttach) {
    const jobs = defaultTestJobs({
      totalMemBytes: opts.totalMemBytes,
      cpuCount: opts.cpuCount,
      env: opts.env,
    });
    injected.push("-j", String(jobs));
  }
  if (injected.length === 0) {
    return [...argv];
  }
  return [...argv.slice(0, end), ...injected, ...argv.slice(end)];
}

/** Path to the host-wide lock file inside the shared `toolsDir`. */
export function nshLockPath(toolsDir) {
  return join(toolsDir, "nsh.lock");
}

/**
 * Whether `argv` invokes a heavy command (`test`, `check`, `package`, `build`) that should
 * serialize across worktrees on the same host. Respects `YUKI_NSH_NO_LOCK=1` and skips `--help`.
 */
export function needsNshLock(argv, env = process.env) {
  if (env.YUKI_NSH_NO_LOCK?.trim() === "1") {
    return false;
  }
  const subIdx = findSubcommandIndex(argv);
  if (subIdx === -1) {
    return false;
  }
  const command = argv[subIdx];
  if (command === undefined || !HEAVY_COMMANDS.has(command)) {
    return false;
  }
  if (isHelpInvocation(argv, subIdx)) {
    return false;
  }
  return true;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function parseLockHolder(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        pid: parsed.pid,
        command: typeof parsed.command === "string" ? parsed.command : "nsh",
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        token: typeof parsed.token === "string" ? parsed.token : "",
      };
    }
  } catch {
    // Unparseable or empty lock content is treated as unknown.
  }
  return undefined;
}

function inspectLockFile(lockPath) {
  let raw;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "unreadable", mtimeMs: Date.now() };
  }
  let mtimeMs = Date.now();
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing" };
    }
  }
  const holder = parseLockHolder(raw);
  if (holder !== undefined) {
    return { status: "valid", holder, mtimeMs };
  }
  return { status: "unreadable", mtimeMs };
}

function formatWaitMessage(lockPath, holder) {
  if (holder !== undefined) {
    const where = holder.cwd ? `, ${holder.cwd}` : "";
    return `nsh: waiting for another nsh ${holder.command} (pid ${holder.pid}${where}) to finish…`;
  }
  return `nsh: waiting for another nsh command to finish (${lockPath})…`;
}

function createAbortError() {
  const error = new Error("Aborted while waiting for nsh lock.");
  error.name = "AbortError";
  return error;
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveFlockBinary(platform = process.platform, override) {
  if (override !== undefined) {
    return override;
  }
  if (platform !== "linux") {
    return;
  }
  for (const candidate of ["/usr/bin/flock", "/bin/flock", onPath("flock")]) {
    if (!candidate) {
      continue;
    }
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function writeMetadataToFd(fd, metadata) {
  const payload = `${JSON.stringify(metadata)}\n`;
  ftruncateSync(fd, 0);
  writeSync(fd, payload, 0, "utf8");
}

function createFlockHandle(lockPath, fd, waited) {
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    process.off("exit", release);
    try {
      ftruncateSync(fd, 0);
    } catch {
      // Best-effort cleanup before closing.
    }
    try {
      closeSync(fd);
    } catch {
      // Ignore already-closed descriptor.
    }
  };
  process.on("exit", release);
  return { lockPath, backend: "flock", waited, release };
}

async function tryAcquireFlock({
  lockPath,
  flockPath,
  command,
  cwd,
  signal,
  log,
}) {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o666);
  const metadata = {
    pid: process.pid,
    command,
    cwd,
    startedAt: new Date().toISOString(),
  };
  const closeQuietly = () => {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure.
    }
  };
  const probe = spawnSync(flockPath, ["-n", "3"], {
    stdio: ["ignore", "ignore", "pipe", fd],
    encoding: "utf8",
  });
  if (probe.error === undefined && probe.status === 0) {
    writeMetadataToFd(fd, metadata);
    return {
      status: "acquired",
      handle: createFlockHandle(lockPath, fd, false),
    };
  }
  const isConflict =
    probe.error === undefined &&
    probe.status === 1 &&
    (probe.stderr ?? "").trim() === "";
  if (!isConflict) {
    closeQuietly();
    const detail =
      probe.error?.message ??
      ((probe.stderr ?? "").trim() || `exit status ${probe.status}`);
    return { status: "unavailable", detail };
  }

  const existing = inspectLockFile(lockPath);
  log(
    formatWaitMessage(
      lockPath,
      existing.status === "valid" ? existing.holder : undefined,
    ),
  );
  if (signal?.aborted) {
    closeQuietly();
    throw createAbortError();
  }

  let acquired = false;
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const waiter = spawn(flockPath, ["3"], {
        stdio: ["ignore", "ignore", "pipe", fd],
      });
      let stderr = "";
      waiter.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const finish = (err) => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (err) {
          rejectPromise(err);
        } else {
          resolvePromise();
        }
      };
      const onAbort = () => {
        waiter.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          waiter.kill("SIGKILL");
        }, 200);
        killTimer.unref();
        waiter.once("exit", () => {
          clearTimeout(killTimer);
          finish(createAbortError());
        });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiter.once("error", (error) => {
        finish(error);
      });
      waiter.once("exit", (code, exitSignal) => {
        if (signal?.aborted) {
          finish(createAbortError());
          return;
        }
        if (code === 0) {
          finish(undefined);
        } else {
          const detail =
            stderr.trim() ||
            (exitSignal ? `signal ${exitSignal}` : `exit status ${code}`);
          finish(new Error(`flock failed on ${lockPath}: ${detail}`));
        }
      });
    });
    if (signal?.aborted) {
      throw createAbortError();
    }
    writeMetadataToFd(fd, metadata);
    log(`nsh: lock acquired, running ${command}…`);
    acquired = true;
    return {
      status: "acquired",
      handle: createFlockHandle(lockPath, fd, true),
    };
  } finally {
    if (!acquired) {
      closeQuietly();
    }
  }
}

function tryCreateLockFile(lockPath, payload) {
  const tmpPath = `${lockPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, payload, { mode: 0o666 });
    try {
      linkSync(tmpPath, lockPath);
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") {
        return false;
      }
      if (
        error?.code !== "EPERM" &&
        error?.code !== "ENOTSUP" &&
        error?.code !== "EXDEV" &&
        error?.code !== "ENOSYS"
      ) {
        throw error;
      }
    }
  } finally {
    rmSync(tmpPath, { force: true });
  }

  try {
    const fd = openSync(
      lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o666,
    );
    try {
      writeSync(fd, payload, 0, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

function tryRemoveStaleLock(
  lockPath,
  cleanupPath,
  expectedToken,
  corruptGraceMs,
) {
  const cleanupPayload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
  let cleanupFd;
  try {
    cleanupFd = openSync(
      cleanupPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o666,
    );
  } catch (error) {
    if (error?.code !== "EEXIST") {
      return false;
    }
    const cleanupInfo = inspectLockFile(cleanupPath);
    if (
      (cleanupInfo.status === "valid" &&
        !isProcessAlive(cleanupInfo.holder.pid)) ||
      (cleanupInfo.status === "unreadable" &&
        Date.now() - cleanupInfo.mtimeMs >= corruptGraceMs)
    ) {
      rmSync(cleanupPath, { force: true });
      return true;
    }
    return false;
  }
  try {
    writeSync(cleanupFd, cleanupPayload, 0, "utf8");
    closeSync(cleanupFd);
    cleanupFd = undefined;
    const current = inspectLockFile(lockPath);
    if (current.status === "missing") {
      return true;
    }
    if (current.status === "valid") {
      const sameOwner =
        expectedToken === undefined || current.holder.token === expectedToken;
      if (sameOwner && !isProcessAlive(current.holder.pid)) {
        rmSync(lockPath, { force: true });
        return true;
      }
      return false;
    }
    if (Date.now() - current.mtimeMs >= corruptGraceMs) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    if (cleanupFd !== undefined) {
      try {
        closeSync(cleanupFd);
      } catch {
        // Ignore close failure.
      }
    }
    rmSync(cleanupPath, { force: true });
  }
}

async function acquireLockfile({
  lockPath,
  command,
  cwd,
  pollIntervalMs,
  corruptGraceMs,
  signal,
  log,
}) {
  const cleanupPath = `${lockPath}.cleanup`;
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  const payload = `${JSON.stringify({
    pid: process.pid,
    command,
    cwd,
    startedAt: new Date().toISOString(),
    token,
  })}\n`;

  let waited = false;
  let loggedWait = false;
  for (;;) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (tryCreateLockFile(lockPath, payload)) {
      if (loggedWait) {
        log(`nsh: lock acquired, running ${command}…`);
      }
      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        process.off("exit", release);
        const current = inspectLockFile(lockPath);
        if (current.status === "valid" && current.holder.token === token) {
          rmSync(lockPath, { force: true });
        }
      };
      process.on("exit", release);
      return { lockPath, backend: "lockfile", waited, release };
    }

    const existing = inspectLockFile(lockPath);
    if (existing.status === "missing") {
      continue;
    }

    if (existing.status === "valid" && !isProcessAlive(existing.holder.pid)) {
      const cleared = tryRemoveStaleLock(
        lockPath,
        cleanupPath,
        existing.holder.token,
        corruptGraceMs,
      );
      if (!cleared) {
        await sleepAbortable(Math.min(pollIntervalMs, 25), signal);
      }
      continue;
    }

    if (
      existing.status === "unreadable" &&
      Date.now() - existing.mtimeMs >= corruptGraceMs
    ) {
      const cleared = tryRemoveStaleLock(
        lockPath,
        cleanupPath,
        undefined,
        corruptGraceMs,
      );
      if (!cleared) {
        await sleepAbortable(Math.min(pollIntervalMs, 25), signal);
      }
      continue;
    }

    if (!loggedWait) {
      log(
        formatWaitMessage(
          lockPath,
          existing.status === "valid" ? existing.holder : undefined,
        ),
      );
      loggedWait = true;
      waited = true;
    }
    await sleepAbortable(pollIntervalMs, signal);
  }
}

/**
 * Acquire an exclusive host-wide mutex under `toolsDir` so heavy nsh commands across worktrees run
 * serially. Uses Linux kernel `flock(1)` on an open file descriptor when available (released
 * immediately by the kernel even on SIGKILL), and falls back to an atomic lockfile with PID
 * liveness checks on macOS, Windows, or systems without `flock`.
 */
export async function acquireNshLock({
  toolsDir,
  command = "nsh",
  cwd = root,
  platform = process.platform,
  backend = "auto",
  flockBin,
  pollIntervalMs = DEFAULT_LOCK_POLL_MS,
  corruptGraceMs = DEFAULT_CORRUPT_GRACE_MS,
  signal,
  log = (message) => {
    console.error(message);
  },
}) {
  mkdirSync(toolsDir, { recursive: true });
  const lockPath = nshLockPath(toolsDir);
  if (backend !== "lockfile") {
    const flockPath = resolveFlockBinary(platform, flockBin);
    if (flockPath !== undefined) {
      const attempt = await tryAcquireFlock({
        lockPath,
        flockPath,
        command,
        cwd,
        signal,
        log,
      });
      if (attempt.status === "acquired") {
        return attempt.handle;
      }
      if (backend === "flock") {
        throw new Error(`flock unavailable on ${lockPath}: ${attempt.detail}`);
      }
    } else if (backend === "flock") {
      throw new Error("flock binary not found.");
    }
  }
  return acquireLockfile({
    lockPath,
    command,
    cwd,
    pollIntervalMs,
    corruptGraceMs,
    signal,
    log,
  });
}

/** `--port N` or `--port=N` among the arguments. */
function portOf(argv) {
  const at = argv.findIndex(
    (arg) => arg === "--port" || arg.startsWith("--port="),
  );
  if (at === -1) {
    return;
  }
  const value = argv[at].startsWith("--port=")
    ? argv[at].slice("--port=".length)
    : argv[at + 1];
  return /^\d+$/u.test(value ?? "") ? value : undefined;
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
    "--env=CARGO_HOME=/home/nsh/.cargo",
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
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
  });
}

function unescapeMountInfoPath(raw) {
  return raw.replaceAll(/\\([0-7]{3})/gu, (_, octal) =>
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
  for (const line of mountinfo.split(/\r?\n/u)) {
    if (line === "") {
      continue;
    }
    const sep = line.indexOf(" - ");
    if (sep === -1) {
      continue;
    }
    const left = line.slice(0, sep).split(" ");
    const right = line.slice(sep + 3).split(" ");
    const rawMountPoint = left[4];
    const mountOptions = left[5] ?? "";
    const fsType = right[0] ?? "";
    const superOptions = right[2] ?? "";
    if (!rawMountPoint || !fsType) {
      continue;
    }
    const mountPoint = unescapeMountInfoPath(rawMountPoint);
    const matches =
      mountPoint === "/"
        ? target.startsWith("/")
        : target === mountPoint || target.startsWith(`${mountPoint}/`);
    if (!matches) {
      continue;
    }
    if (!best || mountPoint.length > best.mountPoint.length) {
      best = { mountPoint, fsType, mountOptions, superOptions };
    }
  }
  if (!best) {
    return;
  }
  if (best.fsType !== "fuse" && !best.fsType.startsWith("fuse.")) {
    return;
  }
  const options = new Set([
    ...best.mountOptions.split(","),
    ...best.superOptions.split(","),
  ]);
  if (options.has("allow_other") || options.has("allow_root")) {
    return;
  }
  return { mountPoint: best.mountPoint, fsType: best.fsType };
}

function run(command, argv, { lock, onNonZeroExit } = {}) {
  let child;
  try {
    child = spawn(command, argv, { cwd: app, stdio: "inherit" });
  } catch (error) {
    lock?.release();
    throw error;
  }
  forwardSignals(child);
  child.once("error", (error) => {
    lock?.release();
    // Named for what was missing: the program, or the directory it was to run in.
    const missing = existsSync(app) ? command : app;
    console.error(`nsh: ${missing} was not found (${error.message})`);
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    lock?.release();
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      if ((code ?? 1) !== 0 && onNonZeroExit) {
        onNonZeroExit();
      }
      process.exit(code ?? 1);
    }
  });
}

async function acquireLockForRun(rawArgs, subcommand) {
  if (!needsNshLock(rawArgs)) {
    return;
  }
  let pendingSignal;
  const controller = new AbortController();
  const onWaitSignal = (sig) => {
    pendingSignal = sig;
    controller.abort();
  };
  process.once("SIGINT", onWaitSignal);
  process.once("SIGTERM", onWaitSignal);
  try {
    return await acquireNshLock({
      toolsDir: sharedTools,
      command: subcommand ?? "nsh",
      cwd: root,
      signal: controller.signal,
    });
  } catch (error) {
    if (pendingSignal !== undefined) {
      process.kill(process.pid, pendingSignal);
      return "aborted";
    }
    throw error;
  } finally {
    process.off("SIGINT", onWaitSignal);
    process.off("SIGTERM", onWaitSignal);
  }
}

async function main() {
  const rawArgs = args.length > 0 ? args : ["--help"];
  const subIdx = findSubcommandIndex(rawArgs);
  const subcommand = subIdx === -1 ? undefined : rawArgs[subIdx];
  const argv = nshArgsFor(rawArgs);
  if (
    subcommand !== undefined &&
    APP_COMMANDS.has(subcommand) &&
    !isHelpInvocation(rawArgs, subIdx)
  ) {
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
    const lock = await acquireLockForRun(rawArgs, subcommand);
    if (lock === "aborted") {
      return;
    }
    run(native, argv, { lock });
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
  const home = join(sharedTools, "nsh-home");
  mkdirSync(home, { recursive: true });
  const docker = dockerArgsFor({
    image: dockerImage(argv),
    repoRoot: root,
    appDir: app,
    toolsDir: activeToolsDir,
    homeDir: home,
    pinnedPath: activePinned,
    argv,
  });
  const lock = await acquireLockForRun(rawArgs, subcommand);
  if (lock === "aborted") {
    return;
  }
  run("docker", docker, {
    lock,
    onNonZeroExit: () => {
      if (process.platform !== "linux") {
        return;
      }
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
    },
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
