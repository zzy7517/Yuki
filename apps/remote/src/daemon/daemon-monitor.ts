import {
  MachinePresenceResourceSampler,
  resourcesMeaningfullyChanged,
  SessionResourceMonitor,
  type MonitoredSessionInput,
} from "../monitor";
import type { DaemonInstance } from "./daemon-settings";
import { underWay, type DaemonState } from "./daemon-state";
import type { McpBridges } from "./mcp-bridges";
import type { Delivery } from "./session-delivery";

export interface DaemonMonitor {
  machineSampler: MachinePresenceResourceSampler;
  resourceMonitor: SessionResourceMonitor;
  tick: (now: number) => void;
}

export function daemonMonitor({
  instance: { at, resourcePushMs },
  state: { liveSessions, hostClients },
  bridges,
  delivery: { notify },
}: {
  instance: Pick<DaemonInstance, "at" | "resourcePushMs">;
  state: DaemonState;
  bridges: Pick<McpBridges, "shimProcess">;
  delivery: Pick<Delivery, "notify">;
}): DaemonMonitor {
  const machineSampler = new MachinePresenceResourceSampler({
    diskPath: at.root,
  });
  // Seed initial CPU baseline and kick off background memory/disk probes without blocking startup.
  let lastPushedResources = machineSampler.read();
  let lastResourcePushAt = Date.now();
  const resourceMonitor = new SessionResourceMonitor({
    sampler: machineSampler,
    listSessions: (): MonitoredSessionInput[] =>
      Array.from(liveSessions(), (entry) => {
        const readOarResources = entry.session.resources?.bind(entry.session);
        return {
          sessionId: entry.sessionId,
          hostId: entry.hostId,
          runtimeId: entry.runtimeId,
          cwd: entry.cwd,
          running: underWay(entry),
          startedAt: entry.startedAt,
          shared: entry.session.placement === "shared",
          ...bridges.shimProcess(entry.bridges),
          ...(readOarResources === undefined ? {} : { readOarResources }),
        };
      }),
  });

  const tick = (now: number): void => {
    if (resourcePushMs <= 0 || now - lastResourcePushAt < resourcePushMs) {
      return;
    }
    lastResourcePushAt = now;
    const hosts = hostClients();
    if (hosts.length === 0) {
      return;
    }
    const snapshot = machineSampler.read();
    if (!resourcesMeaningfullyChanged(lastPushedResources, snapshot)) {
      return;
    }
    lastPushedResources = snapshot;
    for (const host of hosts) {
      if (!host.closed && host.writer.writable) {
        notify(host, "machine.resources", { ...snapshot });
      }
    }
  };
  return { machineSampler, resourceMonitor, tick };
}
