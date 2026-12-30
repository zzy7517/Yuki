/*
 * Local Yuki runtime contract types & pure helpers decoupled from legacy OAR packages.
 *
 * Every type here is structurally identical to the wire/runtime contract shared across
 * `@yuki/runtimes`, `@yuki/host`, and `@yuki/remote` so callers never need to import
 * legacy runtime packages when no legacy runtime execution is involved.
 */

/** Canonical ISO-8601 UTC timestamp string, or `null` for an invalid Date. */
export function utcInstantFromDate(value: Date): string | null {
  return Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

/** Per-session environment overlay (`string` sets, `null` removes from child env). */
export type SessionEnvOverlay = Readonly<Record<string, string | null>>;

export type UserConfigurationCategory = "settings" | "mcp" | "instructions";

export type McpTransport = "stdio" | "http";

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

export type HostToolContent =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "image";
      readonly data: string;
      readonly mimeType: string;
    };

export type HostToolResult =
  | string
  | {
      readonly content: readonly HostToolContent[];
      readonly isError?: boolean;
    };

export interface HostTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: {
    readonly title?: string;
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  readonly handler: (
    input: Readonly<Record<string, unknown>>,
    context: { readonly signal: AbortSignal },
  ) => HostToolResult | Promise<HostToolResult>;
}

export interface InputImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface InputOrigin {
  readonly kind: "user" | "notification" | "automation";
  readonly source?: string;
}

export type UserQuestionAnswer =
  | {
      readonly kind: "answered";
      readonly answers: Readonly<
        Record<
          string,
          {
            readonly selected?: readonly string[];
            readonly text?: string;
          }
        >
      >;
    }
  | {
      readonly kind: "declined";
      readonly reason?: string;
    };

export type AnswerQuestionRejectionCode =
  | "unknown_request"
  | "already_resolved"
  | "unsupported"
  | "runtime_exited"
  | "disposed"
  | "error";

export type AnswerQuestionResponseRecord = ResponseRecord;

export type AnswerQuestionOutcome =
  | {
      readonly kind: "answered";
      readonly requestId: string;
      readonly seq: number;
      readonly response: ResponseRecord;
    }
  | {
      readonly kind: "rejected";
      readonly requestId: string;
      readonly code: AnswerQuestionRejectionCode;
      readonly reason: string;
    };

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

export interface ContextItem {
  readonly name: string;
  readonly tokens: number;
}

export interface ContextCategory {
  readonly name: string;
  readonly tokens: number;
  readonly kind: "used" | "deferred" | "reserved" | "free" | "unknown";
  readonly items?: readonly ContextItem[];
}

export interface ContextBreakdown {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly categories: readonly ContextCategory[];
}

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

export interface CommandEntry {
  readonly name: string;
  readonly description?: string;
  readonly source?: string;
  readonly argumentHint?: string;
  readonly aliases?: readonly string[];
}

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

export type ToolOutputPart =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "image";
      readonly mediaType: string;
      readonly data: string;
    }
  | {
      readonly type: "other";
      readonly value: unknown;
    };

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

export interface ModelOptionDetail {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
}

export interface ModelEntry {
  readonly id: string;
  readonly resolvedId?: string;
  readonly displayName?: string;
  readonly effortLevels?: readonly string[];
  readonly effortDetails?: readonly ModelOptionDetail[];
  readonly defaultEffort?: string;
  readonly effortUnavailableReason?: string;
  readonly serviceTiers?: readonly string[];
  readonly serviceTierDetails?: readonly ModelOptionDetail[];
  readonly defaultServiceTier?: string;
  readonly disabled?: { readonly reason: string };
  readonly default?: true;
  readonly provider?: {
    readonly id: string;
    readonly displayName?: string;
  };
}

export type ListModelsResult =
  | {
      readonly kind: "ok";
      readonly models: readonly ModelEntry[];
    }
  | {
      readonly kind: "unauthenticated";
      readonly detail?: string;
    }
  | {
      readonly kind: "unsupported";
      readonly reason: string;
      readonly code?: "version_unsupported";
      readonly installedVersion?: string;
      readonly requiredVersion?: string;
    };

export interface ExecutableInstallation {
  readonly kind: "available";
  readonly via: "executable";
  readonly command: string;
  readonly version?: string;
  readonly shadowed?: readonly string[];
}

export interface BundledInstallation {
  readonly kind: "available";
  readonly via: "bundled";
}

export type AvailableInstallation =
  | ExecutableInstallation
  | BundledInstallation;

export interface VersionUnsupportedInstallation {
  readonly kind: "unsupported";
  readonly code: "version_unsupported";
  readonly via: "executable";
  readonly command: string;
  readonly reason: string;
  readonly installedVersion?: string;
  readonly requiredVersion?: string;
}

export interface UnrecognizedExecutableInstallation {
  readonly kind: "unsupported";
  readonly code: "unrecognized_executable";
  readonly via: "executable";
  readonly command: string;
  readonly reason: string;
}

export interface ReadinessFailedInstallation {
  readonly kind: "unsupported";
  readonly code: "readiness_failed";
  readonly via: "executable";
  readonly command: string;
  readonly reason: string;
}

export type UnsupportedHostCode =
  | "unsupported_platform"
  | "unsupported_node_version"
  | "unsupported_host"
  | "dependency_missing";

