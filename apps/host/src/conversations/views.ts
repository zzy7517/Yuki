/*
 * Conversations as the wire shows them: a row of the list, the conversation's own facts, its
 * members, and its timeline. Each is a read of the database at the moment it is asked for.
 *
 */
import {
  isGenerativeUiTool,
  taskMessageMeta,
  type ChatAbilities,
  type ConversationArgs,
  type ConversationInfo,
  type ConversationSummary,
  type ConversationWorkspaceTask,
  type HistoryResult,
  type MemberStatus,
  type MemberView,
  type MessageView,
  type TimelineSection,
} from "@yuki/client-contracts";
import { describeConversation, leaderOf, type WorkspaceSource } from "./scope";
import type {
  Conversations,
  ConversationRecord,
  Timeline,
  MemberActivity,
  ParticipantRecord,
  TimelineDigest,
} from "./store";

const PAGE_SIZE = 40;
const PAGE_BYTES = 512 * 1024;
const TASK_PAGE_BYTES = 2 * 1024 * 1024;

/** Page rows are fresh copies. Keep the order, steer boundaries, folded
 * call labels, public assistant text and inline widgets. Defer private details. */
function foldTaskProcess(row: MessageView): void {
  const { activity, process } = row.data;
  if (taskMessageMeta(row.data).taskRunId === null || row.author !== "agent") {
    return;
  }
  if (!row.thinking && !Array.isArray(activity) && !Array.isArray(process)) {
    return;
  }
  row.data.processDeferred = true;
  if (row.thinking) {
    row.thinking = "…";
  }
  if (Array.isArray(process)) {
    row.data.process = process.map((step) =>
      step?.type === "thinking" ? { type: step.type, text: "" } : step,
    );
  }
  if (Array.isArray(activity)) {
    row.data.activity = activity.map((call) => {
      if (!call || typeof call !== "object") return call;
      const { id, name, status, input, details } = call;
      // The collapsed line uses short commands, paths and search terms.
      const label: Record<string, string> = {};
      for (const key of [
        "command",
        "cmd",
        "file_path",
        "path",
        "file",
        "pattern",
        "query",
        "glob",
        "url",
        "title",
        "artifact_id",
      ]) {
        if (typeof input?.[key] === "string")
          label[key] = input[key].slice(0, 120);
      }
      return {
        id,
        name,
        status,
        input: label,
        ...(isGenerativeUiTool(name) ? { details } : {}),
      };
    });
  }
}

export interface WorkspaceTaskMeta {
  number: number;
  title: string;
  archived: boolean;
}

interface ViewDeps {
  conversations: Conversations;
  timeline: Timeline;
  /** What can be done in a chat, as the engine decides it. */
  abilities: (conversation: ConversationRecord) => ChatAbilities;
  /** Batch task metadata lookup for `summaries()` to avoid per-row queries. */
  workspaceTasks?: (
    taskIds: readonly string[],
  ) => ReadonlyMap<string, WorkspaceTaskMeta>;
  /**
   * Pending member status derived from an external scheduler (e.g. a queued or
   * starting task run that has not opened a reply row yet).
   */
  pendingMemberStatus?: (
    conversation: ConversationRecord,
    agentId: string,
  ) => MemberStatus | undefined;
  /** Active editing lease for a queued message, if any. */
  queuedEditLease?: (
    messageId: string,
  ) => { editingStartedAt: number; expiresAt: number } | undefined;
}

export class Views {
  readonly #conversations: Conversations;
  readonly #timeline: Timeline;
  readonly #abilities: ViewDeps["abilities"];
  readonly #workspaceTasks: ViewDeps["workspaceTasks"];
  readonly #pendingMemberStatus: ViewDeps["pendingMemberStatus"];
  readonly #queuedEditLease: ViewDeps["queuedEditLease"];

  constructor(deps: ViewDeps) {
    this.#conversations = deps.conversations;
    this.#timeline = deps.timeline;
    this.#abilities = deps.abilities;
    this.#workspaceTasks = deps.workspaceTasks;
    this.#pendingMemberStatus = deps.pendingMemberStatus;
    this.#queuedEditLease = deps.queuedEditLease;
  }

