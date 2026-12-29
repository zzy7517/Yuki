import { transport } from "@yuki/native/transport";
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
  type HostToRelayControl,
  type RelayToHostControl,
} from "@yuki/relay-contract";
import type { RelayLedger } from "./ledger";
import { parseJsonObject, controlFrame } from "./frames";
import { OPEN, unref, type RawData, type RelaySocket } from "./socket";
import {
  closeWith,
  disconnect,
  safeEqual,
  sendJson,
  type ActiveConnection,
  type HostSession,
  type RelayState,
} from "./session";

function handleTrusted(
  state: RelayState,
  authedSession: HostSession,
  msg: HostToRelayControl,
): void {
  const { hosts, store, pendingAttaches } = state;
  const { socket } = authedSession;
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
          if (targetConn !== undefined && targetConn.deviceId === undefined) {
            targetConn.deviceId = msg.deviceId;
          }
        } else {
          const untracked = [...authedSession.activeConns.values()].filter(
            (conn) => conn.deviceId === undefined,
          );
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
      pendingAttaches.revoke(authedSession.relayHostId, msg.deviceId);
      for (const [connId, conn] of authedSession.activeConns) {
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
      break;
    }
    case "host-hello":
    case "host-proof":
      closeWith(socket, RelayCloseCode.BadCredential, "unexpected_frame");
      break;
  }
}

interface Challenge {
  readonly challengeId: string;
  readonly nonceB64: string;
  readonly relayHostId: string;
  readonly relayEpoch: number;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
  readonly controlResumeSecret?: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

async function establishSession(
  state: RelayState,
  socket: RelaySocket,
  ch: Challenge,
  msg: Extract<HostToRelayControl, { type: "host-proof" }>,
  controlIsOpen: () => boolean,
): Promise<HostSession | undefined> {
  const { hosts, detachedHosts, store, options, refreshTimer } = state;
  const pingIntervalMs = options.pingIntervalMs ?? RELAY_LIMITS.pingIntervalMs;
  const silentTimeoutMs =
    options.silentTimeoutMs ?? RELAY_LIMITS.silentTimeoutMs;
  clearTimeout(ch.timer);
  if (msg.challengeId !== ch.challengeId) {
    closeWith(socket, RelayCloseCode.BadCredential, "bad_challenge_id");
    return undefined;
  }
  let pubKey: Awaited<ReturnType<typeof importEd25519PublicKey>> | undefined =
    undefined;
  try {
    pubKey = await importEd25519PublicKey(ch.hostEd25519PubB64);
  } catch {
    closeWith(socket, RelayCloseCode.BadCredential, "bad_host_key");
    return undefined;
  }
  const transcript = buildHostProofTranscript({
    relayHostId: ch.relayHostId,
    relayEpoch: ch.relayEpoch,
    challengeId: ch.challengeId,
    nonceB64: ch.nonceB64,
    hostX25519PubB64: ch.hostX25519PubB64,
    hostEd25519PubB64: ch.hostEd25519PubB64,
  });
  const verified = await verifyEd25519(pubKey, msg.signatureB64, transcript);
  if (!verified) {
    closeWith(socket, RelayCloseCode.BadCredential, "invalid_proof");
    return undefined;
  }
  if (!controlIsOpen()) {
    return undefined;
  }
  let storedHost: ReturnType<RelayLedger["upsertHost"]> | undefined = undefined;
  try {
    storedHost = store.upsertHost({
      relayHostId: ch.relayHostId,
      hostX25519PubB64: ch.hostX25519PubB64,
      hostEd25519PubB64: ch.hostEd25519PubB64,
      relayEpoch: ch.relayEpoch,
    });
  } catch {
    closeWith(socket, RelayCloseCode.BadCredential, "host_key_mismatch");
    return undefined;
  }

  const incomingResumeHash =
    ch.controlResumeSecret === undefined
      ? undefined
      : await sha256B64Url(ch.controlResumeSecret);
  const controlResumeSecret = randomTokenB64Url(32);
  const controlResumeSecretHash = await sha256B64Url(controlResumeSecret);
  if (!controlIsOpen()) {
    return undefined;
  }

  const existing = hosts.get(ch.relayHostId);
  const detached = detachedHosts.get(ch.relayHostId);
  const prior = existing ?? detached?.session;
  const decision = transport.yuki_relay_control(
    Number(prior !== undefined),
    Number(
      prior !== undefined &&
        incomingResumeHash !== undefined &&
        safeEqual(incomingResumeHash, prior.controlResumeSecretHash),
    ),
    detached?.expiresAt ?? -1,
    Date.now(),
    Number(state.draining),
  );
  if (decision === 3) {
    closeWith(socket, RelayCloseCode.Draining, "draining");
    return undefined;
  }
  if (decision !== 0 && decision !== 1 && decision !== 2) {
    throw new Error("Unexpected relay control decision");
  }
  const resumed = decision === 1 && prior !== undefined;
  if (detached !== undefined) {
    clearTimeout(detached.timer);
    detachedHosts.delete(ch.relayHostId);
  }
  const generation = resumed ? prior.generation : state.nextGeneration++;
  const activeConns = resumed
    ? prior.activeConns
    : new Map<string, ActiveConnection>();
  if (prior !== undefined && decision === 2) {
    disconnect(prior, RelayCloseCode.PeerGone, "host_replaced");
  }
  const session: HostSession = {
    relayHostId: ch.relayHostId,
    socket,
    generation,
    relayEpoch: storedHost.relayEpoch,
    controlResumeSecretHash,
    lastHeardAt: Date.now(),
    activeConns,
  };
  hosts.set(ch.relayHostId, session);
  refreshTimer();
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
  return session;
}

export function handleHostControl(
  state: RelayState,
  socket: RelaySocket,
  expectedId?: string,
): void {
  const { options, hosts, detachedHosts, store, refreshTimer } = state;
  const firstFrameMs = options.firstFrameMs ?? RELAY_LIMITS.firstFrameMs;
  const challengeTimeoutMs =
    options.challengeTimeoutMs ?? RELAY_LIMITS.challengeTimeoutMs;
  const detachedHostTtlMs = options.detachedHostTtlMs ?? 30_000;
  if (state.draining) {
    closeWith(socket, RelayCloseCode.Draining, "draining");
    return;
  }

  let authedSession: HostSession | undefined = undefined;
  let pendingChallenge: Challenge | undefined = undefined;
  const firstTimer = setTimeout(() => {
    if (authedSession === undefined && pendingChallenge === undefined) {
      closeWith(socket, RelayCloseCode.BadCredential, "hello_timeout");
    }
  }, firstFrameMs);
  unref(firstTimer);

  let cleanedUp = false;
  const controlIsOpen = (): boolean => !cleanedUp && socket.readyState === OPEN;
  const cleanup = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    clearTimeout(firstTimer);
    if (pendingChallenge !== undefined) {
      clearTimeout(pendingChallenge.timer);
    }
    if (
      !authedSession ||
      hosts.get(authedSession.relayHostId) !== authedSession
    ) {
      return;
    }
    hosts.delete(authedSession.relayHostId);
    refreshTimer();
    if (state.draining) {
      disconnect(
        authedSession,
        RelayCloseCode.HostOffline,
        "host_disconnected",
      );
      return;
    }
    const detachedSession = authedSession;
    const timer = setTimeout(() => {
      const entry = detachedHosts.get(detachedSession.relayHostId);
      if (entry?.session !== detachedSession) {
        return;
      }
      detachedHosts.delete(detachedSession.relayHostId);
      disconnect(
        detachedSession,
        RelayCloseCode.HostOffline,
        "host_control_timeout",
      );
    }, detachedHostTtlMs);
    unref(timer);
    detachedHosts.set(detachedSession.relayHostId, {
      session: detachedSession,
      expiresAt: Date.now() + detachedHostTtlMs,
      timer,
    });
  };

