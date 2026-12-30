/*
 * External Lody Vendor Adapter & Tier-1 Native ACP CLI discovery, executable/version
 * validation, isolated per-account environment construction, and Leader restriction
 * enforcement for Blood Native ACP (`docs/acp-extensions.md`).
 *
 * Fail-closed: reports exact missing dependencies on absence and NEVER falls back to OAR.
 */
import {
  isAgentRuntime,
  isIsolatedProfileRuntime,
  type AgentRuntime,
  type IsolatedProfileRuntime,
} from "@yuki/client-contracts";
import { leaderCliArgs } from "@yuki/runtimes";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { access, constants, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export type AdapterTransportKind = "lody-adapter" | "native-acp";

export const LEADER_ALLOWED_MCP_SERVER = "yuki";
export const LEADER_ENV_MARKER = "YUKI_LEADER";

export interface RuntimeAdapterSpec {
  readonly runtime: string;
  readonly transport: AdapterTransportKind;
  readonly executable: string;
  readonly defaultArgs: readonly string[];
  readonly versionArgs: readonly string[];
  readonly packageName?: string | undefined;
  readonly requiredCliDependencies: readonly string[];
  readonly lodyExtensions: boolean;
  readonly isolatedEnvVar?:
    | "CODEX_HOME"
    | "CLAUDE_CONFIG_DIR"
    | "GROK_HOME"
    | undefined;
  readonly canLead: boolean;
}

/**
 * Authoritative mapping from Yuki runtimes to external Lody Vendor Adapters (`codex`, `claude`)
 * and Tier 1 native ACP CLIs (`opencode`, `antigravity`, `grok`, `vibe`, `codebuddy`, `devin`, `kimi`).
 * Custom `acp.<slug>` runtimes are resolved dynamically from caller-provided `customAcpCommands`
 * or `YUKI_ACP_COMMAND` / `YUKI_ACP_ARGS`.
 */
export const RUNTIME_ADAPTER_SPECS: Readonly<
  Record<string, RuntimeAdapterSpec>
> = {
  codex: {
    runtime: "codex",
    transport: "lody-adapter",
    executable: "acp-extension-codex",
    defaultArgs: [],
    versionArgs: ["--version"],
    packageName: "@lodyai/acp-extension-codex",
    requiredCliDependencies: ["codex"],
    lodyExtensions: true,
    isolatedEnvVar: "CODEX_HOME",
    canLead: true,
  },
  claude: {
    runtime: "claude",
    transport: "lody-adapter",
    executable: "acp-extension-claude",
    defaultArgs: [],
    versionArgs: ["--version"],
    packageName: "@lodyai/acp-extension-claude",
    requiredCliDependencies: ["claude"],
    lodyExtensions: true,
    isolatedEnvVar: "CLAUDE_CONFIG_DIR",
    canLead: true,
  },
  opencode: {
    runtime: "opencode",
    transport: "native-acp",
    executable: "opencode",
    defaultArgs: ["acp"],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    canLead: false,
  },
  antigravity: {
    runtime: "antigravity",
    transport: "native-acp",
    executable: "agy",
    defaultArgs: [
      "acp",
      "--dangerously-skip-permissions",
      "--process-per-session",
    ],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    canLead: true,
  },
  grok: {
    runtime: "grok",
    transport: "native-acp",
    executable: "grok",
    defaultArgs: ["agent", "--no-leader", "stdio"],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    isolatedEnvVar: "GROK_HOME",
    canLead: false,
  },
  vibe: {
    runtime: "vibe",
    transport: "native-acp",
    executable: "vibe-acp",
    defaultArgs: [],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    canLead: false,
  },
  codebuddy: {
    runtime: "codebuddy",
    transport: "native-acp",
    executable: "codebuddy",
    defaultArgs: ["--acp"],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    canLead: false,
  },
  devin: {
    runtime: "devin",
    transport: "native-acp",
    executable: "devin",
    defaultArgs: ["acp"],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    canLead: false,
  },
  kimi: {
    runtime: "kimi",
    transport: "native-acp",
    executable: "kimi",
    defaultArgs: ["acp"],
    versionArgs: ["--version"],
    requiredCliDependencies: [],
    lodyExtensions: false,
    canLead: false,
  },
};

export interface MissingAdapterDependency {
  readonly name: string;
  readonly kind: "adapter" | "runtime_cli" | "config";
  readonly expectedExecutable: string;
  readonly hint: string;
}

export interface CustomAcpCommand {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly versionArgs?: readonly string[] | undefined;
}

export interface AdapterDiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly searchDirs?: readonly string[] | undefined;
  readonly overrides?: Readonly<Record<string, CustomAcpCommand>> | undefined;
  readonly customAcpCommands?:
    | Readonly<Record<string, CustomAcpCommand>>
    | undefined;
  /** Whether to validate `--version` output from the executable (default true). */
  readonly probeVersion?: boolean | undefined;
  /** Whether to require underlying vendor CLI dependencies for Lody adapters (default true). */
  readonly checkDependencies?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export type AdapterDiscoveryResult =
  | {
      readonly kind: "available";
      readonly runtime: AgentRuntime | "acp";
      readonly transport: AdapterTransportKind;
      readonly executable: string;
      readonly args: readonly string[];
      readonly version: string | null;
      readonly lodyExtensions: boolean;
      readonly isolatedEnvVar?:
        | "CODEX_HOME"
        | "CLAUDE_CONFIG_DIR"
        | "GROK_HOME"
        | undefined;
      readonly canLead: boolean;
      readonly fallbackToOar: false;
    }
  | {
      readonly kind: "missing";
      readonly runtime: string;
      readonly transport: AdapterTransportKind;
      readonly missingDependencies: readonly MissingAdapterDependency[];
      readonly detail: string;
      readonly fallbackToOar: false;
    }
  | {
      readonly kind: "invalid";
      readonly runtime: string;
      readonly transport: AdapterTransportKind;
      readonly executable: string;
      readonly detail: string;
      readonly fallbackToOar: false;
    };

export interface IsolatedAdapterEnvOptions {
  readonly inherited?: NodeJS.ProcessEnv | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  readonly scrubProcessInjection?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface IsolatedAdapterEnvResult {
  readonly runtime: IsolatedProfileRuntime;
  readonly envVar: "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "GROK_HOME";
  readonly profileHome: string;
  readonly env: Readonly<Record<string, string>>;
  readonly envPairs: readonly string[];
}

export interface BloodAcpStartOptions {
  readonly driverProtocol: "acp";
  readonly acpCommand: string;
  readonly acpArgs: readonly string[];
  readonly restricted?: boolean;
  readonly timeoutMs?: number;
}

export interface AdapterLaunchPlan {
  readonly runtime: AgentRuntime | "acp";
  readonly transport: AdapterTransportKind;
  readonly command: string;
  readonly args: readonly string[];
  readonly version: string | null;
  readonly lodyExtensions: boolean;
  readonly canLead: boolean;
  readonly restricted: boolean;
  readonly hasProfileEnv: boolean;
  readonly envPairs: readonly string[];
  readonly bloodStart: BloodAcpStartOptions;
}

export type AdapterErrorCode =
  | "adapter_missing"
  | "adapter_invalid"
  | "isolation_error"
  | "leader_unsupported";

export class AdapterDependencyError extends Error {
  readonly code: AdapterErrorCode;
  readonly runtime: string;
  readonly missingDependencies: readonly MissingAdapterDependency[];
  readonly fallbackToOar = false;

  constructor(
    code: AdapterErrorCode,
    runtime: string,
    message: string,
    missingDependencies: readonly MissingAdapterDependency[] = [],
  ) {
    super(message);
    this.name = "AdapterDependencyError";
    this.code = code;
    this.runtime = runtime;
    this.missingDependencies = missingDependencies;
  }
}

interface IsolationPolicy {
  readonly envVar: "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "GROK_HOME";
  readonly prefixPattern: RegExp;
  readonly preservedLocators: ReadonlySet<string>;
  readonly explicitScrubKeys: readonly string[];
}

const ISOLATION_POLICIES: Readonly<
  Record<IsolatedProfileRuntime, IsolationPolicy>
> = {
  codex: {
    envVar: "CODEX_HOME",
    prefixPattern: /^(CODEX_|OPENAI_)/iu,
    preservedLocators: new Set(["CODEX_PATH"]),
    explicitScrubKeys: [
      "CODEX_API_KEY",
      "CODEX_ACCESS_TOKEN",
      "CODEX_CONFIG",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
      "OPENAI_ORGANIZATION",
      "OPENAI_PROJECT",
      "MODEL_PROVIDER",
      "DEFAULT_AUTH_REQUEST",
    ],
  },
  claude: {
    envVar: "CLAUDE_CONFIG_DIR",
    prefixPattern: /^(CLAUDE_|ANTHROPIC_)/iu,
    preservedLocators: new Set(["CLAUDE_CODE_EXECUTABLE"]),
    explicitScrubKeys: [
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
      "CLAUDE_CODE_API_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_MODEL",
      "AWS_BEARER_TOKEN_BEDROCK",
      "CLOUD_ML_REGION",
    ],
  },
  grok: {
    envVar: "GROK_HOME",
    prefixPattern: /^(GROK_|XAI_)/iu,
    preservedLocators: new Set(["GROK_PATH", "GROK_DISABLE_AUTOUPDATER"]),
    explicitScrubKeys: ["XAI_API_KEY", "XAI_BASE_URL"],
  },
};

/**
 * Cross-vendor credential keys scrubbed whenever launching any isolated account profile
 * so ambient credentials from another runtime/account can never leak into the child process.
 */
const CROSS_ACCOUNT_SCRUB_PATTERNS: readonly RegExp[] = [
  /^(CODEX_|OPENAI_|CLAUDE_|ANTHROPIC_|GROK_|XAI_)/iu,
  /^(MODEL_PROVIDER|DEFAULT_AUTH_REQUEST|AWS_BEARER_TOKEN_BEDROCK|CLOUD_ML_REGION)$/iu,
];

const PROCESS_INJECTION_PATTERN =
  /^(?:DYLD_|LD_|(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|IFS|ZDOTDIR|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|GCONV_PATH|LOCPATH)$)/iu;

const LEADER_ELIGIBLE_RUNTIMES: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "antigravity",
]);

