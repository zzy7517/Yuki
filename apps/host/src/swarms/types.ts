/** Internal domain models, runtime adapter contract, and error type for Swarm mode. */
import type {
  BoardTaskStatus,
  SwarmChannelView,
  SwarmDeliveryKind,
  SwarmDoneView,
  SwarmMemberRole,
  SwarmPlanView,
  SwarmPostKind,
  SwarmPostView,
  SwarmWorkspaceStrategy,
} from "@yuki/client-contracts";
import type { Store } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";

export type {
  SwarmChangedEvent,
  SwarmChannelView,
  SwarmDeliveryKind,
  SwarmDoneView,
  SwarmGetResult,
  SwarmInfoView,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmPlanView,
  SwarmPostKind,
  SwarmPostView,
  SwarmSummaryView,
  SwarmWorkspaceStrategy,
} from "@yuki/client-contracts";

/** Domain refusal carrying both a wire problem code and an HTTP-like status. */
export class SwarmError extends Refusal {
  readonly status: number;
  readonly code: string;

  constructor(
    status: number,
    code: string,
    message: string,
    params?: Record<string, string | number>,
  ) {
    super(code, message, params);
    this.name = "SwarmError";
    this.status = status;
    this.code = code;
  }
}

export interface SwarmMonitorState {
  alerts: number;
  lastAlertAt?: number | undefined;
  quietSince?: number | undefined;
}

export interface SwarmDoneRecord {
  seq: number;
  /** ISO-8601 UTC string persisted in swarm.json. */
  at: string;
  summary: string;
}

export interface SwarmChannelRecord {
  name: string;
  archived?: boolean | undefined;
  createdBy?: string | undefined;
}

export interface SwarmMemberRecord {
  name: string;
  role: SwarmMemberRole;
  conversationId: string;
  agentId: string;
  runtime: string;
  model?: string | undefined;
  parent?: string | undefined;
  group?: string | undefined;
  channels: string[];
  killed?: boolean | undefined;
  done?: boolean | undefined;
  brief?: number | undefined;
  lastReadSeq: number;
  wokeAt?: number | undefined;
  nudgedAt?: number | undefined;
  intro?: string | undefined;
  introThrough?: number | undefined;
  /** Inherited custom working directory (set only when `inherit` differs from `swarm.cwd`). */
  cwd?: string | undefined;
  workdir?: string | undefined;
  branch?: string | undefined;
  /** ISO-8601 UTC string persisted in swarm.json. */
  joinedAt: string;
  answered?: number | undefined;
}

export interface SwarmStateRecord {
  id: string;
  title: string;
  /** Owning task ID when this swarm belongs to a Task Swarm (ADR-0014). */
  taskId?: string | undefined;
  /** Whether `SWARM_COORDINATOR_SKILL` has been injected into the task coordinator session. */
  coordinatorSkillInjected?: boolean | undefined;
  /** ISO-8601 UTC string. */
  createdAt: string;
  /** ISO-8601 UTC string. */
  updatedAt: string;
  projectId: string | null;
  machineId: string;
  cwd: string | null;
  /** Ordered map preserving JSON key insertion order. */
  members: Map<string, SwarmMemberRecord>;
  channels: SwarmChannelRecord[];
  done?: SwarmDoneRecord | undefined;
  retired?: boolean | undefined;
  paused?: boolean | undefined;
  monitor: SwarmMonitorState;
  nextSeq: number;
}

export interface SwarmPostRecord {
  seq: number;
  agent: string;
  text: string;
  /** ISO-8601 UTC string. */
  time: string;
  to: string[];
  all?: boolean | undefined;
  channel?: string | undefined;
  kind?: SwarmPostKind | undefined;
}

export type SwarmActor =
  | {
      readonly kind: "conversation";
      readonly conversationId: string;
      readonly agentId: string;
    }
  | { readonly kind: "you" }
  | { readonly kind: "monitor" };

export type SwarmBlockedKind =
  | "ask"
  | "approve"
  | "usage_limit"
  | "disconnected";

export interface SwarmMemberProbe {
  readonly exists: boolean;
  readonly archived: boolean;
  readonly machineOnline: boolean;
  readonly agentExists: boolean;
  readonly laneBusy: boolean;
  readonly hasActiveSession: boolean;
  readonly hasCompletedTurn: boolean;
  readonly status: "working" | "blocked" | "idle" | "done" | "missing";
  readonly blockedKind?: SwarmBlockedKind | undefined;
  readonly activity?: string | null | undefined;
}

export interface SwarmConversationInspection {
  readonly agentId: string;
  readonly runtime: string;
  readonly model: string | null;
  readonly machineId: string;
  readonly cwd: string | null;
  readonly projectId: string | null;
  readonly taskId?: string | null | undefined;
}

