/**
 * Shared protocol constants, close codes, control/data handshake frames, and v2 pairing offers
 * for Yuki Relay (Client <-> Relay <-> Host).
 */

export const RELAY_PROTOCOL_VERSION = 1 as const;
export const E2EE_VERSION = 1 as const;

export const RELAY_LIMITS = {
  /** Control-plane JSON frame cap. */
  maxControlFrameBytes: 1 * 1024 * 1024,
  /** Data-plane encrypted frame cap (aligned with host pipe 8 MiB + headroom). */
  maxDataFrameBytes: 8 * 1024 * 1024 + 64 * 1024,
  /** Maximum concurrent client data legs per host. */
  maxConnsPerHost: 8,
  /** Control-plane ping cadence and silence deadline (mirrored on both ends). */
  pingIntervalMs: 15_000,
  silentTimeoutMs: 75_000,
  /** Initial auth/hello and challenge/proof deadlines. */
  firstFrameMs: 5000,
  /** Desktop connector budget before a possible handoff to Relay. */
  sshConnectMs: 15_000,
  challengeTimeoutMs: 10_000,
  /** Deadline for the host to open its outbound data leg after conn-open. */
  attachDeadlineMs: 10_000,
  /** One-time pairing invite lifetime and retry cap. */
  inviteTtlMs: 10 * 60_000,
  inviteMaxUses: 5,
  inviteCooldownMs: 2000,
  /** Long-lived resume credential lifetime and rotation grace overlap. */
  resumeTtlMs: 30 * 24 * 60 * 60_000,
  graceTtlMs: 24 * 60 * 60_000,
  /** Splice forwarder backpressure and wedged-link guard thresholds. */
  spliceLowWaterBytes: 64 * 1024,
  spliceHighWaterBytes: 256 * 1024,
  spliceMaxQueueBytes: 8 * 1024 * 1024 + 256 * 1024,
  spliceMaxQueueFrames: 4096,
  spliceProcessBudgetBytes: 64 * 1024 * 1024,
  stallWindowMs: 10_000,
  stallMinBytesPerSec: 64 * 1024,
  /** Consecutive decryption failures before dropping the data leg. */
  maxDecryptFailures: 5,
} as const;

/** Custom WebSocket close codes shared between relay, host, and client. */
export const RelayCloseCode = {
  /** Local desktop connector only. SSH failed before reaching the Host. */
  SshUnreachable: 4410,
  BadCredential: 4401,
  HostOffline: 4404,
  PeerGone: 4408,
  WrongCell: 4409,
  OverloadedOrWedged: 4429,
  Draining: 4503,
} as const;

export type RelayCloseCodeValue =
  (typeof RelayCloseCode)[keyof typeof RelayCloseCode];

/** Binary header payload types inside E2EE v1 frames. */
export const E2eePayloadType = {
  WireText: 1,
  AuthJson: 2,
  Binary: 3,
} as const;

export type E2eePayloadTypeValue =
  (typeof E2eePayloadType)[keyof typeof E2eePayloadType];

/** Traffic direction encoded into the 42-byte E2EE frame header AAD. */
export const E2eeDirection = {
  ClientToHost: 1,
  HostToClient: 2,
} as const;

export type E2eeDirectionValue =
  (typeof E2eeDirection)[keyof typeof E2eeDirection];

export type RelayRouteMode = "auto" | "relay-only";

// ------------------------------------------------------------------- E2EE handshake payloads

/** Client -> Host (carried inside relay connect header or first frame). */
export interface E2eeHello {
  readonly v: typeof E2EE_VERSION;
  readonly clientEphemeralPubB64: string;
  readonly clientNonceB64: string;
}

/** Host -> Client (carried inside host data attach header or first frame). */
export interface E2eeReady {
  readonly v: typeof E2EE_VERSION;
  readonly sessionIdB64: string;
  readonly hostEphemeralPubB64: string;
  readonly hostNonceB64: string;
}

/** Client -> Host (encrypted as AuthJson counter 0). */
export type E2eeAuth =
  | {
      readonly type: "e2ee-auth";
      readonly v: typeof E2EE_VERSION;
      readonly mode: "pair";
      readonly transcriptHashB64: string;
      readonly pairNonce: string;
      readonly deviceId: string;
      readonly deviceName: string;
      readonly devicePubKeyB64: string;
      readonly signatureB64: string;
      readonly resumeTokenHash: string;
      readonly installReqId: string;
    }
  | {
      readonly type: "e2ee-auth";
      readonly v: typeof E2EE_VERSION;
      readonly mode: "device";
      readonly transcriptHashB64: string;
      readonly deviceId: string;
      readonly signatureB64: string;
    };

