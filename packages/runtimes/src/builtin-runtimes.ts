/*
 * Declarative built-in runtime descriptors for Yuki's zero-OAR registry.
 *
 * Every built-in non-Cursor runtime declares its display metadata, capability
 * matrix, refused session options, and local executable probe here. Live
 * execution of these runtimes runs through Blood ACP or an external adapter;
 * invoking legacy in-process JS `session()` fails closed with
 * `ExternalRuntimeSessionError`.
 */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type {
  AccountUsageReader,
  InstallationProbeOptions,
  InstallationSnapshot,
  LocalRuntime,
  ManualCompaction,
  McpToolsListChanged,
  RefusedSessionOptions,
  ResumedSessionOptions,
  RuntimeCredentials,
  RuntimePlatform,
  SessionCapabilityDeclaration,
  SessionEnvOverlay,
} from "./contracts";
import { defineRuntime } from "./local-kernel";

/**
 * Thrown when a caller invokes legacy in-process JS `session()` directly on a
 * built-in runtime that executes via Blood ACP or an external adapter.
 */
export class ExternalRuntimeSessionError extends Error {
  override readonly name = "ExternalRuntimeSessionError";
  readonly code = "external_runtime_required" as const;
  readonly runtimeId: string;

  constructor(runtimeId: string) {
    super(
      `Runtime "${runtimeId}" runs via Blood ACP or an external adapter; direct legacy JS session() execution is not supported.`,
    );
    this.runtimeId = runtimeId;
  }
}

interface BuiltinSpec {
  readonly id: string;
  readonly name: string;
  readonly commands?: readonly string[];
  readonly minVersion?: string;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
  readonly mcpToolsListChanged?: McpToolsListChanged;
  readonly resumedSessionOptions?: ResumedSessionOptions;
  readonly refusedSessionOptions?: RefusedSessionOptions;
  readonly manualCompaction?: ManualCompaction;
  readonly credentials?: RuntimeCredentials;
  readonly capabilities?: SessionCapabilityDeclaration;
}

const ALL_PLATFORMS: readonly RuntimePlatform[] = ["linux", "darwin", "win32"];
const UNIX_PLATFORMS: readonly RuntimePlatform[] = ["linux", "darwin"];

