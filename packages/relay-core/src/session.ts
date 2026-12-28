import { timingSafeEqual } from "node:crypto";
import { type RelaySocket, OPEN, CONNECTING } from "./socket";
import type { RelayLedger } from "./ledger";
import type { SpliceBudget } from "./splice";
import type { createPendingAttaches } from "./pending-attaches";

export interface RelayOptions {
  /** Optional shared secret restricting which hosts can register on this relay. */
  readonly joinSecret?: string;
  /** Override timers for deterministic unit/integration tests. */
  readonly pingIntervalMs?: number;
  readonly silentTimeoutMs?: number;
  readonly firstFrameMs?: number;
  readonly challengeTimeoutMs?: number;
  readonly attachDeadlineMs?: number;
  readonly inviteCooldownMs?: number;
  readonly detachedHostTtlMs?: number;
  readonly sweepIntervalMs?: number;
  readonly stallWindowMs?: number;
  readonly stallMinBytesPerSec?: number;
  readonly warn?: (message: string) => void;
}

export interface ActiveConnection {
  deviceId?: string;
  close: (code?: number, reason?: string) => void;
}

export interface HostSession {
  readonly relayHostId: string;
  readonly socket: RelaySocket;
  readonly generation: number;
  readonly relayEpoch: number;
  readonly controlResumeSecretHash: string;
  lastHeardAt: number;
  readonly activeConns: Map<string, ActiveConnection>;
}

interface DetachedHost {
  readonly session: HostSession;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RelayState {
  readonly store: RelayLedger;
  readonly options: RelayOptions;
  readonly hosts: Map<string, HostSession>;
  readonly detachedHosts: Map<string, DetachedHost>;
  readonly budget: SpliceBudget;
  readonly pendingAttaches: ReturnType<typeof createPendingAttaches>;
  readonly refreshTimer: () => void;
  draining: boolean;
  nextGeneration: number;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.byteLength === bb.byteLength && timingSafeEqual(ab, bb);
}

export function sendJson(socket: RelaySocket, payload: object): void {
  if (socket.readyState === OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

export function closeWith(
  socket: RelaySocket,
  code: number,
  reason: string,
): void {
  if (socket.readyState === OPEN || socket.readyState === CONNECTING) {
    try {
      socket.close(code, reason);
    } catch {
      socket.terminate();
    }
  }
}

export function disconnect(
  session: HostSession,
  code: number,
  reason: string,
): void {
  for (const conn of session.activeConns.values()) {
    conn.close(code, reason);
  }
  session.activeConns.clear();
}