export interface HostUnsupportedInstallation {
  readonly kind: "unsupported";
  readonly code: UnsupportedHostCode;
  readonly reason: string;
  readonly installedVersion?: string;
  readonly requiredVersion?: string;
}

export type UnsupportedInstallation =
  | VersionUnsupportedInstallation
  | UnrecognizedExecutableInstallation
  | ReadinessFailedInstallation
  | HostUnsupportedInstallation;

export type InstallationSnapshot =
  | AvailableInstallation
  | UnsupportedInstallation
  | { readonly kind: "not_found" };

export interface InstallationProbeOptions {
  readonly env?: SessionEnvOverlay;
  readonly timeoutMs?: number;
}

export type AccountUsageWindowScope =
  | { readonly kind: "account" }
  | { readonly kind: "model"; readonly name: string }
  | { readonly kind: "models"; readonly name: string };

export interface AccountUsageWindow {
  readonly label: string;
  readonly usedRatio: number;
  readonly resetsAt?: string;
  readonly id?: string;
  readonly durationMs?: number;
  readonly scope?: AccountUsageWindowScope;
}

export interface AccountLimitReset {
  readonly id: string;
  readonly status: "available" | "redeeming" | "redeemed" | "unknown";
  readonly grantedAt?: string;
  readonly expiresAt?: string;
  readonly title?: string;
  readonly description?: string;
}

export interface AccountLimitResets {
  readonly available: number;
  readonly resets?: readonly AccountLimitReset[];
}

export type AccountUsageUnsupportedReason =
  | "version_unsupported"
  | "capability_unavailable"
  | "unsupported_installation"
  | "unsupported_auth_mode"
  | "unsupported_auth_storage"
  | "auth_configuration_unavailable"
  | "endpoint_unavailable"
  | "quota_unavailable";

export type AccountUsageUnavailableReason = "access_token_expired";

export type AccountUsageReauthReason =
  | "not_authenticated"
  | "credentials_missing"
  | "scope_missing"
  | "credentials_rejected";

export interface LastAccount {
  readonly email?: string;
  readonly displayName?: string;
}

export type AccountUsageSnapshot =
  | {
      readonly kind: "unavailable";
      readonly reason: AccountUsageUnavailableReason;
      readonly lastAccount?: LastAccount;
    }
  | {
      readonly kind: "available";
      readonly plan?: string;
      readonly email?: string;
      readonly displayName?: string;
      readonly rateLimited: boolean;
      readonly windows: readonly AccountUsageWindow[];
      readonly credits?: {
        readonly available: boolean;
        readonly unlimited?: boolean;
        readonly balance?: string;
      };
      readonly limitResets?: AccountLimitResets;
    }
  | {
      readonly kind: "reauth_required";
      readonly lastAccount?: LastAccount;
      readonly reason?: AccountUsageReauthReason;
    }
  | {
      readonly kind: "unsupported";
      readonly reason?: AccountUsageUnsupportedReason;
      readonly installedVersion?: string;
      readonly requiredVersion?: string;
    };

export interface AccountUsageReadOptions {
  readonly env?: SessionEnvOverlay;
  readonly timeoutMs?: number;
  readonly limitResetDetails?: boolean;
}

export type AccountUsageReader = (
  installation: AvailableInstallation,
  options?: AccountUsageReadOptions,
) => Promise<AccountUsageSnapshot>;

export type ProviderLoginEvent =
  | {
      readonly kind: "auth_url";
      readonly url: string;
      readonly instructions?: string;
    }
  | {
      readonly kind: "device_code";
      readonly userCode: string;
      readonly verificationUri: string;
      readonly intervalSeconds?: number;
      readonly expiresInSeconds?: number;
    }
  | {
      readonly kind: "info";
      readonly message: string;
    };

export type ProviderLoginPrompt = {
  readonly signal?: AbortSignal;
} & (
  | {
      readonly kind: "text" | "secret" | "manual_code";
      readonly message: string;
      readonly placeholder?: string;
    }
  | {
      readonly kind: "select";
      readonly message: string;
      readonly options: readonly {
        readonly id: string;
        readonly label: string;
        readonly description?: string;
      }[];
    }
);

export interface ProviderLoginInteraction {
  readonly signal?: AbortSignal;
  onEvent(event: ProviderLoginEvent): void;
  prompt(prompt: ProviderLoginPrompt): Promise<string>;
}

/** Narrow structural subset of session options produced by Leader & bug-review helpers. */
export interface RuntimeSessionOptionsPatch {
  readonly env?: SessionEnvOverlay;
  readonly disallowedTools?: readonly string[];
  readonly launchArgs?: readonly string[];
  readonly userConfiguration?:
    | "include"
    | "exclude"
    | { readonly exclude: readonly UserConfigurationCategory[] };
}

/** Narrow structural subset of a runtime needed for account usage queries. */
export interface AccountUsageRuntime {
  readonly credentials?: { readonly usageDirectoryEnv?: string } | undefined;
  readonly installation?: (
    options?: InstallationProbeOptions,
  ) => Promise<InstallationSnapshot>;
  readonly accountUsage?: AccountUsageReader;
}

