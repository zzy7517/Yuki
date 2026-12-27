/** Chromium executable discovery and read-only host diagnostics. */
import { execFile } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import process from "node:process";
import { isRecord } from "./json-guards";
import type {
  BrowserDoctorReport,
  ChromeDiscoverySource,
  CommandOutput,
  CommandRunner,
  DiagnosticIssue,
  PlatformKind,
} from "./types";

const WIN_VERSION_DIR_REGEX = /^\d+\.\d+\.\d+\.\d+$/u;
const WIN_VERSION_MANIFEST_REGEX = /^(\d+\.\d+\.\d+\.\d+)\.manifest$/iu;

export interface DiscoveryResult {
  readonly executablePath: string | null;
  readonly source: ChromeDiscoverySource;
}

export interface DiscoverChromeOptions {
  readonly executablePath?: string;
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly platform?: PlatformKind;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isExecutable?: (filePath: string) => boolean;
  readonly listDirectory?: (dirPath: string) => readonly string[];
  readonly isDirectory?: (dirPath: string) => boolean;
}

export interface ProbeEnvironmentOptions extends DiscoverChromeOptions {
  readonly runCommand?: CommandRunner;
  readonly fileExists?: (filePath: string) => boolean;
  readonly readTextFile?: (filePath: string) => string | null;
  readonly uid?: number | null;
}

export function detectPlatform(): PlatformKind {
  if (process.platform === "darwin") {
    return "darwin";
  }
  if (process.platform === "win32") {
    return "win32";
  }
  return "linux";
}

export function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  ...names: readonly string[]
): string {
  for (const name of names) {
    const direct = env[name];
    if (direct !== undefined && direct.trim().length > 0) {
      return direct.trim();
    }
  }
  const lowerWanted = new Set(names.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (
      lowerWanted.has(key.toLowerCase()) &&
      value !== undefined &&
      value.trim().length > 0
    ) {
      return value.trim();
    }
  }
  return "";
}

function joinPlatformPath(
  platform: PlatformKind,
  ...segments: readonly string[]
): string {
  return platform === "win32"
    ? win32.join(...segments)
    : posix.join(...segments);
}

function defaultIsExecutable(
  filePath: string,
  platform: PlatformKind,
): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    accessSync(
      filePath,
      platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function defaultListDirectory(dirPath: string): readonly string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadTextFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

async function defaultRunCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandOutput> {
  const output = await new Promise<CommandOutput>((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const rawCode = isRecord(error) ? error.code : undefined;
        const exitCode = typeof rawCode === "number" ? rawCode : 1;
        resolve({ exitCode, stdout, stderr });
      },
    );
  });
  return output;
}

function systemCandidates(
  platform: PlatformKind,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const candidates: string[] = [];
  const pathEnv = readEnvValue(env, "PATH", "Path");
  const pathDirs = pathEnv
    .split(platform === "win32" ? ";" : ":")
    .filter((entry) => entry.length > 0);

  if (platform === "linux") {
    const names = [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
      "microsoft-edge-stable",
    ];
    for (const dir of pathDirs) {
      for (const name of names) {
        candidates.push(joinPlatformPath(platform, dir, name));
      }
    }
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      joinPlatformPath(platform, homeDir, "bin", "chromium"),
      joinPlatformPath(platform, homeDir, ".local", "bin", "chromium"),
    );
    return candidates;
  }

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      joinPlatformPath(
        platform,
        homeDir,
        "Applications",
        "Google Chrome.app",
        "Contents",
        "MacOS",
        "Google Chrome",
      ),
      joinPlatformPath(
        platform,
        homeDir,
        "Applications",
        "Chromium.app",
        "Contents",
        "MacOS",
        "Chromium",
      ),
    );
    for (const dir of pathDirs) {
      candidates.push(
        joinPlatformPath(platform, dir, "google-chrome"),
        joinPlatformPath(platform, dir, "chromium"),
      );
    }
    return candidates;
  }

  // Windows
  const roots = [
    readEnvValue(env, "PROGRAMFILES", "ProgramFiles"),
    readEnvValue(env, "PROGRAMFILES(X86)", "ProgramFiles(x86)"),
    readEnvValue(env, "LOCALAPPDATA", "LocalAppData"),
  ].filter((value) => value.length > 0);
  for (const root of roots) {
    candidates.push(
      joinPlatformPath(
        platform,
        root,
        "Google",
        "Chrome",
        "Application",
        "chrome.exe",
      ),
      joinPlatformPath(platform, root, "Chromium", "Application", "chrome.exe"),
      joinPlatformPath(
        platform,
        root,
        "Microsoft",
        "Edge",
        "Application",
        "msedge.exe",
      ),
    );
  }
  for (const dir of pathDirs) {
    candidates.push(
      joinPlatformPath(platform, dir, "chrome.exe"),
      joinPlatformPath(platform, dir, "msedge.exe"),
    );
  }
  return candidates;
}

