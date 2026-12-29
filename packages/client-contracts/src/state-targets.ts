/**
 * Authoritative catalog of wire state targets, section keys, and section payload types
 * published by the host (`publish(wire, target, sections)` and `wire.stateOf(target, ...)`).
 *
 * Mirrors `OPERATION_ACTIONS` / `OperationResults` (`./operations.ts`) for the state-push half of
 * the protocol so renaming a target, section, or payload shape fails at compile time on both host
 * and client and in contract parity tests rather than silently yielding `undefined` or bad casts.
 */
import type {
  ArtifactDetail,
  ArtifactSummary,
  ArtifactVersionView,
} from "./artifacts";
import type { BrowserTabState } from "./browser";
import type { ChannelView } from "./channels";
import type { AgentRequestView } from "./collaboration";
import type {
  ContextReading,
  GenerationRate,
  MemberSpend,
} from "./context-usage";
import type { StoredTask, Usage } from "./data";
import type { HostPluginView, PluginActionView } from "./host-plugins";
import type { InboxSections } from "./inbox";
import type { McpServerView, McpUnreadFile } from "./mcp";
import type { CloneView, RecentPlace } from "./places/types";
import type {
  AgentView,
  ChatArchiveSettings,
  ChatNamingSettings,
  ConversationInfo,
  ConversationSummary,
  DeletedAgentView,
  DeletedProjectView,
  GlobalLeaderView,
  LeaderProfile,
  MachineView,
  MemberView,
  OccupancyView,
  ProjectView,
  TimelineSection,
} from "./product";
import type { MemorySettings } from "./memory-settings";
import type { RelayDeviceView, RelayStatusView } from "./relay";
import type { SshCredentialPrompt, SshHostView } from "./machine-requests";
import type { PromptShortcutSections } from "./prompt-shortcuts";
import type {
  ChildView,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildView,
} from "./runtime-inventory";
import type { RuntimeProfileSections } from "./runtime-profiles";
import type { RustAccelerationSections } from "./rust-acceleration";
import type { ScheduleSections } from "./schedules";
import type {
  ProjectSkillView,
  SkillRootsView,
  SkillView,
} from "./skill-library";
import type { SubscriptionMachine } from "./subscription-usage";
import type { SwarmSummaryView } from "./swarms";
import type {
  BoardTaskDetail,
  BoardTaskView,
  TaskBoardSettings,
} from "./tasks";
import type { TaskActivityView } from "./task-activity";
import type { TaskUsageView } from "./task-requests";
import type { SessionViewSections, TranscriptSection, ViewCore } from "./types";
import type {
  AgentUsage,
  ConversationUsage,
  CustomModelPrice,
  DayUsage,
  ModelUsage,
  ProviderUsage,
  RoutineUsage,
  UsageHourBucket,
  UsagePricingStatus,
} from "./usage";
import type { WorkspaceSections } from "./workspaces";

export const STATE_TARGET_SECTIONS = {
  agents: ["list", "deleted"],
  archivedConversations: ["list"],
  artifacts: ["list"],
  channels: ["list"],
  collaboration: ["list"],
  conversations: [
    "list",
    "archiveCounts",
    "archiveSettings",
    "replySuggestions",
    "settings",
    "leaderInstructions",
    "leaderProfile",
    "memory",
    "globalLeader",
    "occupied",
  ],
  inbox: ["list", "approvals", "items", "reviews"],
  machines: ["list"],
  mcp: ["list", "unread"],
  places: ["recent", "clones"],
  plugins: ["list", "actions"],
  projects: ["singleLeader", "list", "deleted"],
  prompts: ["list"],
  relay: ["status", "devices"],
  runtimeProfiles: ["list"],
  rustAcceleration: ["hosts"],
  schedules: ["list"],
  skills: ["list", "roots", "projects"],
  sshHosts: ["list", "prompt"],
  subscription: ["list"],
  swarms: ["list"],
  taskChats: ["unread"],
  tasks: ["list", "archived", "settings"],
  usage: [
    "agents",
    "days",
    "providers",
    "models",
    "routines",
    "hourly",
    "since",
    "customPrices",
    "pricing",
  ],
  workspaces: ["list", "settings", "report"],
} as const satisfies Record<string, readonly string[]>;

