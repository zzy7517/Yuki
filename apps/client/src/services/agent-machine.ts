import type {
  AgentRuntime,
  MachineView,
  ProjectView,
} from "@yuki/client-contracts";
import { localizedText } from "../i18n";

/** Minimal agent shape accepted by pickers and test fixtures alike. */
export interface AgentMachineRef {
  runtime?: AgentRuntime | undefined;
  machineId?: string | null | undefined;
}

/** Prefer the most recently used online checkout, then any online one.
 * An unbound Git project has no implicit local checkout. */
export function preferredCheckoutMachine(
  project: ProjectView,
  online: readonly string[],
): string {
  const bound = new Set(project.checkouts?.map((c) => c.machineId));
  const available = online.filter((id) => bound.has(id));
  const recent = project.machineConfigs
    ?.filter((c) => available.includes(c.machineId))
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))[0];
  return recent?.machineId ?? available[0] ?? project.checkouts?.[0]?.machineId;
}

/** General chats have no target machine. Project pickers use the same binding as mentions. */
export function agentAllowedOnMachine(
  agent: AgentMachineRef,
  machineId: string | undefined,
  primaryId: string | undefined,
): boolean {
  return (
    machineId === undefined || machineOfAgent(agent, primaryId) === machineId
  );
}

/**
 * Muted single-machine note shown when disabling an external agent whose pinned machine differs
 * from `targetMachineId`, or `undefined` when the agent can join.
 */
export function onlyOnMachineNote(
  agent: AgentMachineRef,
  targetMachineId: string | undefined,
  machines: readonly Pick<MachineView, "id" | "name" | "kind">[],
): string | undefined {
  const primaryId = machines.find((machine) => machine.kind === "primary")?.id;
  if (agentAllowedOnMachine(agent, targetMachineId, primaryId)) {
    return undefined;
  }
  const id = machineOfAgent(agent, primaryId);
  const label = machines.find((machine) => machine.id === id)?.name ?? id;
  if (label === undefined) {
    return localizedText("Pinned to another machine", "固定在其他机器");
  }
  return localizedText(`Only on ${label}`, `仅限 ${label}`);
}

/**
 * The machine an agent is on, as the third phase counts it: the one it is pinned to, and this
 * computer (`primaryId`) for one that says nothing (an older host's row).
 */
export function machineOfAgent(
  agent: AgentMachineRef,
  primaryId: string | undefined,
): string | undefined {
  return agent.machineId ?? primaryId;
}

/**
 * The agents that can work in a project on `machineId`: those on the same machine as the
 * project, and no other (a group works in one folder on one machine).
 */
export function agentsOnMachine<T extends AgentMachineRef>(
  agents: readonly T[],
  machineId: string | undefined,
  primaryId: string | undefined,
): T[] {
  const machine = machineId ?? primaryId;
  return agents.filter((agent) => machineOfAgent(agent, primaryId) === machine);
}

/** An agent as a picker names it: by its id, and by a name to sort by. */
export interface NamedAgentRef extends AgentMachineRef {
  id: string;
  name: string;
}

/** Compare named entities consistently by name, with optional `id` tie-break. */
export function compareByName<T extends { name: string; id?: string }>(
  a: T,
  b: T,
): number {
  const byName = a.name.localeCompare(b.name);
  if (byName !== 0) {
    return byName;
  }
  if (a.id !== undefined && b.id !== undefined) {
    return a.id.localeCompare(b.id);
  }
  return 0;
}

/** Agents by name, id as the tie-break (two agents can share a name). */
export function byAgentName<T extends { id: string; name: string }>(
  a: T,
  b: T,
): number {
  return compareByName(a, b);
}

/**
 * The agents that can take a role in a project on `machineId`: those that run there, by name.
 * Nobody else qualifies: an agent and the project have to share a machine.
 */
export function agentsForMachine<T extends NamedAgentRef>(
  agents: readonly T[],
  machineId: string | undefined,
  primaryId: string | undefined,
): T[] {
  return agentsOnMachine(agents, machineId, primaryId).sort(byAgentName);
}

/**
 * Who to hand something to on `machineId`: the one used last, when it can still run there;
 * otherwise the first by name.
 */
export function pickAgentForMachine<T extends NamedAgentRef>(
  agents: readonly T[],
  rememberedId: string | undefined,
  machineId: string | undefined,
  primaryId: string | undefined,
): T | undefined {
  const sorted = agentsForMachine(agents, machineId, primaryId);
  if (rememberedId !== undefined && rememberedId !== "") {
    const found = sorted.find((agent) => agent.id === rememberedId);
    if (found) {
      return found;
    }
  }
  return sorted[0];
}
