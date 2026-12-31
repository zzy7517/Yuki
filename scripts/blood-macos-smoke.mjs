#!/usr/bin/env node
/**
 * One-command macOS Apple Silicon (and Linux via `--allow-linux`) real-machine
 * verification smoke script for the native Blood `yuki-server` binary.
 *
 * Verifies:
 *  1. Toolchain & runtime prerequisites (`blood 0.0.28`, `clang`, `sqlite3` /
 *     `libsqlite3` >= 3.38.0, `node >= 24`, `pnpm`) with actionable install hints.
 *  2. Native Blood server type-check, dead-code lint, and release build via
 *     `scripts/native.mjs` (`BLOOD_CPU=apple-m1` automatically on darwin/arm64).
 *  3. Dynamic library linkage audit (`otool -L` on macOS, `readelf -d` on Linux)
 *     verifying ZERO unexpected non-system/Homebrew hard links (SQLite is `dlopen`ed).
 *  4. Binary & broker verification (`yuki-server --version` + isolated temp-dir
 *     `yuki-server broker` socket startup & clean `SIGTERM` exit).
 *  5. Isolated temp-dir standalone `yuki-server host` E2E (`GET /up`, `GET /version`,
 *     RFC 6455 WebSocket `hello` + `relay.status` round-trip, clean `SIGTERM` exit,
 *     ZERO `~/.yuki` access).
 *  6. Clean PASS/FAIL summary table + exact client launch commands.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve as resolvePath } from "node:path";
import process from "node:process";

export const EXPECTED_BLOOD_VERSION_PREFIX = "blood 0.0.28 ";
export const MIN_NODE_MAJOR = 24;
export const MIN_SQLITE_VERSION = "3.38.0";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_FIN_BIT = 128;
const WS_MASK_BIT = 128;
const WS_OPCODE_MASK = 15;
const WS_LEN_MASK = 127;
const WS_OP_TEXT = 1;
const WS_OP_CLOSE = 8;
const WS_OP_PING = 9;
const WS_OP_PONG = 10;
const ALLOWED_MACOS_DYLIBS = new Set(["/usr/lib/libSystem.B.dylib"]);
const ALLOWED_LINUX_LIBS = new Set(["libc.so.6"]);

const repoRoot = resolvePath(import.meta.dirname, "..");

export function parseArgs(argv) {
  const opts = {
    allowLinux: false,
    skipBuild: false,
    binPath: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-linux") {
      opts.allowLinux = true;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--bin") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--bin requires a path to a yuki-server binary");
      }
      opts.binPath = resolvePath(next);
      i += 1;
    } else if (arg.startsWith("--bin=")) {
      const value = arg.slice("--bin=".length).trim();
      if (!value) {
        throw new Error("--bin requires a non-empty path");
      }
      opts.binPath = resolvePath(value);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export function parseNodeMajor(versionStr) {
  if (typeof versionStr !== "string") {
    return null;
  }
  const match = /^v?(\d+)\./u.exec(versionStr.trim());
  if (!match) {
    return null;
  }
  const major = Math.trunc(Number(match[1]));
  return Number.isInteger(major) ? major : null;
}

export function parseSqliteVersion(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const match = /(\d+\.\d+\.\d+)/u.exec(raw);
  return match ? match[1] : null;
}

export function compareVersionTuples(a, b) {
  const pa = a.split(".").map((n) => Math.trunc(Number(n)));
  const pb = b.split(".").map((n) => Math.trunc(Number(n)));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = Number.isFinite(pa[i]) ? pa[i] : 0;
    const vb = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (va < vb) {
      return -1;
    }
    if (va > vb) {
      return 1;
    }
  }
  return 0;
}

export function selectBuildEnv(
  platform = process.platform,
  arch = process.arch,
  baseEnv = process.env,
) {
  const explicitCpu = baseEnv.BLOOD_CPU?.trim();
  let bloodCpu = "generic";
  if (explicitCpu && explicitCpu.length > 0) {
    bloodCpu = explicitCpu;
  } else if (platform === "darwin" && arch === "arm64") {
    bloodCpu = "apple-m1";
  }
  return {
    ...baseEnv,
    BLOOD_OFFLINE: "1",
    BLOOD_CPU: bloodCpu,
  };
}

/**
 * Parse `otool -L <binary>` output on macOS and enforce that ONLY system
 * `/usr/lib/libSystem.B.dylib` is hard-linked (SQLite is `dlopen`ed at runtime).
 */
