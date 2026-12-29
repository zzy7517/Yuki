/*
 * Conversations and their timelines, as the host keeps them.
 *
 * A conversation is one timeline in one project, with agents taking part. There is no table of
 * wakes: a wake is a reply row in `message`, which carries its own status and the row that woke it
 * (`replyToId`). A reply takes its place in the timeline (`seq`) when it is queued and keeps it
 * while its text arrives, so `revision` grows and `seq` does not.
 *
 * The table shape and the reading rules say what counts as unread, where a member stands, and
 * how a reply a dead process left in flight ends.
 */
import {
  CONTEXT_CLEARED_SQL,
  IN_FLIGHT_SQL,
  MENTION_WAKE_SQL,
  UNREAD_REPLY_SQL,
} from "./message-queries";
import {
  messageArtifactCitationsOf,
  type ChatNameSource,
  type MessageKind,
  type MessageStatus,
  type MessageView,
  type MemberView,
} from "@yuki/client-contracts";
import { bindParticipantSession } from "./participant-session";
import type { AgentSnapshot } from "../agents";
import type { DirectoryRecord, ProjectRecord } from "../projects";
import {
  type Row,
  type Store,
  newId,
  sqlText,
  rowOf,
  sqlNumber,
  sqlLiteral,
} from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import {
  clearsContext,
  describeConversation,
  type ConversationScope,
} from "./scope";

/** How many agent-to-agent mentions one user message may start, across every branch of replies. */
export const WAKE_BUDGET = 5;

/** What a reply says when the host went away before it finished. */
export const RESTART_TEXT = "The host restarted before this reply finished.";

export interface ConversationRecord {
  /** Authoritative classification from `conversation.scope`. */
  scope: ConversationScope;
  taskId?: string;
  /** Owning Swarm ID for independent Swarm worker conversations (hidden from ordinary chat lists). */
  swarmId?: string;
  /** Task whose working directory this independent free chat runs in. */
  workspaceTaskId?: string;
  /** Directory ID within `workspaceTaskId` (never written to `conversation_directory`). */
  workspaceDirectoryId?: string;
  id: string;
  /** The project it belongs to. */
  projectId: string;
  /**
   * Direct chats follow the project's current order and link the directories in a shared
   * workspace. Historical topics and execution chats keep their own selections.
   */
  directoryIds: string[];
  kind: "group" | "captain";
  name: string;
  /** Where the name came from. Automatic changes preserve a manual name. */
  nameSource: ChatNameSource;
  /** When a model was last asked to tidy the title, whatever it answered; 0 is never asked. */
  nameGeneratedAt: number;
  goal: string;
  decided: string;
  /** The active recipient in a free chat or a project direct chat after a handoff. */
  stewardId: string | null;
  /** This chat is its project's historical main chat, kept from the Leader version: no new one is made. */
  main: boolean;
  /** Stable project entry. The current recipient is resolved by directRecipient(). */
  directAgentId?: string;
  modelOverride?: string;
  /**
   * A fork or a switched direct chat keeps its context separate from other chats.
   */
  ownContext: boolean;
  archived: boolean;
  archivedAt?: number;
  /** How far the user has read; the unread count is the distance past it. */
  readSeq: number;
  lastSeq: number;
  createdAt: number;
  updatedAt: number;
}

/** Who takes part: the session that holds the agent's side, and how far it has been shown. */
export interface ParticipantRecord {
  conversationId: string;
  agentId: string;
  sessionId: string | null;
  lastSeq: number;
  invitedAt: number;
}

export type MemberActivity = Map<
  string,
  Pick<MemberView, "status" | "activeReplyId">
>;

export interface TimelineDigest {
  unread: number;
  preview: string;
  lastMessageAt: number | null;
}

/** A row of a timeline. The shape is the clients' `MessageView`, so a row is a view. */
export type MessageRecord = MessageView;

const CONVERSATION_COLUMNS =
  "id, scope, task_id, swarm_id, workspace_task_id, workspace_directory_id, project_id, kind, name, name_source, name_generated_at, goal, decided, steward_id, direct_agent_id, model_override, main, own_context, archived, archived_at, read_seq, last_seq, created_at, updated_at";

/** Both lists and archive actions include every non-task, non-swarm-worker chat and exclude hidden records. */
const LISTED_CHAT =
  "scope != 'task' AND swarm_id IS NULL AND deleted_at IS NULL";

const MESSAGE_COLUMNS =
  "id, conversation_id, seq, kind, author, agent_id, text, thinking, status, revision, mentions, root_message_id, reply_to_id, data, created_at, updated_at";

