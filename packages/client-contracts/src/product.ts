/**
 * The product's own targets: agents, machines, projects and conversations.
 *
 * Four eager targets (`agents`, `machines`, `projects`, `conversations`) each publish one `list`
 * section, and every conversation is a target of its own (`conversations.<id>`) with `info`,
 * `members` and `timeline` sections. A session is still the upstream `sessions.<id>`: a
 * conversation member points at its session, and the transcript, the streaming text and the
 * pending question live there.
 *
 * Times are epoch milliseconds, like the rest of these contracts. Ids are opaque strings. Nothing
 * here embeds another target's rows: a conversation names its project and its agents by id, and
 * the client joins them against the lists it already holds, so renaming an agent moves one
 * section and not every conversation.
 */
import type { CallFrame } from "@yuki/client-wire-proto";
import type { ChatAnswer } from "./ask";
import type { ThinkingLevel } from "./data";
import type { DaemonInstall } from "./link";
import { OPERATION_ACTIONS } from "./operations";
import type { MachineResourcesView } from "./resources";
import type { RustAccelerationMode } from "./rust-acceleration";

/* ------------------------------------------------------------------ views */

/** What an agent is doing, across every conversation it is in. */
export type AgentStatus = "idle" | "working" | "waiting_for_input";

/**
 * An agent: a global configuration, not a container. Its workspace is a directory of its own on
 * the primary machine, and that directory is a project (`homeProjectId`) with the agent as its
 * steward; a private chat with the agent is a conversation in that project.
 */
export interface AgentView {
  runtimeOnly?: boolean;
  /** Published on the host’s agent list. */
  isDefault?: boolean;
  id: string;
  name: string;
  /** Standing instructions, added to the base of the system prompt of each of its sessions. */
  instructions: string;
  /** Legacy wire field. Machine runtimes take instructions instead. */
  persona: string;
  runtime: AgentRuntime;
  /**
   * Whether the agent can be a Leader: a Leader session on its runtime opens with every
   * restriction the host requires, by what the runtime declares on the agent's machine. False for
   * a runtime nothing confines to the host's tools (Mistral Vibe), which a Leader must never be
   * opened on. A Worker needs none of this. Absent on an older host, and until a machine has said.
   */
  canLead?: boolean;
  /** `runtime:modelId` in the runtime's names, or null for its default. */
  model: string | null;
  thinkingLevel: ThinkingLevel | null;
  /** The machine this agent is pinned to. Older records may omit the binding. */
  machineId: string | null;
  /** Isolated account profile bound to this agent; null/absent uses the machine's native home. */
  profileId?: string | null;
  /** The plugins it has enabled, by name. */
  plugins: string[];
  /** Those of them its sessions skip for now: they need configuring, or are gone. */
  skippedPlugins: string[];
  /** `captain` for the one El Capitan agent; null for every ordinary agent. */
  systemRole: "captain" | null;
  /** The seed its avatar is drawn from; null draws it from `id`, the face every agent starts with. */
  avatarSeed: string | null;
  /** The last few seeds it wore, newest first: the current one, then the ones it can go back to. */
  avatarSeeds: string[];
  /** The agent's workspace directory, on the machine it runs on. */
  home: string;
  /** Its home project, on the same machine. */
  homeProjectId: string;
  status: AgentStatus;
  createdAt: number;
  updatedAt: number;
}

/**
 * Display metadata for a soft-deleted agent, published on `agents.deleted` so historical
 * messages, tasks, runs, and usage records keep showing who spoke or acted without listing the
 * agent as selectable.
 */
export interface DeletedAgentView {
  id: string;
  name: string;
  runtime: AgentRuntime;
  avatarSeed: string | null;
  deletedAt: number;
}

type MachineKind = "primary" | "daemon" | "ssh";
type MachineStatus = "online" | "offline" | "pending";

/**
 * A computer sessions can run on: the primary, or a machine that runs the daemon. A daemon is
 * `pending` from the moment it exchanges its install code until the user approves its
 * fingerprint, `online` while its link is up, and `offline` while it is not.
 */
export interface MachineView {
  id: string;
  kind: MachineKind;
  name: string;
  status: MachineStatus;
  /** The digest of the key a daemon enrolled with (or an SSH host key); null for the primary. */
  fingerprint: string | null;
  /** The machine's home directory, when it has said. */
  home: string | null;
  os: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  /** The daemon's build as it last said; null for the primary and before a daemon reports. */
  version: string | null;
  /** `<os>-<arch>`, what its build is for. */
  platform: string | null;
  /** How the daemon was started: only a `service` can be replaced from here. */
  install: DaemonInstall | null;
  protocol: number | null;
  /** Why it could not be brought up to date, the last time that was tried. */
  updateError: string | null;
  /** The Tailscale node it is, when it came in over the tailnet. */
  tailnetNode: string | null;
  /**
   * Against the daemon build this primary carries: `current`, `outdated` (another version),
   * `updating` (being replaced now), or null when there is nothing to compare (the primary, no
   * builds carried, or a daemon that has not said).
   */
  build: "current" | "outdated" | "updating" | null;
  /** Latest low-frequency CPU / memory / disk snapshot while online; omitted on older hosts or offline machines. */
  resources?: MachineResourcesView | null;
}

type ProjectKind = "project" | "agent_home";
export type ProjectMode = "local" | "git";

