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
  const reason =
    refused?.launchArgs ??
    refused?.disallowedTools ??
    refused?.mcpServers ??
    (runtime === "claude" ? refused?.userConfiguration : refused?.env);
  if (reason !== undefined)
    return `Leader restrictions unavailable on ${runtime}: ${reason}`;
  if (runtime === "claude" || runtime === "codex") return undefined;
  return `Leader restrictions unavailable on ${runtime}. Choose Claude Code or Codex.`;
}

export function leaderOptions(
  runtime: string,
  refused: RefusedSessionOptions,
  asks: boolean,
): Partial<SessionOptions> {
  const refusal = leaderRefusal(runtime, refused);
  if (refusal !== undefined) throw new Error(refusal);
  // Only Claude Code and Codex come past `leaderRefusal`.
  if (runtime === "codex")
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

/** Recognize only the per-process switches sent by the host over session.start. */
export function isLeaderLaunch(options: SessionOptions): boolean {
  return (
    options.launchArgs?.includes("--restricted") === true ||
    options.disallowedTools?.includes(leaderDeny) === true
  );
}
