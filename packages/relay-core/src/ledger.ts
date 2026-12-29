/**
 * Minimal zero-payload SQLite store for the single-node Yuki Relay.
 *
 * Stores ONLY host public identity metadata and SHA-256 hashes of invite/resume credentials —
 * never message contents, attachments, or plaintext tokens.
 */
import { transport } from "@yuki/native/transport";
import { isRecord } from "@yuki/json";
import { RELAY_LIMITS } from "@yuki/relay-contract";

export interface StoredHost {
  readonly relayHostId: string;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
  readonly relayEpoch: number;
  readonly registeredAt: number;
  readonly lastSeenAt: number;
}

export type CredentialVerification =
  | {
      readonly ok: true;
      readonly kind: "invite";
    }
  | {
      readonly ok: true;
      readonly kind: "resume";
      readonly deviceId: string;
      readonly acceptedAs: "current" | "grace";
      readonly expiresAt: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

interface HostRow {
  readonly relay_host_id: string;
  readonly host_x25519_pub: string;
  readonly host_ed25519_pub: string;
  readonly relay_epoch: number;
  readonly registered_at: number;
  readonly last_seen_at: number;
}

interface DeviceCredentialRow {
  readonly device_id: string;
  readonly current_hash: string;
  readonly current_expires_at: number;
  readonly grace_hash: string | null;
  readonly grace_expires_at: number | null;
  readonly last_req_id: string | null;
  readonly revoked_at: number | null;
}

interface InviteRow {
  readonly invite_hash: string;
  readonly expires_at: number;
  readonly uses_left: number;
  readonly cooldown_until: number;
}

function hostRow(value: unknown): value is HostRow {
  return (
    isRecord(value) &&
    typeof value.relay_host_id === "string" &&
    typeof value.host_x25519_pub === "string" &&
    typeof value.host_ed25519_pub === "string" &&
    typeof value.relay_epoch === "number" &&
    typeof value.registered_at === "number" &&
    typeof value.last_seen_at === "number"
  );
}
function credentialRow(value: unknown): value is DeviceCredentialRow {
  return (
    isRecord(value) &&
    typeof value.device_id === "string" &&
    typeof value.current_hash === "string" &&
    typeof value.current_expires_at === "number" &&
    (value.grace_hash === null || typeof value.grace_hash === "string") &&
    (value.grace_expires_at === null ||
      typeof value.grace_expires_at === "number") &&
    (value.last_req_id === null || typeof value.last_req_id === "string") &&
    (value.revoked_at === null || typeof value.revoked_at === "number")
  );
}
function inviteRow(value: unknown): value is InviteRow {
  return (
    isRecord(value) &&
    typeof value.invite_hash === "string" &&
    typeof value.expires_at === "number" &&
    typeof value.uses_left === "number" &&
    typeof value.cooldown_until === "number"
  );
}

type Value = string | number | null;

export interface RelayDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...values: Value[]): unknown;
    run(...values: Value[]): { changes: number | bigint };
  };
  close(): void;
}

export class RelayLedger {
  readonly #db: RelayDatabase;
  readonly #now: () => number;