/** Host -> Client (encrypted as AuthJson counter 0). */
export interface E2eeAuthenticated {
  readonly type: "e2ee-authenticated";
  readonly v: typeof E2EE_VERSION;
  readonly transcriptHashB64: string;
  readonly deviceId: string;
  readonly hostEd25519PubB64: string;
  readonly hostSignatureB64: string;
  readonly resumeCommitted?: boolean;
  readonly resumeExpiresAt?: number;
}

/** Client -> Host encrypted control message for credential rotation. */
export interface E2eeRotateCredentialRequest {
  readonly type: "e2ee-rotate-credential";
  readonly reqId: string;
  readonly resumeTokenHash: string;
}

/** Host -> Client encrypted reply confirming credential rotation commit. */
export interface E2eeRotateCredentialResult {
  readonly type: "e2ee-rotate-credential-result";
  readonly reqId: string;
  readonly ok: boolean;
  readonly committed?: boolean;
  readonly expiresAt?: number;
  readonly error?: string;
}

/** An already authenticated SSH channel can provision relay access without a second pairing. */
export interface E2eeRelayAvailable {
  readonly type: "e2ee-relay-available";
  readonly url: string;
}

export type E2eeControlPayload =
  | E2eeRelayAvailable
  | E2eeAuth
  | E2eeAuthenticated
  | E2eeRotateCredentialRequest
  | E2eeRotateCredentialResult;

// ------------------------------------------------------------------- Relay control plane (Host <-> Relay)

export type HostToRelayControl =
  | {
      readonly type: "host-hello";
      readonly v: typeof RELAY_PROTOCOL_VERSION;
      readonly relayHostId: string;
      readonly relayEpoch: number;
      readonly hostX25519PubB64: string;
      readonly hostEd25519PubB64: string;
      readonly controlResumeSecret?: string;
      readonly joinSecret?: string;
    }
  | {
      readonly type: "host-proof";
      readonly challengeId: string;
      readonly signatureB64: string;
    }
  | { readonly type: "pong"; readonly ts: number }
  | { readonly type: "ping"; readonly ts: number }
  | {
      readonly type: "invite-create";
      readonly reqId: string;
      readonly inviteTokenHash: string;
      readonly expiresAt: number;
      readonly maxUses: number;
    }
  | {
      readonly type: "credential-install";
      readonly reqId: string;
      readonly deviceId: string;
      readonly resumeTokenHash: string;
      readonly expiresAt: number;
      readonly graceMs?: number;
      readonly connId?: string;
    }
  | {
      readonly type: "device-revoke";
      readonly reqId: string;
      readonly deviceId: string;
    };

export type RelayToHostControl =
  | {
      readonly type: "host-challenge";
      readonly challengeId: string;
      readonly nonceB64: string;
      readonly relayEpoch: number;
      readonly expiresAt: number;
    }
  | {
      readonly type: "hello-ack";
      readonly generation: number;
      readonly relayEpoch: number;
      readonly controlResumeSecret: string;
      readonly pingIntervalMs: number;
      readonly silentTimeoutMs: number;
      readonly activeConnIds: readonly string[];
    }
  | { readonly type: "ping"; readonly ts: number }
  | { readonly type: "pong"; readonly ts: number }
  | {
      readonly type: "conn-open";
      readonly connId: string;
      readonly connTicket: string;
      readonly credentialKind: "invite" | "resume";
      readonly deviceId?: string;
      readonly attachDeadlineMs: number;
      readonly e2eeHello: E2eeHello;
    }
  | {
      readonly type: "invite-created";
      readonly reqId: string;
      readonly ok: boolean;
      readonly error?: string;
    }
  | {
      readonly type: "credential-installed";
      readonly reqId: string;
      readonly deviceId: string;
      readonly committed: boolean;
      readonly expiresAt: number;
      readonly error?: string;
    }
  | {
      readonly type: "device-revoked";
      readonly reqId: string;
      readonly deviceId: string;
      readonly ok: boolean;
    }
  | {
      readonly type: "drain";
      readonly reason: string;
      readonly graceMs: number;
    }
  | {
      readonly type: "relay-moved";
      readonly relayUrl: string;
      readonly relayEpoch: number;
    };

// ------------------------------------------------------------------- Relay data plane (Client <-> Relay)

