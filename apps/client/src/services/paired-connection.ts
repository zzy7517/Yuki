import type { WireSocket, WireSocketEvents } from "@yuki/client-transport";
import { RelayCloseCode, RELAY_LIMITS } from "@yuki/relay-contract";
import type { HostAddress } from "./host-storage-key";
import { openRelaySocket, type RelayHostProfile } from "./relay-transport";

export type PairedAddress = HostAddress & { relay: RelayHostProfile };
export type PairingIssue = "expired" | "identity" | "denied" | "ssh";

export function isPaired(
  address: HostAddress | null,
): address is PairedAddress {
  return address?.relay !== undefined;
}

// A local connector may reach a private SSH network while the OS reports offline.
export function waitingForNetwork(
  address: HostAddress | null,
  online: boolean,
): boolean {
  return !online && isPaired(address) && !address.tunnel;
}

const retryDelays = [500, 700, 1000, 1000, 2000, 3000, 6000];
export function pairedRetryDelay(
  retry: number,
  address: HostAddress | null,
): number {
  const delay = retryDelays[retry] ?? 10_000;
  const profile = address?.relay;
  return !address?.tunnel && profile?.pair && !profile.resumeBundle.pending
    ? Math.max(delay, RELAY_LIMITS.inviteCooldownMs)
    : delay;
}

function pairingIssue(
  code: number | null,
  reason: string,
): PairingIssue | undefined {
  if (code !== RelayCloseCode.BadCredential) {
    return undefined;
  }
  switch (reason) {
    case "host_key_mismatch":
    case "host_signature_invalid":
    case "transcript_mismatch":
      return "identity";
    case "credential_expired":
    case "no_valid_credential":
    case "invite_expired":
    case "invite_exhausted":
    case "invalid_pair_nonce":
      return "expired";
    case "unknown_direct_device":
    case "device_revoked":
    case "bad_device_signature":
    case "unknown_credential":
      return "denied";
    case "ssh_host-key":
    case "ssh_auth":
      return "ssh";
    default:
      return undefined;
  }
}

interface SocketOptions {
  direct: (address: HostAddress, events: WireSocketEvents) => WireSocket;
  dial?: typeof openRelaySocket;
  onProfileChange?: (profile: RelayHostProfile) => void;
  onIssue?: (issue: PairingIssue) => void;
  fallbackMs?: number;
}

/** Wire owns retries. Each attempt has one active path and at most one handoff
 * before open. Only the local connector can authorize the SSH handoff. */
export function openPairedSocket(
  address: PairedAddress,
  events: WireSocketEvents,
  options: SocketOptions,
): WireSocket {
  const { relay, tunnel } = address;
  const origin = relay.mode === "auto" ? (relay.directOrigins[0] ?? "") : "";
  const dial = options.dial ?? openRelaySocket;
  let active: WireSocket | undefined = undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined = undefined;
  let generation = 0;

  function stop(): void {
    generation++;
    clearTimeout(deadline);
    const old = active;
    active = undefined;
    old?.close();
  }

  function start(path: "ssh" | "lan" | "relay"): void {
    const attempt = ++generation;
    let opened = false;
    let fallback = path === "lan";
    const callbacks: WireSocketEvents = {
      open() {
        if (generation !== attempt || opened) {
          return;
        }
        opened = true;
        clearTimeout(deadline);
        events.open();
      },
      message(text) {
        if (generation === attempt && opened) {
          events.message(text);
        }
      },
      close() {
        if (generation !== attempt) {
          return;
        }
        stop();
        if (!opened && fallback) {
          start("relay");
        } else {
          events.close();
        }
      },
    };
    let socket: WireSocket | undefined = undefined;
    if (path === "lan") {
      deadline = setTimeout(callbacks.close, options.fallbackMs ?? 2000);
      try {
        socket = options.direct(
          {
            origin,
            ...(address.token !== undefined ? { token: address.token } : {}),
          },
          callbacks,
        );
      } catch {
        // A browser may reject a mixed-content WebSocket synchronously.
        callbacks.close();
        return;
      }
    } else {
      socket = dial(relay, callbacks, {
        ...(path === "ssh" && tunnel ? { tunnel } : {}),
        onProfileChange(next) {
          if (generation === attempt) {
            options.onProfileChange?.(next);
          }
        },
        onCloseCode(code, reason) {
          if (generation !== attempt) {
            return;
          }
          fallback =
            path === "ssh" &&
            code === RelayCloseCode.SshUnreachable &&
            !relay.pair &&
            relay.url !== "";
          const issue = pairingIssue(code, reason);
          if (issue) {
            options.onIssue?.(issue);
          }
        },
      });
    }
    // Native transports can close synchronously inside their factory.
    if (generation === attempt) {
      active = socket;
    } else {
      socket.close();
    }
  }

  const primary = origin !== "" ? "lan" : "relay";
  start(tunnel ? "ssh" : primary);
  return {
    send(text) {
      if (!active) {
        throw new Error("Not connected.");
      }
      active.send(text);
    },
    close: stop,
  };
}