export const DYNAMIC_STATE_TARGET_SECTIONS = {
  "artifacts.*": ["meta", "versions"],
  "conversations.*": ["info", "members", "timeline", "usage"],
  "tasks.*": ["task", "timeline", "activity", "runStarts", "usage"],
  "sessions.*": [
    "core",
    "transcript",
    "usage",
    "model",
    "context",
    "spend",
    "rate",
    "tasks",
    "nativeChildren",
    "subagents",
    "nativeGoal",
    "ledger",
    "liveFacts",
  ],
  "sessions.*.nativeChild.*": ["meta", "committed", "tail"],
  "taskWorkspace.terminals.*": ["status"],
  "taskWorkspace.browsers.*": ["state", "status"],
  "browserHost.commands.*": ["status"],
} as const satisfies Record<string, readonly string[]>;

/** Runtime-reported native goal published on `sessions.<id>.nativeGoal`. */
export interface SessionNativeGoalView {
  objective: string;
  status: string;
  tokenBudget?: number | null;
}

/** OAR token totals inside `SessionLedgerView.usage`. */
export interface SessionLedgerTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** OAR session usage fold inside `SessionLedgerView`. */
export interface SessionLedgerUsage {
  readonly total: SessionLedgerTokenTotals | null;
  readonly byAgent?: readonly {
    readonly agentPath: readonly string[];
    readonly tokens: SessionLedgerTokenTotals;
  }[];
  readonly unattributed?: SessionLedgerTokenTotals;
  readonly withChildren?: SessionLedgerTokenTotals;
}

/** OAR live context reading inside `SessionLedgerView`. */
export interface SessionLedgerContext {
  readonly tokens: number | null;
  readonly contextWindow: number | null;
  readonly percent: number | null;
}

/** Live runtime ledger published on `sessions.<id>.ledger` (`null` when no process is open). */
export interface SessionLedgerView {
  usage: SessionLedgerUsage;
  context: SessionLedgerContext | null;
  children: number;
  canWithdraw: boolean;
}

/** Live runtime capabilities and effort/tier facts published on `sessions.<id>.liveFacts`. */
export interface SessionLiveFactsView {
  effort: string | null;
  serviceTier: string | null;
  goals: boolean;
  attribution: "none" | "opaque" | "attributed" | "nested";
  /** Whether the currently open runtime session exposes `Session.contextBreakdown()`. */
  contextBreakdown?: boolean;
}

/** Process status published on `taskWorkspace.terminals.<terminalId>.status`. */
export interface WorkspaceTerminalStatusView {
  open: boolean;
  code: number | null;
}

/** Tab lifecycle status published on `taskWorkspace.browsers.<browserId>.status`. */
export interface WorkspaceBrowserStatusView {
  open: boolean;
  viewerCount: number;
}

/** Reverse browser host node status published on `browserHost.commands.<nodeId>.status`. */
export interface BrowserHostCommandStatusView {
  nodeId: string;
  active: boolean;
}

/** Authoritative `(target, section) -> payload` map for every static state target. */
export interface StaticStateSectionPayloads {
  agents: {
    list: AgentView[];
    deleted: DeletedAgentView[];
  };
  archivedConversations: {
    list: ConversationSummary[];
  };
  artifacts: {
    list: ArtifactSummary[];
  };
  channels: {
    list: ChannelView[];
  };
  collaboration: {
    list: AgentRequestView[];
  };
  conversations: {
    list: ConversationSummary[];
    archiveCounts: { chat: number; group: number };
    archiveSettings: ChatArchiveSettings;
    replySuggestions: boolean;
    settings: ChatNamingSettings;
    leaderInstructions: string;
    leaderProfile: LeaderProfile | null;
    memory: MemorySettings;
    globalLeader: GlobalLeaderView | null;
    occupied: OccupancyView[];
  };
  inbox: InboxSections;
  machines: {
    list: MachineView[];
  };
  mcp: {
    list: McpServerView[];
    unread: McpUnreadFile[];
  };
  places: {
    recent: RecentPlace[];
    clones: CloneView[];
  };
  plugins: {
    list: HostPluginView[];
    actions: PluginActionView[];
  };
  projects: {
    singleLeader: boolean;
    list: ProjectView[];
    deleted: DeletedProjectView[];
  };
  prompts: PromptShortcutSections;
  relay: {
    status: RelayStatusView;
    devices: RelayDeviceView[];
  };
  runtimeProfiles: RuntimeProfileSections;
  rustAcceleration: RustAccelerationSections;
  schedules: ScheduleSections;
  skills: {
    list: SkillView[];
    roots: SkillRootsView;
    projects: Record<string, ProjectSkillView[]>;
  };
  sshHosts: {
    list: SshHostView[];
    prompt: SshCredentialPrompt | null;
  };
  subscription: {
    list: SubscriptionMachine[];
  };
  swarms: {
    list: SwarmSummaryView[];
  };
  taskChats: {
    /** Unread execution replies by task ID. Zeroes and archived tasks are omitted. */
    unread: Record<string, number>;
  };
  tasks: {
    list: BoardTaskView[];
    archived: BoardTaskView[];
    settings: TaskBoardSettings;
  };
  usage: {
    agents: AgentUsage[];
    days: DayUsage[];
    providers: ProviderUsage[];
    models: ModelUsage[];
    routines: RoutineUsage[];
    hourly: UsageHourBucket[];
    since: number | null;
    customPrices: CustomModelPrice[];
    pricing: UsagePricingStatus;
  };
  workspaces: WorkspaceSections;
}

