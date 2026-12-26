import type { MemoryEventEvidence } from "@yuki/client-contracts";

export interface SessionMetaInput {
  id: string;
  scope: string;
  projectId?: string | null;
  projectName?: string | null;
  conversationId?: string | null;
  taskId?: string | null;
  title?: string;
  kind?: "chat" | "task" | "session";
  startedAt: number;
  updatedAt?: number;
  archived?: boolean;
  deleted?: boolean;
}

export interface AppendEventInput {
  sessionId: string;
  seq?: number;
  ts: number;
  role: "user" | "assistant" | "tool" | "system";
  kind:
    | "user_msg"
    | "assistant_msg"
    | "tool_call"
    | "tool_result"
    | "task_activity"
    | "note";
  toolName?: string | null;
  filePath?: string | null;
  isError?: boolean;
  content: string;
  sourceTable?: string | null;
  sourceId?: string | null;
  sourceRevision?: number;
}

export interface SessionSummaryRow {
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

export interface StoredEventRow {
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

export interface SessionIndexRow {
  sessionId: string;
  scope: string;
  projectName?: string;
  taskId?: string | null;
  summary: string;
  keywords: string[];
  toolsUsed: string[];
  startSeq: number;
  endSeq: number;
  eventCount: number;
  source: "auto" | "llm";
  updatedAt: number;
}

export interface TopicPointerRow {
  id: string;
  scope: string;
  projectName?: string;
  topic: string;
  hint: string;
  sessionId: string;
  startSeq: number;
  endSeq: number;
  updatedAt: number;
}

export interface ReadWindowResult {
  sessionId: string;
  title: string;
  scope: string;
  events: StoredEventRow[];
  truncated: boolean;
  totalEvents: number;
  hasMore: boolean;
  nextFromSeq: number | null;
  anchorSeq?: number;
}

export interface ScopeStatsRow {
  notesCount: number;
  sessionsCount: number;
  updatedAt: number | null;
}

export type EventFullSliceResult = MemoryEventEvidence;

export interface FileHistoryHit {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string;
  isError: boolean;
  sessionTitle: string;
  snippet: string;
}

export interface FailureHit {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string | null;
  sessionTitle: string;
  snippet: string;
}

export interface ReadOnlyQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface PromptNoteOptions {
  excludeSessionId?: string | null;
  /** Whether to include L0 hot cache + L1 session index (default true). */
  includeDirectory?: boolean;
  /** Optional 0-token rare-word precheck configuration for the current user turn. */
  precheck?: {
    query: string;
    currentSessionId?: string | null;
    excludeMessageId?: string | null;
    excludeRecent?: number;
    maxClues?: number;
    maxTokens?: number;
  };
}

export interface HostSyncResolvers {
  conversationScope(row: {
    id: string;
    scope?: string | null;
    projectId: string;
    taskId: string | null;
    workspaceTaskId: string | null;
    main: number;
    archived: number;
    deletedAt: number | null;
    projectKind: string;
    projectArchived: number;
  }): string | undefined;
  taskScope(row: {
    taskId: string;
    projectId: string;
    archived: number;
    projectKind: string;
    projectArchived: number;
  }): string | undefined;
}