export function parseOtoolDependencies(stdout, binaryPath = "") {
  const errors = [];
  if (typeof stdout !== "string" || stdout.trim() === "") {
    return {
      ok: false,
      libraries: [],
      unexpected: [],
      errors: ["Empty otool -L output"],
    };
  }
  const lines = stdout.split(/\r?\n/u);
  const libraries = [];
  const binaryBase = binaryPath ? basename(binaryPath) : "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    if (line.endsWith(":")) {
      continue;
    }
    // Strip trailing "(compatibility version ..., current version ...)"
    const libPath = line.replace(/\s+\(compatibility version .*$/u, "").trim();
    if (!libPath) {
      continue;
    }
    // Skip self install-name only when inspecting a .dylib (never hide executable deps)
    if (
      binaryPath &&
      binaryPath.endsWith(".dylib") &&
      (libPath === binaryPath || (binaryBase && libPath === binaryBase))
    ) {
      continue;
    }
    libraries.push(libPath);
  }
  if (libraries.length === 0) {
    errors.push("No dynamic libraries parsed from otool -L output");
  }
  const unexpected = libraries.filter((lib) => !ALLOWED_MACOS_DYLIBS.has(lib));
  if (unexpected.length > 0) {
    errors.push(
      `Unexpected macOS dynamic library linkage (expected only /usr/lib/libSystem.B.dylib): ${unexpected.join(", ")}`,
    );
  }
  return {
    ok: errors.length === 0,
    libraries,
    unexpected,
    errors,
  };
}

/**
 * Parse `readelf -d <binary>` output on Linux and enforce that ONLY `libc.so.6`
 * is listed in `DT_NEEDED` and no `RPATH`/`RUNPATH` entries are embedded.
 */
export function parseReadelfDependencies(stdout) {
  const errors = [];
  if (typeof stdout !== "string" || stdout.trim() === "") {
    return {
      ok: false,
      libraries: [],
      unexpected: [],
      rpaths: [],
      errors: ["Empty readelf -d output"],
    };
  }
  const libraries = [];
  const rpaths = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const neededMatch = /\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/u.exec(
      line,
    );
    if (neededMatch) {
      libraries.push(neededMatch[1].trim());
      continue;
    }
    const rpathMatch =
      /\((RPATH|RUNPATH)\)\s+Library (?:rpath|runpath):\s+\[([^\]]+)\]/u.exec(
        line,
      );
    if (rpathMatch) {
      rpaths.push(`${rpathMatch[1]}=${rpathMatch[2].trim()}`);
    }
  }
  if (libraries.length === 0) {
    errors.push("No DT_NEEDED entries parsed from readelf -d output");
  }
  const unexpected = libraries.filter((lib) => !ALLOWED_LINUX_LIBS.has(lib));
  if (unexpected.length > 0) {
    errors.push(
      `Unexpected Linux DT_NEEDED libraries (expected only libc.so.6): ${unexpected.join(", ")}`,
    );
  }
  if (rpaths.length > 0) {
    errors.push(`Unexpected embedded RPATH/RUNPATH: ${rpaths.join(", ")}`);
  }
  return {
    ok: errors.length === 0,
    libraries,
    unexpected,
    rpaths,
    errors,
  };
}

