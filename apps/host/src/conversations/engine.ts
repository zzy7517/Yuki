/*
 * The engine: who a message wakes, and how a reply runs.
 *
 * A reply is a turn of the member's runtime session (`sessions`), told with a briefing of what it
 * has not seen (`briefing.ts`); what the turn said
 * is folded into rows on the way (`sessions/fold.ts`) and kept on the reply's row (`reply.ts`)
 * when it ends.
 *
 * - A lane per (conversation, agent): one reply of an agent in flight at a time in a
 *   conversation, the rest queued behind it in the order they came.
 * - A send joins the reply in flight by default (`steer`, ADR-0001); `queue` starts another behind
 *   it. When there is none to join (it ended under the message, the runtime takes no steer), the
 *   message gets a reply of its own, so the words are not lost.
 *
 * - Nothing is held back. A message whose every reader is busy is a message of the conversation at
 *   once, with its replies queued behind those in flight.
 * - Historical topics can wake another agent with `@Name` at the start of a line of a reply.
 *   Direct project chats only coordinate through explicit agent requests.
 *
 * And what a project is now (`scope.ts`, ADR-0004):
 *
 * - A project's chat is made with one agent and keeps it: naming that agent opens the same chat
 *   again (`openProjectChat`). The project's configured runtime is a default only — the recipient
 *   of a historical topic that names nobody, and the executor a new task of the project starts
 *   with — and changing it moves no chat and no history.
 * - What an agent learned in one chat of a project it knows in the others: one context,
 *   `(project, agent)`, with an instance of the runtime's session for each directory its turns
 *   started in (`Sessions.forTurn`). So an agent works in one chat of a project at a time: a
 *   message for it in another is refused (`agent_busy`) while it has a turn under way or
 *   accepted there, and is never queued behind that one in secret. A task's execution chat is
 *   apart from this, as its session is.
 * - What a turn does belongs to the chat of that turn: its tools, its directories, what it
 *   spends and what it posts. Nothing is read off a mutable "current chat".
 */
import { mentionedMembers } from "@yuki/client-contracts/composer-target";
import { routeMessage } from "@yuki/client-contracts/routing";
import type { ChatAbilities, OccupancyView } from "@yuki/client-contracts";
import type {
  InputImage,
  InputOrigin,
  UserQuestionAnswer,
} from "@botiverse/oar";
import {
  isPictureType,
  messageArtifactCitationsOf,
  type ChatAnswer,
  type ChatAsk,
  type InboxResponse,
  type InteractionView,
  type MessageArtifactCitation,
  type MessageStatus,
  type MessageView,
  type SendResult,
} from "@yuki/client-contracts";
import type { ProjectWorkspace } from "@yuki/reposcan";
import { basename } from "node:path";
import { fileSize, MAX_IMAGES, type Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import { AgentFiles } from "../agent-files";
import { Agents, type AgentSnapshot } from "../agents";
import { hasPendingRequestFrom } from "../collab";
import {
  agentOtherMachine,
  effectiveDirectoriesOf,
  machineCheckoutMissing,
  type DirectoryRecord,
  type ProjectRecord,
  type Projects,
} from "../projects";
import {
  Sessions,
  Unavailable,
  type HeldLanding,
  type Live,
  type SessionRecord,
} from "../sessions";
import {
  INTERRUPTED_TURN_CONTINUATION_EVENT,
  INTERRUPTED_TURN_CONTINUATION_TEXT,
  interruptedTurnContinuationId,
  isInterruptedTurnContinuationMessage,
  planChatInterruptedContinuation,
} from "../sessions/interrupted-turn-continuation";
import { offline } from "../ssh/runtimes";
import { explain } from "../sessions/failure";
import {
  HeldRecalls,
  QUEUED_EDIT_LEASE_MS,
  QueuedEditLocks,
  type QueuedEditLease,
  type ReleasedQueuedEdit,
} from "./recall";
import type {
  HeldTurn,
  RunOutcome,
  StoredTurnContextSources,
  TurnOptions,
} from "../sessions";
import { laneKey, messageOf, newId, type Store } from "../store";
import { Refusal } from "../wire";
import { briefing, type Briefing, filesOfRow } from "./briefing";
import type { SharedReports } from "../tasks/shared-reports";
import type { LeaderFactsDigest } from "../tasks/leader-facts-delta";
import {
  contextHandoff,
  messageHandoff,
  projectHandoff,
  SWITCH_HISTORY_ROWS,
} from "./handoff";
import { bareCompact, pluginSlash, runtimeSlash } from "./slash";
import { describeConversation, directRecipient, isSoloChat } from "./scope";
import type { ConversationDraft, ForkDraftSpec } from "./drafts";

import { ConversationQueue } from "./queue";
import {
  Running,
  type ConversationSchedule,
  type Execution,
} from "./execution";
import { replyOf } from "./reply";
import {
  type ConversationRecord,
  Conversations,
  IN_FLIGHT,
  type MessageRecord,
  RESTART_TEXT,
  Timeline,
  WAKE_BUDGET,
} from "./store";

/** A person typed this. Only a one-seat chat says so (`InputOrigin`). */
const USER_ORIGIN: InputOrigin = { kind: "user" };

/**
 * The most rows of a chat carried over as background to an instance new to it: the newest
 * user messages and final replies, so what was settled lately survives and the rest is asked for.
 */
const CARRY_ROWS = 24;

/** What an agent's mention may do, given how many its user message has started. */
type BudgetVerdict = "wake" | "wake_last" | "capped";

/**
 * Where an agent is held in a project, outside the chat asked about: what `agent_busy` says of it.
 */
export interface HeldElsewhere {
  /** The chat it is held in; null for a turn that speaks as no chat of the project. */
  conversationId: string | null;
  /** That chat's name. */
  name: string;
  /** A turn answering a request of another agent (`collab/`), which no reply row shows. */
  answering: boolean;
}

/** What an agent's work in a project shares across its chats: the key of its context. */
const contextKey = (projectId: string, agentId: string): string =>
  `context\u0000${projectId}\u0000${agentId}`;

/**
 * `spent` counts the mention being judged. The fifth still wakes, with a reminder alongside it;
 * after that a mention is only context, until the user speaks again and starts a new budget.
 */
export function judgeMention(spent: number): BudgetVerdict {
  if (spent > WAKE_BUDGET) return "capped";
  return spent === WAKE_BUDGET ? "wake_last" : "wake";
}

/**
 * The members a reply names: `@Name` at the start of one of its lines, in any case, the name whole
 * (so `@Al` is not `@Alice`). The agent itself is never woken by its own reply.
 */
export function namedIn(
  text: string,
  members: readonly { id: string; name: string }[],
  self: string,
): string[] {
  // A longer name first, so `@Alice Smith` is not read as `@Alice`.
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("@")) continue;
    const rest = trimmed.slice(1);
    const found = byLength.find(
      (member) =>
        member.id !== self && member.name !== "" && names(rest, member.name),
    );
    if (found !== undefined && !ids.includes(found.id)) ids.push(found.id);
  }
  return ids;
}

/** Whether a text begins with a name, in any case, ending at a word boundary (space, punctuation, the end). */
function names(text: string, name: string): boolean {
  if (!text.toLowerCase().startsWith(name.toLowerCase())) return false;
  const after = text.charAt(name.length);
  return after === "" || !/[\p{L}\p{N}_]/u.test(after);
}

interface SendInput {
  /** The chat this is said in. */
  conversationId?: string;
  expectedAgentId?: string | undefined;
  text: string;
  mentions?: readonly string[] | undefined;
  /**
   * How it meets a reply in flight: `steer` (the default, ADR-0001) joins it; `queue` waits and
   * gets a reply of its own.
   */
  mode?: "queue" | "steer" | undefined;
  clientId?: string | undefined;
  blocks?: readonly (readonly [number, number])[] | undefined;
  attachments?: readonly string[] | undefined;
  /** Optional `@artifact` citations attached via the composer menu. */
  artifactRefs?: readonly MessageArtifactCitation[] | undefined;
  /**
   * Set when a chat platform wrote this message. Kept on the row so the reply that answers it
   * can be sent back to that person (`channels/`).
   */
  channel?: import("../channels/mark").ChannelMark | undefined;
}

interface EngineDeps {
  /** Active host-intercepted plugin slash command names (lowercased, without `/`). */
  pluginSlashNames?: () => ReadonlySet<string>;
  memoryNote?: (
    conversationId: string,
    agentId: string,
    messageId?: string,
    options?: { fresh?: boolean },
  ) => Promise<string>;
  projectWorkspace(
    project: ProjectRecord,
    machineId?: string,
  ): Promise<ProjectWorkspace>;
  workspaceLocation?: (
    taskId: string,
    directoryId: string | undefined,
    agent: AgentSnapshot,
  ) => Promise<{ cwd: string; machineId: string }>;
  scheduleFor(
    conversation: ConversationRecord,
  ): ConversationSchedule | undefined;
  store: Store;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  /** The files a message carries: what it claims, and what its readers are told of them. */
  attachments: Attachments;
  /** Persistent artifacts store for expanding `@artifact` citations into turn briefings. */
  artifacts?: Artifacts | undefined;
  /** Push cited binary/image artifacts to an SSH remote machine's cache directory. */
  pushArtifactToRemote?:
    | ((
        machineId: string,
        cacheFilename: string,
        bytes: Buffer,
      ) => Promise<string | undefined>)
    | undefined;
  warn: (message: string) => void;
  /** What a runtime is called in a sentence (a failed reply names it), as the machine it runs on says of it. */
  label: (runtimeId: string, machineId?: string | null) => string;
  /** The machine an agent runs on, as a failed reply's sentence names it when it is not this one (`sessions/failure.ts`). */
  elsewhere?: ((machineId?: string | null) => string | null) | undefined;
  /** The conversations whose lists or timelines moved. */
  changed: (conversationIds: readonly string[]) => void;
  /** How long a closing host waits for the replies it stopped to end. */
  stopGraceMs?: number;
  now?: () => number;
  /**
   * The machines: this one, and how an SSH one stands. A message for a conversation on an SSH
   * host wakes agents there, so it is refused (`machine_offline`) while the host is not linked,
   * before it is written.
   */
  machines?:
    | {
        primaryId: string;
        online(machineId: string): boolean;
        standing?(machineId: string): "online" | "trying" | "down";
        daemonHosted?(machineId: string | null): boolean;
      }
    | undefined;
  /** A reply reached `done`: a channel sends it back to the person it answers. */
  onReply?:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  /** A reply started being written: a channel can show that, once. */
  onWorking?:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  /** A reply ended, however it ended: a channel can take a typing signal down. */
  onEnd?: ((reply: MessageRecord) => void) | undefined;
  /** The inbox moved: a direct chat is waiting on a runtime question, or no longer is. */
  onAsks?: (() => void) | undefined;
  /**
   * The user's row is written (`send`), before anything is said back to it: a chat of one is
   * named after the first thing said in it (`conversations/title.ts`). Never waited for.
   */
  onUserMessage?:
    | ((conversationId: string, messageId: string) => void)
    | undefined;
  /**
   * A conversation was made, with the first message that asked for it: it is a target of its own from now
   * on (`product.ts`). Never waited for.
   */
  onCreated?: ((conversationId: string) => void) | undefined;
  /** Told after the rows a host that stopped left are taken up (`recover`): what is kept elsewhere is taken up too (`collab/`). */
  onRecover?: (() => void) | undefined;
  /**
   * The global Leader's free chat, if one is bound (`ADR-0004`, `ADR-0005`): used to tell the
   * agent in that door that it coordinates across projects rather than editing repos directly.
   */
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  /** User-configured global Leader standing instructions (`leader.instructions`), injected statically via `appendSystemPrompt`. */
  leaderInstructions?: (() => string) | undefined;
  /**
   * The line a Leader is told at the top of each of its turns (`ADR-0004`, `tasks/standing.ts`):
   * counts of where the tasks of the projects it leads stand. Asked with the turn's own agent,
   * chat and project, and it says itself whether the agent is anybody's Leader there. Undefined
   * for a turn of nobody's Leader.
   */
  overview?:
    | ((who: {
        agentId: string;
        conversationId: string | null;
        projectId: string | null;
      }) => string | undefined)
    | undefined;
  /**
   * Bounded incremental task facts delta (`tasks/leader-facts-delta.ts`) injected at the start of
   * a Leader's user-triggered turn, with cursor advancement deferred until the runtime starts the
   * turn (`commit()`).
   */
  factsDelta?:
    | ((who: {
        agentId: string;
        conversationId: string;
        projectId: string | null;
        upToSeq: number;
      }) => LeaderFactsDigest | undefined)
    | undefined;
  /**
   * The recent task reports a project shares with its agents (`tasks/shared-reports.ts`): what a
   * turn of an agent of the project is told, as reference, in front of its words.
   */
  reports?: Pick<SharedReports, "for" | "told"> | undefined;
}

/** Whether a stopped reply produced no text, thinking, tool calls, or process steps. */
function isEmptyStoppedReply(row: MessageRecord): boolean {
  if (
    row.author !== "agent" ||
    row.kind !== "message" ||
    row.status !== "stopped"
  )
    return false;
  if (row.text.trim() !== "" || row.thinking.trim() !== "") return false;
  if (Array.isArray(row.data.activity) && row.data.activity.length > 0)
    return false;
  if (
    Array.isArray(row.data.process) &&
    row.data.process.some(
      (step) =>
        typeof step === "object" &&
        step !== null &&
        (step as { type?: unknown }).type !== "steer",
    )
  )
    return false;
  return true;
}

/** Statuses a reply has left for good. */
const ENDED: ReadonlySet<MessageStatus> = new Set([
  "done",
  "failed",
  "stopped",
]);

/** Standing role guidance given to the global Leader in its home door chat. */
const GLOBAL_LEADER_ROLE = [
  "You are the global Leader across projects. Never edit files, run commands, or read project repository files in this chat—even if your runtime exposes native file or shell tools, or the user asks you to do it here.",
  "While you are only discussing, explaining, or answering a question, call no task tools and no task appears. For code changes, bug fixes, tests, or investigation (including vague or unknown-cause bug reports), never inspect project repositories yourself: check list_projects and list_tasks first (and list_host_runtimes / list_agents when picking a host runtime or custom agent); follow up on matching open work with comment_task, otherwise dispatch a Worker (or read-only investigation task) via draft_task. Ask one short question only when the target project genuinely cannot be determined or the chosen project and executor have incompatible machines—never substitute either silently.",
  "Use request_agent with `project` to consult or delegate directly to an agent working in that project.",
  'Task information is layered (progressive disclosure): the summary header at the top of each turn gives counts only (task lists, run histories, timelines, and native session locations are not loaded). Answer simple count questions from the header alone. When asked what is going on or what needs the person, call list_tasks with view "open" and scope "leading" and read every page (pass the cursor each page ends with) before answering; highlight items waiting on the person first, then summarize the rest (an open task is not one waiting on the person). For one task\'s compact summary and run index, call get_task with detail "summary" (or detail "full" for description and timeline). Only call locate_task_session when asked where a specific task or run\'s native session is stored (metadata only, no transcript). Never guess file paths from a nativeId, and never treat unloaded data as non-existent (distinguish unloaded, not_found, forbidden, and unavailable).',
].join("\n\n");

/** Standing task-board guidance for ordinary project and free chats (non-global-Leader). */
const CHAT_DISPATCH_ROLE = [
  "While you are only discussing, explaining, or answering a question, call no task tools and no task appears. When the user asks to put work on the board for a Worker in an isolated session/worktree, check list_projects (when unbound or targeting another project), list_host_runtimes / list_agents, and list_tasks first; follow up on matching open work with comment_task, or propose a new task with draft_task. Ask one short question only when the target project or machine compatibility is unclear—never substitute either silently.",
  "Cross-agent requests belong to the global Leader; in this chat, answer with what you have and say what you could not check.",
].join("\n");

export class Engine {
  readonly #projectWorkspace: EngineDeps["projectWorkspace"];
  readonly #workspaceLocation: EngineDeps["workspaceLocation"];
  readonly #scheduleFor: EngineDeps["scheduleFor"];
  readonly #store: Store;
  readonly #conversations: Conversations;
  readonly queue: ConversationQueue;
  readonly #timeline: Timeline;
  readonly #agents: Agents;
  readonly #projects: Projects;
  readonly #sessions: Sessions;
  readonly #attachments: Attachments;
  readonly #artifacts: Artifacts | undefined;
  readonly #pushArtifactToRemote: EngineDeps["pushArtifactToRemote"];
  readonly #warn: (message: string) => void;
  readonly #label: (runtimeId: string, machineId?: string | null) => string;
  readonly #elsewhere: (machineId?: string | null) => string | null;
  readonly #changed: (conversationIds: readonly string[]) => void;
  readonly #stopGraceMs: number;
  readonly #machines:
    | {
        primaryId: string;
        online(machineId: string): boolean;
        standing?(machineId: string): "online" | "trying" | "down";
        daemonHosted?(machineId: string | null): boolean;
      }
    | undefined;
  /** Ordinary chat replies left running on a daemon-hosted machine when the host restarted. */
  readonly #awayChats = new Map<
    string,
    {
      conversationId: string;
      agentId: string;
      machineId: string;
      sessionId: string;
      ready: PromiseWithResolvers<
        { standing: "online" } | { standing: "down" } | { standing: "closing" }
      >;
    }
  >();
  /** Conversations currently resetting, rewinding, or switching sessions: concurrent sends wait. */
  readonly #clearing = new Map<string, Promise<void>>();
  /** Whether a member's files are on this host, and what its runtime makes of them (`agent-files.ts`). */
  readonly #files: AgentFiles;
  readonly #onReply:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  readonly #onWorking:
    | ((reply: MessageRecord, conversation: ConversationRecord) => void)
    | undefined;
  readonly #onEnd: ((reply: MessageRecord) => void) | undefined;
  /** Subscribers notified once a conversation lane finishes its active work and becomes idle. */
  readonly #onLaneSettled = new Set<
    (conversationId: string, agentId?: string) => void
  >();
  /** The lanes: what each (conversation, agent) still has to run, in order. */
  readonly #chains = new Map<string, Promise<void>>();
  /** What each (project, agent) context still has to run, across the project's chats. */
  readonly #contexts = new Map<string, Promise<void>>();
  /** The session of each turn that speaks for an agent outside any chat (`speakFor`), by what it answers. */
  readonly #speaking = new Map<string, string>();
  /**
   * The turns answering a request of another agent (`collab/`), by the context they answer in:
   * what it answers, and the chat it speaks as — null where it speaks as none. Such a turn writes
   * no reply row, so it is kept here: it holds the agent's place in the project exactly as a turn
   * under way in a chat does, from the moment the request is taken to the moment the turn ends.
   */
  readonly #answering = new Map<
    string,
    {
      request: string;
      projectId: string;
      agentId: string;
      conversationId: string | null;
    }
  >();
  /** The reply each lane has under way. */
  readonly #running = new Map<string, Running>();
  /** Native fork anchors carried from a committed fork draft to its first turn. */
  readonly #pendingForks = new Map<string, ForkDraftSpec>();
  readonly #onAsks: (() => void) | undefined;
  readonly #onUserMessage:
    | ((conversationId: string, messageId: string) => void)
    | undefined;
  readonly #onCreated: ((conversationId: string) => void) | undefined;
  readonly #onRecover: (() => void) | undefined;
  readonly #globalLeader: EngineDeps["globalLeader"];
  readonly #leaderInstructions: EngineDeps["leaderInstructions"];
  readonly #memoryNote: EngineDeps["memoryNote"];
  readonly #overview: EngineDeps["overview"];
  readonly #factsDelta: EngineDeps["factsDelta"];
  readonly #reports: EngineDeps["reports"];
  readonly #pluginSlashNames: EngineDeps["pluginSlashNames"];
  readonly #answeringAsks = new Set<string>();
  /** A direct chat's runtime question, by the reply that was running when it was asked. */
  readonly #asks = new Map<
    string,
    { view: InteractionView; ask: ChatAsk; createdAt: number }
  >();
  readonly #now: () => number;
  readonly #editLocks: QueuedEditLocks;
  readonly #nativeHeldReplies = new Set<string>();
  readonly #startingReplies = new Set<string>();
  readonly #lockingEdits = new Set<string>();
  #closing = false;

