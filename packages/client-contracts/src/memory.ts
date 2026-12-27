import type {
  MemoryCacheEntry,
  MemoryEventEvidence,
  MemoryProvider,
  MemorySearchHit,
} from "./memory-settings";

export interface MemoryScopeOverview {
  scope: string;
  kind: "personal" | "project";
  projectId?: string;
  name: string;
  notesCount: number;
  sessionsCount: number;
  updatedAt: number | null;
}

export interface MemoryOverviewResult {
  dbPath: string;
  dbSizeBytes: number;
  longTermDbPath?: string;
  longTermDbSizeBytes?: number;
  totalNotes: number;
  totalSessions: number;
  scopes: MemoryScopeOverview[];
}

export interface MemorySessionSummary {
  id: string;
  scope: string;
  projectId: string | null;
  projectName?: string;
  conversationId: string | null;
  taskId: string | null;
  title: string;
  kind: string;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  summary: string | null;
  keywords: string[];
  toolsUsed: string[];
  startSeq: number | null;
  endSeq: number | null;
}

export interface MemorySessionEvent {
  id: number;
  sessionId: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string | null;
  isError: boolean;
  content: string;
  redacted: boolean;
  hasFullText: boolean;
}

export interface MemorySessionTranscript {
  sessionId: string;
  title: string;
  scope: string;
  events: MemorySessionEvent[];
  truncated: boolean;
  totalEvents: number;
  hasMore: boolean;
  nextFromSeq: number | null;
}

export interface MemoryLongTermResult {
  provider: MemoryProvider;
  enabled: boolean;
  text: string;
  hasMore: boolean;
}

export interface MemoryScopeDataResult {
  entries: MemoryCacheEntry[];
  sessions: MemorySessionSummary[];
  longTerm?: MemoryLongTermResult;
}

export interface MemoryArgs {
  overview: Record<string, never>;
  readScope: {
    scope: string;
    includeInactive?: boolean;
    sessionLimit?: number;
    longTermPage?: number;
    includeLongTerm?: boolean;
  };
  setNote: {
    scope: string;
    key: string;
    value: string;
    sourceEventIds?: number[];
    expiresAt?: number | null;
  };
  removeNote: { scope: string; id: string };
  restoreNote: { scope: string; id: string };
  readEvents: {
    scope: string;
    eventIds: number[];
    offset?: number;
    limit?: number;
  };
  searchSessions: { scope: string; query: string; limit?: number };
  readSession: {
    scope: string;
    sessionId: string;
    fromSeq?: number;
    toSeq?: number;
  };
}

export interface MemoryResults {
  overview: MemoryOverviewResult;
  readScope: MemoryScopeDataResult;
  setNote: { entry: MemoryCacheEntry };
  removeNote: { removed: boolean };
  restoreNote: { restored: boolean; entry: MemoryCacheEntry | null };
  readEvents: { events: MemoryEventEvidence[] };
  searchSessions: { hits: MemorySearchHit[] };
  readSession: MemorySessionTranscript;
}
