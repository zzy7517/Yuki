/*
 * Zero-OAR Yuki test harness: self-contained scripted runtime, structural
 * session/runtime contract types, and ACP subagent task view helpers.
 *
 * Keeps zero imports from `@botiverse/oar` and zero workspace imports so
 * `apps/host/test`, `apps/remote/test`, and `packages/runtimes/test` can all
 * import it cleanly without cross-package resolution or merge conflicts.
 */
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { extname } from "node:path";

/* ---------------------------------------------------------------- shared contract types */

export type UserConfigurationCategory = "settings" | "mcp" | "instructions";
export type McpTransport = "stdio" | "http";
export type PlacementRequest = "auto" | "shared" | "isolated";
export type SessionPlacement = "shared" | "isolated" | "in_process";
export type AttributionTier = "none" | "opaque" | "attributed" | "nested";
export type TaskType = "shell" | "agent" | "tool" | "workflow" | "other";
export type TaskStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

export type FailureClass =
  | "auth"
  | "quota"
  | "rate_limited"
  | "billing"
  | "model_unavailable"
  | "input_too_large"
  | "model_refused"
  | "invalid_request"
  | "overloaded"
  | "provider"
  | "runtime_exited"
  | "limit_reached"
  | "output_schema"
  | "unknown";

export type CredentialProblem = "missing" | "rejected";

export interface RuntimeBrand {
  readonly name: string;
  readonly icon: string | null;
  readonly icons?: {
    readonly light?: string;
    readonly dark?: string;
  };
}

export type McpServer =
  | {
      readonly name: string;
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly type: "http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly origin?: "serveMcpTools";
    };

export interface InputImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface InputOrigin {
  readonly kind: "user" | "notification" | "automation";
  readonly source?: string;
}

export interface InputOptions {
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
  readonly origin?: InputOrigin;
}

export interface PromptOptions extends InputOptions {
  readonly carries?: readonly string[];
}

export interface SessionFork {
  readonly through?: string;
}

export interface OpenStep {
  readonly seq: number;
  readonly method:
    | "prepare"
    | "initialize"
    | "authenticate"
    | "session/list"
    | "session/new"
    | "session/load"
    | "session/resume"
    | "session/fork"
    | "session/set_model"
    | "session/set_config_option"
    | "session/set_mode"
    | "extension";
  readonly durationMs: number;
  readonly timeoutMs?: number;
  readonly outcome: "success" | "refused" | "cancelled" | "error" | "timed_out";
  readonly errorClass?:
    | "process_exit"
    | "native_rpc"
    | "timeout"
    | "validation"
    | "unknown";
  readonly page?: number;
  readonly count?: number;
  readonly hasNextCursor?: boolean;
  readonly rpcMs?: number;
  readonly confirmationMs?: number;
}

export interface SessionOptions {
  readonly telemetry?: {
    readonly onOpenStep?: (step: OpenStep) => unknown;
  };
  readonly resumeCwdPageTimeoutMs?: number;
  readonly modelRequests?: "latest";
  readonly retainedBytes?: number;
  readonly retainedRecords?: number;
  readonly ephemeral?: boolean;
  readonly goals?: boolean;
  readonly endTurnProcessesOnAbort?: boolean;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly model?: string;
  readonly maxTokens?: number;
  readonly effort?: string;
  readonly effortFallback?: "lower" | "any";
  readonly serviceTier?: string;
  readonly serviceTierFallback?: "default";
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly name?: string;
  readonly resume?: string;
  readonly fork?: SessionFork;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly userConfiguration?:
    | "include"
    | "exclude"
    | { readonly exclude: readonly UserConfigurationCategory[] };
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly mcpServers?: readonly McpServer[];
  readonly disallowedTools?: readonly string[];
  readonly launchArgs?: readonly string[];
  readonly nativeMemoryDefault?: "off";
  readonly sessionLogUpload?: "off";
  readonly nativePermissions?: "inherit";
  readonly userQuestions?: "host";
  readonly approvals?: "host" | "decline";
}

export type RefusableSessionOption =
  | "systemPrompt"
  | "appendSystemPrompt"
  | "env"
  | "mcpServers"
  | "mcpServerCredentials"
  | "disallowedTools"
  | "launchArgs"
  | "effortFallback"
  | "serviceTier"
  | "serviceTierFallback"
  | "additionalDirectories"
  | "outputSchema"
  | "name"
  | "userConfiguration"
  | "partialUserConfiguration"
  | "ephemeral"
  | "goals"
  | "endTurnProcessesOnAbort"
  | "fork"
  | "nativeMemoryDefault"
  | "sessionLogUpload"
  | "nativePermissions"
  | "modelRequests"
  | "userQuestions"
  | "approvals"
  | "maxTokens"
  | "resumeCwdPageTimeoutMs";

export type RefusedSessionOptions = Readonly<
  Partial<Record<RefusableSessionOption, string>>
>;

export interface ResumeOptionSemantics {
  readonly provided: "immediate" | "next_compaction";
  readonly omitted: "saved" | "default" | "saved_until_compaction";
}

export type ResumedSessionOptions = Readonly<
  Partial<Record<keyof SessionOptions, ResumeOptionSemantics>>
>;

export interface AvailableInstallationExecutable {
  readonly kind: "available";
  readonly via: "executable";
  readonly command: string;
  readonly version?: string;
  readonly shadowed?: readonly string[];
}

export interface AvailableInstallationBundled {
  readonly kind: "available";
  readonly via: "bundled";
}

export type AvailableInstallation =
  | AvailableInstallationExecutable
  | AvailableInstallationBundled;

export interface SessionOpenContext {
  readonly requested: PlacementRequest;
  readonly openStartedAt?: number;
  readonly placement: SessionPlacement;
}

export interface TokenTotals {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface ContextUsage {
  readonly tokens: number | null;
  readonly contextWindow: number | null;
  readonly percent: number | null;
}

export interface CacheWriteByTtl {
  readonly "5m"?: number;
  readonly "1h"?: number;
}

export interface UsageReport {
  readonly context?: ContextUsage;
  readonly tokens?: TokenTotals;
  readonly total?: TokenTotals;
  readonly cacheWriteByTtl?: CacheWriteByTtl;
}

export interface FileChange {
  readonly path: string;
  readonly kind: "added" | "modified" | "deleted" | "unknown";
  readonly moveTo?: string;
}

export type ToolOutputPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly mediaType: string;
      readonly data: string;
    }
  | { readonly type: "other"; readonly value: unknown };

export type ReasoningContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "redacted" }
  | { readonly kind: "empty" };

export type KnownGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export type GoalStatus = KnownGoalStatus | (string & Record<never, never>);

export interface GoalSetOptions {
  readonly objective: string;
  readonly status?: GoalStatus;
  readonly tokenBudget?: number;
}

export interface GoalSnapshot {
  readonly objective: string;
  readonly status: GoalStatus;
  readonly tokenBudget?: number;
}

export interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
}

export type FailedTurn =
  | {
      readonly kind: "failed";
      readonly failure: "auth";
      readonly reason: string;
      readonly status?: number;
      readonly credential?: CredentialProblem;
    }
  | {
      readonly kind: "failed";
      readonly failure: "quota";
      readonly reason: string;
      readonly status?: number;
      readonly resetsAt?: never;
      readonly rateLimitType?: string;
    }
  | {
      readonly kind: "failed";
      readonly failure: Exclude<FailureClass, "auth" | "quota">;
      readonly reason: string;
      readonly status?: number;
    };

export type TurnOutcome =
  | { readonly kind: "completed"; readonly structuredOutput?: unknown }
  | { readonly kind: "aborted" }
  | FailedTurn;

export type TaskEventBody =
  | {
      readonly kind: "task_started";
      readonly taskId: string;
      readonly taskType: TaskType;
      readonly nativeType?: string;
      readonly subagentType?: string;
      readonly description?: string;
      readonly toolCallId?: string;
      readonly childSessionId?: string;
      readonly childAgentPath?: readonly string[];
      readonly model?: string;
      readonly background?: boolean;
      readonly ambient?: boolean;
    }
  | {
      readonly kind: "task_updated";
      readonly taskId: string;
      readonly status?: TaskStatus;
      readonly background?: boolean;
      readonly description?: string;
      readonly error?: string;
      readonly childAgentPath?: readonly string[];
    }
  | {
      readonly kind: "task_ended";
      readonly taskId: string;
      readonly status: "completed" | "failed" | "stopped";
      readonly output?: string;
      readonly summary?: string;
      readonly outputFile?: string;
    };

