/**
 * Chromium binary discovery, environment self-diagnostics (`doctor` / `probe`),
 * managed headless process lifecycle, and loopback Chrome attach resolution.
 */

import { type ChildProcess, execFile, spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve as resolvePath } from "node:path";
import process from "node:process";
import { BrowserEngineError } from "./errors";
import { isRecord, readString } from "./json-guards";
import {
  assertLoopbackWebSocketUrl,
  parseLoopbackAttachTarget,
} from "./security";
import type {
  AttachOptions,
  BrowserDoctorReport,
  ChromeDiscoverySource,
  CommandOutput,
  CommandRunner,
  DiagnosticIssue,
  FetchLike,
  ManagedLaunchOptions,
  PlatformKind,
} from "./types";

export const MANDATORY_PROXY_BYPASS_LIST =
  "<-loopback>;localhost;127.0.0.1;[::1]";

const DEVTOOLS_WS_REGEX = /DevTools listening on (ws:\/\/[^\s]+)/u;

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

export interface ManagedBrowserProcess {
  readonly wsUrl: string;
  readonly pid: number | undefined;
  readonly executablePath: string;
  readonly userDataDir: string;
  onExit(
    handler: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): () => void;
  close(): Promise<void>;
}

export interface ResolvedAttachEndpoint {
  readonly wsUrl: string;
  readonly browserVersion?: string;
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

function defaultIsExecutable(
  filePath: string,
  platform: PlatformKind,
): boolean {
  try {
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
  const pathEnv = env.PATH ?? env.Path ?? "";
  const pathDirs = pathEnv
    .split(platform === "win32" ? ";" : delimiter)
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
        candidates.push(join(dir, name));
      }
    }
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      join(homeDir, "bin", "chromium"),
      join(homeDir, ".local", "bin", "chromium"),
    );
    return candidates;
  }

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      join(
        homeDir,
        "Applications",
        "Google Chrome.app",
        "Contents",
        "MacOS",
        "Google Chrome",
      ),
      join(
        homeDir,
        "Applications",
        "Chromium.app",
        "Contents",
        "MacOS",
        "Chromium",
      ),
    );
    for (const dir of pathDirs) {
      candidates.push(join(dir, "google-chrome"), join(dir, "chromium"));
    }
    return candidates;
  }

  // Windows
  const roots = [
    env.PROGRAMFILES,
    env["PROGRAMFILES(X86)"],
    env.LOCALAPPDATA,
  ].filter((value): value is string => value !== undefined && value.length > 0);
  for (const root of roots) {
    candidates.push(
      join(root, "Google", "Chrome", "Application", "chrome.exe"),
      join(root, "Chromium", "Application", "chrome.exe"),
      join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  }
  for (const dir of pathDirs) {
    candidates.push(join(dir, "chrome.exe"), join(dir, "msedge.exe"));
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

  // Breadth-first bounded search (max depth 5) inside `<dataDir>/browsers/`.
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
      const fullPath = join(current.dir, entry);
      if (binaryNames.includes(entry) && isExecutable(fullPath)) {
        return fullPath;
      }
      if (current.depth < 5 && isDirectory(fullPath)) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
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
  const homeDir = options.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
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
    if (isExecutable(explicit)) {
      return { executablePath: explicit, source: "explicit" };
    }
    return { executablePath: null, source: "none" };
  }

  // 2. YUKI_CHROME_PATH environment variable
  const envPath = env.YUKI_CHROME_PATH?.trim();
  if (envPath !== undefined && envPath.length > 0 && isExecutable(envPath)) {
    return { executablePath: envPath, source: "env" };
  }

  // 3. System Chrome / Chromium / Edge
  const seen = new Set<string>();
  for (const candidate of systemCandidates(platform, homeDir, env)) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (isExecutable(candidate)) {
      return { executablePath: candidate, source: "system" };
    }
  }

  // 4. Managed browsers directory (`<dataDir>/browsers/`, defaulting to `~/.yuki/browsers/`)
  const dataDir = options.dataDir ?? join(homeDir, ".yuki");
  const browsersDir = join(dataDir, "browsers");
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

