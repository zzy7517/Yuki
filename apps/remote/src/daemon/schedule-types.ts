import type {
  RemoteScheduleRun,
  RemoteScheduleSpec,
} from "@yuki/client-contracts";
import type { ParamsOf, ReplyOf } from "@yuki/remote-protocol";
import type { AgentProfileStore, Registry } from "@yuki/runtimes";
import type { LoginShellCapture } from "../login-env";

export interface RemoteSchedulesOptions {
  readonly root: string;
  readonly registry: Registry;
  readonly profiles?: AgentProfileStore;
  readonly login: LoginShellCapture;
  readonly now?: () => number;
  readonly runTimeoutMs?: number;
  readonly maxConcurrentRuns?: number;
  readonly statCwd?: (path: string) => Promise<{ isDirectory(): boolean }>;
  readonly log: (event: string, data?: Record<string, unknown>) => void;
  readonly onRunDiscarded?: (runId: string, scope: string | undefined) => void;
  readonly onRunStarted?: RemoteSchedulesOptions["onRunUpdated"];
  readonly onRunUpdated: (
    run: RemoteScheduleRun,
    scope: string | undefined,
  ) => void;
}

export interface RemoteSchedules {
  init(): Promise<void>;
  endpoint(): Promise<string>;
  guard(
    scope: string,
    client: number,
    change: ParamsOf<"schedules.guard">,
  ): Promise<ReplyOf<"schedules.guard">>;
  releaseGuards(client: number): void;
  bind(scope: string, localIds: readonly string[]): Promise<void>;
  sync(
    schedules: readonly RemoteScheduleSpec[],
    scope?: string,
  ): Promise<{ synced: number }>;
  upsert(
    schedule: RemoteScheduleSpec,
    scope?: string,
  ): Promise<{ synced: true }>;
  remove(id: string, scope?: string): Promise<{ deleted: boolean }>;
  runNow(id: string, scope?: string): Promise<{ run: RemoteScheduleRun }>;
  pullRuns(
    ackRunIds?: readonly string[],
    scope?: string,
  ): Promise<{
    runs: RemoteScheduleRun[];
    schedules: RemoteScheduleSpec[];
  }>;
  tick(nowMs: number): Promise<void>;
  hasActiveWork(): boolean;
  hasInFlightRuns(): boolean;
  stop(): Promise<void>;
}
