/*
 * Sessions: an agent's side of a conversation, as its runtime holds it.
 *
 * A session is one runtime conversation (a Claude Code or Codex thread, reached through oar). The
 * host keeps what the runtime said in it (`session_entry`, in the clients' message shapes), and
 * what the runtime calls it (`native_id`), so the same conversation continues after a restart or
 * after an idle process was let go.
 *
 * - `Sessions` is the store and the door: which session holds a side of a conversation, opening
 *   one, and the sections a client reads (`core`, `transcript`, `usage`, `model`).
 * - `Live` is a runtime session that is open right now: one turn at a time, folded (`fold.ts`) into
 *   rows as it happens.
 *
 * What a session opens with, the effort asked for a thinking level, resuming, and letting an
 * idle process go.
 *
 * Each member session belongs to its conversation. The execution chat of a
 * task supplies the task id for MCP, usage and worktree cleanup. The source
 * chat that receives the report keeps its own independent session.
 *
 * An agent pinned to an SSH machine has its sessions there (`ssh/runtimes.ts`, the thin runtime):
 * the runtime session is the machine's daemon's, and what it says is streamed here and folded the
 * same way. Such a session is not this host's to end when the host stops: it is let go of
 * (`Live.detach`) and goes on there, and a host that starts again takes it up from where its
 * transcript stood (`rejoin`, by `remoteSeq`).
 */
import {
  installedSessionCapabilities,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
  type AnswerQuestionOutcome,
  type AvailableInstallation,
  type CommandEntry,
  type ContextBreakdown,
  type ContextUsage,
  type ControlOutcome,
  type DeliverResult,
  type Event,
  type GoalSetOptions,
  type GoalStatus,
  type InputImage,
  type InputOptions,
  type InputOrigin,
  type McpServer,
  type RawEvent,
  type RefusedSessionOptions,
  type Runtime,
  type Session,
  type SessionOptions,
  type SessionUsage,
  type TurnOutcome,
  type UserQuestionAnswer,
} from "@botiverse/oar";
import { userQuestionOf } from "@botiverse/oar/observe";
import {
  applyProfileEnvOverlay,
  bugReviewRuntimeOptions,
  leaderOptions,
  SessionWork,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import type { RemoteProfileRef } from "@yuki/remote/protocol";
import type { RuntimeProfiles } from "../runtime-profiles";
import { bridgeLocalMcpServers, bridgeLocalTools } from "../mcp/local-bridge";
import { mergeMcpServers, type SessionMcp } from "../mcp/session";
import type { LocalDaemon } from "../local-daemon";
import type {
  AgentMessage,
  AssistantMessage,
  ChatAsk,
  ChildView,
  ContextReading,
  GenerationRate,
  MemberSpend,
  NativeChildDetail,
  NativeChildStep,
  NativeChildView,
  RustSessionActivation,
  SessionBreakdownResult,
  ThinkingLevel,
  TranscriptSection,
  Usage,
  ViewCore,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { UNATTENDED_SESSION_MS } from "@yuki/remote/protocol";
import { rustAccelerationPromptNote } from "@yuki/remote/rust-acceleration";
import { layerfsSessionEnv } from "@yuki/reposcan";
import type { ProjectRustResolution } from "../rust-acceleration";
import type { AgentSnapshot } from "../agents";
import type { Wire } from "../pipe/wire-service";
import { charge, reconcileRequests } from "../usage/requests";
import { RETENTION_MS } from "../usage";
import {
  nativeUsage,
  effortFor,
  effortsFor,
  type Offering,
} from "@yuki/runtimes";
import { promptEvents } from "./prompt-events";
import { modelAskedFor } from "./model-id";
import { type RemoteRuntimes, type Taken, ThinRuntime } from "../ssh/runtimes";
import { messageOf, newId, type Row, type Store } from "../store";
import { publish } from "../wire";
import { aggregateSessionUsage } from "../usage/aggregate";
import { PriceCatalog } from "../usage/pricing";
import { ADHD_STYLE } from "../project-style";
import {
  buildHostContextSources,
  defaultRuntimeSupportsBreakdown,
  isValidContextBreakdown,
  parseStoredBreakdown,
  parseStoredContextSources,
  type BaselineLaunchSources,
  type StoredLaunchContextSources,
  type StoredSessionContextSources,
  type StoredTurnContextSources,
} from "./context-sources";
export type { StoredTurnContextSources };
import {
  detailFromPersisted,
  loadNativeChildRecord,
  loadNativeChildRecords,
  loadNativeChildViews,
  NativeChildren,
  saveNativeChildRecord,
  settlePersistedNativeChildren,
  splitNativeChildSteps,
  type NativeChildChange,
  type PersistedNativeChild,
} from "./native-children";
import { Children } from "./children";
import { cleanSessionTitle } from "../conversations/naming";
import { sessionCommands } from "./commands";
import { sessionTitle } from "./title";
import { restored, SessionContext, type ContextSaved } from "./context";
import {
  type ChargedBaseline,
  type UsageDelta,
  chargedBaselineUnreadable,
  Fold,
  parseChargedBaseline,
  type RunEnd,
} from "./fold";
import type { SessionTaskOutputSignal } from "../tasks/output";

/** Rows of a transcript a client is sent; older ones are paged for with `sessions.history`. */
const TRANSCRIPT_WINDOW = 200;

/** A picture is sent with a transcript up to this size; past it the view fetches it. */
const INLINE_IMAGE_CHARS = 200_000;

/** Maximum on-demand native subagent wire streams retained per host instance. */
export const MAX_CHILD_STREAMS = 64;

/** Revision token covering every step's `seq` so non-trailing updates are never missed. */
export function childStepsRevision(steps: readonly NativeChildStep[]): string {
  if (steps.length === 0) return "0";
  return `${steps.length}:${steps.map((step) => step.seq).join(",")}`;
}

/** An idle runtime's process is let go after this long; the next turn resumes the conversation. */
const IDLE_MS = UNATTENDED_SESSION_MS;

/** A stop the runtime does not confirm in this long ends the turn here, and the process with it. */
const ABORT_GRACE_MS = 15_000;

/** How long after its first output a generation in flight gets its first estimate. */
const FIRST_RATE_AFTER = 250;

/** The longest wait between two estimates of a generation in flight. */
const RATE_INTERVAL = 1_000;

/** What the runtime said about a message that makes it longer: text, a thought, a call's input. */
const OUTPUT: ReadonlySet<string> = new Set([
  "text_delta",
  "reasoning",
  "tool_call_started",
  "tool_call_input",
  "tool_call_input_delta",
]);

/** Rejections that mean there is no turn left to stop. */
const NOTHING_TO_STOP: ReadonlySet<string> = new Set([
  "no_active_turn",
  "runtime_exited",
  "disposed",
  "session_released",
]);

/**
 * A member uses a chat session. Naming is a separate short-lived turn. Only
 * pre-chat history without a project can still have the old task purpose.
 */
export type SessionPurpose = "chat" | "task" | "naming";

interface SessionTitles {
  afterTurn(record: SessionRecord, runId: string | null): Promise<void>;
  followsSession(record: SessionRecord): boolean;
  fromSession(record: SessionRecord, title: string): void;
}

export interface SessionRecord {
  id: string;
  agentId: string;
  /**
   * The conversation whose side this session is: a free chat's, an execution chat's, or a topic
   * forked from a reply. Null for an instance of an agent's context in a project, which belongs
   * to the project and the agent and to no one chat (`projectId`).
   */
  conversationId: string | null;
  /**
   * The project whose context this session is an instance of, with `agentId`: what the agent
   * learned in the project's chats, which every one of them shares. Null for a chat's own side.
   */
  projectId: string | null;
  /** Derived from the execution conversation, or the legacy owner during import. */
  taskId: string | null;
  purpose: SessionPurpose;
  runtime: string;
  /** What the runtime calls it; null until it opens. */
  nativeId: string | null;
  /** Last runtime-verified native session file path on its execution machine, when known. */
  nativeSessionFile?: string | null;
  /** Epoch milliseconds when `nativeSessionFile` was last verified by the runtime. */
  nativeFileVerifiedAt?: number | null;
  cwd: string;
  /**
   * The id the next launch passes to the CLI. A display name the runtime
   * reported is not stored here.
   */
  model: string | null;
  modelOverride?: string | null;
  /** The side moved to another runtime session; this one is only what was said. */
  retired: boolean;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  /** How full the model's context was when the runtime last said; null until it did. */
  context: ContextSaved | null;
  /**
   * On an SSH machine's session: the machine's record its transcript stands at, so that a host
   * taking the session up again folds nothing twice. Null on this machine's.
   */
  remoteSeq: number | null;
  /**
   * The chat the turn under way speaks in, for a session that is an instance of an agent's
   * context in a project and so no chat's own: what it spends and what it changes is said of
   * that chat (`spokeIn`). Not kept in the row; null for a chat's own session.
   */
  spokeIn?: string | null;
  /**
   * Last persisted cumulative usage baseline (`{ root?, total? }`) so resuming after an idle
   * release or host restart does not re-bill historical turns.
   */
  chargedUsage?: ChargedBaseline | null;
  /**
   * The session's kept `chargedUsage` is there and could not be read: what was counted before is
   * not known, which is not nothing having been. The next turn starts the count where the runtime
   * says it stands, counting nothing of the past again. Not kept in the row.
   */
  chargedUsageUnreadable?: boolean;
  usageSeq?: number | null;
}

const COLUMNS = `id, agent_id, conversation_id, project_id,
   CASE WHEN conversation_id IS NULL THEN task_id
     ELSE (SELECT COALESCE(c.task_id,c.bug_review_task_id) FROM conversation c WHERE c.id = session.conversation_id) END AS task_id,
   purpose, runtime, native_id, native_session_file, native_file_verified_at, cwd, model, model_override, retired, created_at, updated_at, last_seq, context_used, context_window, context_observed_at, context_model, context_compacted_at, context_reason, remote_seq, charged_usage, usage_seq`;

/** The host's tools of one task session, served over MCP: what a runtime session is opened with, and how to stop serving them. */
export interface TaskToolServer {
  server: Extract<McpServer, { type: "http" }>;
  close(): Promise<void>;
}

/** What a live session holds for its host tools and/or local credential-free stdio MCP bridges. */
interface SessionTools {
  server?: McpServer | undefined;
  close(): Promise<void>;
}

/**
 * The runtime could not be opened or could not take the turn: not installed, not signed in, or it failed to start.
 *
 * One with a `cause` wraps what the runtime said after a colon ("… could not open the session: spawn … ENOENT"):
 * those words are for the host's log, not for a timeline. One without is a sentence of the host's own.
 */
export class Unavailable extends Error {
  readonly code = "unavailable" as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "Unavailable";
  }
}

/** The runtime's process ended between turns: the session must be opened again. */
class Gone extends Error {
  constructor() {
    super("the runtime's process ended");
    this.name = "Gone";
  }
}

/** How a turn went, and everything the session gained while it was under way. */
export interface RunOutcome {
  /** A local command result, with no generated assistant turn. */
  controlText?: string;
  forkPoint?: { session: string; anchor: string };
  structuredOutput?: unknown;
  /** True when the turn was detached on host shutdown while continuing on an out-of-process daemon. */
  detached?: boolean;
  end: RunEnd;
  rows: AgentMessage[];
}

interface Turn {
  /** Antigravity emits a root usage update before the tools from a model response. */
  lookupWaveSeq?: number;
  forkPoint?: RunOutcome["forkPoint"];
  structuredOutput?: unknown;
  /** The run's own id, for as long as it runs. */
  id: string;
  fold: Fold;
  rows: AgentMessage[];
  done: Promise<RunEnd>;
  settle: (end: RunEnd) => void;
  /** Active task_run.id when this turn executes a task run, for direct usage attribution. */
  taskRunId: string | null;
}

/** A rough count of what a message holds: four characters a token. */
function estimateTokens(message: AssistantMessage): number {
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "thinking") chars += block.thinking.length;
    else if (block.type === "toolCall")
      chars += block.name.length + JSON.stringify(block.arguments).length;
  }
  return Math.ceil(chars / 4);
}

function recordOf(row: Row): SessionRecord {
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    conversationId: (row.conversation_id as string | null) ?? null,
    projectId: (row.project_id as string | null) ?? null,
    taskId: (row.task_id as string | null) ?? null,
    purpose: row.purpose as SessionPurpose,
    runtime: row.runtime as string,
    nativeId: (row.native_id as string | null) ?? null,
    nativeSessionFile:
      typeof row.native_session_file === "string"
        ? row.native_session_file
        : null,
    nativeFileVerifiedAt:
      row.native_file_verified_at === null ||
      row.native_file_verified_at === undefined
        ? null
        : Number(row.native_file_verified_at),
    cwd: row.cwd as string,
    model: (row.model as string | null) ?? null,
    ...(typeof row.model_override === "string"
      ? { modelOverride: row.model_override }
      : {}),
    retired: Number(row.retired) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastSeq: Number(row.last_seq),
    remoteSeq: (row.remote_seq as number | null | undefined) ?? null,
    chargedUsage: parseChargedBaseline(row.charged_usage),
    ...(chargedBaselineUnreadable(row.charged_usage)
      ? { chargedUsageUnreadable: true }
      : {}),
    usageSeq: typeof row.usage_seq === "number" ? row.usage_seq : null,
    context:
      row.context_observed_at === null || row.context_observed_at === undefined
        ? null
        : {
            model: String(row.context_model),
            used: (row.context_used as number | null) ?? null,
            window: (row.context_window as number | null) ?? null,
            observedAt: Number(row.context_observed_at),
            compactedAt: (row.context_compacted_at as number | null) ?? null,
            reason: (row.context_reason as ContextSaved["reason"]) ?? null,
          },
  };
}

/** What the row keeps of a reading, as parameters. */
function contextOf(saved: ContextSaved | null): (string | number | null)[] {
  return saved === null
    ? [null, null, null, null, null, null]
    : [
        saved.used,
        saved.window,
        saved.observedAt,
        saved.model,
        saved.compactedAt,
        saved.reason,
      ];
}

function endOf(outcome: TurnOutcome): RunEnd {
  if (outcome.kind === "completed") return { status: "completed" };
  if (outcome.kind === "aborted") return { status: "aborted" };
  return {
    status: "failed",
    error: `${outcome.failure}: ${outcome.reason}`,
    failure: outcome.failure,
    // Only a sign-in failure says which one it is.
    ...(outcome.failure === "auth" && outcome.credential !== undefined
      ? { credential: outcome.credential }
      : {}),
  };
}

/** Whether a failed resume means the runtime no longer has the conversation to continue. */
function isUnlistedResume(error: unknown): boolean {
  // Kept but held by another process is another matter, and not this one.
  return (
    error instanceof SessionNotFoundError ||
    (error instanceof SessionUnavailableError && error.reason === "archived")
  );
}

function exitText(event: Extract<Event, { kind: "exited" }>): string {
  const code = event.code === null ? "no exit code" : `code ${event.code}`;
  return event.reason === undefined
    ? `the runtime exited (${code})`
    : `the runtime exited (${code}): ${event.reason}`;
}

/**
 * Whether a turn of the session's own ended in what its stream says after `seq`: one that went
 * on while nobody read it, and is over now. A subagent's steps say nothing of the turn itself.
 * Synchronous, and nothing is left subscribed.
 */
function turnEndedIn(
  session: Session,
  seq: number | null,
  runtime: string,
): boolean {
  let ended = false;
  const off = promptEvents(
    session,
    runtime,
    (event) => {
      if (event.agentPath.length > 0 || event.sessionId !== session.id) return;
      if (event.kind === "turn_ended") ended = true;
    },
    // What the machine keeps after that record: replayed at the subscribing, and synchronous.
    { sessionId: session.id, afterSeq: seq ?? -1 },
  );
  off();
  return ended;
}

/**
 * Where a picture is too big to ride along: its bytes are said, not sent (`sessions.image` has it).
 */
function withoutPictures<T extends { type: string }>(parts: readonly T[]): T[] {
  return parts.map((part) => {
    if (part.type !== "image") return part;
    const picture = part as T & { data: string; bytes?: number };
    return picture.data.length <= INLINE_IMAGE_CHARS
      ? part
      : ({
          ...picture,
          data: "",
          bytes: Math.floor((picture.data.length * 3) / 4),
        } as T);
  });
}

/** A message as a client is sent it. */
function viewOf(message: AgentMessage): AgentMessage {
  if (message.role === "toolResult")
    return { ...message, content: withoutPictures(message.content) };
  if (message.role === "user" && Array.isArray(message.content))
    return { ...message, content: withoutPictures(message.content) };
  return message;
}

function viewRow(row: Row): ViewMessageRow {
  const message = JSON.parse(row.message as string) as AgentMessage;
  return {
    entryId: row.entry_id as string,
    seq: Number(row.seq),
    at: message.timestamp,
    message: viewOf(message),
  };
}

/** The model's own name out of an agent's `runtime:modelId`. */
function modelIdOf(model: string | null): string | null {
  if (model === null) return null;
  const cut = model.indexOf(":");
  return cut <= 0 ? model : model.slice(cut + 1);
}

/**
 * The id the next launch passes. A display name the runtime reported is not
 * one (`model-id.ts`); the agent's id is used instead, as Multica keeps the
 * configured id on `--model` and the label off it.
 */
function modelForLaunch(
  stored: string | null,
  agentModel: string | null,
): string | null {
  return modelAskedFor(stored) ?? modelAskedFor(modelIdOf(agentModel));
}

/** The session as the runtime's own session list shows it, so a person can tell whose it is. */
function sessionName(name: string): string {
  const clean = name.replaceAll("\0", "").trim();
  return clean === "" ? "Yuki" : clean.slice(0, 80);
}

/** What this runtime, at this version, refuses at open: what every version refuses and what this one adds. */
function refusalsOf(
  runtime: Runtime,
  installation: AvailableInstallation,
): RefusedSessionOptions {
  const declared = runtime.sessionCapabilities;
  // The helper reads only these members; its parameter asks for a `sessionCapabilities` that a
  // runtime built without `defineRuntime` may lack.
  return declared === undefined
    ? (runtime.refusedSessionOptions ?? {})
    : (installedSessionCapabilities(runtime as never, installation)
        .refusedSessionOptions ?? {});
}

/** Whether this runtime accepts stdio MCP entries at this installation (assumed true when undeclared). */
function supportsStdioMcp(
  runtime: Runtime,
  installation: AvailableInstallation,
): boolean {
  const transports = runtime.sessionCapabilities?.(installation)?.mcpTransports;
  return transports === undefined || transports.includes("stdio");
}

/**
 * Whether this runtime declares image support before opening a session: `true` (supported),
 * `false` (unsupported), or `undefined` (unknown until the session handshake establishes
 * `Session.capabilities.images`).
 */
function declaredImages(
  runtime: Runtime,
  installation?: AvailableInstallation,
): boolean | undefined {
  try {
    return runtime.sessionCapabilities?.(
      installation ?? ({} as AvailableInstallation),
    )?.images;
  } catch {
    return undefined;
  }
}

/**
 * Whether an opened session accepts image input. A runtime that declares `images: false` stays
 * false; otherwise the opened session's handshake (`session.capabilities.images`) is
 * authoritative, falling back to `declared === true` when the session reports no boolean.
 */
function sessionImages(
  session: Session,
  declared: boolean | undefined,
): boolean {
  if (declared === false) return false;
  if (typeof session.capabilities?.images === "boolean")
    return session.capabilities.images;
  return declared === true;
}

/** Claude's question tool requires an active host answer path. Groups,
 * reviewers and runtimes without that option keep their existing tools. */
export function disallowedToolsFor(
  runtime: string,
  refused: RefusedSessionOptions,
  hostQuestions = false,
): readonly string[] | undefined {
  if (runtime !== "claude") return undefined;
  if (refused.disallowedTools !== undefined) return undefined;
  if (hostQuestions && refused.userQuestions === undefined) return undefined;
  return ["AskUserQuestion"];
}

/** Parse a `toApp` native request record into a `ChatAsk` payload, when it is a user question. */
function questionOfRecord(record: RawEvent): ChatAsk | null {
  if (
    record.kind !== "request" ||
    record.direction !== "toApp" ||
    record.body.kind !== "native"
  )
    return null;
  const prompt = userQuestionOf(record.body.type, record.body.native);
  if (prompt === null) return null;
  return {
    requestId: record.id,
    questions: prompt.questions.map((question) => ({
      id: question.id,
      question: question.question,
      ...(question.header === undefined ? {} : { header: question.header }),
      ...(question.options === undefined
        ? {}
        : {
            options: question.options.map((option) => ({
              label: option.label,
              ...(option.description === undefined
                ? {}
                : { description: option.description }),
            })),
          }),
      multiSelect: question.multiSelect,
      allowOther: question.allowOther,
      secret: question.secret,
    })),
  };
}

/** The question a runtime→app request is, in the shape a reply row keeps (`data.ask`). */
function questionOf(session: Session, event: Event): ChatAsk | null {
  if (event.kind !== "app_request") return null;
  for (const record of session.records()) {
    if (record.kind !== "request" || record.id !== event.requestId) continue;
    if (record.direction !== "toApp" || record.body.kind !== "native")
      return null;
    const prompt = userQuestionOf(event.type, record.body.native);
    if (prompt === null) return null;
    return {
      requestId: event.requestId,
      questions: prompt.questions.map((question) => ({
        id: question.id,
        question: question.question,
        ...(question.header === undefined ? {} : { header: question.header }),
        ...(question.options === undefined
          ? {}
          : {
              options: question.options.map((option) => ({
                label: option.label,
                ...(option.description === undefined
                  ? {}
                  : { description: option.description }),
              })),
            }),
        multiSelect: question.multiSelect,
        allowOther: question.allowOther,
        secret: question.secret,
      })),
    };
  }
  return null;
}

/**
 * What an open still sends: the effort level, and the agent's instructions. A runtime can refuse
 * one of them only by answering so (`UnsupportedOptionError`, naming it), and the open is tried
 * again with that one left out (`#startSession`).
 */
interface Kept {
  effort: boolean;
  appendSystemPrompt: boolean;
  /** A direct chat lets the host answer the runtime's questions. Dropped when the open refuses it. */
  userQuestions: boolean;
  /** A direct chat enables native goals when the runtime accepts them. */
  goals: boolean;
  /** Stop processes the aborted turn started, when the runtime can. */
  endTurnProcessesOnAbort: boolean;
  /** Extra project directories, when the runtime accepts them. */
  additionalDirectories: boolean;
  /** Session-level environment overrides (e.g. Rust build acceleration), when the runtime accepts them. */
  env: boolean;
}

/** Where a held input landed when it was asked to go now. */
export type HeldLanding = "steered" | "prompted" | "queued" | "rejected";

/** What a live session reports of itself, read from the runtime's own folds. */
export interface SessionLedger {
  usage: SessionUsage;
  context: ContextUsage | null;
  /** Derived sessions besides the root (`Session.graph`). */
  children: number;
  /** Held input can be taken back (`Session.withdraw`). */
  canWithdraw: boolean;
}

/** The enqueueing caller keeps the outcome even if the session closes before delivery is read. */
export interface HeldTurn {
  readonly done: Promise<RunOutcome>;
}

/** One input held for a later turn (`Session.queue`), and the turn that delivers it. */
interface Hold extends HeldTurn {
  id: string;
  text: string;
  images: readonly InputImage[];
  origin?: InputOrigin;
  onStart?: (start: { runFrom: number; sessionId: string }) => void;
  onAsk?: (ask: ChatAsk | null) => void;
  turn?: Turn;
  settle: (outcome: RunOutcome) => void;
}

/** A runtime task as the member's step list draws it. */
interface ShownTask {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

const HELD_KINDS = new Set([
  "text_delta",
  "reasoning",
  "tool_call_started",
  "tool_call_input",
  "tool_call_ended",
  "turn_ended",
]);

const ACTIVE_WORK_KINDS = new Set<Event["kind"]>([
  "reasoning",
  "tool_call_started",
  "tool_call_input",
  "tool_call_input_delta",
  "tool_call_progress",
  "tool_call_ended",
  "compaction_started",
  "compaction_ended",
  "retry",
  "turn_active",
  "task_started",
  "task_updated",
  "task_ended",
]);

/** True when a session event indicates the agent is actively doing work in a turn. */
function isActiveWorkEvent(event: Event): boolean {
  if (event.kind === "text_delta") return event.text.length > 0;
  return ACTIVE_WORK_KINDS.has(event.kind);
}

/** What one turn of a conversation asks of the session it opens. */
export interface TurnOpen {
  /** Present only on the first open of a new chat copied from a native session. */
  forkFrom?: string;
  restrictFork?: boolean;
  forkThrough?: string;
  /** Structured requests run in their own short-lived session. */
  outputSchema?: SessionOptions["outputSchema"];
  /** A one-seat chat: open with `userQuestions: "host"` when the runtime accepts it. */
  hostQuestions?: boolean;
  /** A question the runtime asked during the turn, or null when it took the question back. */
  onAsk?: (ask: ChatAsk | null) => void;
  /** Other projects in the conversation, as directories the runtime may also use. */
  additionalDirectories?: readonly string[];
}

/** Turn options chosen by the caller. Runtime controls are wired by the engine. */
export interface TurnOptions extends Omit<TurnOpen, "onAsk"> {
  origin?: InputOrigin;
  /** Send an unwrapped runtime command. */
  verbatim?: boolean;
  /** Attribute usage to the scheduled run, when present. */
  taskRunId?: string | null;
  /**
   * The conversation this turn speaks in. A session an agent shares across a project's chats is
   * opened once and used from each of them: its tools, its usage and whatever it posts are
   * those of the chat of the turn under way, never of one opened earlier (`Live.chat`).
   */
  chat?: string;
  /**
   * The request of another agent this turn answers (`collab/`): the session's tools are given
   * it, and only a turn that answers one has `answer_request`.
   */
  request?: string;
  /** Structured host-injected context metadata recorded when this turn starts. */
  contextSources?: StoredTurnContextSources | undefined;
}

interface ProjectSessionSettings {
  rust: ProjectRustResolution;
  style: string;
}

interface LiveStart {
  nativeWorkPrefix?: Taken["nativeWorkPrefix"];
  replayFromSeq?: number | undefined;
  persistedNativeChildren?: readonly PersistedNativeChild[] | undefined;
  session: Session;
  resumed: boolean;
  leader?: boolean;
  instructed: boolean;
  fallbackStyle?: string;
  tools?: SessionTools | undefined;
  /** The machine's record the transcript stood at, for a session of an SSH machine taken up again. */
  skipBefore?: number | undefined;
  /** A turn is under way on the machine there: it is this host's from the first record replayed. */
  underWay?: boolean | undefined;
  /** The task run owning the rejoined turn, when a task run is taken up again. */
  taskRunId?: string | null | undefined;
  /** Unresolved `toApp` requests reported by the daemon on `session.attach` (may predate `skipBefore`). */
  pendingRequests?: readonly RawEvent[] | undefined;
  /** The runtime takes images (`capabilities.images`). Anything else is not handed one. */
  images?: boolean | undefined;
  /** A question the runtime asks the person during a turn (`TurnOpen.onAsk`). */
  onAsk?: ((ask: ChatAsk | null) => void) | undefined;
  /** The directories besides `cwd` the runtime opened with (`additionalDirectories`). */
  directories?: readonly string[] | undefined;
  rustSignature?: string | undefined;
  rustActivation?: RustSessionActivation | undefined;
  /** Isolated account profile bound when this live session was opened (null = host default). */
  profileId?: string | null | undefined;
}

interface LiveOptions extends LiveStart {
  record: SessionRecord;
  warn: (message: string) => void;
  onCommit: (
    live: Live,
    rows: AgentMessage[],
    fold: Fold,
    remoteSeq: number | null,
    requests: readonly UsageDelta[],
    taskRunId: string | null,
  ) => void;
  onChange: (live: Live) => void;
  persistedManualChildren?: readonly ChildView[] | undefined;
  onManualChildrenPersist?:
    | ((sessionId: string, views: readonly ChildView[]) => void)
    | undefined;
  onNativeChildChange?:
    | ((live: Live, change: NativeChildChange) => void)
    | undefined;
  onTaskOutput?: ((signal: SessionTaskOutputSignal) => void) | undefined;
  onEnd?: (live: Live, turn: Turn, end: RunEnd) => Promise<void>;
  onSpan?: (thread: string, span: string, run: string) => void;
  onIdle: (live: Live) => void;
  onContext: (live: Live, saved: ContextSaved) => void;
  onTitle?: ((record: SessionRecord, title: string) => void) | undefined;
  onCommands?:
    | ((
        record: SessionRecord,
        commands: readonly CommandEntry[],
        observedAt: string,
      ) => void)
    | undefined;
  /** The session is on an SSH machine or local SessionBroker; `closed` is told when the machine says it is over there. */
  remote?: boolean | undefined;
  /** True when the session lives on a draining older local SessionBroker generation. */
  draining?: boolean | undefined;
  /** Custom idle release timeout (defaults to `IDLE_MS`; shortened for draining broker generations). */
  idleMs?: number | undefined;
  /** Told of every session of the machine that is over there, by the machine's id of it and the reason (`ssh/runtimes.ts`, `onClosed`). */
  closed?:
    | ((handler: (sessionId: string, reason: string) => void) => () => void)
    | undefined;
  gapped?: ((handler: (sessionId: string) => void) => () => void) | undefined;
}

/**
 * A runtime session that is open: one turn at a time. What the runtime says is folded into rows
 * as it arrives and handed to `onCommit`; the turn's end is what `prompt` waits for.
 */
export class Live {
  /**
   * The conversation the turn under way speaks in (`TurnOptions.chat`): what the host's tools
   * served for this session resolve everything by. Null until a turn names one.
   */
  chat: string | null = null;
  /** The directories besides its own the runtime was opened with: a turn with others reopens it. */
  readonly directories: readonly string[];
  /** Signature of the Rust acceleration setting/binary this process was opened with. */
  readonly rustSignature: string;
  /** Actual Rust acceleration status observed when this session process opened. */
  readonly rustActivation: RustSessionActivation;
  /** Isolated account profile bound when this session process opened (null = host default). */
  readonly profileId: string | null;
  readonly nativeChildren: NativeChildren;
  readonly #work: SessionWork;

