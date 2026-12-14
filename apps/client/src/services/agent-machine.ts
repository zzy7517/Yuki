import type { AgentRuntime, MachineView } from "@eta/client-contracts";
import { localizedText } from "../i18n";

/** Minimal agent shape accepted by pickers and test fixtures alike. */
export interface AgentMachineRef {
  runtime?: AgentRuntime | undefined;
  machineId?: string | null | undefined;
}

/** A runtime is bound to one machine. Stay permissive for incomplete rows. */
export function agentAllowedOnMachine(
  agent: AgentMachineRef,
  machineId: string | undefined,
): boolean {
  if (agent.runtime === undefined) return true;
  if (machineId === undefined) return true;
  return agent.machineId === machineId;
}

/**
 * Muted single-machine note shown when disabling an external agent whose pinned machine differs
 * from `targetMachineId`, or `undefined` when the agent can join.
 */
export function onlyOnMachineNote(
  agent: AgentMachineRef,
  targetMachineId: string | undefined,
  machines: readonly Pick<MachineView, "id" | "name">[],
): string | undefined {
  if (agentAllowedOnMachine(agent, targetMachineId)) return undefined;
  const label = agent.machineId
    ? (machines.find((m) => m.id === agent.machineId)?.name ?? agent.machineId)
    : undefined;
  if (label === undefined)
    return localizedText("Pinned to another machine", "固定在其他机器");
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
