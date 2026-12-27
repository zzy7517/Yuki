import {
  validateCronExpression,
  validateScheduleTimezone,
  type RemoteScheduleSpec,
} from "@yuki/client-contracts";
import { isValidProfileId } from "@yuki/runtimes";
import { badRequest } from "./errors";
import { isRecord } from "@yuki/json";

export function parseSpec(raw: unknown): RemoteScheduleSpec {
  if (!isRecord(raw)) {
    throw badRequest("schedule must be an object");
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  const runtimeId =
    typeof raw.runtimeId === "string" ? raw.runtimeId.trim() : "";
  const cron = typeof raw.cron === "string" ? raw.cron.trim() : "";
  const timezone =
    typeof raw.timezone === "string" && raw.timezone.trim() !== ""
      ? raw.timezone.trim()
      : "UTC";
  if (id === "") {
    throw badRequest("schedule id is required");
  }
  if (prompt === "") {
    throw badRequest("schedule prompt is required");
  }
  if (cwd === "") {
    throw badRequest("schedule cwd is required");
  }
  if (runtimeId === "") {
    throw badRequest("schedule runtimeId is required");
  }
  const cronErr = validateCronExpression(cron);
  if (cronErr !== null) {
    throw badRequest(cronErr);
  }
  const tzErr = validateScheduleTimezone(timezone);
  if (tzErr !== null) {
    throw badRequest(tzErr);
  }

  const isolation = raw.isolation === "worktree" ? "worktree" : "local";
  const status =
    raw.status === "paused" || raw.status === "completed"
      ? raw.status
      : "active";
  const maxRuns =
    typeof raw.maxRuns === "number" &&
    Number.isInteger(raw.maxRuns) &&
    raw.maxRuns > 0
      ? raw.maxRuns
      : null;
  const runCount =
    typeof raw.runCount === "number" &&
    Number.isInteger(raw.runCount) &&
    raw.runCount >= 0
      ? raw.runCount
      : 0;
  const nextRunAt =
    typeof raw.nextRunAt === "number" && Number.isFinite(raw.nextRunAt)
      ? raw.nextRunAt
      : null;
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : Date.now();

  let profile: RemoteScheduleSpec["profile"] = undefined;
  if (raw.profile !== undefined && raw.profile !== null) {
    if (!isRecord(raw.profile) || !isValidProfileId(raw.profile.id)) {
      throw badRequest("Invalid schedule profile reference");
    }
    profile = {
      id: raw.profile.id,
      ...(typeof raw.profile.sharedHostAssets === "boolean"
        ? { sharedHostAssets: raw.profile.sharedHostAssets }
        : {}),
    };
  }

  const owner = raw.owner;
  return {
    ...(isRecord(owner) &&
    typeof owner.projectId === "string" &&
    typeof owner.directoryId === "string" &&
    (typeof owner.agentId === "string" || owner.agentId === null)
      ? {
          owner: {
            projectId: owner.projectId,
            directoryId: owner.directoryId,
            agentId: owner.agentId,
          },
        }
      : {}),
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    prompt,
    cwd,
    runtimeId,
    model:
      typeof raw.model === "string" && raw.model.trim() !== ""
        ? raw.model.trim()
        : null,
    thinkingLevel:
      typeof raw.thinkingLevel === "string" && raw.thinkingLevel.trim() !== ""
        ? raw.thinkingLevel.trim()
        : null,
    ...(profile === undefined ? {} : { profile }),
    cron,
    timezone,
    isolation,
    archiveOnFinish: raw.archiveOnFinish !== false,
    maxRuns,
    status,
    nextRunAt,
    runCount,
    updatedAt,
  };
}
