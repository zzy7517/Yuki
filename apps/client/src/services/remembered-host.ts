/** Device storage can contain partial writes or credentials from earlier releases. */
import { isRecord, isStringArray, parseJson } from "@yuki/json";
import type { RelayHostProfile } from "./relay-transport";
import { canUsePairings, type HostAddress } from "./host-storage-key";
import { readStored, storedKeys } from "./stored";
import { Storage, platform, UrlScheme } from "nsh";

const key = "yuki.host";

export function secureContext(page: object): boolean | undefined {
  return "isSecureContext" in page && typeof page.isSecureContext === "boolean"
    ? page.isSecureContext
    : undefined;
}

export function canPairHere(): boolean {
  return canUsePairings({
    os: platform.os,
    pageUrl: UrlScheme.url(),
    secureContext: secureContext(globalThis),
  });
}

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
    (value.sshHostId === undefined || typeof value.sshHostId === "string") &&
    value.tunnel === undefined &&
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

const pairedKey = "yuki.paired.";
let writes = Promise.resolve();

/** Keep yuki.host as the last address for older installs. Per-host records
 * preserve each device key and its pending rotation when switching targets. */
export async function rememberHost(address: HostAddress): Promise<void> {
  const { tunnel: _grant, ...saved } = address;
  writes = saveAfter(writes, saved);
  await writes;
}

async function saveAfter(
  prior: Promise<void>,
  saved: HostAddress,
): Promise<void> {
  await prior;
  try {
    const previous = await rememberedHost();
    if (
      previous?.relay &&
      previous.relay.relayHostId !== saved.relay?.relayHostId
    ) {
      const oldKey = pairedKey + previous.relay.relayHostId;
      if ((await readStored(oldKey)) === null) {
        await Storage.setItem(oldKey, JSON.stringify(previous));
      }
    }
    const raw = JSON.stringify(saved);
    if (saved.relay) {
      await Storage.setItem(pairedKey + saved.relay.relayHostId, raw);
    }
    await Storage.setItem(key, raw);
  } catch {
    // Storage can be unavailable on a usable device.
  }
}

export type SavedPair = HostAddress & { relay: RelayHostProfile };
function isPair(value: unknown): value is SavedPair {
  return isHostAddress(value) && value.relay !== undefined;
}

export async function pairedHosts(): Promise<SavedPair[]> {
  if (!canPairHere()) {
    return [];
  }
  await writes;
  const hosts = new Map<string, SavedPair>();
  const last = await rememberedHost();
  if (isPair(last)) {
    hosts.set(last.relay.relayHostId, last);
  }
  for (const entry of await storedKeys()) {
    if (!entry.startsWith(pairedKey)) {
      continue;
    }
    const raw = await readStored(entry);
    if (raw === null || raw === "") {
      continue;
    }
    const value = parseJson(raw);
    if (!isPair(value) || entry !== pairedKey + value.relay.relayHostId) {
      throw new Error("Invalid stored host profile");
    }
    hosts.set(value.relay.relayHostId, value);
  }
  return [...hosts.values()];
}

export async function forgetPair(hostId: string): Promise<void> {
  const remove = async (prior: Promise<void>): Promise<void> => {
    await prior;
    const last = await rememberedHost();
    if (last?.relay?.relayHostId === hostId) {
      await Storage.removeItem(key);
    }
    await Storage.removeItem(pairedKey + hostId);
  };
  const pending = remove(writes);
  // Propagate removal errors to this caller, while letting later saves proceed.
  writes = settleRemoval(pending);
  await pending;
}

async function settleRemoval(pending: Promise<void>): Promise<void> {
  try {
    await pending;
  } catch {
    // The caller displays the storage error.
  }
}