function defaultExecCommand(cmd, args, env) {
  try {
    const out = execFileSync(cmd, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    return { ok: true, stdout: out.trim(), stderr: "" };
  } catch (error) {
    const err = error;
    let stderr = "";
    if (typeof err.stderr === "string" && err.stderr.trim() !== "") {
      stderr = err.stderr.trim();
    } else if (err instanceof Error) {
      stderr = err.message;
    } else {
      stderr = String(err);
    }
    return {
      ok: false,
      stdout: typeof err.stdout === "string" ? err.stdout.trim() : "",
      stderr,
    };
  }
}

function defaultFileExists(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Verify all toolchain & runtime prerequisites with actionable hints.
 * Pure & injectable for unit testing.
 */
export function checkPrerequisites({
  platform = process.platform,
  arch = process.arch,
  allowLinux = false,
  env = process.env,
  nodeVersion = process.version,
  execCommand = defaultExecCommand,
  fileExists = defaultFileExists,
} = {}) {
  const checks = [];

  // 1. Platform gate
  if (platform === "darwin") {
    checks.push({
      name: "platform",
      ok: true,
      detail: `macOS (${arch})`,
      hint: null,
    });
  } else if (platform === "linux" && allowLinux) {
    checks.push({
      name: "platform",
      ok: true,
      detail: `Linux (${arch}, --allow-linux)`,
      hint: null,
    });
  } else if (platform === "linux") {
    checks.push({
      name: "platform",
      ok: false,
      detail: `Running on linux/${arch} without --allow-linux`,
      hint: "Run on macOS Apple Silicon, or pass --allow-linux for CI/local Linux verification.",
    });
  } else {
    checks.push({
      name: "platform",
      ok: false,
      detail: `Unsupported platform ${platform}/${arch}`,
      hint: "Blood yuki-server smoke verification supports macOS (darwin) and Linux (--allow-linux).",
    });
  }

  // 2. Node >= 24
  const nodeMajor = parseNodeMajor(nodeVersion);
  if (nodeMajor !== null && nodeMajor >= MIN_NODE_MAJOR) {
    checks.push({
      name: "node",
      ok: true,
      detail: `${nodeVersion} (>= ${MIN_NODE_MAJOR})`,
      hint: null,
    });
  } else {
    checks.push({
      name: "node",
      ok: false,
      detail: `Found Node ${nodeVersion} (require >= ${MIN_NODE_MAJOR})`,
      hint:
        platform === "darwin"
          ? "Install Node 24+: brew install node@24 (or fnm install 24 / nvm install 24)."
          : 'Install Node 24+ and put it first on PATH (e.g. export PATH="/opt/alma-server/runtime:$PATH").',
    });
  }

  // 3. pnpm
  const pnpmRes = execCommand("pnpm", ["--version"], env);
  if (pnpmRes.ok && pnpmRes.stdout !== "") {
    checks.push({
      name: "pnpm",
      ok: true,
      detail: `pnpm ${pnpmRes.stdout.split(/\r?\n/u)[0]}`,
      hint: null,
    });
  } else {
    checks.push({
      name: "pnpm",
      ok: false,
      detail: pnpmRes.stderr || "pnpm not found",
      hint: "Install pnpm: corepack enable && corepack prepare pnpm@latest --activate (or brew install pnpm).",
    });
  }

  // 4. blood 0.0.28
  const bloodRes = execCommand("blood", ["--version"], env);
  if (
    bloodRes.ok &&
    bloodRes.stdout.startsWith(EXPECTED_BLOOD_VERSION_PREFIX)
  ) {
    checks.push({
      name: "blood",
      ok: true,
      detail: bloodRes.stdout.split(/\r?\n/u)[0],
      hint: null,
    });
  } else {
    checks.push({
      name: "blood",
      ok: false,
      detail: bloodRes.ok
        ? `Unexpected blood version: ${bloodRes.stdout} (expected ${EXPECTED_BLOOD_VERSION_PREFIX.trim()})`
        : bloodRes.stderr || "blood not found on PATH",
      hint: "Install Blood 0.0.28 and ensure `blood` is on PATH (see docs/blood-server-migration.md#setup).",
    });
  }

  // 5. clang / BLOOD_CC
  const ccBin = env.BLOOD_CC?.trim() || "clang";
  const clangRes = execCommand(ccBin, ["--version"], env);
  if (clangRes.ok && clangRes.stdout !== "") {
    checks.push({
      name: "clang",
      ok: true,
      detail: `${ccBin}: ${clangRes.stdout.split(/\r?\n/u)[0]}`,
      hint: null,
    });
  } else {
    checks.push({
      name: "clang",
      ok: false,
      detail: clangRes.stderr || `${ccBin} not found`,
      hint:
        platform === "darwin"
          ? "Install Apple Command Line Tools: xcode-select --install"
          : "Install clang (LLVM 21) or export BLOOD_CC=/path/to/clang.",
    });
  }

  // 6. SQLite (>= 3.38.0 via YUKI_SQLITE_LIB, Homebrew libsqlite3.dylib, or system sqlite3)
  const explicitSqlite = env.YUKI_SQLITE_LIB?.trim();
  if (explicitSqlite) {
    // The system library can live entirely in dyld's cache. The host probe checks the loaded version.
    const systemSqlite =
      platform === "darwin" && explicitSqlite === "/usr/lib/libsqlite3.dylib";
    if (systemSqlite || fileExists(explicitSqlite)) {
      checks.push({
        name: "sqlite",
        ok: true,
        detail: `YUKI_SQLITE_LIB=${explicitSqlite}`,
        hint: null,
      });
    } else {
      checks.push({
        name: "sqlite",
        ok: false,
        detail: `YUKI_SQLITE_LIB does not exist: ${explicitSqlite}`,
        hint:
          platform === "darwin"
            ? "Fix YUKI_SQLITE_LIB or unset it to use macOS /usr/lib/libsqlite3.dylib (or brew install sqlite -> /opt/homebrew/opt/sqlite/lib/libsqlite3.dylib)."
            : "Set YUKI_SQLITE_LIB to a valid libsqlite3.so.0 (>= 3.38.0), e.g. /tmp/yuki-sqlite-3.50.2/libsqlite3.so.0.",
      });
    }
  } else if (platform === "darwin") {
    const brewArm = "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib";
    const brewIntel = "/usr/local/opt/sqlite/lib/libsqlite3.dylib";
    const sqliteCli = execCommand("sqlite3", ["--version"], env);
    const cliVer = sqliteCli.ok ? parseSqliteVersion(sqliteCli.stdout) : null;
    if (fileExists(brewArm)) {
      checks.push({
        name: "sqlite",
        ok: true,
        detail: `Homebrew sqlite (${brewArm})${cliVer ? `; sqlite3 CLI ${cliVer}` : ""}`,
        hint: null,
      });
    } else if (fileExists(brewIntel)) {
      checks.push({
        name: "sqlite",
        ok: true,
        detail: `Homebrew sqlite (${brewIntel})${cliVer ? `; sqlite3 CLI ${cliVer}` : ""}`,
        hint: null,
      });
    } else if (
      cliVer !== null &&
      compareVersionTuples(cliVer, MIN_SQLITE_VERSION) >= 0
    ) {
      checks.push({
        name: "sqlite",
        ok: true,
        detail: `macOS system sqlite3 ${cliVer} (dyld shared cache /usr/lib/libsqlite3.dylib)`,
        hint: null,
      });
    } else {
      checks.push({
        name: "sqlite",
        ok: false,
        detail: cliVer
          ? `System sqlite3 ${cliVer} is below required ${MIN_SQLITE_VERSION}`
          : "Could not verify SQLite >= 3.38.0 via sqlite3 CLI or Homebrew libsqlite3.dylib",
        hint: "Install Homebrew SQLite: brew install sqlite && export YUKI_SQLITE_LIB=/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
      });
    }
  } else {
    // Linux without explicit YUKI_SQLITE_LIB
    const sqliteCli = execCommand("sqlite3", ["--version"], env);
    const cliVer = sqliteCli.ok ? parseSqliteVersion(sqliteCli.stdout) : null;
    if (
      cliVer !== null &&
      compareVersionTuples(cliVer, MIN_SQLITE_VERSION) >= 0
    ) {
      checks.push({
        name: "sqlite",
        ok: true,
        detail: `system sqlite3 ${cliVer}`,
        hint: null,
      });
    } else {
      checks.push({
        name: "sqlite",
        ok: false,
        detail: cliVer
          ? `System sqlite3 ${cliVer} < ${MIN_SQLITE_VERSION} and YUKI_SQLITE_LIB is unset`
          : "YUKI_SQLITE_LIB is unset and sqlite3 >= 3.38.0 not found on PATH",
        hint: "Export YUKI_SQLITE_LIB=/path/to/libsqlite3.so.0 (SQLite >= 3.38.0), e.g. YUKI_SQLITE_LIB=/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0.",
      });
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

export function inspectBinaryLinkage(
  binPath,
  {
    platform = process.platform,
    env = process.env,
    execCommand = defaultExecCommand,
  } = {},
) {
  const cLocaleEnv = { ...env, LC_ALL: "C", LANG: "C" };
  if (platform === "darwin") {
    const res = execCommand("otool", ["-L", binPath], cLocaleEnv);
    if (!res.ok) {
      return {
        ok: false,
        libraries: [],
        unexpected: [],
        errors: [`otool -L failed: ${res.stderr}`],
      };
    }
    return parseOtoolDependencies(res.stdout, binPath);
  }
  if (platform === "linux") {
    const res = execCommand("readelf", ["-d", binPath], cLocaleEnv);
    if (!res.ok) {
      return {
        ok: false,
        libraries: [],
        unexpected: [],
        rpaths: [],
        errors: [`readelf -d failed: ${res.stderr}`],
      };
    }
    return parseReadelfDependencies(res.stdout);
  }
  return {
    ok: false,
    libraries: [],
    unexpected: [],
    errors: [`Unsupported platform for linkage inspection: ${platform}`],
  };
}

const activeChildren = new Set();
const activeTempDirs = new Set();
let signalGuardRefCount = 0;

function cleanupActiveResourcesSync() {
  for (const child of activeChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }
  activeChildren.clear();
  for (const dir of activeTempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
  activeTempDirs.clear();
}

function handleTerminationSignal(signal) {
  cleanupActiveResourcesSync();
  process.exit(signal === "SIGINT" ? 130 : 143);
}

function acquireSignalGuard() {
  if (signalGuardRefCount === 0) {
    process.on("SIGINT", handleTerminationSignal);
    process.on("SIGTERM", handleTerminationSignal);
  }
  signalGuardRefCount += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    signalGuardRefCount -= 1;
    if (signalGuardRefCount === 0) {
      process.removeListener("SIGINT", handleTerminationSignal);
      process.removeListener("SIGTERM", handleTerminationSignal);
    }
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function stopChildCleanly(child, exitPromise, timeoutMs = 5000) {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Child already exited.
    }
  }
  let timer = null;
  const timedOut = await Promise.race([
    exitPromise.then(() => false),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        resolve(true);
      }, timeoutMs);
    }),
  ]);
  if (timer !== null) {
    clearTimeout(timer);
  }
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already dead.
    }
  }
  return exitPromise;
}

