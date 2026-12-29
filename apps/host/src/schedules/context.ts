import type {
  ScheduleCreateInput,
  ScheduleCreatorKind,
  ScheduleRunView,
  ScheduleUpdateInput,
  ScheduleView,
} from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Engine } from "../conversations/engine";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Projects } from "../projects";
import type { Store } from "@yuki/host-core/store";
import type { TaskInbox } from "../tasks/inbox";
import type { AgentSchedulePolicy } from "./agent-policy";
import type { ScheduleExecution } from "./execution";
import type { ScheduleRecord, SchedulesStore } from "./store";

export type {
  LocalScheduleRunRequest,
  LocalScheduleRunOutcome,
  LocalScheduleRunner,
} from "./execution";
export type { ScheduleRecord } from "./store";
export type { ScheduleWork } from "../work-in-flight";
export { bloodPromptRunnerFor } from "./blood-runner";

export interface HostScheduleCreateInput extends ScheduleCreateInput {
  readonly initialStatus?: "active" | "paused" | undefined;
  readonly createdByKind?: ScheduleCreatorKind | undefined;
  readonly createdByAgentId?: string | null | undefined;
  readonly createdByConversationId?: string | null | undefined;
}

export interface HostSchedulesDeps extends ScheduleExecution {
  readonly store: Store;
  readonly wire: Wire;
  readonly projects: Projects;
  readonly agents: Agents;
  readonly engine: Engine;
  readonly inbox: TaskInbox;
  readonly primaryMachineId: string;
  readonly now?: (() => number) | undefined;
  readonly warn: (message: string) => void;
}

/** Each component selects only the dependencies it owns. */
export interface ScheduleContext
  extends Omit<HostSchedulesDeps, "store" | "now"> {
  readonly db: Pick<Store, "value">;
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
  if (trimmed !== "") {
    return trimmed;
  }
  const line = schedule.prompt.split(/\r?\n/u)[0]?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || "Scheduled run";
}

/** Resolve the runtime and account from one version of the agent. */
export function executionFor(
  schedule: ScheduleRecord,
  agents: Agents,
): {
  runtimeId: string | null;
  profileId: string | null;
} {
  const { agentId, runtimeId } = schedule;
  const agent =
    agentId === null || agentId === "" ? undefined : agents.get(agentId);
  return {
    runtimeId:
      runtimeId === null || runtimeId === ""
        ? (agent?.runtime ?? null)
        : runtimeId,
    profileId: agent?.profileId === "" ? null : (agent?.profileId ?? null),
  };
}