/** Narrow structural subset of a runtime needed for isolated profile logout cleanup. */
export interface ProfileLogoutRuntime {
  readonly installation?: (
    options?: InstallationProbeOptions,
  ) => Promise<InstallationSnapshot>;
  readonly logout?: (
    installation: AvailableInstallation,
    options?: {
      readonly env?: SessionEnvOverlay;
      readonly timeoutMs?: number;
    },
  ) => Promise<{ readonly kind: string }>;
}

export interface RuntimeDictation {
  readonly sources: (
    installation: AvailableInstallation,
    options: { readonly cwd: string },
  ) => Promise<
    | { readonly kind: "unsupported"; readonly reason: string }
    | {
        readonly kind: "ok";
        readonly sources: readonly {
          readonly id: string;
          readonly displayName: string;
          readonly location: "host-local" | "cloud" | "unknown";
          readonly state:
            | "ready"
            | "sign_in_required"
            | "needs_preparation"
            | "unavailable"
            | "unknown";
        }[];
        readonly maxAudioBytes: number;
        readonly maxDurationSeconds: number;
      }
  >;
  readonly transcribe: (
    installation: AvailableInstallation,
    options: {
      readonly cwd: string;
      readonly source: {
        readonly id: string;
        readonly location: "host-local" | "cloud" | "unknown";
      };
      readonly wav: Uint8Array;
    },
  ) => Promise<
    | { readonly kind: "unsupported"; readonly reason: string }
    | {
        readonly kind: "unavailable";
        readonly code:
          | "source_changed"
          | "not_ready"
          | "invalid_audio"
          | "transcription_failed";
      }
    | { readonly kind: "ok"; readonly text: string }
  >;
}

/** Narrow structural subset of a runtime needed for dictation. */
export interface DictationRuntime {
  readonly installation?: (
    options?: InstallationProbeOptions,
  ) => Promise<InstallationSnapshot>;
  readonly dictation?: RuntimeDictation;
}

/** Narrow structural subset of an open session needed for Codex native usage scanning. */
export interface NativeUsageSession {
  readonly id: string;
  readonly graph?: () => {
    readonly edges: readonly {
      readonly parent: string;
      readonly child: string;
    }[];
  };
  readonly nativeSessionFile?: () => Promise<string | null>;
}

/** Error thrown when a runtime refuses an unsupported session option at open. */
export class UnsupportedOptionError extends Error {
  override readonly name: string = "UnsupportedOptionError";
  readonly option: string;

  constructor(option: string, message: string) {
    super(message);
    this.option = option;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) {
      return false;
    }
    if (
      Object.prototype.isPrototypeOf.call(
        UnsupportedOptionError.prototype,
        value,
      )
    ) {
      return true;
    }
    if (value.name !== "UnsupportedOptionError") {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, "option");
    return typeof descriptor?.value === "string";
  }
}

export interface RecordEnvelope {
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly spanId?: string;
  readonly seq: number;
  readonly receivedAt: number;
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

export interface Cursor {
  readonly sessionId: string;
  readonly afterSeq: number;
}

export type TaskType = "shell" | "agent" | "tool" | "workflow" | "other";

export type TaskStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

export interface TaskStartedEventBody {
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

export interface TaskUpdatedEventBody {
  readonly kind: "task_updated";
  readonly taskId: string;
  readonly status?: TaskStatus;
  readonly background?: boolean;
  readonly description?: string;
  readonly error?: string;
  readonly childAgentPath?: readonly string[];
}

export interface TaskEndedEventBody {
  readonly kind: "task_ended";
  readonly taskId: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly output?: string;
  readonly summary?: string;
  readonly outputFile?: string;
}

export type TaskEventBody =
  | TaskStartedEventBody
  | TaskUpdatedEventBody
  | TaskEndedEventBody;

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
  | {
      readonly kind: "completed";
      readonly structuredOutput?: unknown;
    }
  | {
      readonly kind: "aborted";
    }
  | FailedTurn;

export type ReasoningContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "redacted" }
  | { readonly kind: "empty" };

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

export interface ToolCallProgress {
  readonly kind: "tool_call_progress";
  readonly callId: string;
  readonly output?: string;
  readonly outputDelta?: string;
}

export interface GoalSnapshot {
  readonly objective: string;
  readonly status: GoalStatus;
  readonly tokenBudget?: number | null;
  readonly tokensUsed?: number;
  readonly timeUsedSeconds?: number;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export interface UserMessage {
  readonly kind: "user_message";
  readonly input: string;
  readonly inputId?: string;
  readonly nativeMessageId?: string;
  readonly turnId?: string;
  readonly evidence: "acknowledged" | "turn_item" | "conversation";
}

export type InputReference =
  | { readonly requestId: string; readonly inputId?: string }
  | { readonly requestId?: string; readonly inputId: string };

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

export type PlacementRequest = "auto" | "shared" | "isolated";

export type SessionPlacement = "shared" | "isolated" | "in_process";

export interface SessionOpenContext {
  readonly requested: PlacementRequest;
  readonly openStartedAt?: number;
  readonly placement: SessionPlacement;
}

export interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
}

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
  | UserMessage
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
    } & InputReference)
  | ({
      readonly kind: "input_dropped";
      readonly reason: "runtime_refused";
      readonly failure?: FailureClass;
      readonly message?: string;
    } & InputReference)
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
  | ToolCallProgress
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