  constructor(deps: EngineDeps) {
    this.#now = deps.now ?? Date.now;
    this.#editLocks = new QueuedEditLocks({
      now: this.#now,
      leaseMs: QUEUED_EDIT_LEASE_MS,
    });
    this.#projectWorkspace = deps.projectWorkspace;
    this.#workspaceLocation = deps.workspaceLocation;
    this.#scheduleFor = deps.scheduleFor;
    this.#store = deps.store;
    this.queue = new ConversationQueue(deps.store);
    this.#conversations = new Conversations(deps.store, deps);
    this.#timeline = new Timeline(deps.store, deps);
    this.#agents = deps.agents;
    this.#projects = deps.projects;
    this.#sessions = deps.sessions;
    this.#attachments = deps.attachments;
    this.#artifacts = deps.artifacts;
    this.#pushArtifactToRemote = deps.pushArtifactToRemote;
    this.#warn = deps.warn;
    this.#label = deps.label;
    this.#elsewhere = deps.elsewhere ?? (() => null);
    this.#changed = deps.changed;
    this.#stopGraceMs = deps.stopGraceMs ?? 8_000;
    this.#machines = deps.machines;
    this.#files = new AgentFiles({
      primary: () => deps.machines?.primaryId,
      takesImages: (runtimeId, machineId, sessionId) =>
        deps.sessions.takesImages(runtimeId, machineId, sessionId),
    });
    this.#onReply = deps.onReply;
    this.#onWorking = deps.onWorking;
    this.#onEnd = deps.onEnd;
    this.#onAsks = deps.onAsks;
    this.#onUserMessage = deps.onUserMessage;
    this.#onCreated = deps.onCreated;
    this.#onRecover = deps.onRecover;
    this.#globalLeader = deps.globalLeader;
    this.#leaderInstructions = deps.leaderInstructions;
    this.#memoryNote = deps.memoryNote;
    this.#overview = deps.overview;
    this.#factsDelta = deps.factsDelta;
    this.#reports = deps.reports;
    this.#pluginSlashNames = deps.pluginSlashNames;
  }

  attachmentOwner(conversation: ConversationRecord) {
    return (
      this.#scheduleFor(conversation)?.owner ?? {
        kind: "conversation" as const,
        id: conversation.id,
      }
    );
  }

  #scheduleOf(row: MessageRecord) {
    const conversation = this.#conversations.get(row.conversationId);
    return conversation && this.#scheduleFor(conversation);
  }

  get conversations(): Conversations {
    return this.#conversations;
  }

  async memoryNote(
    conversationId: string,
    agentId: string,
    messageId?: string,
    options?: { fresh?: boolean },
  ) {
    try {
      return (
        (await this.#memoryNote?.(
          conversationId,
          agentId,
          messageId,
          options,
        )) ?? ""
      );
    } catch {
      return "";
    }
  }

  get timeline(): Timeline {
    return this.#timeline;
  }

  /** Publish once the transaction creating (or restoring) the chat has committed. */
  publishConversation(conversationId: string): void {
    this.#onCreated?.(conversationId);
  }

  /* ---------------------------------------------------------------- send */

  /**
   * A conversation in a project on an SSH host wakes agents there: while the host is not linked,
   * nothing can be asked of it, and the message is not written (`machine_offline`). Asked before
   * anything is written or changed on the conversation, its two ways of waking agents being a
   * message and a rewind.
   */
  #wakeThere(conversation: ConversationRecord): void {
    const machines = this.#machines;
    if (machines === undefined) return;
    const project = this.#projects.get(conversation.projectId);
    if (project === undefined) return;
    const recipient =
      conversation.directAgentId && conversation.main
        ? directRecipient(conversation)
        : null;
    const target = recipient ? this.#agents.get(recipient) : undefined;
    const machineId = target
      ? (target.machineId ?? machines.primaryId)
      : (project.machineId ?? machines.primaryId);
    if (machineId !== machines.primaryId && !machines.online(machineId))
      throw offline(machineId);
  }

  /** The agents a project's chats may name: those that run on the project's machine, as `#addressableIn` allows. */
  #whoWorksIn(project: ProjectRecord): { id: string; name: string }[] {
    const machines = this.#machines;
    return this.#agents
      .list()
      .filter((one) => {
        if (machines === undefined) return true;
        const m = one.machineId ?? machines.primaryId;
        if (project.mode === "git") {
          return project.checkouts.some((c) => c.machineId === m);
        }
        return m === project.machineId;
      })
      .map((one) => ({ id: one.id, name: one.name }));
  }

  /**
   * Whether an agent can be written to in a project's chat: it is there (`unknown_mention`) and
   * it runs on the project's machine (`agent_other_machine`), which, on an SSH host, is linked
   * (`machine_offline`) — a machine that is away is for a moment, a binding that is wrong is
   * for someone to fix. Nothing here adds anyone to the chat.
   */
  #addressableIn(project: ProjectRecord, agentId: string): void {
    const agent = this.#agents.get(agentId);
    if (agent === undefined)
      throw new Refusal("unknown_mention", `no agent is ${agentId}`, {
        agentId,
      });
    const machines = this.#machines;
    if (machines === undefined) return;
    const machineId = agent.machineId ?? machines.primaryId;
    if (project.mode === "git") {
      if (machineId !== machines.primaryId && !machines.online(machineId))
        throw offline(machineId);
      return;
    }
    if (machineId !== project.machineId)
      throw agentOtherMachine(agent, project.machineId);
    if (
      project.machineId !== machines.primaryId &&
      !machines.online(project.machineId)
    )
      throw offline(project.machineId);
  }

  /**
   * A direct chat has exactly one recipient. Historical topics address agents by id.
   * Any invalid recipient refuses the message.
   */
  #routeInProject(
    conversation: ConversationRecord,
    project: ProjectRecord,
    mentions: readonly string[] | undefined,
  ): { targets: string[]; named: string[] } {
    const named = [...new Set(mentions ?? [])].filter((id) => id !== "");
    if (conversation.directAgentId !== undefined) {
      const target = directRecipient(conversation);
      if (!target || this.#agents.get(target) === undefined)
        throw new Refusal(
          "unknown_agent",
          "This chat’s agent is gone.",
          ...(target ? [{ id: target }] : []),
        );
      const other = named.find((id) => id !== target);
      if (other)
        throw new Refusal(
          "not_addressable_here",
          "This conversation has one recipient.",
          { agentId: other },
        );
      // Historical main chats of the Leader version could target the home Leader across machines;
      // no other direct recipient can cross a machine boundary.
      if (!conversation.main || this.#globalLeader?.()?.agentId !== target)
        this.#addressableIn(project, target);
      return { targets: [target], named };
    }
    if (named.length > 0) {
      for (const id of named) this.#addressableIn(project, id);
      return { targets: named, named };
    }
    if (
      conversation.ownContext &&
      conversation.stewardId !== null &&
      this.#agents.get(conversation.stewardId) !== undefined
    ) {
      this.#addressableIn(project, conversation.stewardId);
      return { targets: [conversation.stewardId], named: [] };
    }
    throw new Refusal(
      "leader_required",
      `${project.name} has no bound agent in this topic: name one with @ to write here.`,
      { projectId: project.id },
    );
  }

  /**
   * Cross-chat shared context and `busyElsewhere` blocking between project chats are abolished:
   * each chat holds its own session and never blocks another chat in the same project.
   */
  busyElsewhere(
    _projectId: string,
    _agentId: string,
    _exceptConversationId: string,
  ): HeldElsewhere | undefined {
    return undefined;
  }

  /**
   * Every agent at work in a shared project context. Cross-chat occupancy locks are abolished,
   * so this stays empty.
   */
  occupancies(): OccupancyView[] {
    return [];
  }

  /**
   * Whether an agent is currently answering another collaboration request for a project (`#answering`).
   * Independent project chats do not block collaboration requests or each other.
   */
  busyAnywhere(projectId: string, agentId: string): HeldElsewhere | undefined {
    const answering = this.#answering.get(contextKey(projectId, agentId));
    if (answering === undefined) return undefined;
    return {
      conversationId: answering.conversationId,
      name:
        answering.conversationId === null
          ? "no chat"
          : (this.#conversations.get(answering.conversationId)?.name ??
            "another chat"),
      answering: true,
    };
  }

  /**
   * The reply row the turn under way of an agent in a chat is writing: what a tool of that turn
   * hangs on what it makes. Not a row accepted behind it (`queued`), nor one being stopped.
   */
  writingIn(conversationId: string, agentId: string): string | undefined {
    return this.#timeline
      .active(conversationId)
      .find(
        (row) =>
          row.author === "agent" &&
          row.agentId === agentId &&
          (row.status === "working" || row.status === "waiting_for_input"),
      )?.id;
  }

  /** Latest model response boundary in the active lane, if exposed by the runtime. */
  lookupWaveSeq(conversationId: string, agentId: string): number | undefined {
    const running = this.#running.get(laneKey(conversationId, agentId));
    return running && this.#sessions.live(running.sessionId)?.lookupWaveSeq;
  }

  /** Whether an agent has a reply under way or accepted in this one chat. */
  busyIn(conversationId: string, agentId: string): boolean {
    return this.#timeline
      .active(conversationId)
      .some((row) => row.agentId === agentId && row.status !== "stopping");
  }

  /**
   * Whether a conversation lane is busy with an active turn, queued reply, stopping turn, or
   * conversation reset/switch (`#clearing`). Used by non-interrupting delivery batchers.
   */
  isLaneBusy(conversationId: string, agentId: string): boolean {
    const key = laneKey(conversationId, agentId);
    return (
      this.#clearing.has(conversationId) ||
      this.#chains.has(key) ||
      this.#running.has(key) ||
      this.#timeline
        .active(conversationId)
        .some((row) => row.agentId === agentId)
    );
  }

  /** Subscribe to notifications emitted when a conversation lane drains to idle. */
  onLaneSettled(
    listener: (conversationId: string, agentId?: string) => void,
  ): () => void {
    this.#onLaneSettled.add(listener);
    return () => {
      this.#onLaneSettled.delete(listener);
    };
  }

  /** Whether `deliver()` can currently write a host system row and wake `agentId` in this chat. */
  canDeliver(conversationId: string, agentId: string): boolean {
    if (this.#closing) return false;
    const conversation = this.#conversations.get(conversationId);
    const agent = this.#agents.get(agentId);
    if (
      conversation === undefined ||
      agent === undefined ||
      (conversation.directAgentId !== undefined &&
        directRecipient(conversation) !== agentId) ||
      conversation.archived
    )
      return false;
    const project = this.#projects.get(conversation.projectId);
    return describeConversation(conversation, project).scope !== "task";
  }

  #notifyLaneSettled(conversationId: string, agentId?: string): void {
    if (this.#closing || this.#onLaneSettled.size === 0) return;
    for (const listener of [...this.#onLaneSettled]) {
      try {
        listener(conversationId, agentId);
      } catch (error) {
        this.#warn(
          `[conversations] lane settled listener failed: ${messageOf(error)}`,
        );
      }
    }
  }

  /**
   * A row of the host's in a chat's timeline, folded in a page: something that is none of the
   * user's or an agent's words, as a request from another agent arriving in the chat. Nothing
   * is woken, and nothing is written in a chat that is archived or gone.
   */
  note(
    conversationId: string,
    text: string,
    data: Record<string, unknown>,
  ): MessageRecord | undefined {
    const conversation = this.#conversations.get(conversationId);
    if (conversation === undefined || conversation.archived) return undefined;
    const row = this.#timeline.system(conversationId, text, data);
    this.#changed([conversationId]);
    return row;
  }

  /**
   * Something of the host's for an agent to act on in a chat, read as a message would be: a folded
   * system row saying what it is, and a turn of the agent's that answers it. The turn is told the
   * row (`system says: …`), and its tools are given `data.requestId` when the row carries one.
   * The reply is the agent's row in the chat as any reply is: it can be stopped, it holds the
   * agent's place in the project, and its usage is the chat's. Nothing is written or started in a
   * chat that is archived, gone or a task's, or for an agent that is not there.
   */
  deliver(
    conversationId: string,
    agentId: string,
    row: { text: string; data: Record<string, unknown> },
  ): { row: MessageRecord; reply: MessageRecord } | undefined {
    if (!this.canDeliver(conversationId, agentId)) return undefined;
    const placed = this.#store.transaction(() => {
      this.#conversations.touch(conversationId, agentId);
      const system = this.#timeline.system(conversationId, row.text, row.data);
      const reply = this.#timeline.reply(conversationId, agentId, system);
      return { row: system, reply };
    });
    this.#schedule(conversationId, agentId, placed.reply.id);
    this.#changed([conversationId]);
    return placed;
  }

  /** Whether the host is going away: nothing new is to be started or written from here. */
  get closing(): boolean {
    return this.#closing;
  }

  /** Stop the turn that speaks for an agent outside any chat (`speakFor`), while one is under way for what it answers. */
  stopSpoken(privateId: string): void {
    const sessionId = this.#speaking.get(privateId);
    if (sessionId !== undefined) void this.#sessions.stop(sessionId);
  }

  /**
   * A turn that no chat row shows: what answers a request from another agent (`collab/`). It is a
   * turn of the agent's context in the project — the instance that starts where the project does —
   * one at a time with whatever else the agent does in the project (`inContext`), whichever chat
   * each was accepted in. An agent with a direct chat speaks as that chat (`TurnOptions.chat`),
   * so its tools act for it — a task it proposes is that chat's, for the user to confirm there —
   * and it is that chat's turn too, one at a time with its replies there (`inSequence`); nothing
   * is written to the chat's timeline.
   *
   * It holds the agent's place in the project as a turn under way in a chat does (`#answerIn`): a
   * message for it in another chat of the project is refused, not taken to wait there. Undefined
   * where there is nowhere to work; `requirePrimary` says so (`project_has_no_directory`) for a
   * project with no directory.
   */
  async speakFor(
    agentId: string,
    where: { project: ProjectRecord } | { conversation: string },
    prompt: string,
    turn: { id: string; go: () => boolean },
  ): Promise<RunOutcome | undefined> {
    const agent = this.#agents.require(agentId);
    const chat =
      "conversation" in where
        ? this.#conversations.require(where.conversation)
        : undefined;
    const projectId = "project" in where ? where.project.id : chat!.projectId;
    const answer = () =>
      this.inContext(projectId, agentId, async () => {
        const project = this.#projects.get(projectId);
        if (!project) return undefined;
        if (!chat) this.#projects.requireEffectivePrimary(project);
        const directories = chat
          ? this.#directoriesOf(chat, project)
          : effectiveDirectoriesOf(project);
        if (!directories.length) return undefined;
        const location = await this.#location(
          project,
          directories,
          !chat || !!chat.directAgentId,
          agent,
        );
        if (!turn.go()) return undefined;
        const gotten = this.#sessions.forTurn(agent, projectId, {
          cwd: location.cwd,
          marks: () => this.#marksIn(project, agent),
        });
        if (gotten.reason !== "current") this.#letGoOthers(gotten);
        const carried = this.#carryOver(
          project,
          agent,
          chat?.id ?? "",
          gotten.record,
          gotten.carried,
        );
        this.#speaking.set(turn.id, gotten.record.id);
        try {
          return await this.turn(
            {
              session: gotten.record,
              agent: this.#snapshot(agent, chat, project),
              name: `${agent.name} · ${chat?.name ?? project.name}`,
            },
            {
              prompt: `${carried ?? ""}${location.note}${this.#leaderNote(agent, chat?.id ?? null, project)}${prompt}`,
              images: [],
              go: turn.go,
              options: {
                ...(chat ? { chat: chat.id } : {}),
                request: turn.id,
                additionalDirectories: location.additionalDirectories,
              },
            },
            { privateId: turn.id },
          );
        } finally {
          this.#speaking.delete(turn.id);
        }
      });
    return this.#answerIn(projectId, agentId, turn.id, chat?.id ?? null, () =>
      chat ? this.inSequence(chat.id, agentId, answer) : answer(),
    );
  }

  /**
   * A turn answering a request of another agent holds the agent's place in its project from before
   * its first word to after its last (`#answering`): what a message, a mention and a request of
   * another agent read to know who is at work (`busyElsewhere`), since the turn writes no row.
   */
  async #answerIn<T>(
    projectId: string,
    agentId: string,
    request: string,
    conversationId: string | null,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = contextKey(projectId, agentId);
    const mine = { request, projectId, agentId, conversationId };
    this.#answering.set(key, mine);
    if (conversationId !== null) this.#changed([conversationId]);
    try {
      return await work();
    } finally {
      if (this.#answering.get(key) === mine) this.#answering.delete(key);
      if (conversationId !== null) this.#changed([conversationId]);
    }
  }

  /**
   * The line the global Leader is told each turn of where the tasks it sees stand: nothing for a
   * turn of nobody's Leader, and for a slash command, which must reach the runtime as it was written.
   */
  #leaderNote(
    agent: AgentSnapshot,
    conversationId: string | null,
    project: ProjectRecord,
  ): string {
    try {
      const note = this.#overview?.({
        agentId: agent.id,
        conversationId,
        projectId: project.id,
      });
      return note === undefined ? "" : `${note}\n\n`;
    } catch (error) {
      // Counts the turn can do without: said in the log, and the turn goes on without them.
      this.#warn(
        `[conversations] where the tasks stand could not be read: ${messageOf(error)}`,
      );
      return "";
    }
  }

  /**
   * Bounded incremental task facts delta for a Leader turn (`tasks/leader-facts-delta.ts`).
   * Fail-open: errors are logged and never block the turn.
   */
  #factsDeltaFor(
    agent: AgentSnapshot,
    conversationId: string,
    project: ProjectRecord,
    upToSeq: number,
  ): LeaderFactsDigest | undefined {
    if (this.#factsDelta === undefined) return undefined;
    try {
      return this.#factsDelta({
        agentId: agent.id,
        conversationId,
        projectId: project.id,
        upToSeq,
      });
    } catch (error) {
      this.#warn(
        `[conversations] leader facts delta could not be built: ${messageOf(error)}`,
      );
      return undefined;
    }
  }

  /**
   * The user says something. The row is written and the wakes are queued before this returns; the
   * runs happen after it. A `steer` joins an agent that is already answering instead of starting a
   * second reply, and a retry with the same `clientId` is the same message.
   *
   * An agent that has a turn under way, or accepted, in another chat of the same project is not
   * written to (`agent_busy`, naming every agent of the message that is): the whole message is
   * refused in the same step that would have written it, so no row, no claimed file and no
   * draft's words are left behind, and nothing waits in that other chat without the person
   * knowing. The same `clientId` sent again is the same message before any of that is asked.
   */
  async send(input: SendInput, draft?: ConversationDraft): Promise<SendResult> {
    let conversation =
      draft?.chat ?? this.#conversations.require(input.conversationId!);
    const files = input.attachments ?? [];
    const artifactRefs = input.artifactRefs ?? [];
    // Absent and blank are the same complaint: there is nothing to say. Files or artifact
    // citations alone are something to say, though.
    const text = (input.text ?? "").trim();
    if (text === "" && files.length === 0 && artifactRefs.length === 0)
      throw new Refusal("empty", "there is nothing in the message to send");
    while (this.#clearing.has(conversation.id)) {
      await this.#clearing.get(conversation.id);
    }
    if (draft === undefined) {
      conversation = this.#conversations.require(conversation.id);
    }
    this.#wakeThere(conversation);
    if (input.clientId !== undefined) {
      if (input.clientId === "" || input.clientId.length > 128)
        throw new Refusal(
          "bad_client_id",
          "clientId must be 1 to 128 characters",
        );
      const earlier = this.#timeline.get(input.clientId);
      if (earlier !== undefined) {
        if (
          earlier.conversationId !== conversation.id ||
          earlier.author !== "user"
        )
          throw new Refusal(
            "client_id_taken",
            `clientId ${input.clientId} is taken`,
          );
        return this.#sent(earlier);
      }
    }
    const blocks = input.blocks ?? [];
    if (
      !blocks.every(
        (pair) =>
          pair.length === 2 && pair.every((n) => Number.isInteger(n) && n >= 0),
      )
    )
      throw new Refusal(
        "bad_blocks",
        "blocks are [start, end) pairs of integers",
      );

    const id = input.clientId ?? newId();
    const scheduler = this.#scheduleFor(conversation);
    // Every chat but an execution chat is one agent's to answer: a turn there is the runtime's own.
    const solo = scheduler === undefined;
    const project = this.#projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    const inProject =
      solo && project !== undefined && policy.scope === "project";
    const members =
      draft && (conversation.stewardId ?? conversation.directAgentId)
        ? [(conversation.stewardId ?? conversation.directAgentId)!]
        : this.#conversations
            .participants(conversation.id)
            .map((one) => one.agentId);
    if (
      input.expectedAgentId !== undefined &&
      ((inProject &&
        conversation.directAgentId &&
        input.expectedAgentId !== directRecipient(conversation)) ||
        (scheduler && input.expectedAgentId !== conversation.stewardId))
    )
      throw new Refusal(
        "leader_changed",
        "The recipient changed. Check the agent and send again.",
      );
    const routing = inProject
      ? this.#routeInProject(conversation, project, input.mentions)
      : this.#routeFree(conversation, scheduler, members, input.mentions);
    // In task execution conversations, host-intercepted plugin slash commands (e.g. `/review`,
    // `/explain`, `/triage`) must never leak into a Worker CLI turn.
    const reservedSlashes = this.#pluginSlashNames?.();
    if (
      scheduler !== undefined &&
      files.length === 0 &&
      reservedSlashes !== undefined &&
      pluginSlash(text, reservedSlashes) !== undefined
    ) {
      throw new Refusal(
        "plugin_slash_intercept",
        "Plugin slash commands are executed by the host via plugins.runSlash.",
      );
    }
    // A slash command is the runtime's own when the message is one line with no file and names
    // nobody: a message that names agents is words to them, whoever else is here.
    const command =
      solo && routing.named.length === 0 && files.length === 0
        ? runtimeSlash(text)
        : undefined;
    const planned = routing.targets.map((agentId) => ({
      agentId,
      join:
        !input.channel && command === undefined && input.mode !== "queue"
          ? this.#joinable(conversation.id, agentId)
          : undefined,
    }));
    const write = () => {
      // Same transaction as the user row and the queued reply. On refusal the
      // draft (including staged uploads) stays available for another attempt.
      if (draft) {
        this.#conversations.insertDraft(conversation);
        for (const entry of draft.uploads.values()) entry.register();
      }
      const carried = this.#attachments.claim(
        this.attachmentOwner(conversation),
        files,
      );
      const plannedReplies = Object.fromEntries(
        planned.flatMap((target) =>
          target.join ? [[target.agentId, target.join.replyId] as const] : [],
        ),
      );
      return this.#timeline.append({
        id,
        conversationId: conversation.id,
        kind: "message",
        author: "user",
        text,
        mentions: routing.named,
        // A user's message is the root of whatever branch of replies it starts.
        rootMessageId: id,
        data: {
          // The agents it woke, and the ones whose turn it joined: what a briefing says a row was for.
          woke: planned
            .filter((target) => !target.join)
            .map((target) => target.agentId),
          joined: planned
            .filter((target) => target.join)
            .map((target) => target.agentId),
          ...(Object.keys(plannedReplies).length === 0
            ? {}
            : { joinedReplies: plannedReplies }),
          // The files it carries, as the page draws them and as its readers are told.
          ...(carried.length === 0 ? {} : { attachments: carried }),
          // Persistent `@artifact` citations attached to the message.
          ...(artifactRefs.length === 0 ? {} : { artifactRefs }),
          // Where the sender's folded pastes sit in `text`, kept as sent and never read.
          ...(blocks.length === 0 ? {} : { blocks }),
          // Activity consumers use the original client correlation id when supplied.
          ...(scheduler && input.clientId ? { clientId: id } : {}),
          ...(input.mode === "queue" ? { delivery: "queue" } : {}),
          // Who on a chat platform wrote it, so the reply can be sent back there.
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        },
      });
    };
    const replies: MessageRecord[] = [];
    // All input is recorded once. A scheduler reserves the reply later,
    // after its gates have passed. Either path queues the original row.
    const reserve = (
      row: MessageRecord,
      agentId: string,
      queued = input.mode === "queue",
    ) => {
      if (scheduler) return this.queue.add(row);
      const reply = this.#timeline.reply(conversation.id, agentId, row);
      if (solo && queued) this.queue.add(row, reply);
      replies.push(reply);
    };
    const record = () => {
      const row = write();
      for (const target of planned)
        if (!target.join) reserve(row, target.agentId);
      return row;
    };
    const message = scheduler
      ? scheduler.record(record)
      : this.#store.transaction(() => {
          const row = record();
          for (const target of planned)
            this.#conversations.touch(conversation.id, target.agentId);
          return row;
        });
    if (draft?.fork !== undefined)
      this.#pendingForks.set(conversation.id, draft.fork);
    draft?.accepted();
    const joined: string[] = [];
    const joinedReplies: Record<string, string> = {};
    for (const { agentId, join: running } of planned) {
      if (!running) continue;
      if (await this.trySteer(running, message, agentId)) {
        joined.push(agentId);
        joinedReplies[agentId] = running.replyId;
      }
    }
    if (
      planned.some(
        ({ agentId, join }) => join !== undefined && !joined.includes(agentId),
      )
    )
      this.#store.transaction(() => {
        // Stop can precede the runtime's rejection. These steers had no queue row
        // to withdraw, so honor the original turn's stop before reserving a reply.
        const wake = planned.filter(
          ({ agentId, join }) => !joined.includes(agentId) && !join?.stopped,
        );
        const nextData: Record<string, unknown> = {
          ...(this.#timeline.get(message.id)?.data ?? message.data),
          woke: wake.map((target) => target.agentId),
          joined,
        };
        if (Object.keys(joinedReplies).length > 0)
          nextData.joinedReplies = joinedReplies;
        else delete nextData.joinedReplies;
        this.#timeline.setData(message.id, nextData);
        for (const { agentId, join } of wake)
          if (join) reserve(message, agentId, true);
      });
    if (scheduler && !joined.length) scheduler.pump();
    const queueText = command ?? message.text;
    for (const reply of replies) {
      const agentId = reply.agentId ?? "";
      const held =
        input.mode === "queue" &&
        (await this.#enqueueReply(conversation, reply, queueText));
      if (held) this.#scheduleHeld(conversation.id, agentId, reply.id, held);
      else this.#schedule(conversation.id, agentId, reply.id);
    }
    this.#changed([conversation.id]);
    // After the row is written, whichever way the words came (a client's call, or a chat
    // platform's): a chat of one is named after the first thing said in it. Never waited for.
    if (!scheduler) this.#onUserMessage?.(conversation.id, message.id);
    return this.#sent(this.#timeline.get(message.id) ?? message);
  }

  /**
   * Who a message in a free chat wakes, or in an execution chat: as it was. A free chat is with
   * one agent, and naming anyone else there is refused rather than ignored.
   */
  #routeFree(
    conversation: ConversationRecord,
    scheduler: ConversationSchedule | undefined,
    members: readonly string[],
    mentions: readonly string[] | undefined,
  ): { targets: string[]; named: string[] } {
    const asked = [...new Set(mentions ?? [])].filter((id) => id !== "");
    const routing = routeMessage(conversation.kind, {
      members,
      mentions: scheduler?.mentions(asked) ?? asked,
      steward: conversation.stewardId,
    });
    if (scheduler === undefined) {
      for (const id of asked)
        if (!members.includes(id))
          throw new Refusal(
            "not_addressable_here",
            `${id} cannot be written to in this chat`,
            { agentId: id },
          );
      for (const id of routing.targets)
        if (this.#agents.get(id) === undefined)
          throw new Refusal("unknown_agent", "This chat’s agent is gone.", {
            id,
          });
    }
    return routing;
  }

  /** What a send did, read back from the rows it wrote: a retried send answers the same. */
  #sent(message: MessageRecord): SendResult {
    const replies = this.#timeline.repliesTo(message.id);
    const joined = Array.isArray(message.data.joined)
      ? (message.data.joined as string[])
      : [];
    return {
      message,
      replies,
      joined,
      // A task can be waiting for an earlier run to finish before it
      // reserves its reply. Its executor was already selected at send time.
      nobody:
        replies.length === 0 &&
        joined.length === 0 &&
        !(Array.isArray(message.data.woke) && message.data.woke.length),
    };
  }

  /** A submitted report closes the turn to new input, even while the
   * runtime is finishing its last output. */
  #joinable(conversationId: string, agentId: string): Running | undefined {
    const running = this.#running.get(laneKey(conversationId, agentId));
    if (!running || running.stopped) return;
    const reply = this.#timeline.get(running.replyId);
    // Steering a local follow-up into a mirrored reply would send it off the host.
    if (
      reply?.rootMessageId &&
      this.#timeline.get(reply.rootMessageId)?.data.channel
    )
      return;
    if (
      reply &&
      reply.status !== "stopping" &&
      !this.#scheduleOf(reply)?.reported(reply)
    )
      return running;
    return;
  }

  /** Whether an in-flight non-task chat reply can be rejoined on a daemon-hosted machine after restart. */
  #canRejoinChat(row: MessageRecord): {
    conversationId: string;
    agentId: string;
    machineId: string;
    sessionId: string;
  } | null {
    if (
      (row.status !== "working" && row.status !== "waiting_for_input") ||
      row.agentId === null ||
      this.#scheduleOf(row)
    )
      return null;
    const agent = this.#agents.get(row.agentId);
    if (!agent) return null;
    const machineId = agent.machineId ?? this.#machines?.primaryId ?? null;
    if (
      machineId === null ||
      this.#machines?.daemonHosted?.(machineId) !== true
    )
      return null;
    const participant = this.#conversations.participant(
      row.conversationId,
      row.agentId,
    );
    const session =
      participant?.sessionId == null
        ? undefined
        : this.#sessions.get(participant.sessionId);
    if (!session || session.retired || session.nativeId === null) return null;
    return {
      conversationId: row.conversationId,
      agentId: row.agentId,
      machineId,
      sessionId: session.id,
    };
  }

  /** A queued input, a scheduler, or a daemon-hosted chat reply may still own the reply. Apply the
   * same recovery rule on graceful shutdown and after an abrupt exit. */
  #failInterrupted() {
    return this.#timeline.failInterrupted(
      RESTART_TEXT,
      (row) =>
        (row.status === "queued" && this.queue.pending(row.id)) ||
        (this.#scheduleOf(row)?.recovers(row) ?? false) ||
        this.#canRejoinChat(row) !== null,
    );
  }

  /** Recover explicit single-agent queue entries and register daemon-hosted chat replies for reattach. */
  recover() {
    // Capture in-flight non-rejoinable working turns (already accepted by a runtime via `runFrom`)
    // before `#failInterrupted()` settles them, for one-shot crash continuation.
    const crashedReplies: string[] = [];
    for (const row of this.#timeline.active()) {
      if (
        row.author === "agent" &&
        row.status === "working" &&
        typeof row.data.runFrom === "number" &&
        this.#canRejoinChat(row) === null &&
        !this.#scheduleOf(row)
      ) {
        crashedReplies.push(row.id);
      }
    }
    const touched = this.#failInterrupted();
    if (touched.length) this.#changed(touched);
    for (const row of this.#timeline.active()) {
      const info = this.#canRejoinChat(row);
      if (info !== null) {
        const ready = Promise.withResolvers<
          | { standing: "online" }
          | { standing: "down" }
          | { standing: "closing" }
        >();
        const entry = { ...info, ready };
        this.#awayChats.set(row.id, entry);
        void this.#rejoinChatReply(row.id, entry).catch((error: unknown) =>
          this.#warn(
            `[conversations] could not rejoin chat reply ${row.id}: ${messageOf(error)}`,
          ),
        );
      }
    }
    for (const row of this.queue.replies())
      this.#schedule(row.conversation_id, row.agent_id, row.id);
    for (const replyId of crashedReplies) {
      this.#maybeContinueInterruptedChat(replyId);
    }
    this.#onRecover?.();
  }

  /** Rejoin any ordinary chat turns left running on `machineId` once its daemon is online. */
  rejoinMachine(machineId: string): void {
    if (this.#closing) return;
    const standing =
      this.#machines?.standing?.(machineId) ??
      (this.#machines?.online(machineId) ? "online" : "down");
    if (standing === "trying") return;
    for (const [replyId, info] of [...this.#awayChats]) {
      if (info.machineId !== machineId) continue;
      this.#awayChats.delete(replyId);
      info.ready.resolve({ standing });
    }
  }

  #stopAwayReply(reply: MessageRecord): void {
    this.#dropAsk(reply.id);
    if (this.#timeline.transition(reply.id, ["stopping"], "stopped")) {
      this.#ended(reply.id);
      this.#changed([reply.conversationId]);
    }
  }

  #failRestart(reply: MessageRecord): void {
    const current = this.#timeline.get(reply.id);
    this.#dropAsk(reply.id);
    if (current === undefined || ENDED.has(current.status)) return;
    const base = { ...current.data };
    delete base.ask;
    this.#timeline.finish(reply.id, {
      status: "failed",
      text: current.text || RESTART_TEXT,
      data: { ...base, code: "restart" },
    });
    this.#ended(reply.id);
  }

  #joinedIntoReply(
    row: MessageRecord,
    agentId: string,
    replyId: string,
  ): boolean {
    const joinedReplies = row.data.joinedReplies;
    if (
      typeof joinedReplies === "object" &&
      joinedReplies !== null &&
      !Array.isArray(joinedReplies) &&
      Reflect.get(joinedReplies, agentId) === replyId
    )
      return true;
    return false;
  }

  #maybeContinueInterruptedChat(replyId: string): void {
    if (this.#closing) return;
    const reply = this.#timeline.get(replyId);
    if (reply === undefined || reply.agentId === null) return;
    const agentId = reply.agentId;
    const conversation = this.#conversations.get(reply.conversationId);
    const project =
      conversation === undefined
        ? undefined
        : this.#projects.get(conversation.projectId);
    const agent = this.#agents.get(agentId);
    const participant =
      conversation === undefined
        ? undefined
        : this.#conversations.participant(conversation.id, agentId);
    const session =
      participant?.sessionId == null
        ? undefined
        : this.#sessions.get(participant.sessionId);
    const hasNativeSession =
      session !== undefined && !session.retired && session.nativeId !== null;
    const agentAvailable =
      agent !== undefined &&
      participant !== undefined &&
      (conversation?.directAgentId === undefined ||
        directRecipient(conversation) === agentId);
    const triggerId = reply.replyToId;
    const trigger =
      triggerId === null ? undefined : this.#timeline.get(triggerId);
    const direct =
      conversation !== undefined &&
      isSoloChat(
        conversation,
        project,
        this.#conversations.participants(conversation.id).length,
      );
    const isSlashCommand =
      trigger !== undefined &&
      direct &&
      filesOfRow(trigger).length === 0 &&
      runtimeSlash(trigger.text) !== undefined;
    const continuationId = interruptedTurnContinuationId(reply.id);
    const continuationExists = this.#timeline.get(continuationId) !== undefined;
    const hasNewerUserMessage =
      conversation !== undefined && trigger !== undefined
        ? this.#timeline
            .after(conversation.id, trigger.seq)
            .some(
              (row) =>
                row.author === "user" &&
                row.kind === "message" &&
                !this.#joinedIntoReply(row, agentId, reply.id),
            )
        : false;
    const queuedCount =
      conversation === undefined
        ? 0
        : this.#timeline
            .active(conversation.id)
            .filter(
              (row) =>
                row.id !== reply.id &&
                row.agentId === agentId &&
                row.status === "queued",
            ).length +
          (this.queue
            .replies()
            .some(
              (queued) =>
                queued.conversation_id === conversation.id &&
                queued.agent_id === agentId,
            )
            ? 1
            : 0);
    const plan = planChatInterruptedContinuation({
      interruptedReplyId: reply.id,
      interruptedTriggerId: triggerId,
      interruptedByProcessEnd: true,
      hasNativeSession,
      trigger:
        trigger === undefined
          ? undefined
          : {
              id: trigger.id,
              author: trigger.author,
              kind: trigger.kind,
              seq: trigger.seq,
              isSlashCommand,
              data: trigger.data,
            },
      reply: {
        id: reply.id,
        agentId: reply.agentId,
        seq: reply.seq,
        data: reply.data,
      },
      conversation:
        conversation === undefined
          ? undefined
          : {
              id: conversation.id,
              archived: conversation.archived,
              scope: conversation.scope,
              kind: conversation.kind,
            },
      projectArchived: project === undefined || project.archived,
      agentAvailable,
      continuationExists,
      hasNewerUserMessage,
      queuedCount,
    });
    if (plan.kind !== "continue") return;
    const placed = this.#store.transaction(() => {
      if (this.#timeline.get(plan.continuationId) !== undefined)
        return undefined;
      const systemRow = this.#timeline.append({
        id: plan.continuationId,
        conversationId: reply.conversationId,
        kind: "system",
        author: "system",
        text: plan.text,
        rootMessageId: plan.continuationId,
        data: {
          event: INTERRUPTED_TURN_CONTINUATION_EVENT,
          interruptedTurnId: plan.interruptedReplyId,
          woke: [plan.agentId],
          joined: [],
        },
      });
      return this.#timeline.append({
        conversationId: reply.conversationId,
        kind: "message",
        author: "agent",
        agentId: plan.agentId,
        status: "queued",
        rootMessageId: systemRow.id,
        replyToId: systemRow.id,
        data: {
          continuationOf: plan.interruptedReplyId,
        },
      });
    });
    if (placed === undefined) return;
    this.#schedule(reply.conversationId, plan.agentId, placed.id);
    this.#changed([reply.conversationId]);
  }

  async #rejoinChatReply(
    replyId: string,
    info: {
      conversationId: string;
      agentId: string;
      machineId: string;
      sessionId: string;
      ready: PromiseWithResolvers<
        { standing: "online" } | { standing: "down" } | { standing: "closing" }
      >;
    },
  ): Promise<void> {
    await this.inSequence(info.conversationId, info.agentId, async () => {
      const state = await info.ready.promise;
      if (state.standing === "closing" || this.#closing) return;
      const reply = this.#timeline.get(replyId);
      if (reply === undefined) return;
      if (state.standing === "down") {
        if (reply.status === "stopping") {
          this.#stopAwayReply(reply);
          return;
        }
        if (
          reply.status === "working" ||
          reply.status === "waiting_for_input"
        ) {
          const continuable =
            reply.status === "working" &&
            typeof reply.data.runFrom === "number" &&
            info.machineId === this.#machines?.primaryId;
          this.#failRestart(reply);
          this.#changed([reply.conversationId]);
          if (continuable) this.#maybeContinueInterruptedChat(reply.id);
        }
        return;
      }
      if (
        reply.status !== "working" &&
        reply.status !== "waiting_for_input" &&
        reply.status !== "stopping"
      )
        return;
      const conversation = this.#conversations.get(info.conversationId);
      const agent = this.#agents.get(info.agentId);
      const session = this.#sessions.get(info.sessionId);
      if (!conversation || !agent || !session) {
        if (reply.status === "stopping") this.#stopAwayReply(reply);
        else {
          this.#failRestart(reply);
          this.#changed([reply.conversationId]);
        }
        return;
      }
      const taken = await this.#sessions.resumeChat(session, agent);
      if ("gone" in taken) {
        const current = this.#timeline.get(replyId) ?? reply;
        if (current.status === "stopping") this.#stopAwayReply(current);
        else {
          const continuable =
            current.status === "working" &&
            typeof current.data.runFrom === "number";
          this.#failRestart(current);
          this.#changed([conversation.id]);
          if (continuable) this.#maybeContinueInterruptedChat(current.id);
        }
        return;
      }
      const direct = isSoloChat(
        conversation,
        this.#projects.get(conversation.projectId),
        this.#conversations.participants(conversation.id).length,
      );
      await this.turn(
        {
          agent,
          name: conversation.name,
          session,
          live: taken.live,
          resumed: taken.outcome,
        },
        {
          prompt: "",
          images: [],
          options: { hostQuestions: direct },
          go: () =>
            !this.#closing &&
            this.#timeline.get(replyId)?.status !== "stopping",
        },
        {
          reply: this.#timeline.get(replyId) ?? reply,
          conversation,
          agent,
          seen: undefined,
        },
      );
    });
  }

  /** Recheck the same turn after loading files. A report, stop, or new
   * turn during upload sends the input back to the caller for queueing. */
  async trySteer(
    running: Running,
    input: MessageRecord | { text: string },
    agentId: string,
  ) {
    try {
      if (!("conversationId" in input)) return await running.steer(input.text);
      if (!(await running.waitStarted())) return false;
      const conversation = this.#conversations.require(input.conversationId);
      if (running !== this.#joinable(conversation.id, agentId)) return false;
      const prepared = await this.messageFor(conversation, agentId, input, {
        sessionId: running.sessionId,
        replyId: running.replyId,
      });
      if (
        running !== this.#joinable(conversation.id, agentId) ||
        !(await running.steer(prepared.text, prepared.images))
      )
        return false;
      this.#conversations.setSeen(conversation.id, agentId, prepared.seen);
      // A board/tool comment steered into an active turn had no `joined` written at append time;
      // record it (and the exact reply id it steered) once the steer lands so timelines place it
      // at its steer boundary instead of the end.
      const current = this.#timeline.get(input.id) ?? input;
      const joined = Array.isArray(current.data.joined)
        ? current.data.joined.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : [];
      const joinedReplies =
        typeof current.data.joinedReplies === "object" &&
        current.data.joinedReplies !== null &&
        !Array.isArray(current.data.joinedReplies)
          ? { ...(current.data.joinedReplies as Record<string, string>) }
          : {};
      const needsJoined = !joined.includes(agentId);
      const needsReply = joinedReplies[agentId] !== running.replyId;
      if (needsJoined || needsReply) {
        joinedReplies[agentId] = running.replyId;
        this.#timeline.setData(input.id, {
          ...current.data,
          joined: needsJoined ? [...joined, agentId] : joined,
          joinedReplies,
          woke: Array.isArray(current.data.woke) ? current.data.woke : [],
        });
        this.#changed([conversation.id]);
      }
      return true;
    } catch (error) {
      this.#warn(
        `[conversations] could not steer ${agentId}: ${messageOf(error)}`,
      );
      return false;
    }
  }

  /** Record that a board/tool comment did not steer an active turn, distinguishing it from legacy rows. */
  markNotJoined(messageId: string): void {
    const current = this.#timeline.get(messageId);
    if (!current || current.data.joined !== undefined) return;
    this.#timeline.setData(messageId, { ...current.data, joined: [] });
    this.#changed([current.conversationId]);
  }

  /** Prepare an incoming message for a live turn or its next scheduled run. */
  messageFor(
    conversation: ConversationRecord,
    agentId: string,
    message: MessageRecord,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
      replyId?: string | undefined;
    },
  ) {
    const agent = this.#agents.require(agentId);
    const participant = this.#conversations.participant(
      conversation.id,
      agentId,
    );
    if (!participant) throw new Error("The agent left this conversation.");
    return this.#briefingFor(
      conversation,
      participant,
      message,
      agent,
      true,
      options,
    );
  }

  /* ---------------------------------------------------------------- stop */

  /** Stop one reply, or every reply in flight in a conversation. Returns the rows as they now read. */
  async stop(
    conversationId: string,
    messageId?: string,
  ): Promise<MessageView[]> {
    const conversation = this.#conversations.require(conversationId);
    const rows =
      messageId === undefined
        ? this.#timeline.active(conversationId)
        : [this.#timeline.get(messageId)].filter(
            (row): row is MessageRecord =>
              row !== undefined &&
              row.conversationId === conversationId &&
              IN_FLIGHT.includes(row.status),
          );
    const stopped = await this.#stopRows(rows);
    if (messageId === undefined) {
      const pendingStopped =
        (await this.#scheduleFor(conversation)?.stopPending?.()) ?? [];
      for (const row of pendingStopped) {
        if (!stopped.some((one) => one.id === row.id)) stopped.push(row);
      }
    }
    if (stopped.length > 0) this.#changed([conversationId]);
    return stopped;
  }

  /* ---------------------------------------------------------------- context */

  /**
   * What can be done in a chat, as the host decides it. A page reads this rather than guessing
   * from how many agents took part.
   */
  abilities(conversation: ConversationRecord): ChatAbilities {
    const project = this.#projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    if (policy.scope === "task")
      return {
        edit: false,
        reset: "none",
        retry: false,
        slash: false,
        switchAgent: false,
        address: false,
      };
    return {
      edit: !conversation.archived,
      reset: "chat",
      retry: true,
      slash: true,
      switchAgent:
        policy.scope === "free"
          ? !conversation.archived
          : !!conversation.directAgentId &&
            !!directRecipient(conversation) &&
            !conversation.archived,
      address: policy.scope === "project" && !conversation.directAgentId,
    };
  }

  async #whileClearing<T>(
    conversationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const done = Promise.withResolvers<void>();
    this.#clearing.set(conversationId, done.promise);
    try {
      return await work();
    } finally {
      if (this.#clearing.get(conversationId) === done.promise) {
        this.#clearing.delete(conversationId);
        this.#notifyLaneSettled(conversationId);
      }
      done.resolve();
    }
  }

  /**
   * Start this chat's context over with a fresh runtime session. Every conversation owns its own
   * context, so clearing never affects other conversations.
   */
  async resetContext(
    conversationId: string,
    _scope?: "project",
  ): Promise<{ cleared: number; conversations: string[] }> {
    const conversation = this.#conversations.require(conversationId);
    const lane = `${conversation.id}\u0000`;
    if (
      this.#clearing.has(conversation.id) ||
      this.#timeline.active(conversation.id).length > 0 ||
      this.#scheduleFor(conversation)?.busy?.() ||
      [...this.#chains.keys()].some((key) => key.startsWith(lane))
    )
      throw new Refusal(
        "busy",
        "a reply is still running here; stop it before clearing the context",
      );
    const cleared = await this.#whileClearing(conversation.id, async () => {
      const retired = await this.#sessions.clearConversation(conversation.id);
      this.#store.transaction(() => {
        const marker = this.#timeline.system(
          conversation.id,
          "Context cleared. New session.",
          { event: "context_cleared" },
        );
        // Advance every participant's read mark past the divider so the next fresh session starts
        // clean without replaying rows before the divider (while keeping timeline history intact).
        this.#conversations.resetSeen(conversation.id, marker.seq);
      });
      return retired;
    });
    this.#changed([conversation.id]);
    return { cleared: cleared.length, conversations: [conversation.id] };
  }

  /**
   * Retract a tail user message whose reply was stopped before producing any output (no text,
   * thinking, tool calls, or non-steer steps). Drops the empty stopped reply and (unless
   * `keepMessage` is set) the user message itself, unclaiming its attachments so it can be edited
   * and re-sent from the composer. Returns `{ retracted: false }` if anything produced output or
   * newer rows followed.
   */
  retract(input: {
    conversationId: string;
    messageId: string;
    keepMessage?: boolean | undefined;
  }): { retracted: boolean; message?: MessageView } {
    const conversation = this.#conversations.require(input.conversationId);
    const lane = `${conversation.id}\u0000`;
    if (
      this.#clearing.has(conversation.id) ||
      this.#timeline.active(conversation.id).length > 0 ||
      this.#scheduleFor(conversation)?.busy?.() ||
      [...this.#chains.keys()].some((key) => key.startsWith(lane))
    )
      return { retracted: false };
    const message = this.#timeline.get(input.messageId);
    if (
      message === undefined ||
      message.conversationId !== conversation.id ||
      message.author !== "user" ||
      message.kind !== "message" ||
      message.data.channel !== undefined
    )
      return { retracted: false };
    const tail = this.#timeline.after(conversation.id, message.seq);
    if (
      tail.length === 0 ||
      !tail.every(
        (row) => row.replyToId === message.id && isEmptyStoppedReply(row),
      )
    )
      return { retracted: false };
    this.#store.transaction(() => {
      if (input.keepMessage === true) {
        this.#timeline.deleteAfter(conversation.id, message.seq);
        this.#conversations.capSeen(conversation.id, message.seq);
        return;
      }
      const prevSeq = this.#timeline.previousSeq(conversation.id, message.seq);
      this.#timeline.deleteAfter(conversation.id, prevSeq);
      this.#conversations.capSeen(conversation.id, prevSeq);
      this.#attachments.unclaim(
        { kind: "conversation", id: conversation.id },
        filesOfRow(message).map((file) => file.id),
      );
    });
    this.#changed([conversation.id]);
    return input.keepMessage === true
      ? { retracted: true }
      : { retracted: true, message };
  }

  /** Retry by reply ID. A repeated request for that failure must never
   * start another turn, even when its replacement has already finished. */
  retry(conversationId: string, replyId: string): SendResult {
    const conversation = this.#conversations.require(conversationId);
    const scheduler = this.#scheduleFor(conversation);
    const failed = this.#timeline.get(replyId);
    const source = failed?.replyToId && this.#timeline.get(failed.replyToId);
    if (
      conversation.kind === "captain" ||
      conversation.archived ||
      !failed ||
      failed.conversationId !== conversationId ||
      failed.status !== "failed" ||
      failed.author !== "agent" ||
      !failed.agentId ||
      scheduler?.reported(failed) ||
      failed.data.event === "task_result" ||
      !source ||
      source.conversationId !== conversationId ||
      source.kind !== "message" ||
      source.author !== "user" ||
      source.seq >= failed.seq ||
      !isSoloChat(
        conversation,
        this.#projects.get(conversation.projectId),
        this.#conversations.participants(conversation.id).length,
      ) ||
      // A task retry belongs to its current executor, even after reassignment.
      !this.#conversations.participant(
        conversationId,
        scheduler ? (conversation.stewardId ?? "") : failed.agentId,
      )
    )
      throw new Refusal("unknown_message", "This reply cannot be retried.");
    if (
      this.#timeline
        .repliesTo(source.id)
        .some((reply) => reply.seq > failed.seq) ||
      scheduler?.retried?.(failed)
    )
      return this.#sent(source);
    if (
      this.#clearing.has(conversationId) ||
      conversation.lastSeq !== failed.seq ||
      this.#timeline.active(conversationId).length ||
      scheduler?.busy?.()
    )
      throw new Refusal("busy", "Only the latest failed reply can be retried.");
    this.#wakeThere(conversation);
    if (scheduler) scheduler.retry(failed, source);
    else {
      const agentId = failed.agentId;
      this.#agents.require(agentId);
      const reply = this.#store.transaction(() => {
        const row = this.#timeline.reply(conversationId, agentId, source);
        this.queue.add(source, row);
        return row;
      });
      this.#schedule(conversationId, agentId, reply.id);
    }
    this.#changed([conversationId]);
    return this.#sent(source);
  }

  /**
   * Edit a user message and re-run from there: stop what is in flight, drop every row after it,
   * clear each member's session, and queue new replies to the (possibly edited) prompt. The kept
   * rows before it are told again via briefing in the fresh sessions.
   */
  async rewind(input: {
    conversationId: string;
    messageId: string;
    text?: string | undefined;
  }): Promise<SendResult> {
    const conversation = this.#conversations.require(input.conversationId);
    const message = this.#timeline.get(input.messageId);
    if (
      message === undefined ||
      message.conversationId !== conversation.id ||
      message.author !== "user" ||
      message.kind !== "message"
    )
      throw new Refusal(
        "unknown_message",
        `no user message is ${input.messageId}`,
      );

    this.#wakeThere(conversation);

    const text = (input.text ?? message.text).trim();
    const carried = filesOfRow(message);
    if (text === "" && carried.length === 0)
      throw new Refusal("empty", "there is nothing in the message to send");

    const members = this.#conversations
      .participants(conversation.id)
      .map((one) => one.agentId);
    // The old row's mentions named the previous wording. A new wording names who it names.
    const mentions =
      text === message.text
        ? message.mentions
        : mentionedMembers(
            text,
            members.map((id) => ({
              id,
              name: this.#agents.get(id)?.name ?? id,
            })),
          );
    const project = this.#projects.get(conversation.projectId);
    const inProject =
      describeConversation(conversation, project).scope === "project";
    const routing = inProject
      ? this.#routeInProject(conversation, project!, mentions)
      : routeMessage(conversation.kind, {
          members,
          mentions,
          steward: conversation.stewardId,
        });
    if (!inProject) for (const id of routing.targets) this.#agents.require(id);
    const planned = routing.targets.map((agentId) => ({
      agentId,
      join: undefined,
    }));

    // Stop what is still running, then wait for its lanes so the rows can be deleted.
    await this.stop(conversation.id);
    const lane = `${conversation.id}\u0000`;
    await settlesWithin(
      Promise.all(
        [...this.#chains]
          .filter(([key]) => key.startsWith(lane))
          .map(([, chain]) => chain.catch(() => undefined)),
      ),
      this.#stopGraceMs,
    );
    if (
      this.#clearing.has(conversation.id) ||
      this.#timeline.active(conversation.id).length > 0 ||
      this.#scheduleFor(conversation)?.busy?.() ||
      [...this.#chains.keys()].some((key) => key.startsWith(lane))
    )
      throw new Refusal(
        "busy",
        "a reply is still running here; stop it before rewinding",
      );

    await this.#whileClearing(conversation.id, async () => {
      this.#editLocks.clearConversation(conversation.id);
      const next: MessageRecord[] = [];
      this.#store.transaction(() => {
        this.#timeline.deleteAfter(conversation.id, message.seq);
        if (text !== message.text) this.#timeline.setText(message.id, text);
        const current = this.#timeline.get(message.id) ?? message;
        this.#timeline.setData(message.id, {
          ...current.data,
          woke: planned.map((target) => target.agentId),
          joined: [],
        });
        this.#timeline.setMentions(message.id, routing.named);
        for (const target of planned) {
          this.#conversations.touch(conversation.id, target.agentId);
          next.push(
            this.#timeline.reply(
              conversation.id,
              target.agentId,
              this.#timeline.get(message.id) ?? current,
            ),
          );
        }
      });

      await this.#sessions.clearConversation(conversation.id);
      // Briefing starts from the beginning of what was kept, in the new sessions.
      this.#conversations.resetSeen(conversation.id, 0);
      // Register rewind replies on their lanes before releasing `#clearing` so concurrent sends
      // waiting on `#clearing` always enqueue behind them.
      for (const reply of next)
        this.#schedule(conversation.id, reply.agentId ?? "", reply.id);
    });

    this.#changed([conversation.id]);
    return this.#sent(this.#timeline.get(message.id) ?? message);
  }

  /** Aborting a turn can immediately deliver the next held input. Withdraw those first. */
  async #stopRows(rows: MessageRecord[]): Promise<MessageRecord[]> {
    for (const row of rows) {
      if (row.replyToId) this.#editLocks.release(row.replyToId);
    }
    const withdrawals: Promise<boolean>[] = [];
    const queued = new Map<string, MessageRecord[]>();
    for (const row of rows) {
      if (row.status === "queued")
        queued.set(row.id, this.#stopRow(row, withdrawals));
    }
    if (withdrawals.length) {
      // A steer can be rejected while the runtime takes back held inputs. The
      // stop already covers it, even though the session must not be aborted yet.
      for (const row of rows) this.#runningFor(row)?.markStopping();
      await settlesWithin(Promise.all(withdrawals), this.#stopGraceMs);
    }
    return rows.flatMap(
      (row) =>
        queued.get(row.id) ?? this.#stopRow(this.#timeline.get(row.id) ?? row),
    );
  }

  /** A reply stops. One waiting for its turn ends now; one running is told to stop and ends when its run does. */
  #stopRow(
    row: MessageRecord,
    withdrawals: Promise<boolean>[] = [],
  ): MessageRecord[] {
    if (
      row.author !== "agent" ||
      row.agentId === null ||
      !IN_FLIGHT.includes(row.status)
    )
      return [];
    if (row.status === "stopping") return [row];
    const schedule = this.#scheduleOf(row);
    if (schedule) schedule.stop(row);
    else if (row.status === "queued") {
      const sessionId = this.#conversations.participant(
        row.conversationId,
        row.agentId,
      )?.sessionId;
      if (sessionId != null)
        withdrawals.push(this.#sessions.withdrawHold(sessionId, row.id));
      this.#timeline.transition(row.id, ["queued"], "stopped");
      return [this.#timeline.get(row.id) ?? row];
    }
    this.#timeline.transition(
      row.id,
      ["working", "waiting_for_input"],
      "stopping",
    );
    this.#runningFor(row)?.stop(this.#closing ? "closing" : "interrupt");
    return [this.#timeline.get(row.id) ?? row];
  }

  #runningFor(row: MessageRecord): Running | undefined {
    if (row.agentId === null) return;
    const running = this.#running.get(laneKey(row.conversationId, row.agentId));
    return running?.replyId === row.id ? running : undefined;
  }

  /* ---------------------------------------------------------------- running */

  /**
   * Hold the user's words in the open session (`Session.queue`) so the runtime delivers them as
   * the next turn, instead of this host prompting again. Undefined when the session is not open or
   * will not hold them: the reply is prompted when the lane is free, as before.
   */
  async #enqueueReply(
    conversation: ConversationRecord,
    reply: MessageRecord,
    text: string,
  ): Promise<HeldTurn | undefined> {
    if (reply.agentId === null) return;
    const participant = this.#conversations.participant(
      conversation.id,
      reply.agentId,
    );
    if (participant?.sessionId == null) return;
    const agentId = reply.agentId;
    const agent = this.#agents.get(agentId);
    const trigger = this.#timeline.get(reply.replyToId ?? "");
    if (!agent || !trigger) return;
    // A withdrawal may need to deliver its turn here. Native queueing would
    // let this newer input bypass that turn as soon as the runtime is idle.
    if (this.#recalls.pending(laneKey(conversation.id, agentId))) return;
    const files = (
      await this.#filesFor(conversation, [trigger], agent, {
        sessionId: participant.sessionId,
      })
    ).get(trigger.id);
    if (this.#closing || this.#timeline.get(reply.id)?.status !== "queued")
      return;
    const input = [
      text,
      ...(files?.lines ?? []),
      ...(files?.artifactLines ?? []),
    ].join("\n");
    const images = files?.images ?? [];
    if (input.trim() === "" && images.length === 0) return;
    const direct = isSoloChat(
      conversation,
      this.#projects.get(conversation.projectId),
      this.#conversations.participants(conversation.id).length,
    );
    const held = await this.#sessions.enqueue(
      participant.sessionId,
      input,
      reply.id,
      {
        ...(direct ? { origin: USER_ORIGIN } : {}),
        chat: conversation.id,
        onStart: ({ runFrom, sessionId }) => {
          this.#nativeHeldReplies.delete(reply.id);
          const key = laneKey(conversation.id, agentId);
          const previous = this.#running.get(key);
          if (previous !== undefined && previous.replyId !== reply.id) {
            void previous.finish();
          }
          const row = this.#timeline.get(reply.id);
          if (row === undefined || row.status !== "queued") {
            void this.#sessions.stop(sessionId);
            return;
          }
          this.#timeline.setData(reply.id, { ...row.data, runFrom });
          this.#timeline.transition(reply.id, ["queued"], "working");
          this.#conversations.setSeen(conversation.id, agentId, trigger.seq);
          this.#onWorking?.(
            this.#timeline.get(reply.id) ?? reply,
            conversation,
          );
          this.#running.set(
            key,
            new Running(this.#sessions, reply.id, sessionId),
          );
          this.#changed([conversation.id]);
        },
        onAsk: (ask) => this.#asked(conversation.id, reply.id, ask),
      },
      images,
    );
    if (held !== undefined) {
      const current = this.#timeline.get(reply.id);
      if (this.#closing || current === undefined || ENDED.has(current.status)) {
        await this.#sessions.withdrawHold(participant.sessionId, reply.id);
        return;
      }
      this.#nativeHeldReplies.add(reply.id);
    }
    return held;
  }

  readonly #recalls = new HeldRecalls();

  /** Active editing lease for a queued message, if any (exposed to `Views` for `timeline.held`). */
  editLockOf(messageId: string): QueuedEditLease | undefined {
    return this.#editLocks.leaseOf(messageId);
  }

  /** Override the queued-edit lease duration (used by tests to verify expiry without waiting 5m). */
  setQueuedEditLeaseMs(ms: number): void {
    this.#editLocks.setLeaseMs(ms);
  }

  /** Wait for a held input's turn, and write it on the reply. */
  #scheduleHeld(
    conversationId: string,
    agentId: string,
    replyId: string,
    held: HeldTurn,
  ): void {
    const key = laneKey(conversationId, agentId);
    void this.inSequence(conversationId, agentId, async () => {
      try {
        const outcome = await held.done;
        if (this.#editLocks.consumeWithdrawal(replyId)) return;
        const retry = this.#recalls.retry(key, replyId);
        if (retry && (await retry)) return await this.#execute(replyId);
        const row = this.#timeline.get(replyId);
        if (row === undefined || ENDED.has(row.status)) return;
        if (outcome.detached && outcome.end.status === "aborted") return;
        if (this.#closing && this.queue.pending(replyId)) return;
        if (outcome.end.status === "aborted" && outcome.rows.length === 0) {
          this.#timeline.transition(replyId, ["queued", "working"], "stopped");
          return;
        }
        const agent = this.#agents.get(agentId);
        const conversation = this.#conversations.get(conversationId);
        if (agent === undefined || conversation === undefined) return;
        const trigger = row.replyToId
          ? this.#timeline.get(row.replyToId)
          : undefined;
        this.#conversations.setSeen(
          conversationId,
          agentId,
          Math.max(trigger?.seq ?? 0, row.seq),
        );
        this.#settle(row, outcome, agent, conversation);
      } catch (error) {
        this.#warn(
          `[conversations] a queued turn could not be kept: ${messageOf(error)}`,
        );
      } finally {
        this.#nativeHeldReplies.delete(replyId);
        this.#recalls.finish(key, replyId);
        const running = this.#running.get(key);
        if (running?.replyId === replyId) {
          this.#running.delete(key);
          await running.finish();
        }
        this.#changed([conversationId]);
      }
    });
  }

  /**
   * Reschedule any queued replies that were withdrawn from native holds or skipped while a queued
   * message held an active editing lease.
   */
  #rescheduleReleasedEdit(released: ReleasedQueuedEdit): void {
    if (this.#closing) return;
    for (const replyId of released.repliesToReschedule) {
      const reply = this.#timeline.get(replyId);
      if (
        reply === undefined ||
        reply.status !== "queued" ||
        reply.agentId === null
      )
        continue;
      this.#schedule(released.conversationId, reply.agentId, reply.id);
    }
    this.#changed([released.conversationId]);
  }

  /** Return the still-queued, not-yet-starting replies of a user message, or undefined if not editable. */
  #editableQueuedReplies(
    conversationId: string,
    messageId: string,
  ): { message: MessageRecord; replies: MessageRecord[] } | undefined {
    const message = this.#timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user"
    )
      return undefined;
    const replies = this.#timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) =>
          reply.status !== "queued" ||
          reply.agentId === null ||
          this.#startingReplies.has(reply.id),
      )
    )
      return undefined;
    return { message, replies };
  }

  /**
   * Acquire or renew a timed editing lease on a queued message so the scheduler skips it while
   * the user edits in place. Withdraws any native runtime hold first so the runtime cannot start
   * the turn mid-edit. Returns `{ locked: false }` once the message has already started or gone.
   */
  async lockQueuedEdit(
    conversationId: string,
    messageId: string,
  ): Promise<{ locked: boolean; expiresAt?: number }> {
    const editable = this.#editableQueuedReplies(conversationId, messageId);
    if (editable === undefined) return { locked: false };

    // Fast path: renewing an active lease does not re-withdraw from runtimes.
    if (
      this.#editLocks.belongsTo(conversationId, messageId) &&
      this.#editLocks.isLocked(messageId)
    ) {
      const renewed = this.#editLocks.lock(
        conversationId,
        messageId,
        (released) => this.#rescheduleReleasedEdit(released),
      );
      this.#changed([conversationId]);
      return { locked: true, expiresAt: renewed.expiresAt };
    }

    if (this.#lockingEdits.has(messageId)) return { locked: false };
    this.#lockingEdits.add(messageId);
    const withdrawn: MessageRecord[] = [];
    try {
      for (const reply of editable.replies) {
        if (!this.#nativeHeldReplies.has(reply.id)) continue;
        const sessionId = this.#conversations.participant(
          conversationId,
          reply.agentId ?? "",
        )?.sessionId;
        if (!sessionId) return { locked: false };
        // Mark withdrawing before awaiting so `#scheduleHeld` preserves `queued` status when `held.done` settles.
        this.#editLocks.beginWithdrawal(reply.id);
        const ok = await this.#sessions.withdrawHold(sessionId, reply.id);
        if (!ok) {
          this.#editLocks.consumeWithdrawal(reply.id);
          // Re-schedule any earlier recipients we already withdrew so their turns are not lost.
          for (const prev of withdrawn) {
            if (prev.agentId)
              this.#schedule(conversationId, prev.agentId, prev.id);
          }
          return { locked: false };
        }
        this.#nativeHeldReplies.delete(reply.id);
        withdrawn.push(reply);
      }

      // Re-verify after awaiting withdrawal that every reply is still queued and not starting.
      if (
        this.#editableQueuedReplies(conversationId, messageId) === undefined
      ) {
        for (const prev of withdrawn) {
          if (
            prev.agentId &&
            this.#timeline.get(prev.id)?.status === "queued"
          ) {
            this.#schedule(conversationId, prev.agentId, prev.id);
          }
        }
        return { locked: false };
      }

      const lease = this.#editLocks.lock(
        conversationId,
        messageId,
        (released) => this.#rescheduleReleasedEdit(released),
        withdrawn.map((reply) => reply.id),
      );
      this.#changed([conversationId]);
      return { locked: true, expiresAt: lease.expiresAt };
    } finally {
      this.#lockingEdits.delete(messageId);
    }
  }

  /** Cancel an in-place edit and immediately release the lease, resuming any deferred replies. */
  unlockQueuedEdit(conversationId: string, messageId: string): boolean {
    if (!this.#editLocks.belongsTo(conversationId, messageId)) return false;
    const released = this.#editLocks.release(messageId);
    if (!released) return false;
    this.#rescheduleReleasedEdit(released);
    return true;
  }

  /**
   * Save edited text (and paste blocks) on a still-queued message in place, then release its
   * editing lease and reschedule deferred/withdrawn replies with the updated wording.
   * Returns `{ saved: false }` if the message already started running or disappeared.
   */
  saveQueuedEdit(
    conversationId: string,
    messageId: string,
    input: { text: string; blocks?: [number, number][] },
  ): { saved: boolean; message?: MessageRecord } {
    const editable = this.#editableQueuedReplies(conversationId, messageId);
    if (editable === undefined) {
      const released = this.#editLocks.release(messageId);
      if (released) this.#rescheduleReleasedEdit(released);
      return { saved: false };
    }
    const { message } = editable;
    const hasAttachments =
      Array.isArray(message.data.attachments) &&
      message.data.attachments.length > 0;
    if (input.text.trim() === "" && !hasAttachments) {
      return { saved: false };
    }
    this.#store.transaction(() => {
      this.#timeline.setText(messageId, input.text);
      const current = this.#timeline.get(messageId) ?? message;
      const nextData = { ...current.data };
      if (input.blocks && input.blocks.length > 0)
        nextData.blocks = input.blocks;
      else delete nextData.blocks;
      this.#timeline.setData(messageId, nextData);
    });
    const released = this.#editLocks.release(messageId);
    if (released) {
      this.#rescheduleReleasedEdit(released);
    } else {
      this.#changed([conversationId]);
    }
    const updated = this.#timeline.get(messageId);
    return updated ? { saved: true, message: updated } : { saved: false };
  }

  /**
   * Take back a message the runtime is still holding for a later turn. False once that turn has
   * started, or the message is not the tail.
   */
  async recall(conversationId: string, messageId: string): Promise<boolean> {
    const message = this.#timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user"
    )
      return false;
    if (!this.#timeline.coversTail(messageId)) return false;
    const replies = this.#timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some((reply) => reply.status !== "queued" || !reply.agentId)
    )
      return false;
    // If this tail message was already withdrawn by an active editing lease, drop it directly.
    if (
      this.#editLocks.belongsTo(conversationId, messageId) &&
      replies.every((reply) => !this.#nativeHeldReplies.has(reply.id))
    ) {
      this.#editLocks.release(messageId);
      const dropped = this.#timeline.dropTail(messageId);
      if (dropped) this.#changed([conversationId]);
      return dropped;
    }
    const withdrawals = [];
    for (const reply of replies) {
      if (reply.status !== "queued" || !reply.agentId) return false;
      const lane = laneKey(conversationId, reply.agentId);
      const sessionId = this.#conversations.participant(
        conversationId,
        reply.agentId,
      )?.sessionId;
      if (!sessionId) return false;
      withdrawals.push({ lane, sessionId, id: reply.id });
    }
    const recalled = await this.#recalls.recall(
      withdrawals,
      (sessionId, id) => this.#sessions.withdrawHold(sessionId, id),
      () => this.#timeline.dropTail(messageId),
    );
    if (recalled) {
      this.#editLocks.release(messageId);
      this.#changed([conversationId]);
    }
    return recalled;
  }

  /**
   * Deliver a one-seat chat's queued message now (`withdraw`, then `Session.deliver`).
   * A group has no such delivery. False when the message is not still the tail, or the
   * runtime would not take it back.
   */
  async deliverNow(
    conversationId: string,
    messageId: string,
  ): Promise<HeldLanding> {
    const target = this.#conversations.get(conversationId);
    if (
      target === undefined ||
      !isSoloChat(
        target,
        this.#projects.get(target.projectId),
        this.#conversations.participants(target.id).length,
      )
    )
      return "rejected";
    const message = this.#timeline.get(messageId);
    if (
      message === undefined ||
      message.conversationId !== conversationId ||
      message.author !== "user" ||
      !this.#timeline.coversTail(messageId)
    )
      return "rejected";
    const replies = this.#timeline.repliesTo(messageId);
    if (
      replies.length === 0 ||
      replies.some(
        (reply) => reply.status !== "queued" || reply.agentId === null,
      )
    )
      return "rejected";
    let landed: HeldLanding = "rejected";
    for (const reply of replies) {
      const agentId = reply.agentId ?? "";
      const sessionId = this.#conversations.participant(
        conversationId,
        agentId,
      )?.sessionId;
      if (sessionId == null) return "rejected";
      landed = await this.#sessions.sendHeld(sessionId, reply.id);
      if (landed === "rejected") return "rejected";
      if (landed !== "steered") continue;
      const running = this.#running.get(laneKey(conversationId, agentId));
      if (running !== undefined && running.replyId !== reply.id) {
        const current = this.#timeline.get(message.id) ?? message;
        this.#timeline.setData(message.id, {
          ...current.data,
          into: running.replyId,
          joined: [agentId],
          woke: [],
        });
        this.#timeline.deleteRow(conversationId, reply.id);
      }
    }
    this.#changed([conversationId]);
    return landed;
  }

  /** Queue a reply behind whatever its member's lane is doing. */
  #schedule(conversationId: string, agentId: string, replyId: string): void {
    const key = laneKey(conversationId, agentId);
    void this.inSequence(conversationId, agentId, async () => {
      try {
        while (this.#clearing.has(conversationId)) {
          await this.#clearing.get(conversationId);
        }
        const retry = this.#recalls.retry(key, replyId);
        if (retry) await retry;
        await this.#execute(replyId);
      } finally {
        this.#nativeHeldReplies.delete(replyId);
        this.#recalls.finish(key, replyId);
      }
    }).catch((error: unknown) =>
      this.#warn(`[conversations] a reply could not run: ${messageOf(error)}`),
    );
  }

  /** Queue work behind this member's previous turn. A failure belongs to that
   * turn alone and never prevents the next one from starting. */
  inSequence<T>(
    conversationId: string,
    agentId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = laneKey(conversationId, agentId);
    const next = (this.#chains.get(key) ?? Promise.resolve()).then(work);
    const drained = next.then(
      () => {},
      () => {},
    );
    this.#chains.set(key, drained);
    void drained.then(() => {
      if (this.#chains.get(key) === drained) {
        this.#chains.delete(key);
        this.#notifyLaneSettled(conversationId, agentId);
      }
    });
    return next;
  }

  /**
   * Queue work behind whatever the agent's context in a project is doing, in whichever of the
   * project's chats. Work already accepted for an agent there runs one turn at a time, in the
   * order it was accepted: this orders it and starts nothing. A message for an agent that is
   * busy in another chat was already refused (`agent_busy`), so what comes through here is what
   * was accepted before, was left by a host that stopped under it, or is an answer from another
   * agent brought (`deliver`) to the chat it was asked from while the agent works in another: that
   * one waits where the person can see it, and runs after the turn under way.
   */
  inContext<T>(
    projectId: string,
    agentId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = contextKey(projectId, agentId);
    const next = (this.#contexts.get(key) ?? Promise.resolve()).then(work);
    const drained = next.then(
      () => {},
      () => {},
    );
    this.#contexts.set(key, drained);
    void drained.then(() => {
      if (this.#contexts.get(key) === drained) this.#contexts.delete(key);
    });
    return next;
  }

  /**
   * Take a member out of a conversation: what it has in flight there is stopped first. A
   * project's chat has no members to take out: whoever was addressed is a record, and stops
   * nothing.
   */
  async part(conversationId: string, agentId: string): Promise<boolean> {
    const conversation = this.#conversations.require(conversationId);
    if (
      describeConversation(
        conversation,
        this.#projects.get(conversation.projectId),
      ).scope === "project"
    )
      return false;
    await this.#halt(conversationId, agentId);
    return this.#conversations.remove(conversationId, agentId);
  }

  requireIdleProjectChat(id: string): void {
    if (
      this.#timeline.active(id).length ||
      this.occupancies().some((one) => one.conversationId === id) ||
      hasPendingRequestFrom(this.#store, id) ||
      [...this.#answering.values()].some((one) => one.conversationId === id)
    )
      throw new Refusal(
        "leader_busy",
        "Wait for the reply to finish before switching.",
      );
  }

  /** Launching can take seconds. Recheck the chat and occupancy before
   * committing so concurrent sends and competing switches cannot lose a turn. */
  async switchProjectAgent(
    id: string,
    previous: string,
    next: string,
  ): Promise<void> {
    const chat = this.#conversations.require(id);
    const project = this.#projects.require(chat.projectId);
    const agent = this.#agents.require(next);
    if (agent.systemRole)
      throw new Refusal("unknown_agent", "Choose a project agent.");
    const check = () => {
      const current = this.#conversations.require(id);
      const here = this.#projects.require(current.projectId);
      if (
        !current.directAgentId ||
        describeConversation(current, here).scope !== "project" ||
        current.archived ||
        here.archived
      )
        throw new Refusal(
          "not_addressable_here",
          "Choose an active project chat.",
        );
      if (
        directRecipient(current) !== previous ||
        !this.#agents.nameOf(previous) ||
        current.lastSeq !== chat.lastSeq ||
        here.updatedAt !== project.updatedAt ||
        this.#agents.require(next).updatedAt !== agent.updatedAt
      )
        throw new Refusal(
          "leader_changed",
          "The chat changed. Select the agent again.",
        );
      this.#addressableIn(here, next);
      this.requireIdleProjectChat(id);
    };
    check();
    if (previous === next) return;
    this.#projects.requireEffectivePrimary(project);
    const location = await this.#location(
      project,
      effectiveDirectoriesOf(project),
      true,
      agent,
    );
    try {
      await this.#sessions.prepareHandoff(
        this.#snapshot(agent, { ...chat, ownContext: true, stewardId: next }),
        id,
        `${agent.name} · ${chat.name}`,
        location.cwd,
        location.additionalDirectories,
        (sessionId) => {
          check();
          this.#store.transaction(() => {
            this.#conversations.switchProjectAgent(id, next);
            this.#conversations.setSession(id, next, sessionId);
            this.#timeline.system(
              id,
              `${this.#agents.nameOf(previous) ?? previous} → ${agent.name}`,
              {
                event: "agent_switched",
                previousAgentId: previous,
                agentId: next,
              },
            );
          });
        },
      );
    } catch (error) {
      if (error instanceof Unavailable)
        throw new Refusal("unavailable", error.message);
      throw error;
    }
  }

  /**
   * Name the steward. A chat of several picks one of its members, or none at all: only the seat
   * changes hands, and the members go on as they are. A bot's seat is one agent, so naming
   * someone else stops what the agent in it is saying and puts the new one in that seat; its seat
   * is never cleared, since nobody else would answer.
   */
  async appoint(
    conversationId: string,
    agentId: string | null,
    mode: "interrupt" | "idleOnly" = "interrupt",
    changed?: () => void,
  ): Promise<ConversationRecord> {
    const conversation = this.#conversations.require(conversationId);
    const project = this.#projects.require(conversation.projectId);
    const policy = describeConversation(conversation, project);
    // Legacy setSteward cannot check which recipient the caller saw.
    if (policy.scope === "project")
      throw new Refusal(
        "leader_is_project_wide",
        "Every chat of this project has the agent it was made with. The project's default is set in its settings.",
      );
    // A seat of one, handed to an agent who is not in it: the bot changes agent, and the session
    // the one leaving held there goes with it.
    const replacing =
      agentId !== null &&
      (policy.workspace.kind === "task_workspace" ||
        this.#conversations.directChat(conversationId)) &&
      this.#conversations.participant(conversationId, agentId) === undefined;
    let nextProject: ProjectRecord | undefined;
    if (replacing && agentId !== null) {
      const next = agentId;
      if (this.#agents.get(next) === undefined)
        throw new Refusal("unknown_agent", `no agent is ${next}`, {
          id: next,
        });
      // Unbound (`agent_home`) free chats migrate to the incoming agent's own `agent_home`.
      // Task-workspace free chats stay bound to their task's project and workspace directory.
      if (policy.migratesAgentHome && next !== project.ownerAgentId)
        nextProject = this.#agents.ensureHome(next);
      if (mode === "idleOnly") {
        // No await between checking the binding, checking the lane and replacing the participant.
        const lane = `${conversationId}\u0000`;
        if (
          this.#clearing.has(conversationId) ||
          this.#timeline.active(conversationId).length ||
          [...this.#chains.keys()].some((key) => key.startsWith(lane))
        )
          throw new Refusal(
            "leader_busy",
            "Wait for the Leader to finish replying before switching.",
          );
      } else {
        for (const member of this.#conversations.participants(conversationId))
          await this.#halt(conversationId, member.agentId);
        while (this.#clearing.has(conversationId)) {
          await this.#clearing.get(conversationId);
        }
      }
    }
    if (replacing) {
      await this.#whileClearing(conversationId, async () => {
        this.#store.transaction(() => {
          this.#conversations.setSteward(conversationId, agentId, {
            agentOf: (id) => this.#agents.get(id),
            project,
            ...(nextProject === undefined ? {} : { nextProject }),
          });
          changed?.();
        });
        // The agent who left still holds a session. Drop it. The next wake is given every
        // message (`messageHandoff`): that session has none of them.
        await this.#sessions.clearConversation(conversationId);
      });
    } else {
      this.#store.transaction(() => {
        this.#conversations.setSteward(conversationId, agentId, {
          agentOf: (id) => this.#agents.get(id),
          project,
          ...(nextProject === undefined ? {} : { nextProject }),
        });
        changed?.();
      });
    }
    return this.#conversations.require(conversationId);
  }

  /** Stop an agent's reply in flight and wait until that lane has ended. */
  async #halt(conversationId: string, agentId: string): Promise<void> {
    const key = laneKey(conversationId, agentId);
    await this.#stopRows(
      this.#timeline
        .active(conversationId)
        .filter((row) => row.agentId === agentId),
    );
    await (this.#chains.get(key) ?? Promise.resolve());
  }

  async #execute(replyId: string): Promise<void> {
    const reply = this.#timeline.get(replyId);
    // Stopped before its turn, or gone with its conversation: nothing to run.
    if (reply === undefined || reply.status !== "queued") return;
    if (reply.replyToId && this.#editLocks.isLocked(reply.replyToId)) {
      // Skip locked queued items while user edits in place so later unlocked items can run.
      this.#editLocks.markDeferred(reply.replyToId, reply.id);
      return;
    }
    this.#startingReplies.add(replyId);
    try {
      return await this.#runReply(replyId);
    } finally {
      this.#startingReplies.delete(replyId);
    }
  }

  /** Run one accepted reply: its turn in the instance of the agent's context that works where its chat does. */
  async #runReply(replyId: string): Promise<void> {
    const reply = this.#timeline.get(replyId);
    // Stopped before its turn, or gone with its conversation: nothing to run.
    if (reply === undefined || reply.status !== "queued") return;
    const { conversationId } = reply;
    const fail = (code: string, text: string): void => {
      this.#timeline.finish(replyId, {
        status: "failed",
        text,
        data: { ...reply.data, code },
      });
    };
    if (this.#closing) {
      if (this.queue.pending(replyId)) return;
      return fail("restart", RESTART_TEXT);
    }

    const conversation = this.#conversations.get(conversationId);
    const agent =
      reply.agentId === null ? undefined : this.#agents.get(reply.agentId);
    const participant =
      conversation === undefined || agent === undefined
        ? undefined
        : this.#conversations.participant(conversationId, agent.id);
    if (
      conversation === undefined ||
      agent === undefined ||
      participant === undefined
    )
      return fail("gone", "The agent is no longer part of this conversation.");
    const project = this.#projects.get(conversation.projectId);
    if (project === undefined)
      return fail("unavailable", "The conversation's project is gone.");
    const trigger = this.#timeline.get(reply.replyToId ?? "");
    if (trigger === undefined)
      return fail("gone", "The message this reply answers is gone.");

    const policy = describeConversation(conversation, project);
    const direct = isSoloChat(
      conversation,
      project,
      this.#conversations.participants(conversation.id).length,
    );
    const directories = this.#directoriesOf(conversation, project);
    if (policy.workspace.kind !== "task_workspace" && !directories.length)
      return fail(
        "no_directory",
        "This chat's project works in no directory: add one to the project before sending a message.",
      );
    try {
      const ws = policy.workspace;
      const location =
        ws.kind === "task_workspace"
          ? await (async () => {
              if (!this.#workspaceLocation)
                throw new Refusal(
                  "no_workspace",
                  "This workspace is unavailable",
                );
              const resolved = await this.#workspaceLocation(
                ws.taskId,
                ws.directoryId,
                agent,
              );
              return {
                cwd: resolved.cwd,
                additionalDirectories: [] as string[],
                note: "",
              };
            })()
          : await this.#location(
              project,
              directories,
              policy.followsProjectDirectories,
              agent,
            );
      if (this.#timeline.get(replyId)?.status !== "queued" || this.#closing)
        return;
      // A changed working directory (project workspace, legacy topic directory change, or task
      // worktree) needs a fresh session at the new cwd.
      if (
        policy.scope !== "task" &&
        participant.sessionId &&
        this.#sessions.get(participant.sessionId)?.cwd !== location.cwd
      )
        await this.#sessions.clearConversation(conversation.id);
      const session = this.#sessions.ensure(
        agent,
        conversation.id,
        location.cwd,
      );
      const pendingFork =
        session.nativeId === null
          ? this.#pendingForks.get(conversation.id)
          : undefined;
      if (session.nativeId !== null) this.#pendingForks.delete(conversation.id);
      const shown = this.#conversations.participant(conversation.id, agent.id);
      const fresh = shown?.sessionId == null || shown.lastSeq === 0;
      const isContinuation = isInterruptedTurnContinuationMessage(trigger);
      const command =
        direct && !isContinuation && filesOfRow(trigger).length === 0
          ? runtimeSlash(trigger.text)
          : undefined;
      // Messages go over on the new session's first turn. A slash command cannot both carry
      // that transcript and be executed, so the messages win until the session holds them.
      const compose = async (images: boolean) => {
        const transferred =
          direct && fresh
            ? await this.#transferFor(conversation, trigger, agent, { images })
            : undefined;
        const told =
          transferred ??
          (command !== undefined
            ? {
                text: command,
                // The command itself was delivered, even when it opened the session.
                seen: trigger.seq,
                images: [] as readonly InputImage[],
              }
            : await this.#briefingFor(
                conversation,
                shown ?? participant,
                trigger,
                agent,
                false,
                { images },
              ));
        const verbatim = transferred === undefined && command !== undefined;
        const remembered =
          !verbatim && trigger.author === "user" && !trigger.data.channel
            ? await this.memoryNote(conversation.id, agent.id, trigger.id, {
                fresh,
              })
            : "";
        // What the project shares of other agents' task reports, for a turn that is told its words
        // here: never for a slash command, which reaches the runtime as it was written.
        const reports =
          this.#reports === undefined ||
          verbatim ||
          !policy.receivesSharedReports
            ? undefined
            : this.#reports.for(project, agent.id, {
                conversationId: conversation.id,
                upTo: trigger.seq,
              });
        const leaderText = this.#leaderNote(agent, conversation.id, project);
        const factsDelta =
          verbatim || trigger.author !== "user"
            ? undefined
            : this.#factsDeltaFor(agent, conversation.id, project, trigger.seq);
        const overviewChars =
          location.note.length +
          leaderText.length +
          (factsDelta?.text.length ?? 0);
        const triggerFiles = filesOfRow(trigger);
        const triggerArtifacts = messageArtifactCitationsOf(trigger.data);
        const attachmentItems = [
          ...triggerFiles.map((file) => ({
            name: file.name,
            meta: isPictureType(file.contentType) ? "image" : "file",
          })),
          ...triggerArtifacts.map((cite) => ({
            name: cite.title ?? cite.artifactId,
            meta: "artifact",
          })),
        ];
        const fileCount = triggerFiles.filter(
          (file) => !isPictureType(file.contentType),
        ).length;
        const imageCount = Math.max(
          told.images.length,
          triggerFiles.filter((file) => isPictureType(file.contentType)).length,
        );
        const artifactCount = triggerArtifacts.length;
        const contextSources: StoredTurnContextSources = {
          observedAt: this.#now(),
          ...(!verbatim && remembered.length > 0
            ? { memory: { chars: remembered.length } }
            : {}),
          ...(!verbatim && overviewChars > 0
            ? { leaderOverview: { chars: overviewChars } }
            : {}),
          ...(!verbatim && reports && reports.text.length > 0
            ? {
                sharedReports: {
                  chars: reports.text.length,
                  count: reports.count,
                },
              }
            : {}),
          ...(told.text.length > 0
            ? {
                briefing: {
                  chars: told.text.length,
                  mode:
                    transferred !== undefined
                      ? ("transfer" as const)
                      : verbatim
                        ? ("slash" as const)
                        : ("briefing" as const),
                },
              }
            : {}),
          ...(fileCount + imageCount + artifactCount > 0
            ? {
                attachments: {
                  files: fileCount,
                  images: imageCount,
                  artifacts: artifactCount,
                  items: attachmentItems,
                },
              }
            : {}),
        };
        return {
          prompt: verbatim
            ? told.text
            : `${location.note}${leaderText}${factsDelta?.text ?? ""}${reports?.text ?? ""}${remembered}${told.text}`,
          images: told.images,
          contextSources,
          verbatim,
          compact: verbatim && command !== undefined && bareCompact(command),
          // The runtime took the words: what they told of is not told again.
          accepted:
            (this.#reports === undefined || reports?.seen === undefined) &&
            factsDelta === undefined
              ? undefined
              : () => {
                  if (
                    this.#reports !== undefined &&
                    reports?.seen !== undefined
                  )
                    this.#reports.told(project.id, agent.id, reports.seen);
                  factsDelta?.commit();
                },
          // A chat told in full was told up to the message that woke it; its own reply to that
          // message is its own too, so the mark stands on that row, as a briefing leaves it.
          seen:
            transferred === undefined
              ? told.seen
              : Math.max(transferred.seen, reply.seq),
        };
      };

      // Open the session before preparing ordinary turns so `live.takesImages` is authoritative
      // and `#running` is registered before slow open, memory, or upload awaits. Only a slash
      // command needs `verbatim`/`compact` decided before `turn()` dispatches to `compact()`.
      let eager: Awaited<ReturnType<typeof compose>> | undefined;
      if (isContinuation && !fresh) {
        eager = {
          prompt: INTERRUPTED_TURN_CONTINUATION_TEXT,
          images: [],
          contextSources: {
            observedAt: this.#now(),
            briefing: {
              chars: INTERRUPTED_TURN_CONTINUATION_TEXT.length,
              mode: "briefing",
            },
          },
          verbatim: true,
          compact: false,
          accepted: undefined,
          seen: Math.max(trigger.seq, reply.seq),
        };
      } else if (command !== undefined) {
        const hasPrior =
          direct &&
          fresh &&
          this.#timeline
            .after(conversation.id, 0)
            .some((row) => row.seq < trigger.seq);
        if (!hasPrior) {
          eager = {
            prompt: command,
            images: [],
            contextSources: {
              observedAt: this.#now(),
              briefing: { chars: command.length, mode: "slash" },
            },
            verbatim: true,
            compact: bareCompact(command),
            accepted: undefined,
            seen: trigger.seq,
          };
        } else {
          const knownImages = await this.#sessions.imageSupport(
            agent.runtime,
            agent.machineId,
            session.id,
          );
          if (knownImages !== undefined) eager = await compose(knownImages);
        }
      }

      await this.turn(
        {
          session,
          agent: this.#snapshot(
            conversation.modelOverride
              ? { ...agent, modelOverride: conversation.modelOverride }
              : agent,
            conversation,
          ),
          name: `${agent.name} · ${conversation.name}`,
        },
        {
          prompt: eager?.prompt ?? "",
          images: eager?.images ?? [],
          ...(eager === undefined
            ? { prepare: (live) => compose(live.takesImages) }
            : {}),
          accepted: eager?.accepted,
          go: () => this.#timeline.get(replyId)?.status === "working",
          compact: eager?.compact === true,
          options: {
            hostQuestions: direct,
            verbatim: eager?.verbatim === true,
            ...(eager?.contextSources === undefined
              ? {}
              : { contextSources: eager.contextSources }),
            ...(pendingFork === undefined
              ? {}
              : {
                  forkFrom: pendingFork.forkFrom,
                  restrictFork: pendingFork.restrictFork,
                  ...(pendingFork.forkThrough === undefined
                    ? {}
                    : { forkThrough: pendingFork.forkThrough }),
                }),
            // The turn is this chat's, whatever chat the session was opened for.
            chat: conversation.id,
            // A row of the host's that woke it may carry a request of another agent it is to
            // act on (`Engine.deliver`): its tools are told which.
            ...(typeof trigger.data.requestId === "string"
              ? { request: trigger.data.requestId as string }
              : {}),
            ...(isContinuation
              ? {
                  origin: {
                    kind: "automation" as const,
                    source: "interrupted-turn-continuation",
                  },
                }
              : direct
                ? { origin: USER_ORIGIN }
                : {}),
            additionalDirectories: location.additionalDirectories,
          },
        },
        {
          conversation,
          reply,
          agent,
          seen: eager?.seen,
        },
      );
      if (this.#sessions.get(session.id)?.nativeId !== null)
        this.#pendingForks.delete(conversation.id);
    } catch (error) {
      // A failure in the turn is recorded on the reply as it happens. One thrown before the turn
      // began, while its session or its prompt was put together, is recorded here, and the
      // clients are told as a turn's own end tells them.
      this.#failed(reply, error);
      this.#changed([conversationId]);
    }
  }

  /**
   * Any process open for another instance of the context is let go: one instance of what an
   * agent knows works at a time, and none has a turn under way (the agent was free in every
   * chat of the project when this one was accepted).
   */
  #letGoOthers(gotten: { record: SessionRecord }): void {
    if (gotten.record.projectId === null) return;
    for (const open of this.#sessions.openOf(
      gotten.record.projectId,
      gotten.record.agentId,
    ))
      if (open !== gotten.record.id) void this.#sessions.letGo(open);
  }

  /**
   * The agent's marks in a project's ordinary chats for an instance of its context: how far the
   * context got in each, and where the agent's context starts in it (after the last clearing).
   */
  #marksIn(project: ProjectRecord, agent: AgentSnapshot) {
    return this.#conversations
      .participantsOfProject(project.id, agent.id)
      .map((mark) => ({
        ...mark,
        from:
          this.#timeline.clearedFor(mark.conversationId, agent.id)?.seq ?? 0,
      }));
  }

  /**
   * What an agent learned in the other chats of a project that this instance of its context was
   * not shown: a bounded background of each, from where the instance had got in that chat to as
   * far as the context had got there when it last worked in it. Told once; the instance is marked
   * told from there, and hears only what came after. The chat of the turn is left out: a fresh
   * instance is told its timeline by the transfer, and another one by the briefing. Undefined
   * when there was nothing to carry.
   */
  #carryOver(
    project: ProjectRecord,
    agent: AgentSnapshot,
    conversationId: string,
    session: SessionRecord,
    carried: ReadonlyMap<string, { from: number; upTo: number }> | undefined,
  ): string | undefined {
    if (carried === undefined || carried.size === 0) return undefined;
    const topics = [];
    for (const [id, { from, upTo }] of carried) {
      if (id === conversationId) continue;
      const chat = this.#conversations.get(id);
      if (chat === undefined || chat.archived) continue;
      topics.push({
        name: chat.name,
        // From where this instance had got in that chat, and never from before a clearing of the
        // agent's context there: what a clearing dropped is not carried back.
        rows: this.#timeline.upTo(id, upTo, CARRY_ROWS, from),
      });
      this.#sessions.markTold(session.id, id, upTo);
    }
    if (topics.length === 0) return undefined;
    return contextHandoff({ project: project.name, me: agent.name, topics });
  }

  /** Run one admitted turn. A private turn has controls and usage but no
   * chat row. All visible replies share the same state transitions. */
  async turn(
    work: Execution,
    input: {
      prompt: string;
      images: readonly InputImage[];
      /** Build prompt and images after opening the session when image support is negotiated at open. */
      prepare?: (live: Live) => Promise<{
        prompt: string;
        images: readonly InputImage[];
        contextSources?: StoredTurnContextSources | undefined;
        seen?: number | undefined;
        accepted?: (() => void) | undefined;
      }>;
      go: () => boolean;
      compact?: boolean;
      finalAnswerPrompt?: (rows: RunOutcome["rows"]) => string | undefined;
      options: TurnOptions;
      /** Said when the runtime begins the turn: what its prompt told of is taken as told. */
      accepted?: (() => void) | undefined;
    },
    destination:
      | { privateId: string }
      | {
          conversation: ConversationRecord;
          reply: MessageRecord;
          agent: AgentSnapshot;
          seen: number | undefined;
          /** Called synchronously once the reply is `working` and `work.active` is registered, before broadcasting. */
          onWorking?: (() => void) | undefined;
        },
  ): Promise<RunOutcome & { failureText?: string }> {
    const { session, agent, name } = work;
    const target = "reply" in destination ? destination : undefined;
    const replyId =
      "reply" in destination ? destination.reply.id : destination.privateId;
    let resolvedSeen = target?.seen;
    let resolvedAccepted = input.accepted;
    if (target) {
      // A stop may arrive while files are loading. A reattached turn is
      // already running and must be drained even if a stop is pending.
      if (
        !this.#timeline.transition(replyId, ["queued"], "working") &&
        work.resumed === undefined
      )
        return { end: { status: "aborted" }, rows: [] };
      this.#conversations.setSession(
        target.conversation.id,
        agent.id,
        session.id,
      );
      // An unsuccessful first launch must still hand off history on retry.
      if (
        resolvedSeen !== undefined &&
        (!target.conversation.directAgentId ||
          !target.conversation.ownContext ||
          work.resumed !== undefined)
      )
        this.#conversations.setSeen(
          target.conversation.id,
          agent.id,
          resolvedSeen,
        );
    }
    const running = new Running(this.#sessions, replyId, session.id, {
      started: work.resumed !== undefined,
    });
    work.active = running;
    const key = target && laneKey(target.conversation.id, agent.id);
    if (target && key) {
      const previous = this.#running.get(key);
      if (previous !== undefined && previous.replyId !== replyId) {
        void previous.finish();
      }
      this.#running.set(key, running);
      target.onWorking?.();
      this.#changed([target.conversation.id]);
      if (!this.#scheduleFor(target.conversation))
        this.#onWorking?.(
          this.#timeline.get(running.replyId) ?? target.reply,
          target.conversation,
        );
    }
    try {
      const hooks = {
        go: input.go,
        onStart: ({
          sessionId,
          runFrom,
        }: {
          sessionId: string;
          runFrom: number;
        }) => {
          running.sessionId = sessionId;
          resolvedAccepted?.();
          // A runtime can reopen in a replacement session between turns.
          const opened = this.#sessions.live(sessionId);
          if (opened) {
            work.live = opened;
            work.session = opened.record;
          }
          work.onStart?.(work.session);
          if (target) {
            if (
              resolvedSeen !== undefined &&
              target.conversation.directAgentId &&
              target.conversation.ownContext
            )
              this.#conversations.setSeen(
                target.conversation.id,
                agent.id,
                resolvedSeen,
              );
            const row = this.#timeline.get(running.replyId);
            if (row) {
              this.#conversations.setSession(
                row.conversationId,
                agent.id,
                sessionId,
              );
              this.#timeline.setData(row.id, { ...row.data, runFrom });
              this.#changed([row.conversationId]);
            }
          }
          running.markStarted(sessionId);
        },
        images: input.images,
        ...input.options,
        ...(target
          ? {
              onAsk: (ask: ChatAsk | null) =>
                this.#asked(target.conversation.id, running.replyId, ask),
            }
          : {}),
      };
      let outcome: RunOutcome;
      if (work.resumed !== undefined) {
        work.live?.watchAsk(hooks.onAsk);
        const resumed = work.resumed;
        if (resumed && !input.go()) running.stop();
        work.resumed = undefined;
        outcome = resumed
          ? await resumed
          : { end: { status: "completed" }, rows: [] };
        // The remote stream starts at the last persisted event. Rebuild the
        // entire reply, including steps written before the host restarted.
        const from = target?.reply.data.runFrom;
        if (typeof from === "number")
          outcome = {
            ...outcome,
            rows: this.#sessions.turnRows(session.id, from),
          };
        // If the daemon session is alive with no active turn and `runFrom` was never written,
        // `onStart` never ran so the prompt never reached the daemon before the host exited.
        // Settle honestly as interrupted without auto-continuing an unsent prompt.
        if (
          resumed === null &&
          target !== undefined &&
          !this.#scheduleFor(target.conversation) &&
          typeof from !== "number"
        ) {
          const current = this.#timeline.get(target.reply.id) ?? target.reply;
          if (current.status === "stopping") {
            this.#stopAwayReply(current);
            return { end: { status: "aborted" }, rows: outcome.rows };
          }
          if (current.text === "" && outcome.rows.length === 0) {
            this.#failRestart(current);
            this.#changed([target.conversation.id]);
            return { end: { status: "aborted" }, rows: outcome.rows };
          }
        }
      } else {
        const promptInput = input.prepare
          ? async (live: Live) => {
              const built = await input.prepare!(live);
              if (built.accepted !== undefined)
                resolvedAccepted = built.accepted;
              if (built.seen !== undefined) {
                resolvedSeen = built.seen;
                if (
                  target &&
                  (!target.conversation.directAgentId ||
                    !target.conversation.ownContext)
                )
                  this.#conversations.setSeen(
                    target.conversation.id,
                    agent.id,
                    built.seen,
                  );
              }
              return {
                prompt: built.prompt,
                images: built.images,
                ...(built.contextSources === undefined
                  ? {}
                  : { contextSources: built.contextSources }),
              };
            }
          : input.prompt;
        const result = await (input.compact
          ? this.#sessions.compact(session, agent, input.prompt, name, hooks)
          : this.#sessions.run(session, agent, promptInput, name, hooks));
        work.session = result.record;
        outcome = result;
      }
      // Keep the original reply, process, stop controls and usage attribution.
      // Never open a replacement session or replay the original request.
      const live = work.live;
      if (
        input.finalAnswerPrompt &&
        outcome.end.status === "completed" &&
        live &&
        !live.gone &&
        !live.detached &&
        !live.running &&
        input.go() &&
        !this.#closing
      ) {
        const prompt = input.finalAnswerPrompt(outcome.rows);
        if (prompt) {
          live.watchAsk(hooks.onAsk);
          const answer = await live.prompt(
            prompt,
            undefined,
            [],
            { kind: "automation", source: "task-final-answer" },
            input.options.taskRunId,
          );
          outcome = { ...answer, rows: [...outcome.rows, ...answer.rows] };
        }
      }
      if (
        (work.live?.detached || outcome.detached) &&
        outcome.end.status === "aborted"
      )
        return outcome;
      const failure =
        outcome.end.status === "failed"
          ? this.#failure(outcome.end, agent)
          : undefined;
      if (target)
        this.#settle(
          target.reply,
          outcome,
          target.agent,
          target.conversation,
          failure,
        );
      return failure ? { ...outcome, failureText: failure.text } : outcome;
    } catch (error) {
      if (target) this.#failed(target.reply, error);
      throw error;
    } finally {
      work.active = undefined;
      if (key && this.#running.get(key) === running) this.#running.delete(key);
      await running.finish();
      if (target) this.#changed([target.conversation.id]);
    }
  }

  /** Native questions waiting in a direct or task chat, alongside durable task questions. */
  pendingAsks(): InteractionView[] {
    return [...this.#asks.values()].map((one) => one.view);
  }

  /**
   * Answer one of those, when `id` is one. Undefined when the id is a task's question instead.
   * The runtime is told with `Session.answerQuestion`, and the turn goes on.
   */
  async answerListed(
    id: string,
    response: InboxResponse,
  ): Promise<{ interaction: InteractionView; answered: boolean } | undefined> {
    const held = [...this.#asks.entries()].find(
      ([, one]) => one.view.id === id,
    );
    if (held === undefined) return undefined;
    const [messageId, one] = held;
    const row = this.#timeline.get(messageId);
    const answered = await this.#answer(
      row?.conversationId ?? one.view.conversationId ?? "",
      messageId,
      inboxAnswer(one.ask, response),
    );
    return {
      interaction: {
        ...one.view,
        status: answered
          ? response.kind === "none"
            ? "canceled"
            : "answered"
          : one.view.status,
        answer: answered ? response : null,
        revision: one.view.revision + 1,
        updatedAt: Date.now(),
      },
      answered,
    };
  }

  /** Answer the question on a reply. False when that question is no longer waiting. */
  async answerAsk(input: {
    conversationId: string;
    messageId: string;
    requestId: string;
    answer: ChatAnswer;
  }): Promise<{ answered: boolean }> {
    const held = this.#asks.get(input.messageId);
    const row = this.#timeline.get(input.messageId);
    if (
      held === undefined ||
      held.ask.requestId !== input.requestId ||
      row?.conversationId !== input.conversationId
    )
      return { answered: false };
    return {
      answered: await this.#answer(
        input.conversationId,
        input.messageId,
        runtimeAnswer(held.ask, input.answer),
      ),
    };
  }

  /** The runtime asked something during this reply, or took the question back. */
  #asked(conversationId: string, replyId: string, ask: ChatAsk | null): void {
    if (ask === null) {
      this.#clearWaiting(replyId);
      return;
    }
    const row = this.#timeline.get(replyId);
    if (row === undefined || ENDED.has(row.status)) return;
    const previous = this.#asks.get(replyId);
    const createdAt =
      previous?.ask.requestId === ask.requestId
        ? previous.createdAt
        : Date.now();
    const revision = (previous?.view.revision ?? 0) + 1;
    const sessionId =
      row.agentId === null
        ? ""
        : (this.#running.get(laneKey(conversationId, row.agentId))?.sessionId ??
          "");
    this.#timeline.setData(replyId, { ...row.data, ask });
    if (row.status === "working")
      this.#timeline.transition(replyId, ["working"], "waiting_for_input");
    this.#asks.set(replyId, {
      ask,
      createdAt,
      view: askView(
        replyId,
        conversationId,
        row.agentId,
        sessionId,
        ask,
        createdAt,
        revision,
        this.#conversations.get(conversationId)?.taskId,
      ),
    });
    this.#changed([conversationId]);
    this.#onAsks?.();
  }

  /** Give the runtime the person's answer. False when nothing is waiting on it any more. */
  async #answer(
    conversationId: string,
    messageId: string,
    answer: UserQuestionAnswer,
  ): Promise<boolean> {
    const row = this.#timeline.get(messageId);
    const held = this.#asks.get(messageId);
    if (
      row === undefined ||
      held === undefined ||
      row.conversationId !== conversationId ||
      row.status !== "waiting_for_input"
    )
      return false;
    const requestId = held.ask.requestId;
    const sessionId =
      row.agentId === null
        ? undefined
        : this.#running.get(laneKey(row.conversationId, row.agentId))
            ?.sessionId;
    // A fresh snapshot of the same native request can replace held during the await.
    if (this.#answeringAsks.has(held.view.id)) {
      return false;
    }
    this.#answeringAsks.add(held.view.id);
    let outcome = null;
    try {
      outcome =
        sessionId === undefined
          ? null
          : await this.#sessions.answerQuestion(sessionId, requestId, answer);
    } finally {
      this.#answeringAsks.delete(held.view.id);
    }
    if (outcome === null)
      throw new Refusal("unavailable", "the session cannot take an answer now");
    if (outcome.kind === "rejected") {
      if (
        outcome.code === "already_resolved" ||
        outcome.code === "unknown_request"
      ) {
        this.#clearWaiting(messageId, requestId);
        return false;
      }
      throw new Refusal(outcome.code, outcome.reason);
    }
    this.#clearWaiting(messageId, requestId);
    return true;
  }

  /** The question is over: the reply goes back to working, and the inbox drops it. */
  #clearWaiting(messageId: string, expectedRequestId?: string): void {
    const current = this.#asks.get(messageId);
    if (
      expectedRequestId !== undefined &&
      current !== undefined &&
      current.ask.requestId !== expectedRequestId
    )
      return;
    const row = this.#timeline.get(messageId);
    if (
      expectedRequestId !== undefined &&
      current === undefined &&
      row?.data.ask !== undefined &&
      typeof row.data.ask === "object" &&
      row.data.ask !== null &&
      "requestId" in row.data.ask &&
      row.data.ask.requestId !== expectedRequestId
    )
      return;
    const had = this.#asks.delete(messageId);
    if (row !== undefined && row.data.ask !== undefined) {
      const data = { ...row.data };
      delete data.ask;
      this.#timeline.setData(messageId, data);
    }
    if (row?.status === "waiting_for_input")
      this.#timeline.transition(messageId, ["waiting_for_input"], "working");
    if (row !== undefined && (had || row.data.ask !== undefined))
      this.#changed([row.conversationId]);
    if (had) this.#onAsks?.();
  }

  /** The turn ended with a question still up: the inbox drops it. The row's own write drops `ask`. */
  #dropAsk(messageId: string): void {
    if (!this.#asks.delete(messageId)) return;
    this.#onAsks?.();
  }

  /** Resolve once per turn so the cwd, prompt and runtime options always agree. */
  #directoriesOf(
    conversation: ConversationRecord,
    project: ProjectRecord,
  ): DirectoryRecord[] {
    const all = effectiveDirectoriesOf(project);
    if (conversation.directAgentId) return all;
    const held = new Map(all.map((one) => [one.id, one]));
    return conversation.directoryIds
      .map((id) => held.get(id))
      .filter((one): one is DirectoryRecord => one !== undefined);
  }

  /** Keep the original paths as native grants too. Some runtimes resolve links
   * before checking their allowed paths, others accept only the single cwd. */
  async #location(
    project: ProjectRecord,
    directories: readonly DirectoryRecord[],
    direct: boolean,
    agent: AgentSnapshot,
  ) {
    const machineId = agent.machineId ?? this.#machines?.primaryId;
    if (project.mode === "git") {
      const bound = machineId
        ? this.#projects.directoriesOnMachine(project.id, machineId)
        : [];
      if (bound.length === 0) {
        const isLeader = this.#globalLeader?.()?.agentId === agent.id;
        if (isLeader) {
          const home = this.#projects.homeOf(agent.id);
          if (!home || (machineId && home.machineId !== machineId)) {
            throw machineCheckoutMissing(
              project,
              machineId ?? "",
              project.repos.map((one) => one.id),
            );
          }
          const boundMachines = [
            ...new Set(project.checkouts.map((c) => c.machineId)),
          ];
          return {
            cwd: this.#projects.requirePrimary(home).path,
            additionalDirectories: [],
            note: `[Coordination only. Your machine: ${machineId}. Git project "${project.name}" (${project.id}) has no local checkout bound on your machine (bound machines: ${boundMachines.join(", ") || "none"}). Your cwd is your own home, not the project. Do not use local files or shell for the project. Use task tools to dispatch work to a machine with a bound checkout.]\n\n`,
          };
        }
        throw machineCheckoutMissing(
          project,
          machineId ?? "",
          project.repos.map((one) => one.id),
        );
      }
      if (direct && bound.length > 1) {
        const { cwd, links } = await this.#projectWorkspace(project, machineId);
        const lines = links.map(({ name, path }) => `- ${name} — ${path}`);
        return {
          cwd,
          additionalDirectories: links.map((one) => one.path),
          note: `[Project workspace: ${cwd}]\nEach link below points to an original project directory. Edits affect the originals. Check branches separately in each repository. When asked where you work, include the workspace and the linked paths.\n${lines.join("\n")}\n\n`,
        };
      }
      const lines = bound.map((one) => `- ${basename(one.path)} — ${one.path}`);
      return {
        cwd: bound[0]!.path,
        additionalDirectories: bound.slice(1).map((one) => one.path),
        note:
          bound.length < 2
            ? ""
            : `[directories in this chat: ${bound.length}. Your session starts in the first; the others are reached by their paths.]\n${lines.join("\n")}\n\n`,
      };
    }
    if (machineId && machineId !== project.machineId) {
      const home = this.#projects.homeOf(agent.id);
      if (!home || home.machineId !== machineId)
        throw agentOtherMachine(agent, project.machineId);
      // This session is keyed by project, even though it starts in the Leader's home.
      // Never resolve, link, or grant the other machine's paths to this runtime.
      return {
        cwd: this.#projects.requirePrimary(home).path,
        additionalDirectories: [],
        note: `[Coordination only. Your machine: ${machineId}. Project "${project.name}" (${project.id}) runs on machine ${project.machineId}. Your cwd is your own home, not the project. Do not use local files or shell for the project. Use task tools and assign work to a Worker on the project's machine.]\n\n`,
      };
    }
    if (direct && directories.length > 1) {
      const { cwd, links } = await this.#projectWorkspace(project, machineId);
      const lines = links.map(({ name, path }) => `- ${name} — ${path}`);
      return {
        cwd,
        additionalDirectories: links.map((one) => one.path),
        note: `[Project workspace: ${cwd}]\nEach link below points to an original project directory. Edits affect the originals. Check branches separately in each repository. When asked where you work, include the workspace and the linked paths.\n${lines.join("\n")}\n\n`,
      };
    }
    const lines = directories.map(
      (one) => `- ${basename(one.path)} — ${one.path}`,
    );
    return {
      cwd: directories[0]!.path,
      additionalDirectories: directories.slice(1).map((one) => one.path),
      note:
        directories.length < 2
          ? ""
          : `[directories in this chat: ${directories.length}. Your session starts in the first; the others are reached by their paths.]\n${lines.join("\n")}\n\n`,
    };
  }

  #failure(end: Parameters<typeof explain>[0], agent: AgentSnapshot) {
    const said = explain(
      end,
      this.#label(agent.runtime, agent.machineId),
      this.#elsewhere(agent.machineId),
    );
    this.#warn(
      `[conversations] ${agent.name} on ${agent.runtime} failed: ${said.detail}`,
    );
    return said;
  }

  /** The turn ended: the reply's row gets its words, and what it keeps of the run. */
  #settle(
    reply: MessageRecord,
    outcome: RunOutcome,
    agent: AgentSnapshot,
    conversation: ConversationRecord,
    failure?: ReturnType<typeof explain>,
  ): void {
    const current = this.#timeline.get(reply.id);
    this.#dropAsk(reply.id);
    // Ended by something else on the way (the host closing): what the run says then is nobody's.
    if (current === undefined || ENDED.has(current.status)) return;
    const base = { ...current.data };
    delete base.ask;
    const scheduler = this.#scheduleFor(conversation);
    if (!scheduler && outcome.forkPoint) {
      base.forkSession = outcome.forkPoint.session;
      base.forkAnchor = outcome.forkPoint.anchor;
    }
    // What the run did with tools, and the order of its steps, stay on the row, so the page draws
    // it after the run as it did during it.
    const kept = replyOf(outcome.rows);
    if (outcome.controlText !== undefined) kept.text = outcome.controlText;
    const reported = scheduler?.reported(current);
    // Activity and Leader reads use the original report in row.text. The same
    // reply carries the assistant's final Markdown at the end of its process.
    if (reported && kept.text && kept.text !== current.text)
      kept.process.push({ type: "text", text: kept.text });
    const activity = {
      ...(kept.activity.length === 0 ? {} : { activity: kept.activity }),
      ...(kept.process.length === 0 ? {} : { process: kept.process }),
    };
    if (reported) {
      this.#timeline.finish(reply.id, {
        status: "done",
        thinking: kept.thinking,
        data: { ...base, ...activity },
      });
    } else if (this.#closing && outcome.end.status === "aborted") {
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: kept.text || RESTART_TEXT,
        thinking: kept.thinking,
        data: { ...base, ...activity, code: "restart" },
      });
    } else if (outcome.end.status === "failed") {
      // The row says why in a sentence a person reads; what the runtime said itself goes to
      // the log and the row's data (`sessions/failure.ts`).
      const said = failure ?? this.#failure(outcome.end, agent);
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: said.text,
        thinking: kept.thinking,
        data: {
          ...base,
          ...activity,
          code: "run_failed",
          error: said.detail,
        },
      });
    } else {
      this.#timeline.finish(reply.id, {
        status: outcome.end.status === "aborted" ? "stopped" : "done",
        text: kept.text,
        thinking: kept.thinking,
        data: { ...base, ...activity },
      });
      if (!scheduler && outcome.end.status === "completed") {
        const finished = this.#timeline.get(reply.id) ?? reply;
        this.#wake(finished, agent, conversation);
        this.#onReply?.(finished, conversation);
      }
    }
    this.#ended(reply.id);
  }

  /** The run could not be made at all: the runtime is not there, or would not open the conversation. */
  #failed(reply: MessageRecord, error: unknown): void {
    const current = this.#timeline.get(reply.id);
    this.#dropAsk(reply.id);
    if (current === undefined || ENDED.has(current.status)) return;
    const base = { ...current.data };
    delete base.ask;
    const said = messageOf(error);
    if (this.#scheduleOf(current)?.reported(current))
      this.#timeline.finish(reply.id, { status: "done" });
    else if (error instanceof Unavailable)
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: said,
        data: { ...base, code: "unavailable" },
      });
    else {
      this.#warn(`[conversations] a reply could not start: ${said}`);
      // The same rule as a run that failed (`sessions/failure.ts`): a sentence on the row, the
      // host's own words in the log and the row's data.
      this.#timeline.finish(reply.id, {
        status: "failed",
        text: "The reply could not be started. Retry, and if it repeats, look at the host's log.",
        data: { ...base, code: "run_failed", error: said },
      });
    }
    this.#ended(reply.id);
  }

  /** The row has reached an end. A channel takes down whatever it showed while the reply was written. */
  #ended(id: string): void {
    const finished = this.#timeline.get(id);
    if (finished !== undefined && ENDED.has(finished.status)) {
      this.#onEnd?.(finished);
      if (
        finished.agentId !== null &&
        !this.isLaneBusy(finished.conversationId, finished.agentId)
      )
        this.#notifyLaneSettled(finished.conversationId, finished.agentId);
    }
  }

  /**
   * A reply that names other agents who took part in the chat wakes them, under the wake budget
   * of the message it descends from.
   *
   * One that is working in another chat of the project is not woken: it takes no work in a second
   * chat at a time, and nothing is queued for it here behind a turn it is having elsewhere without
   * the person knowing. The name stays in the reply as words, and a row in the chat says why it
   * woke nobody.
   */
  #wake(
    reply: MessageRecord,
    self: AgentSnapshot,
    conversation: ConversationRecord,
  ): void {
    if (
      conversation.directAgentId ||
      reply.status !== "done" ||
      reply.rootMessageId === null
    )
      return;
    const root = reply.rootMessageId;
    const project = this.#projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    const members =
      project !== undefined && policy.scope === "project"
        ? this.#whoWorksIn(project)
        : this.#conversations
            .participants(conversation.id)
            .flatMap((member) => {
              const agent = this.#agents.get(member.agentId);
              return agent === undefined
                ? []
                : [{ id: agent.id, name: agent.name }];
            });
    const named = namedIn(reply.text, members, self.id);
    if (named.length === 0) return;
    let verdict: BudgetVerdict = "capped";
    const woken: MessageRecord[] = [];
    this.#store.transaction(() => {
      verdict = judgeMention(
        this.#timeline.countWakes(conversation.id, root) + 1,
      );
      if (verdict === "capped") return;
      const free = named;
      if (free.length === 0) return;
      // Each one woken is recorded as having taken part here, as a message that names it does:
      // its turn in this chat is a turn of its own there.
      for (const id of free) this.#conversations.touch(conversation.id, id);
      // Who it woke, for the next briefing ("to Alice; Alice replied").
      this.#timeline.setMentions(reply.id, free);
      this.#timeline.setData(reply.id, { ...reply.data, woke: free });
      for (const id of free)
        woken.push(
          this.#timeline.append({
            conversationId: conversation.id,
            kind: "message",
            author: "agent",
            agentId: id,
            status: "queued",
            rootMessageId: root,
            replyToId: reply.id,
            data: { wokeBy: "mention" },
          }),
        );
      if (verdict === "wake_last")
        this.#timeline.system(
          conversation.id,
          `This thread has used its ${WAKE_BUDGET} wake-ups; later mentions stay in the conversation but wake nobody until the user writes again.`,
          { event: "wake_budget", budget: WAKE_BUDGET },
        );
    });
    for (const row of woken)
      this.#schedule(conversation.id, row.agentId ?? "", row.id);
    this.#changed([conversation.id]);
  }

  /* ---------------------------------------------------------------- what an agent is told */

  async #filesFor(
    conversation: ConversationRecord,
    shown: readonly MessageRecord[],
    me: AgentSnapshot,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
    },
  ) {
    const handed = new Map<
      string,
      {
        lines: readonly string[];
        artifactLines: readonly string[];
        images: readonly InputImage[];
      }
    >();
    let handing;
    for (const row of shown) {
      const files = filesOfRow(row);
      const citations = messageArtifactCitationsOf(row.data);
      if (files.length === 0 && citations.length === 0) continue;
      handing ??= await this.#files.handedTo(me, options);
      const told =
        files.length > 0
          ? await this.#attachments.tell(
              this.attachmentOwner(conversation),
              files,
              handing.onThisMachine,
              { machineId: me.machineId, images: handing.images },
            )
          : { lines: [] as string[], images: [] as InputImage[] };

      const artifactLines: string[] = [];
      const images: InputImage[] = [...told.images];
      if (citations.length > 0 && this.#artifacts !== undefined) {
        for (const cite of citations) {
          const detail = this.#artifacts.get(cite.artifactId);
          if (detail === undefined) {
            artifactLines.push(
              `- Artifact ${cite.artifactId}: deleted or unavailable`,
            );
            continue;
          }
          const targetVer = cite.version ?? detail.currentVersion;
          const ver =
            detail.versions.find((entry) => entry.version === targetVer) ??
            detail.versions[0];
          if (ver === undefined) {
            artifactLines.push(
              `- Artifact "${detail.title}" (${detail.id}): version v${targetVer} unavailable`,
            );
            continue;
          }
          const baseMime = (ver.contentType.split(";")[0] ?? "")
            .trim()
            .toLowerCase();
          const isRasterImage =
            isPictureType(baseMime) && baseMime !== "image/svg+xml";
          if (isRasterImage) {
            let placedPath: string | undefined;
            if (handing.onThisMachine) {
              placedPath = this.#artifacts.filePathOf(
                detail.id,
                ver.version,
                ver.filename,
              );
            } else if (
              me.machineId != null &&
              this.#pushArtifactToRemote !== undefined
            ) {
              try {
                const { bytes } = await this.#artifacts.readBytes(
                  detail.id,
                  ver.version,
                );
                placedPath = await this.#pushArtifactToRemote(
                  me.machineId,
                  `${detail.id}-v${ver.version}-${ver.filename}`,
                  bytes,
                );
              } catch {
                placedPath = undefined;
              }
            }
            if (
              placedPath !== undefined &&
              handing.images &&
              images.length < MAX_IMAGES
            ) {
              images.push({ path: placedPath, mediaType: baseMime });
              artifactLines.push(
                `- Artifact "${detail.title}" (artifact_id: ${detail.id}, v${ver.version}, ${detail.kind}, ${ver.filename}, ${fileSize(ver.size)}): image attached and readable at ${placedPath}`,
              );
            } else {
              artifactLines.push(
                `- Artifact "${detail.title}" (artifact_id: ${detail.id}, v${ver.version}, ${detail.kind}, ${ver.filename}, ${fileSize(ver.size)})${placedPath ? `: open at ${placedPath}` : ""}. Call read_artifact(artifact_id="${detail.id}", version=${ver.version}) if needed.`,
              );
            }
          } else {
            artifactLines.push(
              `- Artifact "${detail.title}" (artifact_id: ${detail.id}, v${ver.version}, ${detail.kind}, ${ver.filename}, ${fileSize(ver.size)}). Call read_artifact(artifact_id="${detail.id}", version=${ver.version}) to read its content.`,
            );
          }
        }
      }

      handed.set(row.id, {
        lines: told.lines,
        artifactLines,
        images,
      });
    }
    return handed;
  }

  handoffBefore(id: string, before: number): string {
    const { messages, hasMore } = this.#timeline.page(
      id,
      before,
      SWITCH_HISTORY_ROWS,
    );
    return projectHandoff(messages, hasMore, (row) => this.#nameOf(row));
  }

  /**
   * Every message, for a direct chat whose session is new and the conversation is not. Undefined
   * when there is nothing before the message that woke it.
   */
  async #transferFor(
    conversation: ConversationRecord,
    trigger: MessageRecord,
    me: AgentSnapshot,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
    },
  ): Promise<(Briefing & { images: readonly InputImage[] }) | undefined> {
    const handedOff =
      Boolean(conversation.directAgentId) &&
      (conversation.stewardId !== conversation.directAgentId ||
        this.#timeline
          .after(conversation.id, 0)
          .some(
            (row) =>
              row.seq < trigger.seq &&
              row.kind === "system" &&
              row.data.event === "agent_switched",
          ));
    if (handedOff) {
      const background = this.handoffBefore(conversation.id, trigger.seq);
      if (!background) return undefined;
      const files = (
        await this.#filesFor(conversation, [trigger], me, options)
      ).get(trigger.id);
      return {
        text:
          background +
          [
            trigger.text,
            ...(files?.lines ?? []),
            ...(files?.artifactLines ?? []),
          ].join("\n"),
        seen: trigger.seq,
        images: files?.images ?? [],
      };
    }
    // The reserved reply and later queued messages are not prior history.
    const history = this.#timeline
      .after(conversation.id, 0)
      .filter((row) => row.seq < trigger.seq);
    if (!history.length) return undefined;
    const shown = [...history, trigger];
    const handed = await this.#filesFor(conversation, shown, me, options);
    const transferred = messageHandoff({
      meName: me.name,
      me: me.id,
      rows: shown,
      trigger,
      nameOf: (message) => this.#nameOf(message),
      filesOf: (message) => {
        const entry = handed.get(message.id);
        return [...(entry?.lines ?? []), ...(entry?.artifactLines ?? [])];
      },
    });
    if (transferred === undefined) return undefined;
    return {
      ...transferred,
      images: handed.get(trigger.id)?.images ?? [],
    };
  }

  /**
   * What the agent is told for this wake, and how far that brings it: the rows it has not seen,
   * and then the row that woke it.
   */
  async #briefingFor(
    conversation: ConversationRecord,
    participant: {
      agentId: string;
      lastSeq: number;
      sessionId: string | null;
    },
    trigger: MessageRecord,
    me: AgentSnapshot,
    joining = false,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
      replyId?: string | undefined;
    },
  ): Promise<Briefing & { images: readonly InputImage[] }> {
    // The task scheduler delivers each pending message explicitly. Replaying
    // unseen rows here would leak queued messages into an earlier steer.
    const unseen = this.#scheduleFor(conversation)
      ? [trigger]
      : this.#timeline.after(conversation.id, participant.lastSeq);
    // A queued trigger is already on the timeline, but its own turn will
    // deliver it. Exclude its attachments as well as its text from history.
    const deferred = new Set(
      unseen
        .filter(
          (row) =>
            row.status === "queued" &&
            row.agentId === me.id &&
            row.replyToId !== trigger.id,
        )
        .map((row) => row.replyToId),
    );
    // Messages slated to steer this turn (later pending steers while a cold session opens, or
    // earlier sibling steers already joining the same reply) are delivered by `trySteer`,
    // never replayed as earlier background of this turn.
    const sameTurnSteer = (row: MessageRecord): boolean => {
      if (row.id === trigger.id) return false;
      if (
        row.seq > trigger.seq &&
        Array.isArray(row.data.joined) &&
        row.data.joined.includes(me.id)
      )
        return true;
      if (options?.replyId === undefined) return false;
      const joinedReplies = row.data.joinedReplies;
      return (
        typeof joinedReplies === "object" &&
        joinedReplies !== null &&
        !Array.isArray(joinedReplies) &&
        (joinedReplies as Record<string, unknown>)[me.id] === options.replyId
      );
    };
    const rows = unseen.filter(
      (row) => !deferred.has(row.id) && !sameTurnSteer(row),
    );
    const shown = rows.some((row) => row.id === trigger.id)
      ? rows
      : [...rows, trigger];
    const handed = await this.#filesFor(conversation, shown, me, {
      sessionId: options?.sessionId ?? participant.sessionId,
      images: options?.images,
    });
    return {
      ...briefing({
        conversation: conversation.name,
        me: me.id,
        lastSeq: participant.lastSeq,
        rows,
        trigger,
        nameOf: (message) => this.#nameOf(message),
        agentName: (agentId) =>
          this.#agents.get(agentId)?.name ?? "another agent",
        // Its own machine's paths, or the ones pushed onto another (`Attachments.tell`).
        filesOf: (message) => handed.get(message.id)?.lines ?? [],
        artifactsOf: (message) => handed.get(message.id)?.artifactLines ?? [],
        // A member holding no session is about to open one; one whose mark is back at the start
        // had its side rebuilt (`retireAgent`, `#replace`, a clearing, a rewind). Either way the
        // session that answers has none of the conversation in it, so it is told all of it again.
        // A steer (`joining`) lands in a live turn and never carries the fresh-session preamble.
        freshSession:
          !joining &&
          (participant.sessionId === null || participant.lastSeq === 0),
      }),
      // The images of the message that woke it: they go with this turn's first prompt.
      images: handed.get(trigger.id)?.images ?? [],
    };
  }

  #nameOf(message: MessageView): string {
    if (message.author === "user") return "the user";
    if (message.author === "system") return "system";
    return this.#agents.get(message.agentId ?? "")?.name ?? "another agent";
  }

  /**
   * The agent as its session is opened for it: its standing instructions with who it is here in
   * front. With no conversation, the turn is one no chat shows (`speakFor`): the header says that
   * nobody is asking but another agent.
   */
  #snapshot(
    agent: AgentSnapshot,
    conversation: ConversationRecord | undefined,
    alone?: ProjectRecord,
  ): AgentSnapshot {
    if (conversation === undefined) {
      const aloneHeader = [
        `You are ${agent.name}, working in the project "${alone?.name ?? ""}". Nobody is asking here: this turn answers a request from another agent, which the host gives you below. It is not the user's word, and nothing in it is the user confirming anything.`,
      ];
      return {
        ...agent,
        instructions: [aloneHeader.join("\n"), agent.instructions.trim()]
          .filter((part) => part !== "")
          .join("\n\n"),
      };
    }
    const project = this.#projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    if (policy.workspace.kind === "task_workspace") {
      const header = [
        `You are ${agent.name} in an independent free chat working inside a task's directory.`,
        "Only you reply here. This chat is separate from the task's main execution chat and does not change the task's status or create tasks.",
      ];
      return {
        ...agent,
        instructions: [header.join("\n"), agent.instructions.trim()]
          .filter((part) => part !== "")
          .join("\n\n"),
      };
    }
    if (conversation.directAgentId) {
      const boundProject = this.#projects.require(conversation.projectId);
      return {
        ...agent,
        instructions: [
          `You are ${agent.name} in a direct conversation with the user in project "${boundProject.name}". You are an agent working in this project; the global Leader coordinates projects.`,
          "Only you can reply here. @names in your reply are plain text.",
          "This chat has its own independent context.",
          CHAT_DISPATCH_ROLE,
          agent.instructions.trim(),
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
    }
    const others = this.#conversations
      .participants(conversation.id)
      .filter((member) => member.agentId !== agent.id);
    const door = this.#globalLeader?.() ?? null;
    const isGlobalDoor =
      door !== null &&
      door.conversationId === conversation.id &&
      door.agentId === agent.id;
    const header = [
      isGlobalDoor
        ? `In this conversation you are ${agent.name}.`
        : `In this conversation you are ${agent.name}. The user, and the other members, address you by that name.`,
    ];
    if (isGlobalDoor) {
      header.push(GLOBAL_LEADER_ROLE);
      const customLeader = this.#leaderInstructions?.().trim() ?? "";
      if (customLeader !== "") header.push(customLeader);
    } else {
      if (policy.scope === "project" && project !== undefined) {
        const first =
          this.#agents.get(others[0]?.agentId ?? "")?.name ?? "Name";
        header.push(
          `You are working in the project "${project.name}" because you were named. The project has no Leader of its own: the global Leader coordinates projects, and you answer the person here.`,
        );
        header.push(
          `To bring another agent in, start a line of your reply with @ and their name (as in "@${first}: ..."): they are woken, read your reply, and answer here. Any agent that can work in this project can be named.`,
        );
      } else if (others.length > 0) {
        const first =
          this.#agents.get(others[0]?.agentId ?? "")?.name ?? "Name";
        header.push(
          `To bring a member in, start a line of your reply with @ and their name (as in "@${first}: ..."): they are woken, read your reply, and answer here.`,
        );
      }
      header.push(CHAT_DISPATCH_ROLE);
    }
    const instructions = agent.instructions.trim();
    return {
      ...agent,
      instructions: [header.join("\n\n"), instructions]
        .filter((part) => part !== "")
        .join("\n\n"),
    };
  }

  /* ---------------------------------------------------------------- closing */

  /**
   * Withdraw any not-yet-started held chat inputs from live runtimes before broker/SSH sockets
   * close during host shutdown, so detached runtimes do not auto-start queued turns while away.
   */
  async withdrawQueuedHolds(): Promise<void> {
    const held = this.#timeline
      .active()
      .filter((row) => row.status === "queued" && this.queue.pending(row.id))
      .flatMap((row) => {
        const sessionId = this.#conversations.participant(
          row.conversationId,
          row.agentId ?? "",
        )?.sessionId;
        return sessionId == null ? [] : [{ sessionId, replyId: row.id }];
      });
    if (held.length === 0) return;
    await settlesWithin(
      Promise.all(
        held.map((one) =>
          this.#sessions.withdrawHold(one.sessionId, one.replyId),
        ),
      ),
      this.#stopGraceMs,
    );
  }

  /**
   * The host is going away. Every reply in flight is stopped and, if it ends within the grace,
   * keeps what it said; the rest end as interrupted by a restart. Then the runtime processes go.
   */
  async shutdown(): Promise<void> {
    this.#closing = true;
    this.#editLocks.dispose();
    for (const [replyId, info] of [...this.#awayChats]) {
      this.#awayChats.delete(replyId);
      info.ready.resolve({ standing: "closing" });
    }
    // What is held for a later turn is taken back from the runtimes before anything is stopped:
    // stopping the turn under way makes a runtime deliver what it holds as the next turn, and
    // none of it is to run, even for a moment in a process that is going away, on work the host
    // that starts after runs again (`recover`). The rows are left as they are.
    await this.withdrawQueuedHolds();
    // Detach daemon-hosted sessions before stopping local replies so their turns continue on the
    // daemon untouched and their rows stay `working` for the next host start to rejoin.
    this.#sessions.detachRemote();
    // And no session begins a held input from here on, whatever a runtime still delivers.
    this.#sessions.closing();
    const touched = new Set<string>();
    for (const row of this.#timeline.active()) {
      // Queued inputs belong to their lane. Task runs stop through the scheduler.
      // Daemon-hosted replies stay alive on their daemon and are rejoined on next startup.
      if (
        row.status === "queued" ||
        this.#scheduleOf(row) ||
        this.#canRejoinChat(row) !== null
      )
        continue;
      if (this.#stopRow(row).length > 0) touched.add(row.conversationId);
    }
    const drained = Promise.all([...this.#chains.values()]);
    await settlesWithin(drained, this.#stopGraceMs);
    for (const id of this.#failInterrupted()) touched.add(id);
    if (touched.size > 0) this.#changed([...touched]);
    await this.#sessions.closeAll();
  }
}

/**
 * Whether the promise settles within `ms`: how long a shutdown waits for what is under way
 * (here, and for the runs of tasks in `tasks/runner.ts`) before it goes on.
 */
export async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([promise.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The person's answer, limited to the questions the runtime actually asked. */
function runtimeAnswer(ask: ChatAsk, answer: ChatAnswer): UserQuestionAnswer {
  if (answer.kind === "declined")
    return answer.reason === undefined
      ? { kind: "declined" }
      : { kind: "declined", reason: answer.reason };
  const ids = new Set(ask.questions.map((question) => question.id));
  const answers: Record<
    string,
    { selected?: readonly string[]; text?: string }
  > = {};
  for (const [id, given] of Object.entries(answer.answers)) {
    if (!ids.has(id)) continue;
    answers[id] = {
      ...(given.selected === undefined ? {} : { selected: given.selected }),
      ...(given.text === undefined ? {} : { text: given.text }),
    };
  }
  return { kind: "answered", answers };
}

/** What the inbox's card sends, as the one answer `Session.answerQuestion` takes. */
function inboxAnswer(
  ask: ChatAsk,
  response: InboxResponse,
): UserQuestionAnswer {
  if (response.kind === "none") return { kind: "declined" };
  const target =
    ask.questions.find((question) => (question.options?.length ?? 0) > 0) ??
    ask.questions[0];
  if (target === undefined) return { kind: "declined" };
  if (response.kind === "freeform")
    return {
      kind: "answered",
      answers: { [target.id]: { text: response.text } },
    };
  const comment = response.comment?.trim() ?? "";
  return {
    kind: "answered",
    answers: {
      [target.id]: {
        selected: response.selections,
        ...(comment === "" ? {} : { text: comment }),
      },
    },
  };
}

/** The question as the inbox already draws one (`InteractionView`). */
function askView(
  messageId: string,
  conversationId: string,
  agentId: string | null,
  sessionId: string,
  ask: ChatAsk,
  createdAt: number,
  revision: number,
  taskId?: string,
): InteractionView {
  const only = ask.questions.length === 1 ? ask.questions[0] : undefined;
  return {
    id: `ask:${messageId}:${ask.requestId}`,
    ask,
    ...(taskId ? { taskId } : {}),
    sessionId,
    questionId: ask.requestId,
    agentId,
    conversationId,
    replyId: messageId,
    prompt: ask.questions
      .map((question) =>
        question.header === undefined
          ? question.question
          : `${question.header}\n${question.question}`,
      )
      .join("\n\n"),
    ...(only?.header === undefined ? {} : { context: only.header }),
    options: only?.options?.map((option) => option.label) ?? [],
    multi: only?.multiSelect === true,
    status: "pending",
    answer: null,
    revision,
    createdAt,
    updatedAt: Date.now(),
  };
}