/**
 * Verify `yuki-server --version` and isolated temp-dir `yuki-server broker` startup/shutdown.
 * Never touches `~/.yuki`.
 */
export async function probeBrokerBinary(binPath, env = process.env) {
  const versionRes = defaultExecCommand(binPath, ["--version"], env);
  if (!versionRes.ok || !versionRes.stdout.startsWith("yuki-server ")) {
    throw new Error(
      `yuki-server --version failed: ${versionRes.stderr || versionRes.stdout}`,
    );
  }
  const versionLine = versionRes.stdout.split(/\r?\n/u)[0];

  const releaseSignals = acquireSignalGuard();
  const baseTmp =
    process.platform !== "win32" && tmpdir().length > 40 && existsSync("/tmp")
      ? "/tmp"
      : tmpdir();
  const tempDir = mkdtempSync(join(baseTmp, "ys-brk-"));
  activeTempDirs.add(tempDir);
  const brokerRoot = join(tempDir, "b");
  mkdirSync(brokerRoot, { recursive: true, mode: 0o700 });
  let child = null;
  let exitPromise = null;
  try {
    let stderr = "";
    const childEnv = {
      ...env,
      HOME: tempDir,
      XDG_CONFIG_HOME: join(tempDir, "xdg-config"),
      XDG_DATA_HOME: join(tempDir, "xdg-data"),
    };
    delete childEnv.YUKI_DATA_DIR;
    child = spawn(
      binPath,
      [
        "broker",
        "--root",
        brokerRoot,
        "--fingerprint",
        "smoke-check",
        "--idle-ms",
        "30000",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      },
    );
    activeChildren.add(child);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout.on("data", () => {});
    exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        activeChildren.delete(child);
        resolve({ code, signal, stderr: stderr.trim() });
      });
      child.once("error", (err) => {
        activeChildren.delete(child);
        resolve({ code: null, signal: null, stderr: err.message });
      });
    });

    const deadline = Date.now() + 5000;
    let socketReady = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const res = await exitPromise;
        throw new Error(
          `yuki-server broker exited prematurely (code=${String(res.code)}, signal=${String(res.signal)}): ${res.stderr}`,
        );
      }
      const sockPath = join(brokerRoot, "run", "agent-1.sock");
      const st = lstatSync(sockPath, { throwIfNoEntry: false });
      if (st?.isSocket()) {
        socketReady = true;
        break;
      }
      await sleep(25);
    }
    if (!socketReady) {
      throw new Error(
        `Timed out waiting for yuki-server broker socket in ${brokerRoot}${stderr ? `: ${stderr.trim()}` : ""}`,
      );
    }
    const exit = await stopChildCleanly(child, exitPromise, 5000);
    if (exit.code !== 0 && exit.signal !== "SIGTERM") {
      throw new Error(
        `yuki-server broker unclean exit (code=${String(exit.code)}, signal=${String(exit.signal)}): ${exit.stderr}`,
      );
    }
    if (child.pid && isPidAlive(child.pid)) {
      throw new Error(
        `yuki-server broker PID ${child.pid} still alive after stop`,
      );
    }
    return {
      version: versionLine,
      brokerSocketVerified: true,
      exitCode: exit.code,
      exitSignal: exit.signal,
    };
  } finally {
    if (
      child &&
      exitPromise &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      await stopChildCleanly(child, exitPromise, 2000).catch(() => {});
    }
    if (child) {
      activeChildren.delete(child);
    }
    rmSync(tempDir, { recursive: true, force: true });
    activeTempDirs.delete(tempDir);
    releaseSignals();
  }
}

