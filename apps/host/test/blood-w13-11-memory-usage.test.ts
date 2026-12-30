/**
 * Wave 13 W13-11 Parity Test: Memory, Accounting & Subscription Probe
 * (`@yuki/client-transport` real Wire <-> compiled standalone `yuki-server host`).
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { openDatabase } from "../src/db";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object for ${label}`);
  }
  return value;
}

function requireStr(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected string ${label}.${key}`);
  }
  return value;
}

function requireNum(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = obj[key];
  if (typeof value !== "number") {
    throw new TypeError(`Expected number ${label}.${key}`);
  }
  return value;
}

function requireBool(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw new TypeError(`Expected boolean ${label}.${key}`);
  }
  return value;
}

function requireNestedStr(
  value: unknown,
  outerKey: string,
  innerKey: string,
): string {
  const outer = requireRecord(value, outerKey);
  const inner = requireRecord(outer[outerKey], `${outerKey}.${innerKey}`);
  return requireStr(inner, innerKey, `${outerKey}.${innerKey}`);
}

function requireRecordArray(
  value: unknown,
  key: string,
): Record<string, unknown>[] {
  const obj = requireRecord(value, key);
  const raw = obj[key];
  if (!Array.isArray(raw)) {
    throw new TypeError(`Expected array for ${key}`);
  }
  return raw.map((item, idx) => requireRecord(item, `${key}[${String(idx)}]`));
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.filter((part): part is Buffer => Buffer.isBuffer(part)),
    ).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return undefined;
}

interface RealWireClient {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  close(): void;
}

function connectRealWire(url: string): RealWireClient {
  let state = initialWireState();
  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  let resolveHello: (() => void) | undefined = undefined;
  let rejectHello: ((err: Error) => void) | undefined = undefined;
  const greeted = new Promise<void>((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });

  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        resolveHello?.();
      },
      incompatible: () => {
        rejectHello?.(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        rejectHello?.(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (data) => {
        const text = decodeWsPayload(data);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.once("close", () => {
        events.close();
      });
      ws.on("error", () => {
        ws.close();
      });
      return {
        send: (text: string): void => {
          ws.send(text);
        },
        close: (): void => {
          ws.close();
        },
      };
    },
  });
  wire.connect();

  return {
    wire,
    state: () => state,
    greeted,
    close: () => {
      wire.close();
    },
  };
}

async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
      }, 25);
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: RealWireClient[] = [];
const restoreModes: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const path of restoreModes.splice(0)) {
    try {
      chmodSync(path, 0o700);
    } catch {
      // ignore if already deleted
    }
  }
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      // ignore
    }
  }
  for (const host of hosts.splice(0)) {
    await host.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("W13-11: Memory, Accounting & Subscription Parity", () => {
  it.skipIf(!hasBloodBin)(
    "enforces strict two-project identical-content recall isolation, incremental cursor sync, and truncation bounds without writing the session ledger",
    async () => {
      const dataDir = makeTempDir("ys-w13-mem-");
      const alphaDir = join(dataDir, "alpha-repo");
      const betaDir = join(dataDir, "beta-repo");
      mkdirSync(alphaDir, { recursive: true });
      mkdirSync(betaDir, { recursive: true });
      const host = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: { HOME: dataDir },
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const agRes = await client.wire.call("agents", "create", {
        name: "MemAgent",
        runtime: "codex",
      });
      const pAlphaRes = await client.wire.call("projects", "create", {
        name: "Alpha",
        path: alphaDir,
      });
      const pBetaRes = await client.wire.call("projects", "create", {
        name: "Beta",
        path: betaDir,
      });
      const agentId = requireNestedStr(agRes, "agent", "id");
      const alphaId = requireNestedStr(pAlphaRes, "project", "id");
      const betaId = requireNestedStr(pBetaRes, "project", "id");

      // Seed committed conversations & identical session_entry payloads directly in yuki.sqlite.
      const now = Date.now();
      const identicalShort = JSON.stringify({
        role: "user",
        content: [
          {
            type: "text",
            text: "Shared token obsidian-falcon-42 架构决策黑曜石 password=super_secret_w13",
          },
        ],
      });
      const identicalLong = JSON.stringify({
        role: "assistant",
        content: [
          {
            type: "text",
            text: `LONG_HEAD obsidian-falcon-42 ${"0123456789".repeat(1700)} LONG_TAIL`,
          },
        ],
      });

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        db.prepare(
          `INSERT INTO conversation (id, project_id, kind, name, scope, archived, created_at, updated_at)
           VALUES (?, ?, 'group', 'Alpha Chat', 'project', 0, ?, ?),
                  (?, ?, 'group', 'Beta Chat',  'project', 0, ?, ?)`,
        ).run("conv-a", alphaId, now, now, "conv-b", betaId, now, now);
        db.prepare(
          `INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, usage_seq, created_at, updated_at)
           VALUES ('sess-a', ?, 'conv-a', 'codex', ?, 'chat', 17, 9, ?, ?),
                  ('sess-b', ?, 'conv-b', 'codex', ?, 'chat', 23, 11, ?, ?)`,
        ).run(agentId, alphaDir, now, now, agentId, betaDir, now, now);
        const ins = db.prepare(
          "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
        );
        ins.run("sess-a", 1, "ea-1", identicalShort, now + 1);
        ins.run("sess-a", 2, "ea-2", identicalLong, now + 2);
        ins.run("sess-b", 1, "eb-1", identicalShort, now + 1);
        ins.run("sess-b", 2, "eb-2", identicalLong, now + 2);
      } finally {
        db.close();
      }

      // 1. memory.overview triggers incremental cursor indexing automatically.
      const overview = await client.wire.call("memory", "overview", {});
      expect(overview).toMatchObject({ totalSessions: 2 });

      // 2. Identical content recall stays strictly isolated per project + redacts secrets.
      const searchAlpha = await client.wire.call("memory", "searchSessions", {
        scope: `project:${alphaId}`,
        query: "obsidian-falcon-42",
      });
      const searchBeta = await client.wire.call("memory", "searchSessions", {
        scope: `project:${betaId}`,
        query: "obsidian-falcon-42",
      });
      expect(JSON.stringify(searchAlpha)).not.toContain("super_secret_w13");
      expect(JSON.stringify(searchBeta)).not.toContain("super_secret_w13");
      const alphaHits = requireRecordArray(searchAlpha, "hits");
      const betaHits = requireRecordArray(searchBeta, "hits");
      expect(alphaHits).toHaveLength(2);
      expect(betaHits).toHaveLength(2);
      expect(
        alphaHits.every(
          (h) =>
            h.scope === `project:${alphaId}` && h.sessionId === "conv:conv-a",
        ),
      ).toBe(true);
      expect(
        betaHits.every(
          (h) =>
            h.scope === `project:${betaId}` && h.sessionId === "conv:conv-b",
        ),
      ).toBe(true);

      // Snippet budget bounded even on 17,000+ char event.
      const longHit = alphaHits[0];
      expect(longHit).toBeDefined();
      const longSnippet = longHit
        ? requireStr(longHit, "snippet", "longHit")
        : "";
      expect(longSnippet.length).toBeLessThanOrEqual(190);

      // Cross-project readEvents & readSession are strictly isolated.
      const betaEvId = betaHits[0]
        ? requireNum(betaHits[0], "eventId", "betaHits[0]")
        : 0;
      const alphaEvId = longHit ? requireNum(longHit, "eventId", "longHit") : 0;
      const crossEvents = await client.wire.call("memory", "readEvents", {
        scope: `project:${alphaId}`,
        eventIds: [betaEvId],
      });
      expect(crossEvents).toEqual({ events: [] });

      const boundedEvents = await client.wire.call("memory", "readEvents", {
        scope: `project:${alphaId}`,
        eventIds: [alphaEvId],
        offset: 0,
        limit: 64,
      });
      const boundedList = requireRecordArray(boundedEvents, "events");
      expect(boundedList).toHaveLength(1);
      const ev0 = boundedList[0];
      if (!ev0) {
        throw new Error("missing bounded event");
      }
      expect(requireStr(ev0, "text", "ev0").length).toBe(64);
      expect(requireNum(ev0, "totalLength", "ev0")).toBeGreaterThan(16_000);
      expect(requireBool(ev0, "hasMore", "ev0")).toBe(true);

      await expect(
        client.wire.call("memory", "readSession", {
          scope: `project:${alphaId}`,
          sessionId: "conv:conv-b",
        }),
      ).rejects.toThrow(/not found/iu);

      const paged = await client.wire.call("memory", "readSession", {
        scope: `project:${alphaId}`,
        sessionId: "conv:conv-a",
        fromSeq: 1,
        toSeq: 1,
      });
      expect(paged).toMatchObject({
        hasMore: true,
        truncated: true,
        nextFromSeq: 2,
      });

      // 3. Incremental cursor indexing picks up newly appended session_entry without duplicates.
      const db2 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        db2
          .prepare(
            "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            "sess-a",
            3,
            "ea-3",
            JSON.stringify({
              role: "user",
              content: [
                { type: "text", text: "Incremental cursor cobalt-prism-77" },
              ],
            }),
            now + 5,
          );
      } finally {
        db2.close();
      }
      const incSearch = await client.wire.call("memory", "searchSessions", {
        scope: `project:${alphaId}`,
        query: "cobalt-prism-77",
      });
      expect(requireRecordArray(incSearch, "hits")).toHaveLength(1);

      // 4. PM 166: Even when `memory.logIndexEnabled == "false"`, archiving a conversation inside an
      //    active project immediately hides its already-indexed events while NOT indexing new entries!
      const dbPause = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        dbPause
          .prepare(
            "INSERT INTO setting (key, value, updated_at) VALUES ('memory.logIndexEnabled', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          )
          .run(now + 10);
        dbPause
          .prepare(
            "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            "sess-a",
            4,
            "ea-4-paused",
            JSON.stringify({
              role: "user",
              content: [{ type: "text", text: "Paused amber-unindexed-99" }],
            }),
            now + 11,
          );
      } finally {
        dbPause.close();
      }
      const pausedSearch = await client.wire.call("memory", "searchSessions", {
        scope: `project:${alphaId}`,
        query: "amber-unindexed-99",
      });
      expect(requireRecordArray(pausedSearch, "hits")).toHaveLength(0);

      const dbArchConv = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        dbArchConv
          .prepare("UPDATE conversation SET archived = 1 WHERE id = 'conv-a'")
          .run();
      } finally {
        dbArchConv.close();
      }
      const archConvSearch = await client.wire.call(
        "memory",
        "searchSessions",
        {
          scope: `project:${alphaId}`,
          query: "obsidian-falcon-42",
        },
      );
      expect(requireRecordArray(archConvSearch, "hits")).toHaveLength(0);
      const archConvEvents = await client.wire.call("memory", "readEvents", {
        scope: `project:${alphaId}`,
        eventIds: [alphaEvId],
      });
      expect(archConvEvents).toEqual({ events: [] });

      // 5. Archiving Beta immediately hides it from memory scope access (PM 166).
      await client.wire.call("projects", "update", {
        projectId: betaId,
        archived: true,
      });
      await expect(
        client.wire.call("memory", "readScope", {
          scope: `project:${betaId}`,
        }),
      ).rejects.toThrow(/active project/iu);

      // 6. Verify session ledger in yuki.sqlite was NEVER mutated by memory operations.
      const db3 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const sA = db3
          .prepare(
            "SELECT remote_seq, usage_seq FROM session WHERE id = 'sess-a'",
          )
          .get();
        const sB = db3
          .prepare(
            "SELECT remote_seq, usage_seq FROM session WHERE id = 'sess-b'",
          )
          .get();
        expect(sA).toEqual({ remote_seq: 17, usage_seq: 9 });
        expect(sB).toEqual({ remote_seq: 23, usage_seq: 11 });
      } finally {
        db3.close();
      }
    },
    20_000,
  );

  it.skipIf(!hasBloodBin)(
    "enforces usage cache/provider-cost parity, SQLite rollback & replay zero double-charge, and never mutates session ledger",
    async () => {
      const dataDir = makeTempDir("ys-w13-usage-");
      const mockAcp = new URL("fixtures/mock-acp-agent.mjs", import.meta.url)
        .pathname;
      const host = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: {
          HOME: dataDir,
          YUKI_ACP_COMMAND: process.execPath,
          YUKI_ACP_ARGS: mockAcp,
        },
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const agRes = await client.wire.call("agents", "create", {
        name: "UsageAgent",
        runtime: "claude",
      });
      const agentId = requireNestedStr(agRes, "agent", "id");
      const uprojDir = join(dataDir, "uproj");
      mkdirSync(uprojDir, { recursive: true });
      const projRes = await client.wire.call("projects", "create", {
        name: "UsageProj",
        path: uprojDir,
      });
      const projId = requireNestedStr(projRes, "project", "id");
      const now = Date.now();

      // Seed a session + verify SQLite rollback & (session_id, native_root, thread_id, request_key) replay idempotency.
      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        db.prepare(
          "INSERT INTO conversation (id, project_id, kind, name, scope, archived, created_at, updated_at) VALUES ('conv-u1', ?, 'group', 'UsageChat', 'project', 0, ?, ?)",
        ).run(projId, now, now);
        db.prepare(
          "INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, usage_seq, created_at, updated_at) VALUES ('sess-u1', ?, 'conv-u1', 'claude', ?, 'chat', 12, 12, ?, ?)",
        ).run(agentId, uprojDir, now, now);

        // 1. Rolled-back SQLite transaction MUST leave 0 usage rows.
        db.exec("BEGIN IMMEDIATE");
        db.prepare(
          `INSERT INTO usage (at, session_id, agent_id, provider, model, input, output, cache_read, cache_write, cache_write_1h, total, cache_reported, cost, price_known, provider_cost, status, native_root, thread_id, turn_id, request_key, usage_source)
           VALUES (?, 'sess-u1', ?, 'anthropic', 'claude-sonnet-4-6', 1000, 500, 0, 0, 0, 1500, 0, 0, 0, 0.5, 'ok', 'root-rb', 'root-rb', 't-rb', 'rk-rb', 'live')`,
        ).run(now - 5000, agentId);
        db.exec("ROLLBACK");
        expect(db.prepare("SELECT COUNT(*) AS n FROM usage").get()).toEqual({
          n: 0,
        });

        // 2. Idempotent insert + 3x replay on `(session_id, native_root, thread_id, request_key)` -> ZERO double-charge!
        const replayInsert = db.prepare(
          `INSERT INTO usage (at, session_id, agent_id, provider, model, input, output, cache_read, cache_write, cache_write_1h, total, cache_reported, cost, price_known, provider_cost, status, native_root, thread_id, turn_id, request_key, usage_source)
           VALUES (?, 'sess-u1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, 'ok', 'root-1', 'root-1', ?, ?, 'live')
           ON CONFLICT(session_id, native_root, thread_id, request_key) DO NOTHING`,
        );
        for (let i = 0; i < 3; i += 1) {
          // Row A: authoritative provider_cost=1.25 with cache_read=400k, cache_write=100k, cache_write_1h=40k
          // on date-suffixed catalog model -> cost=1.25, providerCost=1.25, cacheSavings=0.915!
          replayInsert.run(
            now - 2000,
            agentId,
            "anthropic",
            "claude-sonnet-4-5-20250929",
            100_000,
            50_000,
            400_000,
            100_000,
            40_000,
            650_000,
            1.25,
            "turn-a",
            "rk-a",
          );
          // Row B: explicit free provider_cost=0.0 on prefixed+tagged model -> cost=0, priceKnown=true!
          replayInsert.run(
            now - 1000,
            agentId,
            "claude",
            "anthropic/claude-sonnet-4-6:high",
            50_000,
            10_000,
            0,
            0,
            0,
            60_000,
            0,
            "turn-b",
            "rk-b",
          );
          // Row C: unpriced custom model -> unpriced=1 until custom price is set!
          replayInsert.run(
            now - 500,
            agentId,
            "acme",
            "acme-custom-v1",
            200_000,
            100_000,
            0,
            0,
            0,
            300_000,
            null,
            "turn-c",
            "rk-c",
          );
        }
        expect(db.prepare("SELECT COUNT(*) AS n FROM usage").get()).toEqual({
          n: 3,
        });
        // Row D (D-06 Node parity): stale stored_cost=0.125 with price_known=1 & provider_cost=NULL
        // on a model absent from the live catalog MUST remain unpriced (cost=0, unpriced=1)!
        db.prepare(
          `INSERT INTO usage (at, session_id, agent_id, provider, model, input, output, cache_read, cache_write, cache_write_1h, total, cache_reported, cost, price_known, provider_cost, status, native_root, thread_id, turn_id, request_key, usage_source)
           VALUES (?, 'sess-u1', ?, 'meter', 'stored', 100, 50, 0, 0, 0, 150, 0, 0.125, 1, NULL, 'ok', 'root-1', 'root-1', 'turn-d', 'rk-d', 'live')
           ON CONFLICT(session_id, native_root, thread_id, request_key) DO NOTHING`,
        ).run(now - 250, agentId);
        expect(db.prepare("SELECT COUNT(*) AS n FROM usage").get()).toEqual({
          n: 4,
        });
      } finally {
        db.close();
      }

      // Subscribe to live `usage` target and verify exact sections, cacheSavings & zero double-charge.
      const unsubUsage = client.wire.subscribe("usage");
      try {
        await waitUntil(
          () => client.state().targets.usage?.sections.models !== undefined,
          "usage target snapshot",
        );
        const getUsageModels = (): Record<string, unknown>[] => {
          const models = client.state().targets.usage?.sections.models;
          return Array.isArray(models)
            ? models.filter((m): m is Record<string, unknown> => isRecord(m))
            : [];
        };
        const initialModels = getUsageModels();
        expect(initialModels).toHaveLength(4);
        const storedStaleRow = initialModels.find((m) => m.model === "stored");
        expect(storedStaleRow).toMatchObject({
          requests: 1,
          cost: 0,
          unpriced: 1,
          unpricedTokens: 150,
        });
        const sonnetRow = initialModels.find(
          (m) => m.model === "claude-sonnet-4-5-20250929",
        );
        expect(sonnetRow).toMatchObject({
          requests: 1,
          cacheRead: 400_000,
          cacheWrite: 100_000,
          cacheWrite1h: 40_000,
          providerCost: 1.25,
        });
        expect(Number(sonnetRow?.cost)).toBeCloseTo(1.25, 6);
        expect(Number(sonnetRow?.cacheSavings)).toBeCloseTo(0.915, 6);

        const freeRow = initialModels.find(
          (m) => m.model === "anthropic/claude-sonnet-4-6:high",
        );
        expect(freeRow).toMatchObject({
          requests: 1,
          cost: 0,
          providerCost: 0,
          unpriced: 0,
        });

        const unpricedRow = initialModels.find(
          (m) => m.model === "acme-custom-v1",
        );
        expect(unpricedRow).toMatchObject({
          requests: 1,
          unpriced: 1,
          unpricedTokens: 300_000,
        });

        // Set custom price -> immediately re-prices `acme-custom-v1` (200k*10 + 100k*20)/1e6 = 4.0 USD.
        await client.wire.call("usage", "setCustomPrice", {
          provider: "acme",
          model: "acme-custom-v1",
          input: 10,
          output: 20,
        });
        await waitUntil(() => {
          const row = getUsageModels().find(
            (m) => m.model === "acme-custom-v1",
          );
          return row?.unpriced === 0;
        }, "custom price re-pricing push");
        const repriced = getUsageModels().find(
          (m) => m.model === "acme-custom-v1",
        );
        expect(Number(repriced?.cost)).toBeCloseTo(4, 6);

        await client.wire.call("usage", "refreshPricing", {});
        await client.wire.call("usage", "deleteCustomPrice", {
          provider: "acme",
          model: "acme-custom-v1",
        });
      } finally {
        unsubUsage();
      }

      // Verify usage operations NEVER modified `session` cursors or `session_entry`.
      const dbCheck = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        expect(
          dbCheck
            .prepare(
              "SELECT remote_seq, usage_seq FROM session WHERE id = 'sess-u1'",
            )
            .get(),
        ).toEqual({ remote_seq: 12, usage_seq: 12 });
        expect(
          dbCheck
            .prepare(
              "SELECT COUNT(*) AS n FROM session_entry WHERE session_id = 'sess-u1'",
            )
            .get(),
        ).toEqual({ n: 0 });
      } finally {
        dbCheck.close();
      }
    },
    20_000,
  );

  it.skipIf(!hasBloodBin)(
    "reports explicit account-scoped failure when isolated or remote accounts are unreadable and never substitutes the local default account",
    async () => {
      const dataDir = makeTempDir("ys-w13-sub-");
      const probeScript = join(dataDir, "w13-sub-probe.mjs");
      writeFileSync(
        probeScript,
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.argv[2];
const remote = mode === "ssh";
if (remote && process.argv.at(-1)?.includes("YUKI_HANDSHAKE")) {
  process.stdout.write("YUKI_HANDSHAKE\\t/home/quota\\tLinux\\tx86_64\\tquota-box\\tglibc 2.34\\n");
  process.exit(0);
}
const codexHome = process.env.CODEX_HOME;
const isolated = codexHome !== undefined;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\\n");
  if (msg.method === "initialize") {
    send({ result: { protocolVersion: 1, agentCapabilities: { _meta: { lody: { rateLimits: { version: 1, query: true } } } } } });
    continue;
  }
  if (remote) {
    const remoteCmd = process.argv.at(-1) ?? "";
    appendFileSync(${JSON.stringify(join(dataDir, "asked-remote"))}, "1");
    if (remoteCmd.includes("acp-extension-claude")) {
      send({ error: { code: -32000, data: { reason: "unreadable" }, message: "remote-secret@invalid.test" } });
      continue;
    }
    send({
      result: {
        fetchedAtEpochSeconds: 1700000700,
        rateLimits: [{
          scope: { providerId: "acp", accountId: "remote@invalid.test" },
          planName: "pro",
          limitId: "account",
          windows: [{ usedPercent: 77, label: "5h", windowDurationSeconds: 18000, resetsAtEpochSeconds: 1700018700 }]
        }]
      }
    });
    continue;
  }
  if (isolated) {
    appendFileSync(${JSON.stringify(join(dataDir, "asked-isolated"))}, codexHome + "\\n");
    send({
      result: {
        fetchedAtEpochSeconds: 1700000400,
        rateLimits: [{
          scope: { providerId: "acp", accountId: "iso@invalid.test" },
          planName: "team",
          limitId: "account",
          windows: [{ usedPercent: 34, label: "5h", windowDurationSeconds: 18000, resetsAtEpochSeconds: 1700018400 }]
        }]
      }
    });
    continue;
  }
  appendFileSync(${JSON.stringify(join(dataDir, "asked-default"))}, "1");
  send({
    result: {
      fetchedAtEpochSeconds: 1700000100,
      rateLimits: [{
        scope: { providerId: "acp", accountId: "default@invalid.test" },
        planName: "plus",
        limitId: "account",
        windows: [{ usedPercent: 12, label: "5h", windowDurationSeconds: 18000, resetsAtEpochSeconds: 1700018100 }]
      }]
    }
  });
}
`,
      );
      for (const name of [
        "acp-extension-codex",
        "acp-extension-claude",
        "ssh",
      ]) {
        writeFileSync(
          join(dataDir, name),
          `#!/bin/sh\nexec "${process.execPath}" "${probeScript}" ${name === "ssh" ? "ssh" : name} "$@"\n`,
          { mode: 0o700 },
        );
      }

      const host = await launchStandaloneBloodHost({
        dataDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: { HOME: dataDir, PATH: dataDir, OPENAI_API_KEY: "local-only-key" },
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const refreshOne = async (
        machineId: string,
        source: string,
        profileId?: string,
      ): Promise<Record<string, unknown>> => {
        const res = await client.wire.call("subscription", "refresh", {
          machineId,
          source,
          ...(profileId === undefined ? {} : { profileId }),
          force: true,
        });
        expect(JSON.stringify(res)).not.toContain("@invalid.test");
        const list = requireRecordArray(
          res,
          profileId === undefined ? "readings" : "profileReadings",
        );
        const found = list.find(
          (item) =>
            item.source === source &&
            (profileId === undefined || item.profileId === profileId),
        );
        if (!found) {
          throw new Error(
            `missing reading for ${machineId}/${source}/${profileId ?? "default"}`,
          );
        }
        return found;
      };

      // 1. Prime local default account (`usedRatio: 0.12`, `resetsAt: 1700018100000`, `plan: "plus"`).
      const localDefault = await refreshOne("primary", "codex");
      expect(localDefault).toMatchObject({
        status: "ok",
        plan: "plus",
        sampledAt: 1_700_000_100_000,
        pools: [
          {
            windows: [
              {
                usedRatio: 0.12,
                durationMs: 18_000_000,
                resetsAt: 1_700_018_100_000,
              },
            ],
          },
        ],
      });
      expect(readFileSync(join(dataDir, "asked-default"), "utf8")).toBe("1");

      // 2. Healthy isolated local profile gets its OWN distinct quota (`0.34`, `plan: "team"`).
      const pOk = await client.wire.call("runtimeProfiles", "create", {
        runtime: "codex",
        label: "IsolatedOk",
      });
      const okProfId = requireNestedStr(pOk, "profile", "id");
      expect(await refreshOne("primary", "codex", okProfId)).toMatchObject({
        profileId: okProfId,
        status: "ok",
        plan: "team",
        pools: [
          { windows: [{ usedRatio: 0.34, resetsAt: 1_700_018_400_000 }] },
        ],
      });

      // 3. Isolated local profile with unreadable directory (`chmod 000`) reports explicit
      //    account-scoped `unreadable` failure and NEVER invokes default or substitutes `0.12`!
      const pUnreadable = await client.wire.call("runtimeProfiles", "create", {
        runtime: "codex",
        label: "UnreadableDir",
      });
      const unreadProfId = requireNestedStr(pUnreadable, "profile", "id");
      const unreadHome = join(
        dataDir,
        "agent-profiles",
        "codex",
        unreadProfId,
        "home",
      );
      chmodSync(unreadHome, 0o000);
      restoreModes.push(unreadHome);
      expect(await refreshOne("primary", "codex", unreadProfId)).toMatchObject({
        profileId: unreadProfId,
        status: "error",
        reason: "unreadable",
        pools: [],
      });

      // 4. Isolated local profile with missing directory reports `credentials_missing` (pools: []).
      const pMissing = await client.wire.call("runtimeProfiles", "create", {
        runtime: "codex",
        label: "MissingDir",
      });
      const missProfId = requireNestedStr(pMissing, "profile", "id");
      rmSync(join(dataDir, "agent-profiles", "codex", missProfId, "home"), {
        recursive: true,
        force: true,
      });
      expect(await refreshOne("primary", "codex", missProfId)).toMatchObject({
        profileId: missProfId,
        status: "unavailable",
        reason: "credentials_missing",
        pools: [],
      });

      // 5. Remote SSH machine: offline & unreadable remote source & remote isolated profile
      //    ALL report explicit account-scoped failures and NEVER substitute local default `0.12`!
      const sshAdd = await client.wire.call("sshHosts", "add", {
        host: "remote-quota.invalid",
      });
      const remoteHostId = requireNestedStr(sshAdd, "host", "id");
      const remoteMachineId = requireNestedStr(sshAdd, "host", "machineId");
      // Seed a remote isolated profile row for the SSH machine, then test both online and offline!
      const remProfId = "prof-remote-w13";
      const dbInit = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const ts = Date.now();
        dbInit
          .prepare(
            "INSERT INTO runtime_profile (id, machine_id, runtime, label, shared_host_assets, created_at, updated_at) VALUES (?, ?, 'codex', 'RemoteProfile', 0, ?, ?)",
          )
          .run(remProfId, remoteMachineId, ts, ts);
      } finally {
        dbInit.close();
      }
      client.wire.subscribe("sshHosts");
      expect(
        await client.wire.call("sshHosts", "connect", { hostId: remoteHostId }),
      ).toMatchObject({
        host: { connection: { status: "connecting", stage: "connecting" } },
      });
      await waitUntil(() => {
        const list: unknown = client.state().targets.sshHosts?.sections.list;
        if (!Array.isArray(list)) {
          return false;
        }
        const row: unknown = list.find(
          (item: unknown) => isRecord(item) && item.id === remoteHostId,
        );
        return (
          isRecord(row) &&
          isRecord(row.connection) &&
          row.connection.status === "connected"
        );
      }, "remote ssh host connected");

      // Online remote claude returns unreadable -> explicit `unreadable`, NEVER local default!
      expect(await refreshOne(remoteMachineId, "claude")).toMatchObject({
        source: "claude",
        status: "error",
        reason: "unreadable",
        pools: [],
      });
      // Online remote codex returns its own distinct quota (`0.77`, `resetsAt: 1700018700000`).
      expect(await refreshOne(remoteMachineId, "codex")).toMatchObject({
        source: "codex",
        status: "ok",
        plan: "pro",
        pools: [
          { windows: [{ usedRatio: 0.77, resetsAt: 1_700_018_700_000 }] },
        ],
      });
      // Online remote isolated profile -> explicit `usage_unsupported` (pools: []), NEVER local default `0.12` OR remote default `0.77`!
      expect(
        await refreshOne(remoteMachineId, "codex", remProfId),
      ).toMatchObject({
        profileId: remProfId,
        status: "unavailable",
        reason: "usage_unsupported",
        pools: [],
      });

      // Disconnect remote host, expire floor on remote profile, and re-probe -> explicit `machine_offline`, NEVER local default!
      await client.wire.call("sshHosts", "disconnect", {
        hostId: remoteHostId,
      });
      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        db.prepare(
          "UPDATE subscription_machine_cache SET readings_json=json_set(readings_json,'$[2].askedAt',1) WHERE machine_id=?",
        ).run(remoteMachineId);
      } finally {
        db.close();
      }
      expect(
        await refreshOne(remoteMachineId, "codex", remProfId),
      ).toMatchObject({
        profileId: remProfId,
        status: "error",
        reason: "machine_offline",
        pools: [],
      });

      // Local default was asked ONLY ONCE across the entire test (NEVER silently reused for any failed isolated/remote probe!).
      expect(readFileSync(join(dataDir, "asked-default"), "utf8")).toBe("1");
    },
    20_000,
  );
});