export type SessionEvent = EventBody &
  RecordEnvelope & {
    readonly elided?: true;
  };

export type RequestDirection = "toRuntime" | "toApp";

export type RequestBody =
  | {
      readonly kind: "open";
      readonly placement: PlacementRequest;
    }
  | {
      readonly kind: "goal_set";
      readonly options: GoalSetOptions;
    }
  | {
      readonly kind: "goal_read";
    }
  | {
      readonly kind: "goal_clear";
    }
  | {
      readonly kind: "compact";
      readonly settledBy?: "native_response";
    }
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
  | {
      readonly kind: "withdraw";
      readonly inputId: string;
    }
  | {
      readonly kind: "stop_task";
      readonly taskId: string;
    }
  | {
      readonly kind: "configure";
      readonly configuration: SessionConfiguration;
    }
  | {
      readonly kind: "abort";
    }
  | {
      readonly kind: "dispose";
    }
  | {
      readonly kind: "native";
      readonly type: string;
      readonly native: unknown;
    };

export type ResponseBody =
  | {
      readonly kind: "opened";
      readonly placement: SessionPlacement;
    }
  | {
      readonly kind: "cleanup";
      readonly result: SessionCleanup;
    }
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
  | {
      readonly kind: "answered";
      readonly native: unknown;
    }
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly reason?: string;
    };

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

export interface RequestRecord extends RecordEnvelope {
  readonly kind: "request";
  readonly id: string;
  readonly direction: RequestDirection;
  readonly body: RequestBody;
}

export interface ResponseRecord extends RecordEnvelope {
  readonly kind: "response";
  readonly requestId: string;
  readonly body: ResponseBody;
}

export type RawEvent = Frame | RequestRecord | ResponseRecord;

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

export interface QueryResult<T> {
  readonly value: T;
  readonly seq: number;
}

export interface InputOptions {
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
  readonly origin?: InputOrigin;
}

export interface PromptOptions extends InputOptions {
  readonly carries?: readonly string[];
}

export type AttributionTier = "none" | "opaque" | "attributed" | "nested";

