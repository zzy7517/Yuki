import type { Agents } from "./agents";
import type { MachineOf } from "./machine-work";
import type { MachineRecord } from "./machines";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Places } from "./places";
import type { SshHosts } from "./ssh/hosts";
import type { Projects } from "./projects";

export interface ProjectGitOpsDeps {
  readonly wire: Wire;
  readonly projects: Projects;
  readonly agents: Pick<Agents, "require">;
  readonly places: Places;
  readonly ssh: Pick<SshHosts, "requireProgram" | "online" | "byMachine">;
  readonly primary: Pick<MachineRecord, "id" | "name">;
  readonly machineOf: MachineOf;
  readonly projectMoved: (directoryChange?: string) => void;
}
