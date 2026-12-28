import { isE2eeHello, isE2eeReady, parseJsonObject } from "./frames";
import {
  randomTokenB64Url,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  type E2eeHello,
  type E2eeReady,
  type RelayClientHelloFrame,
  type RelayToHostControl,
} from "@yuki/relay-contract";
import { spliceSockets } from "./splice";
import { createPendingAttaches } from "./pending-attaches";
import { transport } from "@yuki/native/transport";
import { OPEN, unref, type RawData, type RelaySocket } from "./socket";
import type { RelayLedger } from "./ledger";
import {
  closeWith,
  disconnect,
  safeEqual,
  sendJson,
  type HostSession,
  type RelayOptions,
  type RelayState,
} from "./session";
import { handleHostControl } from "./control";

export type { RelayOptions } from "./session";
export { RelayLedger, type RelayDatabase } from "./ledger";
export { isE2eeReady } from "./frames";
export type { RelaySocket } from "./socket";

export const RELAY_VERSION = "0.1.0";

type Headers = Readonly<Record<string, string | string[] | undefined>>;
export interface RelayEngine {
  handleHostControl: (socket: RelaySocket, expectedId?: string) => void;
  handleClientConnect: (
    socket: RelaySocket,
    headers: Headers,
    relayHostId: string,
  ) => void;
  handleHostData: (
    socket: RelaySocket,
    headers: Headers,
    connId: string,
  ) => void;
  hosts: () => number;
  activeSplices: () => number;
  drain: (graceMs?: number, reason?: string) => void;
  close: () => void;
}

async function finishHandshake(
  state: RelayState,
  socket: RelaySocket,
  work: Promise<void>,
  reason: "connect_error" | "attach_error",
): Promise<void> {
  try {
    await work;
  } catch {
    state.options.warn?.(`[relay] ${reason}`);
    closeWith(socket, RelayCloseCode.PeerGone, reason);
  }
}

function firstMessage(
  socket: RelaySocket,
  delay: number,
  reason: string,
  receive: (raw: RawData) => void,
): void {
  const timer = setTimeout(() => {
    closeWith(socket, RelayCloseCode.BadCredential, reason);
  }, delay);
  unref(timer);
  const cancel = (): void => {
    clearTimeout(timer);
  };
  socket.once("close", cancel);
  socket.once("error", cancel);
  socket.once("message", (raw) => {
    cancel();
    receive(raw);
  });
}