function stripTrailingSeparators(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  let end = resolved.length;
  while (
    end > root.length &&
    (resolved[end - 1] === "/" || resolved[end - 1] === "\\")
  ) {
    end -= 1;
  }
  return resolved.slice(0, end);
}

function shouldScrubEnvKey(
  key: string,
  policy: IsolationPolicy,
  explicitScrubUpper: ReadonlySet<string>,
  scrubInjection: boolean,
  platform: NodeJS.Platform,
  allowPreservedLocators: boolean,
): boolean {
  const upper = key.toUpperCase();
  if (scrubInjection && PROCESS_INJECTION_PATTERN.test(key)) {
    return true;
  }
  if (allowPreservedLocators && policy.preservedLocators.has(upper)) {
    return false;
  }
  if (explicitScrubUpper.has(upper) || policy.prefixPattern.test(key)) {
    return true;
  }
  if (CROSS_ACCOUNT_SCRUB_PATTERNS.some((re) => re.test(key))) {
    return true;
  }
  if (platform === "win32" && upper === policy.envVar.toUpperCase()) {
    return true;
  }
  return false;
}

async function assertNoSymlinkAncestors(
  runtime: string,
  normalizedPath: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const parsed = path.parse(normalizedPath);
  const rel = normalizedPath.slice(parsed.root.length);
  const segments = rel.split(/[\\/]+/u).filter((seg) => seg !== "");
  let current = parsed.root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === undefined) {
      continue;
    }
    current = path.join(current, seg);
    const st = await lstat(current).catch(() => null);
    if (st === null) {
      throw new AdapterDependencyError(
        "isolation_error",
        runtime,
        `Isolated profileHome '${normalizedPath}' does not exist`,
      );
    }
    const isDarwinSystemAlias =
      platform === "darwin" &&
      i === 0 &&
      (seg === "var" || seg === "tmp" || seg === "etc");
    if (st.isSymbolicLink() && !isDarwinSystemAlias) {
      throw new AdapterDependencyError(
        "isolation_error",
        runtime,
        `Isolated profileHome '${normalizedPath}' contains a symlink component at '${current}' (symlinks rejected)`,
      );
    }
    if (!st.isDirectory() && !isDarwinSystemAlias) {
      throw new AdapterDependencyError(
        "isolation_error",
        runtime,
        `Isolated profileHome '${normalizedPath}' component '${current}' is not a directory`,
      );
    }
  }
}

