/**
 * SQLite stores for paired relay devices and mutating RPC idempotency (`mutation_dedup`).
 */
import { createHash } from "node:crypto";
import type { Row, Store } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";

export interface PairedDeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly pubKeyB64: string;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  readonly revokedAt: number | null;
}

const DEVICE_COLUMNS =
  "id, name, pub_key, created_at, last_seen_at, revoked_at";

function deviceOf(row: Row): PairedDeviceRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    pubKeyB64: String(row.pub_key),
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  };
}

export class PairedDevices {
  readonly #store: Store;
  readonly #now: () => number;

  constructor(store: Store, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  list(): PairedDeviceRecord[] {
    return this.#store
      .all(
        `SELECT ${DEVICE_COLUMNS} FROM paired_device ORDER BY created_at DESC`,
      )
      .map(deviceOf);
  }

  active(): PairedDeviceRecord[] {
    return this.#store
      .all(
        `SELECT ${DEVICE_COLUMNS} FROM paired_device WHERE revoked_at IS NULL ORDER BY created_at DESC`,
      )
      .map(deviceOf);
  }

  get(id: string): PairedDeviceRecord | undefined {
    const row = this.#store.get(
      `SELECT ${DEVICE_COLUMNS} FROM paired_device WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : deviceOf(row);
  }

  register(input: {
    id: string;
    name: string;
    pubKeyB64: string;
  }): PairedDeviceRecord {
    const existing = this.get(input.id);
    if (existing !== undefined) {
      throw new Refusal(
        existing.revokedAt !== null
          ? "device_revoked"
          : "device_already_paired",
        existing.revokedAt !== null
          ? `Device ${input.id} was revoked and cannot be re-registered`
          : `Device ${input.id} is already registered`,
      );
    }
    const now = this.#now();
    this.#store.run(
      `INSERT INTO paired_device (id, name, pub_key, created_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      input.id,
      input.name,
      input.pubKeyB64,
      now,
      now,
    );
    return {
      id: input.id,
      name: input.name,
      pubKeyB64: input.pubKeyB64,
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
  }

  touch(id: string): void {
    this.#store.run(
      "UPDATE paired_device SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL",
      this.#now(),
      id,
    );
  }

  revoke(id: string): boolean {
    const now = this.#now();
    const res = this.#store.run(
      "UPDATE paired_device SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      now,
      id,
    );
    return res.changes > 0;
  }
}

/** Default 24-hour retention for mutating RPC idempotency records. */
const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Deduplicates mutating Wire calls (`tasks.create`, `tasks.rerun`, etc.) keyed by an optional
 * client-supplied `clientMutationId`. Replays with matching payload return the stored result;
 * replays with a different payload are refused with `mutation_id_conflict`.
 */
export class MutationDedup {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #inFlight = new Map<
    string,
    {
      readonly op: string;
      readonly payloadHash: string;
      readonly promise: Promise<unknown>;
    }
  >();

  constructor(
    store: Store,
    options: { now?: () => number; ttlMs?: number } = {},
  ) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? DEFAULT_DEDUP_TTL_MS;
  }

  /** Same device across SSH and Relay, distinct namespace for every other peer. */
  key(id: string | undefined, deviceId?: string): string | undefined {
    if (id === undefined || deviceId === undefined) {
      return id;
    }
    this.#validateId(id);
    return this.#hash([deviceId, id]);
  }

  sweep(): void {
    this.#store.run(
      "DELETE FROM mutation_dedup WHERE expires_at <= ?",
      this.#now(),
    );
  }

  /**
   * Run `work` once per `(id, op)` and cache its JSON result. When `id` is undefined, runs
   * `work` directly with no deduplication.
   */
  runSync<T>(
    id: string | undefined,
    op: string,
    payload: unknown,
    work: () => T,
  ): T {
    if (id === undefined) {
      return work();
    }
    this.#validateId(id);
    const hash = this.#hash(payload);
    const cached = this.#lookup<T>(id, op, hash);
    if (cached !== undefined) {
      return cached;
    }
    const result = work();
    this.#save(id, op, hash, result);
    return result;
  }

  async runAsync<T>(
    id: string | undefined,
    op: string,
    payload: unknown,
    work: () => Promise<T>,
  ): Promise<T> {
    if (id === undefined) {
      return work();
    }
    this.#validateId(id);
    const hash = this.#hash(payload);
    const cached = this.#lookup<T>(id, op, hash);
    if (cached !== undefined) {
      return cached;
    }

    const existing = this.#inFlight.get(id);
    if (existing !== undefined) {
      if (existing.op !== op || existing.payloadHash !== hash) {
        throw new Refusal(
          "mutation_id_conflict",
          `clientMutationId ${id} was already used for a different request`,
        );
      }
      return (await existing.promise) as T;
    }

    const promise = (async (): Promise<T> => {
      const result = await work();
      this.#save(id, op, hash, result);
      return result;
    })();
    this.#inFlight.set(id, { op, payloadHash: hash, promise });
    try {
      return await promise;
    } finally {
      if (this.#inFlight.get(id)?.promise === promise) {
        this.#inFlight.delete(id);
      }
    }
  }

  #validateId(id: string): void {
    if (id === "" || id.length > 128) {
      throw new Refusal(
        "bad_mutation_id",
        "clientMutationId must be 1 to 128 characters",
      );
    }
  }

  #hash(payload: unknown): string {
    return createHash("sha256")
      .update(JSON.stringify(payload ?? null))
      .digest("hex");
  }

  #lookup<T>(id: string, op: string, payloadHash: string): T | undefined {
    const row = this.#store.get(
      "SELECT op, payload_hash, response_json, expires_at FROM mutation_dedup WHERE id = ?",
      id,
    );
    if (row === undefined) {
      return undefined;
    }
    if (Number(row.expires_at) <= this.#now()) {
      this.#store.run("DELETE FROM mutation_dedup WHERE id = ?", id);
      return undefined;
    }
    if (String(row.op) !== op || String(row.payload_hash) !== payloadHash) {
      throw new Refusal(
        "mutation_id_conflict",
        `clientMutationId ${id} was already used for a different request`,
      );
    }
    return JSON.parse(String(row.response_json)) as T;
  }

  #save(id: string, op: string, payloadHash: string, result: unknown): void {
    const now = this.#now();
    this.#store.run(
      `INSERT OR IGNORE INTO mutation_dedup (id, op, payload_hash, response_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      op,
      payloadHash,
      JSON.stringify(result),
      now,
      now + this.#ttlMs,
    );
  }
}