function findManagedBrowserBinary(
  browsersDir: string,
  platform: PlatformKind,
  isExecutable: (filePath: string) => boolean,
  listDirectory: (dirPath: string) => readonly string[],
  isDirectory: (dirPath: string) => boolean,
): string | null {
  let binaryNames: readonly string[] = ["chrome", "chromium"];
  if (platform === "win32") {
    binaryNames = ["chrome.exe", "chromium.exe"];
  } else if (platform === "darwin") {
    binaryNames = ["Google Chrome for Testing", "Chromium", "chrome"];
  }

  // Breadth-first bounded search (max depth 8 covers macOS `.app/Contents/MacOS/...`).
  const queue: { readonly dir: string; readonly depth: number }[] = [
    { dir: browsersDir, depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const entries = listDirectory(current.dir).toSorted().toReversed();
    for (const entry of entries) {
      const fullPath = joinPlatformPath(platform, current.dir, entry);
      if (isDirectory(fullPath)) {
        if (current.depth < 8) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (binaryNames.includes(entry) && isExecutable(fullPath)) {
        return fullPath;
      }
    }
  }
  return null;
}

export function discoverChromeExecutable(
  options: DiscoverChromeOptions = {},
): DiscoveryResult {
  const platform = options.platform ?? detectPlatform();
  const env = options.env ?? process.env;
  const homeDir =
    options.homeDir ??
    (readEnvValue(env, "HOME", "USERPROFILE", "UserProfile") || homedir());
  const isExecutable =
    options.isExecutable ??
    ((filePath: string): boolean => defaultIsExecutable(filePath, platform));
  const listDirectory = options.listDirectory ?? defaultListDirectory;
  const isDirectory = options.isDirectory ?? defaultIsDirectory;

  // 1. Explicit override
  if (
    options.executablePath !== undefined &&
    options.executablePath.trim().length > 0
  ) {
    const explicit = options.executablePath.trim();
    if (!isDirectory(explicit) && isExecutable(explicit)) {
      return { executablePath: explicit, source: "explicit" };
    }
    return { executablePath: null, source: "none" };
  }

  // 2. YUKI_CHROME_PATH environment variable
  const envPath = readEnvValue(env, "YUKI_CHROME_PATH");
  if (envPath.length > 0 && !isDirectory(envPath) && isExecutable(envPath)) {
    return { executablePath: envPath, source: "env" };
  }

  // 3. System Chrome / Chromium / Edge
  const seen = new Set<string>();
  for (const candidate of systemCandidates(platform, homeDir, env)) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (!isDirectory(candidate) && isExecutable(candidate)) {
      return { executablePath: candidate, source: "system" };
    }
  }

  // 4. Managed browsers directory (`<dataDir>/browsers/`, defaulting to `~/.yuki/browsers/`)
  const dataDir =
    options.dataDir ?? joinPlatformPath(platform, homeDir, ".yuki");
  const browsersDir = joinPlatformPath(platform, dataDir, "browsers");
  const managedBinary = findManagedBrowserBinary(
    browsersDir,
    platform,
    isExecutable,
    listDirectory,
    isDirectory,
  );
  if (managedBinary !== null) {
    return { executablePath: managedBinary, source: "managed" };
  }

  return { executablePath: null, source: "none" };
}

function compareDottedVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

async function probeWindowsBrowserVersion(
  executablePath: string,
  listDirectory: (dirPath: string) => readonly string[],
  runCommand: CommandRunner,
): Promise<{ readonly version: string | null; readonly hint?: string }> {
  const dir = win32.dirname(executablePath);
  const entries = listDirectory(dir);
  const versions: string[] = [];
  for (const entry of entries) {
    if (WIN_VERSION_DIR_REGEX.test(entry)) {
      versions.push(entry);
    } else {
      const manifestMatch = WIN_VERSION_MANIFEST_REGEX.exec(entry);
      if (manifestMatch?.[1] !== undefined) {
        versions.push(manifestMatch[1]);
      }
    }
  }
  if (versions.length > 0) {
    versions.sort(compareDottedVersions);
    const highest = versions.at(-1);
    if (highest !== undefined) {
      return { version: highest };
    }
  }

  // Avoid running GUI `chrome.exe --version` on Windows (produces empty stdout or flashes a window).
  // Base64-encode the path so special characters can never be interpreted by PowerShell.
  const encodedPath = Buffer.from(executablePath, "utf8").toString("base64");
  const psCommand = `(Get-Item -LiteralPath ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedPath}')))).VersionInfo.ProductVersion`;
  const psOut = await runCommand(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psCommand],
    5000,
  );
  const trimmed = psOut.stdout.trim();
  if (psOut.exitCode === 0 && trimmed.length > 0) {
    return { version: trimmed };
  }
  return {
    version: null,
    ...(psOut.stderr.trim().length > 0 ? { hint: psOut.stderr.trim() } : {}),
  };
}

