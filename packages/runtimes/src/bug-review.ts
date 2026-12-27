import type { SessionOptions } from "@botiverse/oar";

/** All runtimes also run behind the host's workspace guard. */
export function bugReviewRuntimeOptions(
  runtime: string,
): Partial<SessionOptions> {
  if (runtime === "codex") {
    return { env: { OAR_CODEX_SANDBOX: "read-only" } };
  }
  if (runtime === "claude") {
    return {
      disallowedTools: [
        "Write",
        "Edit",
        "NotebookEdit",
        "Agent",
        "Task",
        "AskUserQuestion",
      ],
    };
  }
  return {};
}
