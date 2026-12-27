import { taskMessageMeta, type MessageView } from "@yuki/client-contracts";
import { uiText } from "../../i18n";

export type TaskMessageRole = "leader" | "executor";

export interface TaskRoleContext {
  /** Whether the conversation is a task execution timeline (live or read-only snapshot). */
  isTask: boolean;
  /** The task's executor agent id, when known. */
  executorId?: string | null;
  /** Agent ids acting as project Leader or global Leader for this task. */
  leaderIds?: readonly string[];
}

function hasStringEntries(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((entry) => typeof entry === "string" && entry.length > 0)
  );
}

/**
 * Determine whether an agent message in a task timeline speaks as the Leader or the task Executor.
 *
 * Explicit host metadata (`data.taskRole`) is authoritative so identical agent IDs and identical
 * display names are always separated by source. Historical rows without `taskRole` fall back to
 * structural facts (`taskRunId`, `taskReport`, `progressForRunId`, steer/delivery metadata, and
 * known Leader/Executor bindings) without ever hardcoding names or altering the agent's real name.
 */
export function resolveTaskMessageRole(
  message: MessageView,
  context?: TaskRoleContext,
  options?: { steered?: boolean; progress?: boolean },
): TaskMessageRole | undefined {
  if (
    message.author !== "agent" ||
    message.agentId === null ||
    message.agentId === ""
  ) {
    return undefined;
  }

  const meta = taskMessageMeta(message.data);
  if (meta.taskRole === "leader" || meta.taskRole === "executor") {
    return meta.taskRole;
  }
  // Another explicit role (e.g. cross-worker message or reviewer) must not be coerced.
  if (meta.taskRole !== null) {
    return undefined;
  }
  const rawRole = message.data.taskRole;
  if (typeof rawRole === "string" && rawRole.length > 0) {
    return undefined;
  }

  const hasExecutorSignal =
    meta.taskRunId !== null ||
    meta.taskReport ||
    meta.progressForRunId !== null ||
    meta.progressForReplyId !== null ||
    options?.progress === true;
  if (context?.isTask !== true && !hasExecutorSignal) {
    return undefined;
  }

  if (hasExecutorSignal) {
    return "executor";
  }

  if (message.text.startsWith("[Worker #")) {
    return undefined;
  }

  const isKnownLeader = Boolean(context?.leaderIds?.includes(message.agentId));
  const isExecutorAgent = Boolean(
    context?.executorId && message.agentId === context.executorId,
  );
  const isExternal =
    options?.steered === true ||
    Array.isArray(message.data.joined) ||
    hasStringEntries(message.data.joined) ||
    message.data.delivery !== undefined;

  if (isExternal) {
    if (isKnownLeader) {
      return "leader";
    }
    // Executor progress comments use `deliver: false` and never carry `joined` or `delivery`.
    // An external/steered comment carrying the executor's own agent id came from the Leader.
    if (isExecutorAgent) {
      return "leader";
    }
    return undefined;
  }

  if (isExecutorAgent) {
    return "executor";
  }
  if (isKnownLeader) {
    return "leader";
  }
  return undefined;
}

/** Localized short role text shown beside an agent name in task chats. */
export function taskRoleLabel(
  role: TaskMessageRole | undefined,
): string | undefined {
  if (role === "leader") {
    return uiText("taskRoleLeader");
  }
  if (role === "executor") {
    return uiText("taskRoleExecutor");
  }
  return undefined;
}

/** Combined accessible name: keeps the agent's real name and appends the localized role when set. */
export function senderWithRole(
  name: string,
  role: TaskMessageRole | undefined,
): string {
  const label = taskRoleLabel(role);
  return label !== undefined && label !== ""
    ? `${name}${uiText("stepSeparator")}${label}`
    : name;
}
