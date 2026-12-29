import { isRecord } from "@yuki/json";
import type { RawData } from "./socket";
import {
  RELAY_PROTOCOL_VERSION,
  type E2eeHello,
  type E2eeReady,
  type HostToRelayControl,
} from "@yuki/relay-contract";

export function parseJsonObject(
  raw: RawData,
): Record<string, unknown> | undefined {
  try {
    const data = Array.isArray(raw) ? Buffer.concat(raw) : raw;
    const parsed: unknown = JSON.parse(
      (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString("utf8"),
    );
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function isE2eeHello(value: unknown): value is E2eeHello {
  if (!isRecord(value)) {
    return false;
  }
  const v = value;
  return (
    v.v === 1 &&
    typeof v.clientEphemeralPubB64 === "string" &&
    v.clientEphemeralPubB64.length > 0 &&
    typeof v.clientNonceB64 === "string" &&
    v.clientNonceB64.length > 0
  );
}

export function isE2eeReady(value: unknown): value is E2eeReady {
  if (!isRecord(value)) {
    return false;
  }
  const v = value;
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

export function controlFrame(
  msg: Record<string, unknown>,
): msg is HostToRelayControl {
  switch (msg.type) {
    case "host-hello":
      return (
        msg.v === RELAY_PROTOCOL_VERSION &&
        typeof msg.hostEd25519PubB64 === "string" &&
        typeof msg.hostX25519PubB64 === "string" &&
        typeof msg.relayHostId === "string" &&
        Number.isSafeInteger(msg.relayEpoch) &&
        (msg.joinSecret === undefined || typeof msg.joinSecret === "string") &&
        (msg.controlResumeSecret === undefined ||
          typeof msg.controlResumeSecret === "string")
      );
    case "host-proof":
      return (
        typeof msg.challengeId === "string" &&
        typeof msg.signatureB64 === "string"
      );
    case "ping":
    case "pong":
      return typeof msg.ts === "number";
    case "invite-create":
      return (
        typeof msg.reqId === "string" &&
        typeof msg.inviteTokenHash === "string" &&
        Number.isSafeInteger(msg.expiresAt) &&
        Number.isSafeInteger(msg.maxUses)
      );
    case "credential-install":
      return (
        typeof msg.reqId === "string" &&
        typeof msg.deviceId === "string" &&
        typeof msg.resumeTokenHash === "string" &&
        Number.isSafeInteger(msg.expiresAt) &&
        (msg.graceMs === undefined || Number.isSafeInteger(msg.graceMs)) &&
        (msg.connId === undefined || typeof msg.connId === "string")
      );
    case "device-revoke":
      return typeof msg.reqId === "string" && typeof msg.deviceId === "string";
    default:
      return false;
  }
}
