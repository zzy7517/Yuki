/*
 * Local Yuki runtime contract types & pure helpers decoupled from `@botiverse/oar`.
 *
 * Every type here is structurally identical to the wire/runtime contract shared across
 * `@yuki/runtimes`, `@yuki/host`, and `@yuki/remote` so callers never need to import
 * `@botiverse/oar` when no OAR runtime execution is involved.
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

export interface AnswerQuestionResponseRecord {
  readonly kind: "response";
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly spanId?: string;
  readonly seq: number;
  readonly receivedAt: number;
  readonly requestId: string;
  readonly body: unknown;
}

export type AnswerQuestionOutcome =
  | {
      readonly kind: "answered";
      readonly requestId: string;
      readonly seq: number;
      readonly response: AnswerQuestionResponseRecord;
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

/** Narrow structural subset of a runtime needed for dictation. */
export interface DictationRuntime {
  readonly installation?: (
    options?: InstallationProbeOptions,
  ) => Promise<InstallationSnapshot>;
  readonly dictation?: {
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
  };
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
