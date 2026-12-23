/*
 * Single source of truth for where each built-in runtime stores its user-level MCP server
 * configuration files, and the syntax shape each file uses.
 *
 * Every runtime in `AGENT_RUNTIMES` must have an explicit entry in `RUNTIME_MCP_CONFIG_SPECS`
 * (either its config file resolvers or `() => []` when Yuki does not import user-level MCP files
 * for that runtime), so adding a new runtime forces a conscious decision at compile time.
 */
import { join } from "node:path";
import { AGENT_RUNTIMES } from "@yuki/client-contracts";

/** Built-in runtime identifiers listed in `AGENT_RUNTIMES`. */
export type BuiltinRuntimeId = (typeof AGENT_RUNTIMES)[number];

/** Environment map as read when locating runtime MCP configuration files. */
export type RuntimeMcpEnv = Readonly<Record<string, string | undefined>>;

/** Wire/config syntax shape used by a runtime's MCP configuration file. */
export type RuntimeMcpConfigShape =
  | "claude"
  | "gemini"
  | "opencode"
  | "codex"
  | "vibe";

export interface RuntimeMcpConfigFile {
  readonly runtime: BuiltinRuntimeId;
  readonly path: string;
  readonly shape: RuntimeMcpConfigShape;
}

export interface RuntimeMcpLocationContext {
  readonly home: string;
  readonly configDir: string;
  readonly variable: (name: string) => string | undefined;
}

export type RuntimeMcpConfigResolver = (
  ctx: RuntimeMcpLocationContext,
) => readonly Omit<RuntimeMcpConfigFile, "runtime">[];

/** Read a non-empty environment variable; case-insensitive on Windows (`win32`). */
function readEnvVariable(
  env: RuntimeMcpEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[name];
  if (direct !== undefined && direct !== "") return direct;
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
}

/**
 * Compile-time exhaustive MCP configuration file specification for every runtime in
 * `AGENT_RUNTIMES`. Runtimes without user-level MCP config discovery explicitly return `[]`.
 */
export const RUNTIME_MCP_CONFIG_SPECS: Readonly<
  Record<BuiltinRuntimeId, RuntimeMcpConfigResolver>
> = {
  claude: ({ home, variable }) => [
    {
      path: join(variable("CLAUDE_CONFIG_DIR") ?? home, ".claude.json"),
      shape: "claude",
    },
  ],
  codex: ({ home, variable }) => [
    {
      path: join(variable("CODEX_HOME") ?? join(home, ".codex"), "config.toml"),
      shape: "codex",
    },
  ],
  cursor: ({ home }) => [
    {
      path: join(home, ".cursor", "mcp.json"),
      shape: "claude",
    },
  ],
  pi: ({ home, variable }) => [
    {
      path: join(
        variable("OAR_PI_AGENT_DIR") ??
          variable("PI_CODING_AGENT_DIR") ??
          join(home, ".pi", "agent"),
        "mcp.json",
      ),
      shape: "claude",
    },
  ],
  opencode: ({ configDir, variable }) => {
    const dir = variable("OPENCODE_CONFIG_DIR") ?? join(configDir, "opencode");
    return [
      { path: join(dir, "opencode.json"), shape: "opencode" },
      { path: join(dir, "opencode.jsonc"), shape: "opencode" },
    ];
  },
  antigravity: ({ home }) => [
    {
      path: join(home, ".gemini", "settings.json"),
      shape: "gemini",
    },
    {
      path: join(home, ".gemini", "config", "mcp_config.json"),
      shape: "claude",
    },
  ],
  qwen: ({ home, variable }) => [
    {
      path: join(variable("QWEN_HOME") ?? join(home, ".qwen"), "settings.json"),
      shape: "claude",
    },
  ],
  vibe: ({ home, variable }) => [
    {
      path: join(variable("VIBE_HOME") ?? join(home, ".vibe"), "config.toml"),
      shape: "vibe",
    },
  ],
  grok: () => [],
  bottega: () => [],
  codebuddy: () => [],
  devin: () => [],
  dsh: () => [],
  factory: () => [],
  kimi: () => [],
  muse: () => [],
  qoder: () => [],
};

/**
 * Deterministic scan order across all built-in runtimes: preserves the established discovery
 * precedence (`claude`, `codex`, `cursor`, `pi`, `opencode`, `antigravity`, `qwen`, `vibe`)
 * followed by any remaining runtimes in `AGENT_RUNTIMES`.
 */
const PREFERRED_SCAN_PREFIX: readonly BuiltinRuntimeId[] = [
  "claude",
  "codex",
  "cursor",
  "pi",
  "opencode",
  "antigravity",
  "qwen",
  "vibe",
];

export const RUNTIME_MCP_SCAN_ORDER: readonly BuiltinRuntimeId[] = [
  ...PREFERRED_SCAN_PREFIX,
  ...AGENT_RUNTIMES.filter((id) => !PREFERRED_SCAN_PREFIX.includes(id)),
];

/** Resolve all candidate user-level MCP configuration files for a home directory and environment. */
export function runtimeMcpFiles(
  home: string,
  env: RuntimeMcpEnv,
  platform: NodeJS.Platform = process.platform,
): RuntimeMcpConfigFile[] {
  const variable = (name: string): string | undefined =>
    readEnvVariable(env, name, platform);
  const configDir = variable("XDG_CONFIG_HOME") ?? join(home, ".config");
  const ctx: RuntimeMcpLocationContext = { home, configDir, variable };
  const files: RuntimeMcpConfigFile[] = [];
  for (const runtime of RUNTIME_MCP_SCAN_ORDER) {
    for (const entry of RUNTIME_MCP_CONFIG_SPECS[runtime](ctx)) {
      files.push({
        runtime,
        path: entry.path,
        shape: entry.shape,
      });
    }
  }
  return files;
}