/**
 * Minimal zero-dependency RFC 6455 masked client frame encoder (for smoke tests).
 */
function encodeWsClientFrame(opcode, payloadBuf) {
  const mask = randomBytes(4);
  const len = payloadBuf.length;
  let header = Buffer.alloc(0);
  if (len <= 125) {
    header = Buffer.alloc(6);
    header[0] = WS_FIN_BIT | (opcode & WS_OPCODE_MASK);
    header[1] = WS_MASK_BIT | len;
    mask.copy(header, 2);
  } else if (len <= 65_535) {
    header = Buffer.alloc(8);
    header[0] = WS_FIN_BIT | (opcode & WS_OPCODE_MASK);
    header[1] = WS_MASK_BIT | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = WS_FIN_BIT | (opcode & WS_OPCODE_MASK);
    header[1] = WS_MASK_BIT | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function decodeWsServerFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & WS_OPCODE_MASK;
    const masked = (b1 & WS_MASK_BIT) !== 0;
    let payloadLen = b1 & WS_LEN_MASK;
    let pos = offset + 2;
    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) {
        break;
      }
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) {
        break;
      }
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    if (masked) {
      pos += 4;
    }
    if (pos + payloadLen > buffer.length) {
      break;
    }
    const payload = buffer.subarray(pos, pos + payloadLen);
    frames.push({ opcode, payload: Buffer.from(payload) });
    offset = pos + payloadLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

/**
 * Perform a real RFC 6455 WebSocket Wire `hello` + `relay.status` round-trip
 * against `yuki-server host` using only Node built-ins (supports Bearer auth).
 */
