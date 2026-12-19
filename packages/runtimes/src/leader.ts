import type { RefusedSessionOptions, SessionOptions } from "@botiverse/oar";

// Deliberately invalid in stock OAR. An older SSH adapter must reject this
// instead of opening a thread that inherited the user's MCP servers.
const leaderDeny = "yuki:leader";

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

export function leaderOptions(
  runtime: string,
  refused: RefusedSessionOptions,
  asks: boolean,
): Partial<SessionOptions> {
  const reason =
    refused.launchArgs ??
    refused.disallowedTools ??
    refused.mcpServers ??
    (runtime === "claude" ? refused.userConfiguration : refused.env);
  if (reason !== undefined) {
    throw new Error(`Leader restrictions unavailable on ${runtime}: ${reason}`);
  }
  if (runtime === "claude") {
    return {
      userConfiguration: { exclude: ["mcp"] },
      launchArgs: [
        "--restricted",
        "--disable-slash-commands",
        "--permission-mode",
        "default",
        "--allowedTools",
        "mcp__yuki",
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
        ...(asks ? [] : ["AskUserQuestion"]),
      ],
    };
  }
  if (runtime === "codex") {
    return {
      // OAR also sends this sandbox explicitly in thread/resume and thread/fork.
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
  }
  throw new Error(
    `Leader restrictions unavailable on ${runtime}. Choose Claude Code or Codex.`,
  );
}

/** Recognize only the per-process switches sent by the host over session.start. */
export function isLeaderLaunch(options: SessionOptions): boolean {
  return (
    options.launchArgs?.includes("--restricted") === true ||
    options.disallowedTools?.includes(leaderDeny) === true
  );
}
