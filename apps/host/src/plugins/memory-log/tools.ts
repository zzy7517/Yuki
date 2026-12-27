import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import type { SessionMemoryScope } from "../types";
import type { MemoryLogStore } from "./store";

export const MEMORY_LOG_TOOL_INSTRUCTIONS = [
  "Long-term memory (SQLite three-tier log) is available for this session's authorized scope.",
  "- Start with `memory_overview` (L0 hot cache + L1 session directory) or `memory_search` (FTS5 over L2 raw messages, tool calls, tool outputs, and task activity).",
  "- Use `memory_file_history` to inspect past tool calls touching a file path, and `memory_failures` to inspect recent failed tool results or failed task runs.",
  "- Use `memory_read` with `session_id` + `from_seq`/`to_seq` or `around_seq` (`before`/`after`) to read verbatim L2 windows, or `memory_read` with `event_id` (+ `offset`/`limit`) to read untruncated text when `hasFullText` is true.",
  "- Use `memory_query` for read-only SQL over scope-filtered views (`v_sessions`, `v_events`, `v_session_index`, `v_topic_pointers`, `v_hot_cache`).",
  "- Items marked `isCurrentSession: true` belong to the current active conversation rather than independent historical evidence.",
  "- Time anchor rule: anchor relative dates ('tomorrow', 'next week', etc.) to each entry's original event/message date (`ts` / `sourceDate`), never today; never treat past plans, todos, or promises as completed without completion evidence.",
  "- Cross-project rule: entries from another project (`projectName` / `scope`) are background from that project only; never apply another project's conventions, paths, or commands to the current project without verifying the current workspace files first.",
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
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is number =>
      typeof item === "number" && Number.isSafeInteger(item) && item > 0,
  );
}

type Ready = () => {
  store: MemoryLogStore;
  scope: SessionMemoryScope;
  currentSessionId: string | null;
};
const withCurrentFlag = <T extends { sessionId: string }>(
  item: T,
  currentId: string | null,
): T & { isCurrentSession?: true } =>
  currentId !== null && item.sessionId === currentId
    ? { ...item, isCurrentSession: true }
    : item;

