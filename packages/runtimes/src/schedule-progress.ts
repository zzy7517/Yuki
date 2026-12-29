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

export type ScheduleStartupDecision = "unchanged" | "complete" | "advance";

export type ScheduleAfterRunDecision =
  | { action: "keep" }
  | { action: "complete" }
  | { action: "advance"; floor: number | null };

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

/** Pure claim-time slot choice once cron timestamps are computed by the host timezone engine. */
export function decideClaimNextRun(
  maxRuns: number | null,
  completed: number,
  nextAfterScheduled: number | null,
  nextAfterNow: number | null,
  now: number,
): number | null {
  if (maxRuns !== null && completed + 1 >= maxRuns) {
    return null;
  }
  if (nextAfterScheduled !== null && nextAfterScheduled > now) {
    return nextAfterScheduled;
  }
  return nextAfterNow;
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

/** Pure resolution from a computed next cron slot and optional monotonic floor. */
export function resolveScheduleSlot(
  next: number | null,
  floor: number | null,
): Progress {
  if (next === null) {
    return { status: "completed", nextRunAt: null };
  }
  return {
    status: "active",
    nextRunAt: floor === null ? next : Math.max(floor, next),
  };
}

/** Pure startup recovery classification before any timezone/cron evaluation. */
export function decideScheduleStartup(
  plan: ProgressState,
  completed: number,
  now: number,
): ScheduleStartupDecision {
  if (plan.status !== "active") {
    return "unchanged";
  }
  if (reachedLimit(plan, completed)) {
    return "complete";
  }
  if (plan.nextRunAt === null || plan.nextRunAt <= now) {
    return "advance";
  }
  return "unchanged";
}

/** Return only changes needed after downtime. An active plan at its limit retires even if its next slot is in the future. */
export function scheduleOnStartup(
  plan: Plan,
  completed: number,
  now: number,
): Progress | undefined {
  const decision = decideScheduleStartup(plan, completed, now);
  if (decision === "unchanged") {
    return undefined;
  }
  if (decision === "complete") {
    return { status: "completed", nextRunAt: null };
  }
  return resolveScheduleSlot(
    computeNextCronRunAt(plan.cron, plan.timezone, now),
    null,
  );
}

/** Pure completion decision before timezone/cron evaluation. */
export function decideScheduleAfterRun(
  latest: ProgressState,
  {
    trigger,
    sameCadence,
    completed,
    claimFloor,
  }: {
    trigger: ScheduleRunTrigger;
    sameCadence: boolean;
    completed: number;
    claimFloor: number | null;
  },
): ScheduleAfterRunDecision {
  if (trigger === "manual" || latest.status !== "active") {
    return { action: "keep" };
  }
  if (reachedLimit(latest, completed)) {
    return { action: "complete" };
  }
  return {
    action: "advance",
    floor: sameCadence ? claimFloor : latest.nextRunAt,
  };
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
  const sameCadence =
    latest.cron === claimed.cron && latest.timezone === claimed.timezone;
  const decision = decideScheduleAfterRun(latest, {
    trigger,
    sameCadence,
    completed,
    claimFloor,
  });
  if (decision.action === "keep") {
    return { status: latest.status, nextRunAt: latest.nextRunAt };
  }
  if (decision.action === "complete") {
    return { status: "completed", nextRunAt: null };
  }
  return resolveScheduleSlot(
    computeNextCronRunAt(latest.cron, latest.timezone, finishedAt),
    decision.floor,
  );
}
