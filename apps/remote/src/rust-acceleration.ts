/*
 * Execution-machine management for optional Rust build acceleration (huacnlee/cargo).
 *
 * Runs identically on the primary host (local) and inside the SSH remote daemon (`apps/remote`),
 * keeping all binaries under Yuki's own private directory (`<toolRoot>/versions/<version>/cargo`).
 *
 * Guarantees:
 * - Never writes to `~/.cargo/bin/cargo`, never modifies `rustup`, never runs upstream install.sh,
 *   and never installs launchd/systemd guards.
 * - Never mutates `process.env`: session environments are constructed purely per session.
 * - Every download is SHA-256 verified against release `SHA256SUMS`, path-checked before tar
 *   extraction, and smoke-tested (`cargo -V` must report `huacnlee/cargo`) in a staging directory;
 *   any failure leaves the previous active version untouched.
 * - Disables fork background auto-updates (`CARGO_FORK_AUTO_UPDATE=0`) and default nightly
 *   Cranelift (`CARGO_DEV_CRANELIFT=0`).
 */
import type {
  RustCacheUsage,
  RustHostProbe,
  RustInstalledVersion,
  RustToolchainInfo,
} from "@eta/client-contracts";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import process from "node:process";
import { profileShell } from "./login-env";
import { libc as detectLibc } from "./self";

export const HUACNLEE_CARGO_REPO = "https://github.com/huacnlee/cargo";
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const STATE_FILE = "state.json";
const PROBE_TIMEOUT_MS = 5_000;
const LOGIN_PATH_TIMEOUT_MS = 2_500;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const LATEST_TIMEOUT_MS = 15_000;

export type RustAccelerationErrorCode =
  | "unsupported_platform"
  | "invalid_version"
  | "download_failed"
  | "checksum_mismatch"
  | "unsafe_archive"
  | "invalid_binary"
  | "rollback_unavailable"
  | "not_installed";

export class RustAccelerationError extends Error {
  constructor(
    readonly code: RustAccelerationErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RustAccelerationError";
  }
}

interface StoredState {
  activeVersion: string | null;
  previousVersion: string | null;
  installedVersions: RustInstalledVersion[];
}

export interface RustManagerOptions {
  /** Private directory where Yuki manages huacnlee/cargo versions (`<dataDir>/tools/cargo-fork`). */
  readonly toolRoot: string;
  /** Execution environment to inspect (never mutated). Defaults to `process.env`. */
  readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly home?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly libc?: string | null | undefined;
  readonly now?: (() => number) | undefined;
  /** Base repository URL for releases; defaults to `https://github.com/huacnlee/cargo`. */
  readonly repoUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  /** Disable or override login-shell PATH shadowing check (useful in tests). */
  readonly probeLoginShell?: boolean | undefined;
}

export interface ResolvedRustSessionEnv {
  readonly ok: true;
  readonly version: string;
  readonly binaryPath: string;
  readonly binDir: string;
  readonly cargoVersion: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly pathShadowed: boolean;
  readonly loginShellCargoPath: string | null;
}

export interface MissingRustSessionEnv {
  readonly ok: false;
  readonly reason: string;
}

export type RustSessionEnvResolution =
  | ResolvedRustSessionEnv
  | MissingRustSessionEnv;

const binaryNameFor = (platform: NodeJS.Platform): string =>
  platform === "win32" ? "cargo.exe" : "cargo";