export interface SessionCapabilities {
  readonly queue: {
    readonly durable: boolean;
  };
  readonly attribution: AttributionTier;
  readonly images: boolean;
  readonly nativeMemory?: "on" | "off";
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

export interface PendingPrompt {
  readonly inputId: string;
  readonly sinceSeq: number;
  readonly requestId?: string;
  readonly stop?: {
    readonly pendingAbortIds: readonly string[];
    readonly abortedOnExit: boolean;
  };
}

export type AgentStatus = (
  | {
      readonly kind: "idle";
      readonly lastTurnOutcome?: TurnOutcome;
      readonly released?: true;
      readonly activity?: {
        readonly since: number;
        readonly lastEventAt: number;
      };
    }
  | {
      readonly kind: "running";
      readonly sinceSeq: number;
      readonly requestId?: string;
      readonly inputId?: string;
      readonly stop?: {
        readonly pendingAbortIds: readonly string[];
        readonly abortedOnExit: boolean;
      };
      readonly compaction?: {
        readonly requestId: string;
        readonly started?: true;
      };
      readonly phase: RunningPhase;
      readonly lastEventAt: number;
    }
) & {
  readonly pendingPrompt?: PendingPrompt;
};

export interface SessionUsage {
  readonly total: TokenTotals | null;
  readonly byAgent?: readonly {
    readonly agentPath: readonly string[];
    readonly tokens: TokenTotals;
  }[];
  readonly unattributed?: TokenTotals;
  readonly withChildren?: TokenTotals;
}

export type SteerOrQueueResult =
  | {
      readonly landed: "steered";
      readonly result: ControlOutcome;
    }
  | {
      readonly landed: "queued";
      readonly result: ControlOutcome;
    }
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

export interface EventsOptions {
  readonly cursor?: Cursor;
  readonly coalesceText?: boolean | { readonly maxHoldMs: number };
}

export type RawEventObserver = (record: RawEvent) => void;
export type EventObserver = (event: SessionEvent) => void;
export type Unsubscribe = () => void;

export interface SessionFork {
  readonly through?: string;
}

export interface SessionOptions {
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
  readonly env?: SessionEnvOverlay;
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

export interface CompactionOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface CompactionEvidence {
  readonly request: RequestRecord;
  readonly response?: ResponseRecord;
}

export type CompactionOutcome = CompactionEvidence &
  (
    | {
        readonly kind: "completed";
        readonly frame: Frame;
      }
    | {
        readonly kind: "aborted";
        readonly frame: Frame;
      }
    | {
        readonly kind: "rejected";
        readonly response: ResponseRecord;
        readonly code: RejectionCode;
        readonly reason: string;
      }
    | {
        readonly kind: "failed";
        readonly code: "native_failed" | "not_compacted" | "command_changed";
        readonly reason: string;
        readonly frame?: Frame;
      }
    | {
        readonly kind: "unconfirmed";
        readonly code:
          | "timeout"
          | "signal"
          | "disposed"
          | "runtime_exited"
          | "session_released"
          | "observation_failed";
        readonly reason: string;
      }
  );

export interface AdapterGoalControl {
  set(options: GoalSetOptions): Promise<ControlResult>;
  read(): Promise<ControlResult>;
  clear(): Promise<ControlResult>;
}

export interface GoalControl extends AdapterGoalControl {
  set(options: GoalSetOptions): Promise<ControlOutcome>;
  read(): Promise<ControlOutcome>;
  clear(): Promise<ControlOutcome>;
}

export interface ApprovalAction {
  readonly title?: string;
  readonly kind?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
}

export interface ApprovalOption {
  readonly optionId: string;
  readonly label?: string;
  readonly kind: string;
}

export interface ApprovalPrompt {
  readonly action: ApprovalAction;
  readonly options: readonly ApprovalOption[];
}

export type ApprovalDecision =
  | { readonly kind: "allow_once" }
  | { readonly kind: "reject"; readonly reason?: string }
  | { readonly kind: "cancel" }
  | { readonly kind: "option"; readonly optionId: string };

export type AnswerApprovalRejectionCode =
  | "unknown_request"
  | "already_resolved"
  | "unsupported"
  | "runtime_exited"
  | "disposed"
  | "error";

export type AnswerApprovalOutcome =
  | {
      readonly kind: "answered";
      readonly requestId: string;
      readonly seq: number;
      readonly response: ResponseRecord;
    }
  | {
      readonly kind: "rejected";
      readonly requestId: string;
      readonly code: AnswerApprovalRejectionCode;
      readonly reason: string;
    };

export interface ApprovalControl {
  answerApproval?(
    requestId: string,
    decision: ApprovalDecision,
  ): Promise<AnswerApprovalOutcome>;
}

export interface UserQuestionItem {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options?: readonly {
    readonly label: string;
    readonly description?: string;
  }[];
  readonly multiSelect: boolean;
  readonly allowOther: boolean;
  readonly secret: boolean;
}

export interface UserQuestionPrompt {
  readonly questions: readonly UserQuestionItem[];
}

export interface UserQuestionControl {
  answerQuestion?(
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome>;
}

export interface SessionResources {
  readonly scope?: "shared_process";
  readonly rss: number;
  readonly processes: number;
}

export interface AdapterSession extends UserQuestionControl, ApprovalControl {
  readonly goal?: AdapterGoalControl;
  compact?(options?: CompactionOptions): Promise<CompactionOutcome>;
  readonly id: string;
  readonly capabilities: SessionCapabilities;
  prompt(input: string, options?: PromptOptions): Promise<ControlResult>;
  steer?(input: string, options?: InputOptions): Promise<ControlResult>;
  queue(input: string, options?: InputOptions): Promise<ControlResult>;
  withdraw?(inputId: string): Promise<ControlResult>;
  stopTask?(taskId: string): Promise<ControlResult>;
  configure?(configuration: SessionConfiguration): Promise<ControlResult>;
  abort(): Promise<ControlResult>;
  rawEvents(observer: RawEventObserver, cursor?: Cursor): Unsubscribe;
  records(): readonly RawEvent[];
  graph(): SessionGraph;
  nativeSessionFile?(): Promise<string | null>;
  resources?(): Promise<SessionResources | null>;
  lastModelRequest?(): Promise<null>;
  contextBreakdown?(): Promise<ContextBreakdown | null>;
  dispose(): Promise<void>;
}

export interface LocalSession extends AdapterSession {
  readonly placement: SessionPlacement | null;
  readonly goal?: GoalControl;
  prompt(input: string, options?: PromptOptions): Promise<ControlOutcome>;
  steer?(input: string, options?: InputOptions): Promise<ControlOutcome>;
  queue(input: string, options?: InputOptions): Promise<ControlOutcome>;
  withdraw?(inputId: string): Promise<ControlOutcome>;
  stopTask?(taskId: string): Promise<ControlOutcome>;
  configure?(configuration: SessionConfiguration): Promise<ControlOutcome>;
  abort(): Promise<ControlOutcome>;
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

export interface InventoryScope {
  readonly kind: "workspace";
  readonly cwd: string;
}

export interface InventoryOptions {
  readonly env?: SessionEnvOverlay | undefined;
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

export type InventoryReader<T> = (
  installation: AvailableInstallation,
  options?: InventoryOptions,
) => Promise<InventoryResult<T>>;

export interface RuntimeInventories {
  readonly skills: InventoryReader<SkillEntry>;
  readonly commands: InventoryReader<CommandEntry>;
  readonly mcpServers: InventoryReader<McpServerEntry>;
  readonly tools: InventoryReader<ToolEntry>;
}

export type ManualCompaction =
  | {
      readonly kind: "supported";
      readonly activeTurn: "reject" | "queue";
    }
  | {
      readonly kind: "unsupported";
      readonly reason: string;
    };

export interface CompactionEvents {
  readonly started: boolean;
  readonly ended: boolean;
}

export interface ContextUsageCapability {
  readonly tokens: boolean;
  readonly contextWindow: boolean;
}

export interface SessionCapabilityDeclaration {
  readonly sideQuestion?: boolean;
  readonly steer?: boolean;
  readonly images?: boolean;
  readonly refusedSessionOptions?: RefusedSessionOptions;
  readonly manualCompaction?: ManualCompaction;
  readonly compactionEvents?: CompactionEvents;
  readonly contextUsage?: ContextUsageCapability;
  readonly mcpTransports?: readonly McpTransport[];
  readonly mcpStartup?: {
    readonly kind: "per_server";
    readonly firstModelRequest: "may_start_pending";
  };
  readonly taskEventTypes?: readonly TaskType[];
  readonly subagentResults?: {
    readonly foreground?: "parent_tool_result";
    readonly background?: "child_text" | "task_output";
  };
  readonly stopTask?: boolean;
  readonly fileChanges?: boolean;
  readonly nativeSessionFile?: boolean;
}

export type RuntimePlatform = "linux" | "darwin" | "win32";

export interface ResumeOptionSemantics {
  readonly provided: "immediate" | "next_compaction";
  readonly omitted: "saved" | "default" | "saved_until_compaction";
}

export type ResumedSessionOptions = Readonly<
  Partial<Record<keyof SessionOptions, ResumeOptionSemantics>>
>;

export type McpToolsListChanged = "full" | "additions" | "none";

export interface ListModelsOptions {
  readonly env?: SessionEnvOverlay;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export type ModelLister = (
  installation: AvailableInstallation,
  options?: ListModelsOptions,
) => Promise<ListModelsResult>;

export type CredentialField =
  | "apiKey"
  | "authToken"
  | "baseUrl"
  | "headers"
  | "region"
  | "project"
  | "profile"
  | "model"
  | "provider"
  | "credentialSource"
  | "accountScope";

export interface CredentialInterpolation {
  readonly syntax: string;
  readonly target: "env" | "shell";
}

export interface CredentialVariable {
  readonly name: string;
  readonly purpose:
    | "api_key"
    | "token"
    | "base_url"
    | "provider_selector"
    | "region"
    | "account_scope"
    | "model_route"
    | "credential_source"
    | "headers";
  readonly secret: boolean;
  readonly provider?: string;
  readonly field?: CredentialField;
}

export interface CredentialStore {
  readonly kind: "file" | "dir" | "keychain";
  readonly directoryEnv?: string;
  readonly fallbackDirectoryEnvs?: readonly string[];
  readonly defaultDirectory?: string;
  readonly path?: string;
  readonly service?: string;
  readonly relativeTo?: "cwd";
  readonly overridesEnv?: boolean;
}

export interface RuntimeCredentials {
  readonly scope?: "single_account" | "per_provider";
  readonly management?: "native" | "external";
  readonly signInPaste?: "none" | "code" | "code_or_url";
  readonly usageDirectoryEnv?: string;
  readonly interpolation?: readonly CredentialInterpolation[];
  readonly env?: readonly CredentialVariable[];
  readonly stores?: readonly CredentialStore[];
}

export interface LoginAccount {
  readonly credential?: "account" | "api_key";
  readonly metering?: "plan" | "usage";
  readonly email?: string;
  readonly accountId?: string;
  readonly plan?: string;
  readonly method?: string;
  readonly expiresAt?: string;
  readonly trainingOptIn?: boolean;
}

export type LoginFailureReason =
  | "timed_out"
  | "rejected"
  | "not_logged_in"
  | "interaction_failed"
  | "process_failed";

export type LoginUnsupportedReason =
  | "browser_suppression_unavailable"
  | "unsupported_installation"
  | "version_unsupported";

export type LoginResult =
  | { readonly kind: "logged_in"; readonly account?: LoginAccount }
  | {
      readonly kind: "failed";
      readonly reason: LoginFailureReason;
      readonly detail?: string;
    }
  | { readonly kind: "cancelled" }
  | {
      readonly kind: "unsupported";
      readonly reason: LoginUnsupportedReason;
      readonly detail?: string;
    };

export interface LoginOptions {
  readonly env?: SessionEnvOverlay;
  readonly openBrowser?: boolean;
  readonly timeoutMs?: number;
}

export type RuntimeLogin = (
  installation: AvailableInstallation,
  interaction: ProviderLoginInteraction,
  options?: LoginOptions,
) => Promise<LoginResult>;

export type LogoutFailureReason =
  | "timed_out"
  | "rejected"
  | "process_failed"
  | "still_logged_in";

export type LogoutResult =
  | { readonly kind: "logged_out" }
  | {
      readonly kind: "failed";
      readonly reason: LogoutFailureReason;
      readonly detail?: string;
    }
  | {
      readonly kind: "unsupported";
      readonly reason: LoginUnsupportedReason;
      readonly detail?: string;
    };

export interface LogoutOptions {
  readonly env?: SessionEnvOverlay;
  readonly timeoutMs?: number;
}

export type RuntimeLogout = (
  installation: AvailableInstallation,
  options?: LogoutOptions,
) => Promise<LogoutResult>;

export type AuthStatus =
  | {
      readonly kind: "logged_in";
      readonly account?: LoginAccount;
      readonly source: string;
    }
  | {
      readonly kind: "logged_out";
      readonly source: string;
      readonly detail?: string;
      readonly lastAccount?: LastAccount;
    }
  | {
      readonly kind: "unknown";
      readonly code?: "version_unsupported";
      readonly installedVersion?: string;
      readonly requiredVersion?: string;
      readonly detail?: string;
      readonly source?: string;
      readonly configured?: readonly string[];
    };

export interface AuthStatusOptions {
  readonly env?: SessionEnvOverlay;
  readonly timeoutMs?: number;
}

export type AuthStatusReader = ((
  installation: AvailableInstallation,
  options?: AuthStatusOptions,
) => Promise<AuthStatus>) & {
  readonly localOnly?: true;
};

export type InstallUnsupportedReason =
  | "platform"
  | "requires_privileges"
  | "requires_gui"
  | "missing_tool"
  | "location_unknown"
  | "configuration"
  | "bundled"
  | "line_required"
  | "unknown_line";

export interface InstallStep {
  readonly stage?: string;
  readonly label?: string;
  readonly reason?: string;
  readonly command: readonly string[];
  readonly display: string;
}

export interface InstallUnsupported {
  readonly kind: "unsupported";
  readonly reason: InstallUnsupportedReason;
  readonly detail?: string;
  readonly steps?: readonly InstallStep[];
  readonly source?: string;
}

export interface InstallLine {
  readonly line: string;
  readonly description: string;
}

export type KnownInstallFailureReason =
  | "download_failed"
  | "non_script_response"
  | "checksum_mismatch"
  | "timed_out"
  | "installer_failed"
  | "not_found_after_install"
  | "unusable_after_install";

export type InstallFailureReason =
  | KnownInstallFailureReason
  | (string & Record<never, never>);

export type InstallProgressUnit = "bytes" | "packages" | "percent";
export type InstallProgressPhase =
  | "started"
  | "progress"
  | "completed"
  | "failed";

export interface InstallProgress {
  readonly stageIndex: number;
  readonly totalStages: number;
  readonly step: InstallStep;
  readonly phase: InstallProgressPhase;
  readonly completed?: number;
  readonly total?: number;
  readonly unit?: InstallProgressUnit;
  readonly message?: string;
}

export type InstallPlan =
  | {
      readonly kind: "plan";
      readonly steps: readonly InstallStep[];
      readonly source: string;
      readonly network: true;
      readonly privileges: false;
    }
  | InstallUnsupported;

export type InstallResult =
  | {
      readonly kind: "installed";
      readonly installation: AvailableInstallation;
      readonly line?: string;
      readonly output: string;
    }
  | {
      readonly kind: "already_installed";
      readonly installation: AvailableInstallation;
      readonly line?: string;
    }
  | {
      readonly kind: "failed";
      readonly reason?: InstallFailureReason;
      readonly exitCode: number | null;
      readonly output: string;
      readonly probeCode?: UnsupportedInstallation["code"];
    }
  | InstallUnsupported;

export interface InstallOptions {
  readonly timeoutMs?: number;
  readonly line?: string;
  readonly onProgress?: (progress: InstallProgress) => unknown;
}

export type InstallPlanner = (options?: InstallOptions) => Promise<InstallPlan>;
export type Installer = (options?: InstallOptions) => Promise<InstallResult>;

export type UpdateCheckUnavailableReason =
  | "unsupported_installation"
  | "package_manager"
  | "unmanaged_installation"
  | "updates_disabled"
  | "lookup_failed"
  | "version_unreadable";

export type UpdateCheck =
  | {
      readonly kind: "ok";
      readonly installed: string;
      readonly latest: string;
      readonly updateAvailable: boolean;
      readonly channel?: string;
      readonly source: string;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: UpdateCheckUnavailableReason;
      readonly detail?: string;
      readonly source?: string;
      readonly installed?: string;
      readonly latest?: string;
    };

export interface UpdateCheckOptions {
  readonly timeoutMs?: number;
}

export type UpdateChecker = (
  installation: AvailableInstallation | VersionUnsupportedInstallation,
  options?: UpdateCheckOptions,
) => Promise<UpdateCheck>;

export type UpgradeResult =
  | {
      readonly kind: "upgraded";
      readonly from: string;
      readonly to: string;
      readonly output: string;
    }
  | {
      readonly kind: "current";
      readonly version: string;
      readonly check: UpdateCheck;
    }
  | {
      readonly kind: "unchanged";
      readonly version: string;
      readonly output: string;
    }
  | {
      readonly kind: "failed";
      readonly exitCode: number | null;
      readonly output: string;
      readonly reason?: "timed_out" | "permission_denied" | "unknown";
    }
  | {
      readonly kind: "unsupported";
      readonly reason: "unsupported_installation" | "requires_terminal";
      readonly detail?: string;
    };

export interface UpgradeOptions {
  readonly timeoutMs?: number;
}

export type Upgrader = (
  installation: AvailableInstallation | VersionUnsupportedInstallation,
  options?: UpgradeOptions,
) => Promise<UpgradeResult>;

export type ProviderLoginMethod = "oauth" | "api_key";

export interface ProviderAuthStatus {
  readonly providerId: string;
  readonly configured: boolean;
  readonly method?: ProviderLoginMethod;
  readonly label?: string;
  readonly subscription?: boolean;
}

export interface ProviderAuthReadOptions {
  readonly env?: SessionEnvOverlay;
  readonly resolve: boolean;
  readonly timeoutMs?: number;
}

export type ProviderAuthReader = (
  installation: AvailableInstallation,
  options: ProviderAuthReadOptions,
) => Promise<readonly ProviderAuthStatus[]>;

export interface RuntimeBrand {
  readonly name: string;
  readonly icon: string | null;
}

export type StartLocalSession = (
  installation: AvailableInstallation,
  options: SessionOptions,
  context?: SessionOpenContext,
) => Promise<LocalSession>;

export interface LocalRuntime extends RuntimeInventories {
  readonly execution: "process" | "in_process" | null;
  readonly placement: PlacementRequest;
  withPlacement(placement: PlacementRequest): LocalRuntime;
  readonly id: string;
  readonly minVersion?: string;
  readonly brand: RuntimeBrand;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
  readonly credentials?: RuntimeCredentials;
  readonly session: StartLocalSession;
  readonly refusedSessionOptions?: RefusedSessionOptions;
  readonly resumedSessionOptions?: ResumedSessionOptions;
  readonly manualCompaction?: ManualCompaction;
  readonly mcpToolsListChanged?: McpToolsListChanged;
  readonly sessionCapabilities?: (
    installation: AvailableInstallation,
  ) => SessionCapabilityDeclaration;
  readonly installation?: (
    options?: InstallationProbeOptions,
  ) => Promise<InstallationSnapshot>;
  readonly installPlan?: InstallPlanner;
  readonly install?: Installer;
  readonly installLines?: readonly InstallLine[];
  readonly accountUsage?: AccountUsageReader;
  readonly listModels?: ModelLister;
  readonly dictation?: RuntimeDictation;
  readonly checkUpdate?: UpdateChecker;
  readonly upgrade?: Upgrader;
  readonly login?: RuntimeLogin;
  readonly logout?: RuntimeLogout;
  readonly authStatus?: AuthStatusReader;
  readonly providers?: ProviderAuthReader;
}

/** Narrow structural subset of a session needed by `runScheduledPrompt`. */
export interface ScheduledPromptSession {
  readonly id: string;
  prompt(input: string): Promise<
    | { readonly kind: "accepted" }
    | {
        readonly kind: "rejected";
        readonly code: string;
        readonly reason: string;
      }
  >;
  abort(): Promise<unknown>;
  dispose(): Promise<unknown>;
  events(observer: (event: SessionEvent) => void): () => void;
}

/** Narrow structural subset of a runtime needed by `runScheduledPrompt`. */
export interface ScheduledPromptRuntime {
  readonly installation?: (
    options?: InstallationProbeOptions,
  ) => Promise<InstallationSnapshot>;
  readonly session: (
    installation: AvailableInstallation,
    options: SessionOptions,
  ) => Promise<ScheduledPromptSession>;
}

/** Narrow structural subset of a runtime needed by `RuntimeAdmin`. */
export interface RuntimeAdminRuntime extends AccountUsageRuntime {
  readonly id: string;
  readonly installLines?: readonly {
    readonly line: string;
    readonly description: string;
  }[];
  readonly installPlan?: (options: { readonly line?: string }) => Promise<
    | {
        readonly kind: "plan";
        readonly source: string;
        readonly steps: readonly { readonly display: string }[];
      }
    | {
        readonly kind: "unsupported";
        readonly reason: string;
      }
  >;
  readonly install?: (options: {
    readonly line?: string;
    readonly timeoutMs: number;
  }) => Promise<
    | { readonly kind: "installed" }
    | { readonly kind: "already_installed" }
    | { readonly kind: "failed"; readonly reason?: string }
    | { readonly kind: "unsupported"; readonly reason: string }
  >;
  readonly checkUpdate?: (
    installation: AvailableInstallation | VersionUnsupportedInstallation,
  ) => Promise<
    | {
        readonly kind: "ok";
        readonly installed: string;
        readonly latest: string;
        readonly updateAvailable: boolean;
      }
    | { readonly kind: "unavailable"; readonly reason: string }
  >;
  readonly upgrade?: (
    installation: AvailableInstallation | VersionUnsupportedInstallation,
    options: { readonly timeoutMs: number },
  ) => Promise<{
    readonly kind: string;
    readonly reason?: string;
  }>;
  readonly authStatus?: (
    installation: AvailableInstallation,
    options: { readonly timeoutMs: number; readonly env?: SessionEnvOverlay },
  ) => Promise<
    | {
        readonly kind: "logged_in";
        readonly account?: {
          readonly email?: string;
          readonly plan?: string;
          readonly method?: string;
        };
      }
    | { readonly kind: "logged_out" }
    | { readonly kind: "unknown" }
  >;
  readonly login?: (
    installation: AvailableInstallation,
    interaction: ProviderLoginInteraction,
    options: {
      readonly openBrowser: boolean;
      readonly timeoutMs: number;
      readonly env?: SessionEnvOverlay;
    },
  ) => Promise<
    | { readonly kind: "logged_in" }
    | { readonly kind: "cancelled" }
    | { readonly kind: "failed"; readonly reason: string }
    | { readonly kind: "unsupported"; readonly reason: string }
  >;
  readonly logout?: (
    installation: AvailableInstallation,
    options: { readonly timeoutMs: number; readonly env?: SessionEnvOverlay },
  ) => Promise<
    | { readonly kind: "logged_out" }
    | { readonly kind: "failed"; readonly reason: string }
    | { readonly kind: "unsupported"; readonly reason: string }
  >;
  readonly providers?: (
    installation: AvailableInstallation,
    options: { readonly resolve: boolean; readonly timeoutMs: number },
  ) => Promise<
    readonly {
      readonly providerId: string;
      readonly configured: boolean;
      readonly label?: string;
    }[]
  >;
}
