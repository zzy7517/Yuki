import { RelayCloseCode } from "@yuki/relay-contract";
import { unref, type RelaySocket } from "./socket";

interface PendingAttach {
  readonly connId: string;
  readonly relayHostId: string;
  readonly connTicketHash: string;
  readonly generation: number;
  readonly clientSocket: RelaySocket;
  readonly credentialKind: "invite" | "resume";
  readonly acceptedAs?: "current" | "grace";
  readonly resumeExpiresAt?: number;
  readonly deviceId?: string;
  readonly relayEpoch: number;
}

/** Clients waiting for the corresponding host data socket. Only one caller can take each entry. */
interface PendingAttaches {
  add(pending: PendingAttach): void;
  take(connId: string): PendingAttach | undefined;
  get(connId: string): (PendingAttach & { expiresAt: number }) | undefined;
  countForHost(relayHostId: string): number;
  revoke(relayHostId: string, deviceId: string): void;
  closeAll(reason: "draining" | "shutdown"): void;
}

export function createPendingAttaches(
  deadlineMs: number,
  closeWith: (socket: RelaySocket, code: number, reason: string) => void,
): PendingAttaches {
  const waiting = new Map<
    string,
    {
      pending: PendingAttach & { expiresAt: number };
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function take(connId: string): PendingAttach | undefined {
    const entry = waiting.get(connId);
    if (!entry) {
      return undefined;
    }
    waiting.delete(connId);
    clearTimeout(entry.timer);
    return entry.pending;
  }

  return {
    add(pending: PendingAttach): void {
      const { connId, clientSocket } = pending;
      const timer = setTimeout(() => {
        if (waiting.get(connId)?.timer === timer && take(connId)) {
          closeWith(clientSocket, RelayCloseCode.HostOffline, "attach-timeout");
        }
      }, deadlineMs);
      unref(timer);
      waiting.set(connId, {
        pending: { ...pending, expiresAt: Date.now() + deadlineMs },
        timer,
      });
      const cancel = (): void => {
        if (waiting.get(connId)?.timer === timer) {
          take(connId);
        }
      };
      clientSocket.once("close", cancel);
      clientSocket.once("error", cancel);
    },
    get(connId: string) {
      return waiting.get(connId)?.pending;
    },
    take,
    countForHost(relayHostId: string): number {
      let count = 0;
      for (const { pending } of waiting.values()) {
        if (pending.relayHostId === relayHostId) {
          count++;
        }
      }
      return count;
    },
    revoke(relayHostId, deviceId) {
      for (const [id, { pending }] of waiting) {
        if (
          pending.relayHostId === relayHostId &&
          pending.deviceId === deviceId
        ) {
          take(id);
          closeWith(
            pending.clientSocket,
            RelayCloseCode.BadCredential,
            "device_revoked",
          );
        }
      }
    },
    closeAll(reason: "draining" | "shutdown"): void {
      for (const connId of waiting.keys()) {
        const pending = take(connId);
        if (pending) {
          closeWith(pending.clientSocket, RelayCloseCode.Draining, reason);
        }
      }
    },
  };
}