function sessionTools(ready: Ready): HostTool[] {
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
        const { store, scope, currentSessionId } = ready();
        const data = store.directory.overview(scope.scopes);
        return JSON.stringify(
          {
            ...data,
            ...(currentSessionId === null ? {} : { currentSessionId }),
            sessionIndex: data.sessionIndex.map((row) =>
              withCurrentFlag(row, currentSessionId),
            ),
            topicPointers: data.topicPointers.map((row) =>
              withCurrentFlag(row, currentSessionId),
            ),
          },
          null,
          2,
        );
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
        const { store, scope, currentSessionId } = ready();
        const limit = numberArg(input, "limit");
        const query = stringArg(input, "query");
        const sinceTs = numberArg(input, "since_ts");
        const sessions = store.history
          .listSessions(scope.scopes, {
            ...(limit === undefined ? {} : { limit }),
            ...(query === undefined ? {} : { query }),
            ...(sinceTs === undefined ? {} : { sinceTs }),
          })
          .map((row) =>
            currentSessionId !== null && row.id === currentSessionId
              ? { ...row, isCurrentSession: true as const }
              : row,
          );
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
        const { store, scope, currentSessionId } = ready();
        const query = stringArg(input, "query") ?? "";
        if (!query.trim()) {
          throw new Error("query is required");
        }
        const limit = numberArg(input, "limit");
        const role = stringArg(input, "role");
        const kind = stringArg(input, "kind");
        const sessionId = stringArg(input, "session_id");
        const hits = store.history
          .search(scope.scopes, query, {
            ...(limit === undefined ? {} : { limit }),
            ...(role === undefined ? {} : { role }),
            ...(kind === undefined ? {} : { kind }),
            ...(sessionId === undefined ? {} : { sessionId }),
          })
          .map((hit) => withCurrentFlag(hit, currentSessionId));
        return JSON.stringify({ hits }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [overview, listSessions, search];
}

function eventTool(ready: Ready): HostTool {
  return {
    name: "memory_read",
    description:
      "Read verbatim L2 logs in one of three modes: (1) session range via `session_id` + `from_seq`/`to_seq`; (2) anchor window via `session_id` + `around_seq` (+ optional `before`/`after`); (3) full untruncated event slice via `event_id` (+ optional `offset`/`limit`) for events with `hasFullText: true`.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description:
            "Session ID returned by memory_sessions_list or memory_search (mutually exclusive with event_id).",
        },
        from_seq: {
          type: "integer",
          description:
            "Starting sequence number for range mode (inclusive, default 1; mutually exclusive with around_seq and event_id).",
        },
        to_seq: {
          type: "integer",
          description:
            "Ending sequence number for range mode (inclusive, default from_seq + 49; mutually exclusive with around_seq and event_id).",
        },
        around_seq: {
          type: "integer",
          description:
            "Anchor sequence number for window mode (mutually exclusive with from_seq, to_seq, and event_id).",
        },
        before: {
          type: "integer",
          description:
            "Events before around_seq to include in window mode (default 3, 0..50).",
        },
        after: {
          type: "integer",
          description:
            "Events after around_seq to include in window mode (default 3, 0..50).",
        },
        max_chars: {
          type: "integer",
          description:
            "Maximum total characters to return in session modes (default 24000, max 48000).",
        },
        event_id: {
          type: "integer",
          description:
            "Event ID to read untruncated full text (mutually exclusive with session_id and seq parameters).",
        },
        offset: {
          type: "integer",
          description:
            "Character offset for event_id full-text slice mode (default 0).",
        },
        limit: {
          type: "integer",
          description:
            "Maximum characters to return in event_id full-text slice mode (default 24000, max 48000).",
        },
      },
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope, currentSessionId } = ready();
        const sessionId = stringArg(input, "session_id");
        const eventId = numberArg(input, "event_id");
        const fromSeq = numberArg(input, "from_seq");
        const toSeq = numberArg(input, "to_seq");
        const aroundSeq = numberArg(input, "around_seq");
        const before = numberArg(input, "before");
        const after = numberArg(input, "after");
        const maxChars = numberArg(input, "max_chars");
        const offset = numberArg(input, "offset");
        const limit = numberArg(input, "limit");

        if (eventId !== undefined) {
          if (
            sessionId !== undefined ||
            fromSeq !== undefined ||
            toSeq !== undefined ||
            aroundSeq !== undefined ||
            before !== undefined ||
            after !== undefined ||
            maxChars !== undefined
          ) {
            throw new Error(
              "event_id cannot be combined with session_id or seq window parameters",
            );
          }
          if (!Number.isSafeInteger(eventId) || eventId < 1) {
            throw new Error("event_id must be a positive integer");
          }
          if (
            offset !== undefined &&
            (!Number.isSafeInteger(offset) || offset < 0)
          ) {
            throw new Error("offset must be a non-negative integer");
          }
          if (
            limit !== undefined &&
            (!Number.isSafeInteger(limit) || limit < 1 || limit > 48_000)
          ) {
            throw new Error("limit must be an integer between 1 and 48000");
          }
          const slice = store.history.readEventFull(scope.scopes, eventId, {
            ...(offset === undefined ? {} : { offset }),
            ...(limit === undefined ? {} : { limit }),
          });
          if (!slice) {
            throw new Error(
              `Event not found or outside authorized scope: ${eventId}`,
            );
          }
          return JSON.stringify(
            withCurrentFlag(slice, currentSessionId),
            null,
            2,
          );
        }

        if (sessionId === undefined || sessionId === "" || !sessionId.trim()) {
          throw new Error("Either session_id or event_id is required");
        }
        if (offset !== undefined || limit !== undefined) {
          throw new Error("offset and limit are only supported with event_id");
        }
        if (aroundSeq !== undefined) {
          if (fromSeq !== undefined || toSeq !== undefined) {
            throw new Error(
              "around_seq cannot be combined with from_seq or to_seq",
            );
          }
          if (!Number.isSafeInteger(aroundSeq) || aroundSeq < 1) {
            throw new Error("around_seq must be a positive integer");
          }
          if (
            before !== undefined &&
            (!Number.isSafeInteger(before) || before < 0 || before > 50)
          ) {
            throw new Error("before must be an integer between 0 and 50");
          }
          if (
            after !== undefined &&
            (!Number.isSafeInteger(after) || after < 0 || after > 50)
          ) {
            throw new Error("after must be an integer between 0 and 50");
          }
          const window = store.history.readAround(
            scope.scopes,
            sessionId,
            aroundSeq,
            {
              ...(before === undefined ? {} : { before }),
              ...(after === undefined ? {} : { after }),
              ...(maxChars === undefined ? {} : { maxChars }),
            },
          );
          if (!window) {
            throw new Error(
              `Session not found or outside authorized scope: ${sessionId}`,
            );
          }
          return JSON.stringify(
            withCurrentFlag(window, currentSessionId),
            null,
            2,
          );
        }

        if (before !== undefined || after !== undefined) {
          throw new Error("before and after require around_seq");
        }
        if (
          fromSeq !== undefined &&
          (!Number.isSafeInteger(fromSeq) || fromSeq < 1)
        ) {
          throw new Error("from_seq must be a positive integer");
        }
        if (
          toSeq !== undefined &&
          (!Number.isSafeInteger(toSeq) || toSeq < 1)
        ) {
          throw new Error("to_seq must be a positive integer");
        }
        const window = store.history.readWindow(
          scope.scopes,
          sessionId,
          fromSeq ?? 1,
          toSeq,
          maxChars,
        );
        if (!window) {
          throw new Error(
            `Session not found or outside authorized scope: ${sessionId}`,
          );
        }
        return JSON.stringify(
          withCurrentFlag(window, currentSessionId),
          null,
          2,
        );
      } catch (error) {
        return failure(error);
      }
    },
  };
}