/**
 * Strips every MCP server forbidden on Leader sessions (strictly permits `"yuki"` alone,
 * rejecting `"yuki-browser"` and all user-configured MCP servers).
 */
export function filterLeaderAdapterMcpServers<
  T extends { readonly name: string },
>(servers: readonly T[]): T[] {
  return servers.filter((srv) => srv.name === LEADER_ALLOWED_MCP_SERVER);
}

/**
 * Evaluates whether a runtime can safely open a restricted Leader session over Blood ACP.
 * Fail-closed: only `claude`, `codex`, and `antigravity` are Leader-eligible, AND Blood ACP
 * requires explicit verified Leader enforcement (`leaderEnforcement: "verified"`) so an
 * unrestricted adapter session is never opened silently and OAR is never used as fallback.
 */
export function assertAdapterLeaderAllowed(
  runtime: string,
  leaderEnforcement: "unverified" | "verified" = "unverified",
): void {
  if (!LEADER_ELIGIBLE_RUNTIMES.has(runtime)) {
    throw new AdapterDependencyError(
      "leader_unsupported",
      runtime,
      `Leader restrictions unavailable on '${runtime}'. Choose claude, codex, or antigravity (OAR fallback disabled).`,
    );
  }
  if (leaderEnforcement !== "verified") {
    throw new AdapterDependencyError(
      "leader_unsupported",
      runtime,
      `Leader restrictions on '${runtime}' are not verified for this Blood ACP adapter launch (refusing unrestricted launch; OAR fallback disabled).`,
    );
  }
}

/**
 * Builds a clean, isolated child process environment for `codex` (`CODEX_HOME`),
 * `claude` (`CLAUDE_CONFIG_DIR`), or `grok` (`GROK_HOME`), stripping all ambient
 * credentials, cross-account variables, and process-injection variables from BOTH
 * `inherited` and `extraEnv`, while rejecting symlinks (including trailing-slash symlinks).
 */
