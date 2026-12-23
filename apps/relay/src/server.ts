/**
 * Single-node Yuki Relay HTTP/WebSocket server.
 *
 * Runs identically on a same-Wi-Fi LAN host or a public VPS behind TLS:
 * - GET  /up, /version
 * - WS   /v1/host/control       (1 persistent control socket per host)
 * - WS   /v1/connect/:hostId    (client outbound data leg; header OR first-frame auth)
 * - WS   /v1/host/data/:connId  (host outbound data leg spliced to waiting client leg)
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import {
  buildHostProofTranscript,
  deriveRelayHostId,
  importEd25519PublicKey,
  randomTokenB64Url,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  verifyEd25519,
  type E2eeHello,
  type E2eeReady,
  type HostToRelayControl,
  type RelayClientAuthFrame,
  type RelayClientHelloFrame,
  type RelayHostDataAttachFrame,
  type RelayToHostControl,
} from "@yuki/relay-contract";
import { spliceSockets, type SpliceBudget } from "./splice";
import { RelayStore } from "./store";

export const RELAY_VERSION = "0.1.0";

export interface RelayServerOptions {
  readonly port: number;
  readonly hostname?: string;
  readonly dbPath: string;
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

export interface RelayServer {
  readonly port: number;
  readonly hostname: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly store: RelayStore;
  /** Active host count. */
  hosts(): number;
  /** Active spliced data connections. */
  activeSplices(): number;
  /** Notify all connected hosts to drain and stop accepting new client connections. */
  drain(graceMs?: number, reason?: string): void;
  /** Stop the server and close all sockets + SQLite store. */
  stop(): Promise<void>;
}

interface HostSession {
  readonly relayHostId: string;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
  readonly socket: WebSocket;
  readonly generation: number;
  readonly relayEpoch: number;
  readonly controlResumeSecretHash: string;
  lastHeardAt: number;
  readonly activeConns: Map<
    string,
    { deviceId?: string; close: (code?: number, reason?: string) => void }
  >;
}