function diagnosticTools(ready: Ready): HostTool[] {
  const fileHistory: HostTool = {
    name: "memory_file_history",
    description:
      "List historical tool calls touching a given file path (exact or normalized suffix match) within the authorized scope, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description:
            "File path or trailing path suffix to match (e.g. 'store.ts' or 'apps/host/src/plugins/memory-log/store.ts').",
        },
        limit: {
          type: "integer",
          description: "Maximum hits to return (default 20, max 50).",
        },
        session_id: {
          type: "string",
          description: "Optional session_id filter.",
        },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope, currentSessionId } = ready();
        const filePath = stringArg(input, "file_path") ?? "";
        if (!filePath.trim()) {
          throw new Error("file_path is required");
        }
        const limit = numberArg(input, "limit");
        const sessionId = stringArg(input, "session_id");
        const hits = store.history
          .fileHistory(scope.scopes, filePath, {
            ...(limit === undefined ? {} : { limit }),
            ...(sessionId === undefined ? {} : { sessionId }),
          })
          .map((hit) => withCurrentFlag(hit, currentSessionId));
        return JSON.stringify({ hits }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  const failures: HostTool = {
    name: "memory_failures",
    description:
      "List recent failed tool outputs and failed task runs within the authorized scope, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum failures to return (default 20, max 50).",
        },
        session_id: {
          type: "string",
          description: "Optional session_id filter.",
        },
        tool_name: {
          type: "string",
          description: "Optional exact tool_name filter.",
        },
      },
      additionalProperties: false,
    },
    handler(input) {
      try {
        const { store, scope, currentSessionId } = ready();
        const limit = numberArg(input, "limit");
        const sessionId = stringArg(input, "session_id");
        const toolName = stringArg(input, "tool_name");
        const items = store.history
          .listFailures(scope.scopes, {
            ...(limit === undefined ? {} : { limit }),
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(toolName === undefined ? {} : { toolName }),
          })
          .map((item) => withCurrentFlag(item, currentSessionId));
        return JSON.stringify({ failures: items }, null, 2);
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
        const result = store.history.queryReadOnly(scope.scopes, sql, {
          ...(maxRows === undefined ? {} : { maxRows }),
        });
        return JSON.stringify(result, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [fileHistory, failures, query];
}

function cacheTools(ready: Ready): HostTool[] {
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
        if (pinSessionId !== undefined && pinSessionId !== "") {
          pointer = store.directory.upsertTopicPointer(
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
        const entry = store.cache.setHotCache(scope.writeScope, {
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
        if (!id.trim()) {
          throw new Error("id is required");
        }
        const invalidated = store.cache.invalidateHotCache(
          [scope.writeScope],
          id,
        );
        return JSON.stringify({ id, invalidated }, null, 2);
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [cacheSet, cacheInvalidate];
}

/**
 * Build host-scoped MCP tools for a session. The allowed scopes are bound on the host side
 * and resolved fresh on every invocation so dynamic chats can never inherit stale scopes.
 */
export function buildMemoryLogTools(deps: {
  store: () => MemoryLogStore;
  sync: () => void;
  scope: SessionMemoryScope | (() => SessionMemoryScope | undefined);
  currentSessionId?: string | null | (() => string | null);
  isActive?: () => boolean;
}): HostTool[] {
  const resolveCurrentSessionId = (): string | null => {
    const raw =
      typeof deps.currentSessionId === "function"
        ? deps.currentSessionId()
        : deps.currentSessionId;
    return typeof raw === "string" && raw.trim() ? raw : null;
  };

  const ready: Ready = () => {
    if (deps.isActive && !deps.isActive()) {
      throw new Error("Memory log plugin is inactive");
    }
    const scope = typeof deps.scope === "function" ? deps.scope() : deps.scope;
    if (!scope || scope.scopes.length === 0) {
      throw new Error("Memory access is outside authorized scope");
    }
    deps.sync();
    return {
      store: deps.store(),
      scope,
      currentSessionId: resolveCurrentSessionId(),
    };
  };

  return [
    ...sessionTools(ready),
    eventTool(ready),
    ...diagnosticTools(ready),
    ...cacheTools(ready),
  ];
}
