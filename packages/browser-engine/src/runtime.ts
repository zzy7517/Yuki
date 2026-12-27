/** Managed Chromium lifecycle, loopback attach and isolated download staging. */
import {
  detectPlatform,
  discoverChromeExecutable,
  readEnvValue,
} from "./discovery";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { open as openFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import process from "node:process";
import { BrowserEngineError } from "./errors";
import { isRecord, readString } from "./json-guards";
import {
  assertLoopbackWebSocketUrl,
  parseLoopbackAttachTarget,
} from "./security";
import type {
  AttachOptions,
  FetchLike,
  ManagedLaunchOptions,
  PlatformKind,
} from "./types";
export {
  detectPlatform,
  discoverChromeExecutable,
  probeBrowserEnvironment,
  type DiscoverChromeOptions,
  type DiscoveryResult,
  type ProbeEnvironmentOptions,
} from "./discovery";

export const MANDATORY_PROXY_BYPASS_LIST =
  "<-loopback>;localhost;127.0.0.1;[::1]";

const DEVTOOLS_WS_REGEX = /DevTools listening on (ws:\/\/[^\s]+)/u;
const PROFILE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const WINDOWS_RESERVED_NAME_REGEX =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu;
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

export function buildProxyArgs(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const httpProxy = readEnvValue(env, "http_proxy", "HTTP_PROXY");
  const httpsProxy = readEnvValue(env, "https_proxy", "HTTPS_PROXY");
  const allProxy = readEnvValue(env, "all_proxy", "ALL_PROXY");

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

  const rawNoProxy = readEnvValue(env, "no_proxy", "NO_PROXY");
  const reservedLower = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
    "<-loopback>",
  ]);
  const extraBypass = rawNoProxy
    .split(/[;,]/u)
    .map((item) => item.trim())
    .filter(
      (item) => item.length > 0 && !reservedLower.has(item.toLowerCase()),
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
    input.noSandbox === true ||
    readEnvValue(env, "YUKI_CHROME_NO_SANDBOX") === "1";

  const args: string[] = [];

  if (headless) {
    // Screencast scales down from the native surface. A 1x surface still
    // produces 1x JPEGs with deviceScaleFactor: 2 and a 2x maxWidth.
    args.push("--headless=new", "--force-device-scale-factor=2");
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
  if (
    profileName !== profileName.trim() ||
    !PROFILE_NAME_REGEX.test(profileName) ||
    profileName.endsWith(".") ||
    profileName.includes("..") ||
    WINDOWS_RESERVED_NAME_REGEX.test(profileName)
  ) {
    throw new BrowserEngineError(
      "BROWSER_LAUNCH_FAILED",
      `Invalid browser profile name: "${profileName}".`,
    );
  }
  return resolvePath(dataDir, "browser-profiles", profileName);
}

export function ensureIsolatedDownloadDirectory(
  options?: ManagedLaunchOptions,
): string {
  const env = options?.env ?? process.env;
  const homeDir =
    readEnvValue(env, "HOME", "USERPROFILE", "UserProfile") || homedir();
  const dataDir = options?.dataDir ?? join(homeDir, ".yuki");
  const downloadPath = join(dataDir, "browser-downloads");
  mkdirSync(downloadPath, { recursive: true });
  return downloadPath;
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(killTimer);
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
      }
      child.off("exit", finish);
      child.off("close", finish);
      resolve();
    };
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
        return;
      }
      // Wait briefly for OS exit reaping after SIGKILL before resolving.
      hardTimer = setTimeout(finish, 1000);
      hardTimer.unref();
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
  const homeDir =
    readEnvValue(env, "HOME", "USERPROFILE", "UserProfile") || homedir();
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

  // Ignore stdout to prevent pipe-buffer deadlocks during startup.
  const child = spawn(discovery.executablePath, args, {
    stdio: ["ignore", "ignore", "pipe"],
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

    const failAsync = async (error: BrowserEngineError): Promise<void> => {
      try {
        await terminateChildProcess(child);
      } finally {
        reject(error);
      }
    };

    const fail = (error: BrowserEngineError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      void failAsync(error);
    };

    const inspectLine = (line: string): boolean => {
      const match = DEVTOOLS_WS_REGEX.exec(line);
      const matchedUrl = match?.[1];
      if (matchedUrl === undefined) {
        return false;
      }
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
      return true;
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
        if (inspectLine(line)) {
          return;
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
      if (stderrBuffer.trim().length > 0 && stderrLines.length < 40) {
        stderrLines.push(stderrBuffer.trim());
      }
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

  // Drain stderr after startup so the pipe never blocks Chromium.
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
    // Disallow HTTP redirects so loopback probes can never SSRF off-loopback.
    const response = await fetchImpl(versionUrl, {
      signal: controller.signal,
      redirect: "error",
    });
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

function isStrictlyWithinRoot(
  rootReal: string,
  candidateReal: string,
): boolean {
  if (rootReal.endsWith(sep)) {
    return (
      candidateReal.startsWith(rootReal) &&
      candidateReal.length > rootReal.length
    );
  }
  return candidateReal.startsWith(`${rootReal}${sep}`);
}

export function stagedDownloadFilePath(
  downloadDir: string,
  downloadId: string,
): string {
  if (
    downloadId.length === 0 ||
    downloadId === "." ||
    downloadId === ".." ||
    downloadId.includes("/") ||
    downloadId.includes("\\") ||
    downloadId.includes("\0")
  ) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      `Invalid staged download identifier "${downloadId}".`,
    );
  }
  return join(downloadDir, downloadId);
}

export async function statStagedDownloadSize(
  filePath: string,
): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

export async function removeStagedDownloadFile(
  filePath: string,
  downloadRoot?: string,
): Promise<void> {
  try {
    if (downloadRoot !== undefined) {
      const rootReal = await realpath(downloadRoot);
      const parentReal = await realpath(dirname(filePath));
      if (
        parentReal !== rootReal &&
        !isStrictlyWithinRoot(rootReal, parentReal)
      ) {
        return;
      }
    }
    await rm(filePath, { force: true });
  } catch {
    // Ignore already-deleted staged download files.
  }
}

export async function readStagedDownloadChunk(options: {
  readonly downloadRoot: string;
  readonly filePath: string;
  readonly offset: number;
  readonly maxBytes: number;
}): Promise<{
  readonly dataBase64: string;
  readonly totalBytes: number;
  readonly eof: boolean;
}> {
  const rootReal = await realpath(options.downloadRoot);
  const fileReal = await realpath(options.filePath);
  if (!isStrictlyWithinRoot(rootReal, fileReal)) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      "Download staging file escaped isolated download directory.",
    );
  }
  const info = await stat(fileReal);
  if (!info.isFile()) {
    throw new BrowserEngineError(
      "ACTION_FAILED",
      "Staged download path is not a regular file.",
    );
  }
  const totalBytes = info.size;
  if (options.offset >= totalBytes) {
    return {
      dataBase64: "",
      totalBytes,
      eof: true,
    };
  }
  const toRead = Math.min(options.maxBytes, totalBytes - options.offset);
  const buffer = Buffer.alloc(toRead);
  const handle = await openFile(fileReal, "r");
  let bytesRead = 0;
  try {
    const readRes = await handle.read(buffer, 0, toRead, options.offset);
    bytesRead = readRes.bytesRead;
  } finally {
    await handle.close();
  }
  return {
    dataBase64: buffer.subarray(0, bytesRead).toString("base64"),
    totalBytes,
    eof: options.offset + bytesRead >= totalBytes,
  };
}
