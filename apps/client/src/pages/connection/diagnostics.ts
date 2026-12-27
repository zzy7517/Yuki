import type { HostAddress } from "../../services/host";

export type ConnectionFailure =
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
  const timeout = AbortSignal.timeout(3500);
  if (address.relay) {
    try {
      const relayUp = new URL(
        "/up",
        address.relay.url.replace(/^ws/iu, "http"),
      ).toString();
      const up = await fetch(relayUp, {
        signal: timeout,
        redirect: "error",
      });
      if (!up.ok || (await up.text()).trim() !== "ok") {
        return "not-yuki";
      }
      return "lost";
    } catch {
      return "address";
    }
  }
  try {
    const up = await fetch(`${address.origin}/up`, {
      signal: timeout,
      redirect: "error",
    });
    if (!up.ok || (await up.text()).trim() !== "ok") {
      return "not-yuki";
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