function conversationOf(
  row: Row,
  directoryIds: readonly string[],
): ConversationRecord {
  const scope =
    row.scope === "task" || row.scope === "project" || row.scope === "free"
      ? row.scope
      : typeof row.task_id === "string"
        ? "task"
        : typeof row.workspace_task_id === "string"
          ? "free"
          : "project";
  return {
    id: row.id as string,
    scope,
    ...(typeof row.task_id === "string" ? { taskId: row.task_id } : {}),
    ...(typeof row.swarm_id === "string" && row.swarm_id !== ""
      ? { swarmId: row.swarm_id }
      : {}),
    ...(typeof row.workspace_task_id === "string"
      ? { workspaceTaskId: row.workspace_task_id }
      : {}),
    ...(typeof row.workspace_directory_id === "string"
      ? { workspaceDirectoryId: row.workspace_directory_id }
      : {}),
    projectId: row.project_id as string,
    // A conversation works in at least one directory; one written before the links were kept has
    // no row, and is the project's own (its id is the directory's, for a project that was one).
    directoryIds: [...directoryIds],
    kind: row.kind as ConversationRecord["kind"],
    name: row.name as string,
    nameSource: row.name_source as ChatNameSource,
    nameGeneratedAt: Number(row.name_generated_at),
    goal: row.goal as string,
    decided: row.decided as string,
    stewardId: (row.steward_id as string | null) ?? null,
    ...(typeof row.direct_agent_id === "string"
      ? { directAgentId: row.direct_agent_id }
      : {}),
    main: Number(row.main) === 1,
    ...(typeof row.model_override === "string"
      ? { modelOverride: row.model_override }
      : {}),
    ownContext: Number(row.own_context) === 1,
    archived: Number(row.archived) === 1,
    ...(typeof row.archived_at === "number"
      ? { archivedAt: row.archived_at }
      : {}),
    readSeq: Number(row.read_seq),
    lastSeq: Number(row.last_seq),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function participantOf(row: Row): ParticipantRecord {
  return {
    conversationId: row.conversation_id as string,
    agentId: row.agent_id as string,
    sessionId: (row.session_id as string | null) ?? null,
    lastSeq: Number(row.last_seq),
    invitedAt: Number(row.invited_at),
  };
}

function messageOfRow(row: Row): MessageRecord {
  return {
    id: row.id as string,
    conversationId: row.conversation_id as string,
    seq: Number(row.seq),
    kind: row.kind as MessageKind,
    author: row.author as MessageView["author"],
    agentId: (row.agent_id as string | null) ?? null,
    text: row.text as string,
    thinking: row.thinking as string,
    status: row.status as MessageStatus,
    revision: Number(row.revision),
    mentions: JSON.parse((row.mentions as string) || "[]") as string[],
    rootMessageId: (row.root_message_id as string | null) ?? null,
    replyToId: (row.reply_to_id as string | null) ?? null,
    data: JSON.parse((row.data as string) || "{}") as Record<string, unknown>,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

interface NewConversation {
  /** The directories of the project it works in, the first one first; at least one. */
  directoryIds: readonly string[];
  /** The agents the chat opens with a record of. Nobody has to be named. */
  agentIds: readonly string[];
  /** This chat is its project's historical main chat, kept from the Leader version. */
  main?: boolean | undefined;
  directAgentId?: string | undefined;
  /** This chat's agent keeps a context of its own here (a chat forked from a reply). */
  ownContext?: boolean | undefined;
  /** Owning Swarm ID when creating an independent Swarm worker conversation. */
  swarmId?: string | undefined;
  /**
   * Who a message that names nobody goes to: one of `agentIds`, or null for none. Left out, a
   * conversation of one has its only member answer, and one of several has no steward.
   */
  stewardId?: string | null | undefined;
  name?: string | undefined;
}

/**
 * The conversations: who is in them and what they are called. Making one needs at least one
 * member, a steward who is one of them, and the project's name when nobody named it.
 */
export class Conversations {
  readonly #store: Store;
  readonly #now: () => number;

  constructor(store: Store, options: { now?: () => number } = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
  }

  get(id: string): ConversationRecord | undefined {
    const row = this.#store.get(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE id = ? AND deleted_at IS NULL`,
      id,
    );
    if (row === undefined) {
      return undefined;
    }
    const links = this.#store.all(
      "SELECT directory_id FROM effective_conversation_directory WHERE conversation_id = ? ORDER BY position",
      id,
    );
    return conversationOf(
      row,
      links.map((link) => link.directory_id as string),
    );
  }

  /** A conversation; a refusal names what was asked for. */
  require(id: string): ConversationRecord {
    const record = this.get(id);
    if (record === undefined) {
      throw new Refusal("unknown_conversation", `no conversation is ${id}`, {
        id,
      });
    }
    return record;
  }

  taskChatId(taskId: string): string | undefined {
    return this.#store.readValue(
      sqlText,
      "SELECT id FROM conversation WHERE task_id = ?",
      taskId,
    );
  }

  directOf(projectId: string, agentId: string): ConversationRecord | undefined {
    const id = this.#store.readValue(
      sqlText,
      `SELECT id FROM conversation WHERE project_id = ? AND direct_agent_id = ? AND ${LISTED_CHAT}`,
      projectId,
      agentId,
    );
    return id === undefined ? undefined : this.get(id);
  }

  /** The project's historical main chat, when it has one: no new one is made. */
  mainOf(projectId: string): ConversationRecord | undefined {
    const id = this.#store.readValue(
      sqlText,
      `SELECT id FROM conversation WHERE project_id = ? AND main = 1 AND ${LISTED_CHAT}`,
      projectId,
    );
    return id === undefined ? undefined : this.get(id);
  }

  /** Independent free chats opened in one task's working directory, oldest first. */
  workspaceSessions(
    taskId: string,
    directoryId?: string,
  ): ConversationRecord[] {
    const rows = this.#store.all(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversation
        WHERE workspace_task_id = ? AND deleted_at IS NULL
        ORDER BY created_at, rowid`,
      taskId,
    );
    const out: ConversationRecord[] = [];
    for (const row of rows) {
      const id = row.id as string;
      const links = this.#store.all(
        "SELECT directory_id FROM effective_conversation_directory WHERE conversation_id = ? ORDER BY position",
        id,
      );
      const dirs = links.map((link) => link.directory_id as string);
      const boundDir =
        typeof row.workspace_directory_id === "string"
          ? row.workspace_directory_id
          : dirs[0];
      if (directoryId !== undefined && boundDir !== directoryId) {
        continue;
      }
      out.push(conversationOf(row, dirs));
    }
    return out;
  }

  /** Every task-workspace free chat in the database (non-deleted). */
  allWorkspaceSessions(): ConversationRecord[] {
    const rows = this.#store.all(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversation
        WHERE workspace_task_id IS NOT NULL AND deleted_at IS NULL
        ORDER BY created_at, rowid`,
    );
    return rows.map((row) => {
      const id = row.id as string;
      const links = this.#store.all(
        "SELECT directory_id FROM effective_conversation_directory WHERE conversation_id = ? ORDER BY position",
        id,
      );
      return conversationOf(
        row,
        links.map((link) => link.directory_id as string),
      );
    });
  }

  /** Execution conversations (`scope = 'task'`) and Swarm worker chats are opened through their task. */
  list(archived?: boolean): ConversationRecord[] {
    // The links of every conversation in one read: `list` is asked often, and a read for each
    // conversation would be a query for each row of the list.
    const filter =
      archived === undefined
        ? ""
        : archived
          ? " AND archived = 1"
          : " AND archived = 0";
    const links = this.#directoriesOf(filter);
    return this.#store
      .all(
        `SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE ${LISTED_CHAT}${filter} ORDER BY created_at`,
      )
      .map((row) => conversationOf(row, links.get(row.id as string) ?? []));
  }

  /** Every non-deleted Swarm worker conversation ID, oldest first (published on startup). */
  listSwarmWorkerIds(): string[] {
    return this.#store
      .readAll(
        rowOf({ id: sqlText }),
        "SELECT id FROM conversation WHERE swarm_id IS NOT NULL AND deleted_at IS NULL ORDER BY created_at, rowid",
      )
      .map((row) => row.id);
  }

  /**
   * The two folded sidebar headings of an older client need counts, without reading any
   * preview. A chat is counted as one of several there when more than one agent took part in it.
   */
  archiveCounts(): { chat: number; group: number } {
    const counts = { chat: 0, group: 0 };
    for (const row of this.#store.all(
      `SELECT (SELECT count(*) FROM participant p WHERE p.conversation_id = c.id) >= 2 AS multi,
              count(*) AS total
       FROM conversation c WHERE ${LISTED_CHAT} AND archived = 1
       GROUP BY multi`,
    )) {
      counts[Number(row.multi) ? "group" : "chat"] = Number(row.total);
    }
    return counts;
  }

  /** One guarded write for a selection or an age cutoff. Never interrupt a reply or delegation. */
  deleteArchived(
    selection: { ids: readonly string[] } | { through: number },
  ): string[] {
    const selected = "ids" in selection;
    return this.#store
      .readAll(
        rowOf({ id: sqlText }),
        `UPDATE conversation SET deleted_at = ?
        WHERE ${LISTED_CHAT} AND archived = 1
          AND ${selected ? "id IN (SELECT value FROM json_each(?))" : "archived_at <= ?"}
          AND id NOT IN (SELECT conversation_id FROM message WHERE status IN ${IN_FLIGHT_SQL})
          AND NOT EXISTS (SELECT 1 FROM agent_request r WHERE r.status IN ('queued', 'working')
            AND conversation.id IN (r.from_conversation_id, r.to_conversation_id))
        RETURNING id`,
        this.#now(),
        selected ? JSON.stringify(selection.ids) : selection.through,
      )
      .map((row) => row.id);
  }

  /** Every conversation's directories, in their order, from one read. */
  #directoriesOf(filter: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const link of this.#store.all(
      `SELECT conversation_id, directory_id FROM effective_conversation_directory WHERE conversation_id IN (SELECT id FROM conversation WHERE ${LISTED_CHAT}${filter}) ORDER BY conversation_id, position`,
    )) {
      const id = link.conversation_id as string;
      const directoryId = link.directory_id as string;
      const known = out.get(id);
      if (known === undefined) {
        out.set(id, [directoryId]);
      } else {
        known.push(directoryId);
      }
    }
    return out;
  }

  /**
   * The directories a chat works in, in their new order: the first is where its next turn starts.
   * Nothing that exists moves: a turn under way keeps where it started, and a task keeps the
   * workspace it has. The caller has asked that each is the chat's project's.
   */
  setDirectories(
    conversationId: string,
    directoryIds: readonly string[],
  ): void {
    this.#store.transaction(() => {
      this.#store.run(
        "DELETE FROM conversation_directory WHERE conversation_id = ?",
        conversationId,
      );
      directoryIds.forEach((directoryId, position) => {
        this.#store.run(
          "INSERT INTO conversation_directory (conversation_id, directory_id, position) VALUES (?, ?, ?)",
          conversationId,
          directoryId,
          position,
        );
      });
    });
  }

  /**
   * Make a conversation in a project, working in some of its directories. `agentOf` says whether
   * an agent is there to be a member. The directories are kept in the order given: the first is
   * the one a member's session starts in.
   */
  create(
    input: NewConversation,
    deps: {
      /** A historical task can outlive its executor and remains readable without a member. */
      taskId?: string;
      /** Independent temporary session bound to this task's working directory. */
      workspaceTaskId?: string;
      project: ProjectRecord;
      /** The directories of that project it works in, the first one first; at least one. */
      directories: readonly DirectoryRecord[];
      agentOf: (agentId: string) => AgentSnapshot | undefined;
    },
  ): ConversationRecord {
    const record = this.#draft(input, deps);
    this.#insert(record, [...new Set(input.agentIds)]);
    return record;
  }

  /**
   * Build an unsaved conversation record in memory without writing to SQLite.
   * Committed atomically on the first accepted `send` via `insertDraft()`.
   */
  draft(
    input: NewConversation,
    deps: {
      taskId?: string;
      workspaceTaskId?: string;
      workspaceDirectoryId?: string;
      project: ProjectRecord;
      directories: readonly DirectoryRecord[];
      agentOf: (agentId: string) => AgentSnapshot | undefined;
    },
  ): ConversationRecord {
    return this.#draft(input, deps);
  }

  /** Persist an in-memory conversation draft (free, project, task-workspace, or fork) atomically. */
  insertDraft(chat: ConversationRecord, agents?: readonly string[]): void {
    const member =
      chat.stewardId !== null && chat.stewardId !== ""
        ? chat.stewardId
        : chat.directAgentId;
    const defaults = member !== undefined && member !== "" ? [member] : [];
    const members = agents === undefined ? defaults : [...new Set(agents)];
    if (
      chat.workspaceTaskId !== undefined &&
      chat.workspaceTaskId !== "" &&
      members.length === 0
    ) {
      throw new Refusal("no_workspace", "This workspace is unavailable");
    }
    this.#insert(chat, members);
  }

  /** A workspace draft has no rows until the user message and reply are reserved. */
  workspaceDraft(input: {
    taskId: string;
    project: ProjectRecord;
    directory: DirectoryRecord;
    agent: AgentSnapshot;
    name?: string;
  }): ConversationRecord {
    return this.#draft(
      {
        name: input.name,
        directoryIds: [input.directory.id],
        agentIds: [input.agent.id],
      },
      {
        workspaceTaskId: input.taskId,
        workspaceDirectoryId: input.directory.id,
        project: input.project,
        directories: [input.directory],
        agentOf: () => input.agent,
      },
    );
  }

  insertWorkspaceDraft(chat: ConversationRecord): void {
    this.insertDraft(chat);
  }

  /** The conversation as it will be written, with everything refused that cannot be. */
  #draft(
    input: NewConversation,
    deps: {
      taskId?: string;
      workspaceTaskId?: string;
      workspaceDirectoryId?: string;
      project: ProjectRecord;
      directories: readonly DirectoryRecord[];
      agentOf: (agentId: string) => AgentSnapshot | undefined;
    },
  ): ConversationRecord {
    const project = deps.project;
    const directories =
      input.directAgentId !== undefined &&
      input.directAgentId !== "" &&
      project.mode !== "git"
        ? project.directories
        : deps.directories;
    const known = [...new Set(input.agentIds)];
    for (const id of known) {
      if (deps.agentOf(id) === undefined)
        throw new Refusal("unknown_agent", `no agent is ${id}`, { id });
    }
    // A conversation nobody is in would be an empty room. A project's chats have no members to
    // need: whoever is addressed is recorded when the message is.
    if (
      known.length === 0 &&
      (deps.taskId === undefined || deps.taskId === "") &&
      project.kind !== "project"
    ) {
      throw new Refusal(
        "no_members",
        "a conversation needs at least one member",
      );
    }
    // An agent's own directory is its own: nobody else's sessions run there.
    if (
      project.kind === "agent_home" &&
      known.some((id) => id !== project.ownerAgentId)
    ) {
      throw new Refusal(
        "not_your_home",
        "only the agent whose directory this is can be in a conversation here",
      );
    }
    // Messages that name nobody go to the steward. One member is a bot, and its agent answers
    // whether a steward was named or not: a bot does not sit with no one to answer. Several may
    // name one of them, or none at all.
    const named = input.stewardId ?? null;
    if (named !== null && !known.includes(named)) {
      throw new Refusal("steward_not_member", "the steward has to be a member");
    }
    const stewardId = known.length === 1 ? (known[0] ?? null) : named;
    const given = input.name?.trim();
    // A conversation nobody named is called after the agent a direct chat is with — the same
    // rule that names a free chat after its agent, whose project is that agent's home — and
    // any other chat after its project: a second one in the same project is a second row with
    // the same name. Something said in it names it properly (`naming.ts`).
    const unnamed =
      input.directAgentId !== undefined && input.directAgentId !== null
        ? deps.agentOf(input.directAgentId)?.name
        : deps.workspaceTaskId !== undefined && stewardId !== null
          ? deps.agentOf(stewardId)?.name
          : undefined;
    const name =
      given === undefined || given === ""
        ? (unnamed ?? project.name) !== ""
          ? (unnamed ?? project.name)
          : known.map((id) => deps.agentOf(id)?.name ?? "").join(", ")
        : given;
    const scope = describeConversation(
      { taskId: deps.taskId, workspaceTaskId: deps.workspaceTaskId },
      project,
    ).scope;
    const workspaceDirectoryId =
      deps.workspaceTaskId !== undefined
        ? (deps.workspaceDirectoryId ?? directories[0]?.id)
        : undefined;
    const now = this.#now();
    const record: ConversationRecord = {
      id: newId(),
      scope,
      ...(deps.taskId !== undefined && deps.taskId !== ""
        ? { taskId: deps.taskId }
        : {}),
      ...(input.swarmId !== undefined && input.swarmId !== ""
        ? { swarmId: input.swarmId }
        : {}),
      ...(deps.workspaceTaskId !== undefined && deps.workspaceTaskId !== ""
        ? { workspaceTaskId: deps.workspaceTaskId }
        : {}),
      ...(workspaceDirectoryId !== undefined ? { workspaceDirectoryId } : {}),
      projectId: project.id,
      directoryIds: directories.map((one) => one.id),
      kind: "group",
      name,
      // A chat nobody named is called after its agent until something said in it names it
      // (`naming.ts`), and a name somebody gave it is theirs.
      nameSource: given === undefined || given === "" ? "agent" : "user",
      nameGeneratedAt: 0,
      goal: "",
      decided: "",
      stewardId,
      main: input.main === true,
      ...(input.directAgentId !== undefined && input.directAgentId !== ""
        ? { directAgentId: input.directAgentId }
        : {}),
      // Every new project direct chat and task-workspace free chat owns its own context.
      ownContext:
        input.ownContext === true ||
        deps.workspaceTaskId !== undefined ||
        (scope === "project" && input.directAgentId !== undefined),
      archived: false,
      readSeq: 0,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now,
    };
    return record;
  }

  /** Write a conversation and what it opens with. */
  #insert(record: ConversationRecord, agents: readonly string[]): void {
    const now = record.createdAt;
    this.#store.transaction(() => {
      this.#store.run(
        "INSERT INTO conversation (id, scope, task_id, swarm_id, workspace_task_id, workspace_directory_id, project_id, kind, name, name_source, name_generated_at, goal, decided, steward_id, direct_agent_id, main, own_context, archived, read_seq, last_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'group', ?, ?, 0, '', '', ?, ?, ?, ?, 0, 0, 0, ?, ?)",
        record.id,
        record.scope,
        record.taskId ?? null,
        record.swarmId ?? null,
        record.workspaceTaskId ?? null,
        record.workspaceDirectoryId ?? null,
        record.projectId,
        record.name,
        record.nameSource,
        record.stewardId,
        record.directAgentId ?? null,
        record.main ? 1 : 0,
        record.ownContext ? 1 : 0,
        record.createdAt,
        record.updatedAt,
      );
      for (const agentId of agents) {
        this.#insertMember(record.id, agentId, now);
      }
      this.#store.run(
        "INSERT INTO conversation_project (conversation_id, project_id, position) VALUES (?, ?, 0)",
        record.id,
        record.projectId,
      );
      // Direct project chats follow `project_directory` via `effective_conversation_directory`;
      // task-workspace free chats bind via `workspace_directory_id` so they never block `projects.removeDirectory`.
      if (
        (record.directAgentId !== undefined && record.directAgentId !== "") ||
        (record.workspaceTaskId !== undefined && record.workspaceTaskId !== "")
      ) {
        return;
      }
      record.directoryIds.forEach((directoryId, position) => {
        this.#store.run(
          "INSERT INTO conversation_directory (conversation_id, directory_id, position) VALUES (?, ?, ?)",
          record.id,
          directoryId,
          position,
        );
      });
    });
  }

  /**
   * Rename a conversation, say what it is for or what was decided, or put it away (bring it back).
   *
   * A name given here is the user's: it is the one thing nothing automatic writes over, so a
   * chat that was renamed keeps that name whatever is said in it afterwards.
   */
  update(
    id: string,
    change: {
      name?: string;
      goal?: string;
      decided?: string;
      archived?: boolean;
    },
  ): ConversationRecord {
    const current = this.require(id);
    const name = change.name?.trim();
    if (change.name !== undefined && name === "") {
      throw new Refusal("name_required", "a conversation needs a name");
    }
    if (
      name === undefined &&
      change.goal === undefined &&
      change.decided === undefined &&
      change.archived === undefined
    ) {
      return current;
    }
    const now = this.#now();
    const archived = change.archived ?? current.archived;
    this.#store.run(
      "UPDATE conversation SET name = ?, name_source = ?, goal = ?, decided = ?, archived = ?, archived_at = ?, updated_at = ? WHERE id = ?",
      name ?? current.name,
      name === undefined ? current.nameSource : "user",
      change.goal ?? current.goal,
      change.decided ?? current.decided,
      archived ? 1 : 0,
      archived ? (current.archivedAt ?? now) : null,
      now,
      id,
    );
    return this.require(id);
  }

  /**
   * Name a chat after what was said in it, when it still reads as it was when the title was
   * derived: a name the user typed meanwhile is theirs, and the title is dropped. False when it
   * was not written.
   */
  setDerivedTitle(
    id: string,
    observed: string,
    title: string,
    at: number,
  ): boolean {
    const { changes } = this.#store.run(
      "UPDATE conversation SET name = ?, name_source = 'derived', updated_at = ? WHERE id = ? AND name_source IN ('agent', 'derived') AND name = ?",
      title,
      at,
      id,
      observed,
    );
    return changes > 0;
  }

  /** Ignore duplicate notifications and titles from sessions replaced since opening. */
  setSessionTitle(
    id: string,
    sessionId: string,
    title: string,
    at: number,
  ): boolean {
    const { changes } = this.#store.run(
      `UPDATE conversation SET name = ?, name_source = 'session', updated_at = ?
       WHERE id = ? AND kind = 'group' AND scope != 'task' AND name_source != 'user'
         AND (name_source != 'session' OR name != ?)
         AND EXISTS (SELECT 1 FROM participant p JOIN session s ON p.session_id = s.id
                     WHERE p.conversation_id = conversation.id AND s.id = ? AND s.retired = 0)`,
      title,
      at,
      id,
      title,
      sessionId,
    );
    return changes > 0;
  }

  /**
   * Put the title a model tidied in place of the derived one, when the chat still reads as it was
   * when the model was asked: a name the user typed meanwhile is theirs, and the answer is dropped.
   */
  setRefinedTitle(
    id: string,
    observed: string,
    title: string,
    at: number,
  ): boolean {
    const { changes } = this.#store.run(
      "UPDATE conversation SET name = ?, name_source = 'model', name_generated_at = ?, updated_at = ? WHERE id = ? AND name_source = 'derived' AND name = ?",
      title,
      at,
      at,
      id,
      observed,
    );
    return changes > 0;
  }

  /**
   * Keep that the one tidy a chat gets was tried, whatever came of it, so it is not asked again on
   * every message. Nothing is written over a name the user typed meanwhile.
   */
  markTitleTried(id: string, at: number): boolean {
    const { changes } = this.#store.run(
      "UPDATE conversation SET name_generated_at = ? WHERE id = ? AND name_source = 'derived' AND name_generated_at = 0",
      at,
      id,
    );
    return changes > 0;
  }

  /**
   * Name a chat from its content because its user asked, whatever it was called until now (a
   * name they typed included). It is a derived title again, so the one tidy a derived title gets
   * is free to run again: one write, with no state in between.
   */
  takeTitleAgain(id: string, title: string, at: number): void {
    this.#store.run(
      "UPDATE conversation SET name = ?, name_source = 'derived', name_generated_at = 0, updated_at = ? WHERE id = ?",
      title,
      at,
      id,
    );
  }

  /**
   * Record that an agent takes part in a conversation: who was addressed here, for the history
   * and the page. It is no leave to speak to it (any agent that can work here can be addressed,
   * listed or not), and the row is where the agent's session and mark for the chat are kept.
   */
  touch(conversationId: string, agentId: string): ParticipantRecord {
    const now = this.#now();
    this.#store.run(
      "INSERT OR IGNORE INTO participant (conversation_id, agent_id, session_id, last_seq, invited_at) VALUES (?, ?, NULL, 0, ?)",
      conversationId,
      agentId,
      now,
    );
    return this.participant(conversationId, agentId)!;
  }

  /**
   * Participant marks for older project contexts. Exclude forks and switched direct chats.
   */
  participantsOfProject(
    projectId: string,
    agentId: string,
  ): ParticipantRecord[] {
    return this.#store
      .all(
        `SELECT p.conversation_id, p.agent_id, p.session_id, p.last_seq, p.invited_at
           FROM participant p
           JOIN conversation c ON c.id = p.conversation_id
          WHERE c.project_id = ? AND p.agent_id = ? AND c.scope = 'project' AND c.deleted_at IS NULL AND c.own_context = 0
          ORDER BY p.invited_at, p.rowid`,
        projectId,
        agentId,
      )
      .map(participantOf);
  }

  participant(
    conversationId: string,
    agentId: string,
  ): ParticipantRecord | undefined {
    const row = this.#store.get(
      "SELECT conversation_id, agent_id, session_id, last_seq, invited_at FROM participant WHERE conversation_id = ? AND agent_id = ?",
      conversationId,
      agentId,
    );
    return row === undefined ? undefined : participantOf(row);
  }

  participants(conversationId: string): ParticipantRecord[] {
    return this.#store
      .all(
        // In the order they joined; two that joined in one instant keep the order they were written in.
        "SELECT conversation_id, agent_id, session_id, last_seq, invited_at FROM participant WHERE conversation_id = ? ORDER BY invited_at, rowid",
        conversationId,
      )
      .map(participantOf);
  }

  /** Keep the same invitation order as participants(), including same-time joins. */
  participantsByConversation(
    ids: readonly string[],
  ): Map<string, ParticipantRecord[]> {
    const rows = this.#store.all(
      `SELECT conversation_id, agent_id, session_id, last_seq, invited_at FROM participant
       WHERE conversation_id IN (SELECT value FROM json_each(?))
       ORDER BY conversation_id, invited_at, rowid`,
      JSON.stringify(ids),
    );
    return Map.groupBy(
      rows.map((record) => participantOf(record)),
      (member) => member.conversationId,
    );
  }

  /**
   * A chat of one member is a direct chat: that member answers every message, so a turn there is
   * the runtime's own (a slash command is run, not sent as words) and a person's words are marked
   * as theirs (`USER_ORIGIN`). A chat nobody has joined is not one.
   *
   * Kept for what reads an old database's chats by who is in them. What a chat is now is
   * `scope.ts`'s to say (`chatType`), from the chat and its project: how many agents took part
   * says nothing about it.
   */
  directChat(conversationId: string): boolean {
    return this.participants(conversationId).length === 1;
  }

  /** Keep the unique project contact and main marker. From here on the
   * conversation has a private session, even when switching back. */
  switchProjectAgent(id: string, agentId: string): void {
    this.#store.run("DELETE FROM participant WHERE conversation_id = ?", id);
    const now = this.#now();
    this.#insertMember(id, agentId, now);
    this.#store.run(
      "UPDATE conversation SET steward_id = ?, own_context = 1, updated_at = ? WHERE id = ?",
      agentId,
      now,
      id,
    );
  }

  /** Add members (all of them or none). The ones already in are left as they are. */
  invite(
    conversationId: string,
    agentIds: readonly string[],
    deps: {
      agentOf: (agentId: string) => AgentSnapshot | undefined;
      project: ProjectRecord;
    },
  ): ParticipantRecord[] {
    const conversation = this.require(conversationId);
    const known = [...new Set(agentIds)];
    if (known.length === 0) {
      return this.participants(conversationId);
    }
    for (const id of known) {
      if (deps.agentOf(id) === undefined)
        throw new Refusal("unknown_agent", `no agent is ${id}`, { id });
    }
    if (
      deps.project.kind === "agent_home" &&
      known.some((id) => id !== deps.project.ownerAgentId)
    ) {
      throw new Refusal(
        "not_your_home",
        "only the agent whose directory this is can be in a conversation here",
      );
    }
    const present = this.participants(conversationId);
    const joining = known.filter(
      (id) => !present.some((member) => member.agentId === id),
    );
    const now = this.#now();
    this.#store.transaction(() => {
      for (const agentId of joining) {
        this.#insertMember(conversation.id, agentId, now);
      }
      this.#store.run(
        "UPDATE conversation SET updated_at = ? WHERE id = ?",
        now,
        conversation.id,
      );
    });
    return this.participants(conversationId);
  }

  /** Take a member out. False when it was not in. The last member stays: a chat is never empty. */
  remove(conversationId: string, agentId: string): boolean {
    const conversation = this.require(conversationId);
    const present = this.participants(conversationId);
    if (present.length === 1 && present[0]?.agentId === agentId) {
      throw new Refusal("one_agent", "a chat keeps its last member");
    }
    const now = this.#now();
    return this.#store.transaction(() => {
      const { changes } = this.#store.run(
        "DELETE FROM participant WHERE conversation_id = ? AND agent_id = ?",
        conversationId,
        agentId,
      );
      // A steward that left is no steward.
      this.#store.run(
        "UPDATE conversation SET steward_id = NULL, updated_at = ? WHERE id = ? AND steward_id = ?",
        now,
        conversation.id,
        agentId,
      );
      return changes > 0;
    });
  }

  /**
   * Who a message that names nobody goes to: a member, or nobody.
   *
   * A chat of several names one of its members, or none at all: the seat changes hands, and
   * someone who is not a member is refused. A bot has one seat, and clearing it would leave
   * nobody to answer, so naming nobody is refused there. Naming an agent who is not in a bot's
   * seat replaces the one who is, when `swap` can say who that agent is and which project this
   * is; without `swap`, someone who is not a member is still refused.
   */
  setSteward(
    conversationId: string,
    agentId: string | null,
    swap?: {
      agentOf: (id: string) => AgentSnapshot | undefined;
      project: ProjectRecord;
      /**
       * For a general (`agent_home`) conversation: the incoming agent's own `agent_home` to
       * migrate the conversation to when changing seats. Without it, putting another agent in an
       * `agent_home` is still refused (`not_your_home`).
       */
      nextProject?: ProjectRecord | undefined;
    },
  ): ConversationRecord {
    const conversation = this.require(conversationId);
    const members = this.participants(conversationId);
    if (members.length > 1) {
      if (agentId !== null && !members.some((one) => one.agentId === agentId)) {
        throw new Refusal(
          "steward_not_member",
          "the steward has to be a member",
          { agentId },
        );
      }
      this.#store.run(
        "UPDATE conversation SET steward_id = ?, updated_at = ? WHERE id = ?",
        agentId,
        this.#now(),
        conversation.id,
      );
      return this.require(conversationId);
    }
    // A bot: one agent answers, so its seat is never cleared. One already empty (its steward
    // left) stays as it is, and its member answers all the same.
    if (agentId === null) {
      if (conversation.stewardId === null) {
        return conversation;
      }
      throw new Refusal(
        "steward_required",
        "a bot answers as its one agent; there is nobody else to name",
      );
    }
    if (this.participant(conversationId, agentId) === undefined) {
      if (swap === undefined) {
        throw new Refusal(
          "steward_not_member",
          "the steward has to be a member",
          { agentId },
        );
      }
      if (swap.agentOf(agentId) === undefined) {
        throw new Refusal("unknown_agent", `no agent is ${agentId}`, {
          id: agentId,
        });
      }
      const migrateHome =
        swap.project.kind === "agent_home" &&
        agentId !== swap.project.ownerAgentId &&
        swap.nextProject !== undefined &&
        swap.nextProject.kind === "agent_home" &&
        swap.nextProject.ownerAgentId === agentId
          ? swap.nextProject
          : undefined;
      if (
        swap.project.kind === "agent_home" &&
        agentId !== swap.project.ownerAgentId &&
        migrateHome === undefined
      ) {
        throw new Refusal(
          "not_your_home",
          "only the agent whose directory this is can be in a conversation here",
        );
      }
      const now = this.#now();
      this.#store.transaction(() => {
        this.#store.run(
          "DELETE FROM participant WHERE conversation_id = ?",
          conversation.id,
        );
        this.#insertMember(conversation.id, agentId, now);
        if (migrateHome !== undefined) {
          // The chat moves to the incoming agent's own directory: its project, and that one
          // directory as what it works in.
          const home = this.#store.get(
            `SELECT directory_id FROM project_directory WHERE project_id = ? ORDER BY position LIMIT 1`,
            migrateHome.id,
          );
          this.#store.run(
            "DELETE FROM conversation_project WHERE conversation_id = ?",
            conversation.id,
          );
          this.#store.run(
            "DELETE FROM conversation_directory WHERE conversation_id = ?",
            conversation.id,
          );
          this.#store.run(
            "INSERT INTO conversation_project (conversation_id, project_id, position) VALUES (?, ?, 0)",
            conversation.id,
            migrateHome.id,
          );
          if (home !== undefined) {
            this.#store.run(
              "INSERT INTO conversation_directory (conversation_id, directory_id, position) VALUES (?, ?, 0)",
              conversation.id,
              home.directory_id as string,
            );
          }
          this.#store.run(
            "UPDATE conversation SET project_id = ?, steward_id = ?, updated_at = ? WHERE id = ?",
            migrateHome.id,
            agentId,
            now,
            conversation.id,
          );
        } else {
          this.#store.run(
            "UPDATE conversation SET steward_id = ?, updated_at = ? WHERE id = ?",
            agentId,
            now,
            conversation.id,
          );
        }
      });
      return this.require(conversationId);
    }
    this.#store.run(
      "UPDATE conversation SET steward_id = ?, updated_at = ? WHERE id = ?",
      agentId,
      this.#now(),
      conversation.id,
    );
    return this.require(conversationId);
  }

  /** Attaching an existing session must not replay messages the agent already saw. */
  attachSession(
    conversationId: string,
    agentId: string,
    sessionId: string,
  ): void {
    bindParticipantSession(this.#store, {
      conversationId,
      agentId,
      sessionId,
      lastSeq: "keep",
    });
  }

  /** How far a member has been shown the timeline: what it is told at its next wake comes after. */
  setSeen(conversationId: string, agentId: string, seq: number): void {
    this.#store.run(
      "UPDATE participant SET last_seq = MAX(last_seq, ?) WHERE conversation_id = ? AND agent_id = ?",
      seq,
      conversationId,
      agentId,
    );
  }

  /**
   * Set every member's mark to `seq` (may move back): a rewind starts their briefing over from
   * there so they see the kept rows again in a fresh session.
   */
  resetSeen(conversationId: string, seq: number): void {
    this.#store.run(
      "UPDATE participant SET last_seq = ? WHERE conversation_id = ?",
      Math.max(0, seq),
      conversationId,
    );
  }

  /**
   * Set one agent's mark in a chat to `seq` exactly (it may move back): a context cleared
   * across a project's chats starts the agent over in each of them, at the divider written there.
   */
  setSeenExactly(conversationId: string, agentId: string, seq: number): void {
    this.#store.run(
      "UPDATE participant SET last_seq = ? WHERE conversation_id = ? AND agent_id = ?",
      Math.max(0, seq),
      conversationId,
      agentId,
    );
  }

  /** Pull every member's mark back to at most `seq` (when tail rows are retracted). */
  capSeen(conversationId: string, seq: number): void {
    this.#store.run(
      "UPDATE participant SET last_seq = MIN(last_seq, ?) WHERE conversation_id = ?",
      Math.max(0, seq),
      conversationId,
    );
  }

  /** Move the user's read mark forward to `seq` (never back, never past the newest row). */
  markRead(conversationId: string, seq: number): void {
    this.#store.run(
      "UPDATE conversation SET read_seq = MIN(MAX(read_seq, MAX(?, 0)), last_seq), updated_at = updated_at WHERE id = ?",
      seq,
      conversationId,
    );
  }

  #insertMember(conversationId: string, agentId: string, now: number): void {
    this.#store.run(
      "INSERT INTO participant (conversation_id, agent_id, session_id, last_seq, invited_at) VALUES (?, ?, NULL, 0, ?)",
      conversationId,
      agentId,
      now,
    );
  }
}

