/*
 * Zero-OAR structural wire contract types shared across `@yuki/remote-protocol`,
 * `@yuki/host`, and `@yuki/remote`.
 */
import type {
  AnswerQuestionRejectionCode,
  ContextUsage,
  CredentialProblem,
  FailureClass,
  GoalSetOptions,
  GoalStatus,
  InputImage,
  InputOrigin,
  LastAccount,
  McpServer,
  McpTransport,
  RefusedSessionOptions,
  SessionEnvOverlay,
  TokenTotals,
  ToolOutputPart,
  UserConfigurationCategory,
} from "@yuki/runtimes";

export type {
  CommandEntry,
  ContextBreakdown,
  ContextUsage,
  FailureClass,
  GoalSetOptions,
  InstallationSnapshot,
  ListModelsResult,
  McpServer,
  McpTransport,
  RefusedSessionOptions,
  TokenTotals,
  ToolOutputPart,
  UserQuestionAnswer,
} from "@yuki/runtimes";

export interface InstallationProbeOptions {
  readonly env?: SessionEnvOverlay | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RuntimeBrand {
  readonly name: string;
  readonly icon: string | null;
  readonly icons?: {
    readonly light?: string;
    readonly dark?: string;
  };
}

export type RuntimePlatform = "linux" | "darwin" | "win32";

export type PlacementRequest = "auto" | "shared" | "isolated";

export type SessionPlacement = "shared" | "isolated" | "in_process";

export type McpToolsListChanged = "full" | "additions" | "none";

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

export type TaskType = "shell" | "agent" | "tool" | "workflow" | "other";

export type TaskStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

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

export type AttributionTier = "none" | "opaque" | "attributed" | "nested";

export interface SessionCapabilities {
  readonly queue: {
    readonly durable: boolean;
  };
  readonly attribution: AttributionTier;
  readonly images: boolean;
  readonly nativeMemory?: "on" | "off";
}

export interface SessionResources {
  readonly scope?: "shared_process";
  readonly rss: number;
  readonly processes: number;
}

export interface LoginAccount {
  readonly credential?: "account" | "api_key";
  readonly metering?: "plan" | "usage";
  readonly email?: string;
  readonly accountId?: string;
  readonly plan?: string;
  readonly method?: string;
  readonly trainingOptIn?: boolean;
}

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

export interface InventoryScope {
  readonly kind: "workspace";
  readonly cwd: string;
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

export interface InputOptions {
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
  readonly origin?: InputOrigin;
}

export interface PromptOptions extends InputOptions {
  readonly carries?: readonly string[];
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

export interface SessionFork {
  readonly through?: string;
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

export interface ResumeOptionSemantics {
  readonly provided: "immediate" | "next_compaction";
  readonly omitted: "saved" | "default" | "saved_until_compaction";
}

export type ResumedSessionOptions = Readonly<
  Partial<Record<keyof SessionOptions, ResumeOptionSemantics>>
>;

export interface RecordEnvelope {
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly spanId?: string;
  readonly seq: number;
  readonly receivedAt: number;
}

export interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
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
  | {
      readonly requestId: string;
      readonly inputId?: string;
    }
  | {
      readonly requestId?: string;
      readonly inputId: string;
    };

export type ReasoningContent =
  | {
      readonly kind: "text";
      readonly text: string;
    }
  | {
      readonly kind: "redacted";
    }
  | {
      readonly kind: "empty";
    };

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

export interface TaskStartedBody {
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

export interface TaskUpdatedBody {
  readonly kind: "task_updated";
  readonly taskId: string;
  readonly status?: TaskStatus;
  readonly background?: boolean;
  readonly description?: string;
  readonly error?: string;
  readonly childAgentPath?: readonly string[];
}

export interface TaskEndedBody {
  readonly kind: "task_ended";
  readonly taskId: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly output?: string;
  readonly summary?: string;
  readonly outputFile?: string;
}

export type TaskEventBody = TaskStartedBody | TaskUpdatedBody | TaskEndedBody;

export type NativeWorkPrefixEvent = (TaskStartedBody | TaskUpdatedBody) &
  RecordEnvelope & {
    readonly elided?: true;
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

export interface RequestRecord extends RecordEnvelope {
  readonly kind: "request";
  readonly id: string;
  readonly direction: RequestDirection;
  readonly body: RequestBody;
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

export interface SessionRelease {
  readonly kind: "released";
  readonly reason: "abort_fallback" | "dispose";
  readonly nativeTurnMayContinue: true;
  readonly workStartedAfterCleanupMayContinue: true;
}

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

export interface ResponseRecord extends RecordEnvelope {
  readonly kind: "response";
  readonly requestId: string;
  readonly body: ResponseBody;
}

export type RawEvent = Frame | RequestRecord | ResponseRecord;

export type CompactionOutcomeKind =
  | "completed"
  | "aborted"
  | "rejected"
  | "failed"
  | "unconfirmed";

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
