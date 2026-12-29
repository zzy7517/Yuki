import type { Runtime } from "../sessions/runtime-contracts";
import type { ScheduledPromptOutcome } from "@yuki/runtimes";
import type { LocalDaemon } from "../local-daemon";
import type { RuntimeBindings } from "../runtime-bindings";
import type { RuntimeProfiles } from "../runtime-profiles";
import type { Sessions } from "../sessions";
import type { ScheduleHosts } from "./transport";
import type { ScheduleRecord } from "./store";

export type ScheduleLocalDaemon = Pick<
  LocalDaemon,
  "ownsBloodSession" | "ensureConnected" | "supportsBloodRuntime"
>;

export interface LocalScheduleRunRequest {
  readonly runId?: string | undefined;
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

export interface ScheduleExecution {
  readonly bindings: RuntimeBindings;
  readonly ssh: ScheduleHosts;
  readonly dataDir: string;
  readonly sessions?: Sessions | undefined;
  readonly localDaemon?: ScheduleLocalDaemon | undefined;
  readonly runtimeProfiles?: RuntimeProfiles | undefined;
  readonly runtimeOf: (runtimeId: string) => Runtime | undefined;
  readonly localRunner?: LocalScheduleRunner | undefined;
  readonly runTimeoutMs?: number | undefined;
  readonly maxConcurrentRuns?: number | undefined;
  readonly timer?: boolean | undefined;
}
