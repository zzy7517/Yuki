import { minCronIntervalMinutes } from "@yuki/client-contracts";
import type { Projects } from "../projects";
import type { ScheduleRecord, SchedulesStore } from "./store";

export const AGENT_MIN_SCHEDULE_INTERVAL_MINUTES = 5;

export interface ScheduleGuardrailLimits {
  readonly minIntervalMinutes?: number | undefined;
  readonly maxActivePerProject?: number | undefined;
  readonly maxActiveTotal?: number | undefined;
  readonly maxNonCompletedTotal?: number | undefined;
}

export interface AgentSchedulePolicy {
  readonly limits?: ScheduleGuardrailLimits | undefined;
  readonly allowDuplicate?: boolean;
}

type Candidate = Pick<
  ScheduleRecord,
  "status" | "projectId" | "directoryId" | "name" | "prompt" | "cron"
>;

const normalizedCron = (cron: string): string =>
  cron.trim().replaceAll(/\s+/gu, " ");

/** Run after all asynchronous binding work and in the same turn as the write.
 * Two tool calls may both have observed the last available slot. */
export function checkAgentPolicy(
  policy: AgentSchedulePolicy,
  store: SchedulesStore,
  projects: Projects,
  candidate: Candidate,
  previous?: ScheduleRecord,
): void {
  const newlyActive =
    candidate.status === "active" && previous?.status !== "active";
  const movedActive =
    candidate.status === "active" &&
    previous?.status === "active" &&
    candidate.projectId !== previous.projectId;
  const { limits } = policy;
  if (previous?.cron !== candidate.cron || newlyActive) {
    const minimum =
      limits?.minIntervalMinutes ?? AGENT_MIN_SCHEDULE_INTERVAL_MINUTES;
    const gap = minCronIntervalMinutes(candidate.cron);
    if (gap === null) {
      throw new Error(`Cron '${candidate.cron}' never matches any date`);
    }
    if (gap < minimum) {
      throw new Error(
        `Cron '${candidate.cron}' fires every ${gap} min, below the ${minimum}-minute minimum for agent-managed schedules.`,
      );
    }
  }
  if (previous && !newlyActive && !movedActive) {
    return;
  }
  const maxTotal = limits?.maxNonCompletedTotal ?? 50;
  const maxActive = limits?.maxActiveTotal ?? 30;
  const maxProject = limits?.maxActivePerProject ?? 10;
  const others = store
    .list()
    .filter(
      (s) =>
        s.id !== previous?.id &&
        s.status !== "completed" &&
        !projects.isDeleted(s.projectId),
    );
  if (
    (!previous || previous.status === "completed") &&
    others.length >= maxTotal
  ) {
    throw new Error(
      `Schedule limit reached: max ${maxTotal} non-completed schedules on host.`,
    );
  }
  if (newlyActive || movedActive) {
    const active = others.filter((s) => s.status === "active");
    if (active.length >= maxActive) {
      throw new Error(
        `Active schedule limit reached: max ${maxActive} active on host.`,
      );
    }
    if (
      active.filter((s) => s.projectId === candidate.projectId).length >=
      maxProject
    ) {
      const name =
        projects.get(candidate.projectId)?.name ?? candidate.projectId;
      throw new Error(
        `Active schedule limit reached for "${name}" (max ${maxProject}).`,
      );
    }
  }
  if (previous || policy.allowDuplicate === true) {
    return;
  }
  const cron = normalizedCron(candidate.cron);
  const matching = others.find(
    (s) =>
      s.projectId === candidate.projectId &&
      s.directoryId === candidate.directoryId &&
      normalizedCron(s.cron) === cron &&
      (s.name.trim().toLowerCase() === candidate.name.toLowerCase() ||
        s.prompt.trim() === candidate.prompt),
  );
  if (matching) {
    throw new Error(
      `A non-completed schedule already exists: "${matching.name || matching.id}" (id: ${matching.id}). Use action "update" or allow_duplicate: true.`,
    );
  }
}
