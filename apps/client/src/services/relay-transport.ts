/**
 * Client-side Yuki Relay transport (E2EE v1 + crash-safe credential rotation) returning a standard
 * `WireSocket` so `@yuki/client-contracts/wire` and the rest of the app work identically over LAN
 * direct connections and relayed connections.
 */
import type { AttachmentReadChunkResult } from "@yuki/client-contracts";
import type { WireSocket, WireSocketEvents } from "@yuki/client-contracts/wire";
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
import type { WebSocketConnection } from "websocket";
import { platform } from "nsh";
import { connect } from "websocket";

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
  offer: PairingOfferV2,
  deviceName = platform.os === "web" ? "Web Browser" : `Yuki (${platform.os})`,
): Promise<{ origin: string; relay: RelayHostProfile }> {
  const inviteExpiresAt = pairingExpiry(offer);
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
  const origin =
    offer.directOrigins[0] ?? `https://${offer.relayHostId}.relay.yuki.invalid`;
  return {
    origin,
    relay: {
      url: offer.relay.url,
      relayHostId: offer.relayHostId,
      relayEpoch: offer.relay.relayEpoch,
      hostName: offer.hostName,
      hostX25519PubB64: offer.hostX25519PubB64,
      hostEd25519PubB64: offer.hostEd25519PubB64,
      directOrigins: offer.directOrigins,
      deviceId,
      deviceEd25519PubB64: devSer.publicKeyB64,
      deviceEd25519PrivatePkcs8B64: devSer.privateKeyPkcs8B64,
      resumeBundle,
      mode: offer.mode ?? "relay-only",
      pair: {
        pairNonce: offer.pairNonce,
        inviteToken: offer.relay.inviteToken,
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
    const first = candidates[0];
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
      ? candidates[0]
      : (candidates.find(
          (candidate) =>
            !(
              candidate.kind === "current" &&
              candidate.token === rejectedCurrent
            ),
        ) ?? candidates[0]);
  if (next === undefined) return null;
  return {
    credential: next.token,
    mode: "device",
    candidateKind: next.kind,
  };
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
    onCloseCode?: (code: number | null, reason: string) => void;
  },
): WireSocket {
  let profile = initialProfile;
  let closed = false;
  // Closing the socket can race every asynchronous step of the handshake.
  const isClosed = (): boolean => closed;
  let authenticated = false;
  let cipher: E2eeSession | undefined;
  let sendQueue: Promise<void> = Promise.resolve();
  let sendRawBinary: ((bytes: Uint8Array) => Promise<void>) | undefined;
  let closeRaw: (() => void) | undefined;
  let rotating = false;
  let pendingResumeExpiresAt: number | undefined;

  const updateProfile = (next: RelayHostProfile) => {
    profile = next;
    options?.onProfileChange?.(next);
  };

  const enqueueEncrypted = (
    payloadType: E2eePayloadTypeValue,
    plaintext: string,
    fatalOnError: boolean,
  ) => {
    if (closed || cipher === undefined || !sendRawBinary) return;
    const activeCipher = cipher;
    const activeSend = sendRawBinary;
    sendQueue = sendQueue
      .then(async () => {
        if (closed) return;
        const sealed = await activeCipher.encrypt(payloadType, plaintext);
        if (!closed) await activeSend(sealed);
      })
      .catch(() => {
        if (fatalOnError) end(RelayCloseCode.PeerGone, "send_failed");
      });
  };

  const maybeRotateCredential = async (): Promise<void> => {
    if (
      closed ||
      !authenticated ||
      rotating ||
      profile.pair !== undefined ||
      !needsRotation(profile.resumeBundle, Date.now())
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
      if (closed || !authenticated) return;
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

  const end = (code: number | null = null, reason = "") => {
    if (closed) return;
    closed = true;
    closeRaw?.();
    options?.onCloseCode?.(code, reason);
    events.close();
  };

  void (async () => {
    const dial = selectDialCredential(profile);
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
    const wsUrl = `${profile.url.replace(/\/+$/, "")}/v1/connect/${encodeURIComponent(profile.relayHostId)}`;

    const handleHelloAndAuth = async (
      relayHello: RelayClientHelloFrame,
      writeBin: (bytes: Uint8Array) => Promise<void>,
    ): Promise<void> => {
      if (!relayHello.ok) {
        end(RelayCloseCode.BadCredential, "relay_hello_rejected");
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
      if (closed || cipher === undefined) return;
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
          void maybeRotateCredential();
          return;
        }

        const control = JSON.parse(text) as E2eeControlPayload;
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
      // An earlier attempt may finish closing after a replacement has begun using this token.
      if (closed || code !== RelayCloseCode.BadCredential) {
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

    if (platform.os !== "web") {
      let nativeWs: WebSocketConnection | undefined;
      closeRaw = () => {
        void nativeWs?.close().catch(() => {});
      };
      try {
        nativeWs = await connect(wsUrl, {
          headers: {
            Authorization: `Bearer ${dial.credential}`,
            "x-yuki-e2ee-hello": encodeHeaderJson(e2eeHello),
          },
        });
      } catch {
        end(1006, "connect_failed");
        return;
      }
      if (closed) {
        await nativeWs.close().catch(() => {});
        return;
      }
      const ws = nativeWs;
      let writes: Promise<void> = Promise.resolve();
      sendRawBinary = (bytes: Uint8Array) => {
        writes = writes.then(async () => {
          if (!closed) await ws.write(bytes);
        });
        return writes;
      };

      try {
        const first = await ws.read();
        if (closed || typeof first !== "string") {
          handleBadCredentialClose(ws.closeCode, false);
          end(ws.closeCode, ws.closeReason ?? "");
          return;
        }
        const relayHello = JSON.parse(first) as RelayClientHelloFrame;
        await handleHelloAndAuth(relayHello, sendRawBinary);

        while (!isClosed()) {
          const frame = await ws.read();
          if (closed || frame === null) break;
          if (frame instanceof Uint8Array) {
            await handleEncryptedFrame(frame);
          }
        }
        handleBadCredentialClose(ws.closeCode, true);
        end(ws.closeCode, ws.closeReason ?? "");
      } catch {
        end(ws.closeCode, ws.closeReason ?? "");
      }
      return;
    }

    // Browser WebSocket path: cannot send custom headers, so sends first-frame `relay-auth`.
    const browserWs = new WebSocket(wsUrl);
    browserWs.binaryType = "arraybuffer";
    closeRaw = () => {
      try {
        browserWs.close();
      } catch {}
    };
    sendRawBinary = async (bytes: Uint8Array) => {
      if (!closed && browserWs.readyState === WebSocket.OPEN) {
        browserWs.send(bytes);
      }
    };

    let gotHello = false;
    let recvChain: Promise<void> = Promise.resolve();
    browserWs.addEventListener("open", () => {
      if (closed) return;
      const auth: RelayClientAuthFrame = {
        type: "relay-auth",
        v: RELAY_PROTOCOL_VERSION,
        credential: dial.credential,
        deviceId: profile.deviceId,
        e2eeHello,
      };
      browserWs.send(JSON.stringify(auth));
    });
    browserWs.addEventListener("message", (rawEvent: unknown) => {
      const data = (rawEvent as { data?: unknown }).data;
      recvChain = recvChain
        .then(async () => {
          if (closed) return;
          if (!gotHello && typeof data === "string") {
            gotHello = true;
            const relayHello = JSON.parse(data) as RelayClientHelloFrame;
            await handleHelloAndAuth(relayHello, sendRawBinary!);
            return;
          }
          if (data instanceof ArrayBuffer) {
            await handleEncryptedFrame(new Uint8Array(data));
          }
        })
        .catch(() => end(RelayCloseCode.PeerGone, "frame_error"));
    });
    browserWs.addEventListener("close", (rawEvent: unknown) => {
      const code =
        typeof (rawEvent as { code?: unknown }).code === "number"
          ? (rawEvent as { code: number }).code
          : null;
      handleBadCredentialClose(code, gotHello);
      end(code, "");
    });
    browserWs.addEventListener("error", () => {
      browserWs.close();
    });
  })().catch(() => end(RelayCloseCode.PeerGone, "relay_error"));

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

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason !== "" ? reason : "Aborted",
  );
  err.name = "AbortError";
  return err;
}

/**
 * Fetch a full attachment over the encrypted Wire channel via chunked `attachments.readChunk`
 * calls (384 KiB per chunk), avoiding direct HTTP requests when connected through a Relay.
 */
export async function readAttachmentOverWire(
  readChunk: (args: {
    attachmentId: string;
    offset?: number;
    length?: number;
  }) => Promise<AttachmentReadChunkResult>,
  attachmentId: string,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<{ contentType: string; name: string; bytes: Uint8Array }> {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let totalSize = 0;
  let contentType = "application/octet-stream";
  let name = "file";

  const awaitWithAbort = <T>(work: Promise<T>): Promise<T> => {
    if (signal === undefined) return work;
    if (signal.aborted) return Promise.reject(createAbortError(signal));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(createAbortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };

  for (;;) {
    if (signal?.aborted) throw createAbortError(signal);
    const part = await awaitWithAbort(readChunk({ attachmentId, offset }));
    if (signal?.aborted) throw createAbortError(signal);
    contentType = part.contentType;
    name = part.name;
    totalSize = part.size;
    if (part.data.length > 0) {
      const binary = atob(part.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      chunks.push(bytes);
      offset += bytes.byteLength;
    }
    if (totalSize > 0) {
      onProgress?.(Math.min(1, offset / totalSize));
    }
    if (part.done || part.data.length === 0) break;
  }
  const combined = new Uint8Array(offset);
  let pos = 0;
  for (const chunk of chunks) {
    combined.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return { contentType, name, bytes: combined };
}
