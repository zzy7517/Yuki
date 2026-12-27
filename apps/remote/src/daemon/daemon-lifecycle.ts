import type { Server } from "node:net";
import { listen, takeAway } from "./daemon-instance";
import type { DaemonInstance, DaemonEnd } from "./daemon-settings";
import type { DaemonMonitor } from "./daemon-monitor";
import type { DaemonServices } from "./daemon-services";
import {
  underWay,
  unread,
  type DaemonState,
  type Shutdown,
} from "./daemon-state";
import type { McpBridges } from "./mcp-bridges";
import type { Delivery } from "./session-delivery";
import type { SessionLifecycle } from "./session-lifecycle";

export interface DaemonRuntime {
  state: DaemonState;
  instance: DaemonInstance;
  machine: DaemonServices;
  bridges: McpBridges;
  delivery: Delivery;
  monitor: DaemonMonitor;
  sessions: SessionLifecycle;
}

interface Maintenance {
  start: () => void;
  stop: () => Promise<void>;
}

/** Wait for an active dependency tidy during shutdown, and never overlap two sweeps. */
function maintenance(deps: DaemonRuntime, shutdown: Shutdown): Maintenance {
  const {
    state,
    instance: { log, idleMs, unattendedMs, depsTidyIntervalMs },
    machine: { services, remoteSchedules, remoteBrowsers },
    sessions: { letGo },
    monitor,
  } = deps;
  const { entries, hostClients, liveSessions } = state;
  let sweep: ReturnType<typeof setInterval> | undefined = undefined;
  let activeDepsTidy: Promise<void> | null = null;
  let lastDepsTidyAt = Date.now();
  const triggerDepsTidy = (now: number): void => {
    if (state.stopping || activeDepsTidy !== null) {
      return;
    }
    lastDepsTidyAt = now;
    const tidy = async (): Promise<void> => {
      try {
        await services.evictKeptDeps(now);
      } catch {
        /* Installation can continue if cached dependencies cannot be pruned. */
      } finally {
        activeDepsTidy = null;
      }
    };
    activeDepsTidy = tidy();
  };

  const tick = (): void => {
    if (state.stopping) {
      return;
    }
    const now = Date.now();
    if (now - lastDepsTidyAt >= depsTidyIntervalMs) {
      triggerDepsTidy(now);
    }
    for (const [sessionId, entry] of entries) {
      // Forgotten in time once all of it has been read; what no host has read is kept.
      if (
        entry.dead &&
        !unread(entry) &&
        entry.diedAt !== null &&
        now - entry.diedAt > Math.max(idleMs, 60_000)
      ) {
        entry.ring.forget();
        entries.delete(sessionId);
        log("session", "forgotten", { sessionId, records: entry.ring.length });
      }
    }
    // Open with nothing under way and no host connected: let go after `unattendedMs`, as the host
    // lets an idle one go. With a host connected, or with work under way, the count is not kept.
    {
      const attended = hostClients().length > 0;
      for (const entry of entries.values()) {
        if (entry.dead || entry.lettingGo) {
          continue;
        }
        if (attended || underWay(entry)) {
          entry.quietSince = null;
          continue;
        }
        if (entry.quietSince === null) {
          entry.quietSince = now;
        } else if (now - entry.quietSince >= unattendedMs) {
          void letGo(entry);
        }
      }
    }
    void remoteSchedules.tick(now);
    void remoteBrowsers.tick(
      now,
      hostClients().length > 0 || liveSessions().length > 0,
    );

    monitor.tick(now);
    const busy =
      state.startingOrControlling > 0 ||
      liveSessions().length > 0 ||
      hostClients().length > 0 ||
      remoteSchedules.hasActiveWork() ||
      remoteBrowsers.hasLiveTabs() ||
      remoteBrowsers.hasInFlightCommands() ||
      [...entries.values()].some((entry) => unread(entry));
    if (busy) {
      state.idleSince = null;
    } else if (state.idleSince === null) {
      state.idleSince = now;
    } else if (now - state.idleSince >= idleMs) {
      shutdown("idle", false);
    }
  };
  return {
    start: () => {
      triggerDepsTidy(Date.now());
      sweep = setInterval(tick, 1000);
      sweep.unref();
    },
    stop: async () => {
      clearInterval(sweep);
      if (activeDepsTidy !== null) {
        await activeDepsTidy;
      }
    },
  };
}

