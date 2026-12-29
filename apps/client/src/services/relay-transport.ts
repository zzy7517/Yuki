/**
 * Client-side Yuki Relay transport (E2EE v1 + crash-safe credential rotation) returning a standard
 * `WireSocket` so `@yuki/client-transport` and the rest of the app work identically over LAN
 * direct connections and relayed connections.
 */
import { isOneOf, isRecord, parseJson } from "@yuki/json";
import type { DevboxOffer } from "@yuki/client-contracts";
import type { WireSocket, WireSocketEvents } from "@yuki/client-transport";
import {
  beginRotation,
  buildDeviceAuthMessage,
  bytesToBase64Url,
  commitRotation,
  deriveRelayHostId,
  dialCandidates,
  discardRejectedPending,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  needsRotation,
  promoteAcceptedPending,
  randomTokenB64Url,
  RELAY_LIMITS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  sha256B64Url,
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeAuthenticated,
  type E2eeControlPayload,
  type E2eeHello,
  type E2eePayloadTypeValue,
  type E2eeRotateCredentialRequest,
  type PairingOfferV2,
  type RelayClientAuthFrame,
  type RelayClientHelloFrame,
  type RelayRouteMode,
  type ResumeBundle,
} from "@yuki/relay-contract";
import { type WebSocketConnection, connect } from "websocket";
import { platform } from "nsh";

export interface RelayPairingSeed {
  readonly pairNonce: string;
  readonly inviteToken: string;
  readonly inviteExpiresAt: number;
  readonly deviceName: string;
}

/** Persistent relay connection profile stored inside `HostAddress.relay`. */
export interface RelayHostProfile {
  readonly url: string;
  readonly relayHostId: string;
  readonly relayEpoch: number;
  readonly hostName: string;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
  readonly directOrigins: readonly string[];
  readonly deviceId: string;
  readonly deviceEd25519PubB64: string;
  readonly deviceEd25519PrivatePkcs8B64: string;
  readonly resumeBundle: ResumeBundle;
  readonly mode: RelayRouteMode;
  /** Present only until the first pairing handshake commits on the host. */
  readonly pair?: RelayPairingSeed;
}

export class ExpiredPairingError extends Error {
  override name = "ExpiredPairingError";
}

export function pairingExpiry(offer: PairingOfferV2): number {
  return Math.min(offer.expiresAt, offer.relay.inviteExpiresAt);
}

/** Mint a new per-device Ed25519 keypair from a scanned v2 pairing offer. */
export async function createRelayProfileFromOffer(
  offer: PairingOfferV2 | DevboxOffer,
  deviceName = platform.os === "web" ? "Web Browser" : `Yuki (${platform.os})`,
): Promise<{ origin: string; relay: RelayHostProfile }> {
  const inviteExpiresAt =
    "relay" in offer ? pairingExpiry(offer) : offer.expiresAt;
  if (inviteExpiresAt <= Date.now()) {
    throw new ExpiredPairingError();
  }
  const derivedHostId = await deriveRelayHostId(offer.hostX25519PubB64).catch(
    () => "",
  );
  if (derivedHostId === "" || derivedHostId !== offer.relayHostId) {
    throw new Error("Pairing offer host ID does not match host public key.");
  }
  const devPair = await generateEd25519KeyPair();
  const devSer = await exportKeyPair(devPair);
  const deviceId = randomTokenB64Url(12);
  const resumeBundle: ResumeBundle = {};
  const directOrigins = "relay" in offer ? offer.directOrigins : [];
  const origin =
    directOrigins[0] ?? `https://${offer.relayHostId}.relay.yuki.invalid`;
  return {
    origin,
    relay: {
      url: "relay" in offer ? offer.relay.url : offer.url,
      relayHostId: offer.relayHostId,
      relayEpoch: "relay" in offer ? offer.relay.relayEpoch : offer.relayEpoch,
      hostName: offer.hostName,
      hostX25519PubB64: offer.hostX25519PubB64,
      hostEd25519PubB64: offer.hostEd25519PubB64,
      directOrigins,
      deviceId,
      deviceEd25519PubB64: devSer.publicKeyB64,
      deviceEd25519PrivatePkcs8B64: devSer.privateKeyPkcs8B64,
      resumeBundle,
      mode: ("relay" in offer ? offer.mode : undefined) ?? "relay-only",
      pair: {
        pairNonce: offer.pairNonce,
        inviteToken: "relay" in offer ? offer.relay.inviteToken : "",
        inviteExpiresAt,
        deviceName,
      },
    },
  };
}