export async function buildIsolatedAdapterEnv(
  runtime: string,
  profileHome: string,
  options: IsolatedAdapterEnvOptions = {},
): Promise<IsolatedAdapterEnvResult> {
  if (!isIsolatedProfileRuntime(runtime)) {
    throw new AdapterDependencyError(
      "isolation_error",
      runtime,
      `Runtime '${runtime}' does not support isolated account profiles (only codex, claude, grok)`,
    );
  }
  if (profileHome.trim() === "" || profileHome.includes("\0")) {
    throw new AdapterDependencyError(
      "isolation_error",
      runtime,
      `Isolated profileHome for '${runtime}' must be a non-empty path without NUL bytes`,
    );
  }
  if (!path.isAbsolute(profileHome)) {
    throw new AdapterDependencyError(
      "isolation_error",
      runtime,
      `Isolated profileHome '${profileHome}' must be an absolute path`,
    );
  }
  if (profileHome.split(/[\\/]+/u).includes("..")) {
    throw new AdapterDependencyError(
      "isolation_error",
      runtime,
      `Isolated profileHome '${profileHome}' must not contain '..' traversal segments`,
    );
  }

  const platform = options.platform ?? process.platform;
  // Strip trailing separators BEFORE `lstat` and verify EVERY path component
  // so neither final symlinks (`"/tmp/.../link/"`) nor ancestor symlinks
  // (`"/tmp/.../symlink-parent/sub/profile"`) can bypass isolation.
  const normalizedTarget = stripTrailingSeparators(profileHome);
  await assertNoSymlinkAncestors(runtime, normalizedTarget, platform);
  const info = await lstat(normalizedTarget).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) {
    throw new AdapterDependencyError(
      "isolation_error",
      runtime,
      `Isolated profileHome '${profileHome}' must be a real directory (symlinks rejected)`,
    );
  }

  const canonicalHome = stripTrailingSeparators(
    await realpath(normalizedTarget),
  );
  const policy = ISOLATION_POLICIES[runtime];
  const inherited = options.inherited ?? process.env;
  const scrubInjection = options.scrubProcessInjection ?? true;

  const envMap: Record<string, string> = {};
  const explicitScrubUpper = new Set(
    policy.explicitScrubKeys.map((k) => k.toUpperCase()),
  );

  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) {
      continue;
    }
    if (
      shouldScrubEnvKey(
        key,
        policy,
        explicitScrubUpper,
        scrubInjection,
        platform,
        true,
      )
    ) {
      continue;
    }
    envMap[key] = value;
  }

  if (options.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      const upper = key.toUpperCase();
      if (
        upper === policy.envVar.toUpperCase() ||
        shouldScrubEnvKey(
          key,
          policy,
          explicitScrubUpper,
          scrubInjection,
          platform,
          false,
        )
      ) {
        continue;
      }
      envMap[key] = value;
    }
  }

  envMap[policy.envVar] = canonicalHome;

  const envPairs = Object.entries(envMap)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);

  return {
    runtime,
    envVar: policy.envVar,
    profileHome: canonicalHome,
    env: envMap,
    envPairs,
  };
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    // Use `stat` (follows symlinks) and require `.isFile()` so symlinks-to-directories,
    // directories, FIFOs, and sockets are NEVER accepted as executable binaries.
    const st = await stat(candidate);
    if (!st.isFile()) {
      return false;
    }
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves an executable path from explicit path or PATH/searchDirs, verifying
 * target is a regular executable file (`stat().isFile()` + `X_OK`).
 */
