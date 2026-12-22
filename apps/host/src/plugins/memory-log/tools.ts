import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import type { SessionMemoryScope } from "../types";
import type { MemoryLogStore } from "./store";

export const MEMORY_LOG_TOOL_INSTRUCTIONS = [
  "Long-term memory (SQLite three-tier log) is available for this session's authorized scope.",
  "- Start with `memory_overview` (L0 hot cache + L1 session directory) or `memory_search` (FTS5 over L2 raw messages, tool calls, tool outputs, and task activity).",
  "- Use `memory_read` with a session_id and seq range to read verbatim L2 logs (such as exact commands, errors, or past decisions).",
  "- Use `memory_query` for read-only SQL over scope-filtered views (`v_sessions`, `v_events`, `v_session_index`, `v_topic_pointers`, `v_hot_cache`).",
  "- Save durable preferences/conventions to L0 via `memory_cache_set` with `source_event_ids`; retire stale ones via `memory_cache_invalidate`.",
  "- Memory is historical background only: always follow the user's current instructions and permissions.",
].join("\n");

function failure(error: unknown): HostToolResult {
  return {
    content: [
      {
        type: "text",
        text: error instanceof Error ? error.message : String(error),
      },
    ],
    isError: true,
  };
}

function stringArg(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function numberArg(
  input: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function numberArrayArg(input: Record<string, unknown>, key: string): number[] {
  const value = input[key];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is number =>
      typeof item === "number" && Number.isSafeInteger(item) && item > 0,
  );
}

/**
 * Build host-scoped MCP tools for a session. The allowed scopes are bound on the host side
 * and resolved fresh on every invocation so dynamic chats can never inherit stale scopes.
 */
export function buildMemoryLogTools(deps: {
  store: () => MemoryLogStore;
  sync: () => void;
  scope: SessionMemoryScope | (() => SessionMemoryScope | undefined);
  isActive?: () => boolean;
}): HostTool[] {
  const ready = (): { store: MemoryLogStore; scope: SessionMemoryScope } => {
    if (deps.isActive && !deps.isActive()) {
      throw new Error("Memory log plugin is inactive");
    }
    const scope = typeof deps.scope === "function" ? deps.scope() : deps.scope;
    if (!scope || scope.scopes.length === 0) {
      throw new Error("Memory access is outside authorized scope");
    }
    deps.sync();
    return { store: deps.store(), scope };
  };

  const overview: HostTool = {
    name: "memory_overview",
    description:
      "Read L0 hot cache entries, L1 recent session directory summaries with seq pointers, and L1 topic pointers for this session's authorized scope.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler() {
      try {
        const { store, scope } = ready();
        const data = store.overview(scope.scopes);
        return JSON.stringify(data, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const listSessions: HostTool = {
    name: "memory_sessions_list",
    description:
      "List historical sessions in the authorized scope with IDs, titles, dates, event counts, and L1 directory summaries.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum sessions to return (default 20, max 100).",
        },
        query: {
          type: "string",
          description:
            "Optional substring filter on session title or L1 summary.",
        },
        since_ts: {
          type: "integer",
          description: "Optional epoch millisecond lower bound on updated_at.",
        },
      },
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope } = ready();
        const limit = numberArg(input, "limit");
        const query = stringArg(input, "query");
        const sinceTs = numberArg(input, "since_ts");
        const sessions = store.listSessions(scope.scopes, {
          ...(limit === undefined ? {} : { limit }),
          ...(query === undefined ? {} : { query }),
          ...(sinceTs === undefined ? {} : { sinceTs }),
        });
        return JSON.stringify({ sessions }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const search: HostTool = {
    name: "memory_search",
    description:
      "Full-text search (SQLite FTS5 unicode61 + trigram) across L2 raw logs (messages, tool calls, tool results, and task activity) in the authorized scope. Returns ranked snippets with event_id, session_id, and seq.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search keywords or phrase (supports English, code symbols, and Chinese).",
        },
        limit: {
          type: "integer",
          description: "Maximum hits to return (default 15, max 50).",
        },
        role: {
          type: "string",
          enum: ["user", "assistant", "tool", "system"],
          description: "Optional role filter.",
        },
        kind: {
          type: "string",
          enum: [
            "user_msg",
            "assistant_msg",
            "tool_call",
            "tool_result",
            "task_activity",
            "note",
          ],
          description: "Optional event kind filter.",
        },
        session_id: {
          type: "string",
          description:
            "Optional session_id to restrict the search to one session.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope } = ready();
        const query = stringArg(input, "query") ?? "";
        if (!query.trim()) throw new Error("query is required");
        const limit = numberArg(input, "limit");
        const role = stringArg(input, "role");
        const kind = stringArg(input, "kind");
        const sessionId = stringArg(input, "session_id");
        const hits = store.search(scope.scopes, query, {
          ...(limit === undefined ? {} : { limit }),
          ...(role === undefined ? {} : { role }),
          ...(kind === undefined ? {} : { kind }),
          ...(sessionId === undefined ? {} : { sessionId }),
        });
        return JSON.stringify({ hits }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const read: HostTool = {
    name: "memory_read",
    description:
      "Read a verbatim window of L2 raw events (from_seq to to_seq) from one session in the authorized scope.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description:
            "Session ID returned by memory_sessions_list or memory_search.",
        },
        from_seq: {
          type: "integer",
          description: "Starting sequence number (inclusive, default 1).",
        },
        to_seq: {
          type: "integer",
          description:
            "Ending sequence number (inclusive, default from_seq + 49).",
        },
        max_chars: {
          type: "integer",
          description:
            "Maximum total characters to return (default 24000, max 48000).",
        },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope } = ready();
        const sessionId = stringArg(input, "session_id") ?? "";
        if (!sessionId.trim()) throw new Error("session_id is required");
        const fromSeq = numberArg(input, "from_seq") ?? 1;
        const toSeq = numberArg(input, "to_seq");
        const maxChars = numberArg(input, "max_chars");
        const window = store.readWindow(
          scope.scopes,
          sessionId,
          fromSeq,
          toSeq,
          maxChars,
        );
        if (!window) {
          throw new Error(
            `Session not found or outside authorized scope: ${sessionId}`,
          );
        }
        return JSON.stringify(window, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const query: HostTool = {
    name: "memory_query",
    description:
      "Run a single read-only SQL SELECT query over scope-filtered memory views: v_sessions, v_events, v_session_index, v_topic_pointers, v_hot_cache. Direct table access and writes are blocked by SQLite authorizer.",
    inputSchema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description:
            "Read-only SELECT query referencing only v_sessions, v_events, v_session_index, v_topic_pointers, or v_hot_cache.",
        },
        max_rows: {
          type: "integer",
          description: "Maximum rows to return (default 100, max 200).",
        },
      },
      required: ["sql"],
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope } = ready();
        const sql = stringArg(input, "sql") ?? "";
        const maxRows = numberArg(input, "max_rows");
        const result = store.queryReadOnly(scope.scopes, sql, {
          ...(maxRows === undefined ? {} : { maxRows }),
        });
        return JSON.stringify(result, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const cacheSet: HostTool = {
    name: "memory_cache_set",
    description:
      "Save or update a durable L0 hot cache fact (user preference or project convention) in the current write scope. Automatically supersedes any prior active value for the same key and records source_event_ids for traceability. Optionally also pin an L1 topic pointer.",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description:
            "Stable short key (e.g. 'preferred_language', 'deploy_command', 'pr_merge_policy').",
        },
        value: {
          type: "string",
          description: "Concise durable fact or preference to cache.",
        },
        source_event_ids: {
          type: "array",
          items: { type: "integer" },
          description:
            "L2 event IDs from memory_search/memory_read that support this cached fact.",
        },
        expires_at: {
          type: "integer",
          description: "Optional epoch millisecond expiration timestamp.",
        },
        pin_session_id: {
          type: "string",
          description:
            "Optional session_id to also save an L1 topic pointer into L2.",
        },
        pin_start_seq: {
          type: "integer",
          description: "Optional start seq for the L1 topic pointer.",
        },
        pin_end_seq: {
          type: "integer",
          description: "Optional end seq for the L1 topic pointer.",
        },
      },
      required: ["key", "value"],
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope } = ready();
        const key = stringArg(input, "key") ?? "";
        const value = stringArg(input, "value") ?? "";
        const sourceEventIds = numberArrayArg(input, "source_event_ids");
        const expiresAt = numberArg(input, "expires_at");
        const pinSessionId = stringArg(input, "pin_session_id");
        let pointer = null;
        if (pinSessionId) {
          pointer = store.upsertTopicPointer(
            scope.writeScope,
            {
              topic: key,
              hint: value,
              sessionId: pinSessionId,
              startSeq: numberArg(input, "pin_start_seq") ?? 1,
              endSeq:
                numberArg(input, "pin_end_seq") ??
                numberArg(input, "pin_start_seq") ??
                1,
            },
            scope.scopes,
          );
        }
        const entry = store.setHotCache(scope.writeScope, {
          key,
          value,
          sourceEventIds,
          ...(expiresAt === undefined ? {} : { expiresAt }),
        });
        return JSON.stringify({ entry, pointer }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const cacheInvalidate: HostTool = {
    name: "memory_cache_invalidate",
    description:
      "Invalidate an outdated or contradicted L0 hot cache entry by its id within the current write scope.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Hot cache entry id (e.g. 'hc_...').",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope } = ready();
        const id = stringArg(input, "id") ?? "";
        if (!id.trim()) throw new Error("id is required");
        const invalidated = store.invalidateHotCache([scope.writeScope], id);
        return JSON.stringify({ id, invalidated }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [
    overview,
    listSessions,
    search,
    read,
    query,
    cacheSet,
    cacheInvalidate,
  ];
}