  #workspaceTaskOf(
    workspace: WorkspaceSource,
    batch?: ReadonlyMap<string, WorkspaceTaskMeta>,
  ): ConversationWorkspaceTask | undefined {
    if (workspace.kind !== "task_workspace") {
      return undefined;
    }
    const { taskId, directoryId } = workspace;
    const meta = (batch ?? this.#workspaceTasks?.([taskId]))?.get(taskId);
    return {
      taskId,
      directoryId: directoryId ?? "",
      number: meta?.number ?? 0,
      title: meta?.title ?? "",
      archived: meta?.archived ?? false,
    };
  }

  /**
   * What a chat is and who answers in it, read from `describeConversation()` (`scope.ts`): never
   * from how many agents took part in it.
   */
  #placement(
    conversation: ConversationRecord,
    batch?: ReadonlyMap<string, WorkspaceTaskMeta>,
  ): Pick<
    ConversationSummary,
    | "type"
    | "workspaceTask"
    | "directAgentId"
    | "projectEntryAgentId"
    | "isMain"
    | "ownContext"
    | "leaderId"
    | "stewardId"
    | "busy"
  > {
    // Persisted chats and drafts already carry their scope. Placement needs no project details.
    const policy = describeConversation(conversation);
    const inProject = policy.scope === "project";
    const leaderId = leaderOf(conversation);
    const workspaceTask = this.#workspaceTaskOf(policy.workspace, batch);
    return {
      // An execution chat is the task's, opened through the task: no kind for the chat list.
      ...(policy.scope === "task" ? {} : { type: policy.scope }),
      ...(workspaceTask === undefined ? {} : { workspaceTask }),
      isMain: inProject && conversation.main,
      ...(conversation.directAgentId !== undefined &&
      conversation.directAgentId !== "" &&
      leaderId !== null &&
      leaderId !== ""
        ? { directAgentId: leaderId }
        : {}),
      ...(conversation.directAgentId !== undefined &&
      conversation.directAgentId !== "" &&
      conversation.directAgentId !== leaderId
        ? { projectEntryAgentId: conversation.directAgentId }
        : {}),
      ownContext: inProject,
      leaderId,
      // For a client older than `leaderId`: the same agent, so it shows who will answer.
      ...(conversation.modelOverride !== undefined &&
      conversation.modelOverride !== ""
        ? { modelOverride: conversation.modelOverride }
        : {}),
      stewardId: inProject ? leaderId : conversation.stewardId,
      busy: null,
    };
  }

  /** Where each member stands: its session, how far it has been shown, and what it has in flight. */
  membersOf(conversationId: string): MemberView[] {
    return this.#members(
      this.#conversations.get(conversationId),
      this.#conversations.participants(conversationId),
      this.#timeline.memberActivity(conversationId),
    );
  }

  #members(
    conversation: ConversationRecord | undefined,
    participants: readonly ParticipantRecord[],
    activity: MemberActivity | undefined,
  ): MemberView[] {
    return participants.map((member) => {
      const live = activity?.get(member.agentId);
      const status =
        live?.status ??
        (conversation
          ? this.#pendingMemberStatus?.(conversation, member.agentId)
          : undefined) ??
        "idle";
      return {
        agentId: member.agentId,
        sessionId: member.sessionId,
        lastSeq: member.lastSeq,
        status,
        ...(live?.activeReplyId !== undefined && live.activeReplyId !== ""
          ? { activeReplyId: live.activeReplyId }
          : {}),
      };
    });
  }

  /** What the list shows about every conversation. */
  summaries(archived = false): ConversationSummary[] {
    const rows = this.#conversations.list(archived);
    if (rows.length === 0) {
      return [];
    }
    const ids = rows.map((row) => row.id);
    const participants = this.#conversations.participantsByConversation(ids);
    const activities = this.#timeline.memberActivities(ids);
    const digests = this.#timeline.digests(rows);
    const taskIds = [
      ...new Set(
        rows
          .map((row) => row.workspaceTaskId)
          .filter((id): id is string => id !== undefined),
      ),
    ];
    const batch =
      taskIds.length > 0 && this.#workspaceTasks !== undefined
        ? this.#workspaceTasks(taskIds)
        : undefined;
    return rows.map((chat) => {
      const digest = digests.get(chat.id);
      if (digest === undefined) {
        throw new Error(`Missing timeline digest for ${chat.id}`);
      }
      return this.#summary(
        chat,
        digest,
        this.#members(
          chat,
          participants.get(chat.id) ?? [],
          activities.get(chat.id),
        ),
        batch,
      );
    });
  }

  summary(conversation: ConversationRecord): ConversationSummary {
    return this.#summary(
      conversation,
      this.#timeline.digest(conversation.id, conversation.readSeq),
      this.#members(
        conversation,
        this.#conversations.participants(conversation.id),
        this.#timeline.memberActivity(conversation.id),
      ),
    );
  }

  #summary(
    conversation: ConversationRecord,
    digest: TimelineDigest,
    participants: MemberView[],
    batch?: ReadonlyMap<string, WorkspaceTaskMeta>,
  ): ConversationSummary {
    return {
      id: conversation.id,
      projectId: conversation.projectId,
      // A conversation belongs to one project now; `projectIds` stays for a client older than
      // `directoryIds`, which is where the directories it works in are.
      projectIds: [conversation.projectId],
      directoryIds: conversation.directoryIds,
      kind: conversation.kind,
      name: conversation.name,
      nameSource: conversation.nameSource,
      archived: conversation.archived,
      ...(conversation.archivedAt === undefined
        ? {}
        : { archivedAt: conversation.archivedAt }),
      ...this.#placement(conversation, batch),
      participants,
      lastSeq: conversation.lastSeq,
      readSeq: conversation.readSeq,
      unread: digest.unread,
      preview: digest.preview,
      lastMessageAt: digest.lastMessageAt,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  info(conversation: ConversationRecord): ConversationInfo {
    return {
      id: conversation.id,
      projectId: conversation.projectId,
      // A conversation belongs to one project now; `projectIds` stays for a client older than
      // `directoryIds`, which is where the directories it works in are.
      projectIds: [conversation.projectId],
      directoryIds: conversation.directoryIds,
      kind: conversation.kind,
      name: conversation.name,
      nameSource: conversation.nameSource,
      goal: conversation.goal,
      decided: conversation.decided,
      archived: conversation.archived,
      ...this.#placement(conversation),
      abilities: this.#abilities(conversation),
      readSeq: conversation.readSeq,
      lastSeq: conversation.lastSeq,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  timeline(conversationId: string): TimelineSection {
    const { messages, hasMore } = this.history(conversationId, {});
    const repliesByTrigger = new Map<string, MessageView[]>();
    for (const row of messages) {
      if (
        row.author === "agent" &&
        row.replyToId !== null &&
        row.replyToId !== ""
      ) {
        const list = repliesByTrigger.get(row.replyToId) ?? [];
        list.push(row);
        repliesByTrigger.set(row.replyToId, list);
      }
    }
    const held: MessageView[] = [];
    for (const row of messages) {
      if (
        row.author !== "user" ||
        row.kind !== "message" ||
        row.data.delivery !== "queue"
      ) {
        continue;
      }
      const replies = repliesByTrigger.get(row.id);
      if (
        !replies ||
        replies.length === 0 ||
        replies.some((reply) => reply.status !== "queued")
      ) {
        continue;
      }
      const lease = this.#queuedEditLease?.(row.id);
      held.push(
        lease
          ? {
              ...row,
              data: {
                ...row.data,
                editing: true,
                editingStartedAt: lease.editingStartedAt,
                editingExpiresAt: lease.expiresAt,
              },
            }
          : row,
      );
    }
    return { messages, hasMore, held };
  }

  /** Start at the cursor, so a byte cut never leaves a hole. One oversized row travels
   * alone: every request must make progress, including a jump to a large tool result. */
  history(
    conversationId: string,
    request: Omit<ConversationArgs["history"], "conversationId">,
  ): HistoryResult {
    const size = Math.min(500, Math.max(1, request.limit ?? PAGE_SIZE));
    const task = Boolean(this.#conversations.get(conversationId)?.taskId);
    const budget = task ? TASK_PAGE_BYTES : PAGE_BYTES;
    const detail =
      request.includeProcess &&
      request.aroundMessageId !== undefined &&
      request.limit === 1;
    let remaining = budget;
    const messages: HistoryResult["messages"] = [];
    const take = (
      direction: "before" | "after",
      cursor: number | undefined,
      count: number,
    ): boolean => {
      const page = this.#timeline.page(
        conversationId,
        cursor,
        count,
        direction,
        (row) => {
          if (task && detail !== true) {
            foldTaskProcess(row);
          }
          const first = remaining === budget;
          remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
          return first || remaining >= 0;
        },
      );
      for (const message of page.messages) {
        // A DingTalk reply address is a signed webhook. Only the host needs it.
        const mark = message.data.channel;
        if (mark !== null && typeof mark === "object" && "replyTo" in mark) {
          message.data.channel = { ...mark, replyTo: undefined };
        }
        messages.push(message);
      }
      return page.hasMore;
    };
    if (request.aroundMessageId !== undefined) {
      const anchor = this.#timeline.get(request.aroundMessageId);
      if (anchor?.conversationId !== conversationId) {
        return { conversationId, messages, hasMore: false, hasNewer: false };
      }
      const hasMore = take("before", anchor.seq + 1, Math.ceil(size / 2));
      const hasNewer = take("after", anchor.seq, size - messages.length);
      return { conversationId, messages, hasMore, hasNewer };
    }
    if (request.afterSeq !== undefined) {
      const hasNewer = take("after", request.afterSeq, size);
      return {
        conversationId,
        messages,
        hasMore: request.afterSeq > 0,
        hasNewer,
      };
    }
    const hasMore = take("before", request.beforeSeq, size);
    // A small adjustment keeps the first prompt with its replies. The next page
    // starts at the actual first seq, so the skipped fragment is still reachable.
    if (
      hasMore &&
      request.limit === undefined &&
      messages[0]?.author === "agent"
    ) {
      const prompt = messages.findIndex(
        (row) => row.author === "user" && !row.data.into,
      );
      if (prompt > 0 && prompt < 5 && prompt < messages.length / 2) {
        messages.splice(0, prompt);
      }
    }
    return { conversationId, messages, hasMore };
  }
}
