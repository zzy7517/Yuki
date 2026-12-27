import type {
  ScheduleArgs,
  ScheduleResults,
  ScheduleUpdateInput,
} from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { op, publish, type Args } from "@yuki/host-core/wire";
import type { HostScheduleCreateInput, SchedulePlans } from "./context";
import { parseIsolation, parseMaxRuns } from "./definition";

interface ScheduleActions extends SchedulePlans {
  runNow(id: string): Promise<ScheduleResults["runNow"]>;
}

function createInput(
  args: Args<ScheduleArgs["create"]>,
): HostScheduleCreateInput {
  const name = args.optionalString("name");
  const directoryId = args.optionalString("directoryId");
  const timezone = args.optionalString("timezone");
  const archiveOnFinish = args.optionalBoolean("archiveOnFinish");
  return {
    ...(name === undefined ? {} : { name }),
    prompt: args.string("prompt"),
    projectId: args.string("projectId"),
    ...(directoryId === undefined ? {} : { directoryId }),
    agentId: args.nullableString("agentId") ?? null,
    runtimeId: args.nullableString("runtimeId") ?? null,
    model: args.nullableString("model") ?? null,
    thinkingLevel: args.nullableString("thinkingLevel") ?? null,
    cron: args.string("cron"),
    ...(timezone === undefined ? {} : { timezone }),
    isolation: parseIsolation(args.raw("isolation")),
    ...(archiveOnFinish === undefined ? {} : { archiveOnFinish }),
    maxRuns: parseMaxRuns(args.raw("maxRuns")),
    createdByKind: "user",
  };
}

function updateInput(args: Args<ScheduleArgs["update"]>): ScheduleUpdateInput {
  const patch: ScheduleUpdateInput = { id: args.string("id") };
  for (const key of ["name", "projectId", "directoryId"] as const) {
    const value = args.optionalString(key);
    if (value !== undefined) {
      patch[key] = value;
    }
  }
  for (const key of ["prompt", "cron", "timezone"] as const) {
    if (args.raw(key) !== undefined) {
      patch[key] = args.string(key);
    }
  }
  for (const key of [
    "agentId",
    "runtimeId",
    "model",
    "thinkingLevel",
  ] as const) {
    const value = args.nullableString(key);
    if (value !== undefined) {
      patch[key] = value;
    }
  }
  const archive = args.optionalBoolean("archiveOnFinish");
  if (archive !== undefined) {
    patch.archiveOnFinish = archive;
  }
  const isolation = args.raw("isolation");
  if (isolation !== undefined) {
    patch.isolation = parseIsolation(isolation);
  }
  const maxRuns = args.raw("maxRuns");
  if (maxRuns !== undefined) {
    patch.maxRuns = parseMaxRuns(maxRuns);
  }
  return patch;
}

export function registerScheduleActions(
  wire: Wire,
  plans: ScheduleActions,
): () => void {
  const unordered = { unordered: true };
  const offs = [
    publish(
      wire,
      "schedules",
      { list: () => plans.listViews() },
      { eager: true },
    ),
    op(
      wire,
      "schedules",
      "create",
      async (args) => ({
        schedule: await plans.createSchedule(createInput(args)),
      }),
      unordered,
    ),
    op(
      wire,
      "schedules",
      "update",
      async (args) => ({
        schedule: await plans.updateSchedule(updateInput(args)),
      }),
      unordered,
    ),
    op(
      wire,
      "schedules",
      "pause",
      async (args) => ({
        schedule: await plans.pauseSchedule(args.string("id")),
      }),
      unordered,
    ),
    op(
      wire,
      "schedules",
      "resume",
      async (args) => ({
        schedule: await plans.resumeSchedule(args.string("id")),
      }),
      unordered,
    ),
    op(
      wire,
      "schedules",
      "delete",
      async (args) => ({
        deleted: await plans.deleteSchedule(args.string("id")),
      }),
      unordered,
    ),
    op(
      wire,
      "schedules",
      "runNow",
      async (args) => {
        const { schedule, run } = await plans.runNow(args.string("id"));
        return { schedule, run };
      },
      unordered,
    ),
    op(wire, "schedules", "runs", (args) => {
      const limit = args.raw("limit");
      return {
        runs: plans.listRuns(
          args.string("id"),
          typeof limit === "number" ? limit : undefined,
        ),
      };
    }),
  ];
  return () => {
    for (const off of offs) {
      off();
    }
  };
}