export interface SwarmStartChatInput {
  readonly swarmId: string;
  readonly memberName: string;
  readonly parentConversationId: string;
  readonly parentAgentId: string;
  readonly requestedRuntime?: string | undefined;
  readonly requestedAssignee?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly cwd: string;
  readonly workdir?: string | undefined;
}

export interface SwarmStartChatResult {
  readonly conversationId: string;
  readonly agentId: string;
  readonly runtime: string;
  readonly model: string | null;
  readonly machineId: string;
}

export interface SwarmWorkingCopyInput {
  readonly swarmId: string;
  readonly memberName: string;
  readonly machineId: string;
  readonly baseCwd: string;
  readonly workspace: SwarmWorkspaceStrategy;
}

export interface SwarmWorkingCopyResult {
  readonly cwd: string;
  readonly workdir?: string | undefined;
  readonly branch?: string | undefined;
  readonly promptBranch?: string | undefined;
  readonly cleanup?: (() => Promise<void>) | undefined;
}

export interface SwarmDeliveryData {
  [key: string]: unknown;
  readonly event: "swarm_delivery";
  readonly swarmId: string;
  readonly swarmTitle: string;
  readonly deliveryKind: SwarmDeliveryKind;
  readonly postSeqs: number[];
  readonly from?: string | undefined;
}

export interface SwarmDeliveryPayload {
  readonly text: string;
  readonly data: SwarmDeliveryData;
}

export interface EnsureTaskSwarmInput {
  readonly taskId: string;
  readonly title: string;
  readonly executionConversationId: string;
  readonly projectId: string | null;
  readonly machineId?: string | undefined;
  readonly cwd?: string | null | undefined;
  readonly agentId: string;
  readonly runtime: string;
  readonly model?: string | null | undefined;
}

export interface SwarmDoneEvent {
  readonly taskId: string;
  readonly swarmId: string;
  readonly summary: string;
  readonly source: "coordinator" | "panel";
}

export type SwarmDoneCallback = (event: SwarmDoneEvent) => void | Promise<void>;

export interface SwarmRuntimeAdapter {
  /** Whether a conversation is eligible for Swarm mode (active Swarm Task Coordinator or active Swarm worker). */
  canSwarm(
    conversationId: string,
    owner?: { taskId: string } | { swarmId: string },
  ): boolean;
  /** Resolve the owning task's current board status (used to gate stall alerts for Task Swarms). */
  taskStatus?: ((taskId: string) => BoardTaskStatus | undefined) | undefined;
  /** Notify the host when a finished Task Swarm is reopened by a directed board post. */
  onSwarmReopened?: ((taskId: string) => void) | undefined;
  /** Resolve initiating coordinator chat's agent, runtime, model, machineId, cwd, projectId. */
  inspectConversation(
    conversationId: string,
  ): SwarmConversationInspection | undefined;
  /** Probe current runtime state for a member (returns null if host/broker offline). */
  probeMember(conversationId: string, agentId: string): SwarmMemberProbe | null;
  /** Create a new independent conversation for a worker or revived worker. */
  createMemberChat(input: SwarmStartChatInput): Promise<SwarmStartChatResult>;
  /** Deliver a board wake/intro/revive/nudge via `Engine.deliver` with transactional commit callback. */
  deliverMessage(
    conversationId: string,
    agentId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ): boolean;
  /** Stop any in-flight reply and release idle session on `kill` / `retire`. */
  stopMemberChat(conversationId: string): Promise<void>;
  /** Best-effort archive a worker chat during manual coordinator `Retire`. Returns true if archived. */
  archiveMemberChat(conversationId: string): boolean;
  /** Validate and persist `conversation.model_override`, releasing idle process. */
  switchMemberModel(
    conversationId: string,
    agentId: string,
    model: string,
  ): Promise<{ readonly model: string }>;
  /** Prepare working copy (`inherit` / `share` / `branch`) on the member's machine. */
  prepareWorkingCopy(
    input: SwarmWorkingCopyInput,
  ): Promise<SwarmWorkingCopyResult>;
}

export interface SwarmAddInput {
  readonly name: string;
  readonly brief: string;
  readonly n?: number | undefined;
  readonly tasks?: readonly string[] | undefined;
  readonly runtime?: string | undefined;
  readonly assignee?: string | undefined;
  readonly model?: string | undefined;
  readonly channels?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly workspace?: SwarmWorkspaceStrategy | undefined;
  readonly title?: string | undefined;
}

