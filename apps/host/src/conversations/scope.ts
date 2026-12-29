/*
 * Single policy center for every conversation in the host: what kind of conversation it is,
 * where its sessions run, who answers in it, and what operations, tools, memory and forking
 * are permitted.
 *
 * Business modules read `describeConversation()` instead of re-deriving rules from `taskId`,
 * `workspaceTaskId`, `project.kind` or participant counts.
 */
import type { ProjectRecord } from "../projects";
import type { ConversationSummary } from "@yuki/client-contracts";

/**
 * - `task`: the execution conversation of a task, driven by the task scheduler.
 * - `project`: a conversation bound to a code project's directories (project direct chat or
 *   historical multi-agent topic).
 * - `free`: an independent 1v1 free chat, running either in the agent's `agent_home` directory
 *   (including the global Leader door and external channel chats) or in a task's validated
 *   working directory (`workspaceTaskId`).
 */
export type ConversationScope = "task" | "project" | "free";

/** Alias kept for view helpers that classify conversations into `task | project | free`. */
export type ChatType = ConversationScope;

/** Where sessions and workspace checks resolve for a conversation. */
export type WorkspaceSource =
  | { kind: "task_execution"; taskId: string }
  | { kind: "task_workspace"; taskId: string; directoryId: string | undefined }
  | { kind: "project" }
  | { kind: "agent_home" };

export type ConversationMcpTools = "task_executor" | "conversation" | "none";

export type ConversationMemoryMode =
  | "global_leader"
  | "task_worker"
  | "project_legacy_main"
  | "project_chat"
  | "none";

export interface ConversationPolicy {
  scope: ConversationScope;
  workspace: WorkspaceSource;
  /** Included in `conversations` / `archivedConversations` lists and unified archive retention. */
  listed: boolean;
  /** User ops may rename, archive/unarchive, regenerate title, reset context and rewind. */
  canUpdateMeta: boolean;
  /** Legacy multi-agent project topics may update their pinned directory list. */
  canEditDirectories: boolean;
  /** Eligible to serve as the global Leader door (caller also verifies ordinary agent). */
  canBeGlobalLeader: boolean;
  /** Eligible to bind an external chat platform channel. */
  canBindChannel: boolean;
  /** Eligible for `sessions.fork` under the unified fork matrix. */
  canFork: boolean;
  /** Eligible to start or join a multi-agent Swarm on a shared board. */
  canSwarm: boolean;
  /** Which MCP toolset is served to sessions of this conversation. */
  mcpTools: ConversationMcpTools;
  /** Which long-term memory mode applies to this conversation. */
  memoryMode: ConversationMemoryMode;
  /** Whether project shared task reports are injected on turns here. */
  receivesSharedReports: boolean;
  /** Whether switching agents migrates the conversation to the incoming agent's `agent_home`. */
  migratesAgentHome: boolean;
  /** Whether directory list tracks the project's live directories rather than `conversation_directory`. */
  followsProjectDirectories: boolean;
}

export interface ConversationPolicyInput {
  id?: string | undefined;
  scope?: ConversationScope | undefined;
  taskId?: string | null | undefined;
  workspaceTaskId?: string | null | undefined;
  workspaceDirectoryId?: string | null | undefined;
  directoryIds?: readonly string[] | undefined;
  kind?: ConversationSummary["kind"] | undefined;
  main?: boolean | undefined;
  directAgentId?: string | null | undefined;
  ownContext?: boolean | undefined;
  archived?: boolean | undefined;
  stewardId?: string | null | undefined;
}

export interface ConversationPolicyContext {
  /** Conversation ID currently bound as the global Leader door, if any. */
  globalLeaderId?: string | null | undefined;
}

/**
 * Authoritative classification and policy table for a conversation.
 *
 * Fork matrix:
 * - Forbidden: task execution conversations, the global Leader door chat, archived/non-group chats
 *   (and read-only subagent sessions, which are not chat conversations).
 * - Allowed: all other free chats (unbound `agent_home`, project-scoped, and task-workspace).
 */
