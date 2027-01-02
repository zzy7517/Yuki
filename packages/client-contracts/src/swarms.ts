/** Shared wire contracts for Swarm mode (ADR-0012, PROTOCOL_VERSION = 1). */
import type { TaskTokenTotals } from "./task-usage";

export type SwarmMemberRole = "coordinator" | "worker";

export type SwarmMemberState =
  | "starting"
  | "working"
  | "waiting"
  | "blocked"
  | "stopped"
  | "killed";

export type SwarmWorkspaceStrategy = "inherit" | "share" | "branch";

export type SwarmPostKind = "brief" | "done" | "stall" | "nudge" | "system";

export type SwarmDeliveryKind = "intro" | "wake" | "revive" | "nudge";

export const swarmDeliveryKinds: readonly SwarmDeliveryKind[] = [
  "intro",
  "wake",
  "revive",
  "nudge",
];

export interface SwarmDoneView {
  seq: number;
  /** Epoch milliseconds. */
  at: number;
  summary: string;
}

export interface SwarmCountsView {
  /** Non-killed total (coordinator + workers). */
  members: number;
  working: number;
  waiting: number;
  /** After usage_limit / disconnected -> stopped remap. */
  blocked: number;
  starting: number;
  stopped: number;
  /** Non-killed workers with done === true. */
  done: number;
  /** Non-killed members with role === "worker". */
  workers: number;
}

export interface SwarmSummaryMemberView {
  name: string;
  role: SwarmMemberRole;
  conversationId: string;
  agentId: string | null;
  runtime: string;
  model: string | null;
  parent: string | null;
  group: string | null;
  state: SwarmMemberState;
  done: boolean;
  killed: boolean;
}

export interface SwarmSummaryView {
  id: string;
  title: string;
  /** Owning task id for Task Swarm mode; null or absent on legacy swarms. */
  taskId?: string | null;
  coordinatorConversationId: string;
  /** Non-killed members with non-empty conversationId. */
  conversationIds: string[];
  members: SwarmSummaryMemberView[];
  done: SwarmDoneView | null;
  counts: SwarmCountsView;
  /** Ascending seqs of open `@you` asks. */
  asks: number[];
  stalls: number;
  /** Aggregated token and cost usage across swarm member sessions; null when none recorded, absent on older hosts. */
  usage?: TaskTokenTotals | null;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds. */
  updatedAt: number;
}

export interface SwarmInfoView {
  id: string;
  title: string;
  /** Owning task id for Task Swarm mode; null or absent on legacy swarms. */
  taskId?: string | null;
  coordinatorConversationId: string;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds. */
  updatedAt: number;
  done: SwarmDoneView | null;
  counts: SwarmCountsView;
  stalls: number;
  /** Ascending seqs of open `@you` asks. */
  asks: number[];
  /** Aggregated token and cost usage across swarm member sessions; null when none recorded, absent on older hosts. */
  usage?: TaskTokenTotals | null;
}

export interface SwarmMemberView {
  name: string;
  role: SwarmMemberRole;
  conversationId: string;
  agentId: string | null;
  runtime: string;
  model: string | null;
  parent: string | null;
  group: string | null;
  state: SwarmMemberState;
  done: boolean;
  posts: number;
  /** Epoch milliseconds, or null if member has not posted. */
  lastPostAt: number | null;
  /** Capped at 200 UTF-16 code units. */
  activity: string | null;
  unread: number;
  brief: string | null;
  /** Non-archived channels this member is subscribed to. */
  channels: string[];
  workdir: string | null;
  /** Git branch name for `share`/`branch` working copies; null or absent when inherited. */
  branch?: string | null;
  /** Cumulative token and cost usage for this member (including revived sessions); null when none recorded, absent on older hosts. */
  usage?: TaskTokenTotals | null;
  /** Epoch milliseconds. */
  joinedAt: number;
}

export interface SwarmPostView {
  seq: number;
  /** Member name, "you", or "monitor". */
  agent: string;
  text: string;
  /** Epoch milliseconds. */
  time: number;
  to: string[];
  all?: boolean;
  /** Omitted for "main". */
  channel?: string;
  /** Omitted for ordinary posts. */
  kind?: SwarmPostKind;
  /** Derived `#N` post references (never wakes). */
  refs: number[];
}

export interface SwarmEdgeView {
  from: string;
  to: string;
  count: number;
  /** Highest post seq for this directed edge. */
  last: number;
}

export interface SwarmChannelView {
  name: string;
  archived?: boolean;
  createdBy?: string;
}

export interface SwarmPlanGoal {
  title?: string;
  line?: string;
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmPlanView {
  goal?: SwarmPlanGoal;
  tasks?: Record<string, string>;
  threads?: SwarmPlanThread[];
}

export interface SwarmSnapshotView {
  unchanged?: never;
  etag: string;
  /** Member name matching queried conversationId, else null. */
  me: string | null;
  swarm: SwarmInfoView;
  members: SwarmMemberView[];
  /** Latest 600 posts. */
  posts: SwarmPostView[];
  /** Total in-memory posts count. */
  total: number;
  /** Directed mention edges across all in-memory posts. */
  edges: SwarmEdgeView[];
  channels: SwarmChannelView[];
  plan: SwarmPlanView | null;
}

export type SwarmGetResult =
  | { swarm: null; unchanged?: never }
  | { unchanged: true; etag: string; swarm?: never }
  | SwarmSnapshotView;

export interface SwarmChangedEvent {
  swarmId: string;
  /** Owning task id when this swarm belongs to a task. */
  taskId?: string | null;
  conversationIds: string[];
}

export interface SwarmArgs {
  list: { limit?: number };
  get: { conversationId?: string; swarmId?: string; etag?: string };
  post: { swarmId: string; text: string; channel?: string };
  kill: { swarmId: string; name: string };
  end: { swarmId: string; summary?: string };
}

export interface SwarmResults {
  list: { swarms: SwarmSummaryView[] };
  get: SwarmGetResult;
  post: { post: SwarmPostView; etag: string };
  kill: { killed: string[]; etag: string };
  end: { done: SwarmDoneView; etag: string };
}