export function wsWireHelloAndAuthStatus({
  port,
  authToken,
  timeoutMs = 8000,
}) {
  return new Promise((resolve, reject) => {
    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(`${wsKey}${WS_GUID}`)
      .digest("base64");

    let settled = false;
    let socket = null;
    let req = null;
    const timer = setTimeout(() => {
      finishError(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for WS Wire round-trip`,
        ),
      );
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      if (socket && !socket.destroyed) {
        try {
          socket.write(encodeWsClientFrame(WS_OP_CLOSE, Buffer.alloc(0)));
        } catch {
          // Ignore close write errors.
        }
        socket.destroy();
      }
      if (req && !req.destroyed) {
        req.destroy();
      }
    };

    const finishOk = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishError = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    req = http.request({
      host: "127.0.0.1",
      port,
      path: "/ws",
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": wsKey,
        Authorization: `Bearer ${authToken}`,
      },
    });

    req.on("error", finishError);
    req.on("response", (res) => {
      finishError(
        new Error(
          `Expected HTTP 101 Switching Protocols on /ws, got ${String(res.statusCode)}`,
        ),
      );
    });
    req.on("upgrade", (res, sock, head) => {
      socket = sock;
      const accept = res.headers["sec-websocket-accept"];
      if (accept !== expectedAccept) {
        finishError(
          new Error(
            `Invalid Sec-WebSocket-Accept header: expected ${expectedAccept}, got ${String(accept)}`,
          ),
        );
        return;
      }

      let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let helloFrame = null;

      const sendJson = (obj) => {
        const jsonBuf = Buffer.from(JSON.stringify(obj), "utf8");
        sock.write(encodeWsClientFrame(WS_OP_TEXT, jsonBuf));
      };

      const processBuffer = () => {
        const { frames, remaining } = decodeWsServerFrames(rxBuf);
        rxBuf = Buffer.from(remaining);
        for (const frame of frames) {
          if (frame.opcode === WS_OP_PING) {
            // Ping -> Pong
            sock.write(encodeWsClientFrame(WS_OP_PONG, frame.payload));
            continue;
          }
          if (frame.opcode === WS_OP_CLOSE) {
            finishError(
              new Error("WebSocket closed before relay.status reply"),
            );
            return;
          }
          if (frame.opcode !== WS_OP_TEXT) {
            continue;
          }
          let msg = null;
          try {
            msg = JSON.parse(frame.payload.toString("utf8"));
          } catch (error) {
            finishError(
              new Error(
                `Invalid JSON frame from host: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
            return;
          }
          if (msg.type === "hello") {
            helloFrame = msg;
            sendJson({
              op: "call",
              target: "relay",
              action: "status",
              requestId: "smoke-relay-status",
              args: {},
            });
          } else if (
            msg.type === "reply" &&
            msg.requestId === "smoke-relay-status"
          ) {
            if (!msg.ok) {
              finishError(
                new Error(
                  `relay.status failed: ${String(msg.error ?? "unknown")}`,
                ),
              );
              return;
            }
            finishOk({
              hello: helloFrame,
              relayStatus: msg.result,
            });
            return;
          }
        }
      };

      sock.on("data", (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        processBuffer();
      });
      sock.on("error", finishError);
      sock.on("close", () => {
        if (!settled) {
          finishError(new Error("WebSocket closed unexpectedly"));
        }
      });

      sendJson({ op: "hello", protocolVersion: 1 });
      if (rxBuf.length > 0) {
        processBuffer();
      }
    });
    req.end();
  });
}

