import type {
  RefusedSessionOptions,
  RuntimeSessionOptionsPatch,
} from "./contracts";
import { AGENT_RUNTIMES } from "@yuki/client-contracts";

type BuiltinRuntime = (typeof AGENT_RUNTIMES)[number];
type LeaderRuntime = "claude" | "codex" | "antigravity";

const KNOWN_RUNTIMES = new Set<string>(AGENT_RUNTIMES);

/** Compile-time exhaustive narrowing for built-in runtimes that support Leader sessions. */
function leaderRuntimeOf(runtime: string): LeaderRuntime | undefined {
  if (!KNOWN_RUNTIMES.has(runtime)) {
    return undefined;
  }
  const id = runtime as BuiltinRuntime;
  switch (id) {
    case "claude":
    case "codex":
    case "antigravity":
      return id;
    case "opencode":
    case "pi":
    case "grok":
    case "qwen":
    case "cursor":
    case "vibe":
    case "bottega":
    case "codebuddy":
    case "devin":
    case "dsh":
    case "factory":
    case "kimi":
    case "muse":
    case "qoder":
      return undefined;
    default: {
      const _exhaustive: never = id;
      return _exhaustive;
    }
  }
}

/** Canonical MCP bridge server name shared by host tools, Leader allowlist, and remote daemon. */
export const YUKI_MCP_BRIDGE_NAME = "yuki";

/** Built-in embedded browser MCP server name (allowed for Workers and ordinary chats, forbidden for Leaders). */
export const YUKI_BROWSER_MCP_NAME = "yuki-browser";

/** Whether an MCP server name is permitted on a Leader session (strictly `yuki` alone). */
export function isLeaderAllowedMcpServer(name: string): boolean {
  return name === YUKI_MCP_BRIDGE_NAME;
}

/** Strip every MCP server forbidden on Leader sessions (including `yuki-browser` and catalog servers). */
export function filterLeaderMcpServers<T extends { readonly name: string }>(
  servers: readonly T[],
): T[] {
  return servers.filter((server) => isLeaderAllowedMcpServer(server.name));
}

// Deliberately invalid in stock OAR. An older SSH adapter must reject this
// instead of opening a thread that inherited the user's MCP servers.
const leaderDeny = "yuki:leader";

// Marker carried in `SessionOptions.env` for runtimes without native CLI deny
// flags (Antigravity), so SSH permission checks still recognize a Leader launch.
const leaderEnv = "YUKI_LEADER";

const codexDisabled = [
  "shell_tool",
  "unified_exec",
  "multi_agent",
  "multi_agent_v2",
  "apps",
  "plugins",
  "hooks",
  "view_image",
  "image_generation",
  "browser_use",
  "computer_use",
  "code_mode",
  "js_repl",
  "request_permissions_tool",
  "skill_mcp_dependency_install",
  "memories",
];

/**
 * Why a runtime cannot open a Leader session, in the words the host refuses it with; undefined
 * when it can. The one judgement of what may be a Leader: the host's refusal at open and the
 * rows a page picks a Leader from (`rowOf`, `Agents.view`) both say it from here. It reads what
 * the runtime declares, which is all a page can be told before anything opens; a CLI too old
 * for an option is the host's to say when the session opens.
 */
export function leaderRefusal(
  runtime: string,
  refused: RefusedSessionOptions | undefined,
): string | undefined {
  const leader = leaderRuntimeOf(runtime);
  if (leader === "antigravity") {
    const reason = refused?.mcpServers ?? refused?.env;
    if (reason !== undefined) {
      return `Leader restrictions unavailable on ${runtime}: ${reason}`;
    }
    return undefined;
  }
  const reason =
    refused?.launchArgs ??
    refused?.disallowedTools ??
    refused?.mcpServers ??
    (leader === "claude" ? refused?.userConfiguration : refused?.env);
  if (reason !== undefined) {
    return `Leader restrictions unavailable on ${runtime}: ${reason}`;
  }
  if (leader !== undefined) {
    return undefined;
  }
  return `Leader restrictions unavailable on ${runtime}. Choose Claude Code, Codex, or Antigravity.`;
}

export function leaderOptions(
  runtime: string,
  refused: RefusedSessionOptions,
  asks: boolean,
): RuntimeSessionOptionsPatch {
  const refusal = leaderRefusal(runtime, refused);
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  const leader = leaderRuntimeOf(runtime)!;
  switch (leader) {
    case "antigravity":
      return {
        // agy acp exposes no verified native tool-denial or user-configuration
        // exclusion; mark the launch in env so SSH checks still recognize it.
        env: { [leaderEnv]: "1" },
      };
    case "codex":
      return {
        // The driver also requires a read-only receipt before sending prompts.
        env: { OAR_CODEX_SANDBOX: "read-only" },
        disallowedTools: [leaderDeny],
        launchArgs: [
          "--strict-config",
          "-c",
          'web_search="disabled"',
          "-c",
          "mcp_servers={}",
          ...codexDisabled.flatMap((feature) => ["--disable", feature]),
        ],
      };
    case "claude":
      return {
        userConfiguration: { exclude: ["mcp"] },
        launchArgs: [
          "--restricted",
          "--disable-slash-commands",
          "--permission-mode",
          "default",
          "--allowedTools",
          `mcp__${YUKI_MCP_BRIDGE_NAME}`,
          "--tools",
          asks ? "AskUserQuestion" : "",
        ],
        disallowedTools: [
          "Bash",
          "PowerShell",
          "Read",
          "Write",
          "Edit",
          "NotebookEdit",
          "Agent",
          "Task",
          "Skill",
          `mcp__${YUKI_BROWSER_MCP_NAME}`,
          ...(asks ? [] : ["AskUserQuestion"]),
        ],
      };
    default: {
      const _exhaustive: never = leader;
      return _exhaustive;
    }
  }
}

/** Recognize only the per-process switches sent by the host over session.start. */
export function isLeaderLaunch(
  options: RuntimeSessionOptionsPatch & { readonly cwd?: string },
): boolean {
  return (
    options.launchArgs?.includes("--restricted") === true ||
    options.disallowedTools?.includes(leaderDeny) === true ||
    options.env?.[leaderEnv] === "1"
  );
}

/** The Blood broker and the portable SSH daemon start the same restricted CLIs. */
export function leaderCliArgs(
  runtime: "codex" | "claude",
  asks: boolean,
): string[] {
  const policy = leaderOptions(runtime, {}, asks);
  const argv =
    runtime === "codex"
      ? [
          "app-server",
          "-c",
          'sandbox_mode="read-only"',
          "-c",
          'approval_policy="never"',
        ]
      : [
          "-p",
          "--verbose",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--disallowedTools",
          ...(policy.disallowedTools ?? []),
        ];
  return [...argv, ...(policy.launchArgs ?? [])];
}