/** A repository definition belonging to a cross-machine Git project. */
export interface ProjectRepoView {
  id: string;
  position: number;
  name: string;
  /** Sanitized remote URL without embedded credentials. */
  remoteUrl: string;
  /** Protocol-independent identity such as `github.com/org/repo`. */
  canonicalKey: string;
  /** Optional target default branch (e.g. `main`); null follows remote HEAD. */
  defaultBranch: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A machine-specific local checkout bound to one repository of a Git project. */
export interface ProjectCheckoutView {
  repoId: string;
  machineId: string;
  directory: ProjectDirectoryView;
  remoteName: string;
  preferredRemoteUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Per-machine default settings for a Git project. */
export interface ProjectMachineConfigView {
  machineId: string;
  defaultAgentId: string | null;
  rustAcceleration: RustAccelerationMode;
  lastUsedAt: number | null;
  updatedAt: number;
}

/** A matching local checkout found on a machine when binding a Git project. */
export interface DiscoveredCheckoutView {
  repoId: string;
  machineId: string;
  path: string;
  display: string;
  remoteName: string;
  remoteUrl: string;
  canonicalKey: string;
  branch: string | null;
  clean: boolean | null;
  knownDirectoryId: string | null;
}

/** Remote branch heads returned by a read-only query of a Git project repository. */
export interface RemoteBranchesResult {
  repoId: string;
  /** Remote branch names without `refs/heads/`, with the remote default branch first when known. */
  branches: string[];
  /** Remote default branch advertised by `HEAD`, or null when unavailable. */
  defaultBranch: string | null;
  /** Machine ID whose environment executed the read-only remote query. */
  machineId: string;
}

/**
 * The most a project's description may hold: a host refuses a longer one (`description_too_long`,
 * with `max`), and a field that edits one keeps to it.
 */
export const MAX_PROJECT_DESCRIPTION = 10_000;

/**
 * One directory a project works in, as `ProjectView.directories` lists it. A directory has an
 * identity of its own (`id`), which is not the project's: one directory may be worked in by
 * several projects, and a project may work in several directories. The first of them is the
 * project's primary directory, used by default for tasks created on the project page. Direct
 * chats start in a linked workspace when there are multiple directories.
 */
export interface ProjectDirectoryView {
  /** Configured for this project's link only. Omit to follow Git automatically. */
  defaultBranch?: string;
  id: string;
  /** The machine the directory is on; every directory of one project is on the project's machine. */
  machineId: string;
  /** Absolute, and unique per machine. */
  path: string;
  /** The path as its machine writes it for a person (as `ProjectView.display`). */
  display: string;
  /** Its name: a project's own name is the name of its primary directory. */
  name: string;
  /** Inside a git work tree; null until git has been asked. */
  git: boolean | null;
  /** Its place in the project's order; 0 is the primary one. */
  position: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * A project is a piece of work with a stable identity of its own: a name, a description, an
 * archived flag, and the directories it works in (`directories`, the first being the primary
 * one). It is not a directory: `path`, `machineId`, `display` and `git` are its primary
 * directory's (`""`, `""`, `""` and `false` for a project whose last directory was taken away).
 *
 * Stewards belong to groups, not projects (`ConversationSummary.stewardId`).
 */
export interface ProjectView {
  /** `local` (pinned to one machine) or `git` (cross-machine Git project). Absent reads as `local`. */
  mode?: ProjectMode;
  id: string;
  /** The machine a local project is pinned to; null for a cross-machine Git project. */
  machineId: string | null;
  /** The primary directory's path; `""` while the project has no directory. */
  path: string;
  /**
   * The path as its machine writes it for a person: `~/Developer/yuki` under the machine's home,
   * `~\code\yuki` on Windows, the path itself elsewhere. Clients show it as it is.
   */
  display: string;
  name: string;
  kind: ProjectKind;
  /** The agent whose own workspace this is: set on an `agent_home`, null on any other project. */
  ownerAgentId: string | null;
  archived: boolean;
  /**
   * The directory is inside a git work tree: its tasks can work in worktrees of it. Absent from a
   * host that does not ask, which the page reads as a plain directory.
   */
  git?: boolean;
  /**
   * What the user wrote about the project, for the agents that work in it: a task's first brief
   * carries it. Empty is nothing. Absent from a host that does not keep it.
   */
  description?: string;
  /** Its tasks that are neither archived nor cancelled: how many, and how many of those are done. Absent from a host that does not count them. */
  tasks?: { total: number; done: number };
  /**
   * When the project or one of its tasks last changed, whichever is later. Absent from a host
   * that does not say, which the page reads as `updatedAt`.
   */
  lastActivityAt?: number;
  /**
   * Every directory the project works in, in its own order, the primary one first.
   * Absent from a host older than this field, which the
   * page reads as the one directory `path` and `machineId` name.
   */
  directories?: ProjectDirectoryView[];
  /** The id of the directory `path` names; null while the project has none. Absent from an older host. */
  primaryDirectoryId?: string | null;
  /** Repositories defined for a Git project, in order (position 0 is primary). */
  repos?: ProjectRepoView[];
  /** Per-machine checkout bindings for a Git project. */
  checkouts?: ProjectCheckoutView[];
  /** Per-machine preferences (default executor, Rust acceleration, last used) for a Git project. */
  machineConfigs?: ProjectMachineConfigView[];
  /**
   * Deprecated: older hosts stored a project-level Leader / default runtime here.
   * Modern hosts omit this field; projects have no default runtime of their own.
   */
  leaderAgentId?: string | null;
  /**
   * Whether the project's agents are told, at the start of a turn of their own, of the task
   * reports they have not seen. Off by default. Absent from an older host.
   */
  shareReports?: boolean;
  /**
   * Project-level Rust build acceleration override (`inherit` follows its host,
   * `enabled` forces it on when installed, `disabled` forces stock Cargo).
   * Absent from an older host.
   */
  rustAcceleration?: RustAccelerationMode;
  /**
   * The project's historical main chat, kept from the Leader version: no new one is made, and
   * the project's row no longer opens it. Null for a project that never had one. Absent from an
   * older host.
   */
  mainConversationId?: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Display metadata for a soft-deleted project, published on `projects.deleted` so historical
 * tasks, chats, messages, and schedules keep showing the project name without listing it in
 * active/archived pickers or lists.
 */
export interface DeletedProjectView {
  id: string;
  name: string;
  mode: ProjectMode;
  deletedAt: number;
}

/**
 * `group`, or `captain` for Captain's own conversation, which is not a row of `conversations.list`
 * and is reached through `captain.direct`.
 *
 * A private chat is a group of one (`agentOnlyChat`), not a kind of its own: the table's CHECK has
 * allowed only `group` and `captain` since migration 0061 rewrote every `direct` row.
 */
type ConversationKind = "group" | "captain";

/**
 * An initial name comes from the agent or project. A chat can then take its name from
 * the first message (derived), the active session (session), or a naming agent (model).
 * A manual name (user) takes priority over all automatic updates.
 */
export type ChatNameSource = "agent" | "derived" | "session" | "model" | "user";

/** How far a chat is named from what is said in it, as `设置 › 聊天` offers it. */
export const CHAT_NAMING_MODES = [
  "off",
  "session",
  "derived",
  "refined",
] as const;
export type ChatNamingMode = (typeof CHAT_NAMING_MODES)[number];

export const CHAT_RETENTION_DAYS = [7, 30, 90] as const;
export type ChatRetentionDays = (typeof CHAT_RETENTION_DAYS)[number];
export const DEFAULT_CHAT_RETENTION_DAYS: ChatRetentionDays = 7;

export interface ChatArchiveSettings {
  /** Days since archiving before hiding a chat in Yuki. Null keeps it until manually removed. */
  deleteAfterDays: ChatRetentionDays | null;
}

/**
 * Global reply style and title preferences on `conversations`. A chat renamed by hand keeps
 * that name regardless of the title settings.
 */
export interface ChatNamingSettings {
  /** Global i-have-adhd reply style for new sessions. Off by default, absent on older hosts. */
  adhdMode?: boolean;
  /**
   * `off` keeps the original name. `derived` uses the first message. The default
   * `session` uses that fallback until the runtime supplies a title. `refined`
   * asks a separate agent to tidy the first-message title once.
   */
  mode: ChatNamingMode;
  /** Optional fallback after a turn without a native title in session mode, or immediate tidy in refined mode. */
  agentId: string | null;
  /**
   * Where a model would be chosen instead of an agent, once the host reaches a model of its own.
   * Kept and echoed, read by nothing yet: this host names a chat through an agent.
   */
  model?: string | null;
}

/**
 * Whether a conversation is one agent's own chat: a group whose only member is that agent.
 *
 * This is what "talk to this agent" means: a private chat is a group of one. Three things are
 * deliberately left to the caller:
 *
 * - `archived`: an agent's own row hides a chat that is put away, the archive shows it. The
 *   predicate says what the conversation *is*, not whether it should be drawn here.
 * - the project: a caller that claims a conversation for an agent's row also checks it is in that
 *   agent's home project (`AgentView.homeProjectId`), which is where the client makes it. A group
 *   of one in someone else's project is still that project's row.
 * - Captain's own conversation, which is `captain` and not a group of anything.
 */
export function agentOnlyChat(
  conversation: Pick<ConversationSummary, "kind" | "participants"> | undefined,
  agentId: string | null | undefined,
): boolean {
  // Everything a page reads is optional while it loads, so nothing to look at is simply "no".
  if (conversation === undefined || agentId === null || agentId === undefined)
    return false;
  return (
    conversation.kind === "group" &&
    conversation.participants.length === 1 &&
    conversation.participants[0]?.agentId === agentId
  );
}

/** `idle` unless one of the member's replies in the conversation is in flight. */
export type MemberStatus =
  | "idle"
  | "queued"
  | "working"
  | "waiting_for_input"
  | "stopping";

/**
 * Where one member stands in a conversation: its session (null until its first wake), how far it
 * has been shown the timeline, and whether it is answering now.
 */
export interface MemberView {
  agentId: string;
  sessionId: string | null;
  /** The newest timeline `seq` this member has been told about (or written itself). */
  lastSeq: number;
  status: MemberStatus;
  /** The one reply currently running in this conversation, when it can be stopped individually. */
  activeReplyId?: string;
}

/**
 * A `project` chat is bound to one agent by `directAgentId`, or is a historical topic
 * when the field is absent on a host with `openProjectChat`.
 * A `free` chat is with one agent in that agent's own directory,
 * which is also where a chat platform's private messages land. Absent from an older host, which
 * the page reads by where the chat is.
 */
export type ConversationType = "project" | "free";

/** An agent that is working in another chat of the same project just now. */
export interface BusyView {
  /** The chat it works in: a page can take the person there. */
  conversationId: string;
  /** That chat's name. */
  name: string;
}

/** An agent at work in one chat of a project: one row for each `(project, agent)` that is busy. */
export interface OccupancyView {
  projectId: string;
  agentId: string;
  conversationId: string;
  status: MemberStatus;
}

/**
 * What can be done in a chat, as the host decides it. A page reads these instead of guessing from
 * how many agents took part.
 */
export interface ChatAbilities {
  /** A message sent can be edited, and the reply run again from there. */
  edit: boolean;
  /** Clearing the context: of this chat alone, of every chat the agent shares it with, or not here. */
  reset: "chat" | "project" | "none";
  /** A failed reply can be run again by its id, without losing the transcript. */
  retry: boolean;
  /** A slash command goes to the runtime as itself. */
  slash: boolean;
  /** Another agent can be chosen to answer (a free chat or project direct chat). */
  switchAgent: boolean;
  /** Other agents can be addressed in this chat. */
  address: boolean;
}

/** Summary of the task whose working directory a task-workspace free chat runs in. */
export interface ConversationWorkspaceTask {
  taskId: string;
  directoryId: string;
  number: number;
  title: string;
  archived: boolean;
}

/** One row of the conversation list. */
export interface ConversationSummary {
  id: string;
  /** The project it belongs to: where its members' sessions start. */
  projectId: string;
  /**
   * Every project the group works in, the first one first. Kept for a client older than
   * `directoryIds`: a conversation belongs to one project now, so this holds that one.
   */
  projectIds?: string[];
  /**
   * Direct chats follow project order and use a linked workspace for multiple directories.
   * Older topics start in their first selected directory. Absent on older hosts.
   */
  directoryIds?: string[];
  kind: ConversationKind;
  name: string;
  /**
   * Where the name came from. Absent from a host older than this field.
   */
  nameSource?: ChatNameSource;
  archived: boolean;
  /** Start of the current archive period in milliseconds, absent on older hosts. */
  archivedAt?: number;
  /** Default recipient for older clients. See `leaderId`. */
  stewardId: string | null;
  modelOverride?: string;
  /** How the chat is placed. Absent from an older host. */
  type?: ConversationType;
  /** Present when this free chat runs inside a task's working directory. */
  workspaceTask?: ConversationWorkspaceTask;
  /** This chat is its project's historical main chat, kept from the Leader version: no new one is made. */
  isMain?: boolean;
  /** The current recipient of a direct project chat.
   * Absent on a historical topic, a free chat or a task. */
  directAgentId?: string;
  /** Original project contact when a different agent has taken over this chat. */
  projectEntryAgentId?: string;
  /**
   * This chat keeps a context of its own: what its agent learns
   * here is not shared with the project's other chats.
   */
  ownContext?: boolean;
  /** Default recipient, including workers in their own chat. */
  leaderId?: string | null;
  /** The recipient is working in another chat of this project just now: a message that names nobody is refused until it is free. */
  busy?: BusyView | null;
  participants: MemberView[];
  lastSeq: number;
  readSeq: number;
  /** Rows past `readSeq` that the user did not write. */
  unread: number;
  /** The newest row's text, trimmed to a line. */
  preview: string;
  lastMessageAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** The conversation's own facts (the `info` section). */
export interface ConversationInfo {
  id: string;
  /** The project it belongs to: where its members' sessions start. */
  projectId: string;
  /** Every project the group works in, as `ConversationSummary.projectIds` says. */
  projectIds?: string[];
  /** The directories of that project it works in, as `ConversationSummary.directoryIds` says. */
  directoryIds?: string[];
  kind: ConversationKind;
  name: string;
  nameSource?: ChatNameSource;
  goal: string;
  decided: string;
  archived: boolean;
  /** A member, or null for none (see `ConversationSummary.stewardId`). */
  stewardId: string | null;
  /** As `ConversationSummary` says of each. */
  type?: ConversationType;
  /** Present when this free chat runs inside a task's working directory. */
  workspaceTask?: ConversationWorkspaceTask;
  isMain?: boolean;
  /** The current recipient of a direct project chat.
   * Absent on a historical topic, a free chat or a task. */
  directAgentId?: string;
  /** Original project contact when a different agent has taken over this chat. */
  projectEntryAgentId?: string;
  ownContext?: boolean;
  leaderId?: string | null;
  /** What can be done here, as the host decides. Absent from an older host. */
  abilities?: ChatAbilities;
  readSeq: number;
  lastSeq: number;
  createdAt: number;
  updatedAt: number;
}

/** The free chat that is the global Leader's door: its agent coordinates across projects. */
export interface GlobalLeaderView {
  conversationId: string;
  agentId: string;
}

/**
 * What a row is. `task_draft` and `task_card` are the task board's (see `tasks.ts`): a draft an
 * agent proposes, and the same row once the user has confirmed it.
 */
export type MessageKind =
  | "message"
  | "mention"
  | "system"
  | "task_draft"
  | "task_card";

/**
 * Where a reply stands. A user's or a system row is written straight to `done`. A reply is
 * `queued` until its session is free, `working` while it runs, `waiting_for_input` while the
 * session asks the user something, `stopping` once a stop was heard, and ends `done`, `failed` or
 * `stopped`.
 */
export type MessageStatus =
  | "queued"
  | "working"
  | "waiting_for_input"
  | "done"
  | "failed"
  | "stopping"
  | "stopped";

/**
 * One tool call a reply made, kept on the reply's row when it ends (`data.activity`, oldest
 * first) so the page can draw the same cards after the run as during it. Everything is short:
 * `input` is the call's arguments with long values cut, `output` is the head of the result text,
 * and `details` is what the tool left for the page (`publish_artifact` names its artifact) and is
 * dropped when it is large. A call the run ended before the result of is `failed`.
 */
export interface ToolActivity {
  id: string;
  name: string;
  input?: unknown;
  output?: string;
  status: "completed" | "failed";
  details?: unknown;
}

/**
 * One step of a reply's process, in the order the run took it (`data.process`): what it thought,
 * what it said along the way, and which tool it called (`id` names an entry of `data.activity`).
 * The text at the end, after the last thought or call, is the reply's answer; the steps before it
 * are drawn in the process, so a finished reply reads in the order it was written. Long texts are
 * cut.
 */
export type ProcessStep =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool"; id: string }
  /** The run took words the user put into it (a steer): where in the process they arrived. */
  | { type: "steer" };

/** One row of a conversation's timeline. */
export interface MessageView {
  id: string;
  conversationId: string;
  /** Per conversation, dense, and the order the timeline is read in. A reply keeps the place it started in. */
  seq: number;
  kind: MessageKind;
  author: "user" | "agent" | "system" | "captain";
  /** The author when it is an agent (the agent may have been deleted since). */
  agentId: string | null;
  text: string;
  /** What the agent worked through on the way to `text`; empty when the model does not reason. */
  thinking: string;
  status: MessageStatus;
  /** Grows on every change to the row, so a client can tell newer from a second copy. */
  revision: number;
  /** The agents this row wakes. */
  mentions: string[];
  /** The user row this branch of the conversation descends from. */
  rootMessageId: string | null;
  /** For a reply, the row that woke it. */
  replyToId: string | null;
  /**
   * What the row carries beyond its text. A user row has `woke` (agents given a reply row) and
   * `joined` (agents whose turn it steered), `into` (the message or card row it was put into, see
   * `ConversationArgs["send"]["into"]`) and, when files came with it, `attachments`
   * (`AttachmentView[]`) and, when the sender folded pastes in it, `blocks` (the
   * `ConversationArgs["send"]["blocks"]` pairs it sent, verbatim); a system row has the `event`
   * it records (`steward` with `from`/`to`, `wake_budget`); a failed reply has the `code` it
   * failed with (`restart`, `run_failed`, `unavailable`, `gone`) and, like any reply that ran,
   * the `activity` of its tool calls (`ToolActivity[]`, absent when it made none) and the
   * `process` they were steps of (`ProcessStep[]`, absent from rows written before it); a
   * `task_draft` row has `TaskDraftData` and a `task_card` row has `TaskCardData`. A reply
   * the runtime has asked the person about (`waiting_for_input`) has `ask` (`ChatAsk`).
   * With `processDeferred`, the outline includes public assistant text. Fetch this
   * revision through `history` with `includeProcess` for thought and tool details.
   * On a `taskReport` row, `text` is the submitted report. A distinct final
   * answer follows the last step as trailing `process` text.
   * Completed replies may carry `forkSession` and the runtime's `forkAnchor`.
   * To branch, send the message id. Only the host resolves the stored anchor.
   */
  data: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/** The newest window of a timeline, oldest first. */
export interface TimelineSection {
  messages: MessageView[];
  /** Older rows exist; `conversations.history` pages back to them. */
  hasMore: boolean;
  /**
   * Messages written but not in the conversation yet: every lane that would have answered them was
   * busy when they were sent. The composer draws them above its box, and `recall` takes one back
   * out — it never became a message, so nothing is lost from the record.
   */
  held: MessageView[];
}

/* ------------------------------------------------------------------ sections */

/** `conversations.<id>`: registered for every conversation, from startup or from its creation. */
export interface ConversationSections {
  info: ConversationInfo;
  members: MemberView[];
  timeline: TimelineSection;
}

export type MemoryProvider = "mastra" | "everos";
export type MemorySource = "long_term" | "log_index";
export type MemoryReadProvider = MemoryProvider | "sqlite";
export interface MemoryLogIndexSettings {
  enabled: boolean;
  status: "idle" | "failed";
}
export interface MemorySettings {
  /** Changes when another client saves the configuration, including a replacement key. */
  revision?: number;
  /** Whether long-term semantic memory (Mastra or EverOS) is enabled. */
  enabled: boolean;
  /** Active long-term semantic memory backend (Mastra or EverOS). */
  provider: MemoryProvider;
  agentId: string | null;
  hasKey: boolean;
  pending: number;
  status: "idle" | "working" | "offline" | "failed";
  /**
   * Independent SQLite raw log index (`yuki.memory-log` host plugin).
   * Runs alongside Mastra or EverOS without mutual exclusion.
   * Absent on older hosts that still expose SQLite inside `provider`.
   */
  logIndex?: MemoryLogIndexSettings;
}
export interface MemorySearchHit {
  eventId: number;
  sessionId: string;
  scope: string;
  projectName?: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  sessionTitle: string;
  snippet: string;
}
export interface MemoryEventEvidence {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string | null;
  isError: boolean;
  redacted: boolean;
  hasFullText: boolean;
  text: string;
  totalLength: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}
export interface MemoryCacheEntry {
  id: string;
  scope: string;
  projectName?: string;
  key: string;
  value: string;
  sourceEventIds: number[];
  sourceDate?: string;
  hitCount: number;
  status: "active" | "superseded" | "invalidated";
  supersededBy: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}
/** The API key is write-only. An empty string removes it from the host. */
export interface MemoryChange {
  enabled?: boolean;
  provider?: MemoryProvider;
  agentId?: string | null;
  apiKey?: string;
  /** Independently enable or disable the SQLite raw log index (`yuki.memory-log`). */
  logIndexEnabled?: boolean;
}

/** What the `conversations` target shows beside its list. */
export interface ConversationListSections {
  leaderInstructions?: string;
  memory?: MemorySettings;
  list: ConversationSummary[];
  archiveCounts: { chat: number; group: number };
  archiveSettings?: ChatArchiveSettings;
  /** Opt in to a separate, restricted model turn for the next user message. */
  replySuggestions?: boolean;
  settings: ChatNamingSettings;
  /** The free chat that is the global Leader's door, or none. Absent from an older host. */
  globalLeader?: GlobalLeaderView | null;
  /** Every agent at work in a chat of a project. Absent from an older host. */
  occupied?: OccupancyView[];
}

/* ------------------------------------------------------------------ agents */

/** What this target has, from the catalog (`operations.ts`): the actions the host registers. */
const AGENT_ACTIONS = OPERATION_ACTIONS.agents;
type AgentAction = (typeof AGENT_ACTIONS)[number];

/** Machine runtimes in the order offered by the client. */
export const AGENT_RUNTIMES = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "antigravity",
  "grok",
  "qwen",
  "cursor",
  "vibe",
  "bottega",
  "codebuddy",
  "devin",
  "dsh",
  "factory",
  "kimi",
  "muse",
  "qoder",
] as const;
/** A standard runtime or an ACP agent the machine offers. */
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number] | `acp.${string}`;

const ACP_RUNTIME = /^acp\.[a-z0-9][a-z0-9-]*$/;

/** Whether a string names a runtime: a built-in one, or `acp.<slug>`. */
export function isAgentRuntime(value: string): value is AgentRuntime {
  return (
    (AGENT_RUNTIMES as readonly string[]).includes(value) ||
    ACP_RUNTIME.test(value)
  );
}

/** A model an external runtime can run, in its own names. */
export interface AgentRuntimeModel {
  /** What its `--model` takes; an agent stores it as `runtime:id`. */
  id: string;
  name: string;
  /** The one it runs when told none. */
  default: boolean;
  /**
   * Its reasoning-effort levels, in the runtime's spelling (`none` is its off switch); empty when
   * it has no effort setting for this model.
   */
  efforts: string[];
  /**
   * The runtime has an effort setting but could not say its levels this time (oar's
   * `effortUnavailableReason`): `efforts` is empty and means nothing. Older daemons never send it.
   */
  effortsUnknown?: boolean | undefined;
}

/** An external runtime, as a machine has it. */
export interface AgentRuntimeInfo {
  /** `claude`, `codex`, ... or `acp.<id>`. */
  id: AgentRuntime;
  label: string;
  /** Installed and signed in; installed and not signed in; not installed; or asking failed. */
  status: "available" | "unauthenticated" | "missing" | "error";
  version?: string;
  detail?: string;
  /**
   * Whether a session on it can be a Leader's, by what the runtime declares here: the same word
   * as `AgentView.canLead`. Absent on an older host, and on a row that cannot run.
   */
  canLead?: boolean;
  models: AgentRuntimeModel[];
}

/**
 * Who a runtime is signed in as and how much of its plan is used, as the runtime itself reports
 * it. Read only: asking never signs it in or out. A part is absent when the runtime has no way to
 * say it (OpenCode and Pi have neither).
 */
export interface AgentRuntimeAccount {
  actions?: RuntimeAction[];
  lines?: { line: string; description: string }[];

