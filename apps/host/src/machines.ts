/*
 * The machine the host runs on. There is exactly one, the primary, made at startup; the table
 * other machines are a later step that changes nothing that names a machine.
 */
import type { MachineView } from "@yuki/client-contracts";
import { hostname, homedir } from "node:os";
import process from "node:process";
import type { Row, Store } from "./store";
import { newId } from "./store";

export interface MachineRecord {
  id: string;
  kind: "primary" | "daemon" | "ssh";
  name: string;
  status: "online" | "offline" | "pending";
  fingerprint: string | null;
  home: string | null;
  os: string | null;
  createdAt: number;
  lastSeenAt: number | null;
}

const COLUMNS =
  "id, kind, name, status, fingerprint, home, os, created_at, last_seen_at";

function recordOf(row: Row): MachineRecord {
  return {
    id: row.id as string,
    kind: row.kind as MachineRecord["kind"],
    name: row.name as string,
    status: row.status as MachineRecord["status"],
    fingerprint: (row.fingerprint as string | null) ?? null,
    home: (row.home as string | null) ?? null,
    os: (row.os as string | null) ?? null,
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
  };
}

export class Machines {
  constructor(private readonly store: Store) {}

  /** Make the primary if this data directory has none, and say it is online. */
  seed(): MachineRecord {
    const store = this.store;
    return store.transaction(() => {
      const existing = store.get<Row>(
        `SELECT ${COLUMNS} FROM machine WHERE kind = 'primary'`,
      );
      if (existing !== undefined) {
        store.run(
          "UPDATE machine SET status = 'online', last_seen_at = ? WHERE id = ?",
          Date.now(),
          String(existing.id),
        );
        return recordOf(existing);
      }
      const record: MachineRecord = {
        id: newId(),
        kind: "primary",
        name: hostname(),
        status: "online",
        fingerprint: null,
        home: homedir(),
        os: process.platform,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      store.run(
        "INSERT INTO machine (id, kind, name, status, fingerprint, home, os, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        record.id,
        record.kind,
        record.name,
        record.status,
        record.fingerprint,
        record.home,
        record.os,
        record.createdAt,
        record.lastSeenAt,
      );
      return record;
    });
  }

  get(id: string): MachineRecord | undefined {
    const row = this.store.get<Row>(
      `SELECT ${COLUMNS} FROM machine WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  primary(): MachineRecord | undefined {
    const row = this.store.get<Row>(
      `SELECT ${COLUMNS} FROM machine WHERE kind = 'primary'`,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  list(): MachineRecord[] {
    return this.store
      .all<Row>(`SELECT ${COLUMNS} FROM machine ORDER BY created_at`)
      .map(recordOf);
  }

  view(record: MachineRecord): MachineView {
    return {
      id: record.id,
      kind: record.kind,
      name: record.name,
      status: record.status,
      fingerprint: record.fingerprint,
      home: record.home,
      os: record.os,
      createdAt: record.createdAt,
      lastSeenAt: record.lastSeenAt,
      // What only a daemon reports; the primary has neither a build it was brought to nor an install.
      version: null,
      platform: null,
      install: null,
      protocol: null,
      updateError: null,
      tailnetNode: null,
      build: null,
    };
  }
}