export type RuntimeEventBody =
  | {
      readonly kind: "mcp_server_startup";
      readonly server: string;
      readonly status: "pending" | "ready" | "failed" | "cancelled";
    }
  | {
      readonly kind: "goal_changed";
      readonly goal: GoalSnapshot | null;
    }
  | {
      readonly kind: "user_message";
      readonly input: string;
      readonly inputId?: string;
      readonly nativeMessageId?: string;
      readonly turnId?: string;
      readonly evidence: "acknowledged" | "turn_item" | "conversation";
    }
  | {
      readonly kind: "session_linked";
      readonly parent: string;
      readonly child: string;
      readonly via: "tool_call";
    }
  | {
      readonly kind: "turn_active";
      readonly inputId?: string;
    }
  | {
      readonly kind: "input_queued";
      readonly inputId: string;
    }
  | ({
      readonly kind: "input_dropped";
      readonly reason: "turn_interrupted";
    } & (
      | { readonly requestId: string; readonly inputId?: string }
      | { readonly requestId?: string; readonly inputId: string }
    ))
  | ({
      readonly kind: "input_dropped";
      readonly reason: "runtime_refused";
      readonly failure?: FailureClass;
      readonly message?: string;
    } & (
      | { readonly requestId: string; readonly inputId?: string }
      | { readonly requestId?: string; readonly inputId: string }
    ))
  | {
      readonly kind: "input_handled";
      readonly requestId: string;
      readonly inputId?: string;
    }
  | {
      readonly kind: "text_delta";
      readonly text: string;
      readonly messageId?: string;
      readonly phase?: string;
    }
  | {
      readonly kind: "reasoning";
      readonly content: ReasoningContent;
      readonly messageId?: string;
    }
  | {
      readonly kind: "tool_call_started";
      readonly callId: string;
      readonly tool: string;
      readonly server?: string;
      readonly toolName?: string;
      readonly input?: string;
    }
  | {
      readonly kind: "tool_call_input";
      readonly callId: string;
      readonly input: string;
    }
  | {
      readonly kind: "tool_call_input_delta";
      readonly callId: string;
      readonly delta: string;
    }
  | {
      readonly kind: "tool_call_ended";
      readonly callId: string;
      readonly content?: readonly ToolOutputPart[];
      readonly result?: "ok" | "failed";
      readonly exitCode?: number | null;
      readonly fileChanges?: readonly FileChange[];
    }
  | {
      readonly kind: "tool_call_progress";
      readonly callId: string;
      readonly output?: string;
      readonly outputDelta?: string;
    }
  | {
      readonly kind: "turn_ended";
      readonly outcome: TurnOutcome;
      readonly inputId?: string;
      readonly inputIds?: readonly string[];
      readonly forkAnchor?: string;
    }
  | {
      readonly kind: "compaction_started";
      readonly compactionId?: string;
      readonly trigger?: string;
    }
  | {
      readonly kind: "compaction_ended";
      readonly compactionId?: string;
      readonly outcome: "completed" | "aborted" | "failed";
      readonly trigger?: string;
      readonly reason?: string;
      readonly requestId?: string;
    }
  | {
      readonly kind: "retry";
      readonly attempt: number;
      readonly maxAttempts?: number;
      readonly delayMs?: number;
      readonly reason?: string;
    }
  | {
      readonly kind: "usage";
      readonly usage: UsageReport;
    }
  | {
      readonly kind: "model";
      readonly model: string;
    }
  | TaskEventBody
  | {
      readonly kind: "effort";
      readonly effort: string | null;
    }
  | {
      readonly kind: "service_tier";
      readonly serviceTier: string;
    }
  | {
      readonly kind: "app_request_cancelled";
      readonly requestId: string;
    };

export type ControlAction =
  | "prompt"
  | "steer"
  | "queue"
  | "withdraw"
  | "stop_task"
  | "abort"
  | "dispose"
  | "compact"
  | "goal_set"
  | "goal_read"
  | "goal_clear"
  | "configure";

export type RejectionCode =
  | "aborted"
  | "busy"
  | "no_active_turn"
  | "not_queued"
  | "unsupported"
  | "runtime_exited"
  | "session_released"
  | "disposed"
  | "runtime_refused"
  | "session_not_found"
  | "error";

export interface SessionRelease {
  readonly kind: "released";
  readonly reason: "abort_fallback" | "dispose";
  readonly nativeTurnMayContinue: true;
  readonly workStartedAfterCleanupMayContinue: true;
}

export type SessionCleanup =
  | {
      readonly kind: "completed";
      readonly signalled?: number;
      readonly foreign?: number;
    }
  | {
      readonly kind: "failed";
      readonly reason: string;
      readonly signalled?: number;
      readonly foreign?: number;
    };

export type ControlEventBody =
  | SessionRelease
  | {
      readonly kind: "turn_started";
      readonly requestId: string;
      readonly input: string;
    }
  | {
      readonly kind: "input_withdrawn";
      readonly requestId: string;
      readonly inputId: string;
    }
  | {
      readonly kind: "control_rejected";
      readonly requestId: string;
      readonly action: ControlAction;
      readonly code: RejectionCode;
      readonly reason: string;
    }
  | {
      readonly kind: "app_request";
      readonly requestId: string;
      readonly type: string;
    }
  | {
      readonly kind: "app_answered";
      readonly requestId: string;
    }
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly reason?: string;
    };

export type EventBody = RuntimeEventBody | ControlEventBody;

export interface RecordEnvelope {
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly spanId?: string;
  readonly seq: number;
  readonly receivedAt: number;
}

export type Event = EventBody & RecordEnvelope & { readonly elided?: true };

export interface FrameBody {
  readonly responseTo?: string;
  readonly type: string;
  readonly native: unknown;
  readonly events: readonly RuntimeEventBody[];
  readonly elided?: true;
}

export interface Frame extends RecordEnvelope {
  readonly kind: "frame";
  readonly body: FrameBody;
}

export type RequestDirection = "toRuntime" | "toApp";

export type RequestBody =
  | { readonly kind: "open"; readonly placement: PlacementRequest }
  | { readonly kind: "goal_set"; readonly options: GoalSetOptions }
  | { readonly kind: "goal_read" }
  | { readonly kind: "goal_clear" }
  | { readonly kind: "compact"; readonly settledBy?: "native_response" }
  | {
      readonly kind: "prompt";
      readonly admission?: "native";
      readonly carries?: readonly string[];
      readonly inputId?: string;
      readonly input: string;
      readonly images?: readonly InputImage[];
      readonly origin?: InputOrigin;
    }
  | {
      readonly kind: "steer";
      readonly inputId?: string;
      readonly input: string;
      readonly images?: readonly InputImage[];
      readonly origin?: InputOrigin;
    }
  | {
      readonly kind: "queue";
      readonly inputId?: string;
      readonly input: string;
      readonly images?: readonly InputImage[];
      readonly origin?: InputOrigin;
    }
  | { readonly kind: "withdraw"; readonly inputId: string }
  | { readonly kind: "stop_task"; readonly taskId: string }
  | {
      readonly kind: "configure";
      readonly configuration: SessionConfiguration;
    }
  | { readonly kind: "abort" }
  | { readonly kind: "dispose" }
  | {
      readonly kind: "native";
      readonly type: string;
      readonly native: unknown;
    };

export interface RequestRecord extends RecordEnvelope {
  readonly kind: "request";
  readonly id: string;
  readonly direction: RequestDirection;
  readonly body: RequestBody;
}

export type ResponseBody =
  | { readonly kind: "opened"; readonly placement: SessionPlacement }
  | { readonly kind: "cleanup"; readonly result: SessionCleanup }
  | SessionRelease
  | {
      readonly kind: "accepted";
      readonly native?: unknown;
      readonly queued?: "adapter";
    }
  | {
      readonly kind: "rejected";
      readonly code: RejectionCode;
      readonly reason: string;
      readonly native?: unknown;
      readonly failure?: FailureClass;
    }
  | { readonly kind: "answered"; readonly native: unknown }
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly reason?: string;
    };

export interface ResponseRecord extends RecordEnvelope {
  readonly kind: "response";
  readonly requestId: string;
  readonly body: ResponseBody;
}

export type RawEvent = Frame | RequestRecord | ResponseRecord;

export interface Cursor {
  readonly sessionId: string;
  readonly afterSeq: number;
}

export interface SessionNode {
  readonly id: string;
}

export interface SessionEdge {
  readonly parent: string;
  readonly child: string;
  readonly via: "tool_call";
}

export interface SessionGraph {
  readonly nodes: readonly SessionNode[];
  readonly edges: readonly SessionEdge[];
}

export type RunningPhase =
  | "waiting_model"
  | "thinking"
  | "responding"
  | "compacting"
  | {
      readonly tool: string;
      readonly callId: string;
      readonly writing?: true;
    };

export type AgentStatus =
  | {
      readonly kind: "idle";
      readonly lastTurnOutcome?: TurnOutcome;
      readonly released?: true;
    }
  | {
      readonly kind: "running";
      readonly sinceSeq: number;
      readonly requestId?: string;
      readonly inputId?: string;
      readonly phase: RunningPhase;
      readonly lastEventAt: number;
    };

export interface QueryResult<T> {
  readonly value: T;
  readonly seq: number;
}

export interface SessionUsage {
  readonly total: TokenTotals | null;
  readonly byAgent?: readonly {
    readonly agentPath: readonly string[];
    readonly tokens: TokenTotals;
  }[];
  readonly unattributed?: TokenTotals;
  readonly withChildren?: TokenTotals;
}

export interface SessionCapabilities {
  readonly queue: { readonly durable: boolean };
  readonly attribution: AttributionTier;
  readonly images: boolean;
  readonly nativeMemory?: "on" | "off";
}