export function describeConversation(
  conversation: ConversationPolicyInput,
  project?: { kind: ProjectRecord["kind"]; archived?: boolean },
  context?: ConversationPolicyContext,
): ConversationPolicy {
  const taskId =
    typeof conversation.taskId === "string" ? conversation.taskId : undefined;
  const workspaceTaskId =
    typeof conversation.workspaceTaskId === "string"
      ? conversation.workspaceTaskId
      : undefined;
  const workspaceDirectoryId =
    typeof conversation.workspaceDirectoryId === "string"
      ? conversation.workspaceDirectoryId
      : conversation.directoryIds?.[0];

  const scope: ConversationScope =
    taskId !== undefined
      ? "task"
      : workspaceTaskId !== undefined
        ? "free"
        : (conversation.scope ??
          (project?.kind === "agent_home" ? "free" : "project"));

  const workspace: WorkspaceSource =
    taskId !== undefined
      ? { kind: "task_execution", taskId }
      : workspaceTaskId !== undefined
        ? {
            kind: "task_workspace",
            taskId: workspaceTaskId,
            directoryId: workspaceDirectoryId,
          }
        : scope === "free"
          ? { kind: "agent_home" }
          : { kind: "project" };

  const isGroup = (conversation.kind ?? "group") === "group";
  const archived = conversation.archived === true;
  const isGlobalLeaderDoor =
    context?.globalLeaderId != null &&
    conversation.id !== undefined &&
    context.globalLeaderId === conversation.id;

  const listed = scope !== "task";
  const canUpdateMeta = scope !== "task";
  const canEditDirectories =
    scope === "project" &&
    (conversation.directAgentId === undefined ||
      conversation.directAgentId === null ||
      conversation.directAgentId === "");
  const canBeGlobalLeader =
    scope === "free" && workspace.kind === "agent_home" && !archived && isGroup;
  const canBindChannel =
    workspace.kind !== "task_execution" &&
    workspace.kind !== "task_workspace" &&
    !archived &&
    isGroup;
  const canFork =
    scope !== "task" && !archived && isGroup && !isGlobalLeaderDoor;
  const isSingleAgentProjectChat =
    scope === "project" &&
    (conversation.ownContext === true
      ? conversation.stewardId !== undefined &&
        conversation.stewardId !== null &&
        conversation.stewardId !== ""
      : conversation.directAgentId !== undefined &&
        conversation.directAgentId !== null &&
        conversation.directAgentId !== "");
  const canSwarm =
    !archived &&
    project?.archived !== true &&
    isGroup &&
    !isGlobalLeaderDoor &&
    workspace.kind !== "task_execution" &&
    workspace.kind !== "task_workspace" &&
    (isSingleAgentProjectChat || workspace.kind === "agent_home");

  const mcpTools: ConversationMcpTools =
    workspace.kind === "task_execution"
      ? "task_executor"
      : workspace.kind === "task_workspace"
        ? "none"
        : "conversation";

  let memoryMode: ConversationMemoryMode = "none";
  if (!archived && project?.archived !== true) {
    if (workspace.kind === "task_execution") {
      memoryMode = project?.kind === "project" ? "task_worker" : "none";
    } else if (workspace.kind === "task_workspace") {
      memoryMode = "none";
    } else if (isGlobalLeaderDoor) {
      memoryMode = "global_leader";
    } else if (scope === "project" && project?.kind === "project") {
      memoryMode =
        conversation.main === true ? "project_legacy_main" : "project_chat";
    }
  }

  return {
    scope,
    workspace,
    listed,
    canUpdateMeta,
    canEditDirectories,
    canBeGlobalLeader,
    canBindChannel,
    canFork,
    canSwarm,
    mcpTools,
    memoryMode,
    receivesSharedReports: scope === "project" && workspace.kind === "project",
    migratesAgentHome: workspace.kind === "agent_home",
    followsProjectDirectories:
      scope === "project" && Boolean(conversation.directAgentId),
  };
}

/** What a conversation is. A project that is gone is read as a project's: its chats went with it. */
export function chatType(
  conversation: Pick<
    ConversationPolicyInput,
    "scope" | "taskId" | "workspaceTaskId"
  >,
  project: Pick<ProjectRecord, "kind"> | undefined,
): ChatType {
  return describeConversation(
    conversation,
    project === undefined ? undefined : { kind: project.kind, archived: false },
  ).scope;
}

/**
 * Whether single-agent direct behaviours apply (slash commands verbatim, runtime user questions,
 * retry by reply id, held turns). True for every non-task chat and for single-agent task chats.
 */
