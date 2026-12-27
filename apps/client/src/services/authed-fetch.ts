import type { HostAddress } from "./host-storage-key";

/**
 * Named timeout budgets for authenticated host GETs, by payload class:
 * - `probe`: short health/upgrade-status poll (must fail fast during restarts)
 * - `picture`: inline image fetch for chat previews
 * - `attachment`: full binary file download saved to disk
 */
export const AUTHED_GET_TIMEOUTS = {
  probe: 3500,
  picture: 60_000,
  attachment: 120_000,
} as const;

/**
 * A GET on the host with the host's own credentials: the session cookie same-origin, the token in
 * the Authorization header. A redirect must not carry a credential away from the host, so one is
 * an error. How long the call may take is the caller's to say, in `signal`.
 */
export function authedGet(
  address: HostAddress,
  path: string,
  options: { signal: AbortSignal; cache?: "default" | "no-store" },
): Promise<Response> {
  return fetch(new URL(path, address.origin), {
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    credentials: "same-origin",
    // The token must not follow a redirect away from the host.
    redirect: "error",
    headers:
      address.token !== undefined && address.token !== ""
        ? { Authorization: `Bearer ${address.token}` }
        : undefined,
    signal: options.signal,
  });
}