function encodeHeaderJson(value: object): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/**
 * In-memory record of a `current` token rejected with 4401 before `relay-hello`, keyed by
 * `${relayHostId}:${deviceId}`, so the next dial falls back to `grace` when available.
 */
const rejectedCurrentTokens = new Map<string, string>();

function profileCredentialKey(
  profile: Pick<RelayHostProfile, "relayHostId" | "deviceId">,
): string {
  return `${profile.relayHostId}:${profile.deviceId}`;
}

export function noteRejectedDialCredential(
  profile: Pick<RelayHostProfile, "relayHostId" | "deviceId">,
  candidateKind: "invite" | "pending" | "current" | "grace",
  credential: string,
): void {
  if (candidateKind === "current") {
    rejectedCurrentTokens.set(profileCredentialKey(profile), credential);
  }
}

export function clearRejectedDialCredential(
  profile: Pick<RelayHostProfile, "relayHostId" | "deviceId">,
): void {
  rejectedCurrentTokens.delete(profileCredentialKey(profile));
}

export function selectDialCredential(profile: RelayHostProfile): {
  credential: string;
  mode: "pair" | "device";
  candidateKind: "invite" | "pending" | "current" | "grace";
} | null {
  const now = Date.now();
  const candidates = dialCandidates(profile.resumeBundle, now);
  // If pairing has not committed yet, try pending resume first (recovers mid-pairing crash),
  // otherwise use the invite token.
  if (profile.pair !== undefined) {
    const first = candidates.at(0);
    if (first !== undefined && first.kind === "pending") {
      return {
        credential: first.token,
        mode: "device",
        candidateKind: "pending",
      };
    }
    if (profile.pair.inviteExpiresAt > now) {
      return {
        credential: profile.pair.inviteToken,
        mode: "pair",
        candidateKind: "invite",
      };
    }
    return null;
  }
  const rejectedCurrent = rejectedCurrentTokens.get(
    profileCredentialKey(profile),
  );
  const next =
    rejectedCurrent === undefined
      ? candidates.at(0)
      : (candidates.find(
          (candidate) =>
            !(
              candidate.kind === "current" &&
              candidate.token === rejectedCurrent
            ),
        ) ?? candidates.at(0));
  if (next === undefined) {
    return null;
  }
  return {
    credential: next.token,
    mode: "device",
    candidateKind: next.kind,
  };
}

type BinarySender = (bytes: Uint8Array) => void | Promise<void>;

function isRelayHello(value: unknown): value is RelayClientHelloFrame {
  return (
    isRecord(value) &&
    value.type === "relay-hello" &&
    value.ok === true &&
    typeof value.connId === "string" &&
    isOneOf(value.credentialKind, ["resume", "invite"]) &&
    (value.acceptedAs === undefined ||
      isOneOf(value.acceptedAs, ["current", "grace"])) &&
    (value.resumeExpiresAt === undefined ||
      typeof value.resumeExpiresAt === "number") &&
    typeof value.relayEpoch === "number" &&
    isRecord(value.e2eeReady) &&
    value.e2eeReady.v === E2EE_VERSION &&
    typeof value.e2eeReady.sessionIdB64 === "string" &&
    typeof value.e2eeReady.hostEphemeralPubB64 === "string" &&
    typeof value.e2eeReady.hostNonceB64 === "string"
  );
}

/** Raw sockets differ in authentication transport and frame delivery. Both use one session state. */
interface RelayChannel {
  url: string;
  auth: RelayClientAuthFrame;
  isClosed(): boolean;
  bind(send: BinarySender, close: () => void): void;
  hello(text: string, send: BinarySender): Promise<void>;
  frame(bytes: Uint8Array): Promise<void>;
  end(code: number | null, reason: string): void;
  closed(code: number | null, gotHello: boolean, reason: string): void;
}

async function closeNative(ws: WebSocketConnection): Promise<void> {
  try {
    await ws.close();
  } catch {
    // The server may have closed this connection while it was being cancelled.
  }
}

