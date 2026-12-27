/** Device storage can contain partial writes or credentials from earlier releases. */
import { isRecord, isStringArray, parseJson } from "@yuki/json";
import type { RelayHostProfile } from "./relay-transport";
import type { HostAddress } from "./host-storage-key";
import { readStored } from "./stored";
import { Storage } from "nsh";

const key = "yuki.host";

function hasToken(entry: unknown): boolean {
  return (
    entry === undefined ||
    (isRecord(entry) &&
      typeof entry.token === "string" &&
      typeof entry.expiresAt === "number")
  );
}

function hasResumeBundle(bundle: unknown): boolean {
  if (
    !isRecord(bundle) ||
    !hasToken(bundle.current) ||
    !hasToken(bundle.grace)
  ) {
    return false;
  }
  const { pending } = bundle;
  return (
    pending === undefined ||
    (isRecord(pending) &&
      typeof pending.reqId === "string" &&
      typeof pending.token === "string" &&
      typeof pending.createdAt === "number")
  );
}

function isPairingSeed(pair: unknown): boolean {
  return (
    pair === undefined ||
    (isRecord(pair) &&
      typeof pair.pairNonce === "string" &&
      typeof pair.inviteToken === "string" &&
      typeof pair.inviteExpiresAt === "number" &&
      typeof pair.deviceName === "string")
  );
}

function isRelayProfile(profile: unknown): profile is RelayHostProfile {
  return (
    isRecord(profile) &&
    typeof profile.url === "string" &&
    typeof profile.relayHostId === "string" &&
    profile.relayHostId.trim() !== "" &&
    typeof profile.relayEpoch === "number" &&
    typeof profile.hostName === "string" &&
    typeof profile.hostX25519PubB64 === "string" &&
    typeof profile.hostEd25519PubB64 === "string" &&
    isStringArray(profile.directOrigins) &&
    typeof profile.deviceId === "string" &&
    typeof profile.deviceEd25519PubB64 === "string" &&
    typeof profile.deviceEd25519PrivatePkcs8B64 === "string" &&
    hasResumeBundle(profile.resumeBundle) &&
    (profile.mode === "auto" || profile.mode === "relay-only") &&
    isPairingSeed(profile.pair)
  );
}

export function isHostAddress(value: unknown): value is HostAddress {
  return (
    isRecord(value) &&
    typeof value.origin === "string" &&
    value.origin.trim() !== "" &&
    (value.local === undefined || typeof value.local === "boolean") &&
    (value.token === undefined || typeof value.token === "string") &&
    (value.relay === undefined || isRelayProfile(value.relay))
  );
}

export async function rememberedHost(): Promise<HostAddress | undefined> {
  try {
    const raw = await readStored(key);
    const value = raw === null || raw === "" ? undefined : parseJson(raw);
    if (isHostAddress(value)) {
      return value;
    }
  } catch {
    // Invalid storage must not block launching the bundled host or overwrite the original.
  }
  return undefined;
}

export async function rememberHost(address: HostAddress): Promise<void> {
  try {
    await Storage.setItem(key, JSON.stringify(address));
  } catch {
    // A connection can still be used when the device does not allow storage.
  }
}
