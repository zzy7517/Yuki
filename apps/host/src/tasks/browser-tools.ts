import type { TaskRuntime } from "./task-runtime";
import type { TaskToolServer } from "../sessions";
import { describeConversation } from "../conversations/scope";
import type { Owner } from "./task-workspace";
import { Refusal } from "@yuki/host-core/wire";
import { serveBrowserMcpTools } from "../mcp/browser";

/**
 * Built-in `yuki-browser` MCP server for a non-Leader Worker or ordinary conversation session.
 * Refuses Leader sessions (`scope?.isLeader()` or global Leader door check) and task-workspace
 * isolated free chats (`policy.mcpTools === "none"`).
 */
export async function serveBrowserTools(
  runtime: TaskRuntime,
  agentId: string,
  conversationId: string | null,
  scope?: {
    projectId?: string;
    chat: () => string | null;
    isLeader: () => boolean;
  },
): Promise<TaskToolServer | undefined> {
  const conversationIdOf = (): string | null =>
    scope === undefined ? conversationId : scope.chat();
  const isLeader = (): boolean => {
    if (scope?.isLeader() === true) {
      return true;
    }
    const door = runtime.deps.globalLeader?.();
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
    currentId === null ? undefined : runtime.deps.conversations.get(currentId);
  const policy =
    conversation === undefined
      ? undefined
      : describeConversation(
          conversation,
          runtime.deps.projects.get(conversation.projectId),
        );
  if (policy?.mcpTools === "none") {
    return undefined;
  }
  if (
    conversation === undefined &&
    (scope?.projectId === undefined || currentId !== null)
  ) {
    return undefined;
  }

  const resolveOwner = (): Owner => {
    const cid = conversationIdOf();
    if (cid === null) {
      throw new Refusal(
        "no_workspace",
        "No active conversation workspace for browser tools",
      );
    }
    const chat = runtime.deps.conversations.get(cid);
    if (chat === undefined) {
      throw new Refusal("no_workspace", "The conversation is gone");
    }
    const chatPolicy = describeConversation(
      chat,
      runtime.deps.projects.get(chat.projectId),
    );
    if (chatPolicy.mcpTools === "none") {
      throw new Refusal(
        "browser_policy_denied",
        "Browser tools are disabled for this isolated conversation",
      );
    }
    if (chat.taskId !== undefined) {
      return chat.taskId;
    }
    return { conversationId: cid };
  };

  const server = await serveBrowserMcpTools({
    browsers: runtime.workspaces.browsers,
    owner: resolveOwner,
    agentLabel: () => runtime.deps.agents.get(agentId)?.name,
    isLeader,
  });
  return server;
}
