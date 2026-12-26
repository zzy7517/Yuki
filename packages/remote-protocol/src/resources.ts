import type {
  MachineResourcesView,
  SessionMeasurementQuality,
  SessionMemoryKind,
} from "@yuki/client-contracts";

export interface RemoteSessionResourceEntry {
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly running: boolean;
  readonly startedAt: number;
  readonly memoryBytes: number | null;
  readonly cpuCores: number | null;
  readonly cpuPercentOfMachine: number | null;
  readonly processCount: number | null;
  readonly memoryKind: SessionMemoryKind;
  readonly quality: SessionMeasurementQuality;
  readonly shared?: boolean;
}

export interface RemoteMachineResourceSnapshot {
  readonly sampledAt: number;
  readonly platform: string;
  readonly machine: MachineResourcesView;
  readonly daemon?: {
    readonly memoryBytes: number;
    readonly cpuCores: number | null;
  };
  readonly sessions: readonly RemoteSessionResourceEntry[];
  readonly sessionsTruncated: boolean;
  readonly totalLiveSessions: number;
  readonly warnings: readonly string[];
}