export interface ControlResult {
  readonly request: RequestRecord;
  readonly response: ResponseRecord;
}

export type ControlOutcome =
  | (ControlResult & {
      readonly kind: "accepted";
      readonly seq: number;
      readonly requestId: string;
    })
  | (ControlResult & {
      readonly kind: "rejected";
      readonly seq: number;
      readonly requestId: string;
      readonly code: RejectionCode;
      readonly reason: string;
      readonly failure?: FailureClass;
    });

export type SteerOrQueueResult =
  | { readonly landed: "steered"; readonly result: ControlOutcome }
  | { readonly landed: "queued"; readonly result: ControlOutcome }
  | {
      readonly landed: "rejected";
      readonly code: RejectionCode;
      readonly reason: string;
      readonly failure?: FailureClass;
      readonly result: ControlOutcome;
    };

export type DeliverWhen = "now" | "after_turn" | "when_idle" | "interrupt";

export interface DeliverMergeInput extends InputOptions {
  readonly inputId: string;
  readonly input: string;
}

export interface DeliverMergeResult {
  readonly input: string;
  readonly images?: InputOptions["images"];
}

export type DeliverOptions = InputOptions &
  (
    | {
        readonly when?: Exclude<DeliverWhen, "interrupt">;
        readonly maxWaitMs?: never;
        readonly merge?: never;
      }
    | {
        readonly when: "interrupt";
        readonly maxWaitMs: number;
        readonly merge?: (
          inputs: readonly DeliverMergeInput[],
        ) => DeliverMergeResult;
      }
  );

export type DeliverResult =
  | {
      readonly landed: "prompted" | "steered" | "queued";
      readonly inputId: string;
      readonly result: ControlOutcome;
      readonly mergedInputIds?: readonly string[];
      readonly undeliveredInputIds?: readonly string[];
    }
  | {
      readonly landed: "rejected";
      readonly inputId: string;
      readonly code: RejectionCode;
      readonly reason: string;
      readonly failure?: FailureClass;
      readonly result?: ControlOutcome;
      readonly undeliveredInputIds?: readonly string[];
    };

export type RawEventObserver = (record: RawEvent) => void;
export type EventObserver = (event: Event) => void;
export type Unsubscribe = () => void;

export interface EventsOptions {
  readonly cursor?: Cursor;
  readonly coalesceText?: boolean | { readonly maxHoldMs: number };
}

export interface InventoryScope {
  readonly kind: "workspace";
  readonly cwd: string;
}

export interface InventoryOptions {
  readonly env?: SessionOptions["env"];
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface SkillEntry {
  readonly name: string;
  readonly description?: string;
  readonly path?: string;
  readonly source?: string;
  readonly scope?: "builtin" | "user" | "project" | "managed" | "other";
  readonly plugin?: string;
  readonly enabled?: boolean;
  readonly disableModelInvocation?: boolean;
  readonly userInvocable?: boolean;
}

export interface CommandEntry {
  readonly name: string;
  readonly description?: string;
  readonly source?: string;
  readonly argumentHint?: string;
  readonly aliases?: readonly string[];
}

export interface McpServerEntry {
  readonly id: string;
  readonly name: string;
  readonly status?: string;
  readonly authStatus?: string;
  readonly enabled?: boolean;
  readonly source?: string;
  readonly toolCount?: number;
  readonly error?: string;
}

export interface ToolEntry {
  readonly name: string;
  readonly description?: string;
  readonly mcpServerId?: string;
  readonly source?: string;
  readonly enabled?: boolean;
  readonly active?: boolean;
  readonly loaded?: boolean;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export type InventoryResult<T> =
  | {
      readonly kind: "ok";
      readonly scope: InventoryScope;
      readonly observedAt: string;
      readonly view: "discovered" | "context" | "registered" | "mcp-only";
      readonly items: readonly T[];
      readonly partial: boolean;
    }
  | {
      readonly kind: "unsupported";
      readonly code:
        | "native_query_unavailable"
        | "transport_unavailable"
        | "scope_unavailable"
        | "installation_unsupported"
        | "version_unsupported";
      readonly reason: string;
      readonly installedVersion?: string;
      readonly requiredVersion?: string;
    }
  | {
      readonly kind: "unavailable";
      readonly code: "timeout" | "query_failed" | "not_authenticated";
      readonly reason: string;
    };

export interface ServedMcpTools {
  readonly server: Extract<McpServer, { readonly type: "http" }>;
  setTools(tools: readonly unknown[]): void;
  close(): Promise<void>;
}

export interface SessionCapabilityDeclaration {
  readonly sideQuestion?: boolean;
  readonly steer?: boolean;
  readonly images?: boolean;
  readonly refusedSessionOptions?: RefusedSessionOptions;
  readonly manualCompaction?: never;
  readonly mcpTransports?: readonly McpTransport[];
  readonly taskEventTypes?: readonly TaskType[];
  readonly stopTask?: boolean;
  readonly fileChanges?: boolean;
  readonly nativeSessionFile?: boolean;
}

export interface ScriptedSession {
  readonly id: string;
  readonly capabilities: SessionCapabilities;
  readonly placement: SessionPlacement | null;
  prompt(input: string, options?: PromptOptions): Promise<ControlOutcome>;
  steer(input: string, options?: InputOptions): Promise<ControlOutcome>;
  queue(input: string, options?: InputOptions): Promise<ControlOutcome>;
  withdraw(inputId: string): Promise<ControlOutcome>;
  abort(): Promise<ControlOutcome>;
  rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe;
  records(): readonly RawEvent[];
  graph(): SessionGraph;
  dispose(): Promise<void>;
  events(observer: EventObserver, options?: EventsOptions): Unsubscribe;
  model(): QueryResult<string | null>;
  effort(): QueryResult<string | null>;
  serviceTier(): QueryResult<string | null>;
  usage(): QueryResult<SessionUsage>;
  contextUsage(): QueryResult<ContextUsage | null>;
  status(): QueryResult<AgentStatus>;
  steerOrQueue(
    input: string,
    options?: InputOptions,
  ): Promise<SteerOrQueueResult>;
  deliver(input: string, options?: DeliverOptions): Promise<DeliverResult>;
}

export interface ScriptedRuntime {
  readonly id: string;
  readonly brand: RuntimeBrand;
  readonly execution: "in_process";
  readonly placement: PlacementRequest;
  withPlacement(placement: PlacementRequest): ScriptedRuntime;
  readonly refusedSessionOptions: RefusedSessionOptions;
  readonly manualCompaction?: never;
  sessionCapabilities(
    installation: AvailableInstallation,
  ): SessionCapabilityDeclaration;
  installation(): Promise<AvailableInstallationBundled>;
  skills(
    installation: AvailableInstallation,
    options?: InventoryOptions,
  ): Promise<InventoryResult<SkillEntry>>;
  commands(
    installation: AvailableInstallation,
    options?: InventoryOptions,
  ): Promise<InventoryResult<CommandEntry>>;
  mcpServers(
    installation: AvailableInstallation,
    options?: InventoryOptions,
  ): Promise<InventoryResult<McpServerEntry>>;
  tools(
    installation: AvailableInstallation,
    options?: InventoryOptions,
  ): Promise<InventoryResult<ToolEntry>>;
  session(
    installation: AvailableInstallation,
    options: SessionOptions,
    context?: SessionOpenContext,
  ): Promise<ScriptedSession>;
}

/* ---------------------------------------------------------------- scripted turn & task API */

export interface ScriptedTaskSpec {
  readonly taskType: TaskType;
  readonly description?: string;
  readonly background?: boolean;
}

export interface ScriptedTask {
  readonly taskId: string;
  readonly update: (patch: {
    readonly status?: TaskStatus;
    readonly background?: boolean;
    readonly description?: string;
    readonly error?: string;
  }) => void;
  readonly end: (
    status?: "completed" | "failed" | "stopped",
    detail?: {
      readonly output?: string;
      readonly summary?: string;
      readonly outputFile?: string;
    },
  ) => void;
}

export interface ScriptedTurn {
  readonly input: string;
  readonly images: readonly InputImage[];
  readonly options: SessionOptions;
  readonly signal: AbortSignal;
  readonly steered: readonly string[];
  readonly say: (text: string) => void;
  readonly think: (text: string) => void;
  readonly tool: (
    name: string,
    input: string,
    run?: () => unknown,
  ) => Promise<void>;
  readonly task: (spec: ScriptedTaskSpec) => ScriptedTask;
  readonly exit: (code?: number | null) => void;
}

export interface ScriptedRuntimeOptions {
  readonly id?: string;
  readonly brand?: RuntimeBrand;
  readonly model?: string;
  readonly turn: (turn: ScriptedTurn) => void | Promise<void>;
}

/* ---------------------------------------------------------------- internal helpers */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const ACCEPTED_IMAGE_TYPES = new Set(Object.values(IMAGE_MEDIA_TYPES));

const SCRIPTED_REQUEST_REFUSAL =
  "The scripted runtime sends no provider request";
const SCRIPTED_FORK_REFUSAL =
  "a scripted runtime keeps no saved conversation to fork";

class UnsupportedOptionError extends Error {
  override name = "UnsupportedOptionError";
  readonly option: string;

