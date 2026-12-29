import type { PairingIssue } from "../../services/paired-connection";
import type { HostAddress } from "../../services/host";

export const pairingMessages = {
  identity: ["devboxIdentity", "devboxIdentityHint"],
  denied: ["devboxAccess", "devboxAccessHint"],
  ssh: ["devboxSshError", "devboxSshHint"],
  expired: ["connectPairingExpired", "devboxAccessHint"],
} as const;

export type ConnectionFailure =
  | PairingIssue
  | "token"
  | "address"
  | "not-yuki"
  | "protocol"
  | "local"
  | "offline"
  | "checksum"
  | "lost";

export async function diagnose(
  address: HostAddress,
): Promise<ConnectionFailure> {
  // A private SSH route has no HTTP endpoint. Never probe a relay for SSH-only clients.
  if (address.tunnel) {
    return "address";
  }
  const timeout = AbortSignal.timeout(3500);
  try {
    const url = address.relay
      ? new URL("/up", address.relay.url.replace(/^ws/iu, "http")).toString()
      : `${address.origin}/up`;
    const up = await fetch(url, {
      signal: timeout,
      redirect: "error",
    });
    if (!up.ok) {
      return "not-yuki";
    }
    const body = await up.text();
    if (body.trim() !== "ok") {
      return "not-yuki";
    }
    if (address.relay) {
      return "lost";
    }
    const reply = await fetch(`${address.origin}/ws`, {
      headers:
        address.token !== undefined && address.token !== ""
          ? { Authorization: `Bearer ${address.token}` }
          : {},
      signal: timeout,
      redirect: "error",
    });
    return reply.status === 401 ? "token" : "not-yuki";
  } catch {
    return "address";
  }
}
