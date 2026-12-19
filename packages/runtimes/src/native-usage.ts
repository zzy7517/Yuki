// Run on the execution machine. Only this projection may leave it. A context
// reading is never a charge. Codex input includes cache and output includes reasoning.
import type { Session, TokenTotals } from "@botiverse/oar";
import { createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface NativeUsage {
  thread: string;
  parent: string | null;
  turn: string | null;
  key: string;
  checkpoint?: string;
  source: "response" | "last" | "delta";
  at: number;
  model: string | null;
  tokens: TokenTotals;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === "object" ? (value as Fields) : {};
const name = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 512
    ? value
    : null;

function counts(raw: unknown): TokenTotals | undefined {
  const v = fields(raw);
  const {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cacheRead,
    cache_write_input_tokens: cacheWrite,
    reasoning_output_tokens: reasoning,
  } = v;
  const valid = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (
    !valid(input) ||
    !valid(output) ||
    !valid(cacheRead ?? 0) ||
    !valid(cacheWrite ?? 0) ||
    !valid(reasoning ?? 0) ||
    Number(cacheRead ?? 0) + Number(cacheWrite ?? 0) > input
  ) {
    return;
  }
  return {
    input,
    output,
    ...(valid(cacheRead) && { cacheRead }),
    ...(valid(cacheWrite) && { cacheWrite }),
    ...(valid(reasoning) && { reasoning }),
  };
}

function difference(a: TokenTotals, b?: TokenTotals): TokenTotals {
  if (!b) {
    return a;
  }
  const delta = (key: keyof TokenTotals): number =>
    Math.max(0, (a[key] ?? 0) - (b[key] ?? 0));
  return {
    input: delta("input"),
    output: delta("output"),
    ...(a.cacheRead !== undefined && { cacheRead: delta("cacheRead") }),
    ...(a.cacheWrite !== undefined && { cacheWrite: delta("cacheWrite") }),
    ...(a.reasoning !== undefined && { reasoning: delta("reasoning") }),
  };
}

function same(a: TokenTotals, b: TokenTotals): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    (["cacheRead", "cacheWrite", "reasoning"] as const).every(
      (k) => a[k] === undefined || b[k] === undefined || a[k] === b[k],
    )
  );
}