/** Supported huacnlee/cargo release target triple for a machine. */
export function targetTripleFor(
  platform: NodeJS.Platform,
  arch: string,
  libc: string | null,
): { triple: string; ext: "tar.gz" | "zip" } | { unsupported: string } {
  if (platform === "darwin") {
    if (arch === "arm64") {
      return { triple: "aarch64-apple-darwin", ext: "tar.gz" };
    }
    if (arch === "x64") {
      return { triple: "x86_64-apple-darwin", ext: "tar.gz" };
    }
    return {
      unsupported: `macOS ${arch} is not supported by huacnlee/cargo releases.`,
    };
  }
  if (platform === "linux") {
    if (libc === "musl") {
      return {
        unsupported:
          "Linux musl is not supported by huacnlee/cargo prebuilt releases (glibc required).",
      };
    }
    if (arch === "x64") {
      return { triple: "x86_64-unknown-linux-gnu", ext: "tar.gz" };
    }
    if (arch === "arm64") {
      return { triple: "aarch64-unknown-linux-gnu", ext: "tar.gz" };
    }
    return {
      unsupported: `Linux ${arch} is not supported by huacnlee/cargo releases.`,
    };
  }
  if (platform === "win32") {
    if (arch === "x64") {
      return { triple: "x86_64-pc-windows-msvc", ext: "zip" };
    }
    return {
      unsupported: `Windows ${arch} is not supported by huacnlee/cargo releases.`,
    };
  }
  return {
    unsupported: `${platform} ${arch} is not supported by huacnlee/cargo releases.`,
  };
}

/** Parse release version such as `0.103.0-3` into comparable numeric tuple. */
export function parseForkReleaseVersion(
  raw: string,
): { semver: [number, number, number]; rev: number } | null {
  const clean = raw.trim().replace(/^v/, "");
  const cut = clean.indexOf("-");
  const semverPart = cut === -1 ? clean : clean.slice(0, cut);
  const revPart = cut === -1 ? "0" : clean.slice(cut + 1);
  const parts = semverPart.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) {
    return null;
  }
  if (!/^\d+$/.test(revPart)) {
    return null;
  }
  return {
    semver: [nums[0]!, nums[1]!, nums[2]!],
    rev: Number(revPart),
  };
}

export function isNewerForkVersion(latest: string, current: string): boolean {
  const a = parseForkReleaseVersion(latest);
  const b = parseForkReleaseVersion(current);
  if (a === null || b === null) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (a.semver[i]! !== b.semver[i]!) {
      return a.semver[i]! > b.semver[i]!;
    }
  }
  return a.rev > b.rev;
}

export function parseSha256Sums(sums: string, asset: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    if (match[2] === asset) {
      return match[1]!.toLowerCase();
    }
  }
  return null;
}

/** Prepend `binDir` onto `existingPath` without duplicates and without mutating anything. */
export function prependPathEntry(
  binDir: string,
  existingPath: string | undefined,
  sep = delimiter,
): string {
  const parts = (existingPath ?? "")
    .split(sep)
    .filter((entry) => entry !== "" && entry !== binDir);
  return [binDir, ...parts].join(sep);
}

/** Build the session-level environment overlay for an active huacnlee/cargo binary. */
export function buildRustAccelerationEnv(
  binaryPath: string,
  baseEnv: Readonly<NodeJS.ProcessEnv>,
  sep = delimiter,
): Readonly<Record<string, string>> {
  const binDir = dirname(binaryPath);
  return {
    PATH: prependPathEntry(binDir, baseEnv.PATH, sep),
    CARGO: binaryPath,
    CARGO_FORK_AUTO_UPDATE: "0",
    CARGO_DEV_CRANELIFT: "0",
    YUKI_RUST_CARGO: binaryPath,
  };
}

/** System prompt guidance for sessions where login shell profiles may reorder PATH. */
export function rustAccelerationPromptNote(
  binaryPath: string,
  pathShadowed: boolean,
): string {
  const binDir = dirname(binaryPath);
  return pathShadowed
    ? `Rust build acceleration (huacnlee/cargo) is enabled for this project at ${binaryPath} ($CARGO). Your login shell reorders PATH so bare \`cargo\` may resolve to stock Cargo; invoke \`"$CARGO"\` or run with \`PATH="${binDir}:$PATH"\` when running Cargo commands so shared worktree caching is used.`
    : `Rust build acceleration (huacnlee/cargo) is enabled for this project at ${binaryPath} ($CARGO, auto-update and nightly Cranelift disabled). If a subshell reorders PATH so \`command -v cargo\` differs from \`$CARGO\`, invoke \`"$CARGO"\` directly.`;
}

function runCommand(
  file: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    cwd?: string;
  } = {},
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}> {
  return new Promise((resolveRun) => {
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs ?? PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const err = error as NodeJS.ErrnoException & {
            code?: number | string;
          };
          if (err.code === "ENOENT") {
            resolveRun({
              code: null,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
              missing: true,
            });
            return;
          }
          resolveRun({
            code: typeof err.code === "number" ? err.code : 1,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            missing: false,
          });
          return;
        }
        resolveRun({
          code: 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          missing: false,
        });
      },
    );
  });
}