  /** Native turns and children may be working after our reply has settled. */
  get hasWork(): boolean {
    return (
      !this.#gone &&
      (this.running || this.children.busy || this.#work.busy(this.session))
    );
  }
  readonly children: Children;
  readonly record: SessionRecord;
  readonly session: Session;
  /** The conversation was continued, not begun. */
  readonly resumed: boolean;
  readonly leader: boolean;
  /** True when hosted on an older draining local SessionBroker generation. */
  readonly draining: boolean;
  readonly #idleMs: number;
  /** The agent's instructions were given to the runtime as a system prompt when it opened. */
  readonly instructed: boolean;
  /** Sent with the first accepted ordinary prompt if the runtime refused system instructions. */
  fallbackStyle: string;
  readonly #warn: (message: string) => void;
  readonly #onCommit: (
    live: Live,
    rows: AgentMessage[],
    fold: Fold,
    remoteSeq: number | null,
    requests: readonly UsageDelta[],
    taskRunId: string | null,
  ) => void;
  readonly #onChange: (live: Live) => void;
  readonly #onNativeChildChange:
    | ((live: Live, change: NativeChildChange) => void)
    | undefined;
  readonly #onTaskOutput:
    | ((signal: SessionTaskOutputSignal) => void)
    | undefined;
  readonly #onEnd:
    | ((live: Live, turn: Turn, end: RunEnd) => Promise<void>)
    | undefined;
  readonly #onSpan:
    | ((thread: string, span: string, run: string) => void)
    | undefined;
  readonly #replayedUsage: number;
  readonly #spans = new Set<string>();
  readonly #onIdle: (live: Live) => void;
  readonly #off: () => void;
  readonly #offFrames: (() => void) | undefined;
  /** The host's tools the session was opened with; they stop being served with it. */
  readonly #tools: SessionTools | undefined;
  /**
   * The machine's record the transcript stood at when this was taken up, on a session of an SSH
   * machine that a host starting again found there: what it said up to it is folded already, and
   * is not again. Null for a session opened here and now.
   */
  readonly #skipBefore: number | null;
  /** The machine's record said last, on a session of an SSH machine. */
  #remoteSeq: number | null;
  /**
   * The machine's record before the first that went into the message being written: while one is,
   * the transcript stands there, since what went into the message is in no row until it closes.
   */
  #beforeOpen: number | null;
  /** True only during synchronous cursor replay in the constructor; replayed text never triggers live output signals. */
  #replaying = false;
  /** Let go of without being ended: the host is stopping, and the session goes on where it is. */
  #detached = false;
  /** The turn taken up with the session (a host that started again): its end; null where none was under way. */
  #rejoined: Promise<RunOutcome> | null = null;
  /** The session is an SSH machine's (`ssh/runtimes.ts`): the host does not end it when it stops. */
  readonly remote: boolean;
  readonly #offClosed: (() => void) | undefined;
  readonly #offGap: (() => void) | undefined;
  #turn: Turn | undefined;
  /** The turn whose stop was asked (`abort`): it is stopped, not failed, however the machine ends it. */
  #stopping: Turn | undefined;
  /** The running token total baseline the last message was charged up to; persisted on `session`. */
  #charged: ChargedBaseline | undefined;
  /**
   * What was counted before is not known (`chargedUsage` kept and not readable): the next turn
   * starts the count where the runtime says it stands, and counts nothing of what it sums of the
   * past. Over as soon as a turn leaves a baseline that can be read.
   */
  #chargedUnknown = false;
  #model: string | null;
  #gone = false;
  #idle: ReturnType<typeof setTimeout> | undefined;
  /** How full the model's context is, as the runtime last said. */
  readonly #context: SessionContext;
  /** How fast the model writes: an estimate while a message is being written, else what the last one measured. */
  #rate: GenerationRate | null = null;
  #firstOutputAt: number | undefined;
  #lastOutputAt = 0;
  #nextEstimateAt = 0;
  /** The message being written that the rate is measured on. */
  #measuring: AssistantMessage | undefined;
  /**
   * The runtime takes images with a prompt. False, they are left out of it: handing them over is
   * what makes the prompt be refused, and the turn would fail for a picture.
   */
  readonly #images: boolean;
  /** Told when the runtime asks the person something, and when that ask is withdrawn. */
  #onAsk: ((ask: ChatAsk | null) => void) | undefined;
  /** The request the person is being asked about, while one is. */
  #asking: string | undefined;
  /** The full pending question payload, kept so a late-attached `watchAsk` (e.g. after rejoin) sees it immediately. */
  #pendingAsk: ChatAsk | null = null;
  /** Inputs held for a later turn, in the order they will run. */
  readonly #holds: Hold[] = [];
  /**
   * The process is being let go. A runtime delivers a held input as the next turn when the one
   * under way is stopped, and stopping that turn is the first thing letting go does: none that
   * starts now is begun here. What was held stays waiting for the host that starts after
   * (`Engine.recover`), instead of a turn begun on a host that is going away and lost.
   */
  #releasing = false;
  /** The turn that is delivering a held input, while one is. */
  #holdTurn: Turn | undefined;
  /** The runtime's native goal, when it has reported one. */
  #goal: {
    objective: string;
    status: string;
    tokenBudget?: number | null;
  } | null = null;
  /** Native tasks the runtime is tracking beside the turn. */
  readonly #tasks = new Map<string, ShownTask>();
  /** Executable slash commands last advertised by this live session (undefined until observed). */
  #commands: readonly CommandEntry[] | undefined;
  #commandsObservedAt: string | undefined;

  get availableCommands():
    | {
        readonly commands: readonly CommandEntry[];
        readonly observedAt: string;
      }
    | undefined {
    if (this.#commands === undefined || this.#commandsObservedAt === undefined)
      return undefined;
    return {
      commands: this.#commands,
      observedAt: this.#commandsObservedAt,
    };
  }

  #recordCommands(
    commands: readonly CommandEntry[],
    onCommands: (
      record: SessionRecord,
      commands: readonly CommandEntry[],
      observedAt: string,
    ) => void,
    receivedAt?: number,
  ): void {
    const observedAt = new Date(
      typeof receivedAt === "number" && Number.isFinite(receivedAt)
        ? receivedAt
        : Date.now(),
    ).toISOString();
    this.#commands = commands;
    this.#commandsObservedAt = observedAt;
    onCommands(this.record, commands, observedAt);
  }