async function closeResources(
  { state, machine, bridges, delivery: { notify }, instance }: DaemonRuntime,
  server: Server,
  upkeep: Maintenance,
  why: string,
): Promise<void> {
  const { entries, clients, liveSessions } = state;
  const { services, remoteSchedules, remoteBrowsers, library } = machine;
  services.closeAdmin();
  await remoteSchedules.stop();
  await remoteBrowsers.closeAll("process_exited");

  await upkeep.stop();
  await library.stop();
  // Every session is the daemon's: oar's dispose ends the CLI's process group.
  await Promise.allSettled(
    liveSessions().map(async (entry) => {
      await entry.session.dispose();
    }),
  );
  bridges.clearTimers();
  await Promise.allSettled(
    [...entries.values()].flatMap((entry) => {
      const fn = entry.closeLocalMcp;
      entry.closeLocalMcp = undefined;
      return fn === undefined ? [] : [fn()];
    }),
  );
  for (const entry of entries.values()) {
    entry.unsubscribe();
    entry.ring.forget();
  }
  for (const client of clients) {
    notify(client, "daemon.stopping", { why });
    client.socket.end();
  }
  if (server.listening) {
    server.close();
  }
  await takeAway(instance);
}

function installSignals(
  { log }: DaemonInstance,
  shutdown: Shutdown,
): () => void {
  const hangup = (): void => {
    log(
      "signal",
      "SIGHUP received and ignored: sessions are owned here, not by a terminal",
    );
  };
  const terminate = (signal: NodeJS.Signals): void => {
    log("signal", `${signal} received: stopping every session and exiting`);
    shutdown(`signal ${signal}`, false);
  };
  const exited = (): void => {
    log("daemon", "exit", { code: process.exitCode });
  };
  process.on("SIGHUP", hangup);
  process.on("SIGTERM", terminate);
  process.on("SIGINT", terminate);
  process.on("exit", exited);
  return () => {
    process.off("SIGHUP", hangup);
    process.off("SIGTERM", terminate);
    process.off("SIGINT", terminate);
    process.off("exit", exited);
  };
}

/** Signal handling spans binding and cleanup. Every exit path waits for our own bind attempt. */
export async function serve(
  deps: DaemonRuntime,
  makeServer: (shutdown: Shutdown) => Server,
): Promise<{ ended: Promise<DaemonEnd> }> {
  const { instance, state } = deps;
  const bound = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<DaemonEnd>();
  const shutdown: Shutdown = (why, force) => {
    if (state.stopping) {
      return;
    }
    state.stopping = true;
    instance.log("daemon", "stopping", {
      why,
      forced: force,
      sessions: state.entries.size,
      live: state.liveSessions().length,
    });
    const finish = async (): Promise<void> => {
      try {
        await bound.promise;
        await closeResources(deps, server, upkeep, why);
        await instance.writeLog("daemon", "stopped", { why });
        ended.resolve({ code: 0, why });
      } catch (error) {
        ended.reject(error);
      } finally {
        unbindSignals();
      }
    };
    void finish();
  };
  const upkeep = maintenance(deps, shutdown);
  const server = makeServer(shutdown);
  const unbindSignals = installSignals(instance, shutdown);
  const ending = ended.promise;
  try {
    await listen(instance, server);
  } catch (error) {
    bound.resolve();
    shutdown("listen", false);
    await ending;
    throw error;
  }
  bound.resolve();
  if (!state.stopping) {
    upkeep.start();
  }
  return { ended: ending };
}
