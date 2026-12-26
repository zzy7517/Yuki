import type { Runtime } from "@botiverse/oar";
import type { ScheduledPromptOutcome } from "@yuki/runtimes";
import type {
  ScheduleCreateInput,
  ScheduleCreatorKind,
  ScheduleRunView,
  ScheduleUpdateInput,
  ScheduleView,
} from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import type { Wire } from "../pipe/wire-service";
import type { Projects } from "../projects";
import type { RuntimeBindings } from "../runtime-bindings";
import type { RuntimeProfiles } from "../runtime-profiles";
import type { SshHosts } from "../ssh/hosts";
import type { Store } from "../store";
import type { TaskInbox } from "../tasks/inbox";
import type { AgentSchedulePolicy } from "./agent-policy";
import type { ScheduleRecord, SchedulesStore } from "./store";

export interface HostScheduleCreateInput extends ScheduleCreateInput {
  readonly initialStatus?: "active" | "paused" | undefined;
  readonly createdByKind?: ScheduleCreatorKind | undefined;
  readonly createdByAgentId?: string | null | undefined;
  readonly createdByConversationId?: string | null | undefined;
}

export interface LocalScheduleRunRequest {
  readonly schedule: ScheduleRecord;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
}

export type LocalScheduleRunOutcome = ScheduledPromptOutcome;

export type LocalScheduleRunner = (
  request: LocalScheduleRunRequest,
) => Promise<LocalScheduleRunOutcome>;

export interface HostSchedulesDeps {
  readonly store: Store;
  readonly wire: Wire;
  readonly projects: Projects;
  readonly agents: Agents;
  readonly bindings: RuntimeBindings;
  readonly engine: Engine;
  readonly inbox: TaskInbox;
  readonly ssh: SshHosts;
  readonly primaryMachineId: string;
  readonly dataDir: string;
  readonly runtimeProfiles?: RuntimeProfiles | undefined;
  readonly runtimeOf: (runtimeId: string) => Runtime | undefined;
  readonly localRunner?: LocalScheduleRunner | undefined;
  readonly runTimeoutMs?: number | undefined;
  readonly maxConcurrentRuns?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly timer?: boolean | undefined;
  readonly warn: (message: string) => void;
}

/** Each component selects only the dependencies it owns. */
export interface ScheduleContext
  extends Omit<HostSchedulesDeps, "store" | "now"> {
  readonly store: SchedulesStore;
  readonly now: () => number;
  readonly push: () => void;
}

/** Shared by the user operations and the agent tools. Only a user can run now. */
export interface SchedulePlans {
  listViews(): ScheduleView[];
  getView(id: string): ScheduleView | undefined;
  listRuns(id: string, limit?: number): ScheduleRunView[];
  createSchedule(
    input: HostScheduleCreateInput,
    policy?: AgentSchedulePolicy,
  ): Promise<ScheduleView>;
  updateSchedule(
    input: ScheduleUpdateInput,
    policy?: AgentSchedulePolicy,
  ): Promise<ScheduleView>;
  pauseSchedule(id: string): Promise<ScheduleView>;
  resumeSchedule(
    id: string,
    policy?: AgentSchedulePolicy,
  ): Promise<ScheduleView>;
  deleteSchedule(id: string): Promise<boolean>;
}

export function titleFor(schedule: ScheduleRecord): string {
  const trimmed = schedule.name.trim();
  if (trimmed !== "") return trimmed;
  const line = schedule.prompt.split(/\r?\n/u)[0]?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || "Scheduled run";
}

export function runtimeIdFor(
  schedule: ScheduleRecord,
  agents: Agents,
): string | null {
  if (schedule.runtimeId) return schedule.runtimeId;
  return schedule.agentId
    ? (agents.get(schedule.agentId)?.runtime ?? null)
    : null;
}
