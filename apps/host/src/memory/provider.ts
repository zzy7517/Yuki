export interface Entry {
  id: string;
  at: number;
  text: string;
}
export interface Provider {
  read(scope: string, query: string, signal: AbortSignal): Promise<string>;
  write(scope: string, entries: Entry[]): Promise<string | void>;
  flush?(scope: string, sessionId: string): Promise<void>;
  close(): Promise<void>;
}

export function objectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    until: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    until.throwIfAborted();
    const response = await request(
      `https://api.evermind.ai/api/v2/memory/${path}`,
      {
        method: "POST",
        redirect: "error",
        signal: until,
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
        .map((item: unknown) =>
          objectValue(item) ? (item.episode ?? item.summary) : undefined,
        )
        .filter((text): text is string => typeof text === "string")
        .join("\n");
    },
    async write(scope, entries) {
      const until = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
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
      return session_id;
    },
    async flush(scope, sessionId) {
      const until = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      await post("flush", scope, { session_id: sessionId }, until);
    },
    async close() {},
  };
}
