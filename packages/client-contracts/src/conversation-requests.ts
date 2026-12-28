import type { MessageArtifactCitation } from "./artifacts";
import type {
  SpeechLocation,
  InventoryKind,
  SlashList,
  DictationReply,
  RuntimeList,
} from "./runtime-inventory";
import type { ChatAnswer } from "./ask";
import type {
  ChatNamingMode,
  ChatArchiveSettings,
  MessageView,
  ConversationSummary,
  ChatNamingSettings,
  GlobalLeaderView,
  LeaderProfile,
} from "./product";
import type {
  MemorySource,
  MemoryChange,
  MemoryReadProvider,
  MemoryEventEvidence,
  MemorySearchHit,
  MemoryCacheEntry,
  MemorySettings,
} from "./memory-settings";
import type { AttachmentView } from "./attachments";

export interface ConversationArgs {
  setLeaderProfile: Partial<LeaderProfile>;
  setLeaderInstructions: { instructions: string };
  /** Open a new independent project chat for the named agent. It uses all project directories, primary first. */
  openProjectChat: {
    projectId: string;
    agentId: string;
    name?: string;
    /** Keep in memory until the first message is sent; discard with `discardDraft`. */
    draft?: boolean;
  };
  /**
   * Create a free chat (unbound, project-scoped, or bound to a task's validated working directory).
   * When `draft` is true (or `workspaceTask` is supplied), the chat stays in memory until the first
   * accepted `send` commits it atomically.
   */
  create: {
    /**
     * The project the chat belongs to. Left out, it is the sole project of the first of `directoryIds`
     * (or of the first of `projectIds`), and a chat that names neither is placed in its sole
     * agent's own `agent_home`.
     */
    projectId?: string;
    /** Older clients sent one project per directory. The first identifies the project. */
    projectIds?: string[];
    /** Legacy directory selection. Direct chats use all current directories of the project. */
    directoryIds?: string[];
    /** Bind this free chat to a task's host-validated working directory (never accepts a client path). */
    workspaceTask?: {
      taskId: string;
      directoryId?: string;
      /** Reestablish a lost draft after a host restart, under its original host-issued id. */
      resumeId?: string;
    };
    name?: string;
    /** At most one agent for a project chat (`one_agent`). Required for unbound free chats. */
    agentIds?: string[];
    /** Older clients may supply the intended recipient here. Must agree with `agentIds`. */
    stewardId?: string | null;
    /** Keep in memory until the first message is sent; discard with `discardDraft`. */
    draft?: boolean;
  };
  /** Release an unsaved in-memory conversation draft (free, project, task-workspace, or fork). Never deletes persisted conversations. */
  discardDraft: { conversationId: string };
  /**
   * Take back a message that is still waiting for a lane. False when it is no longer held: a lane
   * picked it up, and the words are in the conversation now.
   */
  recall: { conversationId: string; messageId: string };
  /**
   * Acquire or renew an in-place editing lease on a queued message so the host scheduler skips it
   * while the user is editing. Returns `locked: false` once the message has already started.
   */
  editQueuedLock: { conversationId: string; messageId: string };
  /** Release an in-place editing lease without modifying the queued message. */
  editQueuedUnlock: { conversationId: string; messageId: string };
  /** Replace a queued message's text in place and release its editing lease. */
  editQueuedSave: {
    conversationId: string;
    messageId: string;
    text: string;
    blocks?: [number, number][];
  };
  /**
   * A one-seat chat: take this queued message back and deliver it now. A group answers
   * `rejected`. `queued` means it is still waiting for the turn under way.
   */
  deliverNow: { conversationId: string; messageId: string };
  update: {
    conversationId: string;
    name?: string;
    goal?: string;
    decided?: string;
    archived?: boolean;
    /** Legacy topic directories. Direct project chats follow the project's directories. */
    directoryIds?: string[];
  };
  /** Record participants in a legacy topic. Direct project chats refuse this call. */
  invite:
    | { conversationId: string; agentId: string; agentIds?: never }
    | { conversationId: string; agentIds: string[]; agentId?: never };
  /** Takes a member out. Not for a direct chat, which is the agent and the user. */
  remove: { conversationId: string; agentId: string };
  /** A member of the group, or null for none. */
  setSteward: { conversationId: string; agentId: string | null };
  /**
   * Send a message to the conversation's recipient.
   * `mode` is how it joins an agent that is already answering: `steer` (the default, ADR-0001)
   * changes the turn in flight; `queue` waits for that reply to end and gets one of its own.
   * `clientId` makes a retry the same message. Said in one chat (`conversationId`); the project
   * main chat of the Leader version is no longer an address: the client opens that chat by its
   * own id, as any other.
   */
  send: { conversationId: string } & {
    text: string;
    /** Refuse delivery if another client switched this direct chat while the message was queued. */
    expectedAgentId?: string;
    /** Only a historical project topic supports addressing other agents. A direct chat rejects a different recipient. */
    mentions?: string[];
    mode?: "queue" | "steer";
    /**
     * A non-held message or card of this conversation (user message, Captain review card,
     * Captain proposal card, or active reply) to put this one into: it joins the turn of every
     * agent answering that target right now (its replies in flight), whatever `mentions` and
     * `mode` say, and the row records it as `data.into`, so it can be drawn as part of that
     * message or card. With nobody answering it any more it is sent as a message of its own, as
     * `mentions` and `mode: "queue"` would have it, and the row has no `into`.
     */
    into?: string;
    clientId?: string;
    /**
     * Where the sender folded a paste inside `text`: pairs of integers `[start, end)`, counted
     * in UTF-16 offsets (the unit `String.prototype.slice` uses). Recorded on the row as
     * `data.blocks` for renderers to fold back into a chip; the agent reads `text` alone, so
     * they change nothing the agent is told. The host stores them without looking at them.
     */
    blocks?: [number, number][];
    /**
     * Files uploaded with `attach`, by id (at most `MAX_ATTACHMENTS`). The text may be empty when
     * there are some. They are handed to every agent the message wakes, as files it can open.
     */
    attachments?: string[];
    /** Artifacts cited via `@artifact:<id>` so the host injects concise context into the turn. */
    artifactRefs?: MessageArtifactCitation[];
  };
  /** Retry the last failed single-agent reply without discarding the transcript.
   * messageId is the failed reply. Its original user input is reused. */
  retry: { conversationId: string; messageId: string };
  /**
   * Edit a user message and re-run from it: stop replies in flight, drop every row after it, clear
   * each member's session, optionally replace its `text`, and queue new replies. Refused while a
   * reply will not stop (`busy`), or when `messageId` is not a user message of this conversation.
   */
  rewind: {
    conversationId: string;
    messageId: string;
    /** Absent keeps the message's current text. */
    text?: string;
  };
  /**
   * One chunk of a file on its way to the conversation, in order from `index` 0; `data` is the
   * chunk in base64 (at most `ATTACH_CHUNK_BYTES` of file). `uploadId` is chosen by the client
   * and becomes the attachment's id, so a chunk resent after a lost reply is the same upload.
   * The reply has the `attachment` once `last` was sent.
   */
  attach: {
    conversationId: string;
    uploadId: string;
    name: string;
    contentType?: string;
    index: number;
    last?: boolean;
    data: string;
  };
  /** Takes back an attachment that has not been sent. */
  unattach: { conversationId: string; attachmentId: string };
  /** Reads a sent image attachment of the conversation, to show it in the transcript. */
  attachment: { conversationId: string; attachmentId: string };
  /** One reply (`messageId`), or every reply in flight in the conversation. */
  stop: { conversationId: string; messageId?: string };
  /**
   * Retract a tail user message whose reply was stopped before producing any text, thinking, or
   * tool steps, returning it for the composer (and unclaiming its attachments). Pass
   * `keepMessage: true` to drop only the empty stopped reply row while keeping the user message.
   */
  retract: {
    conversationId: string;
    messageId: string;
    keepMessage?: boolean;
  };
  /**
   * Start the agent over with a clean session, adding a `context_cleared` timeline divider. In a
   * chat whose agent shares what it learned with the project's other chats, the context is all
   * of theirs together: `scope: "project"` says that was said and agreed to, and without it the
   * call is refused (`shared_context_confirm`) with the chats it would reach.
   */
  resetContext: { conversationId: string; scope?: "project" };
  /**
   * Return the current global Leader chat, creating a new free chat only if no entry exists.
   * On first setup use the local default or the only local agent if no agent was chosen.
   * After clearing the entry, or without a clear local choice, require an explicit agent
   * (`global_leader_required`). A remote agent always requires an explicit choice.
   */
  ensureGlobalLeader: { agentId?: string };
  setModelOverride: {
    conversationId: string;
    agentId: string;
    model: string | null;
  };
  switchTaskAgent: ConversationArgs["switchProjectAgent"] & {
    modelOverride?: string | null;
  };
  /** Switch a direct chat's agent without touching any project entry. */
  switchProjectAgent: {
    conversationId: string;
    previousAgentId: string;
    agentId: string;
  };
  /** Replace the agent in the existing Leader chat only if its binding still matches. */
  switchGlobalLeader: {
    conversationId: string;
    previousAgentId: string;
    agentId: string;
  };
  /** Slash names for a one-seat chat: the agent's commands, plus skills a person can run. A group gets none. */
  commands: { conversationId: string };
  dictation: {
    conversationId: string;
    agentId: string;
    location?: SpeechLocation;
    id?: string;
    data?: string;
  };
  inventory: {
    agentId: string;
    projectId: string;
    kind: InventoryKind;
  };
  /**
   * Answer a question the runtime asked during a direct chat's turn (`data.ask` on the reply).
   * False when that question is no longer waiting.
   */
  answerAsk: {
    conversationId: string;
    messageId: string;
    requestId: string;
    answer: ChatAnswer;
  };
  /**
   * Change reply style or how single-member chats are named. Omitted fields keep their existing values.
   */
  setSettings: {
    adhdMode?: boolean;
    mode?: ChatNamingMode;
    agentId?: string | null;
    model?: string | null;
  };
  setArchiveSettings: ChatArchiveSettings;
  setReplySuggestions: { enabled: boolean };
  /** The latest finished answer. The host reads the exchange, never a local draft. */
  suggestReply: { conversationId: string; messageId: string; revision: number };
  /** Hide only the selected chats that are still archived and idle. */
  deleteArchived: { conversationIds: string[] };
  /**
   * Name a chat from what is said in it again, as its row's menu offers: the title is derived
   * again from its first message, and tidied again once when an agent was chosen for it.
   */
  regenerateName: { conversationId: string };
  /** Inspect the saved observations or raw log index for the current chat, one page at a time. */
  readMemory: { conversationId: string; page?: number; source?: MemorySource };
  /** Read up to 5 scoped L2 memory event slices (including archived compressed full text) in one call. */
  readMemoryEvents: {
    conversationId: string;
    eventIds: number[];
    offset?: number;
    limit?: number;
  };
  /** Search L2 raw memory logs scoped to the given conversation. */
  searchMemory: { conversationId: string; query: string; limit?: number };
  /** List L0 hot cache entries scoped to the given conversation. */
  listMemoryCache: { conversationId: string; includeInactive?: boolean };
  /** Create or update an L0 hot cache entry scoped to the given conversation. */
  setMemoryCache: {
    conversationId: string;
    key: string;
    value: string;
    sourceEventIds?: number[];
    expiresAt?: number | null;
  };
  /** Mark an L0 hot cache entry as invalidated. */
  invalidateMemoryCache: { conversationId: string; id: string };
  /** Restore an invalidated or superseded L0 hot cache entry to active within the conversation's scope. */
  restoreMemoryCache: { conversationId: string; id: string };
  setMemory: MemoryChange;
  testMemory: {
    provider: MemoryReadProvider;
    agentId?: string;
    apiKey?: string;
  };
  /**
   * What an agent would answer for a sample title, for `试一次` in the settings: the title it
   * gives and how long it took. Nothing is written, and nothing of a chat is read.
   */
  tryTitle: { agentId?: string; text?: string };
  /** Moves the user's read mark forward to `seq` (never back, never past the newest row). */
  read: { conversationId: string; seq: number };
  /** Oldest first. Use one exclusive sequence cursor, center on a message, or omit all three for the latest page. */
  history: {
    conversationId: string;
    beforeSeq?: number;
    afterSeq?: number;
    aroundMessageId?: string;
    /** Load a single task reply's stored process (aroundMessageId with limit 1). */
    includeProcess?: boolean;
    limit?: number;
  };
}

