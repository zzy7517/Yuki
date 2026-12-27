export interface Entry {
  id: string;
  at: number;
  text: string;
}

export type WriteReceipt =
  | { readonly kind: "complete" }
  | { readonly kind: "pending_extraction"; readonly extractionId: string };

export interface Provider {
  inspect(
    scope: string,
    page: number,
    signal: AbortSignal,
  ): Promise<{ text: string; hasMore: boolean }>;
  read(scope: string, query: string, signal: AbortSignal): Promise<string>;
  write(
    scope: string,
    entries: Entry[],
    signal: AbortSignal,
  ): Promise<WriteReceipt>;
  extract(
    scope: string,
    extractionId: string,
    signal: AbortSignal,
  ): Promise<void>;
  close(): Promise<void>;
}

export function objectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CLOUD_TIMEOUT_MS = 120_000;

/** Validate an EverOS episode's ownership metadata when present. */
function isOwnedEpisode(
  item: Record<string, unknown>,
  scope: string,
  owner: string,
  strict: boolean,
): boolean {
  if (strict) {
    return (
      item.app_id === "yuki" &&
      item.project_id === scope &&
      (item.user_id === undefined || item.user_id === owner)
    );
  }
  return (
    (item.app_id === undefined || item.app_id === "yuki") &&
    (item.project_id === undefined || item.project_id === scope) &&
    (item.user_id === undefined || item.user_id === owner)
  );
}

// EverOS Cloud v2. Only send credentials to this origin and do not include
// upstream errors (potentially containing private messages) in wire responses.
export function cloudMemory(
  key: string,
  owner: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Provider {
  const post = async (
    path: string,
    scope: string,
    fields: Record<string, unknown>,
    until?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const signals: AbortSignal[] = [
      signal,
      AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    ];
    if (until !== undefined && until !== signal) {
      signals.push(until);
    }
    const effective = AbortSignal.any(signals);
    effective.throwIfAborted();
    const response = await request(
      `https://api.evermind.ai/api/v2/memory/${path}`,
      {
        method: "POST",
        redirect: "error",
        signal: effective,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ app_id: "yuki", project_id: scope, ...fields }),
      },
    );
    if (!response.ok) {
      throw new Error("Memory service error");
    }
    const result: unknown = await response.json();
    if (
      !objectValue(result) ||
      (result.error !== undefined && result.error !== null) ||
      !objectValue(result.data) ||
      result.data.status === "failed"
    ) {
      throw new Error("Invalid memory response");
    }
    return result.data;
  };
  return {
    async inspect(scope, page, until) {
      // Structured retrieval reads saved episodes, independent of search ranking.
      const pageSize = 20;
      const data = await post(
        "get",
        scope,
        {
          user_id: owner,
          memory_type: "episode",
          page,
          page_size: pageSize,
        },
        until,
      );
      const total = data.total_count;
      if (
        !Array.isArray(data.episodes) ||
        typeof total !== "number" ||
        !Number.isSafeInteger(total) ||
        total < data.episodes.length
      ) {
        throw new TypeError("Invalid memory page");
      }
      const text = data.episodes
        .map((item: unknown) => {
          if (
            !objectValue(item) ||
            !isOwnedEpisode(item, scope, owner, true) ||
            typeof item.episode !== "string" ||
            !item.episode.trim()
          ) {
            throw new TypeError("Invalid memory entry");
          }
          return item.episode;
        })
        .join("\n\n");
      return { text, hasMore: page * pageSize < total };
    },
    async read(scope, query, until) {
      const data = await post(
        "search",
        scope,
        { user_id: owner, query, method: "hybrid", top_k: 5 },
        until,
      );
      if (!Array.isArray(data.episodes)) {
        throw new TypeError("Invalid search result");
      }
      return data.episodes
        .map((item: unknown) => {
          if (
            !objectValue(item) ||
            !isOwnedEpisode(item, scope, owner, false)
          ) {
            return undefined;
          }
          const text = item.episode ?? item.summary;
          return typeof text === "string" && text.trim() !== ""
            ? text
            : undefined;
        })
        .filter((text): text is string => text !== undefined)
        .join("\n");
    },
    async write(scope, entries, until) {
      const first = entries[0];
      if (!first) {
        throw new Error("Empty cloud memory batch");
      }
      const session_id = `yuki-${first.id}`;
      await post(
        "add",
        scope,
        {
          session_id,
          async_mode: false,
          messages: entries.map((e) => ({
            sender_id: owner,
            role: "user",
            timestamp: e.at,
            content: e.text,
          })),
        },
        until,
      );
      return { kind: "pending_extraction", extractionId: session_id };
    },
    async extract(scope, extractionId, until) {
      await post("flush", scope, { session_id: extractionId }, until);
    },
    async close() {},
  };
}
