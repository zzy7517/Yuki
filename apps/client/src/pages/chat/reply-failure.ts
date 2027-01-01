import {
  isAgentRuntime,
  type AgentRuntime,
  type MessageView,
} from "@yuki/client-contracts";
import { uiText } from "../../i18n";
import { problemReason } from "../../services/problem-text";

function failureSummary(code: unknown): string {
  switch (code) {
    case "run_failed":
      return uiText("runGenericFailure");
    case "unavailable":
      return uiText("replyUnavailable");
    case "gone":
      return uiText("replyGone");
    default:
      return uiText("replyFailed");
  }
}

// Existing SSH hosts persist this startup diagnostic as text without a code.
// Match only that envelope, never an agent's output or another kind of failure.
export function missingRemoteCli(
  message: Pick<MessageView, "data" | "text">,
): { runtime: AgentRuntime; command: string } | undefined {
  if (message.data.code !== undefined && message.data.code !== null) {
    return undefined;
  }
  const match =
    /^The reply could not be started: process: remote session\.start failed: missing (?:vendor )?CLI '([a-z0-9-]+)' for '([a-z0-9-]+)' on remote machine\./u.exec(
      message.text,
    );
  const runtime = match?.[2];
  return runtime !== undefined && isAgentRuntime(runtime) && match !== null
    ? { runtime, command: match[1] }
    : undefined;
}

export function replyFailure(
  message: Pick<MessageView, "data" | "text">,
  repeats = false,
): string {
  if (repeats) {
    return uiText("replySameFailure");
  }
  const { code, failureSource } = message.data;
  if (code === "pi_no_answer") {
    return uiText("piNoAnswer");
  }
  if (code === "restart") {
    return uiText("replyRestart");
  }
  const summary = failureSummary(code);
  // Only this explicit source separates the host's explanation from raw git
  // output. A project name may itself contain brackets or an HTTP status code.
  const detail =
    code === "run_failed" && failureSource === "worktree"
      ? message.text
      : problemReason(message.text);
  return detail ? `${summary} ${detail}` : summary;
}

// Failures of the host or of the member's environment, which fail everything
// waiting at once.
const environmentFailures = new Set(["restart", "unavailable"]);

/** Failed replies whose next reply, from the same member, failed the same
 * environment way: those say "for the reason below" instead of repeating it. */
export function sameFailureAsNext(rows: MessageView[]): Set<string> {
  const replies = rows.filter(
    (message) => message.author === "agent" && message.kind === "message",
  );
  const ids = new Set<string>();
  replies.forEach((message, index) => {
    const next = replies[index + 1];
    const { code } = message.data;
    if (
      message.status === "failed" &&
      typeof code === "string" &&
      environmentFailures.has(code) &&
      next.agentId === message.agentId &&
      next.status === "failed" &&
      next.data.code === code
    ) {
      ids.add(message.id);
    }
  });
  return ids;
}