const BUILTIN_SPECS: readonly BuiltinSpec[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    commands: ["agy"],
    minVersion: "1.5.0",
    verifiedPlatforms: ALL_PLATFORMS,
    mcpToolsListChanged: "none",
    refusedSessionOptions: {
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "Antigravity has no verified native fork into a new session id",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "Antigravity has no verified per-turn process cleanup while the session stays usable",
      userConfiguration:
        "antigravity has no verified separation of user configuration from its native login",
      additionalDirectories:
        "agy CLI can select an additional workspace as the command cwd instead of preserving the primary cwd",
      outputSchema:
        "Antigravity ACP and launch configuration expose no final-output schema channel",
      name: "antigravity exposes no verified session name setting",
      serviceTier:
        "antigravity exposes no verified per-session service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      systemPrompt:
        "agy CLI ACP exposes no verified system prompt replacement channel",
      disallowedTools: "agy CLI ACP exposes no verified tool-denial channel",
      mcpServerCredentials:
        "antigravity stores a session's MCP servers, env and header values included, in plain text in its conversation database",
      nativeMemoryDefault:
        "Antigravity has no verified settings layer below user configuration for native memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      approvals:
        "agy acp exposes no per-session override or readback for always-proceed tool permissions",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: {
      kind: "unsupported",
      reason:
        "The CLI advertises /compact, but no structured completion and attribution contract has been verified.",
    },
    capabilities: {
      steer: true,
      stopTask: false,
      taskEventTypes: ["agent"],
      mcpTransports: ["stdio", "http"],
      contextUsage: { tokens: true, contextWindow: true },
    },
  },
  {
    id: "bottega",
    name: "Bottega",
    commands: ["bottega"],
    minVersion: "0.3.0",
    verifiedPlatforms: ["linux"],
    resumedSessionOptions: {
      appendSystemPrompt: { provided: "immediate", omitted: "saved" },
      effort: { provided: "immediate", omitted: "saved" },
    },
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      systemPrompt:
        "bottega's system prompt describes its screen; standing text goes in appendSystemPrompt",
      mcpServers:
        "bottega takes an MCP server as an installed app; per-session attachment through serve is not built",
      disallowedTools:
        "bottega's tools are its apps' actions; per-session denial through serve is not built",
      launchArgs:
        "Yuki owns bottega's launch (`bottega serve`); arbitrary flags are not verified",
      serviceTier: "bottega has no per-session service-tier setting",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      additionalDirectories:
        "a bottega session works in one directory; more are not verified",
      outputSchema: "bottega has no final-output schema channel",
      name: "a bottega session is named by its id; no other name is set through serve",
      userConfiguration:
        "bottega reads its settings and installed apps from its home; a session without them is not verified",
      goals:
        "This runtime interface exposes no structured native goal controls",
      endTurnProcessesOnAbort:
        "Bottega has no verified per-turn process cleanup while the session stays usable",
      fork: "bottega serve has no native fork support",
      nativeMemoryDefault:
        "bottega has no background auto-memory and no below-user default layer for one",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "bottega asks no approvals and has no permission or sandbox settings for a session to inherit",
      approvals:
        "This runtime has no verified non-bypass approval path for host control",
      modelRequests:
        "bottega serve reports no provider request; this runtime has none to keep",
      userQuestions:
        "bottega's agent asks through the conversation, not a question a host answers",
    },
    manualCompaction: {
      kind: "unsupported",
      reason:
        "bottega repaints its screen itself when a step's cost calls for it; serve has no command to ask for one.",
    },
    capabilities: {
      steer: true,
      images: false,
      stopTask: false,
      taskEventTypes: [],
      mcpTransports: [],
      contextUsage: { tokens: true, contextWindow: true },
    },
  },
  {
    id: "claude",
    name: "Claude Code",
    commands: ["claude"],
    verifiedPlatforms: ALL_PLATFORMS,
    resumedSessionOptions: {
      systemPrompt: {
        provided: "next_compaction",
        omitted: "saved_until_compaction",
      },
      appendSystemPrompt: {
        provided: "next_compaction",
        omitted: "saved_until_compaction",
      },
    },
    mcpToolsListChanged: "additions",
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      goals:
        "Claude /goal is a prompt command, not a structured native goal control",
      ephemeral:
        "Claude Code ephemeral mode is not wired into SessionOptions.ephemeral",
      endTurnProcessesOnAbort:
        "Claude Code has no verified per-turn process cleanup while the session stays usable",
      nativeMemoryDefault:
        "Claude Code has no configuration layer below user settings for a soft native-memory default",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
    },
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    credentials: { usageDirectoryEnv: "CLAUDE_CONFIG_DIR" },
    capabilities: {
      steer: true,
      images: true,
      stopTask: true,
      mcpTransports: ["stdio", "http"],
      contextUsage: { tokens: true, contextWindow: true },
    },
  },
  {
    id: "codex",
    name: "Codex",
    commands: ["codex"],
    verifiedPlatforms: ALL_PLATFORMS,
    resumedSessionOptions: {
      systemPrompt: { provided: "immediate", omitted: "saved" },
      appendSystemPrompt: {
        provided: "next_compaction",
        omitted: "saved_until_compaction",
      },
    },
    mcpToolsListChanged: "none",
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      userConfiguration:
        "codex isolated homes can persist temporary history paths in the shared index; user-configuration exclusion is not supported",
      nativeMemoryDefault:
        "Codex has no verified settings layer below user config.toml for features.memories",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
    },
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    credentials: { usageDirectoryEnv: "CODEX_HOME" },
    capabilities: {
      steer: true,
      images: true,
      stopTask: true,
      mcpTransports: ["stdio", "http"],
    },
  },
  {
    id: "codebuddy",
    name: "CodeBuddy Code",
    commands: ["codebuddy"],
    verifiedPlatforms: UNIX_PLATFORMS,
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "CodeBuddy has no verified native fork into a new session id",
      goals: "CodeBuddy ACP has no verified structured goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "CodeBuddy has no verified per-turn process cleanup while the session stays usable",
      appendSystemPrompt:
        "CodeBuddy ACP prompt append has no verified private input channel",
      userConfiguration:
        "CodeBuddy has no verified way to exclude user configuration while preserving native credentials and history",
      outputSchema: "CodeBuddy ACP has no verified final-output schema channel",
      name: "CodeBuddy has no verified session name option",
      serviceTier:
        "CodeBuddy ACP has no verified service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      additionalDirectories:
        "CodeBuddy ACP does not advertise additionalDirectories",
      nativeMemoryDefault:
        "CodeBuddy has no verified settings layer below user configuration for autoMemoryEnabled",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: {
      kind: "unsupported",
      reason:
        "The published compact method is not implemented by the tested CLI; slash-command completion is unverified.",
    },
    capabilities: {
      steer: false,
      stopTask: false,
      taskEventTypes: [],
      contextUsage: { tokens: false, contextWindow: false },
    },
  },
  {
    id: "devin",
    name: "Devin",
    commands: ["devin"],
    refusedSessionOptions: {
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      mcpServerCredentials:
        "MCP credential isolation has not been verified for Devin",
      fork: "Devin has no verified native fork into a new session id",
      additionalDirectories:
        "Devin ACP additionalDirectories primary cwd and tool scope are unverified",
      appendSystemPrompt:
        "Devin ACP exposes no verified system prompt append channel",
      disallowedTools: "Devin ACP exposes no verified tool-denial channel",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      name: "Devin exposes no verified session name setting",
      outputSchema:
        "Devin ACP and launch configuration expose no final-output schema channel",
      serviceTier:
        "Devin exposes no verified per-session service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      systemPrompt:
        "Devin ACP exposes no verified system prompt replacement channel",
      userConfiguration:
        "Devin has no verified separation of user configuration from its native login",
      nativeMemoryDefault:
        "Devin exposes no verified below-user default layer for background auto-memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      approvals:
        "This runtime has no verified non-bypass approval path for host control",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: {
      kind: "unsupported",
      reason:
        "Devin CLI ACP answers /compact with end_turn before async compaction starts, with no RPC completion boundary.",
    },
    capabilities: {
      stopTask: false,
      taskEventTypes: [],
    },
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    commands: ["dsh"],
    minVersion: "0.2.1-rc.5",
    verifiedPlatforms: ALL_PLATFORMS,
    resumedSessionOptions: {
      systemPrompt: { provided: "immediate", omitted: "default" },
      appendSystemPrompt: { provided: "immediate", omitted: "default" },
      maxTokens: { provided: "immediate", omitted: "default" },
    },
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "DSH has no verified native fork into a new session id",
      launchArgs:
        "DSH overlays can disable the bridge; arbitrary launch overlays have no verified final-composition check",
      serviceTier:
        "DSH has no verified per-session service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      outputSchema: "DSH has no verified final-output schema channel",
      userConfiguration:
        "DSH default-config dumping omits provider routes with user patches; no verified boot filter preserves providers, login and history",
      endTurnProcessesOnAbort:
        "DSH cancellation leaves background jobs alive; complete per-turn process cleanup is not verified",
      nativeMemoryDefault:
        "DSH exposes no verified below-user default layer for background auto-memory",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      approvals:
        "This runtime has no verified non-bypass approval path for host control",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
    },
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    capabilities: {
      stopTask: true,
      mcpTransports: ["stdio", "http"],
      compactionEvents: { started: true, ended: true },
      contextUsage: { tokens: true, contextWindow: true },
    },
  },
  {
    id: "factory",
    name: "Factory Droid",
    commands: ["droid"],
    verifiedPlatforms: UNIX_PLATFORMS,
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "Factory Droid has no verified native fork into a new session id",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "Factory Droid has no verified per-turn process cleanup while the session stays usable",
      serviceTier: "droid has no service-tier option",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      outputSchema:
        "droid's structuredOutputFormat has not been verified across turns yet",
      userConfiguration:
        "droid has no verified way to exclude user configuration while keeping its login and history",
      name: "droid's session title persistence has not been verified",
      additionalDirectories:
        "droid has no additional workspace directory option",
      disallowedTools:
        "droid's tool deny list has not been verified against Yuki tool names",
      nativeMemoryDefault:
        "Factory droid exposes no verified below-user default layer for background auto-memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    credentials: { usageDirectoryEnv: "FACTORY_HOME_OVERRIDE" },
    capabilities: {
      steer: true,
      images: true,
      stopTask: false,
      taskEventTypes: [],
      contextUsage: { tokens: true, contextWindow: true },
    },
  },
  {
    id: "grok",
    name: "Grok Build",
    commands: ["grok"],
    verifiedPlatforms: UNIX_PLATFORMS,
    mcpToolsListChanged: "none",
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "Grok has no verified native fork into a new session id",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      userConfiguration:
        "grok has no verified separation of user configuration from its native login",
      additionalDirectories:
        "grok ACP exposes no effective additional workspace directory setting",
      serviceTier:
        "grok exposes no verified per-session service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      name: "grok exposes no verified session name setting",
      disallowedTools:
        "grok agent stdio does not forward the CLI tool denylist",
      nativeMemoryDefault:
        "Grok has no verified settings layer below user configuration for cross-session memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    credentials: { usageDirectoryEnv: "GROK_HOME" },
    capabilities: {
      steer: true,
      images: true,
      stopTask: false,
      contextUsage: { tokens: true, contextWindow: false },
    },
  },
  {
    id: "kimi",
    name: "Kimi Code",
    commands: ["kimi"],
    verifiedPlatforms: UNIX_PLATFORMS,
    mcpToolsListChanged: "none",
    refusedSessionOptions: {
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "Kimi has no verified native fork into a new session id",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "Kimi has no verified per-turn process cleanup while the session stays usable",
      userConfiguration:
        "kimi isolated homes cannot safely share native history",
      outputSchema:
        "Kimi ACP and launch configuration expose no final-output schema channel",
      name: "kimi exposes no verified session name setting",
      serviceTier:
        "kimi exposes no verified per-session service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      disallowedTools: "kimi ACP exposes no session tool denylist",
      systemPrompt: "kimi acp has no per-session system prompt input",
      nativeMemoryDefault:
        "Kimi exposes no verified below-user default layer for background auto-memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    credentials: { usageDirectoryEnv: "KIMI_CODE_HOME" },
    capabilities: {
      steer: false,
      stopTask: false,
      taskEventTypes: [],
      contextUsage: { tokens: true, contextWindow: true },
      manualCompaction: {
        kind: "unsupported",
        reason:
          "The ACP transport reports compaction as ordinary text, without a structural completion signal.",
      },
    },
  },
  {
    id: "muse",
    name: "Muse Code",
    commands: ["muse"],
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      systemPrompt:
        "Muse Code MSP exposes developer instructions (mapped to appendSystemPrompt), not a replacement for its base system prompt",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      serviceTier: "Muse Code exposes no service tier selector",
      outputSchema:
        "Muse Code MSP turn/start exposes no structured output schema parameter",
      disallowedTools:
        "This runtime has no verified per-session tool-denial seam on `muse serve`",
      userConfiguration:
        "This runtime has no verified per-session user-configuration exclusion seam on `muse serve`",
      goals: "Muse Code goal controls have not been verified",
      endTurnProcessesOnAbort:
        "Muse Code has no verified per-turn process cleanup on `muse serve`",
      nativeMemoryDefault:
        "Muse Code has no verified lowest-layer settings seam for disabling background memory below user configuration",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor log upload separate from model requests",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      maxTokens: "Muse Code MSP exposes no per-session output token cap",
    },
    capabilities: {
      steer: true,
      images: true,
      stopTask: true,
      nativeSessionFile: true,
      taskEventTypes: ["agent"],
      mcpTransports: ["stdio", "http"],
      contextUsage: { tokens: true, contextWindow: true },
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    commands: ["opencode"],
    verifiedPlatforms: ALL_PLATFORMS,
    mcpToolsListChanged: "full",
    refusedSessionOptions: {
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "OpenCode has no verified per-turn process cleanup while the session stays usable",
      userConfiguration:
        "opencode has no verified separation of user configuration from its native login",
      outputSchema: "OpenCode ACP exposes no final-output schema channel",
      name: "opencode ACP exposes no verified session name setting",
      serviceTier:
        "opencode exposes no verified per-session service-tier setting and readback",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      disallowedTools: "opencode ACP has no session tool denylist",
      nativeMemoryDefault:
        "OpenCode exposes no verified below-user default layer for background auto-memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      approvals:
        "This runtime has no verified non-bypass approval path for host control",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    capabilities: {
      stopTask: false,
    },
  },
  {
    id: "qwen",
    name: "Qwen Code",
    commands: ["qwen"],
    verifiedPlatforms: ALL_PLATFORMS,
    resumedSessionOptions: {
      systemPrompt: { provided: "immediate", omitted: "default" },
      appendSystemPrompt: { provided: "immediate", omitted: "default" },
    },
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "Qwen has no verified native fork into a new session id",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "Qwen has no verified per-turn process cleanup while the session stays usable",
      userConfiguration:
        "qwen has no verified separation of user configuration from its native login",
      serviceTier:
        "Qwen's stream-json interface does not expose a service-tier setting",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      outputSchema:
        "Qwen rejects --json-schema with its long-lived stream-json input protocol",
      name: "Qwen's stream-json interface does not expose a session-name readback",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: {
      kind: "unsupported",
      reason:
        "stream-json has no structural compaction completion signal and a user compress command can override the native operation.",
    },
    capabilities: {
      steer: false,
      images: false,
      stopTask: false,
    },
  },
  {
    id: "qoder",
    name: "Qoder",
    commands: ["qodercli", "qoder"],
    minVersion: "1.1.78",
    verifiedPlatforms: ALL_PLATFORMS,
    refusedSessionOptions: {
      resumeCwdPageTimeoutMs:
        "This runtime does not page through sessions to verify the saved directory",
      modelRequests:
        "This runtime has no verified capture of the root agent's provider request",
      fork: "Qoder has no verified native fork into a new session id",
      goals:
        "This runtime interface exposes no structured native goal controls",
      ephemeral:
        "This runtime has no verified switch to open an ephemeral session without native persistence",
      endTurnProcessesOnAbort:
        "Qoder has no verified per-turn process cleanup while the session stays usable",
      serviceTier: "Qoder has no verified service-tier option",
      effortFallback:
        "This runtime does not support effort fallback; an open requires the requested effort level",
      outputSchema:
        "Qoder has no verified structured-output option for long-lived sessions",
      userConfiguration:
        "Qoder has no verified way to exclude user configuration while preserving native credentials and history",
      name: "Qoder's session-name persistence has not been verified",
      nativeMemoryDefault:
        "Qoder has no verified settings layer below user configuration for auto-memory",
      sessionLogUpload:
        "This runtime has no verified switch to stop vendor session-log upload",
      maxTokens: "This runtime has no verified per-session output token limit",
      nativePermissions:
        "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
      userQuestions:
        "This runtime has no verified way for a host to answer the agent's questions",
    },
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    capabilities: {
      steer: true,
      images: false,
      stopTask: true,
      mcpTransports: ["stdio", "http"],
      contextUsage: { tokens: false, contextWindow: false },
    },
  },
];

function buildPiRuntime(piSubprocess: boolean): LocalRuntime {
  const baseRefused: RefusedSessionOptions = {
    resumeCwdPageTimeoutMs:
      "This runtime does not page through sessions to verify the saved directory",
    fork: "Pi has no verified native fork into a new session id",
    goals: "This runtime interface exposes no structured native goal controls",
    ephemeral:
      "This runtime has no verified switch to open an ephemeral session without native persistence",
    endTurnProcessesOnAbort: "pi has no verified per-turn process ownership",
    outputSchema: "Pi SDK exposes no final-output schema option",
    additionalDirectories:
      "pi's SDK configures one cwd and exposes no additional workspace directory option",
    launchArgs: piSubprocess
      ? "Yuki owns Pi's RPC startup arguments; arbitrary CLI flags are not supported"
      : "pi runs in this process through its SDK; there is no runtime command line to add arguments to",
    serviceTier:
      "pi exposes no verified per-session service-tier setting and readback",
    effortFallback:
      "This runtime does not support effort fallback; an open requires the requested effort level",
    nativeMemoryDefault:
      "Pi has no built-in background auto-memory feature or below-user default layer",
    sessionLogUpload:
      "This runtime has no verified switch to stop vendor session-log upload",
    maxTokens: "This runtime has no verified per-session output token limit",
    nativePermissions:
      "This runtime has no verified per-session switch to inherit native permission and sandbox settings",
    userQuestions:
      "This runtime has no verified way for a host to answer the agent's questions",
    approvals:
      "This runtime has no verified non-bypass approval path for host control",
    ...(piSubprocess
      ? {
          userConfiguration:
            "Pi RPC does not support userConfiguration exclusion; use the in-process SDK for host-only sessions",
          modelRequests:
            "Pi runs RPC command-line extensions before user extensions that can replace the provider request",
        }
      : {}),
  };

  return defineRuntime(
    {
      id: "pi",
      brand: { name: "Pi", icon: null },
      verifiedPlatforms: ALL_PLATFORMS,
      resumedSessionOptions: {
        systemPrompt: { provided: "immediate", omitted: "default" },
        appendSystemPrompt: { provided: "immediate", omitted: "default" },
      },
      mcpToolsListChanged: "full",
      refusedSessionOptions: baseRefused,
      manualCompaction: { kind: "supported", activeTurn: "reject" },
      sessionCapabilities: () => ({
        steer: true,
        images: true,
        stopTask: false,
        nativeSessionFile: true,
        taskEventTypes: [],
        mcpTransports: ["stdio", "http"],
        contextUsage: { tokens: true, contextWindow: true },
      }),
      installation: async (): Promise<InstallationSnapshot> => {
        await Promise.resolve();
        return { kind: "available", via: "bundled" };
      },
      session: async () => {
        await Promise.resolve();
        throw new ExternalRuntimeSessionError("pi");
      },
    },
    { execution: piSubprocess ? "process" : "in_process" },
  );
}

function buildVibeRuntime(accountUsage: AccountUsageReader): LocalRuntime {
  return defineRuntime(
    {
      id: "vibe",
      brand: { name: "Mistral Vibe", icon: null },
      refusedSessionOptions: {
        launchArgs:
          "vibe-acp takes no launch arguments: ACP mode is its only mode and --setup is the sign-in wizard",
        modelRequests:
          "This runtime has no verified capture of the root agent's provider request",
        fork: "Vibe forks only a session loaded in the same agent process",
        mcpServerCredentials:
          "MCP credential isolation has not been verified for Vibe",
        additionalDirectories:
          "Vibe advertises no sessionCapabilities.additionalDirectories",
        appendSystemPrompt:
          "Vibe ACP exposes no verified system-prompt append channel",
        systemPrompt:
          "Vibe ACP exposes no verified system-prompt replacement channel",
        disallowedTools:
          "Vibe ACP exposes no verified per-session tool-denial channel",
        goals:
          "This runtime interface exposes no structured native goal controls",
        name: "Vibe's session/set_title extension is unverified",
        outputSchema: "Vibe ACP exposes no final-output schema channel",
        serviceTier:
          "Vibe exposes no verified per-session service-tier setting and readback",
        ephemeral:
          "This runtime has no verified switch to open an ephemeral session without native persistence",
        effortFallback:
          "This runtime does not support effort fallback: Vibe echoes any thinking value it is given",
        userConfiguration:
          "Vibe has no verified separation of user configuration from its native login and config.toml",
        nativeMemoryDefault:
          "Vibe exposes no verified below-user default layer for background auto-memory",
        sessionLogUpload:
          "This runtime has no verified switch to change Vibe's own session logging",
        maxTokens:
          "Vibe's max_tokens caps a whole run's cumulative output, not one request",
        nativePermissions:
          "Vibe permission requests are answered by the adapter, so native permission policy cannot be inherited",
        userQuestions:
          "Vibe disables interactive question tools without elicitation.form support",
        endTurnProcessesOnAbort:
          "Vibe has no verified per-turn process cleanup while the session stays usable",
        approvals:
          "This runtime has no verified non-bypass approval path for host control",
      },
      manualCompaction: {
        kind: "unsupported",
        reason:
          "Vibe answers `/compact` with a bare end_turn and no structured completion frame.",
      },
      sessionCapabilities: () => ({
        steer: false,
        stopTask: false,
        taskEventTypes: ["agent"],
        mcpTransports: ["stdio", "http"],
        contextUsage: { tokens: true, contextWindow: true },
      }),
      installation: executableProbe(["vibe-acp"]),
      accountUsage,
      session: async () => {
        await Promise.resolve();
        throw new ExternalRuntimeSessionError("vibe");
      },
    },
    { execution: "process" },
  );
}

function mergeEnv(overlay: SessionEnvOverlay | undefined): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  if (overlay === undefined) {
    return merged;
  }
  for (const [key, value] of Object.entries(overlay)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findExecutable(
  commands: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (pathValue === "") {
    return undefined;
  }
  const suffixes = process.platform === "win32" ? [".cmd", ".exe", ""] : [""];
  const candidates = commands.flatMap((command) =>
    suffixes.map((suffix) => `${command}${suffix}`),
  );
  for (const dir of pathValue.split(delimiter)) {
    if (dir === "") {
      continue;
    }
    for (const file of candidates) {
      const candidate = join(dir, file);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function executableProbe(
  commands: readonly string[],
): (options?: InstallationProbeOptions) => Promise<InstallationSnapshot> {
  return async (
    options?: InstallationProbeOptions,
  ): Promise<InstallationSnapshot> => {
    await Promise.resolve();
    const env = mergeEnv(options?.env);
    const command = findExecutable(commands, env);
    return command === undefined
      ? { kind: "not_found" }
      : { kind: "available", via: "executable", command };
  };
}

function buildCliRuntime(spec: BuiltinSpec): LocalRuntime {
  const capabilities = spec.capabilities;
  return defineRuntime(
    {
      id: spec.id,
      brand: { name: spec.name, icon: null },
      ...(spec.minVersion === undefined ? {} : { minVersion: spec.minVersion }),
      ...(spec.verifiedPlatforms === undefined
        ? {}
        : { verifiedPlatforms: spec.verifiedPlatforms }),
      ...(spec.mcpToolsListChanged === undefined
        ? {}
        : { mcpToolsListChanged: spec.mcpToolsListChanged }),
      ...(spec.resumedSessionOptions === undefined
        ? {}
        : { resumedSessionOptions: spec.resumedSessionOptions }),
      ...(spec.refusedSessionOptions === undefined
        ? {}
        : { refusedSessionOptions: spec.refusedSessionOptions }),
      ...(spec.manualCompaction === undefined
        ? {}
        : { manualCompaction: spec.manualCompaction }),
      ...(spec.credentials === undefined
        ? {}
        : { credentials: spec.credentials }),
      ...(capabilities === undefined
        ? {}
        : { sessionCapabilities: () => capabilities }),
      installation: executableProbe(spec.commands ?? [spec.id]),
      session: async () => {
        await Promise.resolve();
        throw new ExternalRuntimeSessionError(spec.id);
      },
    },
    { execution: "process" },
  );
}

/** Build the declarative non-Cursor built-in runtimes offered by a process. */
export function builtinRuntimes(options: {
  readonly shouldInclude: (id: string) => boolean;
  readonly piSubprocess: boolean;
  readonly vibeAccountUsage: AccountUsageReader;
}): LocalRuntime[] {
  const result: LocalRuntime[] = [];
  for (const spec of BUILTIN_SPECS) {
    if (options.shouldInclude(spec.id)) {
      result.push(buildCliRuntime(spec));
    }
  }
  if (options.shouldInclude("pi")) {
    result.push(buildPiRuntime(options.piSubprocess));
  }
  if (options.shouldInclude("vibe")) {
    result.push(buildVibeRuntime(options.vibeAccountUsage));
  }
  return result;
}