  constructor(options: LiveOptions) {
    this.record = options.record;
    this.children = new Children(
      () => {
        this.#onChange(this);
        this.#armIdle();
      },
      {
        ...(options.persistedManualChildren === undefined
          ? {}
          : { persisted: options.persistedManualChildren }),
        ...(options.onManualChildrenPersist === undefined
          ? {}
          : {
              onPersist: (views) =>
                options.onManualChildrenPersist?.(options.record.id, views),
            }),
      },
    );
    this.#work = new SessionWork(options.record.runtime);
    this.nativeChildren = new NativeChildren(options.record.runtime, {
      reattaching: options.skipBefore !== undefined,
      replayFromSeq: options.replayFromSeq,
    });
    if (options.persistedNativeChildren?.length) {
      this.nativeChildren.hydrate(options.persistedNativeChildren);
    }
    this.directories = [...(options.directories ?? [])];
    this.rustSignature = options.rustSignature ?? "off";
    this.rustActivation = options.rustActivation ?? { status: "off" };
    this.profileId = options.profileId ?? null;
    this.#tools = options.tools;
    this.session = options.session;
    this.resumed = options.resumed;
    this.leader = options.leader === true;
    this.instructed = options.instructed;
    this.fallbackStyle = options.fallbackStyle ?? "";
    this.#skipBefore = options.skipBefore ?? null;
    this.#remoteSeq = options.skipBefore ?? null;
    this.#beforeOpen = options.skipBefore ?? null;
    this.remote = options.remote === true;
    this.draining = options.draining === true;
    this.#idleMs = options.idleMs ?? IDLE_MS;
    this.#images = options.images === true;
    this.#onAsk = options.onAsk;
    // Restore persisted baseline so resumed/reopened runtimes that report cumulative totals
    // across turns do not re-bill historical usage.
    // oar rebases Codex at session open. Reattaching to an existing SSH
    // process, in contrast, continues the same counter and sequence.
    this.#charged =
      options.record.runtime === "codex" && options.skipBefore === undefined
        ? undefined
        : (options.record.chargedUsage ?? undefined);
    // The machine tells of every session of its that is over, by the machine's id of it: of this
    // one's alone is something made. (Told of any one's, as this was, every session of the machine
    // took the first to end for its own end, and ended its turn as failed.)
    this.#offClosed = options.closed?.((sessionId, reason) => {
      if (sessionId === options.session.id) this.closed(reason);
    });
    this.#offGap = options.gapped?.((sessionId) => {
      if (sessionId === options.session.id) this.noteGap();
    });
    this.#warn = options.warn;
    this.#chargedUnknown =
      this.#charged === undefined &&
      options.record.chargedUsageUnreadable === true;
    if (this.#chargedUnknown)
      this.#warn(
        `[sessions] what was counted of ${options.record.id}'s usage before now could not be read: the next report is taken as where the count stands, and nothing before it is counted again`,
      );
    this.#onCommit = options.onCommit;
    this.#onSpan = options.onSpan;
    this.#onEnd = options.onEnd;
    this.#replayedUsage =
      options.skipBefore === undefined ? -1 : (options.record.usageSeq ?? -1);
    this.#onChange = options.onChange;
    this.#onNativeChildChange = options.onNativeChildChange;
    this.#onTaskOutput = options.onTaskOutput;
    this.#onIdle = options.onIdle;
    const record = options.record;
    this.#model = record.model;
    this.#context = new SessionContext({
      session: record.id,
      runtime: record.runtime,
      model: () => `${record.runtime}:${this.#model ?? "default"}`,
      saved: record.context,
      save: (saved) => options.onContext(this, saved),
    });
    // A session taken up again replays what the machine said since the transcript stood: the
    // turn under way there is this host's before the first of it arrives, or it would be read by
    // nobody (the replay is at the subscribing, and synchronous).
    const cursor =
      this.#skipBefore === null
        ? undefined
        : { sessionId: options.session.id, afterSeq: this.#skipBefore };
    if (cursor !== undefined && options.underWay === true)
      this.#rejoined = this.#outcome(this.#begin(options.taskRunId ?? null));
    // Claude Code's reading is in its turn's result frame: its frames are read, and before the
    // events oar read out of them (observers hear a record in the order they came). An instance
    // of an agent's context in a project is titled too: the title names the chat of the turn the
    // runtime titled it in (`Titles.chatOf`), not whichever chat was open first.
    const onTitle = record.purpose === "chat" ? options.onTitle : undefined;
    const onCommands =
      record.purpose === "chat" || record.purpose === "task"
        ? options.onCommands
        : undefined;
    if (onCommands && this.#skipBefore !== null) {
      let latest:
        | { commands: readonly CommandEntry[]; receivedAt: number }
        | undefined;
      for (const past of options.session.records()) {
        if (past.seq > this.#skipBefore) break;
        const cmds = sessionCommands(
          this.record.runtime,
          this.session.id,
          past,
        );
        if (cmds !== undefined)
          latest = { commands: cmds, receivedAt: past.receivedAt };
      }
      if (latest !== undefined)
        this.#recordCommands(latest.commands, onCommands, latest.receivedAt);
    }
    // An open/resume reply or startup notification may be the only frame with a title or
    // available commands. With no cursor oar only delivers future frames. Keep the separate
    // event stream at its existing position.
    const frameCursor =
      cursor ??
      (onTitle || onCommands
        ? { sessionId: options.session.id, afterSeq: -1 }
        : undefined);
    this.#offFrames =
      record.runtime === "claude" ||
      onTitle !== undefined ||
      onCommands !== undefined
        ? options.session.rawEvents((frame) => {
            // As below: a reader must not be taken down by what it told.
            try {
              if (this.#skipBefore !== null && frame.seq <= this.#skipBefore)
                return;
              if (this.record.runtime === "claude") this.#context.frame(frame);
              if (onTitle) {
                const title = sessionTitle(
                  this.record.runtime,
                  this.session.id,
                  frame,
                );
                if (title !== undefined) onTitle(this.record, title);
              }
              if (onCommands) {
                const cmds = sessionCommands(
                  this.record.runtime,
                  this.session.id,
                  frame,
                );
                if (cmds !== undefined)
                  this.#recordCommands(cmds, onCommands, frame.receivedAt);
              }
            } catch (error) {
              options.warn(
                `[sessions] reading a frame failed: ${messageOf(error)}`,
              );
            }
          }, frameCursor)
        : undefined;
    for (const event of options.nativeWorkPrefix ?? [])
      this.#observeWorkPrefix(event);
    this.#replaying = true;
    try {
      this.#off = promptEvents(
        options.session,
        record.runtime,
        (event) => {
          // An observer that throws is inside the runtime's reader: it must not take it down.
          try {
            this.#see(event);
          } catch (error) {
            options.warn(
              `[sessions] folding an event failed: ${messageOf(error)}`,
            );
          }
        },
        cursor,
        (event) => {
          try {
            this.#observeWork(event);
          } catch (error) {
            options.warn(
              `[sessions] reading session work failed: ${messageOf(error)}`,
            );
          }
        },
      );
    } finally {
      this.#replaying = false;
    }
    if (
      this.#turn !== undefined &&
      this.#pendingAsk === null &&
      options.pendingRequests !== undefined
    ) {
      for (let i = options.pendingRequests.length - 1; i >= 0; i--) {
        const req = options.pendingRequests[i];
        if (req === undefined) continue;
        const ask = questionOfRecord(req);
        if (ask !== null) {
          this.#asking = ask.requestId;
          this.#pendingAsk = ask;
          this.#onAsk?.(ask);
          break;
        }
      }
    }
    if (
      this.#turn !== undefined &&
      this.#asking === undefined &&
      this.#stopping !== this.#turn
    )
      this.#emitTaskOutput(this.#turn, "active");
    this.#armIdle();
  }

  /** The turn under way tells this when the runtime asks the person something. */
  watchAsk(handler: ((ask: ChatAsk | null) => void) | undefined): void {
    this.#onAsk = handler;
    if (handler !== undefined && this.#pendingAsk !== null) {
      handler(this.#pendingAsk);
    }
  }

  /** The runtime's native goal, once it has reported one. */
  nativeGoal(): {
    objective: string;
    status: string;
    tokenBudget?: number | null;
  } | null {
    return this.#goal;
  }

  async goalCommand(
    argument: string,
  ): Promise<{ objective: string } | { controlText: string }> {
    const goal = this.session.goal;
    if (!goal)
      throw new Unavailable("This session does not support native goals");
    function check(outcome: ControlOutcome) {
      if (outcome.kind !== "accepted") throw new Unavailable(outcome.reason);
    }
    const command = argument.toLowerCase();
    if (command === "clear") {
      check(await goal.clear());
      return { controlText: "Goal cleared" };
    }
    if (!command || command === "pause" || command === "resume") {
      check(await goal.read());
      const current = this.nativeGoal();
      if (!current) return { controlText: "No goal set" };
      let status = current.status;
      if (command) {
        status = command === "pause" ? "paused" : "active";
        check(
          await goal.set({
            objective: current.objective,
            status,
            ...(current.tokenBudget
              ? { tokenBudget: current.tokenBudget }
              : {}),
          }),
        );
      }
      const budget = current.tokenBudget
        ? " · " + current.tokenBudget + " tokens"
        : "";
      return { controlText: current.objective + " · " + status + budget };
    }
    const budget = /^--tokens\s+(\d+)\s+(.+)$/i.exec(argument);
    if (
      /^--tokens(?:\s|$)/i.test(argument) &&
      (!budget ||
        !Number.isSafeInteger(Number(budget[1])) ||
        Number(budget[1]) < 1)
    )
      throw new Unavailable(
        "Use /goal --tokens <positive integer> <objective>",
      );
    const objective = budget?.[2] ?? argument;
    check(
      await goal.set({
        objective,
        status: "active",
        ...(budget ? { tokenBudget: Number(budget[1]) } : {}),
      }),
    );
    return { objective };
  }

  /** The runtime's own usage, context and session graph, while this process holds the session. */
  ledger(): SessionLedger {
    const usage = this.session.usage().value;
    const context = this.session.contextUsage().value;
    return {
      usage,
      context,
      children: Math.max(0, this.session.graph().nodes.length - 1),
      canWithdraw: this.session.withdraw !== undefined,
    };
  }

  /** The runtime's session file, read once. Null when it has none or cannot say. */
  async nativeFile(): Promise<string | null> {
    if (this.session.nativeSessionFile === undefined) return null;
    try {
      return await this.session.nativeSessionFile();
    } catch {
      return null;
    }
  }

  /** Native tasks, oldest first, for the member's step list. */
  tasks(): ShownTask[] {
    return [...this.#tasks.values()];
  }

  /** What fills the context window, read once from the runtime. Null when it cannot say. */
  async breakdown(): Promise<ContextBreakdown | null> {
    if (this.session.contextBreakdown === undefined) return null;
    return await this.session.contextBreakdown();
  }

  /** Stop one native task. False when this runtime cannot, or it refused. */
  async stopTask(taskId: string): Promise<boolean> {
    if (this.session.stopTask === undefined) return false;
    try {
      const outcome = await this.session.stopTask(taskId);
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** A runtime that cannot queue the input leaves it with the caller. */
  async enqueue(
    text: string,
    holdId: string,
    hooks: {
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      onAsk?: (ask: ChatAsk | null) => void;
      origin?: InputOrigin;
    } = {},
    images: readonly InputImage[] = [],
  ): Promise<HeldTurn | undefined> {
    if (this.#gone || this.session.queue === undefined) return;
    const existing = this.#holds.find((hold) => hold.id === holdId);
    if (existing) return { done: existing.done };
    const { promise: done, resolve: settle } =
      Promise.withResolvers<RunOutcome>();
    this.#holds.push({
      id: holdId,
      text,
      images,
      ...(hooks.origin === undefined ? {} : { origin: hooks.origin }),
      ...(hooks.onStart === undefined ? {} : { onStart: hooks.onStart }),
      ...(hooks.onAsk === undefined ? {} : { onAsk: hooks.onAsk }),
      settle,
      done,
    });
    let taken: ControlOutcome;
    try {
      taken = await this.session.queue(text, {
        inputId: holdId,
        ...inputExtras(this.#images ? images : [], hooks.origin),
      });
    } catch {
      this.#dropHold(holdId, { end: { status: "aborted" }, rows: [] });
      return;
    }
    if (taken.kind === "rejected") {
      this.#dropHold(holdId, { end: { status: "aborted" }, rows: [] });
      return;
    }
    return { done };
  }

  /** Take a held input back before its turn starts. False when it is already running or gone. */
  async withdrawHold(holdId: string): Promise<boolean> {
    const hold = this.#holds.find((one) => one.id === holdId);
    if (hold === undefined || hold.turn !== undefined) return false;
    if (this.session.withdraw !== undefined) {
      try {
        const outcome = await this.session.withdraw(holdId);
        if (outcome.kind !== "accepted") return false;
      } catch {
        return false;
      }
    }
    this.#dropHold(holdId, { end: { status: "aborted" }, rows: [] });
    return true;
  }

  /**
   * Send a held input now: take it back, then `Session.deliver` (`when: "now"`).
   * A steer joins the turn already under way. A prompt starts the turn this hold
   * was waiting for, so the hold stays and adopts that turn. Rejected when the
   * runtime cannot take it back, or the input has already started.
   */
  async sendHeld(holdId: string): Promise<HeldLanding> {
    const hold = this.#holds.find((one) => one.id === holdId);
    if (hold === undefined || hold.turn !== undefined) return "rejected";
    if (this.session.withdraw === undefined) return "rejected";
    try {
      const withdrawn = await this.session.withdraw(holdId);
      if (withdrawn.kind !== "accepted") return "rejected";
    } catch {
      return "rejected";
    }
    const extras = inputExtras(this.#images ? hold.images : [], hold.origin);
    let delivered: DeliverResult;
    try {
      delivered = await this.session.deliver(hold.text, {
        when: "now",
        inputId: holdId,
        ...extras,
      });
    } catch {
      return await this.#restoreHold(hold);
    }
    if (delivered.landed === "steered") {
      const turn = this.#turn;
      if (turn !== undefined) {
        turn.fold.user(hold.text);
        this.#commit(turn);
        this.#onChange(this);
        this.#emitTaskOutput(turn, "active");
      }
      this.#dropHold(holdId, { end: { status: "aborted" }, rows: [] });
      return "steered";
    }
    if (delivered.landed === "prompted" || delivered.landed === "queued")
      return delivered.landed;
    return await this.#restoreHold(hold);
  }

  /** Put a withdrawn input back on the queue. The hold is dropped when that fails. */
  async #restoreHold(hold: Hold): Promise<HeldLanding> {
    try {
      const again = await this.session.queue(hold.text, {
        inputId: hold.id,
        ...inputExtras(this.#images ? hold.images : [], hold.origin),
      });
      if (again.kind === "accepted") return "queued";
    } catch {
      // The words are no longer held. The caller is told, and the wait ends.
    }
    this.#dropHold(hold.id, { end: { status: "aborted" }, rows: [] });
    return "rejected";
  }

  get lookupWaveSeq(): number | undefined {
    return this.#turn?.lookupWaveSeq;
  }

  /** A turn is under way. */
  get running(): boolean {
    return this.#turn !== undefined;
  }

  /** The runtime's process ended: nothing runs in this session again until it is opened anew. */
  get gone(): boolean {
    return this.#gone;
  }

  /** Let go of as the host stopped, with its turn going on where it is (an SSH machine's session). */
  get detached(): boolean {
    return this.#detached;
  }

  /** The machine's record said last, on a session of an SSH machine; null on this machine's. Where the transcript stands is what the store was told (`remote_seq`). */
  get remoteSeq(): number | null {
    return this.#remoteSeq;
  }

  /** Whether a turn is under way. */
  get underWay(): boolean {
    return this.#turn !== undefined;
  }

  /** The model in effect: what the runtime last said, else what it was asked for. */
  get model(): string | null {
    return this.#model;
  }

  /** Whether this opened session accepts image input (`Session.capabilities.images`). */
  get takesImages(): boolean {
    return this.#images;
  }

  /** The assistant message being written, while one is. */
  streaming(): AgentMessage | undefined {
    return this.#turn?.fold.streaming();
  }

  /** How full the model's context is (`context.ts`). */
  context(): ContextReading {
    return this.#context.reading();
  }

  /** How fast the model writes, while a turn is under way and after its first output; null otherwise. */
  rate(): GenerationRate | null {
    return this.#rate;
  }

  /** The section a client reads first: whether something is happening, and what it says so far. */
  core(): ViewCore {
    const streaming = this.streaming();
    return {
      session: this.record.id,
      cwd: this.record.cwd,
      running: this.running,
      ...(streaming === undefined ? {} : { streaming: viewOf(streaming) }),
    };
  }

  /**
   * Start a turn with these words, and wait for it to end. The words are the transcript's first
   * user row of the turn: the briefing it began with. `onStart` is told where the turn starts in
   * the transcript, once the runtime has taken the words.
   */
  async prompt(
    text: string,
    onStart?: (start: { runFrom: number; sessionId: string }) => void,
    images: readonly InputImage[] = [],
    origin?: InputOrigin,
    taskRunId: string | null = null,
  ): Promise<RunOutcome> {
    const runFrom = this.record.lastSeq;
    if (this.#gone) throw new Gone();
    if (this.#detached) return { end: { status: "aborted" }, rows: [] };
    if (this.#turn !== undefined)
      throw new Unavailable("the session already has a turn under way");
    this.#disarmIdle();
    const fold = new Fold(
      this.record.runtime,
      this.#model ?? "",
      this.#charged,
      this.#chargedUnknown,
    );
    let settle!: (end: RunEnd) => void;
    const done = new Promise<RunEnd>((resolve) => (settle = resolve));
    const turn: Turn = { id: newId(), fold, rows: [], done, settle, taskRunId };
    // Persist any prior turn's remote cursor that advanced in memory (e.g. a trailing
    // `turn_ended` on a tool-only turn) before dispatching the new prompt, without ever
    // advancing past events belonging to the new turn.
    const prePromptSeq = this.#remoteSeq;
    if (prePromptSeq !== null && prePromptSeq !== this.record.remoteSeq) {
      this.#onCommit(this, [], fold, prePromptSeq, [], null);
    }
    this.#turn = turn;
    this.#emitTaskOutput(turn, "active");
    // The briefing waits in the fold: it is written only once the runtime has taken it.
    // A host request for a missing answer is not a user interjection.
    if (origin?.kind !== "automation" || origin.source !== "task-final-answer")
      fold.user(text);
    this.#onChange(this);
    let taken: ControlOutcome;
    try {
      // A runtime that takes no images refuses a prompt that carries them, and the turn would
      // fail. The text already says of each one why it was not shown (`Attachments.tell`).
      taken = await this.session.prompt(
        text,
        inputOptions(this.#images ? images : [], origin),
      );
    } catch (error) {
      if (this.#detached) return await this.#outcome(turn);
      fold.take();
      this.#finish(turn, {
        status: "failed",
        error: `the runtime could not be reached: ${messageOf(error)}`,
      });
      return await this.#outcome(turn);
    }
    if (this.#detached) return await this.#outcome(turn);
    if (taken.kind === "rejected") {
      fold.take();
      this.#finish(turn, {
        status: "failed",
        error: `the runtime did not take the prompt (${taken.code}): ${taken.reason}`,
      });
    } else {
      this.#context.start(turn.id);
      this.#commit(turn);
      this.#emitTaskOutput(turn, "active");
      onStart?.({ runFrom, sessionId: this.record.id });
    }
    return await this.#outcome(turn);
  }

  /**
   * Compact the native session. OAR's `Session.compact` writes the runtime's own command (Claude:
   * `/compact`) and waits for the compaction boundary. A runtime without it is given the text as
   * a prompt, which is how the other commands run.
   */
  async compact(
    text: string,
    onStart?: (start: { runFrom: number; sessionId: string }) => void,
    origin?: InputOrigin,
  ): Promise<RunOutcome> {
    if (this.session.compact === undefined)
      return this.prompt(text, onStart, [], origin);
    const runFrom = this.record.lastSeq;
    if (this.#gone) throw new Gone();
    if (this.#detached) return { end: { status: "aborted" }, rows: [] };
    if (this.#turn !== undefined)
      throw new Unavailable("the session already has a turn under way");
    this.#disarmIdle();
    const fold = new Fold(
      this.record.runtime,
      this.#model ?? "",
      this.#charged,
      this.#chargedUnknown,
    );
    let settle!: (end: RunEnd) => void;
    const done = new Promise<RunEnd>((resolve) => (settle = resolve));
    const turn: Turn = {
      id: newId(),
      fold,
      rows: [],
      done,
      settle,
      taskRunId: null,
    };
    this.#turn = turn;
    fold.user(text);
    this.#onChange(this);
    let outcome: Awaited<ReturnType<NonNullable<Session["compact"]>>>;
    try {
      outcome = await this.session.compact();
    } catch (error) {
      fold.take();
      this.#finish(turn, {
        status: "failed",
        error: `the runtime could not be reached: ${messageOf(error)}`,
      });
      return await this.#outcome(turn);
    }
    // The stream may already have ended the turn (a compaction boundary is a turn). Finishing
    // again would settle a promise that has settled.
    if (this.#turn !== turn) {
      onStart?.({ runFrom, sessionId: this.record.id });
      return await this.#outcome(turn);
    }
    if (outcome.kind === "rejected") {
      fold.take();
      this.#finish(turn, {
        status: "failed",
        error: `the runtime did not compact (${outcome.code}): ${outcome.reason}`,
      });
      return await this.#outcome(turn);
    }
    this.#context.start(turn.id);
    this.#commit(turn);
    onStart?.({ runFrom, sessionId: this.record.id });
    const reason =
      "reason" in outcome && typeof outcome.reason === "string"
        ? outcome.reason
        : outcome.kind;
    this.#finish(
      turn,
      outcome.kind === "completed"
        ? { status: "completed" }
        : outcome.kind === "aborted"
          ? { status: "aborted" }
          : {
              status: "failed",
              error: `the runtime did not compact (${outcome.kind}): ${reason}`,
            },
    );
    return await this.#outcome(turn);
  }

  /**
   * Words into the turn under way. False when there is none or the runtime would not take them:
   * the caller still owns the words.
   */
  async steer(
    text: string,
    images: readonly InputImage[] = [],
    origin?: InputOrigin,
  ): Promise<boolean> {
    const turn = this.#turn;
    if (this.#gone || turn === undefined || this.session.steer === undefined)
      return false;
    let taken: ControlOutcome;
    try {
      taken = await this.session.steer(
        text,
        inputOptions(this.#images ? images : [], origin),
      );
    } catch {
      return false;
    }
    if (taken.kind === "rejected") return false;
    turn.fold.user(text);
    this.#commit(turn);
    this.#onChange(this);
    this.#emitTaskOutput(turn, "active");
    return true;
  }

  /** Stop the turn under way; it ends `aborted`. A session with no turn is left alone. */
  async abort(): Promise<void> {
    const turn = this.#turn;
    if (turn === undefined) return;
    // Asked already: once is enough, and the second ask would be refused as nothing to stop.
    if (this.#stopping === turn) return;
    this.#stopping = turn;
    this.#emitTaskOutput(turn, "idle");
    let code: string | undefined;
    try {
      const outcome = await this.session.abort();
      if (outcome.kind === "rejected") code = outcome.code;
    } catch (error) {
      code = error instanceof Error ? error.name : "error";
    }
    // The runtime says there is nothing to stop, or nowhere to stop it: the turn is over, here.
    if (code !== undefined && NOTHING_TO_STOP.has(code)) {
      this.#finish(turn, { status: "aborted" });
      return;
    }
    if (code !== undefined)
      this.#warn(
        `[sessions] the runtime did not confirm the stop (${code}); waiting for the turn to end`,
      );
    // A stop nobody confirms must not hold the reply (and its lane) forever.
    setTimeout(() => {
      if (this.#turn === turn) this.#finish(turn, { status: "aborted" });
    }, ABORT_GRACE_MS).unref();
  }

  /**
   * The machine says the session is over there (ended from its page, its process went, or what it
   * kept of it was lost): the turn under way ends with it, and nothing runs in this session again
   * until it is opened anew. One the user asked to stop is stopped (`#finish`); one nobody
   * stopped, with the session gone under it, failed.
   */
  closed(reason: string): void {
    void this.children.close();
    this.#gone = true;
    if (this.#turn !== undefined)
      this.#finish(this.#turn, {
        status: "failed",
        error: `the session was ended on the machine (${reason})`,
      });
    this.settleNativeChildren("stopped", "all");
  }

  /**
   * Let go of the session as the host stops, on an SSH machine: nothing is asked of the machine,
   * the turn goes on there, and what it says is taken up by the host that starts after. The turn
   * is ended here as aborted, so that whoever waits for it is not held; the run that worked in
   * it knows better than to take that for its end (`#detached`).
   */
  detach(options?: { deferToolClose?: boolean }): (() => void) | undefined {
    this.children.detach();
    const turn = this.#turn;
    this.#detached = true;
    this.#disarmIdle();
    this.#offFrames?.();
    this.#off();
    this.#offClosed?.();
    this.#offGap?.();
    if (turn !== undefined && this.#turn === turn) {
      this.#emitTaskOutput(turn, "idle");
      turn.fold.end({ status: "aborted" });
      turn.settle({ status: "aborted" });
    }
    this.#turn = undefined;
    const tools = this.#tools;
    if (tools === undefined) return undefined;
    const closeTools = (): void => {
      void tools.close().catch(() => undefined);
    };
    if (options?.deferToolClose === true) return closeTools;
    closeTools();
    return undefined;
  }

  /**
   * The turn taken up with the session (a host that started again found it under way on the
   * machine): its end. Null where none was under way, and nothing of it is this host's.
   */
  get rejoined(): Promise<RunOutcome> | null {
    return this.#rejoined;
  }

  /** A turn of this host's, for one that is under way on the machine already: what it says from here is folded into it. */
  #begin(taskRunId: string | null = null): Turn {
    let settle!: (end: RunEnd) => void;
    const done = new Promise<RunEnd>((resolve) => (settle = resolve));
    const turn: Turn = {
      id: newId(),
      fold: new Fold(
        this.record.runtime,
        this.#model ?? "",
        this.#charged,
        this.#chargedUnknown,
      ),
      rows: [],
      done,
      settle,
      taskRunId,
    };
    this.#turn = turn;
    this.#disarmIdle();
    this.#context.start(turn.id);
    return turn;
  }

  /**
   * A held input that starts from now on is not begun here (`#releasing`), and what was held and
   * never begun is let go: whoever waits for it is answered, and its rows are left as they are
   * for the host that runs it (`Engine.recover`). Said when the host is going away, before the
   * turn under way is stopped, since stopping it is what makes a runtime deliver what it holds.
   */
  releasing(): void {
    this.#releasing = true;
    for (const hold of [...this.#holds])
      if (hold.turn === undefined)
        this.#dropHold(hold.id, { end: { status: "aborted" }, rows: [] });
  }

  /** Let the runtime's process go, after the turn under way (if any) is stopped, and its tools stop being served. */
  async release(): Promise<void> {
    this.releasing();
    await this.children.close();
    const turn = this.#turn;
    if (turn !== undefined) {
      await this.abort();
      await turn.done;
    }
    this.#disarmIdle();
    this.#offFrames?.();
    this.#off();
    this.#offClosed?.();
    this.#offGap?.();
    // Settle before awaiting dispose so SQLite and subscribers never see a stale
    // "running" window while the CLI process winds down (and no late event can reopen it).
    this.settleNativeChildren("stopped", "all");
    // The host's shutdown sequence says what it could not do; a session's own teardown does too.
    await this.session
      .dispose()
      .catch((error: unknown) =>
        this.#warn(`[sessions] session dispose failed: ${messageOf(error)}`),
      );
    await this.#tools
      ?.close()
      .catch((error: unknown) =>
        this.#warn(`[sessions] tools close failed: ${messageOf(error)}`),
      );
  }

  /**
   * Settle active native subagents at a turn, task, or process boundary, persisting
   * immediately and notifying subscribers.
   */
  settleNativeChildren(
    status: "completed" | "stopped",
    scope: "no_terminal_event" | "all",
    at = Date.now(),
  ): void {
    const changes = this.nativeChildren.settleActive(status, { scope, at });
    if (changes.length === 0) return;
    this.#syncTasksFromNativeChildren(changes);
    for (const change of changes) {
      this.#onNativeChildChange?.(this, change);
    }
    this.#onChange(this);
  }

  #syncTasksFromNativeChildren(changes: readonly NativeChildChange[]): void {
    if (this.#tasks.size === 0 || changes.length === 0) return;
    const views = new Map(
      this.nativeChildren.view().map((view) => [view.id, view]),
    );
    for (const [taskId, shown] of this.#tasks) {
      const view = views.get(JSON.stringify([this.session.id, taskId]));
      if (view === undefined) continue;
      const nextStatus = shownTaskStatus(view.status, shown.status);
      if (nextStatus !== shown.status) {
        this.#tasks.set(taskId, { ...shown, status: nextStatus });
      }
    }
  }

  noteGap(): void {
    const changes = this.nativeChildren.markGap();
    for (const change of changes) {
      this.#onNativeChildChange?.(this, change);
    }
    if (changes.length > 0) this.#onChange(this);
  }

  #observeWorkPrefix(event: Event): void {
    const observed = this.#work.see(event);
    const change = this.nativeChildren.seePrefix(observed, this.session.id);
    if (change !== null) {
      this.#onNativeChildChange?.(this, change);
      if (change.summaryChanged) this.#onChange(this);
    }
  }

  #observeWork(event: Event): void {
    const observed = this.#work.see(event);
    const changes = this.nativeChildren.observeAll(observed, this.session.id);
    if (changes.length > 0) this.#syncTasksFromNativeChildren(changes);
    let summaryChanged = false;
    for (const change of changes) {
      this.#onNativeChildChange?.(this, change);
      if (change.summaryChanged) summaryChanged = true;
    }
    if (summaryChanged) this.#onChange(this);
  }

  #see(event: Event): void {
    // What the transcript stands at already (a session taken up again): folded once, not twice.
    if (this.#skipBefore !== null && event.seq <= this.#skipBefore) return;
    const before = this.#remoteSeq;
    this.#remoteSeq = event.seq;
    if (event.kind === "usage" && event.seq <= this.#replayedUsage) return;
    const active = this.#turn;
    if (this.record.runtime === "codex") {
      if (event.sessionId !== this.session.id) {
        if (!active || (event.kind !== "model" && event.kind !== "usage"))
          return;
        const edges = this.session.graph().edges;
        const parents = new Map(edges.map((edge) => [edge.child, edge.parent]));
        const seen = new Set<string>();
        let root = event.sessionId;
        while (parents.has(root) && !seen.has(root)) {
          seen.add(root);
          root = parents.get(root)!;
        }
        if (root !== this.session.id) return;
        this.#span(active, event);
        active.fold.child(event, parents.get(event.sessionId)!);
        this.#emitTaskOutput(active, "active");
        this.#commit(active);
        return;
      }
      if (active) this.#span(active, event);
    }
    // Only the root agent is the transcript; a subagent's steps ride on the call they work in.
    if (event.agentPath.length > 0) {
      this.#turn?.fold.see(event);
      if (active !== undefined && isActiveWorkEvent(event))
        this.#emitTaskOutput(active, "active");
      if (active && event.kind === "usage") this.#commit(active);
      return;
    }
    this.#notice(event);
    this.#goalOf(event);
    this.#taskOf(event);
    if (event.kind === "model") {
      if (event.model !== "" && this.#model !== event.model) {
        this.#model = event.model;
        this.#context.remodel(event.receivedAt);
      }
      // The messages the runtime writes from now on are this model's.
      this.#turn?.fold.see(event);
      return;
    }
    if (event.kind === "exited") {
      // The process is gone; whatever it was doing ended with it.
      this.#gone = true;
      if (this.#turn !== undefined)
        this.#finish(this.#turn, { status: "failed", error: exitText(event) });
      this.settleNativeChildren("stopped", "all");
      return;
    }
    let turn = this.#turn;
    // A held input's turn starts on its own, after the one that was running. Its first words are
    // how it is told from a report that arrives while nothing is running.
    if (
      turn === undefined &&
      this.#holds.length > 0 &&
      !this.#releasing &&
      HELD_KINDS.has(event.kind)
    ) {
      turn = this.#begin();
      const hold = this.#holds[0];
      if (hold !== undefined) {
        hold.turn = turn;
        this.#holdTurn = turn;
        if (hold.onAsk !== undefined) this.#onAsk = hold.onAsk;
        hold.onStart?.({
          runFrom: this.record.lastSeq,
          sessionId: this.record.id,
        });
      }
    }
    if (turn === undefined) return;
    const openBefore = turn.fold.open;
    // What the runtime says about the conversation itself (a report, a compaction) is not a row:
    // it is the context reading.
    if (event.kind === "usage") {
      if (this.record.runtime === "antigravity") turn.lookupWaveSeq = event.seq;
      this.#context.sample(event.usage.context, event.receivedAt, event.seq);
    } else if (event.kind === "compaction_started")
      this.#context.compacted(event.receivedAt, false);
    else if (event.kind === "compaction_ended")
      this.#context.compacted(event.receivedAt, event.outcome === "completed");
    if (event.kind === "turn_ended") {
      // The reading first: the turn's own result is part of what it said about the context.
      this.#context.ended(
        event.seq,
        event.receivedAt,
        event.outcome.kind === "completed",
      );
      if (event.outcome.kind === "completed") {
        turn.structuredOutput = event.outcome.structuredOutput;
        if (event.forkAnchor)
          turn.forkPoint = {
            session: this.record.id,
            anchor: event.forkAnchor,
          };
      }
      this.#finish(turn, endOf(event.outcome));
      return;
    }
    turn.fold.see(event);
    if (isActiveWorkEvent(event)) this.#emitTaskOutput(turn, "active");
    // A message opened with this record: the transcript stands at the one before it, as the
    // next commit says.
    if (turn.fold.open !== undefined && turn.fold.open !== openBefore)
      this.#beforeOpen = before;
    this.#commit(turn);
    this.#pace(turn, event);
    this.#onChange(this);
  }

  #span(turn: Turn, event: Event): void {
    if (!turn.taskRunId || !event.spanId) return;
    const key = JSON.stringify([event.sessionId, event.spanId]);
    if (this.#spans.has(key)) return;
    this.#onSpan?.(event.sessionId, event.spanId, turn.taskRunId);
    this.#spans.add(key);
  }

  /** Hand what the fold committed since last time to the store, in order, with where the machine's stream stands. */
  #commit(turn: Turn, flushRemoteSeq = false): void {
    const rows = turn.fold.take();
    const requests = turn.fold.takeRequests();
    // A message that committed is over: how fast it was written is a fact now, not an estimate.
    for (const row of rows)
      if (row.role === "assistant" && row === this.#measuring)
        this.#measure(turn.fold, row);
    const open = turn.fold.open;
    if (open !== this.#measuring) {
      // Another message is being written: its rate is measured anew. Until one is, the last
      // message's measured rate stands.
      this.#measuring = open;
      if (open !== undefined) this.#restart();
    }
    const cursorSeq =
      turn.fold.open === undefined ? this.#remoteSeq : this.#beforeOpen;
    const remoteSeqAdvanced =
      flushRemoteSeq &&
      cursorSeq !== null &&
      cursorSeq !== this.record.remoteSeq;
    if (rows.length === 0 && requests.length === 0 && !remoteSeqAdvanced)
      return;
    turn.rows.push(...rows);
    // Where the transcript stands for the store: through the record just folded when no message
    // is being written, and before the one being written otherwise. What went into that one is in
    // no row yet, so a host taking the session up again is to hear it from there: neither a piece
    // of it lost (the record skipped as folded), nor one folded twice.
    this.#onCommit(this, rows, turn.fold, cursorSeq, requests, turn.taskRunId);
  }

  #dropHold(holdId: string, outcome: RunOutcome): void {
    const index = this.#holds.findIndex((hold) => hold.id === holdId);
    if (index < 0) return;
    const [hold] = this.#holds.splice(index, 1);
    hold?.settle(outcome);
  }

  /** The runtime's own goal, when it reports one. */
  #goalOf(event: Event): void {
    if (event.kind !== "goal_changed") return;
    this.#goal =
      event.goal === null
        ? null
        : {
            objective: event.goal.objective,
            status: event.goal.status,
            ...(event.goal.tokenBudget === undefined
              ? {}
              : { tokenBudget: event.goal.tokenBudget }),
          };
    this.#onChange(this);
  }

  /** A native task beside the turn, as the step list draws it. Ambient work is left out. */
  #taskOf(event: Event): void {
    if (event.kind === "task_started") {
      if (event.ambient === true) return;
      this.#tasks.set(event.taskId, {
        id: event.taskId,
        content:
          event.description?.trim() || event.nativeType || event.taskType,
        status: "in_progress",
      });
    } else if (event.kind === "task_updated") {
      const current = this.#tasks.get(event.taskId);
      if (current === undefined) return;
      this.#tasks.set(event.taskId, {
        ...current,
        ...(event.description === undefined || event.description.trim() === ""
          ? {}
          : { content: event.description }),
        status: shownTaskStatus(event.status, current.status),
      });
    } else if (event.kind === "task_ended") {
      const current = this.#tasks.get(event.taskId);
      if (current === undefined) return;
      this.#tasks.set(event.taskId, {
        ...current,
        ...(event.summary === undefined || event.summary.trim() === ""
          ? {}
          : { content: event.summary }),
        status: event.status === "completed" ? "completed" : "cancelled",
      });
    } else return;
    this.#onChange(this);
  }

  /** A runtime→app request that is a question for the person, or the runtime taking one back. */
  #notice(event: Event): void {
    const tell = this.#onAsk;
    if (this.#turn === undefined) return;
    if (
      event.kind === "app_request_cancelled" ||
      event.kind === "app_answered"
    ) {
      if (this.#asking !== event.requestId) return;
      this.#asking = undefined;
      this.#pendingAsk = null;
      this.#emitTaskOutput(this.#turn, "active");
      tell?.(null);
      return;
    }
    if (event.kind !== "app_request") return;
    const ask = questionOf(this.session, event);
    if (ask === null) return;
    this.#asking = event.requestId;
    this.#pendingAsk = ask;
    this.#emitTaskOutput(this.#turn, "idle");
    tell?.(ask);
  }

  #emitTaskOutput(turn: Turn | undefined, state: "active" | "idle"): void {
    if (this.#replaying) return;
    if (
      state === "active" &&
      (this.#asking !== undefined ||
        (turn !== undefined && this.#stopping === turn))
    )
      return;
    const taskId = this.record.taskId;
    const runId = turn?.taskRunId ?? null;
    if (taskId === null || runId === null) return;
    this.#onTaskOutput?.({ taskId, runId, state });
  }

  #finish(turn: Turn, end: RunEnd): void {
    this.#emitTaskOutput(turn, "idle");
    this.#onAsk = undefined;
    this.#asking = undefined;
    this.#pendingAsk = null;
    // A turn the user asked to stop is stopped, however the machine ends it: by its own abort,
    // by the runtime going with its session (as from the SSH host's page), or by an error on the
    // way to either. Never failed: nothing was left for the model to fail at.
    if (end.status === "failed" && this.#stopping === turn)
      end = { status: "aborted" };
    turn.fold.end(end);
    this.#commit(turn, true);
    if (this.#stopping === turn) this.#stopping = undefined;
    if (this.#turn !== turn) return;
    this.#turn = undefined;
    this.#charged = turn.fold.chargedBaseline;
    // A turn that said where the count stands ended not knowing: the turns after count from there.
    if (this.#charged !== undefined) this.#chargedUnknown = false;
    this.#context.end();
    this.#restart();
    const accounting = this.#onEnd?.(this, turn, end);
    if (accounting)
      void accounting.then(
        () => turn.settle(end),
        () => turn.settle(end),
      );
    else turn.settle(end);
    if (this.#holdTurn === turn) {
      const hold = this.#holds[0];
      if (hold !== undefined && hold.turn === turn) {
        this.#holds.shift();
        this.#holdTurn = undefined;
        void this.#outcome(turn).then(hold.settle);
      }
    }
    // Runtimes without native child completion events (`noTerminalEvent: true`,
    // such as Antigravity and Mistral Vibe) must converge once their parent turn ends.
    this.settleNativeChildren(
      end.status === "completed" ? "completed" : "stopped",
      "no_terminal_event",
    );
    this.#onChange(this);
    this.#armIdle();
  }

  async #outcome(turn: Turn): Promise<RunOutcome> {
    const end = await turn.done;
    return {
      end,
      rows: turn.rows,
      ...(this.#detached && end.status === "aborted" ? { detached: true } : {}),
      ...(turn.forkPoint ? { forkPoint: turn.forkPoint } : {}),
      ...(turn.structuredOutput === undefined
        ? {}
        : { structuredOutput: turn.structuredOutput }),
    };
  }

  /** The generation in flight: an estimate of its rate, once it has written for a moment. */
  #pace(turn: Turn, event: Event): void {
    const open = turn.fold.open;
    if (open === undefined || !OUTPUT.has(event.kind)) return;
    const now = Date.now();
    this.#lastOutputAt = now;
    if (this.#firstOutputAt === undefined) {
      this.#firstOutputAt = now;
      this.#nextEstimateAt = now + FIRST_RATE_AFTER;
      return;
    }
    if (now < this.#nextEstimateAt) return;
    // Each estimate waits as long again as the window it was measured over, up to a second, so
    // every new number rests on at least twice the output of the last one.
    const window = now - this.#firstOutputAt;
    this.#nextEstimateAt = now + Math.min(window, RATE_INTERVAL);
    this.#rate = {
      tokensPerSec: (estimateTokens(open) * 1000) / window,
      basis: "estimate",
    };
  }

  /** A message ended that had written: what the runtime reported says how fast it was. */
  #measure(fold: Fold, message: AssistantMessage): void {
    if (this.#firstOutputAt === undefined) return;
    const elapsed = this.#lastOutputAt - this.#firstOutputAt;
    this.#firstOutputAt = undefined;
    if (elapsed <= 0) return;
    // A runtime that reported no output leaves the generation counted from its text.
    const output = fold.reported(message) ? message.usage.output : 0;
    this.#rate =
      output > 0
        ? { tokensPerSec: (output * 1000) / elapsed, basis: "measured" }
        : {
            tokensPerSec: (estimateTokens(message) * 1000) / elapsed,
            basis: "estimate",
          };
  }

  /** Nothing is being written any more: the next message's rate is measured from nothing. */
  #restart(): void {
    this.#firstOutputAt = undefined;
    this.#nextEstimateAt = 0;
    this.#rate = null;
  }

  /** Count the idle time from now, until the process is let go. */
  #armIdle(): void {
    this.#disarmIdle();
    if (this.#gone) return;
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      if (this.hasWork) this.#armIdle();
      else this.#onIdle(this);
    }, this.#idleMs);
    this.#idle.unref();
  }

  #disarmIdle(): void {
    if (this.#idle === undefined) return;
    clearTimeout(this.#idle);
    this.#idle = undefined;
  }
}

/** What `sessions.history` answers: a page of the transcript, oldest first. */
interface SessionHistory {
  session: string;
  rows: ViewMessageRow[];
  hasMore?: boolean;
}

/**
 * Known goal statuses, plus any other non-empty native status. `GoalStatus` keeps those
 * other statuses visible; omission is only for a blank one.
 */
function isGoalStatus(value: string): value is GoalStatus {
  return (
    value === "active" ||
    value === "paused" ||
    value === "blocked" ||
    value === "usageLimited" ||
    value === "budgetLimited" ||
    value === "complete" ||
    value !== ""
  );
}

/**
 * The sessions the host keeps, and the runtime sessions it has open.
 */
export class Sessions {
  readonly #store: Store;
  readonly #wire: Wire;
  readonly #runtimes: Offering;
  readonly #agentOf: (agentId: string) => AgentSnapshot | undefined;
  readonly #primary: { id: string };
  /** The runtimes of an SSH machine, as thin clients of its remote program (`ssh/runtimes.ts`). */
  readonly #remote: (machineId: string) => RemoteRuntimes;
  /** Optional local SessionBroker hosting primary-machine sessions out of process. */
  readonly #localDaemon: LocalDaemon | undefined;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  readonly #pricing: PriceCatalog;
  readonly #onUsage: ((record: SessionRecord) => void) | undefined;
  readonly #taskOutputListeners = new Set<
    (signal: SessionTaskOutputSignal) => void
  >();
  readonly #live = new Map<string, Live>();
  /** The host is going away: held inputs are begun in no session from here on, in this host. */
  #closing = false;
  readonly #opening = new Map<string, Promise<Live>>();
  readonly #attaching = new Set<string>();
  /** Processes being let go, by session: the next one waits for them. */
  readonly #lettingGo = new Map<string, Promise<void>>();
  readonly #shown = new Map<string, () => void>();
  /** The tasks of the sessions shown, by session: what `forgetTask` takes away. */
  readonly #tasksOf = new Map<string, string>();
  /** On-demand wire targets streaming one native subagent's public detail. */
  readonly #childStreams = new Map<
    string,
    {
      readonly sessionId: string;
      readonly childKey: string;
      readonly target: string;
      readonly off: () => void;
    }
  >();
  /** Debounced SQLite persistence timers for streaming native child deltas. */
  readonly #childFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #childDirty = new Map<string, Set<string>>();
  /**
   * What a task's session is owed once the run working in it is over, by session: its agent's
   * model or runtime changed under the run (`remodel`, `retireAgent`).
   */
  readonly #owed = new Map<string, () => void>();
  /**
   * Whether a runtime takes images, once it has been asked: `installation` runs a binary, and a
   * briefing asks on every wake. A failure is not kept — the machine may be reachable next time.
   */
  readonly #imageCap = new Map<string, boolean>();
  /**
   * The chat each session's turn under way speaks in (`TurnOptions.chat`), from before the
   * session is opened: what the tools served for it resolve everything by. Kept by what the
   * session is a turn of (`#turnOf`): an instance of an agent's context in a project by
   * `(project, agent)`, since it is one session to the tools whichever record the runtime's lost
   * session was replaced by (`#replace`); any other session by its record.
   */
  readonly #chats = new Map<string, string>();
  /** The request of another agent the turn under way in a session answers (`TurnOptions.request`), kept the same way. */
  readonly #requests = new Map<string, string>();
  /**
   * One MCP provider for all conversations, including execution chats. A session that is an
   * instance of an agent's context in a project is given a reader of the chat of the turn under
   * way in place of a conversation's id.
   */
  readonly #conversationTools:
    | ((
        agentId: string,
        conversationId: string | null,
        scope?: {
          /** The project whose chats share the session; a chat's own session has none. */
          projectId?: string;
          chat: () => string | null;
          request: () => string | null;
        },
      ) => Promise<TaskToolServer | undefined>)
    | undefined;
  readonly #browserTools:
    | ((
        agentId: string,
        conversationId: string | null,
        scope?: {
          projectId?: string;
          chat: () => string | null;
          isLeader: () => boolean;
        },
      ) => Promise<TaskToolServer | undefined>)
    | undefined;
  readonly #projectSettings:
    | ((record: SessionRecord) => Promise<ProjectSessionSettings>)
    | undefined;
  readonly #runtimeProfiles: RuntimeProfiles | undefined;
  readonly #rustActivations = new Map<string, RustSessionActivation>();

  constructor(
    store: Store,
    options: {
      wire: Wire;
      runtimes: Offering;
      agentOf: (agentId: string) => AgentSnapshot | undefined;
      /** This machine: an agent pinned to any other has its sessions there, over SSH. */
      primary: { id: string };
      remote: (machineId: string) => RemoteRuntimes;
      /** Optional local SessionBroker hosting primary-machine sessions out of process. */
      localDaemon?: LocalDaemon | undefined;
      warn: (message: string) => void;
      now?: () => number;
      pricing?: PriceCatalog | undefined;
      onUsage?: ((record: SessionRecord) => void) | undefined;
      /** The host's tools for a chat session, by the agent and the conversation it speaks in. */
      conversationTools?:
        | ((
            agentId: string,
            conversationId: string | null,
            scope?: {
              /** The project whose chats share the session; a chat's own session has none. */
              projectId?: string;
              chat: () => string | null;
              request: () => string | null;
            },
          ) => Promise<TaskToolServer | undefined>)
        | undefined;
      /** Built-in `yuki-browser` MCP tools for non-Leader Worker and ordinary chat sessions. */
      browserTools?:
        | ((
            agentId: string,
            conversationId: string | null,
            scope?: {
              projectId?: string;
              chat: () => string | null;
              isLeader: () => boolean;
            },
          ) => Promise<TaskToolServer | undefined>)
        | undefined;
      /** Resolve project settings once for both local and SSH sessions. */
      projectSettings?:
        | ((record: SessionRecord) => Promise<ProjectSessionSettings>)
        | undefined;
      /** Isolated per-account runtime profiles (local and SSH). */
      runtimeProfiles?: RuntimeProfiles | undefined;
    },
  ) {
    this.#store = store;
    this.#wire = options.wire;
    this.#runtimes = options.runtimes;
    this.#agentOf = options.agentOf;
    this.#primary = options.primary;
    this.#remote = options.remote;
    this.#localDaemon = options.localDaemon;
    this.#warn = options.warn;
    this.#now = options.now ?? Date.now;
    this.#pricing = options.pricing ?? new PriceCatalog();
    this.#onUsage = options.onUsage;
    this.#conversationTools = options.conversationTools;
    this.#browserTools = options.browserTools;
    this.#projectSettings = options.projectSettings;
    this.#runtimeProfiles = options.runtimeProfiles;
  }

  /** Actual Rust acceleration status observed for `sessionId` when it last opened. */
  rustActivationOf(sessionId: string): RustSessionActivation | undefined {
    return (
      this.#live.get(sessionId)?.rustActivation ??
      this.#rustActivations.get(sessionId)
    );
  }

  async #resolveProjectSettings(
    record: SessionRecord,
  ): Promise<ProjectSessionSettings> {
    if (record.purpose === "naming" || this.#projectSettings === undefined) {
      return { rust: { desired: false, signature: "off" }, style: "" };
    }
    return await this.#projectSettings(record);
  }

  // Bound by the product once the conversation store is ready. Shared
  // contexts (including chatless requests) carry their own project id.
  #leader: (record: SessionRecord) => boolean = () => false;
  useLeaderPolicy(resolve: (record: SessionRecord) => boolean) {
    this.#leader = resolve;
  }

  isLeader(record: SessionRecord) {
    return this.#leader(record);
  }

  #titles: SessionTitles | undefined;
  readonly #knownCommands = new Map<
    string,
    { readonly commands: readonly CommandEntry[]; readonly observedAt: string }
  >();

  useChatTitles(titles: SessionTitles): void {
    this.#titles = titles;
  }

  #mcp: SessionMcp | undefined;

  /**
   * The catalog a session is opened with, beside the task tools. Set once the router is
   * listening; until then a session is opened with the task tools alone.
   */
  useMcp(mcp: SessionMcp): void {
    this.#mcp = mcp;
  }

  /**
   * Whether a turn on this runtime may carry images, before or after opening a session:
   * - If `sessionId` names a live session, its handshake (`Session.capabilities.images`) is
   *   authoritative.
   * - Otherwise reads the runtime's static declaration (`true`, `false`, or `undefined` when
   *   image support is only known after opening a session).
   * - Returns `false` when the runtime is missing or cannot be probed.
   */
  async imageSupport(
    runtimeId: string,
    machineId?: string | null,
    sessionId?: string | null,
  ): Promise<boolean | undefined> {
    if (sessionId != null) {
      const live = this.#live.get(sessionId);
      if (live !== undefined) return live.takesImages;
    }
    const machine = this.#machineNamed(machineId);
    const key = `${machine ?? "here"}:${runtimeId}`;
    const cached = this.#imageCap.get(key);
    if (cached !== undefined) return cached;
    try {
      const runtime = this.#runtimeOf(runtimeId, machine);
      if (runtime === undefined) return false;
      const installation = await this.#installed(
        runtime,
        { runtime: runtimeId },
        machine,
      );
      const images = declaredImages(runtime, installation);
      if (images !== undefined) this.#imageCap.set(key, images);
      return images;
    } catch {
      return false;
    }
  }

  /**
   * Whether a turn on this runtime may carry images. Uses the live session's negotiated
   * capability when `sessionId` is open, otherwise the runtime's declaration (falling back to
   * false when unknown before open or unreadable).
   */
  async takesImages(
    runtimeId: string,
    machineId?: string | null,
    sessionId?: string | null,
  ): Promise<boolean> {
    return (await this.imageSupport(runtimeId, machineId, sessionId)) === true;
  }

  /** Fail closed before dispatching a local Worker that must be able to ask questions. */
  async supportsLocalWorker(runtimeId: string): Promise<boolean> {
    const runtime = this.#runtimeOf(runtimeId, null);
    if (!runtime) return false;
    try {
      const installed = await this.#installed(runtime, { runtime: runtimeId });
      const refused = refusalsOf(runtime, installed);
      return (
        refused.mcpServers === undefined &&
        (refused.mcpServerCredentials === undefined ||
          supportsStdioMcp(runtime, installed))
      );
    } catch {
      return false;
    }
  }

  /**
   * What a runtime refuses when a session is opened on it, as its installed self says: whether,
   * for one, it takes the host's tools (`mcpServers`). Nothing when there is no such runtime. On
   * another machine than this one, it is asked there. A runtime that cannot be asked (it is not
   * installed, or asking for its installation got no answer) is not taken to refuse nothing: what
   * went wrong is thrown (`Unavailable`), for whoever would start a run on it to say
   * (`tasks/runner.ts`).
   */
  async refusedOf(
    runtimeId: string,
    machineId?: string | null,
  ): Promise<RefusedSessionOptions> {
    // This machine's is asked as this machine's, whatever name it was given.
    const machine = this.#machineNamed(machineId);
    let runtime = this.#runtimeOf(runtimeId, machine);
    if (
      runtime === undefined &&
      machine === null &&
      this.#localDaemon !== undefined
    ) {
      await this.#localDaemon.ensureConnected();
      runtime = this.#localDaemon.runtimes.get(runtimeId);
    }
    if (runtime === undefined) return {};
    const installation = await this.#installed(
      runtime,
      { runtime: runtimeId },
      machine,
    );
    const refused = refusalsOf(runtime, installation);
    // On a daemon-hosted machine (SSH or local SessionBroker) HTTP MCP servers cross as
    // credential-free stdio shims, and remote/local library credentialed servers are bridged
    // over private local sockets (`mcp/local-bridge.ts`, `remote/daemon/daemon.ts`).
    if (
      refused.mcpServers !== undefined ||
      refused.mcpServerCredentials === undefined ||
      !supportsStdioMcp(runtime, installation)
    )
      return refused;
    const cleared = { ...refused };
    delete cleared.mcpServerCredentials;
    return cleared;
  }

  /** Return the daemon `RemoteRuntimes` backing `machineId` (SSH or local SessionBroker), or null in direct mode. */
  #daemonFor(
    machineId: string | null | undefined,
    nativeId?: string | null | undefined,
  ): RemoteRuntimes | null {
    const sshId = this.#machineNamed(machineId);
    if (sshId !== null) return this.#remote(sshId);
    if (this.#localDaemon === undefined) return null;
    if (nativeId) return this.#localDaemon.runtimesForSession(nativeId);
    return this.#localDaemon.runtimes;
  }

  /** Resolve a runtime for spawning a manual subagent on `machineId`, ensuring the local broker is up when used. */
  async runtimeForSubagent(
    machineId: string | null | undefined,
    runtimeId: string,
  ): Promise<Runtime | undefined> {
    const sshId = this.#machineNamed(machineId);
    if (sshId !== null) return this.#remote(sshId).get(runtimeId);
    if (this.#localDaemon !== undefined) {
      await this.#localDaemon.ensureConnected();
      return this.#localDaemon.runtimes.get(runtimeId);
    }
    return this.#runtimes.seats.get(runtimeId)?.runtime;
  }

  /**
   * A machine as named by a caller, when it is not this one: null for this one's, by id or unnamed.
   * An agent's machine is asked the same way (`#machineNamed(agent.machineId)`): an agent pinned
   * to none, and one on the machine this host runs on, have their sessions here.
   */
  #machineNamed(machineId: string | null | undefined): string | null {
    return machineId !== null &&
      machineId !== undefined &&
      machineId !== this.#primary.id
      ? machineId
      : null;
  }

  /**
   * The runtime a session opens on: this machine's, or the thin client of an SSH machine's (which
   * is not there while the machine is not linked, and is said so as a page shows a refusal).
   */
  #runtimeOf(runtimeId: string, machineId: string | null): Runtime | undefined {
    if (machineId === null) return this.#runtimes.seats.get(runtimeId)?.runtime;
    const remote = this.#remote(machineId);
    remote.require();
    return remote.get(runtimeId);
  }

  /**
   * The host is starting: every session a conversation's member points at is shown, for clients
   * that follow one.
   *
   * A naming turn is over when its host is. One that was under way when the host stopped is left
   * unretired in the row (nobody was there to end it): it is retired here, and shown by nobody.
   */
  showAll(): void {
    this.#store.run(
      "UPDATE session SET retired = 1, updated_at = ? WHERE purpose = 'naming' AND retired = 0",
      this.#now(),
    );
    for (const row of this.#store.all<Row>(
      `SELECT ${COLUMNS} FROM session WHERE retired = 0 AND purpose != 'naming'`,
    ))
      this.#show(recordOf(row));
  }

  get(id: string): SessionRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM session WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /**
   * Every instance of an agent's context in a project that is not retired: one for each
   * directory a turn of the agent started in there.
   */
  instancesOf(projectId: string, agentId: string): SessionRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE project_id = ? AND agent_id = ? AND purpose = 'chat' AND retired = 0 ORDER BY created_at, id`,
        projectId,
        agentId,
      )
      .map(recordOf);
  }

  /** The instance of an agent's context in a project that its chats point at now, if there is one. */
  contextOf(projectId: string, agentId: string): SessionRecord | undefined {
    const id = this.#store.value<string>(
      "SELECT session_id FROM agent_context WHERE project_id = ? AND agent_id = ?",
      projectId,
      agentId,
    );
    const record = id === undefined ? undefined : this.get(id);
    return record === undefined || record.retired ? undefined : record;
  }

  /**
   * The instance of an agent's context in a project that a turn starting in `cwd` works in.
   *
   * A context has one instance for each directory its turns started in, and one of them is the
   * current one (`agent_context`). The turn takes the current one when it starts where that one
   * does; else the instance that starts there, if there is one, and else a new one. Changing
   * which is current moves every chat's mark across with it: each instance keeps, per chat, how
   * far it was shown it (`session_seen`), and the chat's member row says the current one's.
   *
   * `marks` are the member rows of the agent in the project's ordinary chats, read when asked:
   * how far the context got in each, and (`from`) the last row in it that started the agent's
   * context over there. The member row is moved to the instance taken, as far as that instance
   * was shown the chat, and never back past a clearing.
   *
   * What comes back in `carried` is, for each chat the context went on in without this instance
   * (in the instance that left, or before this one was made), the rows the caller hands over as
   * background: from where this instance had got in that chat to as far as the context got there.
   * The caller tells the instance that much, once, and marks it told (`markTold`). Nothing is
   * carried for a chat the context got no further in than this instance was shown.
   *
   * `conversationId` is the chat the turn is in, where the turn is in one. Of two instances that
   * start in the same directory — what a migration leaves of an agent that had a session for each
   * of two chats that start there, and nothing else does — the one that was shown that chat
   * furthest is taken: the chat goes on where it got to in its own session, and nothing of it is
   * told again to the other.
   *
   * `reason` says why an instance other than the current one was taken, for the log.
   */
  forTurn(
    agent: AgentSnapshot,
    projectId: string,
    input: {
      cwd: string;
      conversationId?: string | undefined;
      marks: () => readonly {
        conversationId: string;
        sessionId: string | null;
        lastSeq: number;
        /** The last row of the chat that started the agent's context over there; nothing of the chat at or before it is what the agent knows. */
        from?: number | undefined;
      }[];
    },
  ): {
    record: SessionRecord;
    carried: ReadonlyMap<string, { from: number; upTo: number }>;
    reason: "current" | "another instance" | "new" | "new runtime";
  } {
    const instances = this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE project_id = ? AND agent_id = ? AND purpose = 'chat' AND retired = 0`,
        projectId,
        agent.id,
      )
      .map(recordOf);
    // The agent answers on another runtime now: what it knew is kept as history and not resumed.
    const stale = instances.filter((one) => one.runtime !== agent.runtime);
    if (stale.length > 0) {
      for (const one of stale) {
        this.#store.run(
          "UPDATE session SET retired = 1, updated_at = ? WHERE id = ?",
          this.#now(),
          one.id,
        );
        this.#hide(one.id);
        this.#changed(one.id);
      }
      for (const one of [...this.#live.values()])
        if (stale.some((gone) => gone.id === one.record.id))
          void this.#letGo(one);
    }
    const live = instances.filter((one) => one.runtime === agent.runtime);
    const currentId = this.#store.value<string>(
      "SELECT session_id FROM agent_context WHERE project_id = ? AND agent_id = ?",
      projectId,
      agent.id,
    );
    const current = live.find((one) => one.id === currentId);
    // How far an instance was shown the chat the turn is in. The current instance's mark on it is
    // in the chat's member row until the instance leaves; another instance keeps it in `session_seen`.
    const shown = (one: SessionRecord): number => {
      const chat = input.conversationId;
      if (chat === undefined) return 0;
      return Math.max(
        this.#store.value<number>(
          "SELECT last_seq FROM session_seen WHERE session_id = ? AND conversation_id = ?",
          one.id,
          chat,
        ) ?? 0,
        one.id === currentId
          ? (input.marks().find((mark) => mark.conversationId === chat)
              ?.lastSeq ?? 0)
          : 0,
      );
    };
    // The instance for this directory: the one shown the chat furthest, then the current one,
    // then the one last written to.
    const startingHere = live.filter((one) => one.cwd === input.cwd);
    const there = startingHere.sort(
      (a, b) =>
        shown(b) - shown(a) ||
        (a.id === currentId
          ? -1
          : b.id === currentId
            ? 1
            : b.updatedAt - a.updatedAt),
    )[0];
    if (current !== undefined && current === there)
      return { record: current, carried: new Map(), reason: "current" };
    const now = this.#now();
    const record: SessionRecord = there ?? {
      id: newId(),
      agentId: agent.id,
      conversationId: null,
      projectId,
      taskId: null,
      purpose: "chat",
      runtime: agent.runtime,
      nativeId: null,
      cwd: input.cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    const carried = new Map<string, { from: number; upTo: number }>();
    this.#store.transaction(() => {
      if (there === undefined) this.#insert(record);
      const marks = input.marks();
      // What the instance leaving was shown each chat stays with it, for a turn that goes back.
      if (current !== undefined)
        for (const mark of marks)
          if (mark.sessionId === current.id)
            this.#store.run(
              "INSERT INTO session_seen (session_id, conversation_id, last_seq) VALUES (?, ?, ?) ON CONFLICT (session_id, conversation_id) DO UPDATE SET last_seq = excluded.last_seq",
              current.id,
              mark.conversationId,
              mark.lastSeq,
            );
      for (const mark of marks) {
        const told =
          this.#store.value<number>(
            "SELECT last_seq FROM session_seen WHERE session_id = ? AND conversation_id = ?",
            record.id,
            mark.conversationId,
          ) ?? 0;
        // How far this instance was shown the chat, and no further back than where the agent's
        // context starts in it.
        const shown = Math.max(told, mark.from ?? 0);
        this.#store.run(
          "UPDATE participant SET session_id = ?, last_seq = ? WHERE conversation_id = ? AND agent_id = ?",
          record.id,
          shown,
          mark.conversationId,
          agent.id,
        );
        // The context went on in that chat without this instance: what it got to there is handed
        // over by the caller.
        if (mark.lastSeq > shown)
          carried.set(mark.conversationId, { from: shown, upTo: mark.lastSeq });
      }
      this.#store.run(
        "INSERT INTO agent_context (project_id, agent_id, session_id) VALUES (?, ?, ?) ON CONFLICT (project_id, agent_id) DO UPDATE SET session_id = excluded.session_id",
        projectId,
        agent.id,
        record.id,
      );
    });
    if (there === undefined) this.#show(record);
    this.#warn(
      `[sessions] ${agent.name} in ${projectId}: ${there === undefined ? "a new context instance" : "another context instance"} for ${input.cwd}${current === undefined ? "" : ` (was ${current.cwd})`}`,
    );
    return {
      record,
      carried,
      reason:
        there === undefined
          ? stale.length > 0
            ? "new runtime"
            : "new"
          : "another instance",
    };
  }

  /**
   * The session that holds an agent's side of a conversation now.
   * For a chat whose agent shares a context with the project's other chats, it is the context's
   * current instance that the chat's member row points at.
   */
  of(agentId: string, conversationId: string): SessionRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM session WHERE agent_id = ? AND conversation_id = ? AND purpose = 'chat' AND retired = 0
       ORDER BY id IS (SELECT p.session_id FROM participant p WHERE p.agent_id = session.agent_id AND p.conversation_id = session.conversation_id) DESC, created_at DESC, rowid DESC LIMIT 1`,
      agentId,
      conversationId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** Default to the member’s current session. A caller can continue a specific
   * session or explicitly request a fresh one with null. */
  ensure(
    agent: AgentSnapshot,
    conversationId: string,
    cwd: string,
    previous?: string | null,
  ): SessionRecord {
    const existing =
      previous === undefined
        ? this.of(agent.id, conversationId)
        : previous === null
          ? undefined
          : this.get(previous);
    if (
      existing &&
      !existing.retired &&
      existing.agentId === agent.id &&
      existing.purpose === "chat" &&
      existing.conversationId === conversationId &&
      // An instance of a project's context is no chat's side (`AgentContext.forTurn`).
      existing.projectId === null &&
      existing.runtime === agent.runtime
    ) {
      if (existing.taskId !== null && existing.cwd !== cwd) {
        this.#store.run(
          "UPDATE session SET cwd = ? WHERE id = ?",
          cwd,
          existing.id,
        );
        existing.cwd = cwd;
      }
      return existing;
    }
    const record = this.#newChat(agent, conversationId, cwd);
    this.#store.transaction(() => {
      this.#insert(record);
      // A fresh session replaces the previous one only for this member.
      this.#store.run(
        "UPDATE participant SET session_id = ?, last_seq = 0 WHERE conversation_id = ? AND agent_id = ?",
        record.id,
        conversationId,
        agent.id,
      );
    });
    this.#show(record);
    return record;
  }

  #newChat(
    agent: AgentSnapshot,
    conversationId: string,
    cwd: string,
  ): SessionRecord {
    const now = this.#now();
    return {
      id: newId(),
      agentId: agent.id,
      conversationId,
      projectId: null,
      taskId:
        this.#store.value<string | null>(
          "SELECT COALESCE(task_id,bug_review_task_id) FROM conversation WHERE id = ?",
          conversationId,
        ) ?? null,
      purpose: "chat",
      runtime: agent.runtime,
      nativeId: null,
      cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
  }

  /** Open before changing the recipient. A provisional row is retired until
   * commit, so failed launches and interrupted switches can never be resumed. */
  async prepareHandoff(
    agent: AgentSnapshot,
    conversationId: string,
    name: string,
    cwd: string,
    additionalDirectories: readonly string[],
    commit: (id: string) => void,
  ): Promise<void> {
    const record = this.#newChat(agent, conversationId, cwd);
    record.retired = true;
    this.#insert(record);
    let old: string[];
    try {
      await this.open(record, agent, name, {
        hostQuestions: true,
        additionalDirectories,
      });
      old = this.#store.transaction(() => {
        commit(record.id);
        // Only retire the private sessions. Project-wide sessions may still
        // serve other topics and never have a conversation_id.
        const rows = this.#store.all<Row>(
          "UPDATE session SET retired = 1, updated_at = ? WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0 RETURNING id",
          this.#now(),
          conversationId,
        );
        this.#store.run(
          "UPDATE session SET retired = 0 WHERE id = ?",
          record.id,
        );
        return rows.map((row) => String(row.id));
      });
    } catch (error) {
      const live = this.#live.get(record.id);
      if (live) await this.#letGo(live);
      throw error;
    }
    record.retired = false;
    this.#show(record);
    for (const id of old) {
      const live = this.#live.get(id);
      if (live) void this.#letGo(live);
      this.#hide(id);
      this.#changed(id);
    }
  }

  /**
   * An instance of a context was shown a chat up to `seq`: from then on it is told only what
   * came after, in that chat as in the one it is working in. The chat's member row says the same
   * while it points at this instance, so a turn in that chat starts from there and not from the
   * beginning.
   */
  markTold(sessionId: string, conversationId: string, seq: number): void {
    this.#store.run(
      "INSERT INTO session_seen (session_id, conversation_id, last_seq) VALUES (?, ?, ?) ON CONFLICT (session_id, conversation_id) DO UPDATE SET last_seq = excluded.last_seq",
      sessionId,
      conversationId,
      seq,
    );
    this.#store.run(
      "UPDATE participant SET last_seq = ? WHERE session_id = ? AND conversation_id = ? AND last_seq < ?",
      seq,
      sessionId,
      conversationId,
      seq,
    );
  }

  /**
   * One turn in a session of the host's own: `prompt` given as it is (verbatim, with none of the
   * agent's instructions around it, and with none of the host's tools to call), its answer, and the
   * session retired as soon as it ends.
   *
   * This is how a chat's title is tidied (`conversations/title.ts`) without borrowing the chat's
   * own session: what is asked here never enters the conversation's context. It is no side of any
   * chat (`purpose: "naming"`), so nothing that reads a chat's sessions finds it; what it spends
   * is the chat's all the same, since its row names the conversation. A turn that runs past
   * `timeoutMs` is stopped, and what it had said by then is thrown away. The time is the caller's
   * whatever the runtime does: a runtime session that is still being opened when it runs out is
   * never given the words, and is let go when its opening ends.
   */
  async oneshot(
    agent: AgentSnapshot,
    input: {
      /** Use the tool restrictions of a Leader with no host tools or questions. */
      restricted?: boolean;
      signal?: AbortSignal;
      /** The chat whose spending this is; null for a turn that belongs to no chat. */
      conversationId: string | null;
      /** Title requests use the agent's own directory. Structured output uses the selected project. */
      cwd: string;
      outputSchema?: SessionOptions["outputSchema"];
      /** What it is asked, word for word. */
      prompt: string;
      /** What the session is called while it is open. */
      name: string;
      /** How long the one turn may take. */
      timeoutMs: number;
    },
  ): Promise<{
    text: string;
    structuredOutput?: unknown;
    end: RunEnd;
    elapsedMs: number;
    /** The turn ran out of time: it was stopped, and `text` is nothing. */
    timedOut: boolean;
  }> {
    const now = this.#now();
    const record: SessionRecord = {
      id: newId(),
      agentId: agent.id,
      conversationId: input.conversationId,
      projectId: null,
      taskId: null,
      purpose: "naming",
      runtime: agent.runtime,
      nativeId: null,
      cwd: input.cwd,
      model: modelIdOf(agent.model),
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    input.signal?.throwIfAborted();
    this.#insert(record);
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Said by the clock, and never taken back: from then on nothing more is asked of the runtime,
    // wherever its opening stands.
    let timedOut = false;
    const cancel = () => {
      void this.stop(record.id).catch(() => undefined);
    };
    input.signal?.addEventListener("abort", cancel, { once: true });
    const running = this.run(record, agent, input.prompt, input.name, {
      ...(input.restricted ? { restrictFork: true } : {}),
      verbatim: true,
      outputSchema: input.outputSchema,
      // Asked once the runtime session is open and before it is given the words: a turn whose time
      // ran out while its session was still being opened asks nothing of it.
      go: () => !timedOut && !input.signal?.aborted,
    });
    // What is open for the turn is let go, as soon as there is something to let go of. It may be
    // nobody yet: a runtime session that was still being opened when the turn ran out of time.
    const release = (): void => {
      const live = this.#live.get(record.id);
      if (live !== undefined) void this.#letGo(live);
    };
    try {
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), input.timeoutMs);
      });
      const outcome = await Promise.race([running, late]);
      if (outcome === undefined) {
        timedOut = true;
        // A turn under way is stopped. A runtime session still being opened is left to finish
        // opening by itself: nothing is asked of it when it does (`go`), and it is let go then,
        // by the watch the end of this method keeps. The answer is not waited for either way.
        await this.stop(record.id).catch(() => undefined);
        return {
          text: "",
          end: { status: "aborted" },
          elapsedMs: Date.now() - started,
          timedOut: true,
        };
      }
      return {
        text:
          input.outputSchema && record.runtime === "codex"
            ? answerOf(
                outcome.rows
                  .filter((row) => row.role === "assistant")
                  .slice(-1),
              )
            : answerOf(outcome.rows),
        ...(outcome.structuredOutput === undefined
          ? {}
          : { structuredOutput: outcome.structuredOutput }),
        end: outcome.end,
        elapsedMs: Date.now() - started,
        timedOut: false,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancel);
      // Over as soon as it answered, or as soon as its time ran out: the row says so, and its
      // process is let go now rather than when it goes idle.
      this.#store.run(
        "UPDATE session SET retired = 1, updated_at = ? WHERE id = ?",
        this.#now(),
        record.id,
      );
      release();
      // The turn may still be ending, stopped, or an opening that outlasted its time: whatever it
      // leaves open is let go when it settles.
      void running.catch(() => undefined).then(release);
    }
  }

  /* ---------------------------------------------------------------- running */

  /**
   * The open runtime session for this one: the one already open, resumed, or newly opened. One
   * whose process ended between the turns is let go first, and the conversation is opened again:
   * what comes back is a session a turn can run in, and the one the caller keeps is the one that
   * runs (the runtime's own may be gone, and then it is a new session).
   */
  async open(
    record: SessionRecord,
    agent: AgentSnapshot,
    name: string,
    turn?: TurnOpen,
  ): Promise<Live> {
    // A project session can serve several chats. Reopen on a change in either
    // direction, including returning to a chat with no local override.
    const override = agent.modelOverride ?? null;
    if (override && !override.startsWith(agent.runtime + ":"))
      throw new Unavailable("The agent runtime changed. Choose another model.");
    const changedModel = (record.modelOverride ?? null) !== override;
    const leader = this.isLeader(record) || turn?.restrictFork === true;
    const settings = await this.#resolveProjectSettings(record);
    const { rust } = settings;
    const open = this.#live.get(record.id);
    if (open !== undefined) {
      // The same conversation to the runtime, in other directories or under a changed Rust
      // toolchain configuration: release the old process and reopen/resume with the new one.
      if (
        !open.gone &&
        (changedModel ||
          open.leader !== leader ||
          open.profileId !== (agent.profileId ?? null) ||
          !sameDirectories(open.directories, turn?.additionalDirectories) ||
          open.rustSignature !== rust.signature ||
          (open.draining && !open.running && !open.hasWork))
      ) {
        if (!open.draining) {
          this.#warn(
            open.rustSignature !== rust.signature
              ? `[sessions] Rust build acceleration configuration changed; ${record.runtime} is opened again with the updated toolchain`
              : `[sessions] the role or working directories changed; ${record.runtime} is opened again there`,
          );
        }
        await this.#letGo(open);
      } else {
        if (!open.gone) {
          open.watchAsk(turn?.onAsk);
          return open;
        }
        await this.#letGo(open);
      }
    }
    const opening = this.#opening.get(record.id);
    if (opening !== undefined) {
      const live = await opening;
      if (live.leader !== leader)
        throw new Unavailable("Leader changed while opening. Retry.");
      live.watchAsk(turn?.onAsk);
      return live;
    }
    if (changedModel || override) {
      record.model = modelIdOf(override ?? agent.model);
      record.modelOverride = override;
      this.#store.run(
        "UPDATE session SET model = ?, model_override = ? WHERE id = ?",
        record.model,
        override,
        record.id,
      );
    }
    const started = this.#openRuntime(
      record,
      agent,
      name,
      turn?.hostQuestions === true,
      turn?.onAsk,
      turn?.additionalDirectories ?? [],
      settings,
      turn,
    ).finally(() => this.#opening.delete(record.id));
    this.#opening.set(record.id, started);
    const live = await started;
    if (
      live.leader !== (this.isLeader(record) || turn?.restrictFork === true)
    ) {
      await this.#letGo(live);
      throw new Unavailable("Leader changed while opening. Retry.");
    }
    if (this.#closing) live.releasing();
    live.watchAsk(turn?.onAsk);
    return live;
  }

  /**
   * The turn a reply is: given to the runtime, folded on the way, ended as the runtime ended it.
   * The record the turn ran in is in the answer: the side may have moved to a new session on the way.
   *
   * `go` is asked once the runtime session is open and before it is given the words: a reply that
   * was stopped while the session was being opened says false there, and nothing is asked of the
   * runtime.
   */
  async run(
    record: SessionRecord,
    agent: AgentSnapshot,
    text:
      | string
      | ((live: Live) => Promise<{
          prompt: string;
          images: readonly InputImage[];
          contextSources?: StoredTurnContextSources | undefined;
        }>),
    name: string,
    hooks: TurnOptions &
      Pick<TurnOpen, "onAsk"> & {
        go?: () => boolean;
        onStart?: (start: { runFrom: number; sessionId: string }) => void;
        /** Images for the turn's first prompt. */
        images?: readonly InputImage[];
      } = {},
  ): Promise<RunOutcome & { record: SessionRecord }> {
    // Said before the session is opened: its tools are served while it opens, and read it; and a
    // title the runtime reports as it opens names this chat (`ChatTitles.chatOf`).
    if (hooks.chat !== undefined) {
      record.spokeIn = hooks.chat;
      const open = this.#live.get(record.id);
      if (open !== undefined) open.record.spokeIn = hooks.chat;
    }
    // Said before the session is opened too: its tools are served while it opens.
    this.#speaksFor(record, hooks.chat, hooks.request);
    let first = await this.open(record, agent, name, hooks);
    first.chat = hooks.chat ?? null;
    first.record.spokeIn = hooks.chat ?? null;
    let prepared:
      | {
          prompt: string;
          images: readonly InputImage[];
          contextSources?: StoredTurnContextSources | undefined;
        }
      | undefined;
    for (let attempt = 0; ; attempt++) {
      if (hooks.go !== undefined && !hooks.go())
        return { end: { status: "aborted" }, rows: [], record: first.record };
      try {
        if (prepared === undefined) {
          prepared =
            typeof text === "function"
              ? await text(first)
              : { prompt: text, images: hooks.images ?? [] };
          if (hooks.go !== undefined && !hooks.go())
            return {
              end: { status: "aborted" },
              rows: [],
              record: first.record,
            };
        }
        // Prompt commands (including Claude /goal and /loop) stay verbatim.
        // Structured goals use the runtime's control channel and an ordinary
        // first prompt, so the initiating turn is tracked like any other.
        const goal =
          hooks.verbatim &&
          hooks.hostQuestions &&
          !record.taskId &&
          (first.session.goal ||
            record.runtime === "codex" ||
            record.runtime === "dsh")
            ? /^\/goal(?:\s+(.+))?$/i.exec(prepared.prompt)
            : null;
        let prompt = prepared.prompt;
        if (goal) {
          const result = await first.goalCommand(goal[1] ?? "");
          if ("controlText" in result)
            return {
              end: { status: "completed" },
              rows: [],
              record: first.record,
              controlText: result.controlText,
            };
          if (hooks.go && !hooks.go())
            return {
              end: { status: "aborted" },
              rows: [],
              record: first.record,
            };
          prompt = result.objective;
        }
        const words =
          hooks.verbatim === true || first.instructed || first.resumed
            ? prompt
            : withInstructions(
                prompt,
                sessionInstructions(agent, first.fallbackStyle),
              );
        const turnSources = prepared.contextSources ?? hooks.contextSources;
        const onStart =
          (first.fallbackStyle && !hooks.verbatim) || turnSources !== undefined
            ? (start: { runFrom: number; sessionId: string }) => {
                if (first.fallbackStyle && !hooks.verbatim) {
                  first.fallbackStyle = "";
                }
                if (turnSources !== undefined) {
                  this.#saveTurnContextSources(start.sessionId, turnSources);
                }
                hooks.onStart?.(start);
              }
            : hooks.onStart;
        return {
          ...(await first.prompt(
            words,
            onStart,
            prepared.images,
            hooks.origin,
            hooks.taskRunId ?? null,
          )),
          record: first.record,
        };
      } catch (error) {
        // The process ended between the turns: open the conversation again, and give it the words.
        if (!(error instanceof Gone) || attempt > 0) throw error;
        await this.#letGo(first);
        first = await this.open(record, agent, name, hooks);
        first.chat = hooks.chat ?? null;
        first.record.spokeIn = hooks.chat ?? null;
        if (typeof text === "function") prepared = undefined;
      }
    }
  }

  /**
   * What the turn under way in a session speaks for — the chat (`TurnOptions.chat`), and the
   * request of another agent it answers (`TurnOptions.request`) — is this turn's own and never
   * the last turn's: a turn that names no chat and answers no request speaks for none. An
   * instance of an agent's context answers from each of a project's chats, and for one request of
   * another agent; a turn of it that is neither must not act for the chat or the request before.
   */
  #speaksFor(
    record: SessionRecord,
    chat: string | undefined,
    request: string | undefined,
  ): void {
    const key = this.#turnOf(record);
    if (chat === undefined) this.#chats.delete(key);
    else this.#chats.set(key, chat);
    if (request === undefined) this.#requests.delete(key);
    else this.#requests.set(key, request);
  }

  /** What a session is a turn of, as its tools' readers are kept by it. */
  #turnOf(record: SessionRecord): string {
    return record.projectId === null || record.conversationId !== null
      ? record.id
      : `${record.projectId}\u0000${record.agentId}`;
  }

  /** The sessions open now that are instances of an agent's context in a project. */
  openOf(projectId: string, agentId: string): string[] {
    return [...this.#live.values()]
      .filter(
        (one) =>
          one.record.projectId === projectId && one.record.agentId === agentId,
      )
      .map((one) => one.record.id);
  }

  /**
   * Let go of what is open for a session, if anything is: its process ends and the runtime's
   * conversation stays where the runtime keeps it, to be taken up by the next turn there.
   */
  async letGo(recordId: string): Promise<void> {
    const live = this.#live.get(recordId);
    if (live !== undefined) await this.#letGo(live);
  }

  /** The runtime session that is open for this one, while one is. */
  live(recordId: string): Live | undefined {
    return this.#live.get(recordId);
  }

  /**
   * Executable slash commands last observed from a live session, or from the
   * bounded per-(machine, runtime, cwd) in-memory cache when the target session
   * has not opened or advertised commands yet. A live session's explicit report
   * (including `[]`) is authoritative over the cache.
   */
  observedCommands(options: {
    sessionId?: string | null | undefined;
    machineId: string;
    runtime: string;
    cwd: string;
  }):
    | {
        readonly commands: readonly CommandEntry[];
        readonly observedAt: string;
        readonly live: boolean;
      }
    | undefined {
    const live =
      options.sessionId != null
        ? this.#live.get(options.sessionId)?.availableCommands
        : undefined;
    if (live !== undefined) {
      return {
        commands: live.commands,
        observedAt: live.observedAt,
        live: true,
      };
    }
    const key = `${options.machineId}\0${options.runtime}\0${options.cwd}`;
    const cached = this.#knownCommands.get(key);
    if (cached === undefined) return undefined;
    return {
      commands: cached.commands,
      observedAt: cached.observedAt,
      live: false,
    };
  }

  /**
   * Give the runtime session holding a question the person's answer (`Session.answerQuestion`):
   * what it answered with, and the turn goes on. Null when the session is not open any more, or
   * its runtime takes no answer of the host's. A question that is already settled is the
   * runtime's own to say, in the outcome's `code` (`already_resolved`, `unknown_request`).
   */
  async answerQuestion(
    recordId: string,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome | null> {
    const live = this.#live.get(recordId);
    const ask = live?.session.answerQuestion;
    if (live === undefined || ask === undefined) return null;
    return await ask.call(live.session, requestId, answer);
  }

  #bugReview(record: SessionRecord): boolean {
    return (
      record.conversationId !== null &&
      record.taskId !== null &&
      !!this.#store.value(
        "SELECT 1 FROM conversation WHERE id=? AND bug_review_task_id IS NOT NULL",
        record.conversationId,
      )
    );
  }

  #browserToolsFor(
    record: SessionRecord,
    leader: boolean,
  ): Promise<TaskToolServer | undefined> | undefined {
    // Leader sessions and naming turns are strictly barred from `yuki-browser`.
    if (leader || this.#bugReview(record) || record.purpose !== "chat")
      return undefined;
    const isLeader = (): boolean => this.isLeader(record);
    if (record.conversationId) {
      const own = record.conversationId;
      return this.#browserTools?.(record.agentId, own, {
        chat: () => this.chatOf(record) ?? own,
        isLeader,
      });
    }
    if (record.projectId) {
      return this.#browserTools?.(record.agentId, null, {
        projectId: record.projectId,
        chat: () => this.chatOf(record),
        isLeader,
      });
    }
    return undefined;
  }

  #toolsFor(record: SessionRecord) {
    if (record.purpose !== "chat") return;
    // What a turn of this session is about is read each time a tool asks, never taken from when
    // the session was opened: the same session answers from each of a project's chats, and for
    // one request of another agent.
    const turn = {
      chat: () => this.chatOf(record),
      request: () => this.requestOf(record),
    };
    if (record.conversationId) {
      // A chat's own session speaks in that chat whenever no turn says another: a task's run,
      // which is served the task's tools by that chat, never names one.
      const own = record.conversationId;
      return this.#conversationTools?.(record.agentId, own, {
        ...turn,
        chat: () => this.chatOf(record) ?? own,
      });
    }
    // An instance of an agent's context in a project: the tools are served once for it and
    // read the chat of the turn under way each time they are asked, since the same session is
    // used from each of the project's chats.
    if (record.projectId)
      return this.#conversationTools?.(record.agentId, null, {
        projectId: record.projectId,
        ...turn,
      });
    return;
  }

  /**
   * The conversation the turn under way in this session speaks in, if one does. Null for a
   * session nobody is speaking in: a tool of it then has no chat to act for.
   */
  chatOf(record: SessionRecord): string | null {
    return this.#chats.get(this.#turnOf(record)) ?? null;
  }

  /**
   * The request of another agent the turn under way in this session answers, if one does: a tool
   * of it then may answer it, and none other may.
   */
  requestOf(record: SessionRecord): string | null {
    return this.#requests.get(this.#turnOf(record)) ?? null;
  }

  /**
   * Take up again a session of an SSH machine that a host starting again finds there: the agent's
   * runtime session on the machine is attached from what the transcript stood at, and the turn
   * under way there, if any, is a turn of this host's until it ends (`outcome`; null where none
   * was). `tools` serves the host's tools to it again, as the ones it was opened with.
   * `gone` when the machine no longer has it, with why, in the machine's or the host's words.
   *
   * A turn that went on there while nobody read it is this host's, and its end is read now:
   * whether it is still going, or ended after the transcript stood (it used to be passed over,
   * and the run went on from the turn before it). A session that is over there is taken up all
   * the same where its turn so ended: what it said is kept on the machine until a host reads it
   * (a session with nothing under way is let go there when no host is connected). Nothing runs in
   * that session again: the next turn opens the conversation where it stood.
   */
  /** Whether sessions on `machineId` are hosted by an out-of-process daemon that survives host restarts. */
  isDaemonHosted(machineId: string | null | undefined): boolean {
    return this.#daemonFor(machineId) !== null;
  }

  /** Whether the local SessionBroker is currently connected (used by startup recovery). */
  isLocalBrokerOnline(): boolean {
    return this.#localDaemon?.connected === true;
  }

  /**
   * Take up a task session on a daemon-hosted machine after host restart.
   */
  async resumeTask(record: SessionRecord, agent: AgentSnapshot, runId: string) {
    return this.#attach(record, agent, { taskRunId: runId, observe: false });
  }

  /**
   * Take up an ordinary chat session on a daemon-hosted machine after host restart.
   */
  async resumeChat(record: SessionRecord, agent: AgentSnapshot) {
    return this.#attach(record, agent, { taskRunId: null, observe: false });
  }

  /** Restore only processes this host still owns. Active runs and chats have their own
   * reader. Merely observing a child must not create a turn, run or message. */
  async rejoinBackground(machineId: string): Promise<void> {
    const sshId = this.#machineNamed(machineId);
    const targets: readonly RemoteRuntimes[] =
      sshId !== null
        ? [this.#remote(sshId)]
        : (this.#localDaemon?.allRuntimes() ?? []);
    for (const remote of targets) {
      await this.#rejoinBackgroundOn(machineId, remote);
    }
  }

  async #rejoinBackgroundOn(
    machineId: string,
    remote: RemoteRuntimes,
  ): Promise<void> {
    const program = remote.joined;
    if (program === null) return;
    const entries = await remote.sessionsOf();
    for (const entry of entries) {
      if (this.#closing || remote.joined !== program) return;
      if (
        !entry.live ||
        !entry.nativeWork ||
        !entry.hostId ||
        this.#live.has(entry.hostId) ||
        this.#opening.has(entry.hostId) ||
        this.#attaching.has(entry.hostId)
      )
        continue;
      const record = this.get(entry.hostId);
      if (
        !record ||
        record.retired ||
        record.purpose !== "chat" ||
        record.nativeId !== entry.sessionId ||
        record.runtime !== entry.runtimeId ||
        this.#hasActivePersistedTurn(record)
      )
        continue;
      const agent = this.#agentOf(record.agentId);
      const agentMachine = agent?.machineId ?? this.#primary.id;
      if (
        !agent ||
        agentMachine !== machineId ||
        agent.runtime !== record.runtime ||
        entry.restricted !== this.isLeader(record) ||
        record.cwd !== entry.cwd
      )
        continue;
      const opening = this.#attach(record, agent, { observe: true })
        .then((result) => {
          if ("gone" in result) throw new Unavailable(result.why);
          return result.live;
        })
        .finally(() => this.#opening.delete(record.id));
      this.#opening.set(record.id, opening);
      void opening.catch((error) =>
        this.#warn(`[sessions] rejoining background work: ${messageOf(error)}`),
      );
    }
  }

  async #attach(
    record: SessionRecord,
    agent: AgentSnapshot,
    options?: {
      readonly taskRunId?: string | null | undefined;
      readonly observe?: boolean | undefined;
    },
  ) {
    this.#attaching.add(record.id);
    let tools: TaskToolServer | undefined;
    let browserTools: TaskToolServer | undefined;
    let attached = false;
    try {
      tools = await this.#toolsFor(record);
      browserTools = await this.#browserToolsFor(record, this.isLeader(record));
      const combinedTools: SessionTools | undefined =
        tools === undefined && browserTools === undefined
          ? undefined
          : {
              ...(tools === undefined ? {} : { server: tools.server }),
              async close() {
                await Promise.allSettled([
                  ...(tools === undefined ? [] : [tools.close()]),
                  ...(browserTools === undefined ? [] : [browserTools.close()]),
                ]);
              },
            };
      const taken = await this.#rejoin(
        record,
        agent,
        combinedTools,
        options?.taskRunId,
        options?.observe === true,
        tools?.server,
        browserTools?.server,
      );
      attached = !("gone" in taken);
      return taken;
    } finally {
      this.#attaching.delete(record.id);
      if (!attached) {
        await Promise.allSettled([
          ...(tools === undefined ? [] : [tools.close()]),
          ...(browserTools === undefined ? [] : [browserTools.close()]),
        ]);
      }
    }
  }

  async #rejoin(
    record: SessionRecord,
    agent: AgentSnapshot,
    tools?: SessionTools | undefined,
    taskRunId?: string | null | undefined,
    observing = false,
    yukiServer?: McpServer | undefined,
    browserServer?: McpServer | undefined,
  ): Promise<
    | { live: Live; outcome: Promise<RunOutcome> | null }
    | { gone: true; why: string }
  > {
    const sshId = this.#machineNamed(agent.machineId);
    if (sshId === null && this.#localDaemon !== undefined) {
      if (
        !this.#localDaemon.connected &&
        !(await this.#localDaemon.tryConnectExisting())
      ) {
        return {
          gone: true,
          why: "the local session broker is no longer running",
        };
      }
    }
    const remote = this.#daemonFor(agent.machineId, record.nativeId);
    if (remote === null || record.nativeId === null)
      return { gone: true, why: "the session is not on a daemon machine" };
    const runtime = remote.get(record.runtime);
    if (runtime === undefined)
      return {
        gone: true,
        why: `${record.runtime} is not a runtime that machine has`,
      };
    let taken: Taken;
    const named = new Map<
      string,
      { url: string; headers: Readonly<Record<string, string>> }
    >();
    const primaryServer = yukiServer ?? tools?.server;
    const yukiServed =
      primaryServer === undefined ? undefined : remote.servedOf(primaryServer);
    if (primaryServer !== undefined && yukiServed !== undefined)
      named.set(primaryServer.name, yukiServed);
    if (!this.isLeader(record) && browserServer !== undefined) {
      const served = remote.servedOf(browserServer);
      if (served !== undefined) named.set(browserServer.name, served);
    }
    for (const server of this.isLeader(record) || this.#bugReview(record)
      ? []
      : (this.#mcp?.serversFor(record.agentId, record.runtime) ?? [])) {
      if (!("type" in server) || server.type !== "http") continue;
      const served = remote.servedOf(server);
      if (served !== undefined) named.set(server.name, served);
    }
    try {
      taken = await remote.resume(
        record.nativeId,
        yukiServed,
        named.size === 0 ? undefined : named,
      );
    } catch (error) {
      return { gone: true, why: messageOf(error) };
    }
    const over = taken.reason ?? "the session is over on the machine";
    if (this.#closing || this.get(record.id)?.nativeId !== record.nativeId)
      return { gone: true, why: "the owner of the session changed" };
    const ringLastSeq = taken.session.records().at(-1)?.seq ?? -1;
    // Guard against stale `remote_seq` left over from a previous daemon process whose ring had
    // higher sequence numbers than the newly opened daemon session, and persist the healed reset.
    if (record.remoteSeq !== null && record.remoteSeq > ringLastSeq) {
      record.remoteSeq = null;
      this.#store.run(
        "UPDATE session SET remote_seq = NULL WHERE id = ?",
        record.id,
      );
    }
    const ended =
      !observing &&
      turnEndedIn(taken.session, record.remoteSeq, record.runtime);
    if (!observing && !ended && !taken.underWay)
      await this.reconcile(record, taskRunId ?? null, remote, taken.session);
    if (taken.dead && !ended) {
      this.#settlePersisted(record.id, "stopped", "all");
      return { gone: true, why: over };
    }
    const live = this.#makeLive(record, remote, {
      session: taken.session,
      nativeWorkPrefix: taken.nativeWorkPrefix,
      replayFromSeq: taken.replayFromSeq,
      directories: taken.additionalDirectories,
      rustSignature: taken.rustSignature,
      profileId: taken.profileId ?? null,
      leader: this.isLeader(record),
      resumed: true,
      instructed: true,
      skipBefore: record.remoteSeq ?? -1,
      // The turn is begun before the replay, as one still going there is, so that what it said
      // from where the transcript stood is folded into it and not passed over.
      underWay: !observing && (taken.underWay || ended),
      taskRunId: taskRunId ?? null,
      pendingRequests: taken.pendingRequests,
      tools,
      images: sessionImages(taken.session, declaredImages(runtime)),
    });
    this.#registerLive(live);
    if (!taken.dead) void this.#captureNativeFile(live);
    // The replay was at the taking up: what the turn said is in the transcript. The session is
    // over there, and says so here as one ended under a host does.
    if (taken.dead) live.closed(over);
    return { live, outcome: live.rejoined };
  }

  /**
   * Let go of every session of an SSH machine that is open, as the host stops (`Live.detach`):
   * nothing is asked of the machine, the turns go on there, and whoever waited for one is let on
   * his own. A task's run that worked in one knows better than to take that for its end.
   */
  detachRemote(options?: { deferToolClose?: boolean }): () => void {
    const closers: Array<() => void> = [];
    for (const live of [...this.#live.values()]) {
      if (live.remote && !live.detached && !live.gone) {
        const closeTools = this.#detach(live, options);
        if (closeTools !== undefined) closers.push(closeTools);
      }
    }
    return () => {
      for (const close of closers) close();
    };
  }

  /**
   * Compact this session. `Session.compact` when the runtime has it; otherwise the text is a
   * prompt, which is how a slash command runs.
   */
  async compact(
    record: SessionRecord,
    agent: AgentSnapshot,
    text: string,
    name: string,
    hooks: TurnOpen & {
      go?: () => boolean;
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      origin?: InputOrigin;
    } = {},
  ): Promise<RunOutcome & { record: SessionRecord }> {
    const live = await this.open(record, agent, name, hooks);
    if (hooks.go !== undefined && !hooks.go())
      return { end: { status: "aborted" }, rows: [], record: live.record };
    return {
      ...(await live.compact(text, hooks.onStart, hooks.origin)),
      record: live.record,
    };
  }

  /**
   * Hold text for the next turn of a session that is open (`Session.queue`). Undefined when it is not
   * open or the runtime would not take it: the caller still owns the text.
   */
  async enqueue(
    recordId: string,
    text: string,
    holdId: string,
    hooks: {
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      onAsk?: (ask: ChatAsk | null) => void;
      origin?: InputOrigin;
      /** The conversation the held turn will speak in (`TurnOptions.chat`). */
      chat?: string;
    } = {},
    images: readonly InputImage[] = [],
  ): Promise<HeldTurn | undefined> {
    const live = this.#live.get(recordId);
    if (!live || live.leader !== this.isLeader(live.record)) return;
    if (hooks.chat !== undefined) {
      live.chat = hooks.chat;
      live.record.spokeIn = hooks.chat;
    }
    // The held turn speaks in the chat it is held for, and answers no request of another agent.
    this.#speaksFor(
      live.record,
      hooks.chat ?? live.chat ?? undefined,
      undefined,
    );
    return await live.enqueue(text, holdId, hooks, images);
  }

  /** Deliver a held input now. `rejected` when it is not still waiting. */
  async sendHeld(recordId: string, holdId: string): Promise<HeldLanding> {
    const live = this.#live.get(recordId);
    if (!live || live.leader !== this.isLeader(live.record)) return "rejected";
    return await live.sendHeld(holdId);
  }

  /** Take a held input back before its turn starts. */
  async withdrawHold(recordId: string, holdId: string): Promise<boolean> {
    const live = this.#live.get(recordId);
    if (live === undefined) return false;
    return await live.withdrawHold(holdId);
  }

  /** Stop one native task of an open session. */
  async stopTask(recordId: string, taskId: string): Promise<boolean> {
    const live = this.#live.get(recordId);
    if (live === undefined) return false;
    return await live.stopTask(taskId);
  }

  /** What fills an open session's context, asked once. Null when it cannot say. */
  async breakdown(recordId: string): Promise<ContextBreakdown | null> {
    const live = this.#live.get(recordId);
    if (live === undefined) return null;
    const result = await live.breakdown();
    if (result !== null && isValidContextBreakdown(result)) {
      this.#saveBreakdownSnapshot(recordId, result, this.#now());
    }
    return result;
  }

  /**
   * Full context sources report for a session: always returns host-injected sources (even when
   * dormant or on non-Claude runtimes), plus optional exact runtime `contextBreakdown()` and
   * cached snapshot fallback.
   */
  async breakdownReport(
    recordId: string,
    options?: { readonly includeRuntime?: boolean | undefined },
  ): Promise<SessionBreakdownResult> {
    const record = this.get(recordId);
    if (record === undefined) return { breakdown: null };
    const includeRuntime = options?.includeRuntime !== false;
    const persisted = this.#readPersistedContext(recordId);
    const hostSources = buildHostContextSources({
      runtime: record.runtime,
      stored: persisted.sources,
      baseline:
        persisted.sources?.launch === undefined
          ? this.#baselineContextSources(record)
          : {
              instructionsChars: 0,
              hasProjectStyle: false,
              mcpServers: [],
              additionalDirectories: [],
              disallowedTools: [],
            },
      now: this.#now(),
    });
    const cachedBreakdown = persisted.breakdown;
    const cachedAt = cachedBreakdown !== null ? persisted.breakdownAt : null;
    const live = this.#live.get(recordId);
    const liveSupports =
      live !== undefined
        ? live.session.contextBreakdown !== undefined
        : undefined;
    const knownSupports =
      liveSupports ??
      persisted.sources?.launch?.supportsBreakdown ??
      (cachedBreakdown !== null
        ? true
        : defaultRuntimeSupportsBreakdown(record.runtime));

    if (live !== undefined && liveSupports === true) {
      if (!includeRuntime) {
        return {
          breakdown: cachedBreakdown,
          hostSources,
          runtimeBreakdown: {
            status: cachedBreakdown !== null ? "cached" : "available",
            live: true,
            supported: true,
            cached: cachedBreakdown !== null,
            observedAt: cachedAt,
          },
        };
      }
      try {
        const fresh = await live.breakdown();
        if (fresh !== null && isValidContextBreakdown(fresh)) {
          const observedAt = this.#now();
          this.#saveBreakdownSnapshot(recordId, fresh, observedAt);
          return {
            breakdown: fresh,
            hostSources,
            runtimeBreakdown: {
              status: "live",
              live: true,
              supported: true,
              cached: false,
              observedAt,
            },
          };
        }
        return {
          breakdown: cachedBreakdown,
          hostSources,
          runtimeBreakdown: {
            status: cachedBreakdown !== null ? "cached" : "unsupported",
            live: true,
            supported: cachedBreakdown !== null,
            cached: cachedBreakdown !== null,
            observedAt: cachedAt,
          },
        };
      } catch (error) {
        const errText = messageOf(error);
        return {
          breakdown: cachedBreakdown,
          hostSources,
          runtimeBreakdown: {
            status: cachedBreakdown !== null ? "cached" : "failed",
            live: true,
            supported: true,
            cached: cachedBreakdown !== null,
            observedAt: cachedAt,
            error: errText,
          },
        };
      }
    }

    if (live !== undefined) {
      return {
        breakdown: null,
        hostSources,
        runtimeBreakdown: {
          status: "unsupported",
          live: true,
          supported: false,
          cached: false,
          observedAt: null,
        },
      };
    }

    if (cachedBreakdown !== null) {
      return {
        breakdown: cachedBreakdown,
        hostSources,
        runtimeBreakdown: {
          status: "cached",
          live: false,
          supported: true,
          cached: true,
          observedAt: cachedAt,
        },
      };
    }

    return {
      breakdown: null,
      hostSources,
      runtimeBreakdown: {
        status: knownSupports ? "dormant" : "unsupported",
        live: false,
        supported: knownSupports,
        cached: false,
        observedAt: null,
      },
    };
  }

  #readPersistedContext(recordId: string): {
    sources: StoredSessionContextSources | null;
    breakdown: ContextBreakdown | null;
    breakdownAt: number | null;
  } {
    const row = this.#store.get<{
      context_sources_json: string | null;
      context_breakdown_json: string | null;
      context_breakdown_at: number | null;
    }>(
      "SELECT context_sources_json, context_breakdown_json, context_breakdown_at FROM session WHERE id = ?",
      recordId,
    );
    if (row === undefined) {
      return { sources: null, breakdown: null, breakdownAt: null };
    }
    return {
      sources: parseStoredContextSources(row.context_sources_json),
      breakdown: parseStoredBreakdown(row.context_breakdown_json),
      breakdownAt:
        typeof row.context_breakdown_at === "number"
          ? row.context_breakdown_at
          : null,
    };
  }

  #saveLaunchContextSources(
    recordId: string,
    launch: StoredLaunchContextSources,
  ): void {
    const prev = this.#readPersistedContext(recordId).sources;
    const next: StoredSessionContextSources = {
      ...(prev?.lastTurn === undefined ? {} : { lastTurn: prev.lastTurn }),
      launch,
    };
    this.#store.run(
      "UPDATE session SET context_sources_json = ? WHERE id = ?",
      JSON.stringify(next),
      recordId,
    );
  }

  #saveTurnContextSources(
    recordId: string,
    lastTurn: StoredTurnContextSources,
  ): void {
    const prev = this.#readPersistedContext(recordId).sources;
    const next: StoredSessionContextSources = {
      ...(prev?.launch === undefined ? {} : { launch: prev.launch }),
      lastTurn,
    };
    this.#store.run(
      "UPDATE session SET context_sources_json = ? WHERE id = ?",
      JSON.stringify(next),
      recordId,
    );
  }

  #saveBreakdownSnapshot(
    recordId: string,
    breakdown: ContextBreakdown,
    observedAt: number,
  ): void {
    this.#store.run(
      "UPDATE session SET context_breakdown_json = ?, context_breakdown_at = ? WHERE id = ?",
      JSON.stringify(breakdown),
      observedAt,
      recordId,
    );
  }

  #baselineContextSources(record: SessionRecord): BaselineLaunchSources {
    const agent = this.#agentOf(record.agentId);
    const leader = this.isLeader(record);
    const bugReview = this.#bugReview(record);
    let projectId = record.projectId;
    if (projectId === null && record.conversationId !== null) {
      projectId =
        this.#store.value<string | null>(
          "SELECT project_id FROM conversation WHERE id = ?",
          record.conversationId,
        ) ?? null;
    }
    if (projectId === null && record.taskId !== null) {
      projectId =
        this.#store.value<string | null>(
          "SELECT project_id FROM task WHERE id = ?",
          record.taskId,
        ) ?? null;
    }
    const adhdRow =
      projectId !== null
        ? this.#store.get<{ kind: string; adhd_mode: number | null }>(
            "SELECT kind, adhd_mode FROM project WHERE id = ?",
            projectId,
          )
        : undefined;
    const hasProjectStyle =
      adhdRow?.kind === "project" && Number(adhdRow.adhd_mode) === 1;
    const style = hasProjectStyle ? ADHD_STYLE : "";
    const instructions =
      record.purpose === "naming" || agent === undefined
        ? ""
        : sessionInstructions(agent, style);

    const mcpServers: string[] = [];
    if (record.purpose === "chat") {
      if (this.#conversationTools !== undefined) mcpServers.push("yuki");
      if (!leader && !bugReview && this.#browserTools !== undefined)
        mcpServers.push("yuki-browser");
      if (!leader && !bugReview && agent !== undefined) {
        for (const srv of this.#mcp?.serversFor(agent.id, record.runtime) ??
          []) {
          mcpServers.push(srv.name);
        }
      }
    }

    const additionalDirectories: string[] = [];
    if (projectId !== null) {
      const dirs = this.#store.all<{ path: string }>(
        "SELECT d.path FROM project_directory link JOIN directory d ON d.id = link.directory_id WHERE link.project_id = ? ORDER BY link.position ASC",
        projectId,
      );
      for (const dir of dirs) {
        if (dir.path !== record.cwd) additionalDirectories.push(dir.path);
      }
    }

    const restrictions = bugReview
      ? bugReviewRuntimeOptions(record.runtime)
      : undefined;
    const disallowedTools =
      restrictions?.disallowedTools ??
      disallowedToolsFor(record.runtime, {}, false) ??
      [];

    return {
      instructionsChars: instructions.length,
      hasProjectStyle,
      mcpServers,
      additionalDirectories,
      disallowedTools,
      ...(bugReview
        ? { restriction: "bug_review" as const }
        : leader
          ? { restriction: "leader" as const }
          : {}),
    };
  }

  /** Words into the turn of this session, when one is under way and the runtime takes them. */
  async steer(
    recordId: string,
    text: string,
    images: readonly InputImage[] = [],
    origin?: InputOrigin,
  ): Promise<boolean> {
    const live = this.#live.get(recordId);
    if (!live || live.leader !== this.isLeader(live.record)) return false;
    return live.steer(text, images, origin);
  }

  /** Read against the installed version, on the session's own machine. */
  async nativeActions(record: SessionRecord, agent: AgentSnapshot) {
    const machine = this.#machineNamed(agent.machineId);
    const runtime = this.#runtimeOf(record.runtime, machine);
    if (!runtime) throw new Unavailable("The runtime is not available");
    const installation = await this.#installed(runtime, record, machine);
    const refused = refusalsOf(runtime, installation);
    return {
      fork: record.nativeId !== null && refused.fork === undefined,
      structuredOutput: refused.outputSchema === undefined,
    };
  }

  /** Set the runtime's native goal. False when this session has none. */
  async setGoal(
    recordId: string,
    options: {
      objective: string;
      status?: string;
      tokenBudget?: number;
    },
  ): Promise<boolean> {
    const goal = this.#live.get(recordId)?.session.goal;
    const objective = options.objective.trim();
    if (goal === undefined || objective === "") return false;
    const trimmed = options.status?.trim();
    const status =
      trimmed !== undefined && trimmed !== "" && isGoalStatus(trimmed)
        ? trimmed
        : undefined;
    const budget = options.tokenBudget;
    const tokenBudget =
      typeof budget === "number" && Number.isInteger(budget) && budget > 0
        ? budget
        : undefined;
    const asked: GoalSetOptions = {
      objective,
      ...(status === undefined ? {} : { status }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
    };
    try {
      const outcome = await goal.set(asked);
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** Clear the runtime's native goal. False when this session has none. */
  async clearGoal(recordId: string): Promise<boolean> {
    const goal = this.#live.get(recordId)?.session.goal;
    if (goal === undefined) return false;
    try {
      const outcome = await goal.clear();
      return outcome.kind === "accepted";
    } catch {
      return false;
    }
  }

  /** The runtime process's memory, read now. Null when it cannot be read. */
  async resources(
    recordId: string,
  ): Promise<{ rss: number; processes: number } | null> {
    const read = this.#live.get(recordId)?.session.resources;
    if (read === undefined) return null;
    try {
      const reading = await read();
      if (reading === null) return null;
      return { rss: reading.rss, processes: reading.processes };
    } catch {
      return null;
    }
  }

  /** Direct in-process live sessions on the primary machine for on-demand resource inspection. */
  liveLocalSessionInputs(
    primaryMachineId: string,
  ): readonly import("@yuki/remote/monitor").MonitoredSessionInput[] {
    const out: import("@yuki/remote/monitor").MonitoredSessionInput[] = [];
    for (const live of this.#live.values()) {
      if (live.gone) continue;
      const machineId =
        this.#agentOf(live.record.agentId)?.machineId ?? primaryMachineId;
      if (machineId !== primaryMachineId) continue;
      // Skip sessions already hosted in the local SessionBroker so we never double-query them.
      const nativeId = live.record.nativeId;
      if (
        nativeId !== null &&
        this.#localDaemon
          ?.allRuntimes()
          .some((remote) => remote.mirrorOf(nativeId) !== undefined)
      ) {
        continue;
      }
      const read = live.session.resources;
      out.push({
        sessionId: live.record.nativeId ?? live.record.id,
        hostId: live.record.id,
        runtimeId: live.record.runtime,
        cwd: live.record.cwd,
        running: live.hasWork,
        startedAt: live.record.createdAt,
        shared: live.session.placement === "shared",
        ...(read === undefined
          ? {}
          : { readOarResources: () => read.call(live.session) }),
      });
    }
    return out;
  }

  /** The runtime's session file, while the session is open. */
  async nativeFile(recordId: string): Promise<string | null> {
    const live = this.#live.get(recordId);
    if (live === undefined) return null;
    const expectedNativeId = live.record.nativeId;
    const path = await live.nativeFile();
    if (path !== null && path !== "" && !path.includes("\0"))
      this.#saveNativeFile(live.record, path, expectedNativeId);
    return path;
  }

  /**
   * Probe an already-open session for its runtime-verified native session file without ever
   * opening or waking a closed runtime process.
   */
  async probeNativeFile(
    recordId: string,
    timeoutMs = 5_000,
  ): Promise<
    | { kind: "not_live" }
    | { kind: "unsupported" }
    | { kind: "verified"; path: string; verifiedAt: number }
    | { kind: "missing" }
    | { kind: "failed"; reason: string }
  > {
    const live = this.#live.get(recordId);
    if (live === undefined || live.gone) return { kind: "not_live" };
    const reader = live.session.nativeSessionFile;
    if (reader === undefined) return { kind: "unsupported" };
    const expectedNativeId = live.record.nativeId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const path = await Promise.race([
        reader.call(live.session),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("timed out querying native session file")),
            timeoutMs,
          );
          timer.unref();
        }),
      ]);
      if (typeof path !== "string" || path === "" || path.includes("\0"))
        return { kind: "missing" };
      const verifiedAt = this.#saveNativeFile(
        live.record,
        path,
        expectedNativeId,
      );
      return { kind: "verified", path, verifiedAt };
    } catch (error) {
      return { kind: "failed", reason: messageOf(error) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Stop the turn of this session, when one is under way. */
  async stop(recordId: string): Promise<void> {
    await this.#live.get(recordId)?.abort();
  }

  /**
   * A session of an SSH machine is about to be ended from the host's page
   * (`sshHosts.stopSession`), by the machine's id of it: the turn under way in it is stopped as
   * the user stopped it, so that the session's going ends it as stopped, not as failed. The board
   * is told of the same for a task's run that works in it (`tasks/index.ts`).
   */
  stopOnMachine(nativeId: string): void {
    for (const live of this.#live.values())
      if (live.record.nativeId === nativeId) void live.abort();
  }

  /**
   * Let an agent's runtime processes go, stopping any turn under way: it is being taken away, or
   * changed in how it answers. Resolves when every one of its turns has ended. The sessions in
   * `keep` are left alone: a run is working in them.
   */
  async releaseAgent(
    agentId: string,
    keep: readonly Live[] = [],
  ): Promise<void> {
    await Promise.all(
      [...this.#live.values()]
        .filter((one) => one.record.agentId === agentId && !keep.includes(one))
        .map((one) => this.#letGo(one)),
    );
  }

  /**
   * Release idle live CLI processes matching `(machineId, runtime, profileId)`
   * so re-login / logout takes effect on the next turn without interrupting
   * an active turn in flight.
   */
  async releaseProfile(
    machineId: string,
    runtime: string,
    profileId: string | null,
  ): Promise<void> {
    await Promise.all(
      [...this.#live.values()]
        .filter((one) => {
          if (one.running || one.hasWork) return false;
          if (one.record.runtime !== runtime) return false;
          if (one.profileId !== profileId) return false;
          const liveMachine =
            this.#agentOf(one.record.agentId)?.machineId ?? this.#primary.id;
          return liveMachine === machineId;
        })
        .map((one) => this.#letGo(one)),
    );
  }

  /**
   * Release idle chat processes for one conversation so the next turn reopens with
   * updated static instructions (`appendSystemPrompt`) without interrupting an active turn
   * or retiring the persisted native session.
   */
  async releaseIdleConversation(conversationId: string): Promise<void> {
    await Promise.all(
      [...this.#live.values()]
        .filter(
          (one) =>
            one.record.conversationId === conversationId &&
            one.record.purpose === "chat" &&
            !one.running,
        )
        .map((one) => this.#letGo(one)),
    );
  }

  /**
   * Release any open runtime processes belonging to a soft-deleted project (shared project
   * contexts, project chats, or tasks of the project), keeping persisted session rows intact.
   */
  async releaseProject(projectId: string): Promise<void> {
    const convIds = new Set(
      this.#store
        .all<{ id: string }>(
          "SELECT id FROM conversation WHERE project_id = ?",
          projectId,
        )
        .map((row) => row.id),
    );
    const taskIds = new Set(
      this.#store
        .all<{ id: string }>(
          "SELECT id FROM task WHERE project_id = ?",
          projectId,
        )
        .map((row) => row.id),
    );
    await Promise.all(
      [...this.#live.values()]
        .filter(
          (one) =>
            one.record.projectId === projectId ||
            (one.record.conversationId !== null &&
              convIds.has(one.record.conversationId)) ||
            (one.record.taskId !== null && taskIds.has(one.record.taskId)),
        )
        .map((one) => this.#letGo(one)),
    );
  }

  /**
   * Start a conversation's sides over, each with an empty context: every session that holds one
   * is let go and retired, and each member's next wake opens a new one. What was said in them
   * stays where it is. Names the sessions that were cleared.
   */
  async clearConversation(conversationId: string): Promise<string[]> {
    const ids = this.#store
      .all<{ id: string }>(
        "SELECT id FROM session WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0",
        conversationId,
      )
      .map((row) => row.id);
    const live = [...this.#live.values()].filter(
      (one) =>
        one.record.conversationId === conversationId &&
        one.record.purpose === "chat",
    );
    for (const one of live) {
      if (!ids.includes(one.record.id)) ids.push(one.record.id);
    }
    await Promise.all(live.map((one) => this.#letGo(one)));
    if (ids.length === 0) return [];
    return this.retireIdleConversation(conversationId, ids);
  }

  /** Switch an idle project entry atomically. Shared project sessions survive. */
  retireIdleConversation(
    conversationId: string,
    sessionIds?: readonly string[],
  ): string[] {
    if (sessionIds !== undefined && sessionIds.length === 0) return [];
    const records = (
      sessionIds === undefined
        ? this.#store.all<Row>(
            `SELECT ${COLUMNS} FROM session WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0`,
            conversationId,
          )
        : this.#store.all<Row>(
            `SELECT ${COLUMNS} FROM session WHERE conversation_id = ? AND purpose = 'chat' AND retired = 0 AND id IN (${sessionIds.map(() => "?").join(", ")})`,
            conversationId,
            ...sessionIds,
          )
    ).map(recordOf);
    const retiring = records.map((record) => record.id);
    const placeholders = retiring.map(() => "?").join(", ");
    this.#store.transaction(() => {
      if (retiring.length > 0) {
        this.#store.run(
          `UPDATE session SET retired = 1, updated_at = ? WHERE id IN (${placeholders}) AND retired = 0`,
          this.#now(),
          ...retiring,
        );
      }
      if (sessionIds === undefined) {
        this.#store.run(
          "UPDATE participant SET session_id = NULL WHERE conversation_id = ?",
          conversationId,
        );
      } else if (retiring.length > 0) {
        this.#store.run(
          `UPDATE participant SET session_id = NULL WHERE conversation_id = ? AND session_id IN (${placeholders})`,
          conversationId,
          ...retiring,
        );
      }
    });
    for (const record of records) {
      const live = this.#live.get(record.id);
      if (live) void this.#letGo(live);
      this.#hide(record.id);
      this.#changed(record.id);
    }
    return retiring;
  }

  /**
   * Start an agent's context in a project over, every chat of the project's with it: what is
   * open for it is let go, every instance of it is retired, and each chat's member row points at
   * nothing until the agent's next turn there makes an instance. What was said in the chats
   * stays where it is. Names the instances that were cleared.
   */
  async clearContext(projectId: string, agentId: string): Promise<string[]> {
    await Promise.all(
      [...this.#live.values()]
        .filter(
          (one) =>
            one.record.projectId === projectId &&
            one.record.agentId === agentId,
        )
        .map((one) => this.#letGo(one)),
    );
    const records = this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE project_id = ? AND agent_id = ? AND retired = 0`,
        projectId,
        agentId,
      )
      .map(recordOf);
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE session SET retired = 1, updated_at = ? WHERE project_id = ? AND agent_id = ? AND retired = 0",
        this.#now(),
        projectId,
        agentId,
      );
      this.#store.run(
        "DELETE FROM agent_context WHERE project_id = ? AND agent_id = ?",
        projectId,
        agentId,
      );
      this.#store.run(
        `UPDATE participant SET session_id = NULL
          WHERE agent_id = ? AND session_id IS NOT NULL AND conversation_id IN (${SHARED_CHATS} AND c.project_id = ?)`,
        agentId,
        projectId,
      );
    });
    for (const record of records) {
      this.#hide(record.id);
      this.#changed(record.id);
    }
    return records.map((record) => record.id);
  }

  /**
   * The agent answers on another runtime now: every side it holds starts over on it. What the
   * old sessions said stays where it is.
   *
   * A task's session that a run is working in is left to the run: stopped now, the run would be
   * cut short, and retired now, the run's log would be gone from under it. It is retired when the
   * run is over (`runOver`).
   */
  retireAgent(agentId: string): void {
    const working = this.#workingOf(agentId);
    const { sql, ids } = except(working);
    const records = this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM session WHERE agent_id = ? AND retired = 0${sql}`,
        agentId,
        ...ids,
      )
      .map(recordOf);
    this.#store.transaction(() => {
      this.#store.run(
        `UPDATE session SET retired = 1, updated_at = ? WHERE agent_id = ? AND retired = 0${sql}`,
        this.#now(),
        agentId,
        ...ids,
      );
      // The next wake makes a session on the new runtime and points the member at it. Its mark
      // goes back to the start with it: the new runtime's session was told nothing of what was
      // said here, so the member is shown the conversation again, its own replies among it.
      this.#store.run(
        `UPDATE participant SET session_id = NULL, last_seq = 0
          WHERE agent_id = ? AND conversation_id NOT IN (${SHARED_CHATS})`,
        agentId,
      );
      // In a project whose chats share the agent's context there is no session to point at until
      // its next turn makes one. The mark stays: it is how far the agent was shown that chat, and
      // the instance made next is told that much of the other chats as background.
      this.#store.transaction(() => {
        this.#store.run(
          `UPDATE participant SET session_id = NULL
            WHERE agent_id = ? AND session_id IS NOT NULL AND conversation_id IN (${SHARED_CHATS})`,
          agentId,
        );
        this.#store.run(
          "DELETE FROM agent_context WHERE agent_id = ?",
          agentId,
        );
      });
    });
    for (const row of records) this.#hide(String(row.id));
    for (const record of records) this.#changed(record.id);
    for (const one of working)
      this.#owed.set(one.record.id, () => this.#retire(one));
  }

  /**
   * The agent's model changed. Its open processes are let go (when none is answering), so its
   * sides are opened again on the model; the rows say which. A task's session that a run is
   * working in is left to the run: it takes the model when the run is over (`runOver`), so the
   * task's next run opens on it.
   */
  async remodel(agentId: string, model: string | null): Promise<void> {
    const working = this.#workingOf(agentId);
    const { sql, ids } = except(working);
    this.#store.run(
      `UPDATE session SET model = ? WHERE agent_id = ? AND retired = 0${sql}`,
      model,
      agentId,
      ...ids,
    );
    for (const one of working)
      this.#owed.set(one.record.id, () => {
        // The run's turn may have left the model it ran on in the row: the row says the agent's.
        this.#store.run(
          "UPDATE session SET model = ? WHERE id = ?",
          model,
          one.record.id,
        );
        void this.#letGo(one);
      });
    await this.releaseAgent(agentId, working);
  }

  /**
   * The run that worked in this task's session is over. What its agent's change (of model, of
   * runtime) left for the session while the run was under way is done now.
   */
  runOver(sessionId: string): void {
    const owed = this.#owed.get(sessionId);
    if (owed === undefined) return;
    this.#owed.delete(sessionId);
    owed();
  }

  /**
   * Close every open runtime session; turns under way are stopped and end with them. What the end
   * of a run would have done for its session is done here first: no run is left to. A session of
   * an SSH machine is let go of and not ended (`Live.detach`): it goes on there, and the host that
   * starts after takes it up again.
   */
  /**
   * The host is going away. Stopping the turn under way makes a runtime deliver what it holds as
   * the next turn, so from here on no session begins a held input: it stays waiting, and the host
   * that starts after runs it (`Engine.recover`). Said before anything is stopped, not only when
   * the processes go, which is last.
   */
  closing(): void {
    this.#closing = true;
    for (const live of this.#live.values()) live.releasing();
  }

  /** Background-only sessions do not have an active task_run or a working message. */
  localBackground(): SessionRecord[] {
    return [...this.#live.values()]
      .filter((live) => !live.remote && !live.running && live.hasWork)
      .map((live) => live.record);
  }

  async closeAll(): Promise<void> {
    this.#flushAllNativeChildren();
    for (const [sessionId, owed] of [...this.#owed]) {
      this.#owed.delete(sessionId);
      owed();
    }
    this.detachRemote();
    await Promise.all(
      [...this.#live.values()].map((live) => this.#letGo(live)),
    );
    this.#flushAllNativeChildren();
    for (const stream of [...this.#childStreams.values()]) stream.off();
    this.#childStreams.clear();
  }

  /** Let go of a session of an SSH machine as the host stops: nothing is asked of the machine. */
  #detach(
    live: Live,
    options?: { deferToolClose?: boolean },
  ): (() => void) | undefined {
    this.#flushNativeChildren(live);
    if (!this.#live.delete(live.record.id)) return undefined;
    const closeTools = live.detach(options);
    this.#changed(live.record.id);
    this.#pushChildStreams(live.record.id);
    return closeTools;
  }

  /**
   * The task is deleted, and the rows of its sessions with it. A runtime process still open for
   * one (its run ended, and the session was not idle long enough) is let go, and clients stop
   * following them: there is nothing left for them to read.
   */
  forgetTask(taskId: string): void {
    for (const [id, task] of [...this.#tasksOf])
      if (task === taskId) this.#hide(id);
    for (const one of [...this.#live.values()])
      if (one.record.taskId === taskId) void this.#letGo(one);
  }

  /**
   * The worktree the task's sessions were working in is gone: they are let go, since a process
   * whose working directory is not there any more has nowhere to be. The rows stay, and a client
   * keeps reading them — the task itself is untouched (`tasks/cleanup.ts`).
   */
  letGoTask(taskId: string): void {
    for (const one of [...this.#live.values()])
      if (one.record.taskId === taskId) void this.#letGo(one);
  }

  /**
   * Settle non-terminal native subagents owned by a task's sessions when the task enters
   * `in_review`, `done`, or `cancelled`.
   */
  settleTaskNativeChildren(
    taskId: string,
    status: "completed" | "stopped",
    liveScope: "no_terminal_event" | "all" = "no_terminal_event",
    persistedScope: "no_terminal_event" | "all" = liveScope,
  ): void {
    const at = this.#now();
    const handled = new Set<string>();
    for (const live of this.#live.values()) {
      if (live.record.taskId !== taskId) continue;
      handled.add(live.record.id);
      live.settleNativeChildren(status, liveScope, at);
    }
    const rows = this.#store.all<{ id: string }>(
      `SELECT DISTINCT s.id
         FROM session s
         JOIN session_native_child nc ON nc.session_id = s.id
        WHERE nc.status NOT IN ('completed', 'failed', 'stopped')
          AND (
            s.task_id = ?
            OR s.conversation_id IN (SELECT id FROM conversation WHERE task_id = ?)
          )`,
      taskId,
      taskId,
    );
    for (const row of rows) {
      if (handled.has(row.id)) continue;
      this.#settlePersisted(row.id, status, persistedScope, at);
    }
  }

  /**
   * Startup recovery for persisted native children left non-terminal by an earlier process:
   * - Always converges `no_terminal_event = 1` rows (e.g. Antigravity, Mistral Vibe) whose
   *   parent session has no active turn.
   * - Converges all non-terminal rows for sessions whose runtime process cannot have survived
   *   the host restart (local non-daemon runtimes or offline local SessionBroker).
   * - Leaves daemon-hosted `no_terminal_event = 0` sessions (e.g. Claude/Codex background
   *   work on SSH or a live local Broker) intact for `rejoinBackground`.
   */
  recoverNativeChildren(): void {
    const at = this.#now();
    const rows = this.#store.all<{ session_id: string }>(
      `SELECT DISTINCT session_id
         FROM session_native_child
        WHERE status NOT IN ('completed', 'failed', 'stopped')`,
    );
    for (const row of rows) {
      const sessionId = row.session_id;
      if (this.#live.has(sessionId)) continue;
      const record = this.get(sessionId);
      if (record === undefined) continue;
      if (this.#hasActivePersistedTurn(record)) continue;
      const taskStatus =
        record.taskId === null
          ? undefined
          : this.#store.value<string>(
              "SELECT status FROM task WHERE id = ?",
              record.taskId,
            );
      const noTerminalStatus: "completed" | "stopped" =
        taskStatus === "in_review" || taskStatus === "done"
          ? "completed"
          : "stopped";
      this.#settlePersisted(
        sessionId,
        noTerminalStatus,
        "no_terminal_event",
        at,
      );
      const agent = this.#agentOf(record.agentId);
      const machineId = agent?.machineId ?? null;
      const isPrimary = this.#machineNamed(machineId) === null;
      const survives =
        this.isDaemonHosted(machineId) &&
        (!isPrimary || this.isLocalBrokerOnline());
      if (!survives) {
        this.#settlePersisted(sessionId, "stopped", "all", at);
      }
    }
  }

  #hasActivePersistedTurn(record: SessionRecord): boolean {
    if (
      this.#store.value(
        "SELECT 1 FROM task_run WHERE session_id = ? AND status IN ('starting', 'running') LIMIT 1",
        record.id,
      ) !== undefined
    ) {
      return true;
    }
    if (
      this.#store.value(
        "SELECT 1 FROM participant p JOIN message m ON m.conversation_id = p.conversation_id AND m.agent_id = p.agent_id WHERE p.session_id = ? AND m.author = 'agent' AND m.status IN ('working', 'waiting_for_input') LIMIT 1",
        record.id,
      ) !== undefined
    ) {
      return true;
    }
    if (
      record.conversationId !== null &&
      this.#store.value(
        "SELECT 1 FROM message WHERE conversation_id = ? AND agent_id = ? AND author = 'agent' AND status IN ('working', 'waiting_for_input') LIMIT 1",
        record.conversationId,
        record.agentId,
      ) !== undefined
    ) {
      return true;
    }
    return false;
  }

  #settlePersisted(
    sessionId: string,
    status: "completed" | "stopped",
    scope: "no_terminal_event" | "all",
    at = this.#now(),
  ): void {
    const settled = settlePersistedNativeChildren(
      this.#store,
      sessionId,
      status,
      { scope, at },
    );
    if (settled.length === 0) return;
    this.#changed(sessionId);
    this.#pushChildStreams(sessionId);
  }

  /**
   * The task's sessions of an agent that have a turn under way: a run is working in each. What is
   * done to the agent's other sessions waits for these until the run is over, since it would cut
   * the run short.
   */
  #workingOf(agentId: string): Live[] {
    return [...this.#live.values()].filter(
      (one) =>
        one.record.agentId === agentId &&
        one.record.taskId !== null &&
        one.running,
    );
  }

  /** Retire a session `retireAgent` left to a run: the row says so, clients stop following it, and what is open for it is let go. */
  #retire(live: Live): void {
    const { conversationId, agentId } = live.record;
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE session SET retired = 1, updated_at = ? WHERE id = ?",
        this.#now(),
        live.record.id,
      );
      // A run's session is its task's, not a conversation's; one that was a member's side after
      // all takes its mark back to the start as `retireAgent` does for the sides it retires
      // itself, so the member is told the conversation again. Only while the member still points
      // here: a session it was moved on to since is not this one's to undo.
      if (conversationId !== null)
        this.#store.run(
          "UPDATE participant SET session_id = NULL, last_seq = 0 WHERE conversation_id = ? AND agent_id = ? AND session_id = ?",
          conversationId,
          agentId,
          live.record.id,
        );
    });
    this.#hide(live.record.id);
    this.#changed(live.record.id);
    void this.#letGo(live);
  }

  /* ---------------------------------------------------------------- what a client reads */

  /**
   * The session, shown to clients: `resync` is how a client that follows one makes sure it is a
   * target. One that was retired is not followed any more (its side moved to another), and an id
   * the host never made is an error naming it.
   */
  require(id: string): SessionRecord {
    const record = this.get(id);
    if (record === undefined || record.retired)
      throw new Error(`no session is ${id}`);
    this.#show(record);
    return record;
  }

  core(record: SessionRecord): ViewCore {
    return (
      this.#live.get(record.id)?.core() ?? {
        session: record.id,
        cwd: record.cwd,
        running: false,
      }
    );
  }

  /** The newest rows of the transcript, oldest first, and how many are before them. */
  transcript(record: SessionRecord): TranscriptSection {
    const rows = this.#rows(record.id, undefined, TRANSCRIPT_WINDOW + 1);
    const hasMore = rows.length > TRANSCRIPT_WINDOW;
    const kept = (hasMore ? rows.slice(0, -1) : rows).map(viewRow).reverse();
    return {
      messages: kept,
      ...(hasMore ? { messagesBefore: (kept[0]?.seq ?? 1) - 1 } : {}),
    };
  }

  /** A page of rows before `beforeSeq` (the newest when omitted), oldest first. */
  history(
    record: SessionRecord,
    beforeSeq?: number,
    limit?: number,
  ): SessionHistory {
    const size = Math.min(Math.max(limit ?? 100, 1), 500);
    const rows = this.#rows(record.id, beforeSeq, size + 1);
    const hasMore = rows.length > size;
    return {
      session: record.id,
      rows: (hasMore ? rows.slice(0, -1) : rows).map(viewRow).reverse(),
      ...(hasMore ? { hasMore: true } : {}),
    };
  }

  /** A picture a view left out: the part at `index` of the message entry's content. */
  image(
    record: SessionRecord,
    entryId: string,
    index: number,
  ): { mimeType: string; data: string } | undefined {
    const row = this.#store.get<Row>(
      "SELECT message FROM session_entry WHERE session_id = ? AND entry_id = ?",
      record.id,
      entryId,
    );
    if (row === undefined) return undefined;
    const message = JSON.parse(row.message as string) as AgentMessage;
    const content =
      message.role === "user" || message.role === "toolResult"
        ? message.content
        : undefined;
    if (!Array.isArray(content)) return undefined;
    const part = content[index] as
      | { type?: string; mimeType?: string; data?: string }
      | undefined;
    return part?.type === "image" &&
      typeof part.mimeType === "string" &&
      typeof part.data === "string"
      ? { mimeType: part.mimeType, data: part.data }
      : undefined;
  }

  /** What the session cost so far (evaluated live against the catalog): zero when nothing reported. */
  usage(record: SessionRecord): Usage {
    return aggregateSessionUsage(
      this.#store,
      record.id,
      this.#pricing,
    ).toSessionUsage();
  }

  /** The model the session runs on, and the thinking level it was asked for. */
  model(record: SessionRecord): {
    id: string;
    thinkingLevel: ThinkingLevel;
    thinkingAsked: ThinkingLevel | null;
  } {
    const model = this.#live.get(record.id)?.model ?? record.model;
    const asked = (this.#agentOf(record.agentId)?.thinkingLevel ??
      null) as ThinkingLevel | null;
    return {
      id:
        model === null || model === ""
          ? `${record.runtime}:default`
          : `${record.runtime}:${model}`,
      thinkingLevel: asked ?? "off",
      thinkingAsked: asked,
    };
  }

  /** How full the model's context is (`context.ts`); between runs, and after a restart, the last reading. */
  context(record: SessionRecord): ContextReading {
    const live = this.#live.get(record.id);
    if (live !== undefined) return live.context();
    const saved = restored(
      record.context,
      `${record.runtime}:${record.model ?? "default"}`,
      this.#now(),
    );
    return {
      session: record.id,
      source: "oar",
      ...saved,
      runId: null,
      observation: "last-observed",
    };
  }

  /**
   * What the session's messages reported spending, summed: a counter no message reported is
   * null (never a zero that was not one), and one some reported is marked partial.
   */
  spend(record: SessionRecord): MemberSpend {
    return aggregateSessionUsage(
      this.#store,
      record.id,
      this.#pricing,
    ).toMemberSpend();
  }

  /** Push updated usage sections for all shown sessions (e.g. after catalog refresh or custom price change). */
  pushAllUsage(): void {
    for (const id of this.#shown.keys()) {
      this.#wire.push(`sessions.${id}`);
    }
  }

  /** Keep what a reading was, with the session: it is told the same after a restart. */
  #saveContext(record: SessionRecord, saved: ContextSaved): void {
    record.context = saved;
    this.#store.run(
      "UPDATE session SET context_used = ?, context_window = ?, context_observed_at = ?, context_model = ?, context_compacted_at = ?, context_reason = ? WHERE id = ?",
      ...contextOf(saved),
      record.id,
    );
  }

  /* ---------------------------------------------------------------- opening a runtime session */

  async #openRuntime(
    first: SessionRecord,
    agent: AgentSnapshot,
    name: string,
    hostQuestions: boolean,
    onAsk: ((ask: ChatAsk | null) => void) | undefined,
    directories: readonly string[],
    settings: ProjectSessionSettings,
    request?: TurnOpen,
  ): Promise<Live> {
    // A process being let go still holds the conversation: the next one waits for it to be gone.
    await this.#lettingGo.get(first.id);
    const again = this.#live.get(first.id);
    if (again !== undefined) return again;

    const machineId = this.#machineNamed(agent.machineId);
    if (machineId === null && this.#localDaemon !== undefined) {
      await this.#localDaemon.ensureConnected();
    }
    const remote = this.#daemonFor(agent.machineId);
    const runtime =
      remote !== null
        ? remote.get(first.runtime)
        : this.#runtimeOf(first.runtime, null);
    if (runtime === undefined)
      throw new Unavailable(
        machineId === null
          ? `${first.runtime} is not a runtime this machine has`
          : `${first.runtime} is not a runtime that SSH host has`,
      );
    const installation = await this.#installed(runtime, first, machineId);
    if (request?.forkFrom !== undefined && first.nativeId !== null)
      throw new Unavailable("A fork requires a fresh session");
    const refused = refusalsOf(runtime, installation);
    if (request?.forkFrom !== undefined && refused.fork !== undefined)
      throw new Unavailable(refused.fork);
    if (
      request?.outputSchema !== undefined &&
      refused.outputSchema !== undefined
    )
      throw new Unavailable(refused.outputSchema);
    // A level nobody asked for needs no list from the runtime (which can be slow to give one).
    const askEffort =
      agent.thinkingLevel === null
        ? undefined
        : effortFor(
            agent.thinkingLevel,
            remote === null
              ? await effortsFor(this.#runtimes, first.runtime, first.model)
              : await remote.effortsFor(first.runtime, first.model),
          );
    const leader = this.isLeader(first) || request?.restrictFork === true;
    if (leader) {
      try {
        leaderOptions(first.runtime, refused, false);
      } catch (error) {
        throw new Unavailable(messageOf(error));
      }
    }
    const rawTools = await this.#toolsFor(first);
    if (leader && first.purpose === "chat" && !rawTools)
      throw new Unavailable("Leader sessions require the host tools.");
    let rawBrowserTools: TaskToolServer | undefined;
    if (!leader) {
      try {
        rawBrowserTools = await this.#browserToolsFor(first, leader);
      } catch (error) {
        await rawTools?.close().catch(() => undefined);
        throw unavailable(first, error);
      }
    }
    let tools: SessionTools | undefined =
      rawTools === undefined && rawBrowserTools === undefined
        ? undefined
        : {
            ...(rawTools === undefined ? {} : { server: rawTools.server }),
            async close() {
              await Promise.allSettled([
                ...(rawTools === undefined ? [] : [rawTools.close()]),
                ...(rawBrowserTools === undefined
                  ? []
                  : [rawBrowserTools.close()]),
              ]);
            },
          };
    let catalogServers: readonly McpServer[] =
      leader || this.#bugReview(first)
        ? []
        : [
            ...(rawBrowserTools === undefined ? [] : [rawBrowserTools.server]),
            ...(this.#mcp?.serversFor(agent.id, first.runtime) ?? []),
          ];
    if (
      machineId === null &&
      remote === null &&
      refused.mcpServers === undefined &&
      refused.mcpServerCredentials !== undefined &&
      supportsStdioMcp(runtime, installation)
    ) {
      if (rawTools !== undefined) {
        try {
          const bridgedYuki = await bridgeLocalTools(rawTools, this.#warn);
          const prevBrowserTools = rawBrowserTools;
          tools = {
            server: bridgedYuki.server,
            async close() {
              await Promise.allSettled([
                bridgedYuki.close(),
                ...(prevBrowserTools === undefined
                  ? []
                  : [prevBrowserTools.close()]),
              ]);
            },
          };
        } catch (error) {
          await tools?.close().catch(() => undefined);
          throw unavailable(first, error);
        }
      }
      if (catalogServers.length > 0) {
        try {
          const bridgedCatalog = await bridgeLocalMcpServers(
            catalogServers,
            this.#warn,
          );
          catalogServers = [...bridgedCatalog.servers];
          const prevTools = tools;
          tools = {
            server: prevTools?.server,
            async close() {
              await Promise.allSettled([
                ...(prevTools === undefined ? [] : [prevTools.close()]),
                bridgedCatalog.close(),
              ]);
            },
          };
        } catch (error) {
          await tools?.close().catch(() => undefined);
          throw unavailable(first, error);
        }
      }
    }
    this.#keepLaunchModel(first, agent.model);
    const { rust, style } = settings;
    const isSshTarget =
      runtime instanceof ThinRuntime &&
      runtime.runtimes.machineId !== this.#primary.id;
    let localProfileEnv: ProfileEnvOverlay | undefined;
    let remoteProfileRef: RemoteProfileRef | undefined;
    if (agent.profileId !== null && agent.profileId !== undefined) {
      const profiles = this.#runtimeProfiles;
      if (profiles === undefined) {
        await tools?.close().catch(() => undefined);
        throw new Unavailable(
          "Isolated account profiles are unavailable on this host.",
        );
      }
      const targetMachineId = agent.machineId ?? this.#primary.id;
      let profile;
      try {
        profile = profiles.requireFor(
          agent.profileId,
          targetMachineId,
          first.runtime,
        );
      } catch (error) {
        await tools?.close().catch(() => undefined);
        throw new Unavailable(messageOf(error));
      }
      if (isSshTarget) {
        remoteProfileRef = {
          id: profile.id,
          sharedHostAssets: profile.sharedHostAssets,
        };
      } else {
        if (refused.env !== undefined) {
          await tools?.close().catch(() => undefined);
          throw new Unavailable(
            `Runtime ${first.runtime} cannot isolate account profile environment (${refused.env}).`,
          );
        }
        try {
          const prepared = await profiles.prepareLocal(profile);
          localProfileEnv = prepared.env;
        } catch (error) {
          await tools?.close().catch(() => undefined);
          throw new Unavailable(messageOf(error));
        }
      }
    }
    const options = this.#options(
      runtime,
      installation,
      first,
      agent,
      name,
      askEffort,
      tools,
      catalogServers,
      leader,
      hostQuestions,
      directories,
      settings,
      request,
      localProfileEnv,
    );
    let activeOptions = options;
    let record = first;
    let started: {
      session: Session;
      instructed: boolean;
      rustActivation: RustSessionActivation;
      built: SessionOptions;
      kept: Kept;
    };
    try {
      try {
        started = await this.#startSession(
          runtime,
          installation,
          activeOptions,
          askEffort,
          record,
          rust,
          remoteProfileRef,
          agent.profileId ?? undefined,
        );
      } catch (error) {
        if (record.nativeId === null || !isUnlistedResume(error))
          throw unavailable(record, error);
        this.#warn(
          `[sessions] ${record.runtime} no longer has session ${record.nativeId}; the conversation starts a new one`,
        );
        record = this.#replace(record);
        activeOptions = this.#options(
          runtime,
          installation,
          record,
          agent,
          name,
          askEffort,
          tools,
          catalogServers,
          leader,
          hostQuestions,
          directories,
          settings,
          undefined,
          localProfileEnv,
        );
        started = await this.#startSession(
          runtime,
          installation,
          activeOptions,
          askEffort,
          record,
          rust,
          remoteProfileRef,
          agent.profileId ?? undefined,
        );
      }
    } catch (error) {
      // No runtime session holds the host's tools that were served for this one, so they stop
      // being served: nobody is left listening on their port.
      await tools?.close().catch(() => undefined);
      throw error;
    }
    const { session } = started;
    if (request?.forkFrom !== undefined && session.id === request.forkFrom) {
      // Never dispose a live source if a broken adapter handed us the same object.
      if (![...this.#live.values()].some((live) => live.session === session))
        await session.dispose().catch(() => undefined);
      await tools?.close().catch(() => undefined);
      throw new Unavailable("The runtime did not create a separate session");
    }
    const wasResumed = record.nativeId !== null;
    record.usageSeq = null;
    if (record.runtime === "codex") record.chargedUsage = null;
    const live = this.#makeLive(record, remote, {
      session,
      resumed: wasResumed,
      leader,
      instructed: started.instructed,
      fallbackStyle: started.instructed || wasResumed ? "" : style,
      tools,
      images: sessionImages(session, activeOptions.images),
      directories,
      rustSignature: rust.signature,
      rustActivation: started.rustActivation,
      profileId: agent.profileId ?? null,
      ...(onAsk === undefined ? {} : { onAsk }),
    });
    // What the runtime calls it is how the conversation is continued next time.
    // Also align `remote_seq` with the newly opened daemon stream so a stale cursor from an
    // earlier disposed daemon process can never hide events of the new stream on restart.
    const openRemoteSeq =
      remote === null ? null : (session.records().at(-1)?.seq ?? null);
    const nativeChanged =
      record.nativeId !== null && record.nativeId !== session.id;
    record.nativeId = session.id;
    record.remoteSeq = openRemoteSeq;
    if (nativeChanged) {
      record.nativeSessionFile = null;
      record.nativeFileVerifiedAt = null;
    }
    record.updatedAt = this.#now();
    this.#store.run(
      "UPDATE session SET native_id = ?, native_session_file = CASE WHEN ? THEN NULL ELSE native_session_file END, native_file_verified_at = CASE WHEN ? THEN NULL ELSE native_file_verified_at END, context_breakdown_json = CASE WHEN ? THEN NULL ELSE context_breakdown_json END, context_breakdown_at = CASE WHEN ? THEN NULL ELSE context_breakdown_at END, updated_at = ?, remote_seq = ?, usage_seq=NULL, charged_usage=CASE WHEN runtime='codex' THEN NULL ELSE charged_usage END WHERE id = ?",
      session.id,
      nativeChanged ? 1 : 0,
      nativeChanged ? 1 : 0,
      nativeChanged ? 1 : 0,
      nativeChanged ? 1 : 0,
      record.updatedAt,
      openRemoteSeq,
      record.id,
    );
    const rustNoteChars =
      started.kept.appendSystemPrompt &&
      started.kept.env &&
      activeOptions.localRustNoteChars > 0
        ? activeOptions.localRustNoteChars
        : started.rustActivation.status === "active" &&
            record.purpose !== "naming" &&
            started.kept.appendSystemPrompt &&
            typeof started.rustActivation.binaryPath === "string" &&
            started.rustActivation.binaryPath !== "" &&
            (started.rustActivation.pathShadowed || record.runtime === "codex")
          ? rustAccelerationPromptNote(
              started.rustActivation.binaryPath,
              started.rustActivation.pathShadowed === true,
            ).length
          : 0;
    const launchInstructionsMode = started.instructed
      ? ("appendSystemPrompt" as const)
      : wasResumed && activeOptions.keepsInstructionsOnResume
        ? ("keptOnResume" as const)
        : ("firstTurn" as const);
    const mcpNames = started.built.mcpServers?.map((srv) => srv.name) ?? [];
    const extraDirs = started.built.additionalDirectories ?? [];
    const disallowed = started.built.disallowedTools ?? [];
    this.#saveLaunchContextSources(record.id, {
      observedAt: record.updatedAt,
      runtime: record.runtime,
      supportsBreakdown: session.contextBreakdown !== undefined,
      ...(activeOptions.instructionsChars > 0
        ? {
            instructions: {
              chars: activeOptions.instructionsChars,
              mode: launchInstructionsMode,
              ...(activeOptions.hasProjectStyle
                ? { hasProjectStyle: true }
                : {}),
            },
          }
        : {}),
      ...(rustNoteChars > 0
        ? { rustAcceleration: { chars: rustNoteChars } }
        : {}),
      ...(mcpNames.length > 0 ? { mcpServers: mcpNames } : {}),
      ...(extraDirs.length > 0 ? { additionalDirectories: extraDirs } : {}),
      ...(disallowed.length > 0 ? { disallowedTools: disallowed } : {}),
      ...(activeOptions.bugReview
        ? { restriction: "bug_review" as const }
        : leader
          ? { restriction: "leader" as const }
          : {}),
    });
    this.#rustActivations.set(record.id, started.rustActivation);
    this.#registerLive(live);
    void this.#captureNativeFile(live);
    if (live.resumed) await this.reconcile(record, null, remote, session);
    // A resumed session may already have a goal. The report arrives as `goal_changed`.
    if (session.goal !== undefined)
      void session.goal.read().catch(() => undefined);
    return live;
  }

  /** A stored display name is put back to the agent's id before the next launch. */
  #keepLaunchModel(record: SessionRecord, agentModel: string | null): void {
    const launch = modelForLaunch(record.model, agentModel);
    if (record.model === launch) return;
    record.model = launch;
    this.#store.run(
      "UPDATE session SET model = ? WHERE id = ?",
      launch,
      record.id,
    );
  }

  /**
   * What the runtime opens with: the directory, the model, the effort, the conversation to
   * continue, the agent's words as a system prompt where the runtime takes one, and, for a task's
   * session, the host's tools.
   */
  #options(
    runtime: Runtime,
    installation: AvailableInstallation,
    record: SessionRecord,
    agent: AgentSnapshot,
    name: string,
    effort: string | undefined,
    tools: SessionTools | undefined,
    catalogServers: readonly McpServer[],
    leader: boolean,
    hostQuestions: boolean,
    directories: readonly string[],
    { rust, style }: ProjectSessionSettings,
    request?: TurnOpen,
    localProfileEnv?: ProfileEnvOverlay,
  ): {
    build: (kept: Kept) => SessionOptions;
    instructed: boolean;
    instructionsChars: number;
    keepsInstructionsOnResume: boolean;
    hasProjectStyle: boolean;
    localRustNoteChars: number;
    bugReview: boolean;
    /** Whether a prompt on this runtime may carry images, if declared before open. */
    images: boolean | undefined;
    initialRustActivation: RustSessionActivation;
    hasLocalRustEnv: boolean;
    /** Whether `env` was added solely for optional host guards/acceleration (safe to drop on refusal). */
    canDropOptionalEnv: boolean;
  } {
    const refused = refusalsOf(runtime, installation);
    const bugReview = this.#bugReview(record);
    // A task's session that would be opened without its tools could never report: it is not opened.
    if (record.taskId !== null && tools?.server === undefined)
      throw new Unavailable(
        `a session on ${runtime.brand?.name ?? runtime.id} cannot be given the host's tools`,
      );
    // A naming turn asks for a title verbatim: the agent's own chat instructions must not steer it.
    const instructions =
      record.purpose === "naming" ? "" : sessionInstructions(agent, style);
    // A runtime that declares a continued session keeps the instructions it was opened with is
    // not told them again: some refuse the repeat, and what is saved stays in effect.
    const keeps =
      runtime.resumedSessionOptions?.appendSystemPrompt?.omitted === "saved";
    const instructed =
      instructions !== "" &&
      refused.appendSystemPrompt === undefined &&
      (record.nativeId === null || !keeps);
    // Supplying a name can suppress automatic titles or echo our own label on resume.
    const label =
      refused.name === undefined &&
      record.taskId === null &&
      !this.#titles?.followsSession(record)
        ? sessionName(name)
        : undefined;
    // Resolve local Rust acceleration activation up front; SSH sessions resolve on the SSH host.
    let localRustEnv: Readonly<Record<string, string>> | undefined;
    let localRustNote: string | undefined;
    let initialRustActivation: RustSessionActivation = { status: "off" };
    const isSshRuntime =
      runtime instanceof ThinRuntime &&
      runtime.runtimes.machineId !== this.#primary.id;
    if (rust.desired && !isSshRuntime) {
      if (refused.env !== undefined) {
        initialRustActivation = {
          status: "runtime_unsupported",
          reason: refused.env,
        };
        this.#warn(
          `[sessions] ${record.runtime} does not support session env (${refused.env}); opening without Rust build acceleration`,
        );
      } else if (!rust.local?.ok) {
        initialRustActivation = {
          status: "missing",
          reason:
            rust.local?.reason ??
            "huacnlee/cargo is not installed on this host",
        };
        this.#warn(
          `[sessions] Rust build acceleration requested but unavailable: ${initialRustActivation.reason}`,
        );
      } else {
        localRustEnv = rust.local.env;
        initialRustActivation = {
          status: "active",
          version: rust.local.version,
          binaryPath: rust.local.binaryPath,
          pathShadowed: rust.local.pathShadowed,
          loginShellCargoPath: rust.local.loginShellCargoPath,
        };
        if (
          record.purpose !== "naming" &&
          refused.appendSystemPrompt === undefined &&
          (rust.local.pathShadowed || record.runtime === "codex")
        ) {
          localRustNote = rustAccelerationPromptNote(
            rust.local.binaryPath,
            rust.local.pathShadowed,
          );
        }
      }
    }
    const localLayerEnv =
      !isSshRuntime && !leader && refused.env === undefined
        ? layerfsSessionEnv(record.cwd, process.env)
        : undefined;
    const localOptionalEnv =
      localLayerEnv !== undefined || localRustEnv !== undefined
        ? { ...(localLayerEnv ?? {}), ...(localRustEnv ?? {}) }
        : undefined;
    return {
      instructed,
      instructionsChars: instructions.length,
      keepsInstructionsOnResume: keeps,
      hasProjectStyle: style !== "",
      localRustNoteChars: localRustNote?.length ?? 0,
      bugReview,
      images: declaredImages(runtime, installation),
      initialRustActivation,
      hasLocalRustEnv: localRustEnv !== undefined,
      canDropOptionalEnv:
        localOptionalEnv !== undefined &&
        !leader &&
        localProfileEnv === undefined,
      build: (kept) => {
        const model = modelForLaunch(record.model, agent.model);
        // Pending native `toApp` requests are tracked by the daemon and replayed on reattach.
        const asks =
          !bugReview &&
          hostQuestions &&
          kept.userQuestions &&
          refused.userQuestions === undefined;
        const disallowed = disallowedToolsFor(record.runtime, refused, asks);
        const mcpServers = mergeMcpServers(tools?.server, catalogServers, {
          leader,
        });
        const restrictions = bugReview
          ? bugReviewRuntimeOptions(record.runtime)
          : leader
            ? leaderOptions(record.runtime, refused, asks)
            : undefined;
        const baseEnv =
          kept.env && localOptionalEnv !== undefined
            ? { ...localOptionalEnv, ...(restrictions?.env ?? {}) }
            : restrictions?.env;
        const env =
          localProfileEnv === undefined
            ? baseEnv
            : applyProfileEnvOverlay(baseEnv, localProfileEnv);
        const systemParts = [
          ...(kept.appendSystemPrompt && instructed ? [instructions] : []),
          ...(kept.appendSystemPrompt && kept.env && localRustNote !== undefined
            ? [localRustNote]
            : []),
        ];
        const appendSystemPrompt =
          systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
        return {
          cwd: record.cwd,
          ...(model === null ? {} : { model }),
          ...(kept.effort && effort !== undefined ? { effort } : {}),
          ...(record.nativeId === null ? {} : { resume: record.nativeId }),
          ...(request?.forkFrom === undefined
            ? {}
            : {
                resume: request.forkFrom,
                fork: request.forkThrough
                  ? { through: request.forkThrough }
                  : {},
              }),
          ...(request?.outputSchema === undefined
            ? {}
            : { outputSchema: request.outputSchema }),
          // Told on every open, continued or not: a continued conversation that is not told keeps
          // the words only until its next compaction, and then forgets them — unless the runtime
          // declares the saved ones stay (`keeps`), or answered that it would not take them.
          ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
          ...(label === undefined ? {} : { name: label }),
          ...(mcpServers.length === 0 ? {} : { mcpServers }),
          ...(asks ? { userQuestions: "host" as const } : {}),
          ...(record.taskId === null &&
          hostQuestions &&
          kept.goals &&
          refused.goals === undefined
            ? { goals: true as const }
            : {}),
          ...(kept.endTurnProcessesOnAbort &&
          refused.endTurnProcessesOnAbort === undefined
            ? { endTurnProcessesOnAbort: true as const }
            : {}),
          ...(kept.additionalDirectories &&
          directories.length > 0 &&
          refused.additionalDirectories === undefined
            ? { additionalDirectories: directories }
            : {}),
          ...(restrictions !== undefined
            ? restrictions
            : disallowed === undefined
              ? {}
              : { disallowedTools: disallowed }),
          ...(env === undefined ? {} : { env }),
        };
      },
    };
  }

  /**
   * The runtime session this record opens, with what the runtime took of it: an option refused at
   * open is left out and the open tried again, once per option, so that a runtime that says so
   * only in its answer does not fail the turn. What the agent's instructions cost is in
   * `instructed`: a turn opened without them says them itself (`Sessions.run`).
   */
  async #startSession(
    runtime: Runtime,
    installation: AvailableInstallation,
    options: {
      build: (kept: Kept) => SessionOptions;
      /** Whether the instructions were this open's to give at all. */
      instructed: boolean;
      initialRustActivation: RustSessionActivation;
      hasLocalRustEnv: boolean;
      canDropOptionalEnv: boolean;
    },
    effort: string | undefined,
    record: SessionRecord,
    rust: ProjectRustResolution,
    remoteProfile?: RemoteProfileRef,
    localProfileId?: string,
  ): Promise<{
    session: Session;
    instructed: boolean;
    rustActivation: RustSessionActivation;
    built: SessionOptions;
    kept: Kept;
  }> {
    // On a daemon-hosted machine (SSH or local SessionBroker) the session is opened by hostId.
    const isSsh =
      runtime instanceof ThinRuntime &&
      runtime.runtimes.machineId !== this.#primary.id;
    const remoteRust =
      rust.desired && isSsh
        ? {
            rustAcceleration: {
              enabled: true,
              includePromptHint: record.purpose !== "naming",
            },
          }
        : undefined;
    const open =
      runtime instanceof ThinRuntime
        ? (built: SessionOptions) =>
            runtime.runtimes.open(runtime, installation, built, record.id, {
              ...remoteRust,
              ...(remoteProfile === undefined
                ? {}
                : { profile: remoteProfile }),
              ...(remoteProfile === undefined && localProfileId !== undefined
                ? { profileId: localProfileId }
                : {}),
              rustSignature: rust.signature,
              runtimeLibrary:
                isSsh &&
                record.purpose !== "naming" &&
                !this.isLeader(record) &&
                !this.#bugReview(record),
            })
        : (built: SessionOptions) => runtime.session(installation, built);
    const kept: Kept = {
      effort: true,
      appendSystemPrompt: true,
      userQuestions: true,
      goals: true,
      endTurnProcessesOnAbort: true,
      additionalDirectories: true,
      env: true,
    };
    let rustActivation = options.initialRustActivation;
    for (;;) {
      try {
        const built = options.build(kept);
        const session = await open(built);
        if (isSsh && runtime instanceof ThinRuntime) {
          rustActivation =
            runtime.runtimes.rustActivationOf(session.id) ??
            (rust.desired
              ? {
                  status: "missing",
                  reason:
                    "Remote daemon did not report Rust build acceleration status.",
                }
              : { status: "off" });
        }
        return {
          session,
          instructed: options.instructed && kept.appendSystemPrompt,
          rustActivation,
          built,
          kept: { ...kept },
        };
      } catch (error) {
        // The runtime does not accept session-level env overrides: fall back to the default
        // toolchain cleanly without failing the session, and record the refusal honestly.
        // Never drop `env` when it carries mandatory Leader launch restrictions (`!canDropOptionalEnv`).
        const refusedEnv =
          options.canDropOptionalEnv &&
          kept.env &&
          error instanceof UnsupportedOptionError &&
          error.option === "env";
        if (refusedEnv) {
          kept.env = false;
          if (options.hasLocalRustEnv) {
            rustActivation = {
              status: "runtime_unsupported",
              reason: error.message,
            };
          }
          this.#warn(
            options.hasLocalRustEnv
              ? `[sessions] ${record.runtime} refused session env; opening without Rust build acceleration`
              : `[sessions] ${record.runtime} refused session env; opening without LayerFS env guards`,
          );
          continue;
        }
        // The model does not take the level (its list was stale, or it said nothing): the turn runs
        // on the model's own default rather than not at all.
        const refusedEffort =
          kept.effort &&
          effort !== undefined &&
          (error instanceof UnsupportedOptionError
            ? error.option === "effort"
            : error instanceof Error && error.message.includes(effort));
        if (refusedEffort) {
          kept.effort = false;
          this.#warn(
            `[sessions] ${record.runtime} would not take effort ${effort}; the session opens on the model's default`,
          );
          continue;
        }
        // The instructions a runtime would not be given twice: a continued session keeps the ones
        // it was opened with, and a new one is told them in the turn's words instead.
        const refusedCleanup =
          kept.endTurnProcessesOnAbort &&
          error instanceof UnsupportedOptionError &&
          error.option === "endTurnProcessesOnAbort";
        if (refusedCleanup) {
          kept.endTurnProcessesOnAbort = false;
          this.#warn(
            `[sessions] ${record.runtime} would not clean up processes when a turn is stopped`,
          );
          continue;
        }
        const refusedDirectories =
          kept.additionalDirectories &&
          error instanceof UnsupportedOptionError &&
          error.option === "additionalDirectories";
        if (refusedDirectories) {
          kept.additionalDirectories = false;
          this.#warn(
            `[sessions] ${record.runtime} would not take the conversation's other directories`,
          );
          continue;
        }
        const refusedGoals =
          kept.goals &&
          error instanceof UnsupportedOptionError &&
          error.option === "goals";
        if (refusedGoals) {
          kept.goals = false;
          this.#warn(
            `[sessions] ${record.runtime} would not take native goals; the session opens without them`,
          );
          continue;
        }
        const refusedQuestions =
          kept.userQuestions &&
          error instanceof UnsupportedOptionError &&
          error.option === "userQuestions";
        if (refusedQuestions) {
          kept.userQuestions = false;
          this.#warn(
            `[sessions] ${record.runtime} would not let the host answer its questions; they stay the runtime's`,
          );
          continue;
        }
        const refusedInstructions =
          kept.appendSystemPrompt &&
          options.instructed &&
          error instanceof UnsupportedOptionError &&
          error.option === "appendSystemPrompt";
        if (!refusedInstructions) throw error;
        kept.appendSystemPrompt = false;
        this.#warn(
          record.nativeId === null
            ? `[sessions] ${record.runtime} would not take the agent's instructions; the turn says them itself`
            : `[sessions] ${record.runtime} would not take the agent's instructions again; it keeps the ones it was opened with`,
        );
      }
    }
  }

  async #installed(
    runtime: Runtime,
    record: Pick<SessionRecord, "runtime">,
    machineId: string | null = null,
  ): Promise<AvailableInstallation> {
    let found;
    try {
      found = await runtime.installation?.();
    } catch (error) {
      throw unavailable(record, error);
    }
    if (found?.kind === "available") return found;
    const where = machineId === null ? "this machine" : "that SSH host";
    throw new Unavailable(
      found?.kind === "not_found"
        ? `${runtime.brand.name} is not installed on ${where}`
        : found === undefined
          ? `${runtime.brand.name} cannot be looked for on ${where}`
          : `${runtime.brand.name} cannot run there: ${found.reason}`,
    );
  }

  /** The side of the conversation moves to a new session: the runtime's own is gone. */
  #replace(record: SessionRecord): SessionRecord {
    const now = this.#now();
    const next: SessionRecord = {
      ...record,
      id: newId(),
      // What the runtime's new conversation will be told, and for which chat, is not yet known.
      spokeIn: null,
      nativeId: null,
      nativeSessionFile: null,
      nativeFileVerifiedAt: null,
      retired: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      context: null,
      remoteSeq: null,
      chargedUsage: null,
    };
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE session SET retired = 1, updated_at = ? WHERE id = ?",
        now,
        record.id,
      );
      this.#insert(next);
      // The member keeps the new session, and its mark goes back to the start: this one was told
      // nothing of what was said before it, so its next wake is shown the conversation again.
      if (record.conversationId !== null)
        this.#store.run(
          "UPDATE participant SET session_id = ?, last_seq = 0 WHERE conversation_id = ? AND agent_id = ?",
          next.id,
          record.conversationId,
          record.agentId,
        );
      // The instance of a context moves the same way: it is the context's current one now, and
      // every chat of the project's mark on the agent starts over with it.
      if (record.projectId !== null) {
        this.#store.run(
          "UPDATE agent_context SET session_id = ? WHERE session_id = ?",
          next.id,
          record.id,
        );
        this.#store.run(
          "UPDATE participant SET session_id = ?, last_seq = 0 WHERE agent_id = ? AND session_id = ?",
          next.id,
          record.agentId,
          record.id,
        );
      }
    });
    this.#hide(record.id);
    this.#show(next);
    return next;
  }

  async #letGo(live: Live): Promise<void> {
    this.#flushNativeChildren(live);
    if (!this.#live.delete(live.record.id)) return;
    const letting = live
      .release()
      .catch((error: unknown) =>
        this.#warn(
          `[sessions] letting a runtime go failed: ${messageOf(error)}`,
        ),
      )
      .finally(() => {
        this.#flushNativeChildren(live);
        this.#lettingGo.delete(live.record.id);
      });
    this.#lettingGo.set(live.record.id, letting);
    this.#changed(live.record.id);
    this.#pushChildStreams(live.record.id);
    await letting;
    if (live.draining) this.#localDaemon?.triggerDrain();
  }

  /* ---------------------------------------------------------------- the store */

  #insert(record: SessionRecord): void {
    this.#store.run(
      "INSERT INTO session (id, agent_id, conversation_id, project_id, purpose, runtime, native_id, cwd, model, retired, created_at, updated_at, last_seq, context_used, context_window, context_observed_at, context_model, context_compacted_at, context_reason, remote_seq, charged_usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      record.id,
      record.agentId,
      record.conversationId,
      record.projectId,
      record.purpose,
      record.runtime,
      record.nativeId,
      record.cwd,
      record.model,
      record.retired ? 1 : 0,
      record.createdAt,
      record.updatedAt,
      record.lastSeq,
      ...contextOf(record.context),
      record.remoteSeq,
      record.chargedUsage == null ? null : JSON.stringify(record.chargedUsage),
    );
  }

  onTaskOutput(
    listener: (signal: SessionTaskOutputSignal) => void,
  ): () => void {
    this.#taskOutputListeners.add(listener);
    return () => {
      this.#taskOutputListeners.delete(listener);
    };
  }

  #makeLive(
    record: SessionRecord,
    remote: RemoteRuntimes | null,
    options: LiveStart,
  ): Live {
    if (
      options.skipBefore === undefined &&
      options.persistedNativeChildren === undefined
    ) {
      // Launching a fresh process (not reattaching to a live daemon stream):
      // any persisted non-terminal children from a prior dead process cannot still be running.
      settlePersistedNativeChildren(this.#store, record.id, "stopped", {
        scope: "all",
        at: this.#now(),
      });
    }
    const persistedNativeChildren =
      options.persistedNativeChildren ??
      loadNativeChildRecords(this.#store, record.id);
    const persistedManualChildren = this.#loadManualChildren(record.id);
    const draining = this.#localDaemon?.isDrainingRuntimes(remote) === true;
    return new Live({
      ...options,
      persistedNativeChildren,
      persistedManualChildren,
      onManualChildrenPersist: (sessionId, views) =>
        this.#saveManualChildren(sessionId, views),
      record,
      remote: remote !== null,
      draining,
      ...(draining ? { idleMs: 250 } : {}),
      warn: this.#warn,
      ...this.#accounting(record, remote),
      onChange: (open) => this.#changed(open.record.id),
      onNativeChildChange: (open, change) =>
        this.#onNativeChildChange(open, change),
      onTaskOutput: (signal) => {
        for (const listener of this.#taskOutputListeners) listener(signal);
      },
      onIdle: (open) => void this.#letGo(open),
      onContext: (open, saved) => this.#saveContext(open.record, saved),
      onTitle: this.#onTitle,
      onCommands: (sessionRecord, commands, observedAt) =>
        this.#rememberCommands(
          remote?.machineId ?? this.#primary.id,
          sessionRecord.runtime,
          sessionRecord.cwd,
          commands,
          observedAt,
        ),
      ...(remote === null
        ? {}
        : {
            closed: (handler) => remote.onClosed(handler),
            gapped: (handler) => remote.onGap(handler),
          }),
    });
  }

  // A fresh session persists its native id before listeners can read it.
  #registerLive(live: Live): void {
    this.#live.set(live.record.id, live);
    this.#changed(live.record.id);
  }

  #saveNativeFile(
    record: SessionRecord,
    path: string,
    expectedNativeId: string | null = record.nativeId,
  ): number {
    const verifiedAt = this.#now();
    if (expectedNativeId === null || record.nativeId !== expectedNativeId)
      return verifiedAt;
    const changed = this.#store.run(
      "UPDATE session SET native_session_file = ?, native_file_verified_at = ? WHERE id = ? AND native_id = ?",
      path,
      verifiedAt,
      record.id,
      expectedNativeId,
    ).changes;
    if (changed > 0) {
      record.nativeSessionFile = path;
      record.nativeFileVerifiedAt = verifiedAt;
    }
    return verifiedAt;
  }

  async #captureNativeFile(live: Live): Promise<void> {
    if (live.session.nativeSessionFile === undefined) return;
    const expectedNativeId = live.record.nativeId;
    if (expectedNativeId === null) return;
    const path = await live.nativeFile();
    if (path === null || path === "" || path.includes("\0")) return;
    try {
      this.#saveNativeFile(live.record, path, expectedNativeId);
    } catch {
      // Host may have closed while the background probe was in flight.
    }
  }

  #accounting(record: SessionRecord, remote: RemoteRuntimes | null) {
    return {
      onCommit: (
        open: Live,
        rows: AgentMessage[],
        fold: Fold,
        seq: number | null,
        requests: readonly UsageDelta[],
        runId: string | null,
      ) => this.#append(open.record, rows, fold, seq, requests, runId),
      onSpan: (thread: string, span: string, run: string) => {
        this.#store.run(
          "INSERT OR IGNORE INTO usage_turn(session_id,thread_id,turn_id,task_run_id) VALUES(?,?,?,?)",
          record.id,
          thread,
          span,
          run,
        );
      },
      onEnd: async (live: Live, turn: Turn, end: RunEnd) => {
        if (end.status !== "completed") {
          this.#store.run(
            "UPDATE usage SET status=?,error=? WHERE id=(SELECT max(id) FROM usage WHERE session_id=? AND request_key LIKE ?)",
            end.status === "failed" ? "error" : "aborted",
            end.status === "failed" ? end.error : null,
            record.id,
            turn.fold.id + ":%",
          );
        }
        if (record.purpose === "chat" && end.status === "completed") {
          void this.#titles
            ?.afterTurn(record, turn.taskRunId)
            .catch((error) =>
              this.#warn(`[naming] fallback failed: ${messageOf(error)}`),
            );
        }
        await this.#captureNativeFile(live);
        await this.reconcile(record, turn.taskRunId, remote, live.session);
      },
    };
  }

  /** Idempotent on replay, including recovery when the process is gone. */
  async reconcile(
    record: SessionRecord,
    runId: string | null,
    remote: RemoteRuntimes | null,
    session?: Session,
  ): Promise<void> {
    const root = record.nativeId;
    if (record.runtime !== "codex" || !root) return;
    try {
      const profileId = this.#agentOf(record.agentId)?.profileId ?? null;
      const localCodexHome =
        !remote && profileId && this.#runtimeProfiles
          ? await this.#runtimeProfiles.existingLocalHome("codex", profileId)
          : undefined;
      const requests = remote
        ? await remote.rpc(
            "session.nativeUsage",
            {
              sessionId: root,
              ...(profileId === null ? {} : { profileId }),
            },
            10_000,
          )
        : await nativeUsage(
            record.runtime,
            root,
            session,
            ...(localCodexHome === undefined ? [] : [localCodexHome]),
          );
      if (
        record.nativeId !== root ||
        !requests.length ||
        this.get(record.id)?.nativeId !== root
      )
        return;
      const cutoff = this.#now() - RETENTION_MS;
      if (
        reconcileRequests(
          this.#store,
          this.#pricing,
          record,
          requests.filter((r) => r.at >= cutoff),
          runId,
        )
      ) {
        this.#onUsage?.(record);
        this.#changed(record.id);
      }
    } catch {
      // Old daemons and missing or rotated logs leave the live ledger usable.
      this.#warn("[sessions] native usage unavailable, keeping live counts");
    }
  }

  async recoverUsage(
    sessionId: string,
    runId: string | null,
    machineId: string | null,
  ) {
    const record = this.get(sessionId);
    if (
      !record ||
      record.runtime !== "codex" ||
      this.#live.get(sessionId)?.running
    )
      return;
    const remote = this.#daemonFor(machineId, record.nativeId);
    await this.reconcile(record, runId, remote?.joined ? remote : null);
  }

  /** Commit the transcript and the independently drained request deltas atomically. */
  #append(
    record: SessionRecord,
    rows: readonly AgentMessage[],
    fold: Fold,
    remoteSeq: number | null,
    requests: readonly UsageDelta[],
    taskRunId: string | null,
  ): void {
    const now = this.#now();
    let usageWritten = false;
    this.#store.transaction(() => {
      let seq = record.lastSeq;
      for (const row of rows) {
        this.#store.run(
          "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
          record.id,
          ++seq,
          newId(),
          JSON.stringify(row),
          row.timestamp,
        );
        if (row.role === "assistant") this.#noteModel(record, row);
      }
      for (const [i, delta] of requests.entries()) {
        usageWritten =
          charge(this.#store, this.#pricing, record, {
            ...delta,
            source: delta.aggregate ? "delta" : "live",
            key: [fold.id, delta.seq, i].join(":"),
            runId: taskRunId,
          }) > 0 || usageWritten;
      }
      if (requests.length) {
        record.usageSeq = requests.at(-1)!.seq;
        this.#store.run(
          "UPDATE session SET usage_seq=? WHERE id=?",
          record.usageSeq,
          record.id,
        );
      }
      const nextBaseline = fold.chargedBaseline ?? null;
      const serializedBaseline =
        nextBaseline === null ? null : JSON.stringify(nextBaseline);
      // On an SSH machine's session, where its stream stands too: a host taking the session up
      // again folds nothing twice. Persist `charged_usage` so a resumed session keeps its baseline.
      this.#store.run(
        "UPDATE session SET last_seq = ?, updated_at = ?, remote_seq = COALESCE(?, remote_seq), charged_usage = COALESCE(?, charged_usage) WHERE id = ?",
        seq,
        now,
        remoteSeq,
        serializedBaseline,
        record.id,
      );
      record.lastSeq = seq;
      record.updatedAt = now;
      if (remoteSeq !== null) record.remoteSeq = remoteSeq;
      if (nextBaseline !== null) record.chargedUsage = nextBaseline;
    });
    if (usageWritten) this.#onUsage?.(record);
  }

  #noteModel(
    record: SessionRecord,
    message: Extract<AgentMessage, { role: "assistant" }>,
  ): void {
    const reported = modelAskedFor(message.model);
    if (reported !== null && record.model !== reported) {
      // An id the CLI named, kept for the next launch. A display name is not:
      // passing "Grok 4.7 256K High" back as `--model` is what Cursor refuses.
      record.model = reported;
      this.#store.run(
        "UPDATE session SET model = ? WHERE id = ?",
        reported,
        record.id,
      );
    }
  }

  /** All saved entries for the in-flight turn, including its pre-restart prefix. */
  turnRows(sessionId: string, runFrom: number): AgentMessage[] {
    return this.#store
      .all<{ message: string }>(
        "SELECT message FROM session_entry WHERE session_id = ? AND seq > ? ORDER BY seq",
        sessionId,
        runFrom,
      )
      .map((row) => JSON.parse(row.message) as AgentMessage);
  }

  #rows(
    sessionId: string,
    beforeSeq: number | undefined,
    limit: number,
  ): Row[] {
    return beforeSeq === undefined
      ? this.#store.all<Row>(
          "SELECT seq, entry_id, message FROM session_entry WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
          sessionId,
          limit,
        )
      : this.#store.all<Row>(
          "SELECT seq, entry_id, message FROM session_entry WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
          sessionId,
          beforeSeq,
          limit,
        );
  }

  #show(record: SessionRecord): void {
    if (this.#shown.has(record.id)) return;
    // The row is read again each time: what a run changed (the model the runtime named, the
    // reading it kept) is in the row, not in the record this target was shown with.
    const now = (): SessionRecord => this.get(record.id) ?? record;
    if (record.taskId !== null) this.#tasksOf.set(record.id, record.taskId);
    this.#shown.set(
      record.id,
      publish(this.#wire, `sessions.${record.id}`, {
        core: () => this.core(now()),
        transcript: () => this.transcript(now()),
        usage: () => this.usage(now()),
        model: () => this.model(now()),
        context: () => this.context(now()),
        spend: () => this.spend(now()),
        // How fast the model writes, while a runtime session is open to be asked.
        rate: () => this.#live.get(record.id)?.rate() ?? null,
        tasks: () => this.#live.get(record.id)?.tasks() ?? [],
        nativeChildren: () => this.nativeChildrenView(record.id),
        subagents: () =>
          this.#live.get(record.id)?.children.view() ??
          this.#loadManualChildren(record.id),
        nativeGoal: () => this.#live.get(record.id)?.nativeGoal() ?? null,
        ledger: () => this.#live.get(record.id)?.ledger() ?? null,
        liveFacts: () => {
          const live = this.#live.get(record.id);
          if (live === undefined) return null;
          return {
            effort: live.session.effort().value,
            serviceTier: live.session.serviceTier().value,
            goals: live.session.goal !== undefined,
            attribution: live.session.capabilities.attribution,
            contextBreakdown: live.session.contextBreakdown !== undefined,
          };
        },
      }),
    );
  }

  #loadManualChildren(sessionId: string): ChildView[] {
    const rows = this.#store.all<{
      id: string;
      runtime: string;
      task: string;
      state: string;
      report_json: string | null;
    }>(
      "SELECT id, runtime, task, state, report_json FROM session_manual_child WHERE session_id = ? ORDER BY updated_at ASC",
      sessionId,
    );
    return rows.map((row) => {
      let report: ChildView["report"];
      if (row.report_json !== null) {
        try {
          report = JSON.parse(row.report_json) as ChildView["report"];
        } catch {
          report = undefined;
        }
      }
      return {
        id: row.id,
        runtime: row.runtime,
        task: row.task,
        state: row.state as ChildView["state"],
        ...(report === undefined ? {} : { report }),
      };
    });
  }

  #saveManualChildren(sessionId: string, views: readonly ChildView[]): void {
    const now = this.#now();
    this.#store.transaction(() => {
      this.#store.run(
        "DELETE FROM session_manual_child WHERE session_id = ?",
        sessionId,
      );
      for (const view of views) {
        this.#store.run(
          `INSERT INTO session_manual_child (id, session_id, runtime, task, state, report_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          view.id,
          sessionId,
          view.runtime,
          view.task,
          view.state,
          view.report === undefined ? null : JSON.stringify(view.report),
          now,
        );
      }
    });
  }

  #hide(sessionId: string): void {
    this.#clearChildFlushTimer(sessionId);
    this.#childDirty.delete(sessionId);
    for (const [key, stream] of [...this.#childStreams]) {
      if (stream.sessionId !== sessionId) continue;
      stream.off();
      this.#childStreams.delete(key);
    }
    this.#shown.get(sessionId)?.();
    this.#shown.delete(sessionId);
    this.#tasksOf.delete(sessionId);
  }

  /** Lightweight summary list for `sessions.<id>.nativeChildren`, live or persisted. */
  nativeChildrenView(sessionId: string): NativeChildView[] {
    const live = this.#live.get(sessionId);
    if (live !== undefined) return live.nativeChildren.view();
    return loadNativeChildViews(this.#store, sessionId);
  }

  /** On-demand public detail snapshot and stream target for one native subagent. */
  nativeChildDetail(
    sessionId: string,
    childKey: string,
    afterSeq?: number,
  ): NativeChildDetail | undefined {
    const live = this.#live.get(sessionId);
    if (live !== undefined && live.nativeChildren.has(childKey)) {
      const target = this.#ensureChildStream(sessionId, childKey);
      return live.nativeChildren.detail(
        sessionId,
        childKey,
        target,
        !live.gone && !live.detached,
        afterSeq,
      );
    }
    const persisted = loadNativeChildRecord(this.#store, sessionId, childKey);
    if (persisted === undefined) return undefined;
    const target = this.#ensureChildStream(sessionId, childKey);
    return detailFromPersisted(sessionId, persisted, target, false, afterSeq);
  }

  #childStreamKey(sessionId: string, childKey: string): string {
    return `${sessionId}\u0000${childKey}`;
  }

  #evictChildStreams(limit = MAX_CHILD_STREAMS): void {
    if (this.#childStreams.size < limit) return;
    for (const [key, stream] of [...this.#childStreams]) {
      if (this.#childStreams.size < limit) break;
      if (this.#wire.state.watcherCount(stream.target) > 0) continue;
      stream.off();
      this.#childStreams.delete(key);
    }
  }

  #ensureChildStream(sessionId: string, childKey: string): string {
    const key = this.#childStreamKey(sessionId, childKey);
    const existing = this.#childStreams.get(key);
    if (existing !== undefined) {
      this.#childStreams.delete(key);
      this.#childStreams.set(key, existing);
      return existing.target;
    }
    this.#evictChildStreams(MAX_CHILD_STREAMS);
    const target = `sessions.${sessionId}.nativeChild.${newId()}`;
    const off = this.#wire.stateOf(target, {
      project: () => {
        const live = this.#live.get(sessionId);
        const isLive = live !== undefined && !live.gone && !live.detached;
        let detail: NativeChildDetail | undefined;
        if (live !== undefined && live.nativeChildren.has(childKey)) {
          detail = live.nativeChildren.detail(
            sessionId,
            childKey,
            target,
            isLive,
          );
        } else {
          const persisted = loadNativeChildRecord(
            this.#store,
            sessionId,
            childKey,
          );
          if (persisted !== undefined) {
            detail = detailFromPersisted(sessionId, persisted, target, false);
          }
        }
        if (detail === undefined) {
          return { sections: {}, revisions: {} };
        }
        const meta = {
          sessionId: detail.sessionId,
          childKey: detail.childKey,
          child: detail.child,
          seq: detail.seq,
          live: detail.live,
          truncated: detail.truncated,
          truncationReasons: detail.truncationReasons,
        };
        const { committed, tail } = splitNativeChildSteps(
          detail.steps,
          detail.live,
          detail.child.status,
        );
        const committedRev = childStepsRevision(committed);
        const tailRev = childStepsRevision(tail);
        const metaRev = `${detail.seq}:${detail.live ? 1 : 0}:${detail.child.status}:${detail.truncated ? 1 : 0}:${detail.truncationReasons.join(",")}`;
        return {
          sections: { meta, committed, tail },
          revisions: {
            meta: metaRev,
            committed: committedRev,
            tail: tailRev,
          },
        };
      },
    });
    this.#childStreams.set(key, { sessionId, childKey, target, off });
    return target;
  }

  #pushChildStreams(sessionId: string): void {
    for (const stream of this.#childStreams.values()) {
      if (stream.sessionId === sessionId) this.#wire.push(stream.target);
    }
  }

  #onNativeChildChange(live: Live, change: NativeChildChange): void {
    const sessionId = live.record.id;
    const key = this.#childStreamKey(sessionId, change.childKey);
    const stream = this.#childStreams.get(key);
    if (stream !== undefined && change.detailChanged) {
      this.#wire.push(stream.target);
    }
    if (change.structural) {
      this.#persistNativeChild(live, change.childKey);
      this.#childDirty.get(sessionId)?.delete(change.childKey);
      return;
    }
    let dirty = this.#childDirty.get(sessionId);
    if (dirty === undefined) {
      dirty = new Set();
      this.#childDirty.set(sessionId, dirty);
    }
    dirty.add(change.childKey);
    if (!this.#childFlushTimers.has(sessionId)) {
      const timer = setTimeout(() => {
        this.#childFlushTimers.delete(sessionId);
        const current = this.#live.get(sessionId);
        if (current !== undefined) this.#flushNativeChildren(current);
        else this.#childDirty.delete(sessionId);
      }, 250);
      timer.unref();
      this.#childFlushTimers.set(sessionId, timer);
    }
  }

  #persistNativeChild(live: Live, childKey: string): void {
    const persisted = live.nativeChildren.persisted(childKey);
    if (persisted === undefined) return;
    if (this.get(live.record.id) === undefined) return;
    try {
      saveNativeChildRecord(this.#store, live.record.id, persisted);
    } catch (error) {
      this.#warn(`[sessions] saving native child failed: ${messageOf(error)}`);
    }
  }

  #clearChildFlushTimer(sessionId: string): void {
    const timer = this.#childFlushTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#childFlushTimers.delete(sessionId);
    }
  }

  #flushNativeChildren(live: Live): void {
    const sessionId = live.record.id;
    this.#clearChildFlushTimer(sessionId);
    const dirty = this.#childDirty.get(sessionId);
    this.#childDirty.delete(sessionId);
    if (dirty === undefined || dirty.size === 0) return;
    for (const childKey of dirty) {
      this.#persistNativeChild(live, childKey);
    }
  }

  #flushAllNativeChildren(): void {
    for (const sessionId of [...this.#childFlushTimers.keys()]) {
      this.#clearChildFlushTimer(sessionId);
    }
    for (const [sessionId, dirty] of [...this.#childDirty]) {
      this.#childDirty.delete(sessionId);
      const live = this.#live.get(sessionId);
      if (live === undefined) continue;
      for (const childKey of dirty) {
        this.#persistNativeChild(live, childKey);
      }
    }
  }

  // Task runs can share a session. Keep its name on that session, never on the task.
  #rememberCommands(
    machineId: string,
    runtime: string,
    cwd: string,
    commands: readonly CommandEntry[],
    observedAt: string,
  ): void {
    const key = `${machineId}\0${runtime}\0${cwd}`;
    this.#knownCommands.delete(key);
    this.#knownCommands.set(key, { commands, observedAt });
    while (this.#knownCommands.size > 128) {
      const oldest = this.#knownCommands.keys().next().value;
      if (oldest === undefined) break;
      this.#knownCommands.delete(oldest);
    }
  }

  readonly #onTitle = (record: SessionRecord, raw: string): void => {
    if (record.taskId === null) {
      this.#titles?.fromSession(record, raw);
      return;
    }
    // A resumed session can echo the label older hosts supplied.
    if (
      raw.startsWith("#") &&
      raw ===
        this.#store.value(
          "SELECT name FROM conversation WHERE id = ?",
          record.conversationId,
        )
    )
      return;
    const title = cleanSessionTitle(raw);
    if (!title) return;
    this.setTaskSessionTitle(record, title, "session");
  };

  /** Claim the one paid attempt for an unnamed executor session, even across continuations. */
  claimTaskTitle(id: string, runId: string): boolean {
    return (
      this.#store.run(
        `UPDATE session SET title_attempted = 1
       WHERE id = ? AND retired = 0 AND session_title IS NULL AND title_attempted = 0
         AND EXISTS (SELECT 1 FROM task_run WHERE id = ? AND session_id = session.id AND agent_id IS NULL)`,
        id,
        runId,
      ).changes > 0
    );
  }

  setTaskSessionTitle(
    record: SessionRecord,
    title: string,
    source: "session" | "model",
  ): void {
    const { changes } = this.#store.run(
      `UPDATE session SET session_title = ? WHERE id = ? AND retired = 0 AND session_title IS NOT ?
       AND (session_title IS NULL OR ? = 'session')`,
      title,
      record.id,
      title,
      source,
    );
    if (changes) this.#wire.push(`tasks.${record.taskId}`);
  }

  #changed(sessionId: string): void {
    this.#wire.push(`sessions.${sessionId}`);
  }
}

/** What a turn answered: the text of its assistant messages, oldest first. */
function answerOf(rows: readonly AgentMessage[]): string {
  const said: string[] = [];
  for (const row of rows) {
    if (row.role !== "assistant") continue;
    for (const block of row.content)
      if (block.type === "text") said.push(block.text);
  }
  return said.join("\n").trim();
}

function shownTaskStatus(
  status: string | undefined,
  current: ShownTask["status"],
): ShownTask["status"] {
  if (status === undefined) return current;
  if (status === "completed") return "completed";
  if (status === "failed" || status === "stopped") return "cancelled";
  if (status === "pending") return "pending";
  return "in_progress";
}

/** Images and origin for a prompt, steer or queue. Undefined when there is neither. */
function inputOptions(
  images: readonly InputImage[],
  origin?: InputOrigin,
): InputOptions | undefined {
  const extras = inputExtras(images, origin);
  return Object.keys(extras).length === 0 ? undefined : extras;
}

/** The same fields, spread onto a call that already has its own options. */
function inputExtras(
  images: readonly InputImage[],
  origin?: InputOrigin,
): { images?: readonly InputImage[]; origin?: InputOrigin } {
  return {
    ...(images.length === 0 ? {} : { images }),
    ...(origin === undefined ? {} : { origin }),
  };
}

function sessionInstructions(agent: AgentSnapshot, style: string): string {
  return [agent.instructions.trim(), style].filter(Boolean).join("\n\n");
}

/**
 * Give standing instructions inline when the runtime takes no system prompt.
 */
function withInstructions(text: string, instructions: string): string {
  return instructions === ""
    ? text
    : `[instructions: hold for this whole conversation]\n${instructions}\n[/instructions]\n\n${text}`;
}

/** Legacy project chats that still share a `(projectId, agentId)` context record. */
const SHARED_CHATS = `SELECT c.id FROM conversation c
 WHERE c.scope = 'project' AND c.own_context = 0 AND c.deleted_at IS NULL`;

/** Whether an open session was opened with just these directories besides its own. */
function sameDirectories(
  opened: readonly string[],
  asked: readonly string[] | undefined,
): boolean {
  const wanted = [...(asked ?? [])];
  return (
    opened.length === wanted.length &&
    opened.every((one) => wanted.includes(one))
  );
}

export { spokeIn } from "./spoke-in";

function unavailable(
  record: Pick<SessionRecord, "runtime">,
  error: unknown,
): Unavailable {
  return new Unavailable(
    `${record.runtime} could not open the session: ${messageOf(error)}`,
    {
      cause: error,
    },
  );
}

/** The tail of a statement over some sessions, leaving out the ones named: a run is working in those. */
function except(sessions: readonly Live[]): { sql: string; ids: string[] } {
  const ids = sessions.map((one) => one.record.id);
  return {
    sql:
      ids.length === 0
        ? ""
        : ` AND id NOT IN (${ids.map(() => "?").join(", ")})`,
    ids,
  };
}
