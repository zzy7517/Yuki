/*
 * Single source of truth for where each built-in runtime keeps its native MCP server
 * configuration and user-wide skills directory.
 *
 * Shared by `apps/host` and `apps/remote` so discovery, native MCP syncing, and skill symlink
 * placement all agree on paths, config formats, and `~/.agents/skills` sharing rules.
 * Paths and formats are verified against each runtime's own loader and Magpie's target table.
 */
import { join, resolve } from "node:path";

/** Process environment as runtimes read it. */
export type RuntimeEnv = Record<string, string | undefined>;

/** Read an environment variable using the case rules of the current OS. */
export function envVar(env: RuntimeEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined && direct !== "") {
    return direct;
  }
  if (process.platform !== "win32") {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
}

/**
 * Native MCP configuration file format of a runtime:
 * - `claude`: JSON `{ mcpServers: { [name]: { type, command, args, env | url, headers } } }`
 * - `cursor`: JSON `{ mcpServers: { [name]: { command, args, env | url, headers } } }`
 * - `pi`: JSON `{ mcpServers: { [name]: { command, args, env | url, headers } } }` (Pi native)
 * - `opencode`: JSON/JSONC `{ mcp: { [name]: { type: "local"|"remote", command: [...], environment | url, headers, enabled } } }`
 * - `antigravity`: JSON `{ mcpServers: { [name]: { command, args, env | serverUrl, headers, type? } } }`
 * - `gemini`: JSON `{ mcpServers: { [name]: { command, args, env | httpUrl | url, headers } } }` (legacy/read compat)
 * - `qwen`: JSON `{ mcpServers: { [name]: { command, args, env | httpUrl | (type: "sse", url), headers } } }`
 * - `codex`: TOML `[mcp_servers.<name>]` (`command/args/env` or `url/http_headers`)
 * - `grok`: TOML `[mcp_servers.<name>]` (`command/args/env` or `url/headers`)
 * - `vibe`: TOML `[[mcp_servers]]` array of tables (read-only discovery; not written natively)
 * - `omp`: JSON `{ mcpServers: { [name]: { command, args, env | type, url, headers } } }` (Qoder)
 * - `devin`: JSON `{ mcpServers: { [name]: { transport, command, args, env | url, headers } } }`
 * - `kimi`: JSON `{ mcpServers: { [name]: { command, args, env | transport, url, headers } } }`
 */
export type NativeMcpFormat =
  | "claude"
  | "cursor"
  | "pi"
  | "opencode"
  | "antigravity"
  | "gemini"
  | "qwen"
  | "codex"
  | "grok"
  | "vibe"
  | "omp"
  | "devin"
  | "kimi";

export interface NativeMcpFile {
  runtime: string;
  path: string;
  format: NativeMcpFormat;
  /** Primary file written when syncing this runtime; false for read-only fallback files. */
  primary: boolean;
  /** False when Yuki only discovers servers from this file and does not write into it. */
  writable: boolean;
}

export interface NativeMcpSpec {
  runtime: string;
  files: (home: string, env: RuntimeEnv) => NativeMcpFile[];
}

const xdgConfigHome = (home: string, env: RuntimeEnv): string =>
  envVar(env, "XDG_CONFIG_HOME") ?? join(home, ".config");

const claudeDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "CLAUDE_CONFIG_DIR") ?? join(home, ".claude");

const codexDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "CODEX_HOME") ?? join(home, ".codex");

const piDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "OAR_PI_AGENT_DIR") ??
  envVar(env, "PI_CODING_AGENT_DIR") ??
  join(home, ".pi", "agent");

const opencodeDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "OPENCODE_CONFIG_DIR") ??
  join(xdgConfigHome(home, env), "opencode");

const grokDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "GROK_HOME") ?? join(home, ".grok");

const qwenDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "QWEN_HOME") ?? join(home, ".qwen");

const vibeDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "VIBE_HOME") ?? join(home, ".vibe");

const codebuddyDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "CODEBUDDY_CONFIG_DIR") ?? join(home, ".codebuddy");

const devinDir = (home: string, env: RuntimeEnv): string =>
  join(xdgConfigHome(home, env), "devin");

const factoryDir = (home: string): string => join(home, ".factory");

const kimiDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "KIMI_CODE_HOME") ?? join(home, ".kimi-code");

const qoderDir = (home: string): string => join(home, ".qoder");

const dshDir = (home: string, env: RuntimeEnv): string =>
  envVar(env, "DSH_HOME") ?? join(home, ".dsh");

/**
 * Every built-in runtime's native MCP configuration files, in canonical order.
 * The first `primary: true` entry per runtime is the file written when syncing that runtime;
 * additional entries (e.g. `opencode.jsonc`, legacy `~/.gemini/settings.json`) are read during
 * discovery so user-owned servers there are still surfaced.
 */
export const NATIVE_MCP_SPECS: readonly NativeMcpSpec[] = [
  {
    runtime: "claude",
    files: (home, env) => [
      {
        runtime: "claude",
        path: join(envVar(env, "CLAUDE_CONFIG_DIR") ?? home, ".claude.json"),
        format: "claude",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "codex",
    files: (home, env) => [
      {
        runtime: "codex",
        path: join(codexDir(home, env), "config.toml"),
        format: "codex",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "cursor",
    files: (home) => [
      {
        runtime: "cursor",
        path: join(home, ".cursor", "mcp.json"),
        format: "cursor",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "pi",
    files: (home, env) => [
      {
        runtime: "pi",
        path: join(piDir(home, env), "mcp.json"),
        format: "pi",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "opencode",
    files: (home, env) => {
      const dir = opencodeDir(home, env);
      return [
        {
          runtime: "opencode",
          path: join(dir, "opencode.json"),
          format: "opencode",
          primary: true,
          writable: true,
        },
        {
          runtime: "opencode",
          path: join(dir, "opencode.jsonc"),
          format: "opencode",
          primary: false,
          writable: false,
        },
      ];
    },
  },
  {
    runtime: "antigravity",
    files: (home) => [
      {
        runtime: "antigravity",
        path: join(home, ".gemini", "config", "mcp_config.json"),
        format: "antigravity",
        primary: true,
        writable: true,
      },
      {
        runtime: "antigravity",
        path: join(home, ".gemini", "settings.json"),
        format: "gemini",
        primary: false,
        writable: false,
      },
    ],
  },
  {
    runtime: "grok",
    files: (home, env) => [
      {
        runtime: "grok",
        path: join(grokDir(home, env), "config.toml"),
        format: "grok",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "qwen",
    files: (home, env) => [
      {
        runtime: "qwen",
        path: join(qwenDir(home, env), "settings.json"),
        format: "qwen",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "vibe",
    files: (home, env) => [
      {
        runtime: "vibe",
        path: join(vibeDir(home, env), "config.toml"),
        format: "vibe",
        primary: true,
        writable: false,
      },
    ],
  },
  {
    runtime: "codebuddy",
    files: (home, env) => [
      {
        runtime: "codebuddy",
        path: join(codebuddyDir(home, env), ".mcp.json"),
        format: "claude",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "devin",
    files: (home, env) => [
      {
        runtime: "devin",
        path: join(devinDir(home, env), "mcp_config.json"),
        format: "devin",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "factory",
    files: (home) => [
      {
        runtime: "factory",
        path: join(factoryDir(home), "mcp.json"),
        format: "claude",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "kimi",
    files: (home, env) => [
      {
        runtime: "kimi",
        path: join(kimiDir(home, env), "mcp.json"),
        format: "kimi",
        primary: true,
        writable: true,
      },
    ],
  },
  {
    runtime: "qoder",
    files: (home) => [
      {
        runtime: "qoder",
        path: join(qoderDir(home), "settings.json"),
        format: "omp",
        primary: true,
        writable: true,
      },
    ],
  },
];

/** All native MCP configuration files to scan for discovery. */
export function nativeMcpFiles(home: string, env: RuntimeEnv): NativeMcpFile[] {
  return NATIVE_MCP_SPECS.flatMap((spec) => spec.files(home, env));
}

/** The primary native MCP configuration target for one runtime, or undefined when unsupported. */
export function primaryMcpFile(
  runtime: string,
  home: string,
  env: RuntimeEnv,
): NativeMcpFile | undefined {
  const spec = NATIVE_MCP_SPECS.find((one) => one.runtime === runtime);
  return spec?.files(home, env).find((file) => file.primary);
}

/* ------------------------------------------------------------------ Skills */

/** The user-wide cross-runtime shared skills folder (`~/.agents/skills`). */
export function sharedSkillsDirectory(home: string): string {
  return resolve(join(home, ".agents", "skills"));
}

export interface NativeSkillSpec {
  runtime: string;
  folder: (home: string, env: RuntimeEnv) => string;
  /**
   * Whether this runtime reads `~/.agents/skills` in addition to its own skills directory
   * (aligned with Magpie's `readsShared`). When a skill already lives in `~/.agents/skills`,
   * Yuki avoids creating a duplicate link inside this runtime's own directory.
   */
  readsShared: boolean;
  /**
   * Whether this runtime cannot follow symlinks in its skills directory and requires marked copies
   * (aligned with Magpie's `linkBlind`: Antigravity).
   */
  requiresCopy?: boolean;
}

export interface ResolvedSkillRoot {
  runtime: string;
  directory: string;
  readsShared: boolean;
  requiresCopy: boolean;
}

/**
 * Single source of truth for every built-in runtime's user-wide skills directory and
 * `~/.agents/skills` sharing behavior.
 */
export const NATIVE_SKILL_SPECS: readonly NativeSkillSpec[] = [
  {
    runtime: "claude",
    folder: (home, env) => join(claudeDir(home, env), "skills"),
    readsShared: false,
  },
  {
    runtime: "codex",
    folder: (home, env) => join(codexDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "pi",
    folder: (home, env) => join(piDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "opencode",
    folder: (home, env) => join(opencodeDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "antigravity",
    folder: (home) => join(home, ".gemini", "config", "skills"),
    readsShared: false,
    requiresCopy: true,
  },
  {
    runtime: "grok",
    folder: (home, env) => join(grokDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "qwen",
    folder: (home, env) => join(qwenDir(home, env), "skills"),
    readsShared: false,
  },
  {
    runtime: "cursor",
    folder: (home) => join(home, ".cursor", "skills"),
    readsShared: false,
  },
  {
    runtime: "vibe",
    folder: (home, env) => join(vibeDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "codebuddy",
    folder: (home, env) => join(codebuddyDir(home, env), "skills"),
    readsShared: false,
  },
  {
    runtime: "devin",
    folder: (home, env) => join(devinDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "dsh",
    folder: (home, env) => join(dshDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "factory",
    folder: (home) => join(factoryDir(home), "skills"),
    readsShared: true,
  },
  {
    runtime: "kimi",
    folder: (home, env) => join(kimiDir(home, env), "skills"),
    readsShared: true,
  },
  {
    runtime: "qoder",
    folder: (home) => join(qoderDir(home), "skills"),
    readsShared: false,
  },
];

/** Resolved absolute skill directories for every supported runtime. */
export function nativeSkillRoots(
  home: string,
  env: RuntimeEnv,
): ResolvedSkillRoot[] {
  return NATIVE_SKILL_SPECS.map((spec) => ({
    runtime: spec.runtime,
    directory: resolve(spec.folder(home, env)),
    readsShared: spec.readsShared,
    requiresCopy: spec.requiresCopy === true,
  }));
}
