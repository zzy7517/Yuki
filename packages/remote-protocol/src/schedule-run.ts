import {
  SCHEDULE_RUN_STATUSES,
  SCHEDULE_RUN_TRIGGERS,
  SCHEDULE_STATUSES,
  type RemoteScheduleRun,
} from "@yuki/client-contracts";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nullableText(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function validDefinition(value: unknown): boolean {
  if (!record(value)) {
    return false;
  }
  const { owner } = value;
  return (
    typeof value.name === "string" &&
    typeof value.prompt === "string" &&
    typeof value.cwd === "string" &&
    typeof value.cron === "string" &&
    typeof value.timezone === "string" &&
    (value.maxRuns === null || Number.isFinite(value.maxRuns)) &&
    typeof value.archiveOnFinish === "boolean" &&
    (owner === undefined ||
      (record(owner) &&
        typeof owner.projectId === "string" &&
        typeof owner.directoryId === "string" &&
        nullableText(owner.agentId)))
  );
}

/** Check the receipt as sent. Older daemons omit the claim-time definition. */
export function isRemoteScheduleRun(
  input: unknown,
): input is RemoteScheduleRun {
  return (
    record(input) &&
    typeof input.id === "string" &&
    typeof input.scheduleId === "string" &&
    SCHEDULE_RUN_TRIGGERS.some((trigger) => trigger === input.trigger) &&
    Number.isFinite(input.scheduledFor) &&
    Number.isFinite(input.startedAt) &&
    (input.finishedAt === null || Number.isFinite(input.finishedAt)) &&
    SCHEDULE_RUN_STATUSES.some((status) => status === input.status) &&
    typeof input.runtimeId === "string" &&
    (input.profileId === undefined || nullableText(input.profileId)) &&
    typeof input.cwd === "string" &&
    nullableText(input.nativeSessionId) &&
    nullableText(input.output) &&
    nullableText(input.error) &&
    typeof input.targetGone === "boolean" &&
    (input.nextRunAt === null || Number.isFinite(input.nextRunAt)) &&
    SCHEDULE_STATUSES.some((status) => status === input.scheduleStatus) &&
    Number.isFinite(input.runCount) &&
    (input.definition === undefined || validDefinition(input.definition))
  );
}