export function isSoloChat(
  conversation: Pick<
    ConversationPolicyInput,
    "scope" | "taskId" | "workspaceTaskId"
  >,
  project: Pick<ProjectRecord, "kind"> | undefined,
  participants: number,
): boolean {
  return chatType(conversation, project) !== "task" || participants === 1;
}

interface RecipientBinding {
  directAgentId?: string | null | undefined;
  ownContext: boolean;
  stewardId: string | null;
}

/**
 * The active recipient of a direct project chat. A switched or newly created direct chat
 * (`ownContext = true`) reads `stewardId` so a deleted steward never falls back to the contact.
 */
export function directRecipient(chat: RecipientBinding): string | null {
  return chat.ownContext ? chat.stewardId : (chat.directAgentId ?? null);
}

/**
 * The default recipient. Direct chats keep their bound agent; historical project topics with no
 * direct recipient require explicit `@` mentions; free and task chats use `stewardId`.
 */
export function leaderOf(
  conversation: RecipientBinding &
    Pick<ConversationPolicyInput, "scope" | "taskId" | "workspaceTaskId">,
  project?: Pick<ProjectRecord, "kind">,
): string | null {
  const type = chatType(conversation, project);
  if (type === "project") {
    return (conversation.directAgentId !== undefined &&
      conversation.directAgentId !== null &&
      conversation.directAgentId !== "") ||
      conversation.ownContext
      ? directRecipient(conversation)
      : null;
  }
  return conversation.stewardId;
}

export interface ConversationStoreValueReader {
  value(sql: string, ...params: string[]): unknown;
}

/** Whether a conversation is bound to an external chat platform channel or DM thread. */
export function isChannelBoundConversation(
  store: ConversationStoreValueReader,
  conversationId: string,
): boolean {
  return (
    store.value(
      "SELECT 1 FROM channel WHERE conversation_id = ? UNION ALL SELECT 1 FROM channel_chat WHERE conversation_id = ? LIMIT 1",
      conversationId,
      conversationId,
    ) !== undefined
  );
}

export interface CanSwarmConversationInput {
  readonly conversation: ConversationPolicyInput & {
    readonly id: string;
    readonly ownContext: boolean;
    readonly stewardId: string | null;
  };
  readonly project?:
    | {
        readonly kind: ProjectRecord["kind"];
        readonly archived?: boolean | undefined;
      }
    | undefined;
  readonly globalLeaderId?: string | null | undefined;
  readonly agentId?: string | null | undefined;
  readonly agentOf: (
    agentId: string,
  ) => { readonly systemRole: string | null } | undefined;
  readonly store: ConversationStoreValueReader;
  readonly incomingChannel?: unknown;
}

/**
 * Single authoritative runtime check for whether a conversation may start, advertise, or mount
 * Swarm mode: policy eligibility, ordinary non-system agent, and no external channel binding.
 */
export function canSwarmConversation(
  input: CanSwarmConversationInput,
): boolean {
  if (input.incomingChannel !== undefined) {
    return false;
  }
  const projectPolicy =
    input.project === undefined
      ? undefined
      : {
          kind: input.project.kind,
          ...(input.project.archived === undefined
            ? {}
            : { archived: input.project.archived }),
        };
  const policy = describeConversation(input.conversation, projectPolicy, {
    globalLeaderId: input.globalLeaderId,
  });
  if (!policy.canSwarm) {
    return false;
  }
  const resolvedAgentId =
    input.agentId !== undefined &&
    input.agentId !== null &&
    input.agentId !== ""
      ? input.agentId
      : leaderOf(input.conversation, input.project);
  if (resolvedAgentId === null || resolvedAgentId === "") {
    return false;
  }
  const agent = input.agentOf(resolvedAgentId);
  if (agent === undefined || agent.systemRole !== null) {
    return false;
  }
  return !isChannelBoundConversation(input.store, input.conversation.id);
}

/**
 * Whether a `context_cleared` system row resets this agent's context in that chat.
 */
export function clearsContext(
  row: { data: Record<string, unknown> },
  agentId: string,
): boolean {
  const agents = row.data.agents;
  return !Array.isArray(agents) || agents.includes(agentId);
}
