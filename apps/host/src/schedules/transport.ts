import type { MethodName, ParamsOf } from "@yuki/remote-protocol";
import { Refusal } from "@yuki/host-core/wire";

type ScheduleMethod = Extract<MethodName, `schedules.${string}`>;

/** Requests are typed, but a reply can come from a retained older daemon.
 * Validate evidence before using it to write, acknowledge or remove a plan. */
export interface ScheduleProgram {
  readonly hello: { readonly capabilities: readonly string[] };
  request<M extends ScheduleMethod>(
    method: M,
    params: ParamsOf<M>,
    timeoutMs?: number,
  ): Promise<unknown>;
}

export interface ScheduleHosts {
  list(): readonly { readonly machineId: string }[];
  watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void;
  onChange(handler: (machineId: string, removed?: boolean) => void): () => void;
  program(machineId: string): ScheduleProgram | null;
}

export interface PulledSchedules {
  readonly runs: readonly unknown[];
  readonly schedules: readonly unknown[];
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function pullSchedules(
  program: ScheduleProgram,
): Promise<PulledSchedules> {
  const response = await program.request("schedules.pullRuns", {});
  if (
    !isObject(response) ||
    !Array.isArray(response.runs) ||
    !Array.isArray(response.schedules)
  ) {
    throw new Refusal("bad_state", "Incomplete SSH schedule snapshot");
  }
  return { runs: response.runs, schedules: response.schedules };
}
