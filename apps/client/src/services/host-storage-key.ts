import type { HostAddress } from "./host";

/**
 * A local storage key isolated by the host's origin and, when present, a SHA-256 fingerprint of
 * its bearer token. Returns `undefined` on an engine without a native SHA-256 implementation so
 * callers skip optional persistence rather than storing token material in plain text.
 */
export function hostStorageKey(
  prefix: string,
  address: HostAddress,
): string | undefined {
  const base = `${prefix}:${address.origin}`;
  if (!address.token) return base;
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