function tryReadReadyFile(readyFile, expectedPid) {
  const st = lstatSync(readyFile, { throwIfNoEntry: false });
  if (!st || !st.isFile()) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(readyFile, "utf8").trim());
    if (
      parsed &&
      typeof parsed === "object" &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      parsed.port <= 65_535 &&
      parsed.pid === expectedPid
    ) {
      return { port: parsed.port, pid: parsed.pid };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Boot standalone `yuki-server host` in an isolated temp dir (NEVER touches `~/.yuki`),
 * verify `GET /up`, `GET /version`, WebSocket `hello` + `relay.status`, and clean `SIGTERM` exit.
 */
export async function runStandaloneHostSmoke({
  binPath,
  migrationsDir = join(repoRoot, "apps", "host", "src", "migrations"),
  env = process.env,
  readyTimeoutMs = 15_000,
} = {}) {
  if (!existsSync(binPath)) {
    throw new Error(`yuki-server binary not found at ${binPath}`);
  }
  if (!existsSync(migrationsDir)) {
    throw new Error(`migrationsDir not found at ${migrationsDir}`);
  }

  const releaseSignals = acquireSignalGuard();
  const tempDir = mkdtempSync(join(tmpdir(), "yuki-blood-host-smoke-"));
  activeTempDirs.add(tempDir);
  const dataDir = join(tempDir, "data");
  const readyFile = join(tempDir, "ready.json");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const authToken = `smoke-${randomBytes(16).toString("hex")}`;

  let child = null;
  let exitPromise = null;
  try {
    let stderr = "";
    const childEnv = {
      ...env,
      HOME: tempDir,
      XDG_CONFIG_HOME: join(tempDir, "xdg-config"),
      XDG_DATA_HOME: join(tempDir, "xdg-data"),
    };
    delete childEnv.YUKI_DATA_DIR;
    child = spawn(
      binPath,
      [
        "host",
        "--data-dir",
        dataDir,
        "--migrations-dir",
        migrationsDir,
        "--port",
        "0",
        "--ready-file",
        readyFile,
        "--auth-token",
        authToken,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      },
    );
    activeChildren.add(child);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout.on("data", () => {});
    exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        activeChildren.delete(child);
        resolve({ code, signal, stderr: stderr.trim() });
      });
      child.once("error", (err) => {
        activeChildren.delete(child);
        resolve({ code: null, signal: null, stderr: err.message });
      });
    });

    const deadline = Date.now() + readyTimeoutMs;
    let ready = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const res = await exitPromise;
        throw new Error(
          `yuki-server host exited before ready (code=${String(res.code)}, signal=${String(res.signal)}): ${res.stderr}`,
        );
      }
      ready = tryReadReadyFile(readyFile, child.pid);
      if (ready !== null) {
        break;
      }
      await sleep(25);
    }
    if (ready === null) {
      throw new Error(
        `Timed out after ${readyTimeoutMs}ms waiting for yuki-server host readiness${stderr ? `: ${stderr.trim()}` : ""}`,
      );
    }

    const baseUrl = `http://127.0.0.1:${ready.port}`;
    const upRes = await fetch(`${baseUrl}/up`, {
      signal: AbortSignal.timeout(5000),
    });
    if (upRes.status !== 200) {
      throw new Error(`GET /up returned HTTP ${upRes.status}`);
    }
    await upRes.text();

    const versionRes = await fetch(`${baseUrl}/version`, {
      headers: { authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(5000),
    });
    if (versionRes.status !== 200) {
      throw new Error(`GET /version returned HTTP ${versionRes.status}`);
    }
    const versionJson = await versionRes.json();
    if (versionJson.engine !== "blood") {
      throw new Error(
        `Expected /version engine="blood", got ${JSON.stringify(versionJson)}`,
      );
    }

    const wire = await wsWireHelloAndAuthStatus({
      port: ready.port,
      authToken,
    });
    const ops = Array.isArray(wire.hello?.ops) ? wire.hello.ops : [];
    const opNames = ops.map((o) =>
      o && typeof o.name === "string" ? o.name : "",
    );
    if (
      wire.hello?.protocolVersion !== 1 ||
      ops.length !== 326 ||
      !opNames.includes("relay.status")
    ) {
      throw new Error(
        `Unexpected WS hello frame: protocolVersion=${String(wire.hello?.protocolVersion)}, ops=${ops.length}`,
      );
    }
    if (
      !wire.relayStatus ||
      typeof wire.relayStatus !== "object" ||
      typeof wire.relayStatus.status !== "string"
    ) {
      throw new Error(
        `Unexpected relay.status result: ${JSON.stringify(wire.relayStatus)}`,
      );
    }

    const exit = await stopChildCleanly(child, exitPromise, 8000);
    if (exit.code !== 0) {
      throw new Error(
        `yuki-server host did not exit cleanly on SIGTERM (code=${String(exit.code)}, signal=${String(exit.signal)}): ${exit.stderr}`,
      );
    }
    if (child.pid && isPidAlive(child.pid)) {
      throw new Error(
        `yuki-server host PID ${child.pid} still alive after SIGTERM`,
      );
    }

    return {
      port: ready.port,
      pid: ready.pid,
      version: versionJson,
      opsCount: ops.length,
      relayStatus: wire.relayStatus,
      exitCode: exit.code,
    };
  } finally {
    if (
      child &&
      exitPromise &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      await stopChildCleanly(child, exitPromise, 3000).catch(() => {});
    }
    if (child) {
      activeChildren.delete(child);
    }
    rmSync(tempDir, { recursive: true, force: true });
    activeTempDirs.delete(tempDir);
    releaseSignals();
  }
}

export function formatSummaryTable(steps) {
  const rows = steps.map((s) => ({
    status: s.status,
    step: s.name,
    ms: `${s.durationMs}ms`,
    detail: s.detail,
  }));
  const wStatus = Math.max(6, ...rows.map((r) => r.status.length));
  const wStep = Math.max(4, ...rows.map((r) => r.step.length));
  const wMs = Math.max(4, ...rows.map((r) => r.ms.length));
  const header = `${"STATUS".padEnd(wStatus)}  ${"STEP".padEnd(wStep)}  ${"TIME".padStart(wMs)}  DETAIL`;
  const sep = `${"-".repeat(wStatus)}  ${"-".repeat(wStep)}  ${"-".repeat(wMs)}  ${"-".repeat(48)}`;
  const body = rows.map(
    (r) =>
      `${r.status.padEnd(wStatus)}  ${r.step.padEnd(wStep)}  ${r.ms.padStart(wMs)}  ${r.detail}`,
  );
  return [header, sep, ...body].join("\n");
}

export function formatLaunchCommands() {
  return [
    "Next — launch Yuki against Blood on this machine:",
    "  # 1. Full Yuki Host + Desktop/Web Client backed by Blood Broker (recommended today):",
    "  YUKI_BROKER_BACKEND=blood pnpm dev",
    "",
    "  # 2. Standalone Blood Host smoke (isolated temp data dir, zero ~/.yuki access):",
    '  YUKI_HOST_BACKEND=blood pnpm --filter @yuki/host serve --data-dir "$(mktemp -d)" --port 0',
  ].join("\n");
}