// /v1/connect/:hostId
function handleClientConnect(
  state: RelayState,
  socket: RelaySocket,
  headers: Headers,
  relayHostId: string,
): void {
  const { options, hosts, pendingAttaches, store } = state;
  const inviteCooldownMs =
    options.inviteCooldownMs ?? RELAY_LIMITS.inviteCooldownMs;
  const attachDeadlineMs =
    options.attachDeadlineMs ?? RELAY_LIMITS.attachDeadlineMs;
  function admit(): HostSession | undefined {
    const session = hosts.get(relayHostId);
    const decision = transport.yuki_relay_admit(
      Number(state.draining),
      Number(session?.socket.readyState === OPEN),
      session?.activeConns.size ?? 0,
      pendingAttaches.countForHost(relayHostId),
      RELAY_LIMITS.maxConnsPerHost,
    );
    switch (decision) {
      case 0:
        return session;
      case 1:
        closeWith(socket, RelayCloseCode.HostOffline, "host_offline");
        break;
      case 2:
        closeWith(socket, RelayCloseCode.OverloadedOrWedged, "host_conn_limit");
        break;
      default:
        closeWith(socket, RelayCloseCode.Draining, "draining");
    }
    return undefined;
  }
  if (!admit()) {
    return;
  }

  const authorizeAndOpen = async (auth: {
    credential: string;
    e2eeHello: E2eeHello;
  }): Promise<void> => {
    const credHash = await sha256B64Url(auth.credential);
    const connId = `${relayHostId}.${randomTokenB64Url(12)}`;
    const connTicket = randomTokenB64Url(32);
    const connTicketHash = await sha256B64Url(connTicket);
    if (socket.readyState !== OPEN) {
      return;
    }
    const latestHost = admit();
    if (!latestHost) {
      return;
    }
    const verdict = store.verifyCredential(
      relayHostId,
      credHash,
      inviteCooldownMs,
    );
    if (!verdict.ok) {
      closeWith(socket, RelayCloseCode.BadCredential, verdict.reason);
      return;
    }
    pendingAttaches.add({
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
    });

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
  const authHeader = headers.authorization;
  const helloHeader = headers["x-yuki-e2ee-hello"];
  if (
    typeof authHeader === "string" &&
    authHeader.startsWith("Bearer ") &&
    typeof helloHeader === "string"
  ) {
    let parsedHello: unknown = undefined;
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
    void finishHandshake(
      state,
      socket,
      authorizeAndOpen({
        credential: authHeader.slice("Bearer ".length).trim(),
        e2eeHello: parsedHello,
      }),
      "connect_error",
    );
    return;
  }

  // Standard path (browsers & fallback): first JSON frame carries relay-auth + e2eeHello.
  firstMessage(
    socket,
    options.firstFrameMs ?? RELAY_LIMITS.firstFrameMs,
    "auth_timeout",
    (raw) => {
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
      void finishHandshake(
        state,
        socket,
        authorizeAndOpen({
          credential: obj.credential,
          e2eeHello: obj.e2eeHello,
        }),
        "connect_error",
      );
    },
  );
}

// /v1/host/data/:connId
function handleHostData(
  state: RelayState,
  socket: RelaySocket,
  headers: Headers,
  connId: string,
): void {
  const { options, hosts, pendingAttaches, budget } = state;
  const completeAttach = async (attach: {
    connTicket: string;
    generation: number;
    e2eeReady: E2eeReady;
  }): Promise<void> => {
    const ticketHash = await sha256B64Url(attach.connTicket);
    const pending = pendingAttaches.get(connId);
    if (pending === undefined) {
      closeWith(socket, RelayCloseCode.HostOffline, "unknown_conn");
      return;
    }
    const hostSession = hosts.get(pending.relayHostId);
    const decision = transport.yuki_relay_attach(
      Date.now(),
      pending.expiresAt,
      Number(safeEqual(ticketHash, pending.connTicketHash)),
      attach.generation,
      pending.generation,
      hostSession?.generation ?? -1,
      Number(
        socket.readyState === OPEN &&
          pending.clientSocket.readyState === OPEN &&
          hostSession?.socket.readyState === OPEN,
      ),
    );
    if (decision === 2) {
      closeWith(socket, RelayCloseCode.BadCredential, "bad_conn_ticket");
      return;
    }
    pendingAttaches.take(connId);
    if (decision === 1) {
      closeWith(
        pending.clientSocket,
        RelayCloseCode.HostOffline,
        "attach-timeout",
      );
      closeWith(socket, RelayCloseCode.HostOffline, "unknown_conn");
      return;
    }
    if (decision !== 0 || hostSession === undefined) {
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
      ...(pending.deviceId === undefined ? {} : { deviceId: pending.deviceId }),
      close: spliced.close,
    });
  };

  const ticketHeader = headers["x-yuki-conn-ticket"];
  const genHeader = headers["x-yuki-generation"];
  const readyHeader = headers["x-yuki-e2ee-ready"];
  if (
    typeof ticketHeader === "string" &&
    typeof genHeader === "string" &&
    typeof readyHeader === "string"
  ) {
    let parsedReady: unknown = undefined;
    try {
      parsedReady = JSON.parse(
        Buffer.from(readyHeader, "base64url").toString("utf8"),
      );
    } catch {
      closeWith(socket, RelayCloseCode.BadCredential, "bad_e2ee_ready");
      return;
    }
    if (!isE2eeReady(parsedReady) || !/^\d+$/u.test(genHeader)) {
      closeWith(socket, RelayCloseCode.BadCredential, "bad_host_data_headers");
      return;
    }
    void finishHandshake(
      state,
      socket,
      completeAttach({
        connTicket: ticketHeader,
        generation: Number(genHeader),
        e2eeReady: parsedReady,
      }),
      "attach_error",
    );
    return;
  }

  firstMessage(
    socket,
    options.firstFrameMs ?? RELAY_LIMITS.firstFrameMs,
    "attach_frame_timeout",
    (raw) => {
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
      void finishHandshake(
        state,
        socket,
        completeAttach({
          connTicket: obj.connTicket,
          generation: obj.generation,
          e2eeReady: obj.e2eeReady,
        }),
        "attach_error",
      );
    },
  );
}
export function createRelayEngine(
  store: RelayLedger,
  options: RelayOptions,
): RelayEngine {
  const pingIntervalMs = options.pingIntervalMs ?? RELAY_LIMITS.pingIntervalMs;
  const silentTimeoutMs =
    options.silentTimeoutMs ?? RELAY_LIMITS.silentTimeoutMs;
  const attachDeadlineMs =
    options.attachDeadlineMs ?? RELAY_LIMITS.attachDeadlineMs;
  const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
  let lastSweepAt = Date.now();
  store.sweepExpired(lastSweepAt);

  const state: RelayState = {
    store,
    options,
    hosts: new Map(),
    detachedHosts: new Map(),
    pendingAttaches: createPendingAttaches(attachDeadlineMs, closeWith),
    budget: { usedBytes: 0, maxBytes: RELAY_LIMITS.spliceProcessBudgetBytes },
    draining: false,
    nextGeneration: 1,
    refreshTimer,
  };
  const { hosts, detachedHosts, pendingAttaches } = state;
  // ----------------------------------------------------------------- Control-plane liveness loop
  let livenessTimer: ReturnType<typeof setInterval> | undefined = undefined;
  function tick(): void {
    const now = Date.now();
    if (now - lastSweepAt >= sweepIntervalMs) {
      lastSweepAt = now;
      try {
        store.sweepExpired(now);
      } catch {
        options.warn?.(`[relay] sweepExpired failed`);
      }
    }
    for (const session of hosts.values()) {
      if (
        transport.yuki_relay_tick(
          now - session.lastHeardAt,
          0,
          silentTimeoutMs,
        ) === 2
      ) {
        closeWith(session.socket, RelayCloseCode.PeerGone, "control_silent");
        continue;
      }
      sendJson(session.socket, {
        type: "ping",
        ts: now,
      } satisfies RelayToHostControl);
    }
  }
  function refreshTimer(): void {
    if (hosts.size === 0) {
      clearInterval(livenessTimer);
      livenessTimer = undefined;
    } else if (livenessTimer === undefined) {
      livenessTimer = setInterval(tick, pingIntervalMs);
      unref(livenessTimer);
    }
  }

  return {
    handleHostControl: (socket, expectedId) => {
      handleHostControl(state, socket, expectedId);
    },
    handleClientConnect: (socket, headers, id) => {
      handleClientConnect(state, socket, headers, id);
    },
    handleHostData: (socket, headers, id) => {
      handleHostData(state, socket, headers, id);
    },
    hosts: () => hosts.size,
    activeSplices: () => {
      let total = 0;
      for (const h of hosts.values()) {
        total += h.activeConns.size;
      }
      for (const d of detachedHosts.values()) {
        total += d.session.activeConns.size;
      }
      return total;
    },
    drain(graceMs = 5000, reason = "maintenance"): void {
      state.draining = true;
      for (const session of hosts.values()) {
        sendJson(session.socket, {
          type: "drain",
          reason,
          graceMs,
        } satisfies RelayToHostControl);
      }
      pendingAttaches.closeAll("draining");
    },
    close(): void {
      clearInterval(livenessTimer);
      state.draining = true;
      pendingAttaches.closeAll("shutdown");
      for (const session of hosts.values()) {
        disconnect(session, RelayCloseCode.Draining, "shutdown");
        closeWith(session.socket, RelayCloseCode.Draining, "shutdown");
      }
      hosts.clear();
      for (const detached of detachedHosts.values()) {
        clearTimeout(detached.timer);
        disconnect(detached.session, RelayCloseCode.Draining, "shutdown");
      }
      detachedHosts.clear();
    },
  };
}
