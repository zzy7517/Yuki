import {
  advanceCronRunPast,
  computeNextCronRunAt,
  type ScheduleRunTrigger,
  type ScheduleView,
} from "@yuki/client-contracts";

type Cadence = Pick<ScheduleView, "cron" | "timezone">;
type Progress = Pick<ScheduleView, "status" | "nextRunAt">;
type ProgressState = Progress & { maxRuns: number | null };
type Plan = Cadence & ProgressState;

export type ScheduleTickDecision =
  | { action: "skip" }
  | { action: "complete" }
  | { action: "full" }
  | { action: "run"; scheduledFor: number };

export function scheduleConcurrency(limit?: number): number {
  return limit !== undefined && Number.isFinite(limit) && limit >= 1
    ? Math.floor(limit)
    : 2;
}

function reachedLimit(plan: Pick<Plan, "maxRuns">, completed: number): boolean {
  return plan.maxRuns !== null && completed >= plan.maxRuns;
}

/** Decide one candidate after checking it is still current and has no open run. */
export function scheduleTick(
  plan: ProgressState,
  {
    completed,
    now,
    running,
    limit,
  }: {
    completed: number;
    now: number;
    running: number;
    limit: number;
  },
): ScheduleTickDecision {
  if (plan.status !== "active") {
    return { action: "skip" };
  }
  if (reachedLimit(plan, completed)) {
    return { action: "complete" };
  }
  if (plan.nextRunAt === null || plan.nextRunAt > now) {
    return { action: "skip" };
  }
  if (running >= limit) {
    return { action: "full" };
  }
  return { action: "run", scheduledFor: plan.nextRunAt };
}

/** Reserve the next slot before yielding. Missed slots never create catch-up runs. */
export function nextRunAfterClaim(
  plan: Plan,
  completed: number,
  scheduledFor: number,
  now: number,
): number | null {
  if (reachedLimit(plan, completed + 1)) {
    return null;
  }
  const next = computeNextCronRunAt(plan.cron, plan.timezone, scheduledFor);
  return advanceCronRunPast(plan.cron, plan.timezone, next ?? now, now);
}

function advance(
  plan: Plan,
  completed: number,
  now: number,
  floor: number | null,
): Progress {
  const next = reachedLimit(plan, completed)
    ? null
    : computeNextCronRunAt(plan.cron, plan.timezone, now);
  if (next === null) {
    return { status: "completed", nextRunAt: null };
  }
  return {
    status: "active",
    nextRunAt: floor === null ? next : Math.max(floor, next),
  };
}

/** Return only changes needed after downtime. An active plan at its limit retires even if its next slot is in the future. */
export function scheduleOnStartup(
  plan: Plan,
  completed: number,
  now: number,
): Progress | undefined {
  const stale = plan.nextRunAt === null || plan.nextRunAt <= now;
  return plan.status === "active" && (stale || reachedLimit(plan, completed))
    ? advance(plan, completed, now, null)
    : undefined;
}

/** Completion uses the current definition and the count including this automatic run.
 * An edit to the cadence invalidates the previous reservation. */
export function scheduleAfterRun(
  latest: Plan,
  {
    claimed,
    trigger,
    completed,
    finishedAt,
    claimFloor,
  }: {
    claimed: Cadence;
    trigger: ScheduleRunTrigger;
    completed: number;
    finishedAt: number;
    claimFloor: number | null;
  },
): Progress {
  if (trigger === "manual" || latest.status !== "active") {
    return { status: latest.status, nextRunAt: latest.nextRunAt };
  }
  const sameCadence =
    latest.cron === claimed.cron && latest.timezone === claimed.timezone;
  return advance(
    latest,
    completed,
    finishedAt,
    sameCadence ? claimFloor : latest.nextRunAt,
  );
}
