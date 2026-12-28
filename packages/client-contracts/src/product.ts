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
import type { AgentRuntime } from "./agent-runtime";
import type { ThinkingLevel } from "./data";

import type { MachineResourcesView } from "./resources";
import type { RustAccelerationMode } from "./rust-acceleration";
import type { MemorySettings } from "./memory-settings";

/** A service installation can replace its own binary. */
export type DaemonInstall = "service" | "binary" | "source";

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
  if (conversation === undefined || agentId === null || agentId === undefined) {
    return false;
  }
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

/** Host-wide display overrides for the global Leader. Empty values restore the default. */
export interface LeaderProfile {
  name: string;
  avatarSeed: string;
}

export const leaderNameLimit = 64;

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

/** What the `conversations` target shows beside its list. */
export interface ConversationListSections {
  leaderInstructions?: string;
  leaderProfile?: LeaderProfile | null;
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