interface DetachedHost {
  readonly session: HostSession;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingAttach {
  readonly connId: string;
  readonly relayHostId: string;
  readonly connTicketHash: string;
  readonly generation: number;
  readonly clientSocket: WebSocket;
  readonly credentialKind: "invite" | "resume";
  readonly acceptedAs?: "current" | "grace";
  readonly resumeExpiresAt?: number;
  readonly deviceId?: string;
  readonly relayEpoch: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.byteLength === bb.byteLength && timingSafeEqual(ab, bb);
}

function parseJsonObject(
  raw: WebSocket.RawData,
): Record<string, unknown> | undefined {
  try {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString("utf8")
        : Buffer.from(raw).toString("utf8");
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isE2eeHello(value: unknown): value is E2eeHello {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    typeof v.clientEphemeralPubB64 === "string" &&
    v.clientEphemeralPubB64.length > 0 &&
    typeof v.clientNonceB64 === "string" &&
    v.clientNonceB64.length > 0
  );
}

function isE2eeReady(value: unknown): value is E2eeReady {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    typeof v.sessionIdB64 === "string" &&
    v.sessionIdB64.length > 0 &&
    typeof v.hostEphemeralPubB64 === "string" &&
    v.hostEphemeralPubB64.length > 0 &&
    typeof v.hostNonceB64 === "string" &&
    v.hostNonceB64.length > 0
  );
}

function sendJson(socket: WebSocket, payload: object): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function closeWith(socket: WebSocket, code: number, reason: string): void {
  if (
    socket.readyState === WebSocket.OPEN ||
    socket.readyState === WebSocket.CONNECTING
  ) {
    try {
      socket.close(code, reason);
    } catch {
      socket.terminate();
    }
  }
}

export function startRelayServer(
  options: RelayServerOptions,
): Promise<RelayServer> {
  const store = new RelayStore(options.dbPath);
  const warn = options.warn ?? (() => undefined);
  const hostname = options.hostname ?? "127.0.0.1";
  const pingIntervalMs = options.pingIntervalMs ?? RELAY_LIMITS.pingIntervalMs;
  const silentTimeoutMs =
    options.silentTimeoutMs ?? RELAY_LIMITS.silentTimeoutMs;
  const firstFrameMs = options.firstFrameMs ?? RELAY_LIMITS.firstFrameMs;
  const challengeTimeoutMs =
    options.challengeTimeoutMs ?? RELAY_LIMITS.challengeTimeoutMs;
  const attachDeadlineMs =
    options.attachDeadlineMs ?? RELAY_LIMITS.attachDeadlineMs;
  const inviteCooldownMs =
    options.inviteCooldownMs ?? RELAY_LIMITS.inviteCooldownMs;
  const detachedHostTtlMs = options.detachedHostTtlMs ?? 30_000;
  const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
  let lastSweepAt = Date.now();
  store.sweepExpired(lastSweepAt);

  const hosts = new Map<string, HostSession>();
  const detachedHosts = new Map<string, DetachedHost>();
  const pendingAttaches = new Map<string, PendingAttach>();

  const countHostConns = (relayHostId: string, host: HostSession): number => {
    let pendingForHost = 0;
    for (const p of pendingAttaches.values()) {
      if (p.relayHostId === relayHostId) pendingForHost += 1;
    }
    return host.activeConns.size + pendingForHost;
  };
  const budget: SpliceBudget = {
    usedBytes: 0,
    maxBytes: RELAY_LIMITS.spliceProcessBudgetBytes,
  };
  let draining = false;
  let nextGeneration = 1;

  const controlWss = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_LIMITS.maxControlFrameBytes,
  });
  const dataWss = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_LIMITS.maxDataFrameBytes,
  });

  // ----------------------------------------------------------------- Control-plane liveness loop
  const livenessTimer = setInterval(() => {
    const now = Date.now();
    if (now - lastSweepAt >= sweepIntervalMs) {
      lastSweepAt = now;
      try {
        store.sweepExpired(now);
      } catch (error: unknown) {
        warn(`[relay] sweepExpired failed: ${String(error)}`);
      }
    }
    for (const session of hosts.values()) {
      if (now - session.lastHeardAt > silentTimeoutMs) {
        closeWith(session.socket, RelayCloseCode.PeerGone, "control_silent");
        continue;
      }
      sendJson(session.socket, {
        type: "ping",
        ts: now,
      } satisfies RelayToHostControl);
    }
  }, pingIntervalMs);
  livenessTimer.unref();

  // ----------------------------------------------------------------- Route 1: /v1/host/control
  function handleHostControl(socket: WebSocket): void {
    if (draining) {
      closeWith(socket, RelayCloseCode.Draining, "draining");
      return;
    }

    let authedSession: HostSession | undefined;
    let pendingChallenge:
      | {
          readonly challengeId: string;
          readonly nonceB64: string;
          readonly relayHostId: string;
          readonly relayEpoch: number;
          readonly hostX25519PubB64: string;
          readonly hostEd25519PubB64: string;
          readonly controlResumeSecret?: string;
          readonly timer: ReturnType<typeof setTimeout>;
        }
      | undefined;

    const firstTimer = setTimeout(() => {
      if (authedSession === undefined && pendingChallenge === undefined) {
        closeWith(socket, RelayCloseCode.BadCredential, "hello_timeout");
      }
    }, firstFrameMs);
    firstTimer.unref();

    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(firstTimer);
      if (pendingChallenge !== undefined) clearTimeout(pendingChallenge.timer);
      if (authedSession !== undefined) {
        const current = hosts.get(authedSession.relayHostId);
        if (current === authedSession) {
          hosts.delete(authedSession.relayHostId);
          if (!draining) {
            const existingDetached = detachedHosts.get(
              authedSession.relayHostId,
            );
            if (existingDetached !== undefined) {
              clearTimeout(existingDetached.timer);
              for (const conn of existingDetached.session.activeConns.values()) {
                conn.close(RelayCloseCode.PeerGone, "host_detached_replaced");
              }
              existingDetached.session.activeConns.clear();
              detachedHosts.delete(authedSession.relayHostId);
            }
            const detachedSession = authedSession;
            const timer = setTimeout(() => {
              const entry = detachedHosts.get(detachedSession.relayHostId);
              if (entry?.session !== detachedSession) return;
              detachedHosts.delete(detachedSession.relayHostId);
              for (const conn of detachedSession.activeConns.values()) {
                conn.close(RelayCloseCode.HostOffline, "host_control_timeout");
              }
              detachedSession.activeConns.clear();
            }, detachedHostTtlMs);
            timer.unref();
            detachedHosts.set(detachedSession.relayHostId, {
              session: detachedSession,
              timer,
            });
          } else {
            for (const conn of authedSession.activeConns.values()) {
              conn.close(RelayCloseCode.HostOffline, "host_disconnected");
            }
            authedSession.activeConns.clear();
          }
        }
      }
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);

    let recvChain: Promise<void> = Promise.resolve();
    socket.on("message", (raw) => {
      recvChain = recvChain
        .then(async () => {
          if (socket.readyState !== WebSocket.OPEN) return;
          const obj = parseJsonObject(raw);
          if (obj === undefined || typeof obj.type !== "string") {
            closeWith(
              socket,
              RelayCloseCode.BadCredential,
              "bad_control_frame",
            );
            return;
          }
          const msg = obj as unknown as HostToRelayControl;

          if (authedSession === undefined) {
            if (msg.type === "host-hello") {
              clearTimeout(firstTimer);
              if (msg.v !== RELAY_PROTOCOL_VERSION) {
                closeWith(socket, RelayCloseCode.BadCredential, "bad_version");
                return;
              }
              if (
                options.joinSecret !== undefined &&
                options.joinSecret !== "" &&
                (typeof msg.joinSecret !== "string" ||
                  !safeEqual(msg.joinSecret, options.joinSecret))
              ) {
                closeWith(
                  socket,
                  RelayCloseCode.BadCredential,
                  "bad_join_secret",
                );
                return;
              }
              const derived = await deriveRelayHostId(
                msg.hostX25519PubB64,
              ).catch(() => "");
              if (cleanedUp || socket.readyState !== WebSocket.OPEN) return;
              if (derived === "" || derived !== msg.relayHostId) {
                closeWith(
                  socket,
                  RelayCloseCode.BadCredential,
                  "relay_host_id_mismatch",
                );
                return;
              }
              const challengeId = randomTokenB64Url(16);
              const nonceB64 = randomTokenB64Url(32);
              const stored = store.getHost(msg.relayHostId);
              const relayEpoch = Math.max(
                1,
                stored?.relayEpoch ?? msg.relayEpoch,
              );
              const expiresAt = Date.now() + challengeTimeoutMs;
              const timer = setTimeout(() => {
                if (authedSession === undefined) {
                  closeWith(
                    socket,
                    RelayCloseCode.BadCredential,
                    "challenge_timeout",
                  );
                }
              }, challengeTimeoutMs);
              timer.unref();
              pendingChallenge = {
                challengeId,
                nonceB64,
                relayHostId: msg.relayHostId,
                relayEpoch,
                hostX25519PubB64: msg.hostX25519PubB64,
                hostEd25519PubB64: msg.hostEd25519PubB64,
                ...(msg.controlResumeSecret === undefined
                  ? {}
                  : { controlResumeSecret: msg.controlResumeSecret }),
                timer,
              };
              sendJson(socket, {
                type: "host-challenge",
                challengeId,
                nonceB64,
                relayEpoch,
                expiresAt,
              } satisfies RelayToHostControl);
              return;
            }

            if (msg.type === "host-proof" && pendingChallenge !== undefined) {
              const ch = pendingChallenge;
              clearTimeout(ch.timer);
              pendingChallenge = undefined;
              if (msg.challengeId !== ch.challengeId) {
                closeWith(
                  socket,
                  RelayCloseCode.BadCredential,
                  "bad_challenge_id",
                );
                return;
              }
              const pubKey = await importEd25519PublicKey(
                ch.hostEd25519PubB64,
              ).catch(() => undefined);
              if (pubKey === undefined) {
                closeWith(socket, RelayCloseCode.BadCredential, "bad_host_key");
                return;
              }
              const transcript = buildHostProofTranscript({
                relayHostId: ch.relayHostId,
                relayEpoch: ch.relayEpoch,
                challengeId: ch.challengeId,
                nonceB64: ch.nonceB64,
                hostX25519PubB64: ch.hostX25519PubB64,
                hostEd25519PubB64: ch.hostEd25519PubB64,
              });
              const verified = await verifyEd25519(
                pubKey,
                msg.signatureB64,
                transcript,
              );
              if (!verified) {
                closeWith(
                  socket,
                  RelayCloseCode.BadCredential,
                  "invalid_proof",
                );
                return;
              }
              let storedHost;
              try {
                storedHost = store.upsertHost({
                  relayHostId: ch.relayHostId,
                  hostX25519PubB64: ch.hostX25519PubB64,
                  hostEd25519PubB64: ch.hostEd25519PubB64,
                  relayEpoch: ch.relayEpoch,
                });
              } catch {
                closeWith(
                  socket,
                  RelayCloseCode.BadCredential,
                  "host_key_mismatch",
                );
                return;
              }

              const incomingResumeHash =
                ch.controlResumeSecret === undefined
                  ? undefined
                  : await sha256B64Url(ch.controlResumeSecret);
              const controlResumeSecret = randomTokenB64Url(32);
              const controlResumeSecretHash =
                await sha256B64Url(controlResumeSecret);
              if (cleanedUp || socket.readyState !== WebSocket.OPEN) return;

              const existing = hosts.get(ch.relayHostId);
              const detached = detachedHosts.get(ch.relayHostId);
              const prior = existing ?? detached?.session;
              const resumed =
                prior !== undefined &&
                incomingResumeHash !== undefined &&
                safeEqual(incomingResumeHash, prior.controlResumeSecretHash);
              if (detached !== undefined) {
                clearTimeout(detached.timer);
                detachedHosts.delete(ch.relayHostId);
                if (existing !== undefined) {
                  for (const conn of detached.session.activeConns.values()) {
                    conn.close(RelayCloseCode.PeerGone, "host_replaced");
                  }
                  detached.session.activeConns.clear();
                }
              }
              const generation = resumed ? prior.generation : nextGeneration++;
              const activeConns = resumed
                ? prior.activeConns
                : new Map<
                    string,
                    {
                      deviceId?: string;
                      close: (code?: number, reason?: string) => void;
                    }
                  >();
              if (prior !== undefined && !resumed) {
                for (const conn of prior.activeConns.values()) {
                  conn.close(RelayCloseCode.PeerGone, "host_replaced");
                }
                prior.activeConns.clear();
              }

              const session: HostSession = {
                relayHostId: ch.relayHostId,
                hostX25519PubB64: ch.hostX25519PubB64,
                hostEd25519PubB64: ch.hostEd25519PubB64,
                socket,
                generation,
                relayEpoch: storedHost.relayEpoch,
                controlResumeSecretHash,
                lastHeardAt: Date.now(),
                activeConns,
              };
              authedSession = session;
              hosts.set(ch.relayHostId, session);
              if (existing !== undefined) {
                closeWith(
                  existing.socket,
                  RelayCloseCode.PeerGone,
                  resumed ? "control_rebound" : "control_replaced",
                );
              }
              sendJson(socket, {
                type: "hello-ack",
                generation,
                relayEpoch: storedHost.relayEpoch,
                controlResumeSecret,
                pingIntervalMs,
                silentTimeoutMs,
                activeConnIds: [...activeConns.keys()],
              } satisfies RelayToHostControl);
              return;
            }

            closeWith(socket, RelayCloseCode.BadCredential, "unexpected_frame");
            return;
          }

          // Authenticated control-plane message
          if (hosts.get(authedSession.relayHostId) !== authedSession) {
            closeWith(socket, RelayCloseCode.PeerGone, "control_superseded");
            return;
          }
          authedSession.lastHeardAt = Date.now();
          switch (msg.type) {
            case "pong":
              return;
            case "ping":
              sendJson(socket, {
                type: "pong",
                ts: msg.ts,
              } satisfies RelayToHostControl);
              return;
            case "invite-create": {
              store.createInvite({
                relayHostId: authedSession.relayHostId,
                inviteTokenHash: msg.inviteTokenHash,
                expiresAt: msg.expiresAt,
                maxUses: msg.maxUses,
              });
              sendJson(socket, {
                type: "invite-created",
                reqId: msg.reqId,
                ok: true,
              } satisfies RelayToHostControl);
              return;
            }
            case "credential-install": {
              const installed = store.installCredential({
                relayHostId: authedSession.relayHostId,
                deviceId: msg.deviceId,
                reqId: msg.reqId,
                resumeTokenHash: msg.resumeTokenHash,
                expiresAt: msg.expiresAt,
                ...(msg.graceMs === undefined ? {} : { graceMs: msg.graceMs }),
              });
              if (installed.committed) {
                if (typeof msg.connId === "string" && msg.connId !== "") {
                  const targetConn = authedSession.activeConns.get(msg.connId);
                  if (
                    targetConn !== undefined &&
                    targetConn.deviceId === undefined
                  ) {
                    targetConn.deviceId = msg.deviceId;
                  }
                } else {
                  const untracked = [
                    ...authedSession.activeConns.values(),
                  ].filter((conn) => conn.deviceId === undefined);
                  if (untracked.length === 1 && untracked[0] !== undefined) {
                    untracked[0].deviceId = msg.deviceId;
                  }
                }
              }
              sendJson(socket, {
                type: "credential-installed",
                reqId: msg.reqId,
                deviceId: msg.deviceId,
                committed: installed.committed,
                expiresAt: installed.expiresAt,
                ...(installed.committed ? {} : { error: installed.error }),
              } satisfies RelayToHostControl);
              return;
            }
            case "device-revoke": {
              store.revokeDevice(authedSession.relayHostId, msg.deviceId);
              for (const [connId, conn] of [...authedSession.activeConns]) {
                if (conn.deviceId === msg.deviceId) {
                  conn.close(RelayCloseCode.BadCredential, "device_revoked");
                  authedSession.activeConns.delete(connId);
                }
              }
              sendJson(socket, {
                type: "device-revoked",
                reqId: msg.reqId,
                deviceId: msg.deviceId,
                ok: true,
              } satisfies RelayToHostControl);
              return;
            }
            default:
              return;
          }
        })
        .catch((error: unknown) => {
          warn(`[relay] control message error: ${String(error)}`);
          closeWith(socket, RelayCloseCode.PeerGone, "control_error");
        });
    });
  }

  // ----------------------------------------------------------------- Route 2: /v1/connect/:hostId
  function handleClientConnect(
    socket: WebSocket,
    request: IncomingMessage,
    relayHostId: string,
  ): void {
    if (draining) {
      closeWith(socket, RelayCloseCode.Draining, "draining");
      return;
    }

    const hostSession = hosts.get(relayHostId);
    if (hostSession === undefined) {
      closeWith(socket, RelayCloseCode.HostOffline, "host_offline");
      return;
    }

    const authorizeAndOpen = async (auth: {
      credential: string;
      e2eeHello: E2eeHello;
    }): Promise<void> => {
      const currentHost = hosts.get(relayHostId);
      if (currentHost === undefined) {
        closeWith(socket, RelayCloseCode.HostOffline, "host_offline");
        return;
      }
      if (
        countHostConns(relayHostId, currentHost) >= RELAY_LIMITS.maxConnsPerHost
      ) {
        closeWith(socket, RelayCloseCode.OverloadedOrWedged, "host_conn_limit");
        return;
      }
      const credHash = await sha256B64Url(auth.credential);
      const verdict = store.verifyCredential(
        relayHostId,
        credHash,
        inviteCooldownMs,
      );
      if (!verdict.ok) {
        closeWith(socket, RelayCloseCode.BadCredential, verdict.reason);
        return;
      }

      const connId = `${relayHostId}.${randomTokenB64Url(12)}`;
      const connTicket = randomTokenB64Url(32);
      const connTicketHash = await sha256B64Url(connTicket);
      if (socket.readyState !== WebSocket.OPEN) return;
      const latestHost = hosts.get(relayHostId);
      if (latestHost === undefined) {
        closeWith(socket, RelayCloseCode.HostOffline, "host_offline");
        return;
      }
      if (
        countHostConns(relayHostId, latestHost) >= RELAY_LIMITS.maxConnsPerHost
      ) {
        closeWith(socket, RelayCloseCode.OverloadedOrWedged, "host_conn_limit");
        return;
      }
      const timer = setTimeout(() => {
        const stillPending = pendingAttaches.get(connId);
        if (stillPending !== undefined) {
          pendingAttaches.delete(connId);
          closeWith(
            stillPending.clientSocket,
            RelayCloseCode.HostOffline,
            "attach-timeout",
          );
        }
      }, attachDeadlineMs);
      timer.unref();

      const pending: PendingAttach = {
        connId,
        relayHostId,
        connTicketHash,
        generation: latestHost.generation,
        clientSocket: socket,
        credentialKind: verdict.kind,
        ...(verdict.kind === "resume"
          ? {
              acceptedAs: verdict.acceptedAs,
              resumeExpiresAt: verdict.expiresAt,
              deviceId: verdict.deviceId,
            }
          : {}),
        relayEpoch: latestHost.relayEpoch,
        timer,
      };
      pendingAttaches.set(connId, pending);

      const cancelPending = (): void => {
        if (pendingAttaches.delete(connId)) {
          clearTimeout(timer);
        }
      };
      socket.once("close", cancelPending);
      socket.once("error", cancelPending);

      sendJson(latestHost.socket, {
        type: "conn-open",
        connId,
        connTicket,
        credentialKind: verdict.kind,
        ...(verdict.kind === "resume" ? { deviceId: verdict.deviceId } : {}),
        attachDeadlineMs,
        e2eeHello: auth.e2eeHello,
      } satisfies RelayToHostControl);
    };

    // Fast path: native clients can send Authorization + x-yuki-e2ee-hello headers to save 1 RTT.
    const authHeader = request.headers.authorization;
    const helloHeader = request.headers["x-yuki-e2ee-hello"];
    if (
      typeof authHeader === "string" &&
      authHeader.startsWith("Bearer ") &&
      typeof helloHeader === "string"
    ) {
      let parsedHello: unknown;
      try {
        parsedHello = JSON.parse(
          Buffer.from(helloHeader, "base64url").toString("utf8"),
        );
      } catch {
        closeWith(socket, RelayCloseCode.BadCredential, "bad_e2ee_hello");
        return;
      }
      if (!isE2eeHello(parsedHello)) {
        closeWith(socket, RelayCloseCode.BadCredential, "bad_e2ee_hello");
        return;
      }
      void authorizeAndOpen({
        credential: authHeader.slice("Bearer ".length).trim(),
        e2eeHello: parsedHello,
      }).catch((error: unknown) => {
        warn(`[relay] connect header auth failed: ${String(error)}`);
        closeWith(socket, RelayCloseCode.PeerGone, "connect_error");
      });
      return;
    }

    // Standard path (browsers & fallback): first JSON frame carries relay-auth + e2eeHello.
    const firstTimer = setTimeout(() => {
      closeWith(socket, RelayCloseCode.BadCredential, "auth_timeout");
    }, firstFrameMs);
    firstTimer.unref();

    socket.once("close", () => clearTimeout(firstTimer));
    socket.once("error", () => clearTimeout(firstTimer));
    socket.once("message", (raw) => {
      clearTimeout(firstTimer);
      const obj = parseJsonObject(raw);
      if (
        obj === undefined ||
        obj.type !== "relay-auth" ||
        obj.v !== RELAY_PROTOCOL_VERSION ||
        typeof obj.credential !== "string" ||
        obj.credential === "" ||
        !isE2eeHello(obj.e2eeHello)
      ) {
        closeWith(socket, RelayCloseCode.BadCredential, "bad_relay_auth");
        return;
      }
      const frame = obj as unknown as RelayClientAuthFrame;
      void authorizeAndOpen({
        credential: frame.credential,
        e2eeHello: frame.e2eeHello,
      }).catch((error: unknown) => {
        warn(`[relay] connect frame auth failed: ${String(error)}`);
        closeWith(socket, RelayCloseCode.PeerGone, "connect_error");
      });
    });
  }

  // ----------------------------------------------------------------- Route 3: /v1/host/data/:connId
  function handleHostData(
    socket: WebSocket,
    request: IncomingMessage,
    connId: string,
  ): void {
    const completeAttach = async (attach: {
      connTicket: string;
      generation: number;
      e2eeReady: E2eeReady;
    }): Promise<void> => {
      const pending = pendingAttaches.get(connId);
      if (pending === undefined) {
        closeWith(socket, RelayCloseCode.HostOffline, "unknown_conn");
        return;
      }
      const ticketHash = await sha256B64Url(attach.connTicket);
      if (
        !safeEqual(ticketHash, pending.connTicketHash) ||
        attach.generation !== pending.generation
      ) {
        closeWith(socket, RelayCloseCode.BadCredential, "bad_conn_ticket");
        return;
      }
      if (!pendingAttaches.delete(connId)) {
        closeWith(socket, RelayCloseCode.HostOffline, "unknown_conn");
        return;
      }
      clearTimeout(pending.timer);

      const hostSession = hosts.get(pending.relayHostId);
      if (
        hostSession === undefined ||
        hostSession.generation !== pending.generation ||
        pending.clientSocket.readyState !== WebSocket.OPEN ||
        socket.readyState !== WebSocket.OPEN
      ) {
        closeWith(socket, RelayCloseCode.PeerGone, "peer_gone");
        closeWith(pending.clientSocket, RelayCloseCode.PeerGone, "peer_gone");
        return;
      }

      // Send relay-hello (carrying e2eeReady) to client before switching to raw splice.
      sendJson(pending.clientSocket, {
        type: "relay-hello",
        ok: true,
        connId,
        credentialKind: pending.credentialKind,
        ...(pending.acceptedAs === undefined
          ? {}
          : { acceptedAs: pending.acceptedAs }),
        ...(pending.resumeExpiresAt === undefined
          ? {}
          : { resumeExpiresAt: pending.resumeExpiresAt }),
        relayEpoch: pending.relayEpoch,
        e2eeReady: attach.e2eeReady,
      } satisfies RelayClientHelloFrame);

      const spliced = spliceSockets(pending.clientSocket, socket, {
        budget,
        ...(options.stallWindowMs === undefined
          ? {}
          : { stallWindowMs: options.stallWindowMs }),
        ...(options.stallMinBytesPerSec === undefined
          ? {}
          : { stallMinBytesPerSec: options.stallMinBytesPerSec }),
        onClose: () => {
          hostSession.activeConns.delete(connId);
        },
      });
      hostSession.activeConns.set(connId, {
        ...(pending.deviceId === undefined
          ? {}
          : { deviceId: pending.deviceId }),
        close: spliced.close,
      });
    };

    const ticketHeader = request.headers["x-yuki-conn-ticket"];
    const genHeader = request.headers["x-yuki-generation"];
    const readyHeader = request.headers["x-yuki-e2ee-ready"];
    if (
      typeof ticketHeader === "string" &&
      typeof genHeader === "string" &&
      typeof readyHeader === "string"
    ) {
      let parsedReady: unknown;
      try {
        parsedReady = JSON.parse(
          Buffer.from(readyHeader, "base64url").toString("utf8"),
        );
      } catch {
        closeWith(socket, RelayCloseCode.BadCredential, "bad_e2ee_ready");
        return;
      }
      if (!isE2eeReady(parsedReady) || !/^\d+$/.test(genHeader)) {
        closeWith(
          socket,
          RelayCloseCode.BadCredential,
          "bad_host_data_headers",
        );
        return;
      }
      void completeAttach({
        connTicket: ticketHeader,
        generation: Number(genHeader),
        e2eeReady: parsedReady,
      }).catch((error: unknown) => {
        warn(`[relay] host data header attach failed: ${String(error)}`);
        closeWith(socket, RelayCloseCode.PeerGone, "attach_error");
      });
      return;
    }

    const firstTimer = setTimeout(() => {
      closeWith(socket, RelayCloseCode.BadCredential, "attach_frame_timeout");
    }, firstFrameMs);
    firstTimer.unref();

    socket.once("close", () => clearTimeout(firstTimer));
    socket.once("error", () => clearTimeout(firstTimer));
    socket.once("message", (raw) => {
      clearTimeout(firstTimer);
      const obj = parseJsonObject(raw);
      if (
        obj === undefined ||
        obj.type !== "host-data-attach" ||
        obj.connId !== connId ||
        typeof obj.connTicket !== "string" ||
        typeof obj.generation !== "number" ||
        !isE2eeReady(obj.e2eeReady)
      ) {
        closeWith(socket, RelayCloseCode.BadCredential, "bad_host_data_frame");
        return;
      }
      const frame = obj as unknown as RelayHostDataAttachFrame;
      void completeAttach({
        connTicket: frame.connTicket,
        generation: frame.generation,
        e2eeReady: frame.e2eeReady,
      }).catch((error: unknown) => {
        warn(`[relay] host data frame attach failed: ${String(error)}`);
        closeWith(socket, RelayCloseCode.PeerGone, "attach_error");
      });
    });
  }

  // ----------------------------------------------------------------- HTTP server + Upgrade router
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/up") {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("ok\n");
      return;
    }
    if (pathname === "/version") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(
        JSON.stringify({
          name: "yuki-relay",
          version: RELAY_VERSION,
          protocol: RELAY_PROTOCOL_VERSION,
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });

  server.on("upgrade", (req: IncomingMessage, peer: Duplex, head: Buffer) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const reject = (status: number, text: string): void => {
      peer.write(
        `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      peer.destroy();
    };

    if (pathname === "/v1/host/control") {
      controlWss.handleUpgrade(req, peer, head, (ws) => handleHostControl(ws));
      return;
    }
    const connectMatch = /^\/v1\/connect\/([A-Za-z0-9_-]{8,64})$/.exec(
      pathname,
    );
    if (connectMatch?.[1] !== undefined) {
      const relayHostId = connectMatch[1];
      dataWss.handleUpgrade(req, peer, head, (ws) =>
        handleClientConnect(ws, req, relayHostId),
      );
      return;
    }
    const dataMatch = /^\/v1\/host\/data\/([A-Za-z0-9_.-]{8,128})$/.exec(
      pathname,
    );
    if (dataMatch?.[1] !== undefined) {
      const connId = dataMatch[1];
      dataWss.handleUpgrade(req, peer, head, (ws) =>
        handleHostData(ws, req, connId),
      );
      return;
    }
    reject(404, "Not Found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, hostname, () => {
      server.off("error", reject);
      const addr = server.address();
      const actualPort =
        typeof addr === "object" && addr !== null ? addr.port : options.port;
      const shownHost =
        hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
      const formattedHost = shownHost.includes(":")
        ? `[${shownHost}]`
        : shownHost;

      resolve({
        port: actualPort,
        hostname,
        url: `http://${formattedHost}:${actualPort}`,
        wsUrl: `ws://${formattedHost}:${actualPort}`,
        store,
        hosts: () => hosts.size,
        activeSplices: () => {
          let total = 0;
          for (const h of hosts.values()) total += h.activeConns.size;
          for (const d of detachedHosts.values()) {
            total += d.session.activeConns.size;
          }
          return total;
        },
        drain(graceMs = 5_000, reason = "maintenance"): void {
          draining = true;
          for (const session of hosts.values()) {
            sendJson(session.socket, {
              type: "drain",
              reason,
              graceMs,
            } satisfies RelayToHostControl);
          }
          for (const pending of pendingAttaches.values()) {
            clearTimeout(pending.timer);
            closeWith(
              pending.clientSocket,
              RelayCloseCode.Draining,
              "draining",
            );
          }
          pendingAttaches.clear();
        },
        async stop(): Promise<void> {
          clearInterval(livenessTimer);
          draining = true;
          for (const pending of pendingAttaches.values()) {
            clearTimeout(pending.timer);
            closeWith(
              pending.clientSocket,
              RelayCloseCode.Draining,
              "shutdown",
            );
          }
          pendingAttaches.clear();
          for (const session of hosts.values()) {
            for (const conn of session.activeConns.values()) {
              conn.close(RelayCloseCode.Draining, "shutdown");
            }
            closeWith(session.socket, RelayCloseCode.Draining, "shutdown");
          }
          hosts.clear();
          for (const detached of detachedHosts.values()) {
            clearTimeout(detached.timer);
            for (const conn of detached.session.activeConns.values()) {
              conn.close(RelayCloseCode.Draining, "shutdown");
            }
            detached.session.activeConns.clear();
          }
          detachedHosts.clear();
          controlWss.close();
          dataWss.close();
          await new Promise<void>((done) => server.close(() => done()));
          store.close();
        },
      });
    });
  });
}
