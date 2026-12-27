import { RelayCloseCode } from "@yuki/relay-contract";
import type { WebSocket } from "ws";

interface PendingAttach {
  readonly connId: string;
  readonly relayHostId: string;
  readonly connTicketHash: string;
  readonly generation: number;
  readonly clientSocket: WebSocket;
  readonly credentialKind: "invite" | "resume";
  readonly acceptedAs?: "current" | "grace";
  readonly resumeExpiresAt?: number;
  readonly deviceId?: string;
  readonly relayEpoch: number;
}

/** Clients waiting for the corresponding host data socket. Only one caller can take each entry. */
export function createPendingAttaches(
  deadlineMs: number,
  closeWith: (socket: WebSocket, code: number, reason: string) => void,
) {
  const waiting = new Map<
    string,
    { pending: PendingAttach; timer: ReturnType<typeof setTimeout> }
  >();

  function take(connId: string): PendingAttach | undefined {
    const entry = waiting.get(connId);
    if (!entry) {
      return;
    }
    waiting.delete(connId);
    clearTimeout(entry.timer);
    return entry.pending;
  }

  return {
    add(pending: PendingAttach): void {
      const { connId, clientSocket } = pending;
      const timer = setTimeout(() => {
        if (take(connId)) {
          closeWith(clientSocket, RelayCloseCode.HostOffline, "attach-timeout");
        }
      }, deadlineMs);
      timer.unref();
      waiting.set(connId, { pending, timer });
      const cancel = (): void => {
        take(connId);
      };
      clientSocket.once("close", cancel);
      clientSocket.once("error", cancel);
    },
    get(connId: string): PendingAttach | undefined {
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