  constructor(db: RelayDatabase, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS hosts (
        relay_host_id TEXT PRIMARY KEY,
        host_x25519_pub TEXT NOT NULL,
        host_ed25519_pub TEXT NOT NULL,
        relay_epoch INTEGER NOT NULL DEFAULT 1,
        registered_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invites (
        invite_hash TEXT PRIMARY KEY,
        relay_host_id TEXT NOT NULL REFERENCES hosts(relay_host_id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        uses_left INTEGER NOT NULL,
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_credentials (
        relay_host_id TEXT NOT NULL REFERENCES hosts(relay_host_id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        current_hash TEXT NOT NULL,
        current_expires_at INTEGER NOT NULL,
        grace_hash TEXT,
        grace_expires_at INTEGER,
        last_req_id TEXT,
        revoked_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (relay_host_id, device_id)
      );

      CREATE INDEX IF NOT EXISTS idx_device_cred_hash
        ON device_credentials(relay_host_id, current_hash);
      CREATE INDEX IF NOT EXISTS idx_device_grace_hash
        ON device_credentials(relay_host_id, grace_hash);
    `);
  }

  close(): void {
    this.#db.close();
  }

  getHost(relayHostId: string): StoredHost | undefined {
    const row = this.#db
      .prepare(
        "SELECT relay_host_id, host_x25519_pub, host_ed25519_pub, relay_epoch, registered_at, last_seen_at FROM hosts WHERE relay_host_id = ?",
      )
      .get(relayHostId);
    if (row !== undefined && !hostRow(row)) {
      throw new TypeError("Invalid stored Relay host");
    }
    if (row === undefined) {
      return undefined;
    }
    return {
      relayHostId: row.relay_host_id,
      hostX25519PubB64: row.host_x25519_pub,
      hostEd25519PubB64: row.host_ed25519_pub,
      relayEpoch: row.relay_epoch,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  /**
   * Register or touch a host. Refuses if the same `relayHostId` presents different keys.
   */
  upsertHost(input: {
    relayHostId: string;
    hostX25519PubB64: string;
    hostEd25519PubB64: string;
    relayEpoch: number;
  }): StoredHost {
    const now = this.#now();
    const existing = this.getHost(input.relayHostId);
    if (existing !== undefined) {
      if (
        existing.hostX25519PubB64 !== input.hostX25519PubB64 ||
        existing.hostEd25519PubB64 !== input.hostEd25519PubB64
      ) {
        throw new Error("host_key_mismatch");
      }
      const nextEpoch = Math.max(existing.relayEpoch, input.relayEpoch);
      this.#db
        .prepare(
          "UPDATE hosts SET last_seen_at = ?, relay_epoch = ? WHERE relay_host_id = ?",
        )
        .run(now, nextEpoch, input.relayHostId);
      return { ...existing, lastSeenAt: now, relayEpoch: nextEpoch };
    }
    this.#db
      .prepare(
        "INSERT INTO hosts (relay_host_id, host_x25519_pub, host_ed25519_pub, relay_epoch, registered_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.relayHostId,
        input.hostX25519PubB64,
        input.hostEd25519PubB64,
        Math.max(1, input.relayEpoch),
        now,
        now,
      );
    return {
      relayHostId: input.relayHostId,
      hostX25519PubB64: input.hostX25519PubB64,
      hostEd25519PubB64: input.hostEd25519PubB64,
      relayEpoch: Math.max(1, input.relayEpoch),
      registeredAt: now,
      lastSeenAt: now,
    };
  }

  createInvite(input: {
    relayHostId: string;
    inviteTokenHash: string;
    expiresAt: number;
    maxUses: number;
  }): void {
    const now = this.#now();
    this.#db
      .prepare(
        "DELETE FROM invites WHERE relay_host_id = ? AND expires_at <= ?",
      )
      .run(input.relayHostId, now);
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO invites (invite_hash, relay_host_id, expires_at, uses_left, cooldown_until, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      )
      .run(
        input.inviteTokenHash,
        input.relayHostId,
        input.expiresAt,
        Math.max(1, Math.min(input.maxUses, RELAY_LIMITS.inviteMaxUses)),
        now,
      );
  }

  /**
   * Idempotent credential install with current + grace overlap.
   * Re-sending the same `reqId` returns the committed expiry without rotating twice.
   * Refuses to re-activate or overwrite a revoked device.
   */
  installCredential(input: {
    relayHostId: string;
    deviceId: string;
    reqId: string;
    resumeTokenHash: string;
    expiresAt: number;
    graceMs?: number;
  }):
    | { committed: true; expiresAt: number }
    | { committed: false; expiresAt: number; error: string } {
    const now = this.#now();
    const existing = this.#db
      .prepare(
        `SELECT device_id, current_hash, current_expires_at, grace_hash, grace_expires_at, last_req_id, revoked_at
         FROM device_credentials
         WHERE relay_host_id = ? AND device_id = ?`,
      )
      .get(input.relayHostId, input.deviceId);
    if (existing !== undefined && !credentialRow(existing)) {
      throw new TypeError("Invalid stored Relay credential");
    }

    if (existing !== undefined && existing.revoked_at !== null) {
      return {
        committed: false,
        expiresAt: 0,
        error: "device_revoked",
      };
    }

    if (existing !== undefined && existing.last_req_id === input.reqId) {
      return {
        committed: true,
        expiresAt: existing.current_expires_at,
      };
    }

    const graceTtl = input.graceMs ?? RELAY_LIMITS.graceTtlMs;
    const sameHash =
      existing !== undefined && existing.current_hash === input.resumeTokenHash;
    let graceHash: string | null = null;
    let graceExpiresAt: number | null = null;
    if (sameHash) {
      if (
        existing.grace_hash !== null &&
        existing.grace_expires_at !== null &&
        existing.grace_expires_at > now
      ) {
        graceHash = existing.grace_hash;
        graceExpiresAt = existing.grace_expires_at;
      }
    } else if (
      existing !== undefined &&
      existing.current_hash !== "" &&
      existing.current_expires_at > now
    ) {
      graceHash = existing.current_hash;
      graceExpiresAt = Math.min(existing.current_expires_at, now + graceTtl);
    }

    const res = this.#db
      .prepare(
        `INSERT INTO device_credentials
          (relay_host_id, device_id, current_hash, current_expires_at, grace_hash, grace_expires_at, last_req_id, revoked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(relay_host_id, device_id) DO UPDATE SET
          current_hash = excluded.current_hash,
          current_expires_at = excluded.current_expires_at,
          grace_hash = excluded.grace_hash,
          grace_expires_at = excluded.grace_expires_at,
          last_req_id = excluded.last_req_id,
          updated_at = excluded.updated_at
         WHERE device_credentials.revoked_at IS NULL`,
      )
      .run(
        input.relayHostId,
        input.deviceId,
        input.resumeTokenHash,
        input.expiresAt,
        graceHash,
        graceExpiresAt,
        input.reqId,
        now,
      );
    if (Number(res.changes) === 0) {
      return {
        committed: false,
        expiresAt: 0,
        error: "device_revoked",
      };
    }
    return { committed: true, expiresAt: input.expiresAt };
  }

  revokeDevice(relayHostId: string, deviceId: string): boolean {
    if (this.getHost(relayHostId) === undefined) {
      return false;
    }
    const now = this.#now();
    const res = this.#db
      .prepare(
        `INSERT INTO device_credentials
          (relay_host_id, device_id, current_hash, current_expires_at, grace_hash, grace_expires_at, last_req_id, revoked_at, updated_at)
         VALUES (?, ?, '', 0, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(relay_host_id, device_id) DO UPDATE SET
          grace_hash = NULL,
          grace_expires_at = NULL,
          revoked_at = excluded.revoked_at,
          updated_at = excluded.updated_at
         WHERE device_credentials.revoked_at IS NULL`,
      )
      .run(relayHostId, deviceId, now, now);
    return Number(res.changes) > 0;
  }

  /**
   * Sweep expired invites and expired device credentials that have no remaining valid grace window.
   * Revoked tombstones are retained for `resumeTtlMs` so late pairing/install replays remain blocked.
   */
  sweepExpired(now: number = this.#now()): {
    readonly invites: number;
    readonly credentials: number;
  } {
    const inviteRes = this.#db
      .prepare("DELETE FROM invites WHERE expires_at <= ?")
      .run(now);
    const tombstoneCutoff = now - RELAY_LIMITS.resumeTtlMs;
    const credRes = this.#db
      .prepare(
        `DELETE FROM device_credentials
         WHERE current_expires_at <= ?
           AND (grace_expires_at IS NULL OR grace_expires_at <= ?)
           AND (revoked_at IS NULL OR revoked_at <= ?)`,
      )
      .run(now, now, tombstoneCutoff);
    return {
      invites: Number(inviteRes.changes),
      credentials: Number(credRes.changes),
    };
  }

  /**
   * Verify a hashed client credential against active resume credentials (current/grace) or invites.
   */
  verifyCredential(
    relayHostId: string,
    credentialHash: string,
    cooldownMs: number = RELAY_LIMITS.inviteCooldownMs,
  ): CredentialVerification {
    if (credentialHash === "") {
      return { ok: false, reason: "unknown_credential" };
    }
    const now = this.#now();
    const resume = this.#db
      .prepare(
        `SELECT device_id, current_hash, current_expires_at, grace_hash, grace_expires_at, last_req_id, revoked_at
         FROM device_credentials
         WHERE relay_host_id = ? AND revoked_at IS NULL AND (current_hash = ? OR grace_hash = ?)`,
      )
      .get(relayHostId, credentialHash, credentialHash);
    if (resume !== undefined && !credentialRow(resume)) {
      throw new TypeError("Invalid stored Relay credential");
    }

    if (resume !== undefined) {
      if (
        resume.current_hash === credentialHash &&
        resume.current_expires_at > now
      ) {
        return {
          ok: true,
          kind: "resume",
          deviceId: resume.device_id,
          acceptedAs: "current",
          expiresAt: resume.current_expires_at,
        };
      }
      if (
        resume.grace_hash === credentialHash &&
        resume.grace_expires_at !== null &&
        resume.grace_expires_at > now
      ) {
        return {
          ok: true,
          kind: "resume",
          deviceId: resume.device_id,
          acceptedAs: "grace",
          expiresAt: resume.grace_expires_at,
        };
      }
      return { ok: false, reason: "credential_expired" };
    }

    const invite = this.#db
      .prepare(
        "SELECT invite_hash, expires_at, uses_left, cooldown_until FROM invites WHERE relay_host_id = ? AND invite_hash = ?",
      )
      .get(relayHostId, credentialHash);
    if (invite !== undefined && !inviteRow(invite)) {
      throw new TypeError("Invalid stored Relay invite");
    }
    if (invite === undefined) {
      return { ok: false, reason: "unknown_credential" };
    }
    const decision = transport.yuki_relay_invite(
      now,
      invite.expires_at,
      invite.uses_left,
      invite.cooldown_until,
    );
    switch (decision) {
      case 1:
        this.#db
          .prepare(
            "DELETE FROM invites WHERE relay_host_id = ? AND invite_hash = ?",
          )
          .run(relayHostId, credentialHash);
        return { ok: false, reason: "invite_expired" };
      case 2:
        return { ok: false, reason: "invite_exhausted" };
      case 3:
        return { ok: false, reason: "invite_cooldown" };
      case 0:
        break;
      default:
        throw new Error("Unexpected invite decision");
    }
    this.#db
      .prepare(
        "UPDATE invites SET uses_left = ?, cooldown_until = ? WHERE relay_host_id = ? AND invite_hash = ?",
      )
      .run(invite.uses_left - 1, now + cooldownMs, relayHostId, credentialHash);
    return { ok: true, kind: "invite" };
  }
}
