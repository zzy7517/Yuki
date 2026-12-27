export type MemoryProvider = "mastra" | "everos";
export type MemorySource = "long_term" | "log_index";
export type MemoryReadProvider = MemoryProvider | "sqlite";
export interface MemoryLogIndexSettings {
  enabled: boolean;
  status: "idle" | "failed";
}
export interface MemorySettings {
  /** Changes when another client saves the configuration, including a replacement key. */
  revision?: number;
  /** Whether long-term semantic memory (Mastra or EverOS) is enabled. */
  enabled: boolean;
  /** Active long-term semantic memory backend (Mastra or EverOS). */
  provider: MemoryProvider;
  agentId: string | null;
  hasKey: boolean;
  pending: number;
  status: "idle" | "working" | "offline" | "failed";
  /**
   * Independent SQLite raw log index (`yuki.memory-log` host plugin).
   * Runs alongside Mastra or EverOS without mutual exclusion.
   * Absent on older hosts that still expose SQLite inside `provider`.
   */
  logIndex?: MemoryLogIndexSettings;
}
export interface MemorySearchHit {
  eventId: number;
  sessionId: string;
  scope: string;
  projectName?: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  sessionTitle: string;
  snippet: string;
}
export interface MemoryEventEvidence {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string | null;
  isError: boolean;
  redacted: boolean;
  hasFullText: boolean;
  text: string;
  totalLength: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}
export interface MemoryCacheEntry {
  id: string;
  scope: string;
  projectName?: string;
  key: string;
  value: string;
  sourceEventIds: number[];
  sourceDate?: string;
  hitCount: number;
  status: "active" | "superseded" | "invalidated";
  supersededBy: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}
/** The API key is write-only. An empty string removes it from the host. */
export interface MemoryChange {
  enabled?: boolean;
  provider?: MemoryProvider;
  agentId?: string | null;
  apiKey?: string;
  /** Independently enable or disable the SQLite raw log index (`yuki.memory-log`). */
  logIndexEnabled?: boolean;
}