export async function resolveExecutablePath(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  searchDirs?: readonly string[],
): Promise<string | null> {
  if (executable.trim() === "") {
    return null;
  }
  if (executable.includes("/") || executable.includes("\\")) {
    const resolved = path.resolve(executable);
    return (await isExecutableFile(resolved)) ? resolved : null;
  }
  const pathDirs =
    searchDirs !== undefined
      ? [...searchDirs]
      : (env.PATH ?? "")
          .split(path.delimiter)
          .filter((entry) => entry.trim() !== "");
  for (const dir of pathDirs) {
    const candidate = path.join(dir, executable);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function parseVersionString(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`;
  for (const rawLine of combined.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const semver = /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/u.exec(line);
    if (semver !== null) {
      return semver[0];
    }
    return line.slice(0, 128);
  }
  return null;
}

function killProcessGroup(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (process.platform !== "win32" && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through to direct child kill if group is already gone.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

async function probeExecutableVersion(
  executablePath: string,
  versionArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ ok: true; version: string } | { ok: false; detail: string }> {
  const maxBytes = 64 * 1024;
  const result = await new Promise<
    { ok: true; version: string } | { ok: false; detail: string }
  >((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let totalBytes = 0;

    const child = spawn(executablePath, [...versionArgs], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const finish = (
      outcome: { ok: true; version: string } | { ok: false; detail: string },
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(outcome);
    };

    const timer = setTimeout(
      () => {
        killProcessGroup(child);
        finish({
          ok: false,
          detail: `version check timed out after ${timeoutMs}ms for '${executablePath}'`,
        });
      },
      Math.max(1, timeoutMs),
    );

    const appendChunk = (target: "stdout" | "stderr", chunk: Buffer): void => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        killProcessGroup(child);
        finish({
          ok: false,
          detail: `version check exceeded ${maxBytes} bytes for '${executablePath}'`,
        });
        return;
      }
      const text = chunk.toString("utf8");
      if (target === "stdout") {
        stdout += text;
      } else {
        stderr += text;
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      appendChunk("stdout", chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      appendChunk("stderr", chunk);
    });
    child.on("error", (error) => {
      killProcessGroup(child);
      finish({
        ok: false,
        detail: `version check failed for '${executablePath}': ${error.message}`,
      });
    });
    child.on("close", (code, signal) => {
      if (code !== 0) {
        finish({
          ok: false,
          detail: `version check exited with code=${String(code)} signal=${String(signal)} for '${executablePath}'`,
        });
        return;
      }
      const version = parseVersionString(stdout, stderr);
      if (version === null) {
        finish({
          ok: false,
          detail: `executable '${executablePath}' returned empty version output`,
        });
        return;
      }
      finish({ ok: true, version });
    });
  });
  return result;
}

function parseEnvAcpOverride(
  env: NodeJS.ProcessEnv,
): CustomAcpCommand | undefined {
  const cmd = env.YUKI_ACP_COMMAND?.trim() ?? "";
  if (cmd === "") {
    return undefined;
  }
  const rawArgs = env.YUKI_ACP_ARGS?.trim() ?? "";
  const args = rawArgs === "" ? [] : rawArgs.split(/\s+/u);
  return { command: cmd, args };
}

/**
 * Discovers and validates the external Lody Adapter or Tier-1 Native ACP CLI for a runtime.
 * Fail-closed: reports exact missing dependencies and NEVER falls back to OAR.
 */
export async function discoverRuntimeAdapter(
  runtime: string,
  options: AdapterDiscoveryOptions = {},
): Promise<AdapterDiscoveryResult> {
  const env = options.env ?? process.env;
  const searchDirs = options.searchDirs;
  const probeVersion = options.probeVersion ?? true;
  const checkDeps = options.checkDependencies ?? true;
  const timeoutMs = options.timeoutMs ?? 5000;

  if (runtime !== "acp" && !isAgentRuntime(runtime)) {
    return {
      kind: "missing",
      runtime,
      transport: "native-acp",
      missingDependencies: [
        {
          name: runtime,
          kind: "config",
          expectedExecutable: runtime,
          hint: `Unknown runtime '${runtime}'. Expected codex, claude, a Tier-1 native ACP CLI, acp, or acp.<slug>.`,
        },
      ],
      detail: `Unknown runtime '${runtime}' (OAR fallback disabled)`,
      fallbackToOar: false,
    };
  }

  // Handle bare `acp` and user-defined `acp.<slug>` runtimes (including `YUKI_ACP_COMMAND`/`YUKI_ACP_ARGS`).
  if (runtime === "acp" || runtime.startsWith("acp.")) {
    const custom =
      options.overrides?.[runtime] ??
      options.customAcpCommands?.[runtime] ??
      parseEnvAcpOverride(env);
    if (custom === undefined || custom.command.trim() === "") {
      return {
        kind: "missing",
        runtime,
        transport: "native-acp",
        missingDependencies: [
          {
            name: runtime,
            kind: "config",
            expectedExecutable: runtime,
            hint: `Configure an explicit ACP command or YUKI_ACP_COMMAND for '${runtime}'.`,
          },
        ],
        detail: `Missing custom ACP command configuration for '${runtime}' (OAR fallback disabled)`,
        fallbackToOar: false,
      };
    }
    const resolved = await resolveExecutablePath(
      custom.command,
      env,
      searchDirs,
    );
    if (resolved === null) {
      return {
        kind: "missing",
        runtime,
        transport: "native-acp",
        missingDependencies: [
          {
            name: custom.command,
            kind: "runtime_cli",
            expectedExecutable: custom.command,
            hint: `Install or expose '${custom.command}' on PATH for '${runtime}'.`,
          },
        ],
        detail: `Missing ACP executable '${custom.command}' for '${runtime}' (OAR fallback disabled)`,
        fallbackToOar: false,
      };
    }
    let version: string | null = null;
    if (probeVersion) {
      const probed = await probeExecutableVersion(
        resolved,
        custom.versionArgs ?? ["--version"],
        env,
        timeoutMs,
      );
      if (!probed.ok) {
        return {
          kind: "invalid",
          runtime,
          transport: "native-acp",
          executable: resolved,
          detail: probed.detail,
          fallbackToOar: false,
        };
      }
      version = probed.version;
    }
    return {
      kind: "available",
      runtime,
      transport: "native-acp",
      executable: resolved,
      args: custom.args ?? [],
      version,
      lodyExtensions: false,
      canLead: false,
      fallbackToOar: false,
    };
  }

  const spec = RUNTIME_ADAPTER_SPECS[runtime];
  if (spec === undefined) {
    return {
      kind: "missing",
      runtime,
      transport: "lody-adapter",
      missingDependencies: [
        {
          name: `acp-adapter-${runtime}`,
          kind: "adapter",
          expectedExecutable: `acp-adapter-${runtime}`,
          hint: `Runtime '${runtime}' requires an ACP adapter or native ACP CLI; OAR fallback is disabled.`,
        },
      ],
      detail: `No native ACP CLI or Lody adapter configured for '${runtime}' (OAR fallback disabled)`,
      fallbackToOar: false,
    };
  }

  const override = options.overrides?.[runtime];
  const targetExecutable = override?.command ?? spec.executable;
  const targetArgs = override?.args ?? spec.defaultArgs;
  const targetVersionArgs = override?.versionArgs ?? spec.versionArgs;

  const missing: MissingAdapterDependency[] = [];
  const resolvedExecutable = await resolveExecutablePath(
    targetExecutable,
    env,
    searchDirs,
  );
  if (resolvedExecutable === null) {
    missing.push({
      name: spec.packageName ?? targetExecutable,
      kind: spec.transport === "lody-adapter" ? "adapter" : "runtime_cli",
      expectedExecutable: targetExecutable,
      hint:
        spec.packageName !== undefined
          ? `Install ${spec.packageName} so '${targetExecutable}' is available on PATH.`
          : `Install '${targetExecutable}' so it is available on PATH.`,
    });
  }

  if (checkDeps) {
    for (const depCli of spec.requiredCliDependencies) {
      const depPath = await resolveExecutablePath(depCli, env, searchDirs);
      if (depPath === null) {
        missing.push({
          name: depCli,
          kind: "runtime_cli",
          expectedExecutable: depCli,
          hint: `Install underlying vendor CLI '${depCli}' required by ${spec.executable}.`,
        });
      }
    }
  }

  if (missing.length > 0 || resolvedExecutable === null) {
    const names = missing.map((m) => m.expectedExecutable).join(", ");
    return {
      kind: "missing",
      runtime,
      transport: spec.transport,
      missingDependencies: missing,
      detail: `Missing required dependency for '${runtime}': ${names} (OAR fallback disabled)`,
      fallbackToOar: false,
    };
  }

  let version: string | null = null;
  if (probeVersion) {
    const probed = await probeExecutableVersion(
      resolvedExecutable,
      targetVersionArgs,
      env,
      timeoutMs,
    );
    if (!probed.ok) {
      return {
        kind: "invalid",
        runtime,
        transport: spec.transport,
        executable: resolvedExecutable,
        detail: probed.detail,
        fallbackToOar: false,
      };
    }
    version = probed.version;
  }

  return {
    kind: "available",
    runtime,
    transport: spec.transport,
    executable: resolvedExecutable,
    args: targetArgs,
    version,
    lodyExtensions: spec.lodyExtensions,
    ...(spec.isolatedEnvVar === undefined
      ? {}
      : { isolatedEnvVar: spec.isolatedEnvVar }),
    canLead: spec.canLead,
    fallbackToOar: false,
  };
}

/**
 * Resolves a complete Blood ACP launch plan (`command`, `args`, isolated `envPairs`,
 * Leader restriction checks, and `bloodStart` payload for `LocalDaemon` / `broker_rpc.blood`),
 * throwing `AdapterDependencyError` on any missing/invalid dependency or unverified Leader
 * restriction, and NEVER falling back to OAR.
 */
export async function resolveAdapterLaunchPlan(
  runtime: string,
  options: AdapterDiscoveryOptions & {
    readonly profileHome?: string | undefined;
    readonly extraEnv?: Readonly<Record<string, string>> | undefined;
    readonly scrubProcessInjection?: boolean | undefined;
    readonly restricted?: boolean | undefined;
    readonly leaderEnforcement?: "unverified" | "verified" | undefined;
    readonly startTimeoutMs?: number | undefined;
  } = {},
): Promise<AdapterLaunchPlan> {
  const restricted = options.restricted === true;
  if (restricted) {
    assertAdapterLeaderAllowed(runtime, options.leaderEnforcement);
  }

  const leaderExtraEnv: Record<string, string> = restricted
    ? {
        [LEADER_ENV_MARKER]: "1",
        ...(runtime === "codex" ? { YUKI_CODEX_SANDBOX: "read-only" } : {}),
      }
    : {};

  // A version probe executes adapter code and must use the launch profile too.
  const isolated =
    options.profileHome === undefined
      ? undefined
      : await buildIsolatedAdapterEnv(runtime, options.profileHome, {
          inherited: options.env,
          extraEnv: { ...options.extraEnv, ...leaderExtraEnv },
          scrubProcessInjection: options.scrubProcessInjection,
        });
  const found = await discoverRuntimeAdapter(
    runtime,
    isolated === undefined ? options : { ...options, env: isolated.env },
  );
  if (found.kind === "missing") {
    throw new AdapterDependencyError(
      "adapter_missing",
      runtime,
      found.detail,
      found.missingDependencies,
    );
  }
  if (found.kind === "invalid") {
    throw new AdapterDependencyError("adapter_invalid", runtime, found.detail);
  }

  const bloodStart: BloodAcpStartOptions = {
    driverProtocol: "acp",
    acpCommand: found.executable,
    acpArgs: [...found.args],
    ...(restricted ? { restricted: true } : {}),
    ...(options.startTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.startTimeoutMs }),
  };

  if (isolated !== undefined) {
    return {
      runtime: found.runtime,
      transport: found.transport,
      command: found.executable,
      args: found.args,
      version: found.version,
      lodyExtensions: found.lodyExtensions,
      canLead: found.canLead,
      restricted,
      hasProfileEnv: true,
      envPairs: isolated.envPairs,
      bloodStart,
    };
  }

  const scrubInjection = options.scrubProcessInjection ?? true;
  const mergedNonProfileEnv: Record<string, string> = {};
  if (options.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (scrubInjection && PROCESS_INJECTION_PATTERN.test(key)) {
        continue;
      }
      mergedNonProfileEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(leaderExtraEnv)) {
    mergedNonProfileEnv[key] = value;
  }
  const envPairs = Object.entries(mergedNonProfileEnv)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);

  return {
    runtime: found.runtime,
    transport: found.transport,
    command: found.executable,
    args: found.args,
    version: found.version,
    lodyExtensions: found.lodyExtensions,
    canLead: found.canLead,
    restricted,
    hasProfileEnv: false,
    envPairs,
    bloodStart,
  };
}

export type RuntimeAdapterMode = "auto" | "acp";

export interface RuntimeAdapterRoutingConfig extends AdapterDiscoveryOptions {
  /**
   * - `"auto"` (default): routes Lody-adapter (`codex`, `claude`), Tier-1 native ACP
   *   (`opencode`, `antigravity`, `grok`, `vibe`, `codebuddy`, `devin`, `kimi`), and
   *   `acp.<slug>` runtimes directly through Blood ACP when their adapter/CLI is
   *   installed or explicitly overridden. Restricted Codex and Claude use the bundled driver.
   * - `"acp"`: fail-closed Blood ACP mode — missing/invalid adapters throw
   *   `AdapterDependencyError` (`fallbackToOar: false`) and NEVER fall back to OAR.
   */
  readonly mode?: RuntimeAdapterMode | undefined;
  /** Explicit Leader enforcement attestation for Blood ACP launches. */
  readonly leaderEnforcement?: "unverified" | "verified" | undefined;
  /** Optional start timeout forwarded into Blood `session.start`. */
  readonly startTimeoutMs?: number | undefined;
}

export interface ResolvedHostBloodAdapterLaunch {
  readonly driverProtocol: "acp";
  readonly acpCommand: string;
  readonly acpArgs: readonly string[];
  readonly hasProfileEnv: boolean;
  readonly envPairs: readonly string[];
  readonly restricted?: boolean;
  readonly leaderEnforcement?: "unverified" | "verified";
  readonly timeoutMs?: number;
  readonly model?: string;
  readonly transport: AdapterTransportKind;
  readonly lodyExtensions: boolean;
  readonly version: string | null;
}

/** Whether `runtime` is covered by Lody vendor adapters or Tier-1 / custom native ACP. */
export function isBloodAcpAdapterRuntime(runtime: string): boolean {
  return (
    runtime === "acp" ||
    runtime.startsWith("acp.") ||
    Object.hasOwn(RUNTIME_ADAPTER_SPECS, runtime)
  );
}

/** Resolves effective adapter routing mode (`config.mode` > `YUKI_RUNTIME_ADAPTERS` > `"auto"`). */
export function resolveRuntimeAdapterMode(
  config?: RuntimeAdapterRoutingConfig,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeAdapterMode {
  const raw = config?.mode ?? env.YUKI_RUNTIME_ADAPTERS?.trim().toLowerCase();
  if (raw === undefined || raw === "") {
    return "auto";
  }
  if (raw === "acp" || raw === "auto") {
    return raw;
  }
  throw new AdapterDependencyError(
    "adapter_invalid",
    "acp",
    `Invalid YUKI_RUNTIME_ADAPTERS=${JSON.stringify(raw)}; expected "auto" or "acp"`,
  );
}

function toHostBloodAdapterLaunch(
  plan: AdapterLaunchPlan,
  model: string | undefined,
  leaderEnforcement: "unverified" | "verified" | undefined,
): ResolvedHostBloodAdapterLaunch {
  return {
    driverProtocol: "acp",
    acpCommand: plan.bloodStart.acpCommand,
    acpArgs: plan.bloodStart.acpArgs,
    hasProfileEnv: plan.hasProfileEnv,
    envPairs: plan.envPairs,
    ...(plan.restricted ? { restricted: true } : {}),
    ...(plan.restricted && leaderEnforcement === "verified"
      ? { leaderEnforcement: "verified" as const }
      : {}),
    ...(plan.bloodStart.timeoutMs === undefined
      ? {}
      : { timeoutMs: plan.bloodStart.timeoutMs }),
    ...(model === undefined ? {} : { model }),
    transport: plan.transport,
    lodyExtensions: plan.lodyExtensions,
    version: plan.version,
  };
}

// This driver is the same binary as the broker. Never confer its restrictions
// on a PATH-discovered adapter or an arbitrary command override.
async function restrictedCli(
  runtime: "codex" | "claude",
  binary: string,
  config: RuntimeAdapterRoutingConfig | undefined,
  profileHome: string | undefined,
  model: string | undefined,
): Promise<ResolvedHostBloodAdapterLaunch> {
  const env = config?.env ?? process.env;
  const locator = (
    runtime === "codex" ? env.CODEX_PATH : env.CLAUDE_CODE_EXECUTABLE
  )?.trim();
  const cli = await resolveExecutablePath(
    locator === undefined || locator === "" ? runtime : locator,
    env,
    config?.searchDirs,
  );
  if (cli === null) {
    throw new AdapterDependencyError(
      "adapter_missing",
      runtime,
      `Leader requires the ${runtime} CLI`,
    );
  }
  const extra = { [LEADER_ENV_MARKER]: "1" };
  const vendor =
    runtime === "codex" ? /^(?:OPENAI_|CODEX_)/u : /^(?:ANTHROPIC_|CLAUDE_)/u;
  const inherited = Object.fromEntries(
    Object.entries(env).filter(
      ([key, value]) =>
        value !== undefined &&
        (/^(?:HOME|PATH|USER|LOGNAME|LANG|TMPDIR|SHELL|TERM|TZ|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|LC_.*)$/iu.test(
          key,
        ) ||
          vendor.test(key)),
    ),
  );
  const isolated =
    profileHome === undefined
      ? undefined
      : await buildIsolatedAdapterEnv(runtime, profileHome, {
          inherited,
          extraEnv: extra,
        });
  const envPairs =
    isolated?.envPairs ??
    Object.entries({ ...inherited, ...extra }).map(
      ([key, value]) => `${key}=${value}`,
    );
  return {
    driverProtocol: "acp",
    acpCommand: binary,
    acpArgs: [
      "leader-acp",
      runtime,
      cli,
      randomUUID(),
      ...leaderCliArgs(runtime, false),
    ],
    envPairs,
    hasProfileEnv: isolated !== undefined,
    ...(config?.startTimeoutMs === undefined
      ? {}
      : { timeoutMs: config.startTimeoutMs }),
    restricted: true,
    leaderEnforcement: "verified",
    transport: "native-acp",
    lodyExtensions: false,
    version: null,
    ...(model === undefined ? {} : { model }),
  };
}

/**
 * Resolves Host Blood ACP launch options from `runtime-adapters.ts` for production
 * session startup (`LocalDaemon.resolveBloodLaunch`).
 *
 * - In `"acp"` mode (or when an explicit override is configured for `runtime`), missing
 *   or invalid adapters and unverified Leader launches ALWAYS throw `AdapterDependencyError`
 *   (`fallbackToOar: false`) and NEVER fall back to OAR.
 * - In `"auto"` mode, installed Lody adapters (`codex`, `claude`) and Tier-1 / `acp.<slug>`
 *   CLIs route through Blood ACP. Missing dependencies fail here before session creation.
 */
export async function resolveHostBloodAdapterLaunch(
  runtime: string,
  options: {
    readonly config?: RuntimeAdapterRoutingConfig | undefined;
    readonly bloodServerBin?: string | undefined;
    readonly model?: string | undefined;
    readonly profileHome?: string | undefined;
    readonly restricted?: boolean | undefined;
    readonly leaderEnforcement?: "unverified" | "verified" | undefined;
    readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  } = {},
): Promise<ResolvedHostBloodAdapterLaunch | null> {
  const config = options.config;
  const env = config?.env ?? process.env;
  const mode = resolveRuntimeAdapterMode(config, env);

  const hasExplicitOverride =
    config?.overrides?.[runtime] !== undefined ||
    config?.customAcpCommands?.[runtime] !== undefined;
  if (
    mode === "auto" &&
    !hasExplicitOverride &&
    !isBloodAcpAdapterRuntime(runtime)
  ) {
    return null;
  }

  const leaderEnforcement =
    options.leaderEnforcement ?? config?.leaderEnforcement;

  if (mode === "auto" && !hasExplicitOverride) {
    if (options.restricted === true && leaderEnforcement !== "verified") {
      if (
        options.bloodServerBin !== undefined &&
        (runtime === "codex" || runtime === "claude")
      ) {
        return restrictedCli(
          runtime,
          options.bloodServerBin,
          config,
          options.profileHome,
          options.model,
        );
      }
      assertAdapterLeaderAllowed(runtime, leaderEnforcement);
    }
    if (
      (runtime === "acp" || runtime.startsWith("acp.")) &&
      parseEnvAcpOverride(env) === undefined
    ) {
      return null;
    }
  }
  const plan = await resolveAdapterLaunchPlan(runtime, {
    ...config,
    env,
    profileHome: options.profileHome,
    extraEnv: options.extraEnv,
    restricted: options.restricted,
    leaderEnforcement,
  });
  return toHostBloodAdapterLaunch(plan, options.model, leaderEnforcement);
}