async function connectNative(channel: RelayChannel): Promise<void> {
  let nativeWs: WebSocketConnection | undefined = undefined;
  try {
    nativeWs = await connect(channel.url, {
      headers: {
        Authorization: `Bearer ${channel.auth.credential}`,
        "x-yuki-e2ee-hello": encodeHeaderJson(channel.auth.e2eeHello),
      },
    });
  } catch {
    channel.end(1006, "connect_failed");
    return;
  }
  if (channel.isClosed()) {
    await closeNative(nativeWs);
    return;
  }
  const ws = nativeWs;
  let writes: Promise<void> = Promise.resolve();
  async function writeAfter(
    previous: Promise<void>,
    bytes: Uint8Array,
  ): Promise<void> {
    await previous;
    if (!channel.isClosed()) {
      await ws.write(bytes);
    }
  }
  const send = async (bytes: Uint8Array): Promise<void> => {
    writes = writeAfter(writes, bytes);
    await writes;
  };

  let gotHello = false;
  channel.bind(send, () => {
    void closeNative(ws);
  });
  try {
    const first = await ws.read();
    if (channel.isClosed() || typeof first !== "string") {
      channel.closed(ws.closeCode, false, ws.closeReason ?? "");
      return;
    }
    gotHello = true;
    await channel.hello(first, send);

    while (!channel.isClosed()) {
      const frame = await ws.read();
      if (channel.isClosed() || frame === null) {
        break;
      }
      if (frame instanceof Uint8Array) {
        await channel.frame(frame);
      }
    }
    channel.closed(ws.closeCode, true, ws.closeReason ?? "");
  } catch {
    channel.closed(ws.closeCode, gotHello, ws.closeReason ?? "");
  }
}

function connectBrowser(channel: RelayChannel): void {
  // Browser WebSocket path: cannot send custom headers, so sends first-frame `relay-auth`.
  const browserWs = new WebSocket(channel.url);
  browserWs.binaryType = "arraybuffer";
  const close = (): void => {
    try {
      browserWs.close();
    } catch {
      // The browser may already have closed the socket.
    }
  };
  const sendBrowser = (bytes: Uint8Array): void => {
    if (!channel.isClosed() && browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(bytes);
    }
  };

  channel.bind(sendBrowser, close);
  let gotHello = false;
  let recvChain: Promise<void> = Promise.resolve();
  browserWs.addEventListener("open", () => {
    if (channel.isClosed()) {
      return;
    }
    browserWs.send(JSON.stringify(channel.auth));
  });
  async function receive(
    previous: Promise<void>,
    data: unknown,
  ): Promise<void> {
    try {
      await previous;
      if (channel.isClosed()) {
        return;
      }
      if (!gotHello && typeof data === "string") {
        gotHello = true;
        await channel.hello(data, sendBrowser);
        return;
      }
      if (data instanceof ArrayBuffer) {
        await channel.frame(new Uint8Array(data));
      }
    } catch {
      channel.end(RelayCloseCode.PeerGone, "frame_error");
    }
  }
  browserWs.addEventListener("message", (event: unknown) => {
    if (isRecord(event)) {
      recvChain = receive(recvChain, event.data);
    }
  });
  browserWs.addEventListener("close", (event: unknown) => {
    const code =
      isRecord(event) && typeof event.code === "number" ? event.code : null;
    const reason =
      isRecord(event) && typeof event.reason === "string" ? event.reason : "";
    channel.closed(code, gotHello, reason);
  });
  browserWs.addEventListener("error", () => {
    browserWs.close();
  });
}

/**
 * Open one E2EE v1 relayed WebSocket implementing `WireSocket`.
 * Supports both native nsh `websocket.connect` (upgrade headers + binary Uint8Array frames)
 * and browser `WebSocket` (first-frame `relay-auth` + ArrayBuffer binary frames).
 */
