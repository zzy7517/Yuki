import type { Offering } from "@yuki/runtimes";
import type { AgentSnapshot } from "../agents";
import type { RemoteRuntimes } from "../ssh/runtimes";
import type { LocalDaemon } from "../local-daemon";
import type { RuntimeProfiles } from "../runtime-profiles";

export interface SessionRuntimeHost {
  runtimes: Offering;

  agentOf: (agentId: string) => AgentSnapshot | undefined;

  /** This machine: an agent pinned to any other has its sessions there, over SSH. */
  primary: { id: string };

  remote: (machineId: string) => RemoteRuntimes;

  /** Optional local SessionBroker hosting primary-machine sessions out of process. */
  localDaemon?: LocalDaemon | undefined;

  /** Isolated per-account runtime profiles (local and SSH). */
  runtimeProfiles?: RuntimeProfiles | undefined;
}
