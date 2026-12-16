import type { AgentMachineRef } from "../../services/agent-machine";
import { agentsOnMachine } from "../../services/agent-machine";

/** An agent a new chat can be handed to: a name to sort by, and where it runs. */
interface DirectAgent extends AgentMachineRef {
  isDefault?: boolean;
  id: string;
  name: string;
}

/**
 * Who a new chat is handed to. The one last used to open a chat, when that agent can still run
 * here; otherwise the first by name. `machineId` is the project's machine, or this computer when
 * the chat is a general one. An agent on another machine is not a candidate: a member and the
 * project have to share a machine.
 */
export function pickDefaultAgent<T extends DirectAgent>(
  agents: readonly T[],
  rememberedId: string | undefined,
  scope: { machineId: string | undefined; primaryId: string | undefined },
): T | undefined {
  const sorted = agentsOnMachine(agents, scope.machineId, scope.primaryId).sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  if (rememberedId) {
    const found = sorted.find((agent) => agent.id === rememberedId);
    if (found) return found;
  }
  return sorted[0];
}

/** This computer when the chat names no project; the project's machine when it does. */
function directChatScope(
  projectMachineId: string | undefined,
  primaryId: string | undefined,
): { machineId: string | undefined; primaryId: string | undefined } {
  return {
    machineId: projectMachineId ?? primaryId,
    primaryId,
  };
}

type DirectChatPlan =
  | { kind: "wait" }
  | { kind: "create"; agentId: string }
  | { kind: "need-agent"; machineId: string | undefined };

/**
 * What "new chat" does once the lists it needs are here: open a chat on the default agent, or
 * the agent creator when this machine has none. Until the agent list (and, when agents exist but
 * none can be placed, the machine list) has arrived, it waits rather than opening the creator
 * on an empty guess.
 */
export function planDirectChat(input: {
  agents: readonly DirectAgent[];
  rememberedId?: string | undefined;
  projectMachineId?: string | undefined;
  primaryId?: string | undefined;
  agentsKnown: boolean;
  machinesKnown: boolean;
}): DirectChatPlan {
  if (!input.agentsKnown) return { kind: "wait" };
  // An explicitly selected host agent can also own a free chat on SSH.
  const selected = input.agents.find((agent) => agent.isDefault);
  if (input.projectMachineId === undefined && selected)
    return { kind: "create", agentId: selected.id };
  const agent = pickDefaultAgent(
    input.agents,
    input.rememberedId,
    directChatScope(input.projectMachineId, input.primaryId),
  );
  if (agent) return { kind: "create", agentId: agent.id };
  if (
    !input.machinesKnown &&
    input.agents.length > 0 &&
    input.primaryId === undefined
  )
    return { kind: "wait" };
  return { kind: "need-agent", machineId: input.projectMachineId };
}

/**
 * What `conversations.create` is given. No project is a general chat: the host puts it in that
 * one agent's own `agent_home`. A project page keeps the chat in that project.
 */
export function directChatArgs(
  agentId: string,
  projectId?: string,
): {
  projectId?: string;
  projectIds?: string[];
  agentIds: string[];
  stewardId: string;
} {
  return {
    ...(projectId ? { projectId, projectIds: [projectId] } : {}),
    agentIds: [agentId],
    stewardId: agentId,
  };
}
