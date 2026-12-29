/** One open runtime process, its active turn, held inputs, events and idle timer. */
import {
  type CommandEntry,
  type ContextBreakdown,
  type ContextUsage,
  type ControlOutcome,
  type DeliverResult,
  type Event,
  type InputImage,
  type InputOptions,
  type InputOrigin,
  type McpServer,
  type RawEvent,
  type Session,
  type SessionOptions,
  type SessionUsage,
  type TurnOutcome,
} from "@botiverse/oar";
import { userQuestionOf } from "@botiverse/oar/observe";
import { SessionWork } from "@yuki/runtimes";
import type {
  AgentMessage,
  AssistantMessage,
  ChatAsk,
  ChildView,
  ContextReading,
  GenerationRate,
  RustSessionActivation,
  ViewCore,
} from "@yuki/client-contracts";
import { UNATTENDED_SESSION_MS } from "@yuki/remote-protocol";
import { promptEvents } from "./prompt-events";
import type { Taken } from "../ssh/runtimes";
import { messageOf, newId } from "@yuki/host-core/store";
import type { StoredTurnContextSources } from "./context-sources";
import {
  NativeChildren,
  type NativeChildChange,
  type PersistedNativeChild,
} from "./native-children";
import { Children } from "./children";
import { sessionCommands } from "./commands";
import { sessionTitle } from "./title";
import { SessionContext, type ContextSaved } from "./context";
import type { ChargedBaseline, UsageDelta } from "../usage/counters";
import { Fold, type RunEnd } from "./fold";
import type { SessionTaskOutputSignal } from "../tasks/output";
import { type SessionRecord, viewOf } from "./store";

/** An idle runtime's process is let go after this long; the next turn resumes the conversation. */
const IDLE_MS = UNATTENDED_SESSION_MS;

/** A stop the runtime does not confirm in this long ends the turn here, and the process with it. */
const ABORT_GRACE_MS = 15_000;

/** How long after its first output a generation in flight gets its first estimate. */
const FIRST_RATE_AFTER = 250;

/** The longest wait between two estimates of a generation in flight. */
const RATE_INTERVAL = 1000;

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