/** What `send` did. */
export interface SendResult {
  /** The user's row. */
  message: MessageView;
  /** The reply rows it started, one per agent woken, in the order they were named. */
  replies: MessageView[];
  /** Agents whose turn in flight the message joined (`steer`); they got no new reply row. */
  joined: string[];
  /** Nobody was woken and nobody joined: no steward, and more than one member to choose from. */
  nobody: boolean;
}

export interface HistoryResult {
  conversationId: string;
  messages: MessageView[];
  hasMore: boolean;
  /** A window opened at an older row can have a gap to the live tail. */
  hasNewer?: boolean;
}

export interface ConversationResults {
  setLeaderProfile: LeaderProfile;
  setLeaderInstructions: { instructions: string };
  openProjectChat: { conversation: ConversationSummary; draft?: true };
  create: { conversation: ConversationSummary; draft?: true };
  discardDraft: { discarded: boolean };
  setSettings: { settings: ChatNamingSettings };
  setArchiveSettings: { settings: ChatArchiveSettings };
  setReplySuggestions: { enabled: boolean };
  suggestReply: { text: string | null };
  deleteArchived: { deleted: string[] };
  regenerateName: { conversation: ConversationSummary };
  readMemory: {
    provider: MemoryReadProvider;
    enabled: boolean;
    text: string;
    hasMore: boolean;
  };
  readMemoryEvents: {
    events: MemoryEventEvidence[];
  };
  searchMemory: {
    hits: MemorySearchHit[];
  };
  listMemoryCache: {
    entries: MemoryCacheEntry[];
  };
  setMemoryCache: {
    entry: MemoryCacheEntry;
  };
  invalidateMemoryCache: {
    invalidated: boolean;
  };
  restoreMemoryCache: {
    restored: boolean;
    entry: MemoryCacheEntry | null;
  };
  setMemory: { memory: MemorySettings };
  testMemory: { ok: boolean };
  /** `title` is null when the agent gave no usable title (no `error`) or the turn failed (`error` says why). */
  tryTitle: { title: string | null; elapsedMs: number; error?: string };
  update: { conversation: ConversationSummary };
  invite: { conversation: ConversationSummary };
  remove: { conversation: ConversationSummary };
  setSteward: { conversation: ConversationSummary };
  send: SendResult;
  rewind: SendResult;
  retry: SendResult;
  retract: { retracted: boolean; message?: MessageView };
  resetContext: { cleared: number; conversations: string[] };
  ensureGlobalLeader: { globalLeader: GlobalLeaderView };
  setModelOverride: { conversation: ConversationSummary };
  switchTaskAgent: { taskId: string };
  switchProjectAgent: { conversation: ConversationSummary };
  switchGlobalLeader: { globalLeader: GlobalLeaderView };
  answerAsk: { answered: boolean };
  recall: { conversationId: string; recalled: boolean };
  editQueuedLock: {
    conversationId: string;
    locked: boolean;
    expiresAt?: number;
  };
  editQueuedUnlock: { conversationId: string; unlocked: boolean };
  editQueuedSave: {
    conversationId: string;
    saved: boolean;
    message?: MessageView;
  };
  deliverNow: {
    conversationId: string;
    delivered: boolean;
    landed: "steered" | "prompted" | "queued" | "rejected";
  };
  commands: SlashList;
  dictation: DictationReply;
  inventory: RuntimeList;
  stop: { stopped: MessageView[] };
  read: { conversation: ConversationSummary };
  history: HistoryResult;
  attach: { attachment: AttachmentView | null };
  unattach: { removed: boolean };
  attachment: { contentType: string; data: string };
}
