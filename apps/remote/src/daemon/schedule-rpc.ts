import { rpcGroup, type Handling, type Transport } from "./rpc";
import type { MethodName, ParamsOf } from "@yuki/remote-protocol";
import { badRequest } from "./errors";
import type { RemoteSchedules } from "./schedules";

type ScheduleMethod = Extract<MethodName, `schedules.${string}`>;

interface ScheduleClient {
  scheduleScope?: string;
}

function scopeOf(client: ScheduleClient): string {
  if (client.scheduleScope === undefined) {
    throw badRequest("Bind schedules to this host before using them");
  }
  return client.scheduleScope;
}

function strings(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim() !== "")
  );
}

function idOf(
  params: ParamsOf<"schedules.delete" | "schedules.runNow">,
): string {
  if (typeof params.id !== "string" || params.id.trim() === "") {
    throw badRequest("A schedule id is required");
  }
  return params.id;
}

/** The binding belongs to this transport, never to the last host that connected. */
export function scheduleHandlers(
  transport: Transport,
  manager: RemoteSchedules,
): Record<ScheduleMethod, Handling> {
  return rpcGroup<ScheduleMethod>(transport, {
    "schedules.bind": async ({ client, params, reply }) => {
      const { scope, localIds } = params;
      if (
        typeof scope !== "string" ||
        scope.trim() === "" ||
        !strings(localIds)
      ) {
        throw badRequest("Invalid schedule binding");
      }
      if (
        client.scheduleScope !== undefined &&
        client.scheduleScope !== scope
      ) {
        throw badRequest("Schedule host already bound");
      }
      client.scheduleScope = scope;
      await manager.bind(scope, localIds);
      reply({ bound: true });
    },
    "schedules.sync": async ({ client, params, reply }) => {
      if (!Array.isArray(params.schedules)) {
        throw badRequest("Missing schedule snapshot");
      }
      reply(await manager.sync(params.schedules, scopeOf(client)));
    },
    "schedules.upsert": async ({ client, params, reply }) => {
      reply(await manager.upsert(params.schedule, scopeOf(client)));
    },
    "schedules.runNow": async ({ client, params, reply }) => {
      reply(await manager.runNow(idOf(params), scopeOf(client)));
    },
    "schedules.delete": async ({ client, params, reply }) => {
      reply(await manager.remove(idOf(params), scopeOf(client)));
    },
    "schedules.pullRuns": async ({ client, params, reply }) => {
      if (params.ackRunIds !== undefined && !strings(params.ackRunIds)) {
        throw badRequest("Invalid schedule acknowledgements");
      }
      reply(await manager.pullRuns(params.ackRunIds, scopeOf(client)));
    },
  });
}
