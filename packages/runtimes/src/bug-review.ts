import type { RuntimeSessionOptionsPatch } from "./contracts";

/** All runtimes also run behind the host's workspace guard. */
export function bugReviewRuntimeOptions(
  runtime: string,
): RuntimeSessionOptionsPatch {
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