/** Authoritative `(target pattern, section) -> payload` map for every dynamic state target. */
export interface DynamicStateSectionPayloads {
  "artifacts.*": {
    meta: ArtifactDetail | null;
    versions: ArtifactVersionView[];
  };
  "conversations.*": {
    info: ConversationInfo | null;
    members: MemberView[];
    timeline: TimelineSection;
    usage: ConversationUsage | null;
  };
  "tasks.*": {
    task: BoardTaskDetail;
    timeline: TimelineSection;
    activity: TaskActivityView[];
    runStarts: Record<string, number>;
    usage: TaskUsageView;
  };
  "sessions.*": {
    core: ViewCore;
    transcript: TranscriptSection;
    usage: Usage;
    model: SessionViewSections["model"];
    context: ContextReading;
    spend: MemberSpend;
    rate: GenerationRate | null;
    tasks: StoredTask[];
    nativeChildren: NativeChildView[];
    subagents: ChildView[];
    nativeGoal: SessionNativeGoalView | null;
    ledger: SessionLedgerView | null;
    liveFacts: SessionLiveFactsView | null;
  };
  "sessions.*.nativeChild.*": {
    meta: NativeChildDetailMeta;
    committed: NativeChildStep[];
    tail: NativeChildStep[];
  };
  "taskWorkspace.terminals.*": {
    status: WorkspaceTerminalStatusView;
  };
  "taskWorkspace.browsers.*": {
    state: BrowserTabState;
    status: WorkspaceBrowserStatusView;
  };
  "browserHost.commands.*": {
    status: BrowserHostCommandStatusView;
  };
}

export type StaticStateTarget = keyof typeof STATE_TARGET_SECTIONS;
export type DynamicStateTargetPattern =
  keyof typeof DYNAMIC_STATE_TARGET_SECTIONS;

type _AssertExactKeys<Actual, Expected extends PropertyKey> = [
  Exclude<keyof Actual, Expected>,
  Exclude<Expected, keyof Actual>,
] extends [never, never]
  ? true
  : never;

type _StaticPayloadsMatchCatalog = {
  [T in StaticStateTarget]: _AssertExactKeys<
    StaticStateSectionPayloads[T],
    (typeof STATE_TARGET_SECTIONS)[T][number]
  >;
};

type _DynamicPayloadsMatchCatalog = {
  [P in DynamicStateTargetPattern]: _AssertExactKeys<
    DynamicStateSectionPayloads[P],
    (typeof DYNAMIC_STATE_TARGET_SECTIONS)[P][number]
  >;
};

export const _statePayloadCatalogCheck: [
  _StaticPayloadsMatchCatalog[StaticStateTarget],
  _DynamicPayloadsMatchCatalog[DynamicStateTargetPattern],
] = [true, true];

export type DynamicStateTarget =
  | `artifacts.${string}`
  | `conversations.${string}`
  | `tasks.${string}`
  | `sessions.${string}.nativeChild.${string}`
  | `sessions.${string}`
  | `taskWorkspace.terminals.${string}`
  | `taskWorkspace.browsers.${string}`
  | `browserHost.commands.${string}`;

export type KnownStateTarget = StaticStateTarget | DynamicStateTarget;

export type StateSectionPayloadMapOf<T extends KnownStateTarget> =
  T extends StaticStateTarget
    ? StaticStateSectionPayloads[T]
    : T extends `artifacts.${string}`
      ? DynamicStateSectionPayloads["artifacts.*"]
      : T extends `sessions.${string}.nativeChild.${string}`
        ? DynamicStateSectionPayloads["sessions.*.nativeChild.*"]
        : T extends `sessions.${string}`
          ? DynamicStateSectionPayloads["sessions.*"]
          : T extends `conversations.${string}`
            ? DynamicStateSectionPayloads["conversations.*"]
            : T extends `tasks.${string}`
              ? DynamicStateSectionPayloads["tasks.*"]
              : T extends `taskWorkspace.terminals.${string}`
                ? DynamicStateSectionPayloads["taskWorkspace.terminals.*"]
                : T extends `taskWorkspace.browsers.${string}`
                  ? DynamicStateSectionPayloads["taskWorkspace.browsers.*"]
                  : T extends `browserHost.commands.${string}`
                    ? DynamicStateSectionPayloads["browserHost.commands.*"]
                    : never;