  socket.on("close", cleanup);
  socket.on("error", cleanup);

  let recvChain: Promise<void> = Promise.resolve();
  socket.on("message", (raw) => {
    recvChain = receive(recvChain, raw);
  });
  async function receive(previous: Promise<void>, raw: RawData): Promise<void> {
    try {
      await previous;
      await processControl(raw);
    } catch {
      options.warn?.("[relay] control message error");
      closeWith(socket, RelayCloseCode.PeerGone, "control_error");
    }
  }
  async function processControl(raw: RawData): Promise<void> {
    if (!controlIsOpen()) {
      return;
    }
    const msg = parseJsonObject(raw);
    if (msg?.type === "host-hello" && msg.v !== RELAY_PROTOCOL_VERSION) {
      closeWith(socket, RelayCloseCode.BadCredential, "bad_version");
      return;
    }
    if (!msg || !controlFrame(msg)) {
      closeWith(socket, RelayCloseCode.BadCredential, "bad_control_frame");
      return;
    }
    if (authedSession === undefined) {
      if (msg.type === "host-hello" && pendingChallenge === undefined) {
        clearTimeout(firstTimer);
        if (
          options.joinSecret !== undefined &&
          options.joinSecret !== "" &&
          (typeof msg.joinSecret !== "string" ||
            !safeEqual(msg.joinSecret, options.joinSecret))
        ) {
          closeWith(socket, RelayCloseCode.BadCredential, "bad_join_secret");
          return;
        }
        let derived = "";
        try {
          derived = await deriveRelayHostId(msg.hostX25519PubB64);
        } catch {
          closeWith(
            socket,
            RelayCloseCode.BadCredential,
            "relay_host_id_mismatch",
          );
          return;
        }
        if (!controlIsOpen()) {
          return;
        }
        if (
          derived === "" ||
          derived !== msg.relayHostId ||
          (expectedId !== undefined && expectedId !== derived)
        ) {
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
        const relayEpoch = Math.max(1, stored?.relayEpoch ?? msg.relayEpoch);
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
        unref(timer);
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
        pendingChallenge = undefined;
        authedSession = await establishSession(
          state,
          socket,
          ch,
          msg,
          controlIsOpen,
        );
        return;
      }
      closeWith(socket, RelayCloseCode.BadCredential, "unexpected_frame");
      return;
    }
    handleTrusted(state, authedSession, msg);
  }
}