export interface SwarmAddedMember {
  readonly name: string;
  readonly conversationId: string;
  readonly runtime: string;
  readonly model: string | null;
  readonly workdir?: string | undefined;
}

export interface SwarmAddError {
  readonly name: string;
  readonly error: string;
}

export interface SwarmAddResult {
  readonly swarm: string;
  readonly title: string;
  readonly added: SwarmAddedMember[];
  readonly errors: SwarmAddError[];
}

export interface SwarmPostInput {
  readonly swarmId?: string | undefined;
  readonly text: string;
  readonly channel?: string | undefined;
}

export interface SwarmPostResult {
  readonly post: SwarmPostView;
  readonly etag: string;
}

export interface SwarmReadInput {
  readonly since?: number | undefined;
  readonly mentions?: boolean | undefined;
}

export interface SwarmReadResult {
  readonly text: string;
  readonly last: number;
}

export interface SwarmWaitInput {
  readonly since?: number | undefined;
  /** When `true`, wake only on posts explicitly addressing the caller. Defaults to `true` unless `all: true` is set. */
  readonly mentionsOnly?: boolean | undefined;
  /** Convenience inverse of `mentionsOnly` used by the `swarm_wait` MCP tool. */
  readonly all?: boolean | undefined;
  /** Timeout in seconds (default 240, clamped to [5, 280]). */
  readonly timeout?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SwarmWaitResult {
  readonly text: string;
  readonly last: number;
  readonly timedOut: boolean;
}

export interface SwarmStatusResult {
  readonly text: string;
}

export interface SwarmTitleInput {
  readonly swarmId?: string | undefined;
  readonly title: string;
}

export interface SwarmTitleResult {
  readonly title: string;
}

export interface SwarmPlanInput {
  readonly swarmId?: string | undefined;
  readonly goal?:
    | {
        readonly title?: string | undefined;
        readonly line?: string | undefined;
      }
    | undefined;
  readonly tasks?: Readonly<Record<string, string>> | undefined;
  readonly threads?:
    | readonly {
        readonly id?: string | undefined;
        readonly title: string;
        readonly goal?: string | undefined;
        readonly tasks: readonly string[];
      }[]
    | undefined;
}

export interface SwarmPlanResult {
  readonly ok: true;
  readonly plan: SwarmPlanView;
}

export type SwarmChannelAction =
  | "list"
  | "create"
  | "subscribe"
  | "unsubscribe"
  | "archive";

export interface SwarmChannelInput {
  readonly swarmId?: string | undefined;
  readonly action: SwarmChannelAction;
  readonly name?: string | undefined;
  readonly members?: readonly string[] | undefined;
  readonly member?: string | undefined;
}

export interface SwarmChannelResult {
  readonly channels: SwarmChannelView[];
  readonly yours: string[];
}

export interface SwarmKillInput {
  readonly swarmId?: string | undefined;
  readonly name: string;
}

export interface SwarmKillResult {
  readonly killed: string[];
  readonly etag: string;
}

export interface SwarmModelInput {
  readonly swarmId?: string | undefined;
  readonly name: string;
  readonly model: string;
}

export interface SwarmModelResult {
  readonly ok: true;
  readonly model: string;
}

export interface SwarmEndInput {
  readonly swarmId?: string | undefined;
  readonly summary?: string | undefined;
}

export interface SwarmEndResult {
  readonly done: SwarmDoneView;
  readonly etag: string;
}

export interface SwarmSnapshotQuery {
  readonly conversationId?: string | undefined;
  readonly swarmId?: string | undefined;
  readonly etag?: string | undefined;
}

export interface SwarmMemberLookup {
  readonly swarmId: string;
  readonly swarmTitle: string;
  readonly member: SwarmMemberRecord;
}

export interface SwarmLocation {
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly note: string;
}

export interface SwarmServiceOptions {
  readonly deliveryStore?: Store | undefined;
  readonly dataDir: string;
  readonly adapter: SwarmRuntimeAdapter;
  readonly onSwarmDone?: SwarmDoneCallback | undefined;
  readonly now?: (() => number) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
  /** Whether `recover()` arms the periodic background sweep timer (default `true`). */
  readonly timer?: boolean | undefined;
  readonly kickDebounceMs?: number | undefined;
  readonly sweepIntervalMs?: number | undefined;
  readonly settleMs?: number | undefined;
  readonly deliveringGuardMs?: number | undefined;
  readonly startGraceMs?: number | undefined;
  readonly ownTurnMs?: number | undefined;
  readonly reviveCooldownMs?: number | undefined;
  readonly stallSilenceMs?: number | undefined;
  readonly stallRepeatMs?: number | undefined;
  readonly stallMax?: number | undefined;
}