// The two counters have different domains. Compaction can advance
// thread_token_usage without advancing token_count. Pair *observations* one
// for one within a turn, never collapse responses with identical counts.
export async function codexRequests(
  file: string,
  thread: string,
  parent: string | null,
): Promise<NativeUsage[]> {
  const responses = new Map<string, NativeUsage>();
  const checkpoints = new Map<string, NativeUsage>();
  const compacted = new Set<string>();
  const models = new Map<string, string>();
  let turn: string | null = null;
  let model: string | null = null;
  let previous: TokenTotals | undefined;
  let epoch = 0;
  let owned = false;
  let sessionId = thread;
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    // Skip conversation, tools and output before decoding JSON.
    if (
      !/"type"\s*:\s*"(session_meta|turn_context|token_usage_record|compacted|event_msg)"/.test(
        line.slice(0, 256),
      )
    ) {
      continue;
    }
    if (
      line.slice(0, 256).includes('"event_msg"') &&
      !/"type"\s*:\s*"(token_count|task_started|thread_settings_applied)"/.test(
        line.slice(0, 512),
      )
    ) {
      continue;
    }
    let row: Fields;
    try {
      row = fields(JSON.parse(line));
    } catch {
      continue;
    }
    const p = fields(row.payload);
    if (row.type === "session_meta") {
      if (p.id !== thread) {
        return [];
      }
      const spawn = fields(fields(fields(p.source).subagent).thread_spawn);
      const declared = name(spawn.parent_thread_id) ?? name(p.parent_thread_id);
      if (parent && declared && declared !== parent) {
        return [];
      }
      sessionId = name(p.session_id) ?? thread;
      owned = true;
      continue;
    }
    if (!owned) {
      continue;
    }
    if (
      row.type === "turn_context" ||
      (row.type === "event_msg" &&
        (p.type === "task_started" || p.type === "thread_settings_applied"))
    ) {
      turn = name(p.turn_id) ?? turn;
      model = name(p.model) ?? name(fields(p.settings).model) ?? model;
      if (turn && model) {
        models.set(turn, model);
      }
      continue;
    }
    const at = Date.parse(String(row.timestamp));
    if (!Number.isFinite(at)) {
      continue;
    }
    if (row.type === "token_usage_record" || row.type === "compacted") {
      const record =
        row.type === "compacted" ? fields(p.latest_token_usage_record) : p;
      const response = name(record.response_id);
      const tokens = counts(record.usage);
      if (
        !tokens ||
        !response ||
        (record.thread_id && record.thread_id !== thread) ||
        (!record.thread_id &&
          record.session_id &&
          record.session_id !== sessionId)
      ) {
        continue;
      }
      if (row.type === "compacted") {
        if (response !== p.compaction_response_id) {
          continue;
        }
        compacted.add(response);
      }
      if (responses.has(response)) {
        continue;
      }
      const id = name(record.turn_id) ?? turn;
      responses.set(response, {
        key: "response:" + response,
        source: "response",
        thread,
        parent,
        turn: id,
        model: name(record.model) ?? (id && models.get(id)) ?? model,
        at,
        tokens,
      });
      continue;
    }
    if (row.type !== "event_msg" || p.type !== "token_count") {
      continue;
    }
    const info = fields(p.info);
    const total = counts(info.total_token_usage);
    const last = counts(info.last_token_usage);
    if (!total) {
      continue;
    }
    if (previous && same(previous, total)) {
      continue;
    }
    if (
      previous &&
      (total.input < previous.input ||
        total.output < previous.output ||
        (last && same(last, total) && last.input + last.output > 0))
    ) {
      epoch++;
      previous = undefined;
    }
    const tokens = last ?? difference(total, previous);
    previous = total;
    // Restored histories can carry a zero-last snapshot of the parent's usage.
    if (tokens.input + tokens.output === 0) {
      continue;
    }
    const key = JSON.stringify([
      "count",
      epoch,
      turn,
      total.input,
      total.output,
    ]);
    checkpoints.set(key, {
      key,
      source: last ? "last" : "delta",
      at,
      thread,
      parent,
      turn,
      model,
      tokens,
    });
  }
  for (const [response, request] of responses) {
    if (compacted.has(response)) {
      continue;
    }
    for (const [key, count] of checkpoints) {
      if (request.turn !== count.turn || !same(request.tokens, count.tokens)) {
        continue;
      }
      request.checkpoint = key;
      checkpoints.delete(key);
      break;
    }
  }
  // A checkpoint with no last value can cover several named responses.
  // Keep just its residual. Explicit compactions use a separate counter.
  for (const [response, request] of responses) {
    if (request.checkpoint || compacted.has(response)) {
      continue;
    }
    for (const [key, count] of checkpoints) {
      if (count.source !== "delta" || request.turn !== count.turn) {
        continue;
      }
      const a = count.tokens,
        b = request.tokens;
      if (
        a.input < b.input ||
        a.output < b.output ||
        (a.cacheRead ?? 0) < (b.cacheRead ?? 0) ||
        (a.cacheWrite ?? 0) < (b.cacheWrite ?? 0)
      ) {
        continue;
      }
      const rest = difference(a, b);
      if ((rest.cacheRead ?? 0) + (rest.cacheWrite ?? 0) > rest.input) {
        continue;
      }
      if (!rest.input && !rest.output) {
        checkpoints.delete(key);
      } else {
        count.tokens = rest;
      }
      break;
    }
  }
  return [...responses.values(), ...checkpoints.values()].sort(
    (a, b) => a.at - b.at,
  );
}

type OpenSession = Pick<Session, "id" | "graph" | "nativeSessionFile">;

/** A missing index, old CLI, retired session or unreadable child is normal.
 * Only traverse edges reachable from the exact root. No directory or time scan. */
export async function nativeUsage(
  runtime: string,
  root: string,
  session?: OpenSession,
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
): Promise<NativeUsage[]> {
  if (runtime !== "codex" || !root || (session && session.id !== root)) {
    return [];
  }
  const paths = new Map<string, string>();
  const parents = new Map<string, string | null>([[root, null]]);
  const edges = session?.graph?.().edges ?? [];
  const file = await session?.nativeSessionFile?.().catch(() => null);
  if (file) {
    paths.set(root, file);
  }
  const index = join(home, "state_5.sqlite");
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    if (existsSync(index)) {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(index, { readOnly: true });
    }
    for (const [id] of parents) {
      for (const edge of edges) {
        if (edge.parent === id && !parents.has(edge.child))
          parents.set(edge.child, id);
      }
      if (!db) {
        continue;
      }
      if (!paths.has(id)) {
        const path = db
          .prepare("SELECT rollout_path FROM threads WHERE id = ?")
          .get(id)?.rollout_path;
        if (typeof path === "string") {
          paths.set(id, path);
        }
      }
      try {
        for (const row of db
          .prepare(
            "SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?",
          )
          .all(id)) {
          const child = name(row.child_thread_id);
          if (child && !parents.has(child)) {
            parents.set(child, id);
          }
        }
      } catch {
        /* older index without spawn edges */
      }
    }
  } catch {
    /* the runtime's own locator can still resolve the root */
  } finally {
    db?.close();
  }
  const result: NativeUsage[] = [];
  for (const [thread, path] of paths) {
    const requests = await codexRequests(
      path,
      thread,
      parents.get(thread) ?? null,
    ).catch(() => []);
    for (const request of requests) {
      result.push(request);
    }
  }
  return result;
}