export function openRelaySocket(
  initialProfile: RelayHostProfile,
  events: WireSocketEvents,
  options?: {
    onProfileChange?: (next: RelayHostProfile) => void;
    tunnel?: { url: string; ticket: string };
    onCloseCode?: (code: number | null, reason: string) => void;
  },
): WireSocket {
  let profile = initialProfile;
  let closed = false;
  // Closing the socket can race every asynchronous step of the handshake.
  const isClosed = (): boolean => closed;
  let authenticated = false;
  const isAuthenticated = (): boolean => authenticated;
  let cipher: E2eeSession | undefined;
  let sendQueue: Promise<void> = Promise.resolve();
  let sendRawBinary: BinarySender | undefined = undefined;
  let closeRaw: (() => void) | undefined;
  let rotating = false;
  let pendingResumeExpiresAt: number | undefined;

  const updateProfile = (next: RelayHostProfile): void => {
    profile = next;
    options?.onProfileChange?.(next);
  };

  const enqueueEncrypted = (
    payloadType: E2eePayloadTypeValue,
    plaintext: string,
    fatalOnError: boolean,
  ): void => {
    if (closed || cipher === undefined || !sendRawBinary) {
      return;
    }
    const activeCipher = cipher;
    const activeSend = sendRawBinary;
    sendQueue = sendQueue
      .then(async () => {
        if (closed) {
          return;
        }
        const sealed = await activeCipher.encrypt(payloadType, plaintext);
        if (!isClosed()) {
          await activeSend(sealed);
        }
      })
      .catch(() => {
        if (fatalOnError) {
          end(RelayCloseCode.PeerGone, "send_failed");
        }
      });
  };

  const maybeRotateCredential = async (): Promise<void> => {
    if (
      closed ||
      !authenticated ||
      rotating ||
      profile.pair !== undefined ||
      (profile.resumeBundle.current !== undefined &&
        !needsRotation(profile.resumeBundle, Date.now()))
    ) {
      return;
    }
    rotating = true;
    try {
      const pending = profile.resumeBundle.pending ?? {
        reqId: randomTokenB64Url(12),
        token: randomTokenB64Url(32),
        createdAt: Date.now(),
      };
      if (profile.resumeBundle.pending === undefined) {
        updateProfile({
          ...profile,
          resumeBundle: beginRotation(profile.resumeBundle, pending),
        });
      }
      const resumeTokenHash = await sha256B64Url(pending.token);
      if (isClosed() || !isAuthenticated()) {
        return;
      }
      const req: E2eeRotateCredentialRequest = {
        type: "e2ee-rotate-credential",
        reqId: pending.reqId,
        resumeTokenHash,
      };
      enqueueEncrypted(E2eePayloadType.AuthJson, JSON.stringify(req), false);
    } catch {
      rotating = false;
    }
  };

  const end = (code: number | null = null, reason = ""): void => {
    if (closed) {
      return;
    }
    closed = true;
    closeRaw?.();
    options?.onCloseCode?.(code, reason);
    events.close();
  };

  async function start(): Promise<void> {
    const tunnel = options?.tunnel;
    // A lost SSH receipt leaves the same device key and an unconfirmed pair.
    // Prove ownership before deciding whether the original nonce is still needed.
    const recovering = tunnel && profile.pair && profile.resumeBundle.pending;
    const dial = tunnel
      ? {
          credential: tunnel.ticket,
          mode: profile.pair && !recovering ? "pair" : "device",
          candidateKind: "direct",
        }
      : selectDialCredential(profile);
    if (dial === null) {
      end(RelayCloseCode.BadCredential, "no_valid_credential");
      return;
    }

    const clientEph = await generateX25519KeyPair();
    const clientEphSer = await exportKeyPair(clientEph);
    if (isClosed()) {
      return;
    }
    const e2eeHello: E2eeHello = {
      v: E2EE_VERSION,
      clientEphemeralPubB64: clientEphSer.publicKeyB64,
      clientNonceB64: randomTokenB64Url(32),
    };
    const wsUrl =
      tunnel?.url ??
      `${profile.url.replace(/\/+$/u, "")}/v1/connect/${encodeURIComponent(profile.relayHostId)}`;

    const handleHelloAndAuth = async (
      raw: string,
      writeBin: BinarySender,
    ): Promise<void> => {
      const relayHello = parseJson(raw);
      if (!isRecord(relayHello) || relayHello.ok !== true) {
        end(RelayCloseCode.BadCredential, "relay_hello_rejected");
        return;
      }
      if (!isRelayHello(relayHello)) {
        end(RelayCloseCode.PeerGone, "frame_error");
        return;
      }
      if (
        dial.candidateKind === "pending" &&
        relayHello.resumeExpiresAt !== undefined
      ) {
        // Defer promoting pending and deleting `profile.pair` until the host proves
        // identity and device registration via verified `e2ee-authenticated`.
        pendingResumeExpiresAt = relayHello.resumeExpiresAt;
      } else if (dial.candidateKind === "current") {
        clearRejectedDialCredential(profile);
      }
      const session = await E2eeSession.forClient({
        relayHostId: profile.relayHostId,
        hostX25519PubB64: profile.hostX25519PubB64,
        clientEphemeralPrivateKey: clientEph.privateKey,
        hello: e2eeHello,
        ready: relayHello.e2eeReady,
      });
      cipher = session;
      const devPriv = await importEd25519PrivateKey(
        profile.deviceEd25519PrivatePkcs8B64,
      );
      if (isClosed()) {
        return;
      }

      let authFrame: E2eeAuth;
      if (dial.mode === "pair" && profile.pair !== undefined) {
        const pending = profile.resumeBundle.pending ?? {
          reqId: randomTokenB64Url(12),
          token: randomTokenB64Url(32),
          createdAt: Date.now(),
        };
        if (profile.resumeBundle.pending === undefined) {
          updateProfile({
            ...profile,
            resumeBundle: beginRotation(profile.resumeBundle, pending),
          });
        }
        const msg = buildDeviceAuthMessage(
          session.transcriptHashB64,
          profile.deviceId,
          "pair",
          profile.pair.pairNonce,
        );
        authFrame = {
          type: "e2ee-auth",
          v: E2EE_VERSION,
          mode: "pair",
          transcriptHashB64: session.transcriptHashB64,
          pairNonce: profile.pair.pairNonce,
          deviceId: profile.deviceId,
          deviceName: profile.pair.deviceName,
          devicePubKeyB64: profile.deviceEd25519PubB64,
          signatureB64: await signEd25519(devPriv, msg),
          resumeTokenHash: await sha256B64Url(pending.token),
          installReqId: pending.reqId,
        };
      } else {
        const msg = buildDeviceAuthMessage(
          session.transcriptHashB64,
          profile.deviceId,
          "device",
        );
        authFrame = {
          type: "e2ee-auth",
          v: E2EE_VERSION,
          mode: "device",
          transcriptHashB64: session.transcriptHashB64,
          deviceId: profile.deviceId,
          signatureB64: await signEd25519(devPriv, msg),
        };
      }
      const sealed = await session.encrypt(
        E2eePayloadType.AuthJson,
        JSON.stringify(authFrame),
      );
      if (!isClosed()) {
        await writeBin(sealed);
      }
    };

    const handleEncryptedFrame = async (bytes: Uint8Array): Promise<void> => {
      if (closed || cipher === undefined) {
        return;
      }
      const decrypted = await cipher.decrypt(bytes);
      if (isClosed()) {
        return;
      }
      const text = cipher.decodeText(decrypted);
      if (decrypted.payloadType === E2eePayloadType.AuthJson) {
        if (!authenticated) {
          const msg = JSON.parse(text) as E2eeAuthenticated;
          if (
            msg.type !== "e2ee-authenticated" ||
            msg.v !== E2EE_VERSION ||
            msg.transcriptHashB64 !== cipher.transcriptHashB64 ||
            msg.deviceId !== profile.deviceId ||
            msg.hostEd25519PubB64 !== profile.hostEd25519PubB64
          ) {
            end(RelayCloseCode.BadCredential, "host_key_mismatch");
            return;
          }
          const hostEdPub = await importEd25519PublicKey(
            profile.hostEd25519PubB64,
          );
          const validSig = await verifyEd25519(
            hostEdPub,
            msg.hostSignatureB64,
            `yuki-host-auth-v1\n${cipher.transcriptHashB64}\n${profile.deviceId}`,
          );
          if (isClosed()) {
            return;
          }
          if (!validSig) {
            end(RelayCloseCode.BadCredential, "host_signature_invalid");
            return;
          }
          if (
            msg.resumeCommitted === true &&
            profile.resumeBundle.pending !== undefined
          ) {
            const committed = commitRotation(
              profile.resumeBundle,
              profile.resumeBundle.pending.reqId,
              msg.resumeExpiresAt ?? Date.now() + RELAY_LIMITS.resumeTtlMs,
            );
            clearRejectedDialCredential(profile);
            const { pair: _done, ...rest } = profile;
            updateProfile({ ...rest, resumeBundle: committed });
          } else if (
            tunnel &&
            profile.pair &&
            (recovering || msg.resumeCommitted === false)
          ) {
            // Pairing was committed by Devbox. Install the independent relay
            // token over the authenticated channel when the relay is available.
            const { pair: _done, ...paired } = profile;
            updateProfile(paired);
          } else if (
            dial.candidateKind === "pending" &&
            pendingResumeExpiresAt !== undefined &&
            profile.resumeBundle.pending?.token === dial.credential
          ) {
            const promoted = promoteAcceptedPending(
              profile.resumeBundle,
              pendingResumeExpiresAt,
            );
            clearRejectedDialCredential(profile);
            const { pair: _done, ...rest } = profile;
            updateProfile({ ...rest, resumeBundle: promoted });
          }
          authenticated = true;
          events.open();
          if (!tunnel) {
            void maybeRotateCredential();
          }
          return;
        }

        const control = JSON.parse(text) as E2eeControlPayload;
        if (
          tunnel &&
          control.type === "e2ee-relay-available" &&
          typeof control.url === "string" &&
          /^wss?:\/\//u.test(control.url)
        ) {
          if (control.url !== profile.url) {
            rotating = false;
            updateProfile({ ...profile, url: control.url, resumeBundle: {} });
          }
          void maybeRotateCredential();
          return;
        }
        if (control.type === "e2ee-rotate-credential-result") {
          rotating = false;
          if (
            control.ok &&
            control.committed === true &&
            typeof control.expiresAt === "number" &&
            profile.resumeBundle.pending?.reqId === control.reqId
          ) {
            clearRejectedDialCredential(profile);
            updateProfile({
              ...profile,
              resumeBundle: commitRotation(
                profile.resumeBundle,
                control.reqId,
                control.expiresAt,
                Date.now(),
              ),
            });
          } else if (
            !control.ok &&
            control.committed === false &&
            profile.resumeBundle.pending?.reqId === control.reqId
          ) {
            updateProfile({
              ...profile,
              resumeBundle: discardRejectedPending(profile.resumeBundle),
            });
          }
        }
        return;
      }
      if (decrypted.payloadType === E2eePayloadType.WireText && authenticated) {
        events.message(text);
      }
    };

    const handleBadCredentialClose = (
      code: number | null,
      gotHello: boolean,
    ): void => {
      if (code !== RelayCloseCode.BadCredential) {
        return;
      }
      if (
        dial.candidateKind === "pending" &&
        profile.resumeBundle.pending?.token === dial.credential &&
        (!gotHello || (!authenticated && profile.pair !== undefined))
      ) {
        updateProfile({
          ...profile,
          resumeBundle: discardRejectedPending(profile.resumeBundle),
        });
      } else if (!gotHello && dial.candidateKind === "current") {
        noteRejectedDialCredential(
          profile,
          dial.candidateKind,
          dial.credential,
        );
      } else if (!gotHello && dial.candidateKind === "grace") {
        clearRejectedDialCredential(profile);
      }
    };

    const channel: RelayChannel = {
      url: wsUrl,
      auth: {
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: dial.credential,
        deviceId: profile.deviceId,
        e2eeHello,
      },
      isClosed,
      bind(send, close): void {
        sendRawBinary = send;
        closeRaw = close;
      },
      hello: handleHelloAndAuth,
      frame: handleEncryptedFrame,
      end,
      closed(code, gotHello, reason): void {
        if (closed) {
          return;
        }
        if (
          recovering &&
          code === RelayCloseCode.BadCredential &&
          reason === "unknown_direct_device"
        ) {
          updateProfile({
            ...profile,
            resumeBundle: discardRejectedPending(profile.resumeBundle),
          });
          end(code, "retry_credential");
          return;
        }
        const rejected =
          reason === "unknown_credential" ||
          reason === "credential_expired" ||
          reason === "";
        if (rejected) {
          handleBadCredentialClose(code, gotHello);
        }
        // A rejected pending/current credential may leave an invite or grace
        // token to try. Keep the same device until the candidates are exhausted.
        if (
          !tunnel &&
          code === RelayCloseCode.BadCredential &&
          !gotHello &&
          (dial.candidateKind === "pending" ||
            dial.candidateKind === "current") &&
          rejected
        ) {
          const next = selectDialCredential(profile);
          if (next && next.credential !== dial.credential) {
            end(code, "retry_credential");
            return;
          }
        }
        end(code, reason);
      },
    };
    if (platform.os === "web") {
      connectBrowser(channel);
    } else {
      await connectNative(channel);
    }
  }

  async function open(): Promise<void> {
    try {
      await start();
    } catch {
      end(RelayCloseCode.PeerGone, "relay_error");
    }
  }
  void open();

  return {
    send(text: string) {
      if (closed || !authenticated || cipher === undefined || !sendRawBinary) {
        throw new Error("Not connected.");
      }
      enqueueEncrypted(E2eePayloadType.WireText, text, true);
    },
    close() {
      end(1000, "client_closed");
    },
  };
}