export async function runSmoke({
  platform = process.platform,
  arch = process.arch,
  allowLinux = false,
  skipBuild = false,
  binPath = null,
  env = process.env,
  log = console.log,
} = {}) {
  const steps = [];
  const record = async (name, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      steps.push({
        name,
        status: "PASS",
        durationMs: Date.now() - t0,
        detail: String(detail ?? "ok"),
      });
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      steps.push({
        name,
        status: "FAIL",
        durationMs: Date.now() - t0,
        detail: msg,
      });
      return false;
    }
  };

  // Step 1: Prerequisites
  const buildEnv = selectBuildEnv(platform, arch, env);
  const prereqOk = await record("prerequisites", () => {
    const report = checkPrerequisites({
      platform,
      arch,
      allowLinux,
      env: buildEnv,
    });
    if (!report.ok) {
      const failures = report.checks
        .filter((c) => !c.ok)
        .map((c) => `${c.name}: ${c.detail}${c.hint ? ` -> ${c.hint}` : ""}`);
      throw new Error(failures.join(" | "));
    }
    return report.checks.map((c) => `${c.name}=${c.detail}`).join("; ");
  });

  if (!prereqOk) {
    log(`\n${formatSummaryTable(steps)}\n`);
    return { ok: false, steps, binaryPath: null };
  }

  const exeName = platform === "win32" ? "yuki-server.exe" : "yuki-server";
  const resolvedBin =
    binPath ?? join(repoRoot, "native", "server", "dist", exeName);

  // Step 2: server:check + server:build
  if (skipBuild) {
    steps.push(
      {
        name: "server:check",
        status: "SKIP",
        durationMs: 0,
        detail: "--skip-build specified",
      },
      {
        name: "server:build",
        status: "SKIP",
        durationMs: 0,
        detail: `using ${resolvedBin}`,
      },
    );
  } else {
    const checkOk = await record("server:check", () => {
      execFileSync(
        process.execPath,
        [join(repoRoot, "scripts", "native.mjs"), "server:check"],
        { cwd: repoRoot, env: buildEnv, stdio: "inherit" },
      );
      return `BLOOD_CPU=${buildEnv.BLOOD_CPU} check + lint ok`;
    });
    if (!checkOk) {
      log(`\n${formatSummaryTable(steps)}\n`);
      return { ok: false, steps, binaryPath: resolvedBin };
    }
    const buildOk = await record("server:build", () => {
      execFileSync(
        process.execPath,
        [join(repoRoot, "scripts", "native.mjs"), "server:build", resolvedBin],
        { cwd: repoRoot, env: buildEnv, stdio: "inherit" },
      );
      const sizeMb = (statSync(resolvedBin).size / (1024 * 1024)).toFixed(2);
      return `${resolvedBin} (${sizeMb} MiB, BLOOD_CPU=${buildEnv.BLOOD_CPU})`;
    });
    if (!buildOk) {
      log(`\n${formatSummaryTable(steps)}\n`);
      return { ok: false, steps, binaryPath: resolvedBin };
    }
  }

  // Step 3: Dynamic linkage check
  const linkOk = await record("linkage", () => {
    const res = inspectBinaryLinkage(resolvedBin, { platform, env: buildEnv });
    if (!res.ok) {
      throw new Error(res.errors.join("; "));
    }
    return `clean (${res.libraries.join(", ")}; SQLite dlopen'd)`;
  });

  // Step 4: Version + Broker probe
  const brokerOk = await record("broker-smoke", async () => {
    const res = await probeBrokerBinary(resolvedBin, buildEnv);
    return `${res.version}; run/agent-1.sock verified; clean exit`;
  });

  // Step 5: Standalone host E2E in isolated temp dir
  const hostOk = await record("standalone-host", async () => {
    const res = await runStandaloneHostSmoke({
      binPath: resolvedBin,
      env: buildEnv,
    });
    return `engine=${res.version.engine} sqlite=${res.version.sqliteVersion} ws_hello_ops=${res.opsCount} relay.status=${String(res.relayStatus.status)} sigterm=0`;
  });

  const ok = prereqOk && linkOk && brokerOk && hostOk;
  log(`\n${formatSummaryTable(steps)}\n`);
  if (ok) {
    log(`${formatLaunchCommands()}\n`);
  }
  return { ok, steps, binaryPath: resolvedBin };
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  return resolvePath(import.meta.filename) === resolvePath(process.argv[1]);
}

if (isMainModule()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage: node scripts/blood-macos-smoke.mjs [options]

Options:
  --allow-linux   Allow running the smoke suite on Linux (for CI / local self-test)
  --skip-build    Skip scripts/native.mjs server:check and server:build
  --bin <path>    Path to an existing yuki-server binary
  -h, --help      Show this help message
`);
      process.exit(0);
    }
    const result = await runSmoke({
      allowLinux: opts.allowLinux,
      skipBuild: opts.skipBuild,
      binPath: opts.binPath,
    });
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(
      `blood-macos-smoke: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