/** First-frame client authentication (used when browser WebSocket cannot send custom headers). */
export interface RelayClientAuthFrame {
  readonly type: "relay-auth";
  readonly v: typeof RELAY_PROTOCOL_VERSION;
  readonly credential: string;
  readonly deviceId?: string;
  readonly e2eeHello: E2eeHello;
}

/** Relay -> Client after host attaches data leg and splice begins. */
export interface RelayClientHelloFrame {
  readonly type: "relay-hello";
  readonly ok: true;
  readonly connId: string;
  readonly credentialKind: "invite" | "resume";
  readonly acceptedAs?: "current" | "grace";
  readonly resumeExpiresAt?: number;
  readonly relayEpoch: number;
  readonly e2eeReady: E2eeReady;
}

/** Host -> Relay first frame on /v1/host/data/<connId> when headers are not used. */
export interface RelayHostDataAttachFrame {
  readonly type: "host-data-attach";
  readonly connId: string;
  readonly connTicket: string;
  readonly generation: number;
  readonly e2eeReady: E2eeReady;
}

// ------------------------------------------------------------------- Pairing Offer v2

export interface PairingOfferV2 {
  readonly v: 2;
  readonly relayHostId: string;
  readonly hostName: string;
  readonly hostX25519PubB64: string;
  readonly hostEd25519PubB64: string;
  readonly directOrigins: readonly string[];
  readonly pairNonce: string;
  readonly expiresAt: number;
  readonly relay: {
    readonly url: string;
    readonly relayEpoch: number;
    readonly inviteToken: string;
    readonly inviteExpiresAt: number;
  };
  readonly mode?: RelayRouteMode;
}

const PAIR_PREFIX = /^yuki:\/\/pair\?/iu;

function utf8ToBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll(/=+$/gu, "");
}

function base64UrlToUtf8(encoded: string): string {
  const normalized = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const pad = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + "=".repeat(pad));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/** Encode a v2 pairing offer as a scannable/copyable `yuki://pair?v=2&code=...` URI. */
export function encodePairingOffer(offer: PairingOfferV2): string {
  const code = utf8ToBase64Url(JSON.stringify(offer));
  return `yuki://pair?v=2&code=${encodeURIComponent(code)}`;
}

/** Parse a `yuki://pair?v=2&code=...` URI into a validated PairingOfferV2, or undefined if invalid. */
export function parsePairingOffer(text: string): PairingOfferV2 | undefined {
  const trimmed = text.trim();
  if (!PAIR_PREFIX.test(trimmed)) {
    return undefined;
  }
  const query = new URLSearchParams(trimmed.slice(trimmed.indexOf("?") + 1));
  const code = query.get("code");
  if (code === null || code === "") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlToUtf8(code));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const o = parsed as Record<string, unknown>;
  if (
    o.v !== 2 ||
    typeof o.relayHostId !== "string" ||
    o.relayHostId === "" ||
    typeof o.hostName !== "string" ||
    typeof o.hostX25519PubB64 !== "string" ||
    o.hostX25519PubB64 === "" ||
    typeof o.hostEd25519PubB64 !== "string" ||
    o.hostEd25519PubB64 === "" ||
    !Array.isArray(o.directOrigins) ||
    !o.directOrigins.every((item) => typeof item === "string") ||
    typeof o.pairNonce !== "string" ||
    o.pairNonce === "" ||
    typeof o.expiresAt !== "number" ||
    typeof o.relay !== "object" ||
    o.relay === null
  ) {
    return undefined;
  }
  const r = o.relay as Record<string, unknown>;
  if (
    typeof r.url !== "string" ||
    r.url === "" ||
    typeof r.relayEpoch !== "number" ||
    typeof r.inviteToken !== "string" ||
    r.inviteToken === "" ||
    typeof r.inviteExpiresAt !== "number"
  ) {
    return undefined;
  }
  try {
    const parsedUrl = new URL(r.url);
    if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const mode =
    o.mode === "relay-only" || o.mode === "auto" ? o.mode : undefined;
  return {
    v: 2,
    relayHostId: o.relayHostId,
    hostName: o.hostName,
    hostX25519PubB64: o.hostX25519PubB64,
    hostEd25519PubB64: o.hostEd25519PubB64,
    directOrigins: o.directOrigins as string[],
    pairNonce: o.pairNonce,
    expiresAt: o.expiresAt,
    relay: {
      url: r.url,
      relayEpoch: r.relayEpoch,
      inviteToken: r.inviteToken,
      inviteExpiresAt: r.inviteExpiresAt,
    },
    ...(mode === undefined ? {} : { mode }),
  };
}