export async function probeBrowserEnvironment(
  options: ProbeEnvironmentOptions = {},
): Promise<BrowserDoctorReport> {
  const platform = options.platform ?? detectPlatform();
  const runCommand = options.runCommand ?? defaultRunCommand;
  const listDirectory = options.listDirectory ?? defaultListDirectory;
  const fileExists = options.fileExists ?? existsSync;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const discovery = discoverChromeExecutable(options);
  const issues: DiagnosticIssue[] = [];
  let version: string | null = null;

  if (discovery.executablePath === null) {
    issues.push({
      severity: "error",
      code: "BROWSER_MISSING",
      message:
        "No Chromium, Google Chrome, or Microsoft Edge executable was found.",
      hint: "Set YUKI_CHROME_PATH or install Chromium/Chrome, or place Chrome for Testing under <dataDir>/browsers/.",
    });
  } else if (platform === "win32") {
    const winVer = await probeWindowsBrowserVersion(
      discovery.executablePath,
      listDirectory,
      runCommand,
    );
    if (winVer.version !== null) {
      version = winVer.version;
    } else {
      issues.push({
        severity: "warning",
        code: "VERSION_CHECK_FAILED",
        message: `Failed to query browser version from ${discovery.executablePath}.`,
        hint:
          winVer.hint ??
          "Verify Chrome/Edge installation metadata is accessible.",
      });
    }
  } else {
    const versionOut = await runCommand(
      discovery.executablePath,
      ["--version"],
      5000,
    );
    const trimmed = versionOut.stdout.trim();
    if (versionOut.exitCode === 0 && trimmed.length > 0) {
      version = trimmed;
    } else {
      issues.push({
        severity: "warning",
        code: "VERSION_CHECK_FAILED",
        message: `Failed to query browser version from ${discovery.executablePath}.`,
        hint:
          versionOut.stderr.trim() ||
          "Verify required shared libraries are installed.",
      });
    }
  }

  if (platform === "linux") {
    const fontCheck = await runCommand("fc-list", [":lang=zh"], 5000);
    if (fontCheck.exitCode !== 0 || fontCheck.stdout.trim().length === 0) {
      issues.push({
        severity: "warning",
        code: "MISSING_ZH_FONTS",
        message:
          "No Chinese fonts detected via `fc-list :lang=zh`; CJK text may render as tofu boxes.",
        hint: "Install a CJK font package such as `fonts-noto-cjk` or `noto-fonts-cjk`.",
      });
    }

    const inContainer =
      fileExists("/.dockerenv") || fileExists("/run/.containerenv");
    const usernsDisabled =
      readTextFile("/proc/sys/kernel/unprivileged_userns_clone")?.trim() ===
      "0";
    const apparmorRestricted =
      readTextFile(
        "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
      )?.trim() === "1";
    let uid: number | null = null;
    if (options.uid !== undefined) {
      uid = options.uid;
    } else if (typeof process.getuid === "function") {
      uid = process.getuid();
    }
    if (inContainer || usernsDisabled || apparmorRestricted || uid === 0) {
      issues.push({
        severity: "warning",
        code: "SANDBOX_HINT",
        message:
          "Detected container, root user, or restricted unprivileged user namespaces; Chromium sandbox startup may fail.",
        hint: "Enable user namespaces or pass `noSandbox: true` (or set `YUKI_CHROME_NO_SANDBOX=1`).",
      });
    }
  }

  const ok = !issues.some((issue) => issue.severity === "error");
  return {
    ok,
    platform,
    executablePath: discovery.executablePath,
    source: discovery.source,
    version,
    issues,
  };
}