async function isExecutableFile(
  path: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() && !info.isSymbolicLink()) {
      return false;
    }
    await access(
      path,
      platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function isInsideDir(target: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function cargoHomeOf(env: Readonly<NodeJS.ProcessEnv>, home: string): string {
  const configured = env.CARGO_HOME?.trim();
  return configured && configured !== "" ? configured : join(home, ".cargo");
}

async function locateExecutableExcluding(
  name: string,
  env: Readonly<NodeJS.ProcessEnv>,
  home: string,
  platform: NodeJS.Platform,
  excludeRoot: string,
): Promise<string | null> {
  const exe = platform === "win32" ? `${name}.exe` : name;
  const dirs = (env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry !== "");
  const cargoBin = join(cargoHomeOf(env, home), "bin");
  if (!dirs.includes(cargoBin)) {
    dirs.push(cargoBin);
  }
  const seen = new Set<string>();
  for (const dir of dirs) {
    const resolvedDir = resolve(dir);
    if (seen.has(resolvedDir)) {
      continue;
    }
    seen.add(resolvedDir);
    if (isInsideDir(resolvedDir, excludeRoot)) {
      continue;
    }
    const candidate = join(dir, exe);
    if (await isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

async function readVersionLine(
  binaryPath: string | null,
  args: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<string | null> {
  if (binaryPath === null) {
    return null;
  }
  const run = await runCommand(binaryPath, args, {
    env: {
      ...env,
      CARGO_FORK_AUTO_UPDATE: "0",
      CARGO_DEV_CRANELIFT: "0",
    },
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (run.code !== 0) {
    return null;
  }
  const line = run.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return line === "" ? null : line;
}

async function dirSizeBytes(path: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    try {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        total += await dirSizeBytes(child);
      } else if (entry.isFile()) {
        const st = await lstat(child);
        total += st.size;
      }
    } catch {
      // Concurrent build/GC may remove temp files mid-walk; ignore disappeared entries.
    }
  }
  return total;
}

export async function measureRustCacheUsage(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  home = homedir(),
): Promise<RustCacheUsage> {
  const targetsPath = join(cargoHomeOf(env, home), "targets");
  let entries;
  try {
    entries = await readdir(targetsPath, { withFileTypes: true });
  } catch {
    return {
      path: targetsPath,
      exists: false,
      totalBytes: 0,
      sharedDepsBytes: 0,
      projectsBytes: 0,
      projectCount: 0,
    };
  }
  let sharedDepsBytes = 0;
  let projectsBytes = 0;
  let otherBytes = 0;
  let projectCount = 0;
  for (const entry of entries) {
    const child = join(targetsPath, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      const sz = await dirSizeBytes(child);
      if (entry.name === "shared-deps") {
        sharedDepsBytes += sz;
      } else {
        projectsBytes += sz;
        projectCount += 1;
      }
    } else if (entry.isFile()) {
      try {
        otherBytes += (await lstat(child)).size;
      } catch {
        // Disappeared during walk.
      }
    }
  }
  return {
    path: targetsPath,
    exists: true,
    totalBytes: sharedDepsBytes + projectsBytes + otherBytes,
    sharedDepsBytes,
    projectsBytes,
    projectCount,
  };
}

async function readState(toolRoot: string): Promise<StoredState> {
  try {
    const raw = JSON.parse(
      await readFile(join(toolRoot, STATE_FILE), "utf8"),
    ) as Partial<StoredState>;
    return {
      activeVersion:
        typeof raw.activeVersion === "string" && raw.activeVersion !== ""
          ? raw.activeVersion
          : null,
      previousVersion:
        typeof raw.previousVersion === "string" && raw.previousVersion !== ""
          ? raw.previousVersion
          : null,
      installedVersions: Array.isArray(raw.installedVersions)
        ? raw.installedVersions.filter(
            (one): one is RustInstalledVersion =>
              typeof one === "object" &&
              one !== null &&
              typeof one.version === "string" &&
              typeof one.sha256 === "string" &&
              typeof one.installedAt === "number",
          )
        : [],
    };
  } catch {
    return {
      activeVersion: null,
      previousVersion: null,
      installedVersions: [],
    };
  }
}

async function writeStateAtomic(
  toolRoot: string,
  state: StoredState,
): Promise<void> {
  await mkdir(toolRoot, { recursive: true, mode: 0o700 });
  const tmp = join(
    toolRoot,
    `.${STATE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, join(toolRoot, STATE_FILE));
}

function versionBinaryPath(
  toolRoot: string,
  version: string,
  platform: NodeJS.Platform,
): string {
  return join(toolRoot, "versions", version, binaryNameFor(platform));
}

async function sameFilePath(a: string, b: string): Promise<boolean> {
  const [ra, rb] = await Promise.all([
    realpath(a).catch(() => resolve(a)),
    realpath(b).catch(() => resolve(b)),
  ]);
  return ra === rb;
}

/**
 * Checks whether the machine's login shell reorders PATH such that bare `cargo`
 * resolves to a different binary than `activeBinaryPath`.
 */
export async function probeLoginShellPathShadowing(
  activeBinaryPath: string,
  env: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Promise<{ shadowed: boolean; loginShellCargoPath: string | null }> {
  if (platform === "win32") {
    return { shadowed: false, loginShellCargoPath: null };
  }
  const shell = profileShell(env);
  const binDir = dirname(activeBinaryPath);
  const injectedEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: prependPathEntry(binDir, env.PATH),
    YUKI_SHELL_PROBE: "1",
    ORCA_SHELL_PATH_PROBE: "1",
  };
  const marker = "__YUKI_RUST_CARGO_PROBE__";
  const base = shell.split("/").at(-1) ?? "";
  const args =
    base === "fish"
      ? [
          "-lc",
          `printf '%s' '${marker}'; command -s cargo 2>/dev/null; printf '%s' '${marker}'`,
        ]
      : [
          "-lc",
          `printf '%s' '${marker}'; command -v cargo 2>/dev/null || true; printf '%s' '${marker}'`,
        ];
  const run = await runCommand(shell, args, {
    env: injectedEnv,
    timeoutMs: LOGIN_PATH_TIMEOUT_MS,
  });
  if (run.missing || run.code !== 0) {
    return { shadowed: false, loginShellCargoPath: null };
  }
  const first = run.stdout.indexOf(marker);
  const second =
    first === -1 ? -1 : run.stdout.indexOf(marker, first + marker.length);
  if (first === -1 || second === -1) {
    return { shadowed: false, loginShellCargoPath: null };
  }
  const resolved = run.stdout.slice(first + marker.length, second).trim();
  if (resolved === "") {
    return { shadowed: false, loginShellCargoPath: null };
  }
  const matches = await sameFilePath(resolved, activeBinaryPath);
  return {
    shadowed: !matches,
    loginShellCargoPath: resolved,
  };
}

/** Resolve the latest huacnlee/cargo release tag from GitHub (or configured repo URL). */
export async function fetchLatestForkVersion(
  options: Pick<RustManagerOptions, "repoUrl" | "fetchImpl"> = {},
): Promise<string> {
  const repo = (options.repoUrl ?? HUACNLEE_CARGO_REPO).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  const latestUrl = `${repo}/releases/latest`;
  let response: Response;
  try {
    response = await fetcher(latestUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "yuki-rust-acceleration" },
      signal: AbortSignal.timeout(LATEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new RustAccelerationError(
      "download_failed",
      `Failed to query latest huacnlee/cargo release: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new RustAccelerationError(
      "download_failed",
      `Failed to query latest huacnlee/cargo release (HTTP ${response.status}).`,
    );
  }
  // Support both real GitHub redirects (.../releases/tag/v0.103.0-3) and mock JSON/text endpoints.
  const finalUrl = response.url || "";
  const fromUrl = /\/tag\/v?([^/?#]+)$/.exec(finalUrl)?.[1];
  let version = fromUrl ?? "";
  if (version === "") {
    const body = (await response.text()).trim();
    if (body.startsWith("{")) {
      try {
        const parsed = JSON.parse(body) as {
          tag_name?: unknown;
          version?: unknown;
        };
        const tag =
          typeof parsed.tag_name === "string"
            ? parsed.tag_name
            : typeof parsed.version === "string"
              ? parsed.version
              : "";
        version = tag.replace(/^v/, "");
      } catch {
        // Handled below.
      }
    } else if (VERSION_RE.test(body.replace(/^v/, ""))) {
      version = body.replace(/^v/, "");
    }
  } else {
    // Drain body cleanly when redirect landed on HTML page.
    await response.arrayBuffer().catch(() => undefined);
  }
  version = version.trim().replace(/^v/, "");
  if (!VERSION_RE.test(version)) {
    throw new RustAccelerationError(
      "invalid_version",
      `Unexpected huacnlee/cargo release version: ${version || "(empty)"}`,
    );
  }
  return version;
}

async function downloadBytes(
  url: string,
  fetcher: typeof fetch,
): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "yuki-rust-acceleration" },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    throw new RustAccelerationError(
      "download_failed",
      `Failed to download ${url}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new RustAccelerationError(
      "download_failed",
      `Failed to download ${url} (HTTP ${response.status}).`,
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

function hasUnsafeArchiveEntry(entries: readonly string[]): boolean {
  for (const raw of entries) {
    const entry = raw.trim();
    if (entry === "") {
      continue;
    }
    if (entry.startsWith("/") || entry.startsWith("\\")) {
      return true;
    }
    const normalized = entry.replaceAll("\\", "/");
    if (normalized.split("/").some((segment) => segment === "..")) {
      return true;
    }
  }
  return false;
}

async function extractVerifiedArchive(
  archivePath: string,
  ext: "tar.gz" | "zip",
  destDir: string,
): Promise<void> {
  if (ext === "tar.gz") {
    const list = await runCommand("tar", ["-tzf", archivePath], {
      timeoutMs: 30_000,
    });
    if (list.missing) {
      throw new RustAccelerationError(
        "download_failed",
        "Required command `tar` is missing on this machine.",
      );
    }
    if (list.code !== 0) {
      throw new RustAccelerationError(
        "unsafe_archive",
        `Failed to inspect archive: ${list.stderr.trim() || `exit ${list.code}`}`,
      );
    }
    if (hasUnsafeArchiveEntry(list.stdout.split(/\r?\n/))) {
      throw new RustAccelerationError(
        "unsafe_archive",
        "Release archive contains an unsafe path.",
      );
    }
    const unpacked = await runCommand(
      "tar",
      ["-xzf", archivePath, "-C", destDir],
      {
        timeoutMs: 30_000,
      },
    );
    if (unpacked.code !== 0) {
      throw new RustAccelerationError(
        "unsafe_archive",
        `Failed to extract archive: ${unpacked.stderr.trim() || `exit ${unpacked.code}`}`,
      );
    }
    return;
  }
  const unpacked = await runCommand(
    "tar",
    ["-xf", archivePath, "-C", destDir],
    {
      timeoutMs: 30_000,
    },
  );
  if (unpacked.code !== 0) {
    throw new RustAccelerationError(
      "unsafe_archive",
      `Failed to extract archive: ${unpacked.stderr.trim() || `exit ${unpacked.code}`}`,
    );
  }
}

async function verifyForkBinary(
  binaryPath: string,
  env: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Promise<string> {
  if (!(await isExecutableFile(binaryPath, platform))) {
    throw new RustAccelerationError(
      "invalid_binary",
      `Cargo binary is missing or not executable at ${binaryPath}.`,
    );
  }
  const versionLine = await readVersionLine(binaryPath, ["-V"], env);
  if (versionLine === null || !versionLine.includes("huacnlee/cargo")) {
    throw new RustAccelerationError(
      "invalid_binary",
      `Downloaded binary did not report huacnlee/cargo on \`cargo -V\`${versionLine ? ` (got: ${versionLine})` : ""}.`,
    );
  }
  return versionLine;
}

/** Detect official Rust toolchain, managed huacnlee/cargo state, cache usage, and PATH risks. */
export async function detectRustAcceleration(
  options: RustManagerOptions & { readonly checkLatest?: boolean | undefined },
): Promise<RustHostProbe> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const libcValue = options.libc !== undefined ? options.libc : detectLibc();
  const now = options.now ?? Date.now;
  const tripleInfo = targetTripleFor(platform, arch, libcValue);
  const supported = "triple" in tripleInfo;

  const state = await readState(options.toolRoot);
  const existingInstalled: RustInstalledVersion[] = [];
  for (const item of state.installedVersions) {
    const bin = versionBinaryPath(options.toolRoot, item.version, platform);
    if (await isExecutableFile(bin, platform)) {
      existingInstalled.push(item);
    }
  }

  let activeVersion: string | null = null;
  let activeBinaryPath: string | null = null;
  let activeBinDir: string | null = null;
  let activeCargoVersion: string | null = null;
  if (state.activeVersion !== null) {
    const candidate = versionBinaryPath(
      options.toolRoot,
      state.activeVersion,
      platform,
    );
    if (await isExecutableFile(candidate, platform)) {
      const ver = await readVersionLine(candidate, ["-V"], env);
      if (ver !== null && ver.includes("huacnlee/cargo")) {
        activeVersion = state.activeVersion;
        activeBinaryPath = candidate;
        activeBinDir = dirname(candidate);
        activeCargoVersion = ver;
      }
    }
  }

  const previousVersion =
    state.previousVersion !== null &&
    state.previousVersion !== activeVersion &&
    existingInstalled.some((one) => one.version === state.previousVersion)
      ? state.previousVersion
      : (existingInstalled.find((one) => one.version !== activeVersion)
          ?.version ?? null);

  const [cargoPath, rustcPath, rustupPath, cache] = await Promise.all([
    locateExecutableExcluding("cargo", env, home, platform, options.toolRoot),
    locateExecutableExcluding("rustc", env, home, platform, options.toolRoot),
    locateExecutableExcluding("rustup", env, home, platform, options.toolRoot),
    measureRustCacheUsage(env, home),
  ]);
  const [cargoVersion, rustcVersion, rustupVersion] = await Promise.all([
    readVersionLine(cargoPath, ["-V"], env),
    readVersionLine(rustcPath, ["-V"], env),
    readVersionLine(rustupPath, ["--version"], env),
  ]);
  const official: RustToolchainInfo = {
    cargoPath,
    cargoVersion,
    rustcPath,
    rustcVersion,
    rustupPath,
    rustupVersion,
  };

  let latestVersion: string | null = null;
  let checkedAt: number | null = null;
  if (options.checkLatest === true && supported) {
    try {
      latestVersion = await fetchLatestForkVersion(options);
      checkedAt = now();
    } catch {
      latestVersion = null;
    }
  }
  const updateAvailable =
    latestVersion !== null &&
    activeVersion !== null &&
    isNewerForkVersion(latestVersion, activeVersion);

  let pathShadowed = false;
  let loginShellCargoPath: string | null = null;
  if (activeBinaryPath !== null && options.probeLoginShell !== false) {
    const shadow = await probeLoginShellPathShadowing(
      activeBinaryPath,
      env,
      platform,
    );
    pathShadowed = shadow.shadowed;
    loginShellCargoPath = shadow.loginShellCargoPath;
  }

  return {
    supported,
    unsupportedReason:
      "unsupported" in tripleInfo ? tripleInfo.unsupported : null,
    platform,
    arch,
    libc: libcValue,
    targetTriple: "triple" in tripleInfo ? tripleInfo.triple : null,
    toolRoot: options.toolRoot,
    installed: activeVersion !== null,
    activeVersion,
    activeBinaryPath,
    activeBinDir,
    activeCargoVersion,
    previousVersion,
    installedVersions: existingInstalled,
    latestVersion,
    updateAvailable,
    checkedAt,
    official,
    cache,
    pathShadowed,
    loginShellCargoPath,
  };
}

/**
 * Download, verify (SHA256SUMS + safe archive + `cargo -V` smoke test), and activate
 * a huacnlee/cargo release inside `<toolRoot>/versions/<version>/cargo`.
 * Any verification failure deletes staging files and preserves the existing active version.
 */
export async function installRustAcceleration(
  options: RustManagerOptions & { readonly version?: string | undefined },
): Promise<RustHostProbe> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const libcValue = options.libc !== undefined ? options.libc : detectLibc();
  const now = options.now ?? Date.now;
  const fetcher = options.fetchImpl ?? fetch;
  const repo = (options.repoUrl ?? HUACNLEE_CARGO_REPO).replace(/\/+$/, "");

  const tripleInfo = targetTripleFor(platform, arch, libcValue);
  if ("unsupported" in tripleInfo) {
    throw new RustAccelerationError(
      "unsupported_platform",
      tripleInfo.unsupported,
    );
  }

  const requested = options.version?.trim().replace(/^v/, "");
  const version =
    requested && requested !== "" && requested !== "latest"
      ? requested
      : await fetchLatestForkVersion(options);
  if (!VERSION_RE.test(version)) {
    throw new RustAccelerationError(
      "invalid_version",
      `Invalid huacnlee/cargo version "${version}".`,
    );
  }

  const asset = `cargo-${version}-${tripleInfo.triple}.${tripleInfo.ext}`;
  const baseUrl = `${repo}/releases/download/v${version}`;

  await mkdir(options.toolRoot, { recursive: true, mode: 0o700 });
  const staging = join(
    options.toolRoot,
    `.staging-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  const unpackedDir = join(staging, "unpacked");
  await mkdir(unpackedDir, { recursive: true, mode: 0o700 });

  try {
    const [archiveBytes, sumsBytes] = await Promise.all([
      downloadBytes(`${baseUrl}/${asset}`, fetcher),
      downloadBytes(`${baseUrl}/SHA256SUMS`, fetcher),
    ]);
    const expected = parseSha256Sums(sumsBytes.toString("utf8"), asset);
    if (expected === null || !SHA256_RE.test(expected)) {
      throw new RustAccelerationError(
        "checksum_mismatch",
        `Missing or invalid SHA-256 entry for ${asset} in SHA256SUMS.`,
      );
    }
    const actual = createHash("sha256").update(archiveBytes).digest("hex");
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      throw new RustAccelerationError(
        "checksum_mismatch",
        `SHA-256 mismatch for ${asset}: expected ${expected}, got ${actual}. Previous version was kept.`,
      );
    }

    const archivePath = join(staging, asset);
    await writeFile(archivePath, archiveBytes);
    await extractVerifiedArchive(archivePath, tripleInfo.ext, unpackedDir);

    const binaryName = binaryNameFor(platform);
    const extractedBinary = join(unpackedDir, binaryName);
    if (platform !== "win32") {
      await chmod(extractedBinary, 0o755).catch(() => undefined);
    }
    const cargoVersion = await verifyForkBinary(extractedBinary, env, platform);

    const versionDir = join(options.toolRoot, "versions", version);
    await mkdir(versionDir, { recursive: true, mode: 0o755 });
    const targetBinary = join(versionDir, binaryName);
    const stagedTarget = join(
      versionDir,
      `.${binaryName}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    await rename(extractedBinary, stagedTarget);
    if (platform !== "win32") {
      await chmod(stagedTarget, 0o755);
    }
    await rename(stagedTarget, targetBinary);

    const prevState = await readState(options.toolRoot);
    const previousVersion =
      prevState.activeVersion !== null && prevState.activeVersion !== version
        ? prevState.activeVersion
        : prevState.previousVersion !== version
          ? prevState.previousVersion
          : null;
    const entry: RustInstalledVersion = {
      version,
      sha256: actual.toLowerCase(),
      installedAt: now(),
      cargoVersion,
    };
    const installedVersions = [
      entry,
      ...prevState.installedVersions.filter((one) => one.version !== version),
    ];
    await writeStateAtomic(options.toolRoot, {
      activeVersion: version,
      previousVersion,
      installedVersions,
    });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }

  return await detectRustAcceleration(options);
}

/** Update to the latest (or requested) huacnlee/cargo version, keeping the old version on failure. */
export async function updateRustAcceleration(
  options: RustManagerOptions & { readonly version?: string | undefined },
): Promise<{ probe: RustHostProbe; changed: boolean }> {
  const before = await readState(options.toolRoot);
  const requested = options.version?.trim().replace(/^v/, "");
  const targetVersion =
    requested && requested !== "" && requested !== "latest"
      ? requested
      : await fetchLatestForkVersion(options);
  if (
    before.activeVersion === targetVersion &&
    (await isExecutableFile(
      versionBinaryPath(
        options.toolRoot,
        targetVersion,
        options.platform ?? process.platform,
      ),
      options.platform ?? process.platform,
    ))
  ) {
    const probe = await detectRustAcceleration(options);
    return {
      probe: {
        ...probe,
        latestVersion: targetVersion,
        updateAvailable: false,
        checkedAt: (options.now ?? Date.now)(),
      },
      changed: false,
    };
  }
  const probe = await installRustAcceleration({
    ...options,
    version: targetVersion,
  });
  return {
    probe: {
      ...probe,
      latestVersion: targetVersion,
      updateAvailable: false,
      checkedAt: (options.now ?? Date.now)(),
    },
    changed: true,
  };
}

/** Roll back to the previous (or specified) installed version after re-verifying its binary. */
export async function rollbackRustAcceleration(
  options: RustManagerOptions & { readonly version?: string | undefined },
): Promise<RustHostProbe> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const state = await readState(options.toolRoot);
  const target =
    options.version?.trim().replace(/^v/, "") ||
    state.previousVersion ||
    state.installedVersions.find((one) => one.version !== state.activeVersion)
      ?.version ||
    null;
  if (target === null || target === state.activeVersion) {
    throw new RustAccelerationError(
      "rollback_unavailable",
      "No previous huacnlee/cargo version is available to roll back to.",
    );
  }
  const targetBinary = versionBinaryPath(options.toolRoot, target, platform);
  await verifyForkBinary(targetBinary, env, platform);
  await writeStateAtomic(options.toolRoot, {
    activeVersion: target,
    previousVersion: state.activeVersion,
    installedVersions: state.installedVersions,
  });
  return await detectRustAcceleration(options);
}

/**
 * Uninstall all Yuki-managed huacnlee/cargo versions on this machine.
 * Never modifies official `~/.cargo/bin/cargo` or `rustup`.
 */
export async function uninstallRustAcceleration(
  options: RustManagerOptions & { readonly removeCache?: boolean | undefined },
): Promise<RustHostProbe> {
  await rm(options.toolRoot, { recursive: true, force: true }).catch(
    () => undefined,
  );
  if (options.removeCache === true) {
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    const targetsPath = join(cargoHomeOf(env, home), "targets");
    await rm(targetsPath, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
  return await detectRustAcceleration(options);
}

/**
 * Resolve session-level environment injection on the execution machine.
 * Pure: reads disk & env, never mutates `process.env`.
 */
export async function resolveRustSessionEnv(
  options: RustManagerOptions,
): Promise<RustSessionEnvResolution> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const state = await readState(options.toolRoot);
  if (state.activeVersion === null) {
    return {
      ok: false,
      reason: "huacnlee/cargo is not installed on this host.",
    };
  }
  const binaryPath = versionBinaryPath(
    options.toolRoot,
    state.activeVersion,
    platform,
  );
  if (!(await isExecutableFile(binaryPath, platform))) {
    return {
      ok: false,
      reason: `Managed huacnlee/cargo ${state.activeVersion} binary is missing at ${binaryPath}.`,
    };
  }
  const cargoVersion =
    state.installedVersions.find((one) => one.version === state.activeVersion)
      ?.cargoVersion ?? null;
  let pathShadowed = false;
  let loginShellCargoPath: string | null = null;
  if (options.probeLoginShell !== false) {
    const shadow = await probeLoginShellPathShadowing(
      binaryPath,
      env,
      platform,
    );
    pathShadowed = shadow.shadowed;
    loginShellCargoPath = shadow.loginShellCargoPath;
  }
  return {
    ok: true,
    version: state.activeVersion,
    binaryPath,
    binDir: dirname(binaryPath),
    cargoVersion,
    env: buildRustAccelerationEnv(binaryPath, env),
    pathShadowed,
    loginShellCargoPath,
  };
}
