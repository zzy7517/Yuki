import type { TaskRuntime } from "./task-runtime";
import type { TaskToolServer } from "../sessions";
import { describeConversation } from "../conversations/scope";
import type { Owner } from "./task-workspace";
import { Refusal } from "@yuki/host-core/wire";
import { onThisHost } from "../agent-files";
import { serveComputerMcpTools } from "../mcp/computer";

/**
 * Built-in `yuki-computer` MCP server for a non-Leader Worker or ordinary conversation session
 * on this machine. Refuses what `serveBrowserTools` refuses (Leader, the global Leader's door,
 * an isolated conversation) and, beyond it, a session whose agent is on another machine: the
 * helper is on this one and nowhere else. Served only while the switch is on: the helper is
 * started for a session that may use it (the session waits for its handshake, bounded by the
 * connect time), and the tools are what the handshake says; each tool handler asks again at
 * call time.
 */
export async function serveComputerTools(
  runtime: TaskRuntime,
  agentId: string,
  _conversationId: string | null,
  scope?: {
    projectId?: string;
    chat: () => string | null;
    isLeader: () => boolean;
    sessionId: string;
    taskId: string | null;
  },
): Promise<TaskToolServer | undefined> {
  const deps = runtime.deps;
  const computer = deps.computerUse;
  if (computer === undefined || scope === undefined) {
    return undefined;
  }
  const conversationIdOf = (): string | null => scope.chat();
  const isLeader = (): boolean => {
    if (scope.isLeader()) {
      return true;
    }
    const door = deps.globalLeader?.();
    const cid = conversationIdOf();
    return (
      door !== null &&
      door !== undefined &&
      cid !== null &&
      door.conversationId === cid
    );
  };
  if (isLeader()) {
    return undefined;
  }
  const currentId = conversationIdOf();
  const conversation =
    currentId === null ? undefined : deps.conversations.get(currentId);
  const policy =
    conversation === undefined
      ? undefined
      : describeConversation(
          conversation,
          deps.projects.get(conversation.projectId),
        );
  if (policy?.mcpTools === "none") {
    return undefined;
  }
  if (
    conversation === undefined &&
    (scope.projectId === undefined || currentId !== null)
  ) {
    return undefined;
  }
  // The session's machine is the agent's: an agent pinned to any other has its sessions there.
  const local = (): boolean =>
    onThisHost(deps.primary.id, deps.agents.get(agentId)?.machineId);
  if (!local()) {
    return undefined;
  }
  // Only now is the helper started: a session that came this far is one that would be served,
  // so none is started for a Leader's, an isolated conversation's, or another machine's.
  if (!(await computer.connect()) || !computer.offered()) {
    return undefined;
  }

  const resolveOwner = (): Owner => {
    const cid = conversationIdOf();
    if (cid === null) {
      throw new Refusal(
        "no_workspace",
        "No active conversation for computer use",
      );
    }
    const chat = deps.conversations.get(cid);
    if (chat === undefined) {
      throw new Refusal("no_workspace", "The conversation is gone");
    }
    if (
      describeConversation(chat, deps.projects.get(chat.projectId)).mcpTools ===
      "none"
    ) {
      throw new Refusal(
        "computer_policy_denied",
        "Computer use is disabled for this isolated conversation",
      );
    }
    if (chat.taskId !== undefined) {
      return chat.taskId;
    }
    return { conversationId: cid };
  };
  const chatOf = (): string | null => {
    try {
      const owner = resolveOwner();
      return typeof owner === "string"
        ? (deps.conversations.taskChatId(owner) ?? null)
        : owner.conversationId;
    } catch {
      return null;
    }
  };
  // The model's turn under way: a task's run, or the reply a chat is writing.
  /** The owner, or nothing when there is none to operate in now. */
  const ownerOrNull = (): Owner | undefined => {
    try {
      return resolveOwner();
    } catch {
      return undefined;
    }
  };
  const turnId = (): string | undefined => {
    const owner = ownerOrNull();
    if (owner === undefined) {
      return undefined;
    }
    return typeof owner === "string"
      ? runtime.execution.runner.workingRunOf(owner)?.id
      : deps.engine.writingIn(owner.conversationId, agentId);
  };
  const session = computer.session(
    {
      sessionId: scope.sessionId,
      agentId,
      conversationId: chatOf() ?? "",
      taskId: scope.taskId,
      clientId:
        scope.taskId === null
          ? `session:${scope.sessionId}`
          : `task:${scope.taskId}:${scope.sessionId}`,
    },
    turnId,
    chatOf,
  );
  const served = await serveComputerMcpTools({
    computer,
    session,
    owner: resolveOwner,
    isLeader,
    local,
  });
  return served;
}