export async function probeBrowserEnvironment(
  options: ProbeEnvironmentOptions = {},
): Promise<BrowserDoctorReport> {
  const platform = options.platform ?? detectPlatform();
  const runCommand = options.runCommand ?? defaultRunCommand;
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
    const usernsContent = readTextFile(
      "/proc/sys/kernel/unprivileged_userns_clone",
    );
    const usernsDisabled = usernsContent?.trim() === "0";
    let uid: number | null = null;
    if (options.uid !== undefined) {
      uid = options.uid;
    } else if (typeof process.getuid === "function") {
      uid = process.getuid();
    }
    if (inContainer || usernsDisabled || uid === 0) {
      issues.push({
        severity: "warning",
        code: "SANDBOX_HINT",
        message:
          "Detected container, root user, or disabled unprivileged user namespaces; Chromium sandbox startup may fail.",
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

export function buildProxyArgs(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const httpProxy = (env.http_proxy ?? env.HTTP_PROXY ?? "").trim();
  const httpsProxy = (env.https_proxy ?? env.HTTPS_PROXY ?? "").trim();
  const allProxy = (env.all_proxy ?? env.ALL_PROXY ?? "").trim();

  let proxyServer = "";
  if (httpProxy.length > 0 && httpsProxy.length > 0) {
    proxyServer =
      httpProxy === httpsProxy
        ? httpProxy
        : `http=${httpProxy};https=${httpsProxy}`;
  } else if (httpsProxy.length > 0) {
    proxyServer = httpsProxy;
  } else if (httpProxy.length > 0) {
    proxyServer = httpProxy;
  } else if (allProxy.length > 0) {
    proxyServer = allProxy;
  }

  if (proxyServer.length === 0) {
    return [];
  }

  const rawNoProxy = (env.no_proxy ?? env.NO_PROXY ?? "").trim();
  const extraBypass = rawNoProxy
    .split(/[;,]/u)
    .map((item) => item.trim())
    .filter(
      (item) =>
        item.length > 0 &&
        item !== "localhost" &&
        item !== "127.0.0.1" &&
        item !== "::1" &&
        item !== "[::1]" &&
        item !== "<-loopback>",
    );

  const bypassList =
    extraBypass.length > 0
      ? `${MANDATORY_PROXY_BYPASS_LIST};${extraBypass.join(";")}`
      : MANDATORY_PROXY_BYPASS_LIST;

  return [`--proxy-server=${proxyServer}`, `--proxy-bypass-list=${bypassList}`];
}

export interface ManagedLaunchArgsInput {
  readonly userDataDir: string;
  readonly platform?: PlatformKind;
  readonly headless?: boolean;
  readonly noSandbox?: boolean;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function buildManagedLaunchArgs(
  input: ManagedLaunchArgsInput,
): string[] {
  const platform = input.platform ?? detectPlatform();
  const env = input.env ?? process.env;
  const headless = input.headless ?? true;
  const noSandbox =
    input.noSandbox === true || env.YUKI_CHROME_NO_SANDBOX === "1";

  const args: string[] = [];

  if (headless) {
    // Native new headless mode works on Linux without Xvfb/X11.
    args.push("--headless=new");
  }

  args.push(
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${input.userDataDir}`,
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-ipc-flooding-protection",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-component-update",
    "--disable-popup-blocking",
    "--disable-breakpad",
    "--password-store=basic",
  );

  if (platform === "darwin") {
    args.push("--use-mock-keychain");
  }

  if (noSandbox) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }

  args.push(...buildProxyArgs(env));

  if (input.extraArgs !== undefined && input.extraArgs.length > 0) {
    args.push(...input.extraArgs);
  }

  args.push("about:blank");
  return args;
}

export function resolveProfileDirectory(
  dataDir: string,
  profileName: string,
): string {
  const safeName = profileName.trim();
  if (
    safeName.length === 0 ||
    safeName.includes("/") ||
    safeName.includes("\\") ||
    safeName.includes("..")
  ) {
    throw new BrowserEngineError(
      "BROWSER_LAUNCH_FAILED",
      `Invalid browser profile name: "${profileName}".`,
    );
  }
  return resolvePath(dataDir, "browser-profiles", safeName);
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(killTimer);
      child.off("exit", finish);
      child.off("close", finish);
      resolve();
    };
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited race
      }
      finish();
    }, 3000);
    killTimer.unref();

    child.once("exit", finish);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

export async function launchManagedChromium(
  options: ManagedLaunchOptions = {},
): Promise<ManagedBrowserProcess> {
  const platform = detectPlatform();
  const env = options.env ?? process.env;
  const homeDir = env.HOME ?? env.USERPROFILE ?? homedir();
  const dataDir = options.dataDir ?? join(homeDir, ".yuki");
  const profileName = options.profileName ?? "default";
  const userDataDir = resolveProfileDirectory(dataDir, profileName);
  const launchTimeoutMs = options.launchTimeoutMs ?? 15_000;

  const discovery = discoverChromeExecutable({
    ...(options.executablePath !== undefined
      ? { executablePath: options.executablePath }
      : {}),
    dataDir,
    homeDir,
    platform,
    env,
  });

  if (discovery.executablePath === null) {
    throw new BrowserEngineError(
      "BROWSER_NOT_FOUND",
      "Could not locate a Chromium/Chrome/Edge executable. Set YUKI_CHROME_PATH or install Chromium.",
    );
  }

  mkdirSync(userDataDir, { recursive: true });

  const args = buildManagedLaunchArgs({
    userDataDir,
    platform,
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.noSandbox !== undefined
      ? { noSandbox: options.noSandbox }
      : {}),
    ...(options.extraArgs !== undefined
      ? { extraArgs: options.extraArgs }
      : {}),
    env,
  });

  const child = spawn(discovery.executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env },
  });

  const stderrLines: string[] = [];
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let settled = false;
    let stderrBuffer = "";

    const cleanup = (): void => {
      clearTimeout(timer);
      child.stderr.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
    };

    const fail = (error: BrowserEngineError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      void terminateChildProcess(child);
      reject(error);
    };

    const onStderr = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrBuffer += text;
      const lines = stderrBuffer.split(/\r?\n/u);
      stderrBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (stderrLines.length < 40) {
          stderrLines.push(line);
        }
        const match = DEVTOOLS_WS_REGEX.exec(line);
        const matchedUrl = match?.[1];
        if (matchedUrl !== undefined) {
          try {
            const safeWs = assertLoopbackWebSocketUrl(matchedUrl);
            if (!settled) {
              settled = true;
              cleanup();
              resolve(safeWs);
            }
          } catch (error: unknown) {
            fail(
              new BrowserEngineError(
                "BROWSER_LAUNCH_FAILED",
                `Chromium emitted a non-loopback DevTools endpoint: ${matchedUrl}`,
                { cause: error },
              ),
            );
          }
        }
      }
    };

    const onError = (error: Error): void => {
      fail(
        new BrowserEngineError(
          "BROWSER_LAUNCH_FAILED",
          `Failed to spawn Chromium (${discovery.executablePath ?? "unknown"}): ${error.message}`,
          { cause: error },
        ),
      );
    };

    const onExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      const detail = stderrLines.slice(-10).join("\n");
      fail(
        new BrowserEngineError(
          "BROWSER_LAUNCH_FAILED",
          `Chromium exited before DevTools became ready (code=${String(code)}, signal=${String(signal)}).${detail.length > 0 ? `\n${detail}` : ""}`,
        ),
      );
    };

    const timer = setTimeout(() => {
      fail(
        new BrowserEngineError(
          "BROWSER_LAUNCH_FAILED",
          `Timed out after ${String(launchTimeoutMs)}ms waiting for Chromium DevTools endpoint.`,
        ),
      );
    }, launchTimeoutMs);
    timer.unref();

    child.stderr.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });

  // Drain stdout/stderr after startup so pipes never block Chromium.
  child.stdout.resume();
  child.stderr.resume();

  const exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >();
  child.on("exit", (code, signal) => {
    for (const listener of exitListeners) {
      listener(code, signal);
    }
  });

  return {
    wsUrl,
    pid: child.pid,
    executablePath: discovery.executablePath,
    userDataDir,
    onExit(handler): () => void {
      exitListeners.add(handler);
      return (): void => {
        exitListeners.delete(handler);
      };
    },
    async close(): Promise<void> {
      await terminateChildProcess(child);
    },
  };
}

export async function resolveAttachEndpoint(
  options: AttachOptions,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<ResolvedAttachEndpoint> {
  const parsed = parseLoopbackAttachTarget(options.target);
  if (parsed.kind === "ws") {
    return { wsUrl: parsed.url };
  }

  const timeoutMs = options.connectTimeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  timer.unref();

  try {
    const versionUrl = `${parsed.url}/json/version`;
    const response = await fetchImpl(versionUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new BrowserEngineError(
        "ATTACH_FAILED",
        `Chrome DevTools endpoint returned HTTP ${String(response.status)} at ${versionUrl}.`,
      );
    }
    const rawBody = await response.text();
    let parsedJson: unknown = null;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch (error: unknown) {
      throw new BrowserEngineError(
        "ATTACH_FAILED",
        `Invalid JSON from ${versionUrl}.`,
        { cause: error },
      );
    }
    if (!isRecord(parsedJson)) {
      throw new BrowserEngineError(
        "ATTACH_FAILED",
        `Unexpected /json/version payload from ${versionUrl}.`,
      );
    }
    const wsRaw = readString(parsedJson, "webSocketDebuggerUrl");
    if (wsRaw === undefined || wsRaw.length === 0) {
      throw new BrowserEngineError(
        "ATTACH_FAILED",
        `Missing webSocketDebuggerUrl in ${versionUrl} response.`,
      );
    }
    const safeWs = assertLoopbackWebSocketUrl(wsRaw);
    const browserVersion = readString(parsedJson, "Browser");
    return browserVersion !== undefined
      ? { wsUrl: safeWs, browserVersion }
      : { wsUrl: safeWs };
  } catch (error: unknown) {
    if (error instanceof BrowserEngineError) {
      throw error;
    }
    throw new BrowserEngineError(
      "ATTACH_FAILED",
      `Failed to connect to Chrome debugging endpoint ${parsed.url}.`,
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
}
