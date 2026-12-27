/*
 * The daemon: one for each Unix user, listening on a Unix socket under the user's home
 * (`self.ts`, `paths()`), started by the host detached from the SSH session that started it, so
 * that it outlives every SSH connection. Every oar session it opens is its own, with the coding
 * CLI as a grandchild in a session of its own, and nothing in an SSH connection's death reaches
 * either: the host comes back on a new connection and attaches to the session where it left off.
 *
 * Each SSH connection is one relay (`relay.ts`) over stdio, which is one client of the socket.
 * A client sees a session through a cursor into the session's ring of records (`records.ts`):
 * `session.start` and `session.attach` set the cursor, and a pump writes the records after it
 * while the socket takes them (a write that would block waits for its drain) and while the
 * client's acknowledged window is open (`sent - ack < window`). Nothing is queued for a slow
 * client: it is held back and caught up from the ring, so the daemon's memory is the ring and
 * not a copy per client.
 *
 * The replies to a control are written after the records the control produced, so that the host
 * reads the request and the response in the stream before it reads the answer. Every frame's
 * `ack` is read before the frame is acted on, keepalives included: the host's ack travels on
 * whatever it sends next.
 *
 * One daemon for one user and one major version of the protocol (the host decides which build
 * runs, `hosts.ts` `deploy.ts`): a daemon already listening is left to it, a pid file that
 * names a living process is refused, and on the way out only what is its own is taken away.
 *
 * It exits when nothing is left to do: no session alive, nothing left unread, and no host
 * connected for `idleMs` (orca's quarter of an hour). A session still running with no host
 * connected is not idle: the work goes on until the session ends, as the user asked (a dropped
 * connection is not a stop), and the idle count starts after it.
 *
 * A session that is only open, waiting for an input, with no host connected for `unattendedMs`
 * (ten minutes) is let go: the host's own rule for an idle session (`apps/host/src/sessions/
 * index.ts`, `IDLE_MS`), kept here for a host that is not there to apply it (stopped, or with
 * its connection gone), where before the CLI waited for good and the daemon with it.
 *
 * What a session said that no host has read is kept for the host that comes back, and the daemon
 * with it: before, that was the idle CLI's doing, for as long as it stayed. A session is
 * forgotten, and the daemon may leave, only once all of it has been read.
 */

import {
  daemonInstance,
  startExclusive,
  type DaemonEnd,
  type DaemonInstance,
  type DaemonOptions,
} from "./daemon-instance";
import { serve } from "./daemon-lifecycle";
import { daemonListener } from "./daemon-listener";
import { daemonMonitor } from "./daemon-monitor";
import { daemonHandlers } from "./daemon-rpc";
import { daemonServices } from "./daemon-services";
import { DaemonState } from "./daemon-state";
import { McpBridges } from "./mcp-bridges";
import { createDelivery } from "./session-delivery";
import { sessionLifecycle } from "./session-lifecycle";

export type { DaemonEnd, DaemonOptions } from "./daemon-instance";

async function start(
  instance: DaemonInstance,
): Promise<{ ended: Promise<DaemonEnd> }> {
  const state = new DaemonState();
  const delivery = createDelivery(
    state.entries,
    instance.ackWindow,
    instance.log,
  );
  const machine = await daemonServices(instance, state, delivery);
  const bridges = new McpBridges(
    instance.mcpHoldMs,
    delivery.notify,
    instance.log,
  );
  const shared = { instance, state, delivery, machine, bridges };
  const monitor = daemonMonitor(shared);
  const sessions = sessionLifecycle(shared);
  const deps = { ...shared, monitor, sessions };
  return serve(deps, (shutdown) =>
    daemonListener(shared, daemonHandlers({ ...deps, shutdown })),
  );
}

export async function runDaemon(options: DaemonOptions): Promise<DaemonEnd> {
  const instance = await daemonInstance(options);
  const result = await startExclusive(instance, async () => start(instance));
  return "ended" in result ? result.ended : result;
}