  /** From the runtime's own status query, which may refresh its stored sign-in. */
  auth?:
    | {
        kind: "logged_in";
        email?: string;
        /** `max`, `pro`, ... */
        plan?: string;
        /** How it is signed in, in the runtime's words (`claude.ai`, `chatgpt`, `apiKey`, ...). */
        method?: string;
      }
    | { kind: "logged_out"; detail?: string }
    /** The query failed or could not tell. */
    | { kind: "unknown"; detail?: string };
  usage?:
    | {
        kind: "available";
        plan?: string;
        email?: string;
        rateLimited: boolean;
        resetsAvailable?: number;
        credits?: { available: boolean; unlimited?: boolean; balance?: string };
        windows: {
          label: string;
          /** From 0 to 1. */
          usedRatio: number;
          /** ISO 8601, when the runtime says. */
          resetsAt?: string;
        }[];
      }
    /** Signed out, or its sign-in cannot read usage: `reason` is the runtime's code. */
    | { kind: "reauth_required"; reason?: string }
    | { kind: "unsupported"; reason?: string }
    /** Asking failed. */
    | { kind: "error"; detail: string };
}

export type RuntimeAction =
  | "plan"
  | "install"
  | "check"
  | "upgrade"
  | "login"
  | "logout"
  | "providers";
export interface RuntimeAdminRequest {
  action: RuntimeAction | "account" | "poll" | "answer" | "cancel";
  line?: string;
  provider?: string;
  method?: "api_key" | "oauth";
  ticket?: string;
  promptId?: string;
  answer?: string;
  confirmed?: boolean;
}
export interface RuntimeProvider {
  id: string;
  name: string;
  configured?: boolean;
  methods: ("api_key" | "oauth")[];
  canLogout: boolean;
}
export interface RuntimeAdminPrompt {
  id: string;
  kind: "secret" | "manual_code" | "select" | "text";
  message: string;
  options?: { id: string; label: string }[];
}
export type RuntimeAdminResult =
  | { kind: "account"; account: AgentRuntimeAccount }
  | { kind: "plan"; steps: string[]; source: string; line?: string }
  | { kind: "update"; installed: string; latest: string; available: boolean }
  | { kind: "providers"; providers: RuntimeProvider[] }
  | {
      kind: "pending";
      ticket: string;
      url?: string;
      instructions?: string;
      code?: string;
      prompt?: RuntimeAdminPrompt;
    }
  | { kind: "done"; status: string }
  | { kind: "failed"; reason: string };
export interface RuntimeAdminArgs {
  runtime: string;
  machineId?: string;
  profileId?: string;
  request: RuntimeAdminRequest;
}
export interface AgentFields {
  name: string;
  instructions?: string;
  persona?: string;
  /** What answers for the agent. */
  runtime?: AgentRuntime;
  /** `runtime:modelId`, or null to use the default. */
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  /** The machine to run on. Null selects the primary. */
  machineId?: string | null;
  /** Isolated account profile id on `machineId`; null uses the machine's native default directory. */
  profileId?: string | null;
  /** The plugins it has enabled. Adding one that cannot be enabled is refused. */
  plugins?: string[];
}

/**
 * Refusals of the third phase, for what is asked of a machine other than this computer
 * (`problem.code`; `params` names what):
 *
 * - `agent_other_machine` (`{ agentId, machineId }`): the agent runs on another machine than the
 *   project does. `machineId` is the machine the agent runs on, and `agentId` the agent; the
 *   project's machine is the page's to know, as the page names the project. A task works in a
 *   worktree of its project, on the project's machine, so whoever is to work in a project is to
 *   run there.
 * - `project_other_machine` (`{ projectId, machineId }`): the project is on another machine than
 *   the group's first project. `machineId` is the machine that project is on. A group's projects
 *   are all on one machine, since one of its members' sessions has one directory to start in and a
 *   task of the group makes one worktree per project on that machine.
 * - `machine_offline` (`{ machineId }`): an SSH host was asked something of (making an agent
 *   there, what it has installed, a message, a task) and it is not connected, or the remote
 *   program is not running on it.
 * - `machine_fixed` (`{ agentId, machineId }`): an agent's machine was to be changed. It is not:
 *   its directory, its chats and its sessions are on the machine it was made on. Another agent is
 *   made on the other machine instead.
 * - `unknown_runtime` (`{ runtime, machineId? }`): the runtime is not one the machine has, as
 *   the machine's own inventory says (`machineId` absent when it is this computer's). On an SSH
 *   host what may be named is what that machine has, which is not only what a client knows the
 *   names of (`AgentRuntime`): a page leaves out what it cannot draw.
 * - `unknown_session` (`{ sessionId }`): `sshHosts.stopSession` names a session the machine
 *   does not have.
 *
 * A page keeps these from being sent as far as it can: it offers the agents of the project's
 * machine alone, and offers no SSH host that is not up. The host refuses them all the same.
 */

/** Valid requests from a client. The server still validates untrusted JSON at runtime. */
export interface AgentArgs {
  library: import("./operations").LibraryRequest;
  resolveRuntime: Pick<
    AgentFields,
    "machineId" | "model" | "thinkingLevel" | "profileId"
  > & {
    runtime: AgentRuntime;
  };
  setDefault: { agentId: string | null };
  /**
   * Makes the agent, its workspace directory and its home project, on `machineId`'s machine.
   * Refused with `machine_offline` for an SSH host that is not up, and `unknown_runtime` for an unavailable runtime.
   */
  create: AgentFields;
  /** `avatarSeed` draws its avatar from that seed and puts it at the front of `avatarSeeds`. */
  update: { agentId: string; avatarSeed?: string } & Partial<AgentFields>;
  /** Clears it as steward, archives the chats it was alone in, and leaves its directory on disk. */
  delete: { agentId: string };
  /**
   * The external runtimes a machine has, with their models: the primary's, or `machineId`'s (which
   * has to be online to be asked). `fresh` asks the runtimes again. `runtime` asks only that
   * one, so a page can show its models while another runtime is still listing. `ids` names
   * what the machine can draw and does not list models. An SSH host is asked through the
   * remote program there (each CLI's own `--version` runs on that computer, not on this one):
   * `machine_offline` when it is not up.
   */
  runtimes: {
    fresh?: boolean;
    machineId?: string | null;
    runtime?: string;
    ids?: boolean;
  };
  /** A built-in runtime's sign-in and plan usage on the primary or `machineId` (online). */
  runtimeAccount: { runtime: string; machineId?: string; profileId?: string };
  runtimeAdmin: RuntimeAdminArgs;
}
export interface AgentResults {
  library: import("./operations").LibraryReply;
  resolveRuntime: { agent: AgentView };
  setDefault: { agentId: string | null };
  create: { agent: AgentView };
  update: {
    agent: AgentView;
    /**
     * The level the agent had, cleared to the model's default because the model it moved to does
     * not take it. Absent when nothing was cleared.
     */
    thinkingCleared?: ThinkingLevel | undefined;
  };
  delete: { agentId: string };
  /**
   * `runtimes` is what was asked for: every runtime, or the one named by `runtime`.
   * `ids` is set only for an `ids` ask: the names, with `runtimes` empty.
   */
  runtimes: { runtimes: AgentRuntimeInfo[]; ids?: string[] };
  runtimeAccount: { account: AgentRuntimeAccount };
  runtimeAdmin: RuntimeAdminResult;
}
export type AgentCall = {
  [A in AgentAction]: Omit<CallFrame, "target" | "action" | "args"> & {
    target: "agents";
    action: A;
    args: AgentArgs[A];
  };
}[AgentAction];

/* ------------------------------------------------------------------ machines */

export interface MachineRemovePreview {
  machine: { id: string; name: string };
  agents: { id: string; name: string; runtime: AgentRuntime }[];
  projects: { id: string; name: string; path: string }[];
  conversations: {
    id: string;
    name: string;
    projectId: string;
    archived: boolean;
  }[];
  activeRuns: number;
  activeReplies: number;
}

interface MachineRemoveResult {
  machineId: string;
  removedAgents: string[];
  removedProjects: string[];
  removedConversations: string[];
}

/** A node of the tailnet, as `machines.discover` shows it. */
interface TailnetPeerView {
  /** Tailscale's stable node id. */
  node: string;
  name: string;
  /** The MagicDNS name, when MagicDNS is on: what `install` is best given. */
  dnsName: string;
  os: string;
  online: boolean;
  /** Whose it is; null for a tagged node. */
  login: string | null;
  /** The user's own node: one that would be let in without approval. */
  own: boolean;
  /** The machine it already is here, when it is one. */
  machineId: string | null;
}
export interface MachineResults {
  rename: { machine: MachineView };
  enroll: { code: string; expiresAt: number; url: string; command: string };
  approve: { machine: MachineView };
  removePreview: MachineRemovePreview;
  remove: MachineRemoveResult;
  upgrade: { machine: MachineView };
  /** `available` is false without Tailscale on this host (`reason` says what is missing). */
  discover: {
    available: boolean;
    reason?: string;
    self?: { name: string; dnsName: string; login: string | null };
    peers: TailnetPeerView[];
  };
  install: { installId: string };
  /** The host's tailnet address (`http://<MagicDNS name>:<port>`), when it listens there. */
  addresses: { tailnet: string | null };
}

/* ---------------------------------------------------------------- sshHosts */

/** Why a connection to an SSH host failed, as the host sorted what `ssh` said. */
export type SshFailureKind =
  | "host-key"
  | "auth"
  | "refused"
  | "host-name"
  | "unreachable"
  | "timeout"
  | "other";

/** A failure in words a page shows: a sentence, and what to do about it. */
export interface SshFailure {
  kind: SshFailureKind;
  /** One English sentence, within the client's rule for what it shows (`problemText`). */
  text: string;
  /** The next step, in a sentence. */
  next: string;
}

/** The last time the host was asked to connect. */
interface SshHostTest {
  at: number;
  ok: boolean;
  failure: SshFailure | null;
}

/**
 * How the host's standing connection to an SSH host is (after orca's `SshConnectionStatus`).
 * `connecting` is signing in and bringing it up, `deploying` is putting Yuki's remote program
 * on the computer first; `connected` is up and kept up. `reconnecting` is trying again after it
 * dropped, `reconnection-failed` is having given up trying, and the user's `connect` starts
 * again. `auth-failed` is a sign-in that was refused: nothing is retried until the user asks.
 */
export type SshConnectionStatus =
  | "disconnected"
  | "connecting"
  | "deploying"
  | "connected"
  | "reconnecting"
  | "auth-failed"
  | "reconnection-failed"
  | "error";

/** What is being done to bring a connection up, each in its turn. */
export type SshConnectionStage =
  /** Asking the computer what it has: its system, a Node to run the program, room for it. */
  | "probing"
  /** Putting Yuki's remote program there. */
  | "uploading"
  /** Putting this host's version there in place of another. */
  | "updating"
  /** Starting it. */
  | "starting"
  /** Joining it. */
  | "connecting";

/** What the program on the computer said of itself and of the computer, once connected. */
export interface SshRemoteInfo {
  /** The content hash of the program running there, as the host names its own. */
  version: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  /** `glibc`, `musl` or `darwin`; null when it did not say. */
  libc: string | null;
}

/**
 * How Yuki's remote program stands on an SSH host, once the connection is up (the third
 * phase; a host that puts a program there sends it, and a host that does not sends nothing).
 */
export interface SshProgram {
  /**
   * `running`: the program answers there. `failed`: it could not be put there or started, while
   * the ssh connection itself is up: the machine's folders can be walked, and nothing is run on
   * it. `update-pending`: a program of an older build is kept for the work under way there, or
   * for what a session said that no host has read yet, and is replaced by this host's at the next
   * connection once there is none.
   */
  status: "running" | "failed" | "update-pending";
  /** Why it failed, as a page shows a failure's; null otherwise. */
  failure: SshFailure | null;
}

/** A session the remote program has on an SSH host: an agent's CLI running there. */
export interface SshRemoteSession {
  sessionId: string;
  /** The host's record of it when it is one the host opened; null for one it does not know. */
  hostId: string | null;
  /** The runtime that runs it, as `agents.runtimes` names it. */
  runtimeId: string;
  /** The directory it works in, as that machine writes it. */
  cwd: string;
  /** Still running there. */
  live: boolean;
  startedAt: number;
  /**
   * Whose it is and what it is for, as the host's record of it says where it is one the host
   * opened (`hostId`): the agent, and the task or the conversation it works in (one of the two).
   * Absent from a session the host does not know, and from a host that predates them.
   */
  agentId?: string | undefined;
  taskId?: string | null | undefined;
  conversationId?: string | null | undefined;
}

/** Where the host's connection to an SSH host stands. */
export interface SshConnection {
  status: SshConnectionStatus;
  /** What is being done, while the status is `connecting` or `deploying`; else null. */
  stage: SshConnectionStage | null;
  /** Why it is not up: the last attempt's failure, as a test's is told. Null when none failed. */
  failure: SshFailure | null;
  remote: SshRemoteInfo | null;
  /**
   * How the remote program stands there, once the status is `connected`; absent before, and on a
   * host that puts no program anywhere. `remote` is what the program said of itself.
   */
  program?: SshProgram;
  /** The reconnects tried in a row since it dropped, given up at the host's limit. */
  attempts: number;
  /** When the status last changed. */
  at: number;
}

/**
 * A word ssh is waiting for, asked of the user while a connection is being made (after orca's
 * passphrase dialog). One is asked at a time; it is asked through `sshHosts.submit`, and is
 * declined when nobody answers by `expiresAt`.
 */
export interface SshCredentialPrompt {
  id: string;
  hostId: string;
  /** A key's passphrase, the account's password, or a question the server asked. */
  kind: "passphrase" | "password" | "verification";
  /** What it is for: the key's path, `user@host`, or the server's question as it put it. */
  detail: string;
  expiresAt: number;
}

/**
 * An SSH host. It is a machine too (`machineId`: projects and places name it), of the kind
 * `ssh`. Nothing here is a secret: the identity file is named by its path, and a key's words and
 * passphrases are the ssh agent's to have.
 */
export interface SshHostView {
  id: string;
  /** The machine this host is, as `places` and `projects` name it. */
  machineId: string;
  /** What the list calls it: the name given, else `user@host`, else the host. */
  name: string;
  /** What `ssh` is given: a host name, or an alias of the user's `~/.ssh/config`. */
  host: string;
  port: number;
  /** Empty: what ssh finds by itself (the config's, else the local user's name). */
  username: string;
  /** Empty: the ssh agent and ssh's own default identities. */
  identityFile: string;
  proxyCommand: string;
  jumpHost: string;
  /**
   * The alias of `~/.ssh/config` this host is, when `host` is one. A host that came from the
   * config and was not changed since is dialed by that alias alone, so everything the config
   * says of it applies.
   */
  configHost: string | null;
  source: "manual" | "ssh-config";
  /** The home directory and the system the host said it had, once a connection was made. */
  home: string | null;
  os: string | null;
  lastTest: SshHostTest | null;
  /**
   * The host's standing connection, on a host that keeps one. Absent from one that reaches its
   * hosts for a command at a time: there is nothing to connect or to show.
   */
  connection?: SshConnection;
  /** Latest low-frequency CPU / memory / disk snapshot while connected with a supporting daemon. */
  resources?: MachineResourcesView | null;
  createdAt: number;
  updatedAt: number;
}

/** An alias of `~/.ssh/config`, as the host's own reading of the file says of it. */
export interface SshConfigHostView {
  alias: string;
  hostname: string;
  port: number;
  username: string;
  identityFile?: string;
  proxyCommand?: string;
  jumpHost?: string;
  /** A host is added for this alias already. */
  alreadyAdded: boolean;
  /** This alias stood for a host removed by the user: still pickable to re-fill, skipped by sync. */
  previouslyRemoved?: boolean;
}

/** An alias as `ssh -G` resolves it: everything effective, Includes and `Match` included. */
export interface SshConfigHostResolved {
  alias: string;
  hostname: string;
  port: number;
  username: string;
  /** Every identity file `ssh` names, the ones that are not there included. */
  identityFiles: string[];
  /** Empty is none (`ssh -G` says `none`). */
  proxyCommand: string;
  jumpHost: string;
}

export interface SshHostResults {
  add: { host: SshHostView; existed: boolean };
  update: { host: SshHostView };
  remove: {
    hostId: string;
    machineId: string;
    /** The projects that left the lists with it. */
    projects: number;
  };
  connect: { host: SshHostView };
  disconnect: { host: SshHostView };
  submit: Record<string, never>;
  /** `log` is the last of what the host kept, the oldest line first; empty when it kept none. */
  details: { host: SshHostView; log: string };
  sessions: { sessions: SshRemoteSession[] };
  stopSession: Record<string, never>;
  test: { host: SshHostView };
  configHosts: {
    hosts: SshConfigHostView[];
    /** The config that was read; null when there is none. */
    configPath: string | null;
  };
  resolveConfigHost: SshConfigHostResolved;
  importConfig: { hosts: SshHostView[]; added: number; existed: number };
}

/* ------------------------------------------------------------------ upgrade */

/**
 * Where a running upgrade is, in order. The checkout is what is updated: the host runs from it,
 * and so do the web client and the remote program it serves. Until `stopping` the host goes on
 * serving.
 */
export const UPGRADE_PHASES = [
  /** For work going on this machine that the restart would end (skipped with `force`). */
  "waiting",
  /** `git fetch`, then the branch is fast-forwarded to its upstream. */
  "fetching",
  "installing",
  /** The web client and the remote program, built into directories beside the old ones. */
  "building",
  "stopping",
  "backing-up",
  "restarting",
  "verifying",
  "rolling-back",
] as const;
export type UpgradePhase = (typeof UPGRADE_PHASES)[number];

/**
 * How it ended: `failed` before the host was stopped (the checkout is where it was, or put
 * back), `rolled-back` on the old commit with its database, `broken` when going back failed too
 * and the host needs a person, `cancelled` before the stop, `lost` when the process doing it
 * died.
 */
export const UPGRADE_STATES = [
  "running",
  "done",
  "failed",
  "rolled-back",
  "broken",
  "cancelled",
  "lost",
] as const;
export type UpgradeState = (typeof UPGRADE_STATES)[number];

const UPGRADE_BUSY_KINDS = ["task", "reply"] as const;
export type UpgradeBusyKind = (typeof UPGRADE_BUSY_KINDS)[number];

/**
 * One thing a restart would end on this machine: a task's run, or a reply being written. A task
 * has its number; `name` is its title, or the conversation's name. Work on SSH hosts goes on
 * there through a restart, so it is not listed.
 */
export interface UpgradeBusy {
  kind: UpgradeBusyKind;
  name: string;
  number?: number;
}

/**
 * An upgrade, as the process doing it reports it: on disk, so it outlasts the host. `from` and
 * `to` are commits.
 */
export interface UpgradeStatusView {
  id: string;
  state: UpgradeState;
  phase: UpgradePhase;
  /** Where the update failed before rolling back. Older supervisors omit it. */
  failedPhase?: UpgradePhase;
  from: string;
  /** Known once the branch's upstream is fetched. */
  to?: string;
  startedAt: number;
  finishedAt?: number;
  /** What it is waiting for, in the `waiting` phase. */
  busy?: UpgradeBusy[];
  error?: string;
  /** The last lines of what was done, the oldest first. */
  log: string[];
}

/**
 * Why this checkout cannot be updated from the page. `dev` (the host runs under `pnpm dev`,
 * which restarts it on every change) and `no-supervisor` (started without `pnpm start`) can
 * still be checked: nothing else stops the update but the restart there is the person's.
 * `status-unreadable` (the host's update status file is there and cannot be read, so whether an
 * update is already going on is not known) lasts only until that file is seen to.
 */
export type UpgradeBlock =
  | "no-git"
  | "detached"
  | "no-upstream"
  | "dirty"
  | "ahead"
  | "dev"
  | "no-supervisor"
  | "status-unreadable";

/**
 * How the remote program on an SSH host stands against the build the checkout has now. It follows
 * the host: the new build is put on the machine as the host connects to it again.
 */
export interface UpgradeRemoteView {
  machineId: string;
  /** What the list of SSH hosts calls it. */
  name: string;
  /**
   * `current`: the build of this checkout. `pending`: an older one is kept for the sessions it
   * has, and the new one is on the machine for the next connection. `older`: one of another
   * build runs, and it is not said whether the new one is there. `offline`: not connected, so
   * nothing is known.
   */
  state: "current" | "pending" | "older" | "offline";
}

/** One commit the update would bring. */
export interface UpgradeCommit {
  sha: string;
  subject: string;
  /** When it was made, as git writes it (ISO 8601). */
  at: string;
}

export interface UpgradeCheckView {
  /** The process's startup commit, as in /version. Older hosts omit it. */
  runningCommit?: string | null;
  /** This host understands upgrade.start's release pin. Older hosts ignore extra arguments. */
  releasePin?: boolean;
  /** The checkout on disk at check time, which may have moved since startup. */
  commit: string | null;
  branch: string | null;
  commitAt: string | null;
  /** The branch's upstream, as it is after the fetch: null when it could not be found out. */
  target: string | null;
  targetAt: string | null;
  behind: number;
  ahead: number;
  /** The commits behind, the oldest first, at most 30. */
  commits: UpgradeCommit[];
  available: boolean;
  blocked: UpgradeBlock | null;
  /** What a block or a failed check says, in the host's words. */
  reason: string | null;
  /** The files with changes not committed, when `blocked` is `dirty`. */
  dirty: string[];
  /** What a restart would end right now. */
  busy: UpgradeBusy[];
  /** The remote program on each SSH host, against the build this checkout has now. */
  remotes: UpgradeRemoteView[];
  /** Whether the host was started by its supervisor (`apps/host/supervisor.mjs`), which is what restarts it. */
  supervised: boolean;
  /**
   * The web client the host was given (`--web-dir`): the person's own, which an update leaves
   * alone for them to build again. Null when the client served is the checkout's own.
   */
  webDir: string | null;
  checkedAt: number;
  error: string | null;
}

export interface UpgradeArgs {
  status: Record<string, never>;
  check: Record<string, never>;
  /** `force` restarts over work that is going on this machine instead of waiting for it. */
  start: { force?: boolean; release?: string };
  cancel: Record<string, never>;
}

export interface UpgradeResults {
  status: { status: UpgradeStatusView | null };
  check: UpgradeCheckView;
  start: { id: string };
  cancel: { cancelled: boolean };
}

/* ------------------------------------------------------------------ relay */

export interface RelayStatusView {
  configured: boolean;
  url: string | null;
  /** True when the host is running its own built-in LAN relay server on demand. */
  managedLocal?: boolean;
  status: "disabled" | "connecting" | "connected" | "reconnecting" | "error";
  relayHostId: string;
  relayEpoch: number;
  activeClients: number;
  error: string | null;
}

export interface RelayDeviceView {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  connected: boolean;
}

export interface RelayPairingCodeView {
  uri: string;
  offer: import("@yuki/relay-contract").PairingOfferV2;
  expiresAt: number;
}

export interface RelayArgs {
  status: Record<string, never>;
  devices: Record<string, never>;
  configure: { url: string | null; joinSecret?: string };
  startLocal: Record<string, never>;
  createPairingCode: {
    mode?: import("@yuki/relay-contract").RelayRouteMode;
  };
  revokeDevice: { deviceId: string };
}

export interface RelayResults {
  status: RelayStatusView;
  devices: { devices: RelayDeviceView[] };
  configure: RelayStatusView;
  startLocal: RelayStatusView;
  createPairingCode: RelayPairingCodeView;
  revokeDevice: { revoked: boolean };
}

export interface AttachmentReadChunkArgs {
  attachmentId: string;
  offset?: number;
  length?: number;
}

export interface AttachmentReadChunkResult {
  id: string;
  name: string;
  contentType: string;
  size: number;
  offset: number;
  data: string;
  done: boolean;
}

/* ------------------------------------------------------------------ projects */

/** A repository found inside a directory, by where it is on the machine. */
export interface NestedRepository {
  path: string;
  /** The last of the path: what a list calls it. */
  name: string;
}

export interface NestedScan {
  /** The directory asked of is a repository itself: it is the project, and nothing below it was looked at. */
  itself: boolean;
  repositories: NestedRepository[];
  /** It stopped at its depth or at its count before it had seen everything. */
  truncated: boolean;
}

export interface ProjectArgs {
  /**
   * The machine defaults to the primary. The path is read by that machine's rules (`~`, drives,
   * backslashes: `places.resolve`) and must be an existing directory there. The project is at
   * the path as given: where a conversation runs is the directory it was given.
   */
  create: {
    path: string;
    machineId?: string;
    name?: string;
  };
  /**
   * A directory that is there, as "Add project" gives one (Yuki's own, after orca's
   * `repos:add`). Read by the machine's rules as `create` reads it, and it must be a directory
   * there; a directory in no git work tree is a project too. In a work tree, the work tree's root
   * is the project: a subdirectory and its root are one project, and so are the same directory
   * under another name (a link) and a linked worktree whose main checkout is a project already.
   * `name` names a new project only; one that is there already keeps its name, and comes back if
   * it was put away. Refused with `not_found` or `not_directory` when the path is not a directory.
   */
  add: {
    path: string;
    machineId?: string;
    name?: string;
    /** When true and the directory has a valid Git remote, create a cross-machine Git project bound here. */
    asGit?: boolean;
  };
  /**
   * A new project (Yuki's own, after orca's `repos:create`): a directory `name` under
   * `parent` (read by the machine's rules, and it must be a directory there), made a git
   * repository with one empty commit on it, since a worktree needs a HEAD, and then added as
   * `add` adds one. The name is one path segment: not empty, no slash, not `.` or `..`
   * (`name_required`, `name_invalid`). A target that is a project already is that project
   * (`existed`); one that is there and not an empty directory is refused (`not_directory`,
   * `target_not_empty`). With no git to run (`no_git`), or a git with no author configured
   * (`git_identity_missing`), nothing is left behind: only what the call made is taken away. The
   * host's words for each are in the error's message.
   */
  createFresh: {
    parent: string;
    name: string;
    machineId?: string;
  };
  /**
   * A new name, a description (what the user wrote for the agents; empty clears it), or putting
   * the project away and bringing it back. Putting one away takes it out of the lists and
   * nothing else: nothing is ever deleted from the disk, and its tasks and conversations stay.
   */
  update: {
    projectId: string;
    name?: string;
    description?: string;
    archived?: boolean;
    /** Whether the project's agents are told of task reports they have not seen. */
    shareReports?: boolean;
    /** Project-level Rust build acceleration mode: inherit host setting, enable, or disable. */
    rustAcceleration?: RustAccelerationMode;
  };
  /**
   * Soft-delete one or more archived projects: hides them from Yuki lists while keeping
   * historical tasks, conversations, sessions, and disk files intact. Refuses active
   * (unarchived) projects, agent home directories, and projects with work in flight.
   */
  delete: {
    projectId?: string;
    projectIds?: string[];
  };
  createEmpty: { name: string; machineId?: string };
  /**
   * A directory the project works in: one that is there (found as `add` finds one, the root of a
   * work tree standing in for a subdirectory), on the project's own machine
   * (`directory_other_machine`). A directory another project already works in is shared, not
   * copied: the same directory has one id, and both projects list it (`existed`). It is added
   * last, so the primary directory does not change; the project keeps the name it had.
   */
  addDirectory: {
    projectId: string;
    path: string;
    machineId?: string;
  };
  /**
   * Take a directory out of the project's list. Nothing on the disk is deleted, the directory
   * keeps its id, and another project that works in it keeps working in it. A directory a
   * conversation or a task of this project works in is refused (`directory_in_use`, with what
   * uses it). Taking away the primary
   * directory makes the next one the primary; taking away the last one leaves the project with
   * no directory (`path` is `""` until one is added), and it cannot start a conversation or a
   * task until it has one (`project_has_no_directory`).
   */
  removeDirectory: {
    projectId: string;
    directoryId: string;
  };
  /**
   * The project's directories in their new order, the first being the primary one. Every id is
   * to be one of the project's directories and every one of them is to be named
   * (`unknown_directory`, `directory_not_in_project`, `directories_incomplete`). Changing which
   * directory is primary moves nothing that exists: a conversation keeps the directory it
   * started in, and a task keeps the workspace it already has.
   */
  reorderDirectories: { projectId: string; directoryIds: string[] };
  /** Set the branch for one Git directory of a local project. Null restores automatic selection. */
  setDirectoryDefaultBranch: {
    projectId: string;
    directoryId: string;
    defaultBranch: string | null;
  };
  /**
   * Make one of the project's directories the primary one: it moves to the front of the order,
   * the rest keep theirs. Nothing that exists moves with it, as `reorderDirectories` says.
   */
  setPrimaryDirectory: { projectId: string; directoryId: string };
  /**
   * The project's files, relative to its directory, listed on the project's own machine. Shallow
   * files come first; `limit` (default 2000, at most 5000) caps the list. `directoryId` reads the
   * files of another directory of the project; absent is the primary one.
   */
  files: { projectId: string; directoryId?: string; limit?: number };
  /**
   * The git repositories inside a directory (Yuki's own, after orca's scan before an import):
   * looked for breadth-first, links not followed, and not inside a repository once one is found;
   * down to the third directory and up to the hundredth repository, `truncated` saying when it
   * stopped at either. `itself` says the directory is a repository: then it is the project, and
   * nothing below it is looked at. The directory has to be one (`not_found`, `not_directory`); on
   * an SSH host, that host has to be connected (`not_connected`).
   */
  scanNested: { path: string; machineId?: string };
  /** Create a cross-machine Git project without requiring a machine binding up front. */
  createGit: {
    name?: string;
    repos: {
      remoteUrl: string;
      defaultBranch?: string | null;
      name?: string;
    }[];
  };
  /** Add another repository to a Git project. */
  addRepo: {
    projectId: string;
    remoteUrl: string;
    defaultBranch?: string | null;
    name?: string;
  };
  /** Update a repository's name, default branch, or sanitized remote URL. */
  updateRepo: {
    projectId: string;
    repoId: string;
    name?: string;
    remoteUrl?: string;
    defaultBranch?: string | null;
  };
  /** Remove a repository from a Git project when no checkout or active task uses it. */
  removeRepo: {
    projectId: string;
    repoId: string;
  };
  /** Read-only query of remote branches for a Git project repository via an available machine. */
  listRemoteBranches: {
    projectId: string;
    repoId: string;
    machineId?: string;
  };
  /** Read-only discovery of existing checkouts matching a Git project's repositories on one machine. */
  discoverCheckouts: {
    projectId: string;
    machineId?: string;
  };
  /** Verify and bind an existing directory on a machine to a repository of a Git project. */
  bindCheckout: {
    projectId: string;
    repoId: string;
    machineId?: string;
    path: string;
    preferredRemoteUrl?: string | null;
  };
  /** Unbind a directory from a Git project on one machine (never deletes files). */
  unbindCheckout: {
    projectId: string;
    repoId: string;
    machineId?: string;
  };
  /** Configure per-machine default executor or Rust acceleration for a Git project. */
  setMachineConfig: {
    projectId: string;
    machineId?: string;
    defaultAgentId?: string | null;
    rustAcceleration?: RustAccelerationMode;
  };
  /** Convert an existing local Git project into a cross-machine Git project in place. */
  convertToGit: {
    projectId: string;
  };
}
export interface ProjectResults {
  /** `existed` when the machine already had a project at that path: that one is returned. */
  create: { project: ProjectView; existed: boolean };
  /** `existed` when the directory, its root or its checkout was a project already: that one is returned. */
  add: { project: ProjectView; existed: boolean };
  /** `existed` only when the target was a project already, before anything was made. */
  createFresh: { project: ProjectView; existed: boolean };
  update: { project: ProjectView };
  /** The project ids that were soft-deleted. */
  delete: { deleted: string[] };
  createEmpty: { project: ProjectView };
  /** `existed` when the project already worked in that directory: it lists it once. */
  addDirectory: {
    project: ProjectView;
    directory: ProjectDirectoryView;
    existed: boolean;
  };
  /** The project as it is after the directory left it. */
  removeDirectory: { project: ProjectView };
  reorderDirectories: { project: ProjectView };
  setDirectoryDefaultBranch: { project: ProjectView };
  setPrimaryDirectory: { project: ProjectView };
  /** `truncated` when more files exist than were returned. */
  files: { files: string[]; truncated: boolean };
  scanNested: NestedScan;
  createGit: { project: ProjectView };
  addRepo: { project: ProjectView; repo: ProjectRepoView };
  updateRepo: { project: ProjectView; repo: ProjectRepoView };
  removeRepo: { project: ProjectView };
  listRemoteBranches: RemoteBranchesResult;
  discoverCheckouts: {
    machineId: string;
    candidates: DiscoveredCheckoutView[];
  };
  bindCheckout: { project: ProjectView; checkout: ProjectCheckoutView };
  unbindCheckout: { project: ProjectView };
  setMachineConfig: { project: ProjectView };
  convertToGit: { project: ProjectView };
}

/* ------------------------------------------------------------------ conversations */

/** What this target has, from the catalog (`operations.ts`): the actions the host registers. */
const CONVERSATION_ACTIONS = OPERATION_ACTIONS.conversations;
type ConversationAction = (typeof CONVERSATION_ACTIONS)[number];

export interface ConversationArgs {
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
    artifactRefs?: import("./artifacts").MessageArtifactCitation[];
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
    location?: import("./runtime-inventory").SpeechLocation;
    id?: string;
    data?: string;
  };
  inventory: {
    agentId: string;
    projectId: string;
    kind: import("./runtime-inventory").InventoryKind;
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

/** A file attached to a message (`data.attachments` of the user's row lists them). */
export interface AttachmentView {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

/**
 * The attachments the host gives back as pictures, at `attachmentPicturePath`: the image formats
 * a browser draws as pictures and nothing that could run as a page (an SVG is a file like any other).
 */
const PICTURE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const PICTURE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
]);

/** Whether the host shows an attachment of this type back as a picture. */
export const isPictureType = (contentType: string | undefined): boolean =>
  PICTURE_TYPES.has((contentType ?? "").split(";")[0]!.trim().toLowerCase());

/** Whether a file extension (with or without leading dot) is one of the supported picture formats. */
export const isPictureExtension = (ext: string | undefined): boolean =>
  PICTURE_EXTENSIONS.has((ext ?? "").replace(/^\./, "").toLowerCase());

/** Whether a file name ends with a supported picture extension. */
export const isPictureFileName = (name: string): boolean => {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && isPictureExtension(name.slice(dot + 1));
};

/** Where the host serves an attached file's bytes (`GET`, behind the normal access): a picture
 * as itself, any other file as bytes to save. */
export const attachmentPicturePath = (id: string) =>
  `/attachments/${encodeURIComponent(id)}`;

/** A file at most this large, and a message at most this many files. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
/** The most file bytes one `attach` call carries. */
export const ATTACH_CHUNK_BYTES = 384 * 1024;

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
  commands: import("./runtime-inventory").SlashList;
  dictation: import("./runtime-inventory").DictationReply;
  inventory: import("./runtime-inventory").RuntimeList;
  stop: { stopped: MessageView[] };
  read: { conversation: ConversationSummary };
  history: HistoryResult;
  attach: { attachment: AttachmentView | null };
  unattach: { removed: boolean };
  attachment: { contentType: string; data: string };
}
export type ConversationCall = {
  [A in ConversationAction]: Omit<CallFrame, "target" | "action" | "args"> & {
    target: "conversations";
    action: A;
    args: ConversationArgs[A];
  };
}[ConversationAction];