  constructor(option: string, message: string) {
    super(message);
    this.option = option;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function deliverSafe(observer: RawEventObserver, record: RawEvent): void {
  try {
    observer(record);
  } catch {
    // Side-tap observer failures must never touch the session run.
  }
}

function tokensOf(text: string): number {
  return Math.ceil(text.length / 4);
}

function toolOutputPart(block: unknown): ToolOutputPart {
  const record = asRecord(block);
  if (record?.type === "text" && typeof record.text === "string") {
    return { type: "text", text: record.text };
  }
  if (record?.type === "image") {
    const source = asRecord(record.source);
    if (
      source?.type === "base64" &&
      typeof source.data === "string" &&
      typeof source.media_type === "string"
    ) {
      return {
        type: "image",
        mediaType: source.media_type,
        data: source.data,
      };
    }
    if (
      typeof record.data === "string" &&
      typeof record.mimeType === "string"
    ) {
      return { type: "image", mediaType: record.mimeType, data: record.data };
    }
  }
  return { type: "other", value: block };
}

function toolContent(value: unknown): readonly ToolOutputPart[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }
  if (Array.isArray(value)) {
    return value.length === 0
      ? undefined
      : value.map((block) => toolOutputPart(block));
  }
  return [{ type: "other", value }];
}

function identify(
  options: PromptOptions | undefined,
): PromptOptions & { readonly inputId: string } {
  const inputId = options?.inputId ?? randomUUID();
  if (!UUID_RE.test(inputId)) {
    throw new Error("inputId must be a UUID");
  }
  return options === undefined ? { inputId } : { ...options, inputId };
}

function inputImagesRefusal(
  capabilities: SessionCapabilities,
  images: readonly InputImage[] | undefined,
): Extract<ResponseBody, { readonly kind: "rejected" }> | null {
  if (images === undefined || images.length === 0) {
    return null;
  }
  if (!capabilities.images) {
    return {
      kind: "rejected",
      code: "unsupported",
      reason: "this runtime takes no image input",
    };
  }
  for (const image of images) {
    const mediaType =
      image.mediaType ?? IMAGE_MEDIA_TYPES[extname(image.path).toLowerCase()];
    if (mediaType === undefined || !ACCEPTED_IMAGE_TYPES.has(mediaType)) {
      return {
        kind: "rejected",
        code: "unsupported",
        reason: `not a png, jpeg, gif or webp image: ${image.path}`,
      };
    }
    try {
      accessSync(image.path, constants.R_OK);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        kind: "rejected",
        code: "error",
        reason: `cannot read image ${image.path}: ${detail}`,
      };
    }
  }
  return null;
}

function emptyInputRefusal(
  body: RequestBody,
): Extract<ResponseBody, { readonly kind: "rejected" }> | null {
  if (
    (body.kind === "prompt" ||
      body.kind === "steer" ||
      body.kind === "queue") &&
    body.input === "" &&
    (body.images?.length ?? 0) === 0
  ) {
    return {
      kind: "rejected",
      code: "unsupported",
      reason: "empty input: give text or images",
    };
  }
  return null;
}

function controlOutcomeOf(
  request: RequestRecord,
  response: ResponseRecord,
): ControlOutcome {
  const base = {
    request,
    response,
    seq: request.seq,
    requestId: request.id,
  };
  if (response.body.kind === "rejected") {
    return {
      kind: "rejected",
      code: response.body.code,
      reason: response.body.reason,
      ...(response.body.failure === undefined
        ? {}
        : { failure: response.body.failure }),
      ...base,
    };
  }
  if (response.body.kind === "exited" || response.body.kind === "released") {
    return {
      kind: "rejected",
      code:
        response.body.kind === "released"
          ? "session_released"
          : "runtime_exited",
      reason:
        response.body.kind === "released"
          ? "session released; native work may continue"
          : "runtime exited",
      ...base,
    };
  }
  return { kind: "accepted", ...base };
}

type RememberedAction =
  | ControlAction
  | { readonly kind: "withdraw"; readonly inputId: string };

function knownControl(body: RequestBody): RememberedAction | null {
  if (body.kind === "native" || body.kind === "open") {
    return null;
  }
  return body.kind === "withdraw" ? body : body.kind;
}

function projectEvents(
  record: RawEvent,
  known: RememberedAction | undefined,
): Event[] {
  const envelope: RecordEnvelope = {
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    seq: record.seq,
    receivedAt: record.receivedAt,
    ...(record.spanId === undefined ? {} : { spanId: record.spanId }),
  };
  if (record.kind === "frame") {
    return record.body.events.map((event) => ({
      ...event,
      ...envelope,
      ...(record.body.elided === true ? { elided: true as const } : {}),
    }));
  }
  if (record.kind === "request") {
    if (record.direction === "toApp") {
      const type =
        record.body.kind === "native" ? record.body.type : record.body.kind;
      return [{ kind: "app_request", requestId: record.id, type, ...envelope }];
    }
    return record.body.kind === "prompt"
      ? [
          {
            kind: "turn_started",
            requestId: record.id,
            input: record.body.input,
            ...envelope,
          },
        ]
      : [];
  }
  if (record.body.kind === "released") {
    return [{ ...record.body, ...envelope }];
  }
  if (record.body.kind === "opened" || record.body.kind === "cleanup") {
    return [];
  }
  if (record.body.kind === "exited") {
    return [
      {
        kind: "exited",
        code: record.body.code,
        ...(record.body.reason === undefined
          ? {}
          : { reason: record.body.reason }),
        ...envelope,
      },
    ];
  }
  if (record.body.kind === "answered") {
    return [{ kind: "app_answered", requestId: record.requestId, ...envelope }];
  }
  if (record.body.kind === "rejected") {
    return known === undefined
      ? []
      : [
          {
            kind: "control_rejected",
            requestId: record.requestId,
            action: typeof known === "string" ? known : known.kind,
            code: record.body.code,
            reason: record.body.reason,
            ...envelope,
          },
        ];
  }
  return known === undefined || typeof known === "string"
    ? []
    : [
        {
          kind: "input_withdrawn",
          requestId: record.requestId,
          inputId: known.inputId,
          ...envelope,
        },
      ];
}

function textOfEvent(event: Event): string | null {
  if (event.kind === "text_delta") {
    return event.text;
  }
  return event.kind === "reasoning" && event.content.kind === "text"
    ? event.content.text
    : null;
}

function withEventText(event: Event, text: string): Event {
  if (event.kind === "reasoning") {
    return { ...event, content: { kind: "text", text } };
  }
  return event.kind === "text_delta" ? { ...event, text } : event;
}

function sameCoalesceLane(held: Event, next: Event): boolean {
  if (
    held.kind !== next.kind ||
    held.sessionId !== next.sessionId ||
    held.agentPath.length !== next.agentPath.length ||
    !held.agentPath.every((seg, idx) => seg === next.agentPath[idx])
  ) {
    return false;
  }
  if (held.kind === "text_delta" && next.kind === "text_delta") {
    return held.phase === next.phase && held.messageId === next.messageId;
  }
  if (held.kind === "reasoning" && next.kind === "reasoning") {
    return held.messageId === next.messageId;
  }
  return false;
}

function createTextCoalescer(
  observer: EventObserver,
  maxHoldMs?: number,
): { observe: EventObserver; cancel: () => void } {
  let held: Event | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  const isCancelled = () => cancelled;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const flush = () => {
    clearTimer();
    if (isCancelled()) {
      held = null;
      return;
    }
    if (held !== null) {
      const event = held;
      held = null;
      observer(event);
    }
  };
  const arm = () => {
    if (isCancelled() || maxHoldMs === undefined) {
      return;
    }
    clearTimer();
    timer = setTimeout(flush, maxHoldMs);
  };
  return {
    observe: (event) => {
      if (isCancelled()) {
        return;
      }
      const chunk = textOfEvent(event);
      if (chunk !== null) {
        const previous = held === null ? null : textOfEvent(held);
        if (
          held !== null &&
          previous !== null &&
          sameCoalesceLane(held, event)
        ) {
          held = withEventText(event, `${previous}${chunk}`);
          arm();
          return;
        }
        flush();
        if (isCancelled()) {
          return;
        }
        held = event;
        arm();
        return;
      }
      flush();
      if (!isCancelled()) {
        observer(event);
      }
    },
    cancel: () => {
      cancelled = true;
      held = null;
      clearTimer();
    },
  };
}

async function unsupportedInventory(): Promise<InventoryResult<never>> {
  await Promise.resolve();
  return {
    kind: "unsupported",
    code: "transport_unavailable",
    reason: "The selected runtime interface does not expose this inventory",
  };
}

/* ---------------------------------------------------------------- scriptedRuntime */

interface ActiveTurn {
  readonly controller: AbortController;
  readonly steered: string[];
}

interface HeldInput {
  readonly request: RequestRecord;
  readonly input: string;
  readonly inputId: string | undefined;
  readonly images: readonly InputImage[];
}

/**
 * Zero-OAR scripted runtime for tests: produces a full `Session` record stream,
 * query folds, steer/queue/withdraw/abort/dispose controls, background tasks,
 * and clean exit semantics with no external binary, login, or `@botiverse/oar`.
 */
export function scriptedRuntime(
  options: ScriptedRuntimeOptions,
): ScriptedRuntime {
  const id = options.id ?? "scripted";
  const defaultModel = options.model ?? "scripted-1";
  const brand: RuntimeBrand = options.brand ?? { name: id, icon: null };
  const baseRefused: RefusedSessionOptions = {
    fork: SCRIPTED_FORK_REFUSAL,
    modelRequests: SCRIPTED_REQUEST_REFUSAL,
    userQuestions: "The scripted runtime asks no questions",
    approvals: "The scripted runtime asks no approval requests",
  };

  const start = async (
    _installation: AvailableInstallation,
    sessionOptions: SessionOptions,
    context?: SessionOpenContext,
  ): Promise<ScriptedSession> => {
    await Promise.resolve();
    if (
      sessionOptions.effortFallback !== undefined &&
      sessionOptions.effort === undefined
    ) {
      throw new UnsupportedOptionError(
        "effortFallback",
        "effortFallback requires effort to be specified",
      );
    }
    if (sessionOptions.effort !== undefined) {
      throw new UnsupportedOptionError(
        "effort",
        `${id} lists no reasoning-effort levels; it cannot run at effort "${sessionOptions.effort}"`,
      );
    }
    if (sessionOptions.modelRequests !== undefined) {
      throw new UnsupportedOptionError(
        "modelRequests",
        SCRIPTED_REQUEST_REFUSAL,
      );
    }
    if (sessionOptions.fork !== undefined) {
      throw new UnsupportedOptionError("fork", SCRIPTED_FORK_REFUSAL);
    }

    const sessionId = sessionOptions.resume ?? randomUUID();
    const retainedLimit = sessionOptions.retainedRecords;
    const placement: SessionPlacement = context?.placement ?? "in_process";
    const requestedPlacement: PlacementRequest = context?.requested ?? "auto";

    const log: RawEvent[] = [];
    const observers = new Set<RawEventObserver>();
    const pendingNotify: RawEvent[] = [];
    const pendingControls = new Map<string, RememberedAction>();
    const resolvedControls = new WeakMap<RawEvent, RememberedAction>();

    let publishing = false;
    let seq = 0;
    let exited = false;
    const isExited = () => exited;
    let disposing = false;
    let disposal: Promise<void> | undefined = undefined;
    let disposeId = "";
    let taskCount = 0;

    let currentModel: string | null = null;
    let currentEffort: string | null = null;
    let currentServiceTier: string | null = null;
    let currentUsage: SessionUsage = { total: null };
    let currentContext: ContextUsage | null = null;
    let currentStatus: AgentStatus = { kind: "idle" };
    let lastSeq = -1;

    const nodeIds = new Set<string>([sessionId]);
    let graph: SessionGraph = { nodes: [{ id: sessionId }], edges: [] };

    const retainLog = () => {
      if (retainedLimit === undefined || log.length <= retainedLimit) {
        return;
      }
      log.splice(0, log.length - retainedLimit);
    };

    const updateProjections = (record: RawEvent) => {
      lastSeq = record.seq;
      if (record.kind === "request") {
        if (record.direction !== "toRuntime") {
          return;
        }
        const known = knownControl(record.body);
        if (known !== null) {
          pendingControls.set(record.id, known);
        }
        if (record.body.kind === "dispose") {
          disposing = true;
        }
        if (
          record.body.kind === "prompt" &&
          record.sessionId === sessionId &&
          record.agentPath.length === 0 &&
          currentStatus.kind === "idle" &&
          !exited &&
          !disposing
        ) {
          currentStatus = {
            kind: "running",
            sinceSeq: record.seq,
            requestId: record.id,
            ...(record.body.inputId === undefined
              ? {}
              : { inputId: record.body.inputId }),
            phase: "waiting_model",
            lastEventAt: record.receivedAt,
          };
        }
        return;
      }
      if (record.kind === "response") {
        const control = pendingControls.get(record.requestId);
        if (control !== undefined) {
          pendingControls.delete(record.requestId);
          if (
            record.body.kind === "rejected" ||
            (record.body.kind === "accepted" && typeof control !== "string")
          ) {
            resolvedControls.set(record, control);
          }
          if (
            record.body.kind === "rejected" &&
            control === "prompt" &&
            currentStatus.kind === "running" &&
            currentStatus.requestId === record.requestId
          ) {
            currentStatus = { kind: "idle" };
          }
        }
        if (
          record.sessionId === sessionId &&
          record.agentPath.length === 0 &&
          record.body.kind === "exited"
        ) {
          exited = true;
          if (currentStatus.kind === "running") {
            currentStatus = {
              kind: "idle",
              lastTurnOutcome: disposing
                ? { kind: "aborted" }
                : {
                    kind: "failed",
                    reason: record.body.reason ?? "runtime exited",
                    failure: "runtime_exited",
                  },
            };
          }
        }
        return;
      }
      for (const event of record.body.events) {
        if (event.kind === "session_linked") {
          const nextNodes = [...graph.nodes];
          if (!nodeIds.has(event.child)) {
            nodeIds.add(event.child);
            nextNodes.push({ id: event.child });
          }
          graph = {
            nodes: nextNodes,
            edges: [
              ...graph.edges,
              { parent: event.parent, child: event.child, via: event.via },
            ],
          };
          continue;
        }
        if (record.sessionId !== sessionId || record.agentPath.length > 0) {
          continue;
        }
        if (event.kind === "model") {
          currentModel = event.model;
        } else if (event.kind === "effort") {
          currentEffort = event.effort;
        } else if (event.kind === "service_tier") {
          currentServiceTier = event.serviceTier;
        } else if (event.kind === "usage") {
          if (event.usage.tokens !== undefined) {
            currentUsage = { total: event.usage.tokens };
          } else if (event.usage.total !== undefined) {
            currentUsage = { total: event.usage.total };
          }
          if (event.usage.context !== undefined) {
            currentContext = event.usage.context;
          }
        } else if (event.kind === "reasoning") {
          if (currentStatus.kind === "running") {
            currentStatus = {
              ...currentStatus,
              phase: "thinking",
              lastEventAt: record.receivedAt,
            };
          }
        } else if (event.kind === "text_delta") {
          if (currentStatus.kind === "running") {
            currentStatus = {
              ...currentStatus,
              phase: "responding",
              lastEventAt: record.receivedAt,
            };
          }
        } else if (event.kind === "tool_call_started") {
          if (currentStatus.kind === "running") {
            currentStatus = {
              ...currentStatus,
              phase: { tool: event.tool, callId: event.callId },
              lastEventAt: record.receivedAt,
            };
          }
        } else if (event.kind === "tool_call_ended") {
          if (currentStatus.kind === "running") {
            currentStatus = {
              ...currentStatus,
              phase: "waiting_model",
              lastEventAt: record.receivedAt,
            };
          }
        } else if (event.kind === "turn_ended") {
          currentStatus = { kind: "idle", lastTurnOutcome: event.outcome };
        }
      }
    };

    const append = <T extends RawEvent>(
      build: (envelope: RecordEnvelope) => T,
    ): T => {
      const record = build({
        sessionId,
        agentPath: [],
        seq,
        receivedAt: Date.now(),
      });
      seq += 1;
      log.push(record);
      updateProjections(record);
      pendingNotify.push(record);
      if (!publishing) {
        publishing = true;
        try {
          while (pendingNotify.length > 0) {
            const next = pendingNotify.shift();
            if (next === undefined) {
              continue;
            }
            for (const observer of observers) {
              deliverSafe(observer, next);
            }
          }
        } finally {
          pendingNotify.length = 0;
          publishing = false;
        }
        retainLog();
      }
      return record;
    };

    const unreachable = (): Extract<
      ResponseBody,
      { readonly kind: "rejected" }
    > | null => {
      if (exited) {
        return {
          kind: "rejected",
          code: "runtime_exited",
          reason: "runtime exited",
        };
      }
      if (disposing) {
        return {
          kind: "rejected",
          code: "disposed",
          reason: "session disposed",
        };
      }
      return null;
    };

    const recordRequest = (
      direction: RequestDirection,
      body: RequestBody,
    ): RequestRecord =>
      append((env) => ({
        ...env,
        kind: "request",
        id: randomUUID(),
        direction,
        body,
      }));

    const recordResponse = (
      requestId: string,
      body: ResponseBody,
    ): ResponseRecord =>
      append((env) => ({
        ...env,
        kind: "response",
        requestId,
        body,
      }));

    const recordFrame = (
      type: string,
      native: unknown,
      events: readonly RuntimeEventBody[],
    ): Frame =>
      append((env) => ({
        ...env,
        kind: "frame",
        body: { type, native, events },
      }));

    const control = async (
      body: RequestBody,
      decide: (issued: RequestRecord) => ResponseBody | Promise<ResponseBody>,
    ): Promise<ControlOutcome> => {
      const blocked = unreachable();
      const issued = recordRequest("toRuntime", body);
      const pre = blocked ?? unreachable() ?? emptyInputRefusal(body);
      let decided: ResponseBody = pre ?? { kind: "accepted" };
      if (pre === null) {
        try {
          decided = await decide(issued);
        } catch (error) {
          decided = {
            kind: "rejected",
            code: "error",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const response = recordResponse(issued.id, decided);
      return controlOutcomeOf(issued, response);
    };

    const openReq = recordRequest("toRuntime", {
      kind: "open",
      placement: requestedPlacement,
    });
    recordResponse(openReq.id, { kind: "opened", placement });
    recordFrame("scripted/model", { model: defaultModel }, [
      { kind: "model", model: defaultModel },
    ]);

    const queued: HeldInput[] = [];
    const totals = { input: 0, output: 0 };
    let active: ActiveTurn | null = null;

    const capabilities: SessionCapabilities = {
      queue: { durable: false },
      attribution: "none",
      images: true,
    };

    const startTask = (spec: ScriptedTaskSpec, live: boolean): ScriptedTask => {
      taskCount += 1;
      const taskId = `task-${String(taskCount)}`;
      let open = live;
      if (open) {
        const started: TaskEventBody = {
          kind: "task_started",
          taskId,
          taskType: spec.taskType,
          ...(spec.description === undefined
            ? {}
            : { description: spec.description }),
          ...(spec.background === undefined
            ? {}
            : { background: spec.background }),
        };
        recordFrame("scripted/task_started", { taskId, ...spec }, [started]);
      }
      return {
        taskId,
        update: (patch) => {
          if (open && unreachable() === null) {
            recordFrame("scripted/task_updated", { taskId, ...patch }, [
              { kind: "task_updated", taskId, ...patch },
            ]);
          }
        },
        end: (status = "completed", detail = {}) => {
          if (open && unreachable() === null) {
            open = false;
            recordFrame("scripted/task_ended", { taskId, status, ...detail }, [
              { kind: "task_ended", taskId, status, ...detail },
            ]);
          }
        },
      };
    };

    const endTurn = (turnState: ActiveTurn, outcome: TurnOutcome) => {
      if (active !== turnState) {
        return;
      }
      active = null;
      const used = totals.input + totals.output;
      recordFrame("scripted/end", { outcome }, [
        {
          kind: "usage",
          usage: {
            tokens: { input: totals.input, output: totals.output },
            context: {
              tokens: used,
              contextWindow: 200_000,
              percent: (used / 200_000) * 100,
            },
          },
        },
        { kind: "turn_ended", outcome },
      ]);
      const next = queued.shift();
      if (next !== undefined && unreachable() === null) {
        runTurn(next.input, next.images, next.request);
      }
    };

    const exitSession = (code: number | null = 1) => {
      if (unreachable() !== null) {
        return;
      }
      const turnState = active;
      active = null;
      queued.length = 0;
      recordResponse("", { kind: "exited", code });
      turnState?.controller.abort();
    };

    const abortActive = () => {
      const turnState = active;
      if (turnState === null) {
        return;
      }
      turnState.controller.abort();
      endTurn(turnState, { kind: "aborted" });
    };

    const runTurn = (
      input: string,
      images: readonly InputImage[],
      triggerRequest: RequestRecord,
    ) => {
      const controller = new AbortController();
      const steered: string[] = [];
      const turnState: ActiveTurn = { controller, steered };
      active = turnState;
      if (currentStatus.kind !== "running") {
        currentStatus = {
          kind: "running",
          sinceSeq: triggerRequest.seq,
          requestId: triggerRequest.id,
          phase: "waiting_model",
          lastEventAt: triggerRequest.receivedAt,
        };
      }
      totals.input += tokensOf(input);
      let callSeq = 0;
      const live = () => active === turnState && !controller.signal.aborted;

      const turn: ScriptedTurn = {
        input,
        images,
        options: sessionOptions,
        signal: controller.signal,
        steered: turnState.steered,
        say: (text) => {
          if (!live()) {
            return;
          }
          totals.output += tokensOf(text);
          recordFrame("scripted/text", { text }, [
            { kind: "text_delta", text },
          ]);
        },
        think: (text) => {
          if (!live()) {
            return;
          }
          recordFrame("scripted/reasoning", { text }, [
            { kind: "reasoning", content: { kind: "text", text } },
          ]);
        },
        task: (spec) => startTask(spec, live()),
        exit: (code = 1) => {
          exitSession(code);
        },
        tool: async (name, toolInput, work) => {
          if (!live()) {
            return;
          }
          callSeq += 1;
          const callId = `call-${String(callSeq)}`;
          recordFrame(
            "scripted/tool_start",
            { callId, name, input: toolInput },
            [
              {
                kind: "tool_call_started",
                callId,
                tool: name,
                input: toolInput,
              },
            ],
          );
          try {
            const result = await work?.();
            if (!live()) {
              return;
            }
            const content = toolContent(result);
            recordFrame(
              "scripted/tool_end",
              { callId, output: result, result: "ok" },
              [
                {
                  kind: "tool_call_ended",
                  callId,
                  result: "ok",
                  ...(content === undefined ? {} : { content }),
                },
              ],
            );
          } catch (error) {
            if (live()) {
              const output =
                error instanceof Error ? error.message : String(error);
              recordFrame(
                "scripted/tool_end",
                { callId, output, result: "failed" },
                [
                  {
                    kind: "tool_call_ended",
                    callId,
                    result: "failed",
                    content: [{ type: "text", text: output }],
                  },
                ],
              );
            }
            throw error;
          }
        },
      };

      setImmediate(() => {
        void (async () => {
          let outcome: TurnOutcome = { kind: "completed" };
          try {
            await options.turn(turn);
            outcome = controller.signal.aborted
              ? { kind: "aborted" }
              : { kind: "completed" };
          } catch (error) {
            outcome = controller.signal.aborted
              ? { kind: "aborted" }
              : {
                  kind: "failed",
                  reason:
                    error instanceof Error ? error.message : String(error),
                  failure: "unknown",
                };
          }
          endTurn(turnState, outcome);
        })();
      });
    };

    const rawEvents = (
      observer: RawEventObserver,
      cursor?: Cursor,
    ): Unsubscribe => {
      let afterSeq = cursor?.afterSeq ?? seq - 1;
      const receive: RawEventObserver = (record) => {
        if (record.seq <= afterSeq) {
          return;
        }
        afterSeq = record.seq;
        deliverSafe(observer, record);
      };
      if (cursor !== undefined) {
        if (cursor.sessionId !== sessionId) {
          throw new Error(
            `cursor belongs to session ${cursor.sessionId}, not ${sessionId}`,
          );
        }
        for (const entry of log) {
          if (entry.seq > cursor.afterSeq) {
            receive(entry);
          }
        }
      }
      observers.add(receive);
      return () => {
        observers.delete(receive);
      };
    };

    const events = (
      observer: EventObserver,
      eventOptions: EventsOptions = {},
    ): Unsubscribe => {
      const subscribe = (emit: EventObserver): Unsubscribe =>
        rawEvents((record) => {
          const known =
            record.kind === "response"
              ? resolvedControls.get(record)
              : undefined;
          for (const event of projectEvents(record, known)) {
            emit(event);
          }
        }, eventOptions.cursor);

      const coalesce = eventOptions.coalesceText ?? false;
      if (coalesce === false) {
        return subscribe(observer);
      }
      const coalescer = createTextCoalescer(
        observer,
        coalesce === true ? undefined : coalesce.maxHoldMs,
      );
      try {
        const unsubscribe = subscribe(coalescer.observe);
        return () => {
          coalescer.cancel();
          unsubscribe();
        };
      } catch (error) {
        coalescer.cancel();
        throw error;
      }
    };

    const prompt = async (
      input: string,
      inputOptions?: PromptOptions,
    ): Promise<ControlOutcome> => {
      const identified = identify(inputOptions);
      return control({ kind: "prompt", input, ...identified }, (request) => {
        if (active !== null) {
          return { kind: "rejected", code: "busy", reason: "busy" };
        }
        const refused = inputImagesRefusal(capabilities, identified.images);
        if (refused !== null) {
          return refused;
        }
        runTurn(input, identified.images ?? [], request);
        return { kind: "accepted" };
      });
    };

    const steer = async (
      input: string,
      inputOptions?: InputOptions,
    ): Promise<ControlOutcome> => {
      const identified = identify(inputOptions);
      return control({ kind: "steer", input, ...identified }, () => {
        if (active === null) {
          return {
            kind: "rejected",
            code: "no_active_turn",
            reason: "no active turn",
          };
        }
        const refused = inputImagesRefusal(capabilities, identified.images);
        if (refused !== null) {
          return refused;
        }
        active.steered.push(input);
        return { kind: "accepted" };
      });
    };

    const queue = async (
      input: string,
      inputOptions?: InputOptions,
    ): Promise<ControlOutcome> => {
      const identified = identify(inputOptions);
      return control({ kind: "queue", input, ...identified }, (request) => {
        const refused = inputImagesRefusal(capabilities, identified.images);
        if (refused !== null) {
          return refused;
        }
        if (active === null) {
          runTurn(input, identified.images ?? [], request);
        } else {
          queued.push({
            request,
            input,
            inputId: identified.inputId,
            images: identified.images ?? [],
          });
          queued.sort((left, right) => left.request.seq - right.request.seq);
        }
        return { kind: "accepted" };
      });
    };

    const withdraw = async (inputId: string): Promise<ControlOutcome> =>
      control({ kind: "withdraw", inputId }, () => {
        const before = queued.length;
        for (let idx = queued.length - 1; idx >= 0; idx -= 1) {
          if (queued[idx]?.inputId === inputId) {
            queued.splice(idx, 1);
          }
        }
        return queued.length < before
          ? { kind: "accepted" }
          : {
              kind: "rejected",
              code: "not_queued",
              reason: "no held input with this inputId is waiting",
            };
      });

    const abort = async (): Promise<ControlOutcome> =>
      control({ kind: "abort" }, () => {
        if (active === null) {
          return {
            kind: "rejected",
            code: "no_active_turn",
            reason: "no active turn",
          };
        }
        abortActive();
        return { kind: "accepted" };
      });

    const awaitIdle = async (): Promise<void> => {
      if (currentStatus.kind === "idle" || unreachable() !== null) {
        return;
      }
      await new Promise<void>((resolve) => {
        const off = rawEvents(() => {
          if (currentStatus.kind === "idle" || unreachable() !== null) {
            off();
            resolve();
          }
        });
        if (currentStatus.kind === "idle" || unreachable() !== null) {
          off();
          resolve();
        }
      });
    };

    const steerOrQueue = async (
      input: string,
      inputOptions?: InputOptions,
    ): Promise<SteerOrQueueResult> => {
      const identified = identify(inputOptions);
      const steered = await steer(input, identified);
      if (steered.kind === "accepted") {
        return { landed: "steered", result: steered };
      }
      const queuedResult = await queue(input, identified);
      return queuedResult.kind === "accepted"
        ? { landed: "queued", result: queuedResult }
        : {
            landed: "rejected",
            code: queuedResult.code,
            reason: queuedResult.reason,
            ...(queuedResult.failure === undefined
              ? {}
              : { failure: queuedResult.failure }),
            result: queuedResult,
          };
    };

    const deliver = async (
      input: string,
      deliverOptions: DeliverOptions = {},
    ): Promise<DeliverResult> => {
      const {
        when = "now",
        maxWaitMs: _maxWaitMs,
        merge: _merge,
        ...rest
      } = deliverOptions;
      const identified = identify(rest);
      const inputId = identified.inputId;

      const refused = (result: ControlOutcome): DeliverResult =>
        result.kind === "rejected"
          ? {
              landed: "rejected",
              inputId,
              code: result.code,
              reason: result.reason,
              ...(result.failure === undefined
                ? {}
                : { failure: result.failure }),
              result,
            }
          : {
              landed: "rejected",
              inputId,
              code: "unsupported",
              reason: "accepted",
              result,
            };

      let last: ControlOutcome | null = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (when === "when_idle") {
          await awaitIdle();
        }
        if (currentStatus.kind === "idle") {
          last = await prompt(input, identified);
          if (last.kind === "accepted") {
            return { landed: "prompted", inputId, result: last };
          }
          if (last.code !== "busy") {
            return refused(last);
          }
        }
        if (when !== "when_idle") {
          if (when === "now" || when === "interrupt") {
            const target =
              currentStatus.kind === "running" ? currentStatus.sinceSeq : null;
            const steered = await steer(input, identified);
            if (steered.kind === "accepted") {
              return { landed: "steered", inputId, result: steered };
            }
            const nowRunning =
              currentStatus.kind === "running" ? currentStatus.sinceSeq : null;
            if (nowRunning === null || nowRunning !== target) {
              continue;
            }
            if (
              steered.code !== "unsupported" &&
              steered.code !== "no_active_turn"
            ) {
              return refused(steered);
            }
          }
          const queuedResult = await queue(input, identified);
          return queuedResult.kind === "accepted"
            ? { landed: "queued", inputId, result: queuedResult }
            : refused(queuedResult);
        }
      }
      return last === null
        ? {
            landed: "rejected",
            inputId,
            code: "busy",
            reason: "the session kept changing state; nothing was delivered",
          }
        : refused(last);
    };

    const dispose = async (): Promise<void> => {
      if (disposal !== undefined) {
        return disposal;
      }
      const completion = Promise.withResolvers<void>();
      disposal = completion.promise;
      const issued = recordRequest("toRuntime", { kind: "dispose" });
      try {
        if (isExited()) {
          recordResponse(issued.id, { kind: "accepted" });
        } else {
          disposeId = issued.id;
          queued.length = 0;
          abortActive();
          if (!isExited()) {
            recordResponse(disposeId, { kind: "exited", code: 0 });
          }
          await Promise.resolve();
        }
        completion.resolve();
      } catch (error) {
        if (unreachable()?.code !== "runtime_exited") {
          recordResponse(issued.id, {
            kind: "rejected",
            code: "error",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        disposal = undefined;
        completion.reject(error);
      } finally {
        disposeId = "";
      }
      return completion.promise;
    };

    return {
      id: sessionId,
      capabilities,
      placement,
      prompt,
      steer,
      queue,
      withdraw,
      abort,
      rawEvents,
      records: () => log,
      graph: () => graph,
      dispose,
      events,
      model: () => ({ value: currentModel, seq: lastSeq }),
      effort: () => ({ value: currentEffort, seq: lastSeq }),
      serviceTier: () => ({ value: currentServiceTier, seq: lastSeq }),
      usage: () => ({ value: currentUsage, seq: lastSeq }),
      contextUsage: () => ({ value: currentContext, seq: lastSeq }),
      status: () => ({ value: currentStatus, seq: lastSeq }),
      steerOrQueue,
      deliver,
    };
  };

  const make = (requested: PlacementRequest): ScriptedRuntime => {
    const rt: ScriptedRuntime = {
      id,
      brand,
      execution: "in_process",
      placement: requested,
      withPlacement: make,
      refusedSessionOptions: baseRefused,
      sessionCapabilities(this: Partial<ScriptedRuntime> | undefined) {
        const refused = this?.refusedSessionOptions ?? baseRefused;
        return {
          steer: true,
          images: true,
          ...(Object.keys(refused).length === 0
            ? {}
            : { refusedSessionOptions: refused }),
        };
      },
      installation: async () => {
        await Promise.resolve();
        return { kind: "available", via: "bundled" };
      },
      skills: unsupportedInventory,
      commands: unsupportedInventory,
      mcpServers: unsupportedInventory,
      tools: unsupportedInventory,
      session: async (installation, sessionOptions, context) =>
        start(
          installation,
          sessionOptions,
          context ?? { requested, placement: "in_process" },
        ),
    };
    return rt;
  };

  return make("auto");
}

/* ---------------------------------------------------------------- ACP subagent view helpers */

function cleanText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function firstNonEmptyLine(value: unknown, maxChars = 120): string | undefined {
  const clean = cleanText(value);
  if (clean === undefined) {
    return undefined;
  }
  const line =
    clean
      .split(/\r?\n/u)
      .map((part) => part.trim())
      .find((part) => part !== "") ?? clean;
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

function extractTextParts(value: unknown): string[] {
  if (typeof value === "string") {
    const clean = value.trim();
    return clean === "" ? [] : [clean];
  }
  const record = asRecord(value);
  if (record !== null) {
    if (typeof record.text === "string" && record.text.trim() !== "") {
      return [record.text.trim()];
    }
    if (record.type === "content" && record.content !== undefined) {
      return extractTextParts(record.content);
    }
    if (typeof record.output === "string" && record.output.trim() !== "") {
      return [record.output.trim()];
    }
    return [];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      out.push(...extractTextParts(item));
    }
    return out;
  }
  return [];
}

function childIdFromRecord(
  record: Record<string, unknown> | null,
): string | undefined {
  if (record === null) {
    return undefined;
  }
  return (
    cleanText(record.child_session_id) ??
    cleanText(record.childSessionId) ??
    cleanText(record.conversationId) ??
    cleanText(record.conversation_id) ??
    cleanText(record.sessionId) ??
    cleanText(record.session_id)
  );
}

function childIdFromText(raw: unknown): string | undefined {
  const clean = cleanText(raw);
  if (clean === undefined) {
    return undefined;
  }
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed: unknown = JSON.parse(clean.slice(start, end + 1));
      const id = childIdFromRecord(asRecord(parsed));
      if (id !== undefined) {
        return id;
      }
    } catch {
      // Fall through to targeted key match when text wraps partial JSON.
    }
  }
  const match =
    /"(?:conversationId|conversation_id|childSessionId|child_session_id)"\s*:\s*"([^"\s]+)"/u.exec(
      clean,
    );
  return match?.[1] !== undefined && match[1] !== ""
    ? cleanText(match[1])
    : undefined;
}

const META_KEY = "_meta";

function extractChildSessionId(
  update: Record<string, unknown>,
): string | undefined {
  const fromMeta = childIdFromRecord(asRecord(update[META_KEY]));
  if (fromMeta !== undefined) {
    return fromMeta;
  }
  const rawOutputRecord = asRecord(update.rawOutput);
  const fromRawRecord = childIdFromRecord(rawOutputRecord);
  if (fromRawRecord !== undefined) {
    return fromRawRecord;
  }
  if (rawOutputRecord !== null && typeof rawOutputRecord.output === "string") {
    const fromNested = childIdFromText(rawOutputRecord.output);
    if (fromNested !== undefined) {
      return fromNested;
    }
  }
  for (const part of extractTextParts(update.rawOutput)) {
    const id = childIdFromText(part);
    if (id !== undefined) {
      return id;
    }
  }
  for (const part of extractTextParts(update.content)) {
    const id = childIdFromText(part);
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

/**
 * Antigravity (`agy acp`) subagent tool_call/tool_call_update -> TaskEventBody[] mapper.
 */
export function antigravityTaskViews(update: unknown): TaskEventBody[] {
  const record = asRecord(update);
  if (record === null) {
    return [];
  }
  if (
    record.sessionUpdate !== "tool_call" &&
    record.sessionUpdate !== "tool_call_update"
  ) {
    return [];
  }
  if (record.status !== "completed") {
    return [];
  }
  const meta = asRecord(record[META_KEY]);
  const tool =
    cleanText(record.name) ??
    cleanText(record.toolName) ??
    cleanText(meta?.tool_name);
  if (tool === undefined) {
    return [];
  }
  const input = asRecord(record.rawInput) ?? asRecord(record.args);
  if (tool === "manage_subagents") {
    const action = (
      cleanText(input?.Action) ?? cleanText(input?.action)
    )?.toLowerCase();
    if (action !== "kill") {
      return [];
    }
    const rawIds = input?.ConversationIds ?? input?.conversationIds;
    if (!Array.isArray(rawIds)) {
      return [];
    }
    const seen = new Set<string>();
    const out: TaskEventBody[] = [];
    for (const raw of rawIds) {
      const id = cleanText(raw);
      if (id === undefined || seen.has(id)) {
        continue;
      }
      seen.add(id);
      out.push({ kind: "task_ended", taskId: id, status: "stopped" });
    }
    return out;
  }
  if (tool !== "invoke_subagent") {
    return [];
  }
  const toolCallId = cleanText(record.toolCallId);
  if (toolCallId === undefined) {
    return [];
  }
  const rawOutput = asRecord(record.rawOutput);
  if (rawOutput?.isError === true) {
    return [];
  }
  const role = cleanText(input?.Role) ?? cleanText(input?.role);
  const nativeType =
    cleanText(input?.TypeName) ??
    cleanText(input?.typeName) ??
    cleanText(input?.type);
  const promptLine = firstNonEmptyLine(input?.Prompt ?? input?.prompt);
  const description = role ?? promptLine ?? nativeType;
  const rawModel = cleanText(input?.Model) ?? cleanText(input?.model);
  const model =
    rawModel === undefined || rawModel.toLowerCase() === "inherit"
      ? undefined
      : rawModel;
  const childSessionId = extractChildSessionId(record);
  const taskId = childSessionId ?? toolCallId;
  return [
    {
      kind: "task_started",
      taskId,
      taskType: "agent",
      toolCallId,
      background: true,
      ...(nativeType === undefined ? {} : { nativeType }),
      ...(description === undefined ? {} : { description }),
      ...(model === undefined ? {} : { model }),
      ...(childSessionId === undefined ? {} : { childSessionId }),
    },
  ];
}

const VIBE_SPAWN_TOOLS = new Set(["agents.spawn", "subagent.spawn"]);

/**
 * Mistral Vibe (`vibe-acp`) subagent tool_call/tool_call_update -> TaskEventBody[] mapper.
 */
export function vibeTaskViews(update: unknown): TaskEventBody[] {
  const record = asRecord(update);
  if (record === null) {
    return [];
  }
  if (
    record.sessionUpdate !== "tool_call" &&
    record.sessionUpdate !== "tool_call_update"
  ) {
    return [];
  }
  const meta = asRecord(record[META_KEY]);
  if (meta === null) {
    return [];
  }
  const tool = cleanText(meta.tool_name);
  if (tool === undefined || !VIBE_SPAWN_TOOLS.has(tool)) {
    return [];
  }
  if (meta.effect_kind !== "subagent") {
    return [];
  }
  const taskId = cleanText(record.toolCallId);
  if (taskId === undefined) {
    return [];
  }
  const childSessionId = cleanText(meta.child_session_id);
  const description = cleanText(meta.task);
  const nativeType = cleanText(meta.agent);
  if (record.status === "failed") {
    return [{ kind: "task_ended", taskId, status: "failed" }];
  }
  if (record.status === "cancelled") {
    return [{ kind: "task_ended", taskId, status: "stopped" }];
  }
  return [
    {
      kind: "task_started",
      taskId,
      taskType: "agent",
      toolCallId: taskId,
      background: true,
      ...(nativeType === undefined ? {} : { nativeType }),
      ...(description === undefined ? {} : { description }),
      ...(childSessionId === undefined ? {} : { childSessionId }),
    },
  ];
}

/* ---------------------------------------------------------------- runtime refusal fixtures */

export const ANTIGRAVITY_REFUSED_SESSION_OPTIONS: RefusedSessionOptions = {
  modelRequests:
    "This adapter has no verified capture of the root agent's provider request",
  fork: "No verified native Antigravity fork that opens a copy of a saved session under a new id, cut after a chosen turn",
  goals: "This runtime interface exposes no structured native goal controls",
  ephemeral:
    "This adapter has no verified switch to open an ephemeral session without native persistence",
  endTurnProcessesOnAbort:
    "No verified reading and ending one aborted Antigravity turn's processes while its session stays usable",
  userConfiguration:
    "antigravity has no verified separation of user configuration from its native login",
  additionalDirectories:
    "agy CLI 1.5.0 can select an additional workspace as the command cwd instead of preserving the primary cwd",
  outputSchema:
    "Antigravity ACP and launch configuration expose no final-output schema channel",
  name: "antigravity exposes no verified session name setting",
  serviceTier:
    "antigravity exposes no verified per-session service-tier setting and readback",
  effortFallback:
    "This adapter does not support effort fallback; an open requires the requested effort level",
  systemPrompt:
    "agy CLI ACP exposes no verified system prompt replacement channel",
  disallowedTools:
    "agy CLI ACP exposes no verified tool-denial channel; _meta.antigravity.disabledTools is ignored in 1.5.0",
  mcpServerCredentials:
    "antigravity stores a session's MCP servers, env and header values included, in plain text in its conversation database, where they outlive the session; it attaches no entry with env or headers",
  nativeMemoryDefault:
    "Antigravity has no verified settings layer below user configuration for native memory",
  sessionLogUpload:
    "This adapter has no verified switch to stop vendor session-log upload",
  maxTokens: "This adapter has no verified per-session output token limit",
  nativePermissions:
    "This adapter has no verified per-session switch to inherit native permission and sandbox settings",
  approvals:
    'agy acp 1.6.1 exposes no per-session override or ACP readback for settings.json toolPermission: "always-proceed" (Turbo)',
  userQuestions:
    "This adapter has no verified way for a host to answer the agent's questions",
};

export const VIBE_REFUSED_SESSION_OPTIONS: RefusedSessionOptions = {
  launchArgs:
    "vibe-acp takes no launch arguments: ACP mode is its only mode and --setup is the sign-in wizard",
  modelRequests:
    "This adapter has no verified capture of the root agent's provider request",
  fork: "Vibe forks only a session loaded in the same agent process",
  mcpServerCredentials:
    "Credentials in an MCP entry are not verified to stay out of Vibe's own logs and MCP descriptor cache",
  additionalDirectories:
    "Vibe 3.2.1 advertises no sessionCapabilities.additionalDirectories",
  appendSystemPrompt:
    "Vibe ACP exposes no verified system-prompt append channel",
  systemPrompt:
    "Vibe ACP exposes no verified system-prompt replacement channel (--system-prompt-file exists only in -p mode)",
  disallowedTools:
    "Vibe ACP exposes no verified per-session tool-denial channel",
  goals: "This runtime interface exposes no structured native goal controls",
  name: "Vibe's session/set_title extension is unverified",
  outputSchema: "Vibe ACP exposes no final-output schema channel",
  serviceTier:
    "Vibe exposes no verified per-session service-tier setting and readback",
  ephemeral:
    "This adapter has no verified switch to open an ephemeral session without native persistence",
  effortFallback: "This adapter does not support effort fallback",
  userConfiguration:
    "Vibe has no verified separation of user configuration from its native login and config.toml",
  nativeMemoryDefault:
    "Vibe exposes no verified below-user default layer for background auto-memory",
  sessionLogUpload:
    "This adapter has no verified switch to change Vibe's own session logging",
  maxTokens:
    "Vibe's max_tokens caps a whole run's cumulative output, not one request",
  nativePermissions: "Native permission policy cannot be inherited on Vibe ACP",
  userQuestions:
    "Vibe disables its interactive tools unless the ACP client declares elicitation.form",
  endTurnProcessesOnAbort:
    "Vibe runs each tool command in a process of its own",
  approvals:
    "This adapter has no verified non-bypass approval path for host control",
};