/**
 * What conversations said, in the order it was said.
 */
export class Timeline {
  readonly #store: Store;
  readonly #now: () => number;

  constructor(store: Store, options: { now?: () => number } = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
  }

  get(id: string): MessageRecord | undefined {
    const row = this.#store.get(
      `SELECT ${MESSAGE_COLUMNS} FROM message WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : messageOfRow(row);
  }

  /** Everything past `seq` in a conversation, oldest first. */
  after(conversationId: string, seq: number): MessageRecord[] {
    return this.#store
      .all(
        `SELECT ${MESSAGE_COLUMNS} FROM message WHERE conversation_id = ? AND seq > ? ORDER BY seq`,
        conversationId,
        seq,
      )
      .map(messageOfRow);
  }

  /** The newest `size` rows, oldest first, and whether older ones exist. */
  window(
    conversationId: string,
    size: number,
  ): { messages: MessageRecord[]; hasMore: boolean } {
    return this.page(conversationId, undefined, size);
  }

  /** Read from the cursor outwards, returning the page in display order. */
  page(
    conversationId: string,
    cursor: number | undefined,
    size: number,
    direction: "before" | "after" = "before",
    keep: (row: MessageRecord) => boolean = () => true,
  ): { messages: MessageRecord[]; hasMore: boolean } {
    const forward = direction === "after";
    const bound =
      cursor === undefined ? "" : forward ? " AND seq > ?" : " AND seq < ?";
    const rows = this.#store.iterate(
      `SELECT ${MESSAGE_COLUMNS} FROM message WHERE conversation_id = ?${bound}
       ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`,
      conversationId,
      ...(cursor === undefined ? [] : [cursor]),
      size + 1,
    );
    const messages: MessageRecord[] = [];
    let hasMore = false;
    for (const row of rows) {
      if (messages.length === size) {
        hasMore = true;
        break;
      }
      const message = messageOfRow(row);
      if (!keep(message)) {
        hasMore = true;
        break;
      }
      messages.push(message);
    }
    return { messages: forward ? messages : messages.reverse(), hasMore };
  }

  /** Write a row at the end of the timeline. */
  append(input: {
    id?: string;
    createdAt?: number;
    conversationId: string;
    kind: MessageKind;
    author: MessageView["author"];
    agentId?: string | null;
    text?: string;
    thinking?: string;
    /** `done` for a row written straight; a reply starts `queued`. */
    status?: MessageStatus;
    mentions?: readonly string[];
    rootMessageId?: string | null;
    replyToId?: string | null;
    data?: Record<string, unknown>;
  }): MessageRecord {
    const now = input.createdAt ?? this.#now();
    const record: MessageRecord = {
      id: input.id ?? newId(),
      conversationId: input.conversationId,
      // The conversation's `last_seq` is where a new row's place is taken, in one statement.
      seq: 0,
      kind: input.kind,
      author: input.author,
      agentId: input.agentId ?? null,
      text: input.text ?? "",
      thinking: input.thinking ?? "",
      status: input.status ?? "done",
      revision: 1,
      mentions: [...(input.mentions ?? [])],
      rootMessageId: input.rootMessageId ?? null,
      replyToId: input.replyToId ?? null,
      data: input.data ?? {},
      createdAt: now,
      updatedAt: now,
    };
    return this.#store.transaction(() => {
      const moved = this.#store.run(
        "UPDATE conversation SET last_seq = last_seq + 1, updated_at = ? WHERE id = ?",
        now,
        input.conversationId,
      );
      if (moved.changes === 0) {
        throw new Refusal(
          "unknown_conversation",
          `no conversation is ${input.conversationId}`,
        );
      }
      const seq = this.#store.readValue(
        sqlNumber,
        "SELECT last_seq FROM conversation WHERE id = ?",
        input.conversationId,
      );
      if (seq === undefined) {
        throw new Error("Missing conversation after advancing its sequence");
      }
      record.seq = seq;
      this.#store.run(
        "INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, thinking, status, revision, mentions, root_message_id, reply_to_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)",
        record.id,
        record.conversationId,
        record.seq,
        record.kind,
        record.author,
        record.agentId,
        record.text,
        record.thinking,
        record.status,
        JSON.stringify(record.mentions),
        record.rootMessageId,
        record.replyToId,
        JSON.stringify(record.data),
        record.createdAt,
        record.updatedAt,
      );
      return record;
    });
  }

  /** A reply's row, waiting for its turn: its place is taken now and kept while its text arrives. */
  reply(
    conversationId: string,
    agentId: string,
    trigger: MessageRecord,
  ): MessageRecord {
    return this.append({
      conversationId,
      kind: "message",
      author: "agent",
      agentId,
      status: "queued",
      // The wake descends from the user row its trigger does.
      rootMessageId: trigger.rootMessageId ?? trigger.id,
      replyToId: trigger.id,
    });
  }

  /** Something the host says happened in the conversation (`event` in `data`). */
  system(
    conversationId: string,
    text: string,
    data: Record<string, unknown>,
  ): MessageRecord {
    return this.append({
      conversationId,
      kind: "system",
      author: "system",
      text,
      data,
    });
  }

  /** Replace what the row carries beyond its text. */
  setData(id: string, data: Record<string, unknown>): void {
    this.#store.run(
      "UPDATE message SET data = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      JSON.stringify(data),
      this.#now(),
      id,
    );
  }

  /**
   * Change what kind of row this is, in the place it already has. An agent's draft becomes its
   * task's card when the user confirms it: the reader sees the same row turn into the task, at the
   * spot the proposal was made, rather than a card arriving somewhere else in the timeline.
   */
  setKind(id: string, kind: MessageKind): void {
    this.#store.run(
      "UPDATE message SET kind = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      kind,
      this.#now(),
      id,
    );
  }

  /** Set the mentions a row names. */
  setMentions(id: string, mentions: readonly string[]): void {
    this.#store.run(
      "UPDATE message SET mentions = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      JSON.stringify([...new Set(mentions)]),
      this.#now(),
      id,
    );
  }

  /** Change a row's text (a rewind that edits the prompt before re-running). */
  setText(id: string, text: string): void {
    this.#store.run(
      "UPDATE message SET text = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      text,
      this.#now(),
      id,
    );
  }

  /** The largest `seq` strictly before `beforeSeq` in a conversation, or 0 when none exists. */
  previousSeq(conversationId: string, beforeSeq: number): number {
    return (
      this.#store.readValue(
        sqlNumber,
        "SELECT COALESCE(MAX(seq), 0) FROM message WHERE conversation_id = ? AND seq < ?",
        conversationId,
        beforeSeq,
      ) ?? 0
    );
  }

  /** This row and its replies are the conversation's tail, so nothing later would be lost with them. */
  coversTail(id: string): boolean {
    const message = this.get(id);
    if (message === undefined) {
      return false;
    }
    const replies = this.repliesTo(id);
    const top = Math.max(message.seq, ...replies.map((reply) => reply.seq));
    const last = this.#store.readValue(
      sqlNumber,
      "SELECT last_seq FROM conversation WHERE id = ?",
      message.conversationId,
    );
    return last === top;
  }

  /**
   * Delete this row and every row after it, when together they are the tail of the conversation.
   * False when a later row is not one of them: nothing is removed.
   */
  dropTail(id: string): boolean {
    const message = this.get(id);
    if (message === undefined) {
      return false;
    }
    if (!this.coversTail(id)) {
      return false;
    }
    this.deleteAfter(
      message.conversationId,
      this.previousSeq(message.conversationId, message.seq),
    );
    return this.get(id) === undefined;
  }

  /** Delete a single row by id, pulling `last_seq` (and `read_seq`) back when it was the tail. */
  deleteRow(conversationId: string, id: string): boolean {
    return this.#store.transaction(() => {
      const { changes } = this.#store.run(
        "DELETE FROM message WHERE conversation_id = ? AND id = ?",
        conversationId,
        id,
      );
      if (changes === 0) {
        return false;
      }
      const top =
        this.#store.readValue(
          sqlNumber,
          "SELECT COALESCE(MAX(seq), 0) FROM message WHERE conversation_id = ?",
          conversationId,
        ) ?? 0;
      const now = this.#now();
      this.#store.run(
        "UPDATE conversation SET last_seq = ?, read_seq = MIN(read_seq, ?), updated_at = ? WHERE id = ?",
        top,
        top,
        now,
        conversationId,
      );
      return true;
    });
  }

  /**
   * Drop every row after `seq` in the conversation, and pull `last_seq` (and `read_seq`) back to
   * what remains. Returns how many rows went. A rewind keeps the prompt at `seq` and clears what
   * came after it before re-running.
   */
  deleteAfter(conversationId: string, seq: number): number {
    return this.#store.transaction(() => {
      const { changes } = this.#store.run(
        "DELETE FROM message WHERE conversation_id = ? AND seq > ?",
        conversationId,
        seq,
      );
      const now = this.#now();
      this.#store.run(
        "UPDATE conversation SET last_seq = ?, read_seq = MIN(read_seq, ?), updated_at = ? WHERE id = ?",
        seq,
        seq,
        now,
        conversationId,
      );
      return changes;
    });
  }

  /** Move a row from one of `from` to `to`; false when it was in none of them. */
  transition(
    id: string,
    from: readonly MessageStatus[],
    to: MessageStatus,
  ): boolean {
    const { changes } = this.#store.run(
      `UPDATE message SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`,
      to,
      this.#now(),
      id,
      ...from,
    );
    return changes > 0;
  }

  /**
   * End a reply: its status, its words, and what it keeps. A field left out stays as it was.
   * Only a reply in flight can end: one that ended keeps what it has, so the second write of a
   * race is dropped (`TaskRunStore.finish` drops the same one), whoever sends it.
   */
  finish(
    id: string,
    end: {
      status: MessageStatus;
      text?: string;
      thinking?: string;
      data?: Record<string, unknown>;
    },
  ): void {
    const current = this.get(id);
    if (current === undefined) {
      return;
    }
    this.#store.run(
      `UPDATE message SET status = ?, text = ?, thinking = ?, data = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND status IN ${IN_FLIGHT_SQL}`,
      end.status,
      end.text ?? current.text,
      end.thinking ?? current.thinking,
      JSON.stringify(end.data ?? current.data),
      this.#now(),
      id,
    );
  }

  /** The replies in flight: in one conversation, or everywhere. Oldest first. */
  active(conversationId?: string): MessageRecord[] {
    return conversationId === undefined
      ? this.#store
          .all(
            `SELECT ${MESSAGE_COLUMNS} FROM message WHERE status IN ${IN_FLIGHT_SQL} ORDER BY created_at`,
          )
          .map(messageOfRow)
      : this.#store
          .all(
            `SELECT ${MESSAGE_COLUMNS} FROM message WHERE conversation_id = ? AND status IN ${IN_FLIGHT_SQL} ORDER BY created_at`,
            conversationId,
          )
          .map(messageOfRow);
  }

  /** Whether any message in `conversationId` cites `artifactId` in `data.artifactRefs`. */
  hasArtifactCitation(conversationId: string, artifactId: string): boolean {
    const escaped = artifactId.replaceAll(/[\\%_]/gu, String.raw`\$&`);
    const rows = this.#store.readAll(
      rowOf({ data: sqlText }),
      `SELECT data FROM message
        WHERE conversation_id = ?
          AND data LIKE '%"artifactRefs"%'
          AND data LIKE ? ESCAPE '\\'`,
      conversationId,
      `%${escaped}%`,
    );
    for (const row of rows) {
      try {
        const data = JSON.parse(row.data) as Record<string, unknown>;
        if (
          messageArtifactCitationsOf(data).some(
            (cite) => cite.artifactId === artifactId,
          )
        ) {
          return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  /** The replies a row woke. */
  repliesTo(messageId: string): MessageRecord[] {
    return this.#store
      .all(
        `SELECT ${MESSAGE_COLUMNS} FROM message WHERE reply_to_id = ? ORDER BY seq`,
        messageId,
      )
      .map(messageOfRow);
  }

  /** The first thing the user said in a conversation: what a chat is named after, when they spoke. */
  firstUserMessage(conversationId: string): MessageRecord | undefined {
    const row = this.#store.get(
      `SELECT ${MESSAGE_COLUMNS} FROM message WHERE conversation_id = ? AND author = 'user' ORDER BY seq LIMIT 1`,
      conversationId,
    );
    return row === undefined ? undefined : messageOfRow(row);
  }

  /**
   * The newest `size` rows of a conversation up to `seq`, oldest first: what a context carries
   * over of a chat it was shown to that point.
   */
  upTo(
    conversationId: string,
    seq: number,
    size: number,
    after = 0,
  ): MessageRecord[] {
    return this.#store
      .all(
        `SELECT ${MESSAGE_COLUMNS} FROM message WHERE conversation_id = ? AND seq <= ? AND seq > ? ORDER BY seq DESC LIMIT ?`,
        conversationId,
        seq,
        after,
        size,
      )
      .map(messageOfRow)
      .reverse();
  }

  /**
   * The last row in a chat that started an agent's context over there: what the agent knows of
   * the chat starts after it. Undefined when nothing cleared it.
   */
  clearedFor(
    conversationId: string,
    agentId: string,
  ): MessageRecord | undefined {
    return this.#store
      .all(
        `SELECT ${MESSAGE_COLUMNS} FROM message
          WHERE conversation_id = ? AND kind = 'system' AND ${CONTEXT_CLEARED_SQL}
          ORDER BY seq`,
        conversationId,
      )
      .map(messageOfRow)
      .filter((row) => clearsContext(row, agentId))
      .at(-1);
  }

  /** How many agent-to-agent wakes descend from a user row: what one message may start is capped. */
  countWakes(conversationId: string, rootMessageId: string): number {
    return (
      this.#store.readValue(
        sqlNumber,
        `SELECT COUNT(*) FROM message WHERE conversation_id = ? AND root_message_id = ? AND author = 'agent' AND ${MENTION_WAKE_SQL}`,
        conversationId,
        rootMessageId,
      ) ?? 0
    );
  }

  digest(conversationId: string, readSeq: number): TimelineDigest {
    const digest = this.digests([{ id: conversationId, readSeq }]).get(
      conversationId,
    );
    if (digest === undefined) {
      throw new Error(`Missing timeline digest for ${conversationId}`);
    }
    return digest;
  }

  /** Probe each chat's (conversation_id, seq) index at the read mark and tail.
   * Stream the rows so only one untrimmed preview is held at a time. */
  digests(
    chats: readonly Pick<ConversationRecord, "id" | "readSeq">[],
  ): Map<string, TimelineDigest> {
    const marks = Object.fromEntries(
      chats.map(({ id, readSeq }) => [id, readSeq]),
    );
    const rows = this.#store.iterate(
      `SELECT c.key AS id,
        (SELECT count(*) FROM message WHERE conversation_id = c.key AND seq > c.value
          AND ${UNREAD_REPLY_SQL}) AS unread,
        (SELECT created_at FROM message WHERE conversation_id = c.key
          ORDER BY seq DESC LIMIT 1) AS last_at,
        (SELECT text FROM message WHERE conversation_id = c.key
          AND author <> 'system' AND text <> '' ORDER BY seq DESC LIMIT 1) AS spoken
       FROM json_each(?) c`,
      JSON.stringify(marks),
    );
    const digests = new Map<string, TimelineDigest>();
    for (const row of rows) {
      digests.set(String(row.id), {
        unread: Number(row.unread),
        preview: String(row.spoken ?? "")
          .replaceAll(/\s+/gu, " ")
          .trim()
          .slice(0, 140),
        lastMessageAt: row.last_at === null ? null : Number(row.last_at),
      });
    }
    return digests;
  }

  memberActivity(conversationId: string): MemberActivity {
    return (
      this.memberActivities([conversationId]).get(conversationId) ?? new Map()
    );
  }

  /** Status needs neither the body nor the tool data of an in-flight reply. */
  memberActivities(ids: readonly string[]): Map<string, MemberActivity> {
    const activities = new Map<string, MemberActivity>();
    const rows = this.#store.readAll(
      rowOf({
        id: sqlText,
        conversation_id: sqlText,
        agent_id: sqlText,
        status: sqlLiteral(
          "idle",
          "queued",
          "working",
          "waiting_for_input",
          "stopping",
        ),
      }),
      `SELECT id, conversation_id, agent_id, status FROM message
       WHERE status IN ${IN_FLIGHT_SQL} AND agent_id IS NOT NULL
         AND conversation_id IN (SELECT value FROM json_each(?))
       ORDER BY created_at, rowid`,
      JSON.stringify(ids),
    );
    for (const row of rows) {
      let activity = activities.get(row.conversation_id);
      if (activity === undefined) {
        activity = new Map();
        activities.set(row.conversation_id, activity);
      }
      const known = activity.get(row.agent_id);
      if (known !== undefined && row.status === "queued") {
        continue;
      }
      const status =
        known !== undefined && rank(known.status) > rank(row.status)
          ? known.status
          : row.status;
      // Queued turns may follow the running one. Never choose between two live replies.
      const live =
        (known === undefined || known.status === "queued") &&
        (row.status === "working" || row.status === "waiting_for_input");
      activity.set(
        row.agent_id,
        live ? { status, activeReplyId: row.id } : { status },
      );
    }
    return activities;
  }

  /** What each agent is doing anywhere: waiting on the user outranks working. */
  agentStatuses(): Map<string, "working" | "waiting_for_input"> {
    const statuses = new Map<string, "working" | "waiting_for_input">();
    for (const row of this.active()) {
      if (row.agentId === null) {
        continue;
      }
      if (row.status === "waiting_for_input") {
        statuses.set(row.agentId, "waiting_for_input");
      } else if (
        (row.status === "working" || row.status === "stopping") &&
        !statuses.has(row.agentId)
      ) {
        statuses.set(row.agentId, "working");
      }
    }
    return statuses;
  }

  /**
   * Replies a dead process left in flight end here: nothing is running them, so they can only be
   * failures, and saying so is better than a row that says `working` forever. One the user was
   * stopping is what they asked for: it ends as stopped. Returns the conversations that had one.
   */
  failInterrupted(
    text: string,
    recoverable: (row: MessageRecord) => boolean = () => false,
  ): string[] {
    const now = this.#now();
    const touched = new Set<string>();
    this.#store.transaction(() => {
      for (const row of this.active()) {
        if (recoverable(row)) {
          continue;
        }
        const stopped = row.status === "stopping";
        this.#store.run(
          "UPDATE message SET status = ?, text = ?, data = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
          stopped ? "stopped" : "failed",
          stopped ? row.text : text,
          JSON.stringify({ ...row.data, code: "restart" }),
          now,
          row.id,
        );
        touched.add(row.conversationId);
      }
    });
    return [...touched];
  }
}

/** Which of two in-flight statuses a member should be shown as. */
function rank(status: string): number {
  switch (status) {
    case "waiting_for_input":
      return 4;
    case "working":
      return 3;
    case "stopping":
      return 2;
    case "queued":
      return 1;
    default:
      return 0;
  }
}
