import type { RelayHostProfile } from "./relay-transport";

export interface HostAddress {
  origin: string;
  token?: string;
  local?: boolean;
  /** Present when connecting via Yuki Relay (LAN same-Wi-Fi or public VPS). */
  relay?: RelayHostProfile;
  /** The saved SSH target is local to this desktop. Never persist its temporary grant. */
  sshHostId?: string;
  tunnel?: { url: string; ticket: string };
}

const RELAY_PLACEHOLDER_ORIGIN =
  /^https?:\/\/[^/]+\.relay\.yuki\.invalid(?::\d+)?(?:\/|$)/iu;

export function isRelayPlaceholderOrigin(origin: string | undefined): boolean {
  return Boolean(origin && RELAY_PLACEHOLDER_ORIGIN.test(origin));
}

/**
 * Canonical per-host identity string used to isolate client drafts, outboxes, caches, and receipts.
 * Relayed hosts are keyed by their cryptographic `relayHostId` so two hosts sharing the same LAN
 * subnet origin (e.g. `http://192.168.1.2:8788`) or placeholder origin never collide.
 */
export function hostIdentity(
  address: HostAddress | null | undefined,
): string | undefined {
  if (!address) {
    return undefined;
  }
  const relayHostId = address.relay?.relayHostId?.trim();
  if (relayHostId !== undefined && relayHostId !== "") {
    return `relay:${relayHostId}`;
  }
  return address.origin;
}

export function sameHostIdentity(
  a: HostAddress | null | undefined,
  b: HostAddress | null | undefined,
): boolean {
  if (!a || !b) {
    return false;
  }
  return (
    hostIdentity(a) === hostIdentity(b) && (a.token ?? "") === (b.token ?? "")
  );
}

/**
 * Human-facing host label for Settings, setup banners, and connection error cards.
 * Prefers `address.relay.hostName` over synthetic `<id>.relay.yuki.invalid` origins.
 */
export function hostDisplayOrigin(
  address: HostAddress | null | undefined,
): string {
  if (!address) {
    return "";
  }
  const relayName = address.relay?.hostName?.trim();
  if (relayName !== undefined && relayName !== "") {
    return relayName;
  }
  if (isRelayPlaceholderOrigin(address.origin)) {
    return (
      (address.relay?.url ?? "") || (address.relay?.relayHostId ?? "") || ""
    );
  }
  return address.origin;
}

/** Human-facing compact host authority (`host:port` or `relay.hostName`) for status subtitles. */
export function hostDisplayHost(
  address: HostAddress | null | undefined,
): string {
  if (!address) {
    return "";
  }
  const relayName = address.relay?.hostName?.trim();
  if (relayName !== undefined && relayName !== "") {
    return relayName;
  }
  if (isRelayPlaceholderOrigin(address.origin)) {
    const relayUrl = address.relay?.url;
    if (relayUrl !== undefined && relayUrl !== "") {
      try {
        return new URL(relayUrl.replace(/^ws/iu, "http")).host;
      } catch {
        return relayUrl;
      }
    }
    return address.relay?.relayHostId ?? "";
  }
  if (!address.origin) {
    return "";
  }
  try {
    return new URL(address.origin).host;
  } catch {
    return address.origin;
  }
}

export function canUsePairings(options: {
  os: string;
  pageUrl?: string | null;
  secureContext?: boolean | undefined;
}): boolean {
  if (options.os !== "web") {
    return true;
  }
  const { pageUrl, secureContext } = options;
  if (
    pageUrl === undefined ||
    pageUrl === null ||
    pageUrl === "" ||
    secureContext === false
  ) {
    return false;
  }
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol === "https:") {
      return true;
    }
    if (parsed.protocol !== "http:") {
      return false;
    }
    const host = parsed.hostname.replaceAll(/^\[|\]$/gu, "").toLowerCase();
    return (
      host === "localhost" ||
      host === "::1" ||
      /^127(?:\.\d{1,3}){3}$/u.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * Whether `yuki.host` may persist `address`.
 * - Plain HTTP addresses persist only on native platforms after a successful `hello`.
 * - Relay profiles persist as soon as a `pending` or `current` resume credential exists (including
 *   mid-pairing before Wire `hello` arrives, and on secure-context Web pages) so crashes never lose
 *   device keys or in-flight rotation state.
 */
export function shouldPersistHostAddress(
  address: HostAddress | null | undefined,
  options: {
    os: string;
    hasConnected: boolean;
    pageUrl?: string | null;
    secureContext?: boolean | undefined;
  },
): boolean {
  if (!address) {
    return false;
  }
  if (address.relay) {
    if (!canUsePairings(options)) {
      return false;
    }
    return Boolean(
      options.hasConnected ||
        address.relay.resumeBundle.pending !== undefined ||
        address.relay.resumeBundle.current !== undefined,
    );
  }
  return options.os !== "web" && options.hasConnected;
}

/**
 * A local storage key isolated by the host's identity (`relay:<relayHostId>` or `origin`) and,
 * when present, a SHA-256 fingerprint of its bearer token. Returns `undefined` on an engine
 * without a native SHA-256 implementation so callers skip optional persistence rather than storing
 * token material in plain text.
 */
export function hostStorageKey(
  prefix: string,
  address: HostAddress,
): string | undefined {
  const identity = hostIdentity(address) ?? address.origin;
  const base = `${prefix}:${identity}`;
  if (address.token === undefined || address.token === "") {
    return base;
  }
  try {
    const fingerprint = crypto
      .createHash("sha256")
      .update(address.token)
      .digest("hex");
    return `${base}:${fingerprint}`;
  } catch {
    return undefined;
  }
}
