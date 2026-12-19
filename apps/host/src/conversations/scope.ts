/*
 * What a conversation is, and who answers in it: said once, from the conversation's own record
 * and its project's.
 *
 * New project chats are bound to an agent at creation. Historical topics retain their original
 * routing. Participant records alone cannot distinguish the two kinds of conversations.
 */
import type { ProjectRecord } from "../projects";
import type { ConversationRecord } from "./store";

/**
 * - `project`: a direct chat with the project's Leader or a worker, or a historical topic.
 * - `free`: a chat with one agent in that agent's own directory. A chat platform's private
 *   messages with that agent land here too.
 * - `task`: the execution chat of a task, where only its executor answers.
 */
export type ChatType = "project" | "free" | "task";

/** What a conversation is. A project that is gone is read as a project's: its chats went with it. */
export function chatType(
  conversation: Pick<ConversationRecord, "taskId">,
  project: Pick<ProjectRecord, "kind"> | undefined,
): ChatType {
  if (conversation.taskId !== undefined) {
    return "task";
  }
  return project?.kind === "agent_home" ? "free" : "project";
}

/**
 * Whether what an agent learned in this conversation is what it knows in the project's other
 * chats. True of a project's chats, except one forked from a reply: that one keeps a context of
 * its own, which is what forking it was for.
 */
export function ownsContext(
  conversation: Pick<ConversationRecord, "taskId" | "ownContext">,
  project: Pick<ProjectRecord, "kind"> | undefined,
): boolean {
  return (
    chatType(conversation, project) === "project" &&
    conversation.ownContext !== true
  );
}

/**
 * The behaviour a chat of one agent had, before a project's chats shared an agent: a slash
 * command runs as itself, the runtime asks the person through the host, a failed reply is run
 * again by its id, and a message can be held for the turn after this one.
 *
 * A project's chats have it however many agents took part in them (whoever is addressed answers,
 * one turn at a time), and a free chat is one agent's. An execution chat has it while one agent
 * is in it (ADR-0002: one execution flow for a single-agent task conversation); with several,
 * its scheduler takes each message. So how many took part says something there, and only there.
 */
export function isSoloChat(
  conversation: Pick<ConversationRecord, "taskId">,
  project: Pick<ProjectRecord, "kind"> | undefined,
  participants: number,
): boolean {
  return chatType(conversation, project) !== "task" || participants === 1;
}

/** The project contact remains stable. A handoff gives the chat its own
 * context and steward. A deleted steward must never fall back to the contact. */
export function directRecipient(
  chat: Pick<ConversationRecord, "directAgentId" | "ownContext" | "stewardId">,
): string | null {
  return chat.ownContext ? chat.stewardId : (chat.directAgentId ?? null);
}

/**
 * The default recipient. Direct chats always keep their agent, even after a change of Leader.
 * Historical project topics follow the current Leader. This choice does not grant permissions.
 */
export function leaderOf(
  conversation: Pick<
    ConversationRecord,
    "taskId" | "stewardId" | "directAgentId" | "ownContext"
  >,
  project: Pick<ProjectRecord, "kind" | "leaderAgentId"> | undefined,
): string | null {
  const type = chatType(conversation, project);
  if (type === "project") {
    return conversation.directAgentId
      ? directRecipient(conversation)
      : (project?.leaderAgentId ?? null);
  }
  return conversation.stewardId;
}

/**
 * Whether a row that says a context was cleared (`context_cleared`) starts this agent's context
 * in that chat over. In a project's chat the same row is in every agent's timeline, and it
 * clears only the agents it names (`agents`): whoever else took part there keeps what they were
 * shown. A row that names nobody is a chat of one agent's, and clears that one.
 */
export function clearsContext(
  row: { data: Record<string, unknown> },
  agentId: string,
): boolean {
  const agents = row.data.agents;
  return !Array.isArray(agents) || agents.includes(agentId);
}

/** Where an agent stands for this turn: what it may be told and asked, read from the turn, never from a model's words. */
export interface TurnRole {
  /** The agent is the Leader of the project the chat is in. */
  projectLeader: boolean;
  /** That project, when it leads the one it speaks in. */
  projectId: string | null;
  /**
   * The agent is the global Leader, and this turn speaks in the chat that is its door: it is
   * told of every project. In any other chat of the same agent it is nobody's global Leader.
   */
  globalLeader: boolean;
}

/**
 * An agent's role in a conversation, from where the turn speaks. The same agent is a project's
 * Leader in one chat, an ordinary agent addressed in another project's, and a task's executor
 * in a task's chat: each turn gets what its own place gives it and nothing more.
 */
export function roleOf(input: {
  agentId: string;
  conversation: Pick<ConversationRecord, "id" | "taskId">;
  project: Pick<ProjectRecord, "id" | "kind" | "leaderAgentId"> | undefined;
  /** The free chat that is the global Leader's door, and the agent it is with; none was chosen. */
  globalChat: { conversationId: string; agentId: string } | null;
}): TurnRole {
  const type = chatType(input.conversation, input.project);
  const projectLeader =
    type === "project" && input.project?.leaderAgentId === input.agentId;
  return {
    projectLeader,
    projectId: projectLeader ? (input.project?.id ?? null) : null,
    globalLeader:
      type === "free" &&
      input.globalChat !== null &&
      input.globalChat.conversationId === input.conversation.id &&
      input.globalChat.agentId === input.agentId,
  };
}
