import type { RawEvent } from "@botiverse/oar";
import { errorMessage } from "@yuki/remote-protocol";
import type { DaemonState, Entry } from "./daemon-state";
import type { DaemonInstance } from "./daemon-settings";
import type { McpBridges } from "./mcp-bridges";
import type { Delivery } from "./session-delivery";

/** Why a session the daemon let go is over, as the host that comes back reads it. */
const LET_GO = "let go: nothing under way with no host connected";
export const trackPendingRequest = (entry: Entry, record: RawEvent): void => {
  if (record.kind === "request" && record.direction === "toApp") {
    entry.pendingRequests.set(record.id, record);
    return;
  }
  if (record.kind === "response") {
    entry.pendingRequests.delete(record.requestId);
    return;
  }
  if (
    record.sessionId === entry.sessionId &&
    record.agentPath.length === 0 &&
    record.kind === "frame" &&
    record.body.events.some((event) => event.kind === "turn_ended")
  ) {
    entry.pendingRequests.clear();
  }
};

async function closeReleasedBridge(close: () => Promise<void>): Promise<void> {
  try {
    await close();
  } catch {
    /* The runtime has already released the session. */
  }
}

export interface SessionLifecycle {
  observe: (entry: Entry) => void;
  markDead: (entry: Entry, reason: string) => void;
  letGo: (entry: Entry) => Promise<void>;
}

/** A terminal record, release from a control, and unattended cleanup all close a session exactly once. */
export function sessionLifecycle(deps: {
  state: DaemonState;
  instance: Pick<DaemonInstance, "unattendedMs" | "log">;
  delivery: Pick<Delivery, "notify" | "pump">;
  bridges: Pick<McpBridges, "endSession">;
}): SessionLifecycle {
  const {
    state,
    bridges,
    instance: { unattendedMs, log },
    delivery: { notify, pump },
  } = deps;
  const { hostClients } = state;
  const observe = (entry: Entry): void => {
    entry.unsubscribe = entry.session.rawEvents((record) => {
      entry.work.seeRecord(record);
      trackPendingRequest(entry, record);
      entry.ring.push(record);
      const root =
        record.sessionId === entry.sessionId && record.agentPath.length === 0;
      if (
        root &&
        record.kind === "response" &&
        (record.body.kind === "exited" || record.body.kind === "released")
      ) {
        markDead(
          entry,
          record.body.kind === "exited"
            ? `exited: code ${String(record.body.code)}${record.body.reason === undefined ? "" : ` (${record.body.reason})`}`
            : "released",
        );
      }
      for (const client of hostClients()) {
        if (client.attached.has(entry.sessionId)) {
          pump(client);
        }
      }
    });
  };
  const markDead = (entry: Entry, reason: string): void => {
    if (entry.dead) {
      return;
    }
    entry.dead = true;
    entry.diedAt = Date.now();
    entry.pendingRequests.clear();
    // One the daemon is letting go says so to the host that comes back, and not the signal its
    // going came by.
    entry.reason = entry.lettingGo ? LET_GO : reason;
    log("session", "closed", {
      sessionId: entry.sessionId,
      hostId: entry.hostId,
      reason: entry.reason,
      lastSeq: entry.ring.lastSeq,
      records: entry.ring.length,
    });
    bridges.endSession(entry.bridges, entry.reason);
    const closeLocal = entry.closeLocalMcp;
    entry.closeLocalMcp = undefined;
    if (closeLocal !== undefined) {
      void closeReleasedBridge(closeLocal);
    }
    for (const client of hostClients()) {
      if (!client.attached.has(entry.sessionId)) {
        continue;
      }
      const lastSeq = entry.ring.lastSeq;
      client.deferred.push({
        sessionId: entry.sessionId,
        targetSeq: lastSeq,
        run: (gap) => {
          if (gap) {
            return;
          }
          notify(client, "session.closed", {
            sessionId: entry.sessionId,
            reason: entry.reason,
            lastSeq,
          });
          client.attached.delete(entry.sessionId);
        },
      });
      pump(client);
    }
    state.idleSince = null;
  };
  /**
   * The daemon's own letting go of a session, for a host that is not connected to do it: the
   * host's rule for an idle one, with nothing under way in it (the sweep sees to that).
   */
  const letGo = async (entry: Entry): Promise<void> => {
    const sessionId = entry.sessionId;
    const said = entry.ring.lastSeq;
    entry.lettingGo = true;
    log(
      "session",
      "let go: open with nothing under way, and no host connected",
      {
        sessionId,
        hostId: entry.hostId,
        quietForMs: Date.now() - (entry.quietSince ?? Date.now()),
        unattendedMs,
      },
    );
    try {
      await entry.session.dispose();
    } catch (error) {
      log("session", "letting go threw", {
        sessionId,
        error: errorMessage(error),
      });
    }
    if (!entry.dead) {
      markDead(entry, LET_GO);
    }
    // Nothing of it was unread: the lines its going wrote are not held for a host, or the daemon
    // would stay for them. What it said before is held, as any session's is.
    if (entry.readTo >= said) {
      entry.readTo = entry.ring.lastSeq;
    }
  };
  return { observe, markDead, letGo };
}