/** What a live session holds for its host tools and/or local credential-free stdio MCP bridges. */
export interface SessionTools {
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
export class Gone extends Error {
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

export interface Turn {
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
    if (block.type === "text") {
      chars += block.text.length;
    } else if (block.type === "thinking") {
      chars += block.thinking.length;
    } else {
      chars += block.name.length + JSON.stringify(block.arguments).length;
    }
  }
  return Math.ceil(chars / 4);
}

function endOf(outcome: TurnOutcome): RunEnd {
  if (outcome.kind === "completed") {
    return { status: "completed" };
  }
  if (outcome.kind === "aborted") {
    return { status: "aborted" };
  }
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

function exitText(event: Extract<Event, { kind: "exited" }>): string {
  const code = event.code === null ? "no exit code" : `code ${event.code}`;
  return event.reason === undefined
    ? `the runtime exited (${code})`
    : `the runtime exited (${code}): ${event.reason}`;
}

/** Parse a `toApp` native request record into a `ChatAsk` payload, when it is a user question. */
function questionOfRecord(record: RawEvent): ChatAsk | null {
  if (
    record.kind !== "request" ||
    record.direction !== "toApp" ||
    record.body.kind !== "native"
  ) {
    return null;
  }
  const prompt = userQuestionOf(record.body.type, record.body.native);
  if (prompt === null) {
    return null;
  }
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
  if (event.kind !== "app_request") {
    return null;
  }
  for (const record of session.records()) {
    if (record.kind !== "request" || record.id !== event.requestId) {
      continue;
    }
    if (record.direction !== "toApp" || record.body.kind !== "native") {
      return null;
    }
    const prompt = userQuestionOf(event.type, record.body.native);
    if (prompt === null) {
      return null;
    }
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

/** Record the exact response before folding any further runtime events. */
export interface SteerAttempt {
  readonly inputId: string;
  receipt(requestId: string, outcome: "accepted" | "rejected"): void;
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
  if (event.kind === "text_delta") {
    return event.text.length > 0;
  }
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

export interface LiveStart {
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
  /** True when a prior turn failed its final commit, preventing later pre-prompt cursor flushes from skipping unsaved events. */
  #uncommittedTurn = false;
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
    if (
      this.#commands === undefined ||
      this.#commandsObservedAt === undefined
    ) {
      return undefined;
    }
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
    if (
      options.persistedNativeChildren?.length !== undefined &&
      options.persistedNativeChildren.length > 0
    ) {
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
      if (sessionId === options.session.id) {
        this.closed(reason);
      }
    });
    this.#offGap = options.gapped?.((sessionId) => {
      if (sessionId === options.session.id) {
        this.noteGap();
      }
    });
    this.#warn = options.warn;
    this.#chargedUnknown =
      this.#charged === undefined &&
      options.record.chargedUsageUnreadable === true;
    if (this.#chargedUnknown) {
      this.#warn(
        `[sessions] what was counted of ${options.record.id}'s usage before now could not be read: the next report is taken as where the count stands, and nothing before it is counted again`,
      );
    }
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
      save: (saved): void => {
        options.onContext(this, saved);
      },
    });
    // A session taken up again replays what the machine said since the transcript stood: the
    // turn under way there is this host's before the first of it arrives, or it would be read by
    // nobody (the replay is at the subscribing, and synchronous).
    const cursor =
      this.#skipBefore === null
        ? undefined
        : { sessionId: options.session.id, afterSeq: this.#skipBefore };
    if (cursor !== undefined && options.underWay === true) {
      this.#rejoined = this.#outcome(this.#begin(options.taskRunId ?? null));
    }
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
        if (past.seq > this.#skipBefore) {
          break;
        }
        const cmds = sessionCommands(
          this.record.runtime,
          this.session.id,
          past,
        );
        if (cmds !== undefined) {
          latest = { commands: cmds, receivedAt: past.receivedAt };
        }
      }
      if (latest !== undefined) {
        this.#recordCommands(latest.commands, onCommands, latest.receivedAt);
      }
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
              if (this.#skipBefore !== null && frame.seq <= this.#skipBefore) {
                return;
              }
              if (this.record.runtime === "claude") {
                this.#context.frame(frame);
              }
              if (onTitle) {
                const title = sessionTitle(
                  this.record.runtime,
                  this.session.id,
                  frame,
                );
                if (title !== undefined) {
                  onTitle(this.record, title);
                }
              }
              if (onCommands) {
                const cmds = sessionCommands(
                  this.record.runtime,
                  this.session.id,
                  frame,
                );
                if (cmds !== undefined) {
                  this.#recordCommands(cmds, onCommands, frame.receivedAt);
                }
              }
            } catch (error) {
              options.warn(
                `[sessions] reading a frame failed: ${messageOf(error)}`,
              );
            }
          }, frameCursor)
        : undefined;
    for (const event of options.nativeWorkPrefix ?? []) {
      this.#observeWorkPrefix(event);
    }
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
        if (req === undefined) {
          continue;
        }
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
    ) {
      this.#emitTaskOutput(this.#turn, "active");
    }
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
    if (!goal) {
      throw new Unavailable("This session does not support native goals");
    }
    function check(outcome: ControlOutcome): void {
      if (outcome.kind !== "accepted") {
        throw new Unavailable(outcome.reason);
      }
    }
    const command = argument.toLowerCase();
    if (command === "clear") {
      check(await goal.clear());
      return { controlText: "Goal cleared" };
    }
    if (!command || command === "pause" || command === "resume") {
      check(await goal.read());
      const current = this.nativeGoal();
      if (!current) {
        return { controlText: "No goal set" };
      }
      let status = current.status;
      if (command) {
        status = command === "pause" ? "paused" : "active";
        check(
          await goal.set({
            objective: current.objective,
            status,
            ...(current.tokenBudget !== undefined &&
            current.tokenBudget !== null &&
            Boolean(current.tokenBudget)
              ? { tokenBudget: current.tokenBudget }
              : {}),
          }),
        );
      }
      const budget =
        current.tokenBudget !== undefined &&
        current.tokenBudget !== null &&
        Boolean(current.tokenBudget)
          ? ` · ${current.tokenBudget} tokens`
          : "";
      return { controlText: `${current.objective} · ${status}${budget}` };
    }
    const budget = /^--tokens\s+(\d+)\s+(.+)$/iu.exec(argument);
    if (
      /^--tokens(?:\s|$)/iu.test(argument) &&
      (!budget ||
        !Number.isSafeInteger(Number(budget[1])) ||
        Number(budget[1]) < 1)
    ) {
      throw new Unavailable(
        "Use /goal --tokens <positive integer> <objective>",
      );
    }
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
    if (this.session.nativeSessionFile === undefined) {
      return null;
    }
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
    if (this.session.contextBreakdown === undefined) {
      return null;
    }
    return this.session.contextBreakdown();
  }

  /** Stop one native task. False when this runtime cannot, or it refused. */
  async stopTask(taskId: string): Promise<boolean> {
    if (this.session.stopTask === undefined) {
      return false;
    }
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
    if (this.#gone || typeof this.session.queue !== "function") {
      return undefined;
    }
    const existing = this.#holds.find((hold) => hold.id === holdId);
    if (existing) {
      return { done: existing.done };
    }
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
      return undefined;
    }
    if (taken.kind === "rejected") {
      this.#dropHold(holdId, { end: { status: "aborted" }, rows: [] });
      return undefined;
    }
    return { done };
  }

  /** Take a held input back before its turn starts. False when it is already running or gone. */
  async withdrawHold(holdId: string): Promise<boolean> {
    const hold = this.#holds.find((one) => one.id === holdId);
    if (hold === undefined || hold.turn !== undefined) {
      return false;
    }
    if (this.session.withdraw !== undefined) {
      try {
        const outcome = await this.session.withdraw(holdId);
        if (outcome.kind !== "accepted") {
          return false;
        }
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
    if (hold === undefined || hold.turn !== undefined) {
      return "rejected";
    }
    if (this.session.withdraw === undefined) {
      return "rejected";
    }
    try {
      const withdrawn = await this.session.withdraw(holdId);
      if (withdrawn.kind !== "accepted") {
        return "rejected";
      }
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
      return this.#restoreHold(hold);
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
    if (delivered.landed === "prompted" || delivered.landed === "queued") {
      return delivered.landed;
    }
    return this.#restoreHold(hold);
  }

  /** Put a withdrawn input back on the queue. The hold is dropped when that fails. */
  async #restoreHold(hold: Hold): Promise<HeldLanding> {
    try {
      const again = await this.session.queue(hold.text, {
        inputId: hold.id,
        ...inputExtras(this.#images ? hold.images : [], hold.origin),
      });
      if (again.kind === "accepted") {
        return "queued";
      }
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
    if (this.#gone) {
      throw new Gone();
    }
    if (this.#detached) {
      return { end: { status: "aborted" }, rows: [] };
    }
    if (this.#turn !== undefined) {
      throw new Unavailable("the session already has a turn under way");
    }
    this.#disarmIdle();
    const fold = new Fold(
      this.record.runtime,
      this.#model ?? "",
      this.#charged,
      this.#chargedUnknown,
    );
    let settle!: (end: RunEnd) => void;
    const done = new Promise<RunEnd>((resolve) => {
      settle = resolve;
    });
    const turn: Turn = { id: newId(), fold, rows: [], done, settle, taskRunId };
    // Persist any prior turn's remote cursor that advanced in memory (e.g. a trailing
    // `turn_ended` on a tool-only turn) before dispatching the new prompt, without ever
    // advancing past events belonging to the new turn.
    const prePromptSeq = this.#remoteSeq;
    if (
      !this.#uncommittedTurn &&
      prePromptSeq !== null &&
      prePromptSeq !== this.record.remoteSeq
    ) {
      this.#onCommit(this, [], fold, prePromptSeq, [], null);
    }
    this.#turn = turn;
    this.#emitTaskOutput(turn, "active");
    // The briefing waits in the fold: it is written only once the runtime has taken it.
    // A host request for a missing answer is not a user interjection.
    if (
      origin?.kind !== "automation" ||
      origin.source !== "task-final-answer"
    ) {
      fold.user(text);
    }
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
      if (this.detached) {
        return this.#outcome(turn);
      }
      fold.take();
      this.#finish(turn, {
        status: "failed",
        error: `the runtime could not be reached: ${messageOf(error)}`,
      });
      return this.#outcome(turn);
    }
    if (this.detached) {
      return this.#outcome(turn);
    }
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
    return this.#outcome(turn);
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
    if (this.session.compact === undefined) {
      return this.prompt(text, onStart, [], origin);
    }
    const runFrom = this.record.lastSeq;
    if (this.#gone) {
      throw new Gone();
    }
    if (this.#detached) {
      return { end: { status: "aborted" }, rows: [] };
    }
    if (this.#turn !== undefined) {
      throw new Unavailable("the session already has a turn under way");
    }
    this.#disarmIdle();
    const fold = new Fold(
      this.record.runtime,
      this.#model ?? "",
      this.#charged,
      this.#chargedUnknown,
    );
    let settle!: (end: RunEnd) => void;
    const done = new Promise<RunEnd>((resolve) => {
      settle = resolve;
    });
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
      return this.#outcome(turn);
    }
    // The stream may already have ended the turn (a compaction boundary is a turn). Finishing
    // again would settle a promise that has settled.
    if (this.#turn !== turn) {
      onStart?.({ runFrom, sessionId: this.record.id });
      return this.#outcome(turn);
    }
    if (outcome.kind === "rejected") {
      fold.take();
      this.#finish(turn, {
        status: "failed",
        error: `the runtime did not compact (${outcome.code}): ${outcome.reason}`,
      });
      return this.#outcome(turn);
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
    return this.#outcome(turn);
  }

  /**
   * Words into the turn under way. False when there is none or the runtime would not take them:
   * the caller still owns the words.
   */
  async steer(
    text: string,
    images: readonly InputImage[] = [],
    origin?: InputOrigin,
    attempt?: SteerAttempt,
  ): Promise<boolean> {
    const turn = this.#turn;
    if (this.#gone || turn === undefined || this.session.steer === undefined) {
      return false;
    }
    // A missing acknowledgement cannot prove the runtime rejected the input.
    const options = inputOptions(this.#images ? images : [], origin);
    const taken = await this.session.steer(
      text,
      attempt ? { ...options, inputId: attempt.inputId } : options,
    );
    if (attempt && taken.requestId) {
      // Legacy adapters can omit inputId. A conflicting identity is never an acknowledgement.
      const body = taken.request?.body;
      if (
        body?.kind === "steer" &&
        body.inputId !== undefined &&
        body.inputId !== attempt.inputId
      ) {
        throw new Error("Mismatched steer input ID");
      }
      attempt.receipt(taken.requestId, taken.kind);
    }
    if (taken.kind === "rejected") {
      return false;
    }
    // An acknowledgement is still authoritative after the turn ends. Never append to a
    // finished transcript or mark the old task active again when the session is reused.
    if (this.gone || this.#turn !== turn || this.#stopping === turn) {
      return true;
    }
    turn.fold.user(text);
    this.#commit(turn);
    this.#onChange(this);
    this.#emitTaskOutput(turn, "active");
    return true;
  }

  /** Stop the turn under way; it ends `aborted`. A session with no turn is left alone. */
  async abort(): Promise<void> {
    const turn = this.#turn;
    if (turn === undefined) {
      return;
    }
    // Asked already: once is enough, and the second ask would be refused as nothing to stop.
    if (this.#stopping === turn) {
      return;
    }
    this.#stopping = turn;
    this.#emitTaskOutput(turn, "idle");
    let code: string | undefined;
    try {
      const outcome = await this.session.abort();
      if (outcome.kind === "rejected") {
        code = outcome.code;
      }
    } catch (error) {
      code = error instanceof Error ? error.name : "error";
    }
    // The runtime says there is nothing to stop, or nowhere to stop it: the turn is over, here.
    if (code !== undefined && NOTHING_TO_STOP.has(code)) {
      this.#finish(turn, { status: "aborted" });
      return;
    }
    if (code !== undefined) {
      this.#warn(
        `[sessions] the runtime did not confirm the stop (${code}); waiting for the turn to end`,
      );
    }
    // A stop nobody confirms must not hold the reply (and its lane) forever.
    setTimeout(() => {
      if (this.#turn === turn) {
        this.#finish(turn, { status: "aborted" });
      }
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
    if (this.#turn !== undefined) {
      this.#finish(this.#turn, {
        status: "failed",
        error: `the session was ended on the machine (${reason})`,
      });
    }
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
    if (tools === undefined) {
      return undefined;
    }
    const closeTools = (): void => {
      void tools.close().catch(() => undefined);
    };
    if (options?.deferToolClose === true) {
      return closeTools;
    }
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
    const done = new Promise<RunEnd>((resolve) => {
      settle = resolve;
    });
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
    const holds = [...this.#holds];
    for (const hold of holds) {
      if (hold.turn === undefined)
        this.#dropHold(hold.id, { end: { status: "aborted" }, rows: [] });
    }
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
    await this.session.dispose().catch((error: unknown) => {
      this.#warn(`[sessions] session dispose failed: ${messageOf(error)}`);
    });
    await this.#tools?.close().catch((error: unknown) => {
      this.#warn(`[sessions] tools close failed: ${messageOf(error)}`);
    });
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
    if (changes.length === 0) {
      return;
    }
    this.#syncTasksFromNativeChildren(changes);
    for (const change of changes) {
      this.#onNativeChildChange?.(this, change);
    }
    this.#onChange(this);
  }

  #syncTasksFromNativeChildren(changes: readonly NativeChildChange[]): void {
    if (this.#tasks.size === 0 || changes.length === 0) {
      return;
    }
    const views = new Map(
      this.nativeChildren.view().map((view) => [view.id, view]),
    );
    for (const [taskId, shown] of this.#tasks) {
      const view = views.get(JSON.stringify([this.session.id, taskId]));
      if (view === undefined) {
        continue;
      }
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
    if (changes.length > 0) {
      this.#onChange(this);
    }
  }

  #observeWorkPrefix(event: Event): void {
    const observed = this.#work.see(event);
    const change = this.nativeChildren.seePrefix(observed, this.session.id);
    if (change !== null) {
      this.#onNativeChildChange?.(this, change);
      if (change.summaryChanged) {
        this.#onChange(this);
      }
    }
  }

  #observeWork(event: Event): void {
    const observed = this.#work.see(event);
    const changes = this.nativeChildren.observeAll(observed, this.session.id);
    if (changes.length > 0) {
      this.#syncTasksFromNativeChildren(changes);
    }
    let summaryChanged = false;
    for (const change of changes) {
      this.#onNativeChildChange?.(this, change);
      if (change.summaryChanged) {
        summaryChanged = true;
      }
    }
    if (summaryChanged) {
      this.#onChange(this);
    }
  }

  #see(event: Event): void {
    // What the transcript stands at already (a session taken up again): folded once, not twice.
    if (this.#skipBefore !== null && event.seq <= this.#skipBefore) {
      return;
    }
    const before = this.#remoteSeq;
    this.#remoteSeq = event.seq;
    if (event.kind === "usage" && event.seq <= this.#replayedUsage) {
      return;
    }
    const active = this.#turn;
    if (this.record.runtime === "codex") {
      if (event.sessionId !== this.session.id) {
        if (!active || (event.kind !== "model" && event.kind !== "usage")) {
          return;
        }
        const edges = this.session.graph().edges;
        const parents = new Map(edges.map((edge) => [edge.child, edge.parent]));
        const seen = new Set<string>();
        let root = event.sessionId;
        while (parents.has(root) && !seen.has(root)) {
          seen.add(root);
          root = parents.get(root)!;
        }
        if (root !== this.session.id) {
          return;
        }
        this.#span(active, event);
        active.fold.child(event, parents.get(event.sessionId)!);
        this.#emitTaskOutput(active, "active");
        this.#commit(active);
        return;
      }
      if (active) {
        this.#span(active, event);
      }
    }
    // Only the root agent is the transcript; a subagent's steps ride on the call they work in.
    if (event.agentPath.length > 0) {
      this.#turn?.fold.see(event);
      if (active !== undefined && isActiveWorkEvent(event)) {
        this.#emitTaskOutput(active, "active");
      }
      if (active && event.kind === "usage") {
        this.#commit(active);
      }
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
      if (this.#turn !== undefined) {
        this.#finish(this.#turn, { status: "failed", error: exitText(event) });
      }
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
        if (hold.onAsk !== undefined) {
          this.#onAsk = hold.onAsk;
        }
        hold.onStart?.({
          runFrom: this.record.lastSeq,
          sessionId: this.record.id,
        });
      }
    }
    if (turn === undefined) {
      return;
    }
    const openBefore = turn.fold.open;
    // What the runtime says about the conversation itself (a report, a compaction) is not a row:
    // it is the context reading.
    if (event.kind === "usage") {
      if (this.record.runtime === "antigravity") {
        turn.lookupWaveSeq = event.seq;
      }
      this.#context.sample(event.usage.context, event.receivedAt, event.seq);
    } else if (event.kind === "compaction_started") {
      this.#context.compacted(event.receivedAt, false);
    } else if (event.kind === "compaction_ended") {
      this.#context.compacted(event.receivedAt, event.outcome === "completed");
    }
    if (event.kind === "turn_ended") {
      // The reading first: the turn's own result is part of what it said about the context.
      this.#context.ended(
        event.seq,
        event.receivedAt,
        event.outcome.kind === "completed",
      );
      if (event.outcome.kind === "completed") {
        turn.structuredOutput = event.outcome.structuredOutput;
        if (event.forkAnchor !== undefined && event.forkAnchor !== "") {
          turn.forkPoint = {
            session: this.record.id,
            anchor: event.forkAnchor,
          };
        }
      }
      this.#finish(turn, endOf(event.outcome));
      return;
    }
    turn.fold.see(event);
    if (isActiveWorkEvent(event)) {
      this.#emitTaskOutput(turn, "active");
    }
    // A message opened with this record: the transcript stands at the one before it, as the
    // next commit says.
    if (turn.fold.open !== undefined && turn.fold.open !== openBefore) {
      this.#beforeOpen = before;
    }
    this.#commit(turn);
    this.#pace(turn, event);
    this.#onChange(this);
  }

  #span(turn: Turn, event: Event): void {
    if (
      turn.taskRunId === null ||
      turn.taskRunId === "" ||
      event.spanId === undefined ||
      event.spanId === ""
    ) {
      return;
    }
    const key = JSON.stringify([event.sessionId, event.spanId]);
    if (this.#spans.has(key)) {
      return;
    }
    this.#onSpan?.(event.sessionId, event.spanId, turn.taskRunId);
    this.#spans.add(key);
  }

  /** Hand what the fold committed since last time to the store, in order, with where the machine's stream stands. */
  #commit(turn: Turn, flushRemoteSeq = false): void {
    const rows = [...turn.fold.peekRows()];
    const requests = [...turn.fold.peekRequests()];
    let cursorSeq: number | null = null;
    if (!this.#uncommittedTurn) {
      cursorSeq =
        turn.fold.open === undefined ? this.#remoteSeq : this.#beforeOpen;
    }
    const remoteSeqAdvanced =
      flushRemoteSeq &&
      cursorSeq !== null &&
      cursorSeq !== this.record.remoteSeq;
    if (rows.length > 0 || requests.length > 0 || remoteSeqAdvanced) {
      // Where the transcript stands for the store: through the record just folded when no message
      // is being written, and before the one being written otherwise. What went into that one is in
      // no row yet, so a host taking the session up again is to hear it from there: neither a piece
      // of it lost (the record skipped as folded), nor one folded twice.
      // Only consume pending fold rows/requests after the SQLite transaction succeeds so a commit
      // failure can never drop unsaved messages or let a later commit advance `remote_seq` past them.
      this.#onCommit(
        this,
        rows,
        turn.fold,
        cursorSeq,
        requests,
        turn.taskRunId,
      );
      turn.fold.commitPending(rows.length, requests.length);
      turn.rows.push(...rows);
      // A message that committed is over: how fast it was written is a fact now, not an estimate.
      for (const row of rows) {
        if (row.role === "assistant" && row === this.#measuring) {
          this.#measure(turn.fold, row);
        }
      }
    }
    const open = turn.fold.open;
    if (open !== this.#measuring) {
      // Another message is being written: its rate is measured anew. Until one is, the last
      // message's measured rate stands.
      this.#measuring = open;
      if (open !== undefined) {
        this.#restart();
      }
    }
  }

  #dropHold(holdId: string, outcome: RunOutcome): void {
    const index = this.#holds.findIndex((hold) => hold.id === holdId);
    if (index === -1) {
      return;
    }
    const [hold] = this.#holds.splice(index, 1);
    hold?.settle(outcome);
  }

  /** The runtime's own goal, when it reports one. */
  #goalOf(event: Event): void {
    if (event.kind !== "goal_changed") {
      return;
    }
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
      if (event.ambient === true) {
        return;
      }
      this.#tasks.set(event.taskId, {
        id: event.taskId,
        content:
          (event.description?.trim() ?? "") ||
          (event.nativeType ?? "") ||
          event.taskType,
        status: "in_progress",
      });
    } else if (event.kind === "task_updated") {
      const current = this.#tasks.get(event.taskId);
      if (current === undefined) {
        return;
      }
      this.#tasks.set(event.taskId, {
        ...current,
        ...(event.description === undefined || event.description.trim() === ""
          ? {}
          : { content: event.description }),
        status: shownTaskStatus(event.status, current.status),
      });
    } else if (event.kind === "task_ended") {
      const current = this.#tasks.get(event.taskId);
      if (current === undefined) {
        return;
      }
      this.#tasks.set(event.taskId, {
        ...current,
        ...(event.summary === undefined || event.summary.trim() === ""
          ? {}
          : { content: event.summary }),
        status: event.status === "completed" ? "completed" : "cancelled",
      });
    } else {
      return;
    }
    this.#onChange(this);
  }

  /** A runtime→app request that is a question for the person, or the runtime taking one back. */
  #notice(event: Event): void {
    const tell = this.#onAsk;
    if (this.#turn === undefined) {
      return;
    }
    if (
      event.kind === "app_request_cancelled" ||
      event.kind === "app_answered"
    ) {
      if (this.#asking !== event.requestId) {
        return;
      }
      this.#asking = undefined;
      this.#pendingAsk = null;
      this.#emitTaskOutput(this.#turn, "active");
      tell?.(null);
      return;
    }
    if (event.kind !== "app_request") {
      return;
    }
    const ask = questionOf(this.session, event);
    if (ask === null) {
      return;
    }
    this.#asking = event.requestId;
    this.#pendingAsk = ask;
    this.#emitTaskOutput(this.#turn, "idle");
    tell?.(ask);
  }

  #emitTaskOutput(turn: Turn | undefined, state: "active" | "idle"): void {
    if (this.#replaying) {
      return;
    }
    if (
      state === "active" &&
      (this.#asking !== undefined ||
        (turn !== undefined && this.#stopping === turn))
    ) {
      return;
    }
    const taskId = this.record.taskId;
    const runId = turn?.taskRunId ?? null;
    if (taskId === null || runId === null) {
      return;
    }
    this.#onTaskOutput?.({ taskId, runId, state });
  }

  async #settleAfterAccounting(
    turn: Turn,
    end: RunEnd,
    accounting: Promise<void>,
  ): Promise<void> {
    // The turn ends even when accounting fails. Its owner reports the failure.
    await Promise.allSettled([accounting]);
    turn.settle(end);
  }

  #finish(turn: Turn, end: RunEnd): void {
    this.#emitTaskOutput(turn, "idle");
    this.#onAsk = undefined;
    this.#asking = undefined;
    this.#pendingAsk = null;
    // A turn the user asked to stop is stopped, however the machine ends it: by its own abort,
    // by the runtime going with its session (as from the SSH host's page), or by an error on the
    // way to either. Never failed: nothing was left for the model to fail at.
    if (end.status === "failed" && this.#stopping === turn) {
      end = { status: "aborted" };
    }
    turn.fold.end(end);
    let committed = true;
    try {
      this.#commit(turn, true);
    } catch (error) {
      committed = false;
      this.#uncommittedTurn = true;
      this.#warn(`[sessions] committing turn end failed: ${messageOf(error)}`);
    }
    if (this.#stopping === turn) {
      this.#stopping = undefined;
    }
    if (this.#turn !== turn) {
      return;
    }
    this.#turn = undefined;
    if (committed) {
      this.#charged = turn.fold.chargedBaseline;
      // A turn that said where the count stands ended not knowing: the turns after count from there.
      if (this.#charged !== undefined) {
        this.#chargedUnknown = false;
      }
    }
    this.#context.end();
    this.#restart();
    const accounting = this.#onEnd?.(this, turn, end);
    if (accounting) {
      void this.#settleAfterAccounting(turn, end, accounting);
    } else {
      turn.settle(end);
    }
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
    if (open === undefined || !OUTPUT.has(event.kind)) {
      return;
    }
    const now = Date.now();
    this.#lastOutputAt = now;
    if (this.#firstOutputAt === undefined) {
      this.#firstOutputAt = now;
      this.#nextEstimateAt = now + FIRST_RATE_AFTER;
      return;
    }
    if (now < this.#nextEstimateAt) {
      return;
    }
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
    if (this.#firstOutputAt === undefined) {
      return;
    }
    const elapsed = this.#lastOutputAt - this.#firstOutputAt;
    this.#firstOutputAt = undefined;
    if (elapsed <= 0) {
      return;
    }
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
    if (this.#gone) {
      return;
    }
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      if (this.hasWork) {
        this.#armIdle();
      } else {
        this.#onIdle(this);
      }
    }, this.#idleMs);
    this.#idle.unref();
  }

  #disarmIdle(): void {
    if (this.#idle === undefined) {
      return;
    }
    clearTimeout(this.#idle);
    this.#idle = undefined;
  }
}

function shownTaskStatus(
  status: string | undefined,
  current: ShownTask["status"],
): ShownTask["status"] {
  if (status === undefined) {
    return current;
  }
  if (status === "completed") {
    return "completed";
  }
  if (status === "failed" || status === "stopped") {
    return "cancelled";
  }
  if (status === "pending") {
    return "pending";
  }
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