export type StateSectionNameOf<T extends KnownStateTarget> =
  T extends KnownStateTarget
    ? Extract<keyof StateSectionPayloadMapOf<T>, string>
    : never;

export type StateSectionPayloadOf<
  T extends KnownStateTarget,
  S extends StateSectionNameOf<T>,
> = T extends KnownStateTarget
  ? S extends keyof StateSectionPayloadMapOf<T>
    ? StateSectionPayloadMapOf<T>[S]
    : never
  : never;

/** Subset of section names on `T` whose payload is an array (`host.list`). */
export type ArrayStateSectionNameOf<T extends KnownStateTarget> =
  T extends KnownStateTarget
    ? {
        [S in StateSectionNameOf<T>]: StateSectionPayloadOf<
          T,
          S
        > extends readonly unknown[]
          ? S
          : never;
      }[StateSectionNameOf<T>]
    : never;

/** Element type of an array section on `T` (`host.list(target, section)`). */
export type StateListItemOf<
  T extends KnownStateTarget,
  S extends ArrayStateSectionNameOf<T>,
> = T extends KnownStateTarget
  ? S extends ArrayStateSectionNameOf<T>
    ? StateSectionPayloadOf<T, S> extends readonly (infer Item)[]
      ? Item
      : never
    : never
  : never;

/** Known state targets that carry a default `"list"` array section (`host.list(target)`). */
export type DefaultListStateTarget = {
  [T in StaticStateTarget]: "list" extends ArrayStateSectionNameOf<T>
    ? T
    : never;
}[StaticStateTarget];

/** Optional sections on dynamic targets (`tasks.<id>.timeline` is omitted once a task chat exists). */
type OptionalSectionOf<T extends KnownStateTarget> = T extends `tasks.${string}`
  ? "timeline" | "activity" | "runStarts"
  : never;

export type StateSectionReaders<T extends KnownStateTarget> = {
  readonly [K in Exclude<
    StateSectionNameOf<T>,
    OptionalSectionOf<T>
  >]: () => StateSectionPayloadOf<T, K>;
} & {
  readonly [K in Extract<StateSectionNameOf<T>, OptionalSectionOf<T>>]?:
    | (() => StateSectionPayloadOf<T, K>)
    | undefined;
};

/** Build typed dynamic target strings without ad-hoc concatenation drift. */
export const stateTargets = {
  artifact: (id: string): `artifacts.${string}` => `artifacts.${id}`,
  conversation: (id: string): `conversations.${string}` =>
    `conversations.${id}`,
  task: (id: string): `tasks.${string}` => `tasks.${id}`,
  session: (id: string): `sessions.${string}` => `sessions.${id}`,
  nativeChild: (
    sessionId: string,
    streamId: string,
  ): `sessions.${string}.nativeChild.${string}` =>
    `sessions.${sessionId}.nativeChild.${streamId}`,
  workspaceTerminal: (
    terminalId: string,
  ): `taskWorkspace.terminals.${string}` =>
    `taskWorkspace.terminals.${terminalId}`,
  workspaceBrowser: (browserId: string): `taskWorkspace.browsers.${string}` =>
    `taskWorkspace.browsers.${browserId}`,
  browserHostCommands: (nodeId: string): `browserHost.commands.${string}` =>
    `browserHost.commands.${nodeId}`,
} as const;

/** Resolve the catalogued section list for a concrete runtime target string, if declared. */
export function sectionsOfStateTarget(
  target: string,
): readonly string[] | undefined {
  if (Object.hasOwn(STATE_TARGET_SECTIONS, target)) {
    return STATE_TARGET_SECTIONS[target as StaticStateTarget];
  }
  if (/^artifacts\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["artifacts.*"];
  }
  if (/^sessions\.[^.]+\.nativeChild\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["sessions.*.nativeChild.*"];
  }
  if (/^sessions\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["sessions.*"];
  }
  if (/^conversations\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["conversations.*"];
  }
  if (/^tasks\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["tasks.*"];
  }
  if (/^taskWorkspace\.terminals\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["taskWorkspace.terminals.*"];
  }
  if (/^taskWorkspace\.browsers\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["taskWorkspace.browsers.*"];
  }
  if (/^browserHost\.commands\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["browserHost.commands.*"];
  }
  return undefined;
}

export function isKnownStateTarget(target: string): target is KnownStateTarget {
  return sectionsOfStateTarget(target) !== undefined;
}
