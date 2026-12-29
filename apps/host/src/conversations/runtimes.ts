import type { Runtime } from "../sessions/runtime-contracts";
import type { Offering } from "@yuki/runtimes";
import type { Agents, AgentSnapshot } from "../agents";
import {
  agentOtherMachine,
  machineCheckoutMissing,
  type Projects,
} from "../projects";
import type { Tasks } from "../tasks";
import { Refusal } from "@yuki/host-core/wire";
import { describeConversation } from "./scope";
import type { ConversationRecord } from "./store";
import type { SwarmTurnLocation } from "./turn-resources";

export interface ResolvedConversationRuntime {
  /** A configured Blood agent can advertise commands without a standalone OAR seat. */
  runtime: Runtime | { id: string; bloodOnly: true };
  cwd: string;
  machineId: string;
}

/** Resolve runtime commands on the machine and in the checkout used by the chat. */
export function conversationRuntimes({
  agents,
  projects,
  primaryId,
  supportsBloodRuntime,
  runtimes,
  ssh,
  tasks,
  swarmLocation,
}: {
  agents: Pick<Agents, "get">;
  projects: Pick<
    Projects,
    "require" | "get" | "directoriesOnMachine" | "requirePrimary"
  >;
  primaryId: string;
  supportsBloodRuntime?: ((id: string) => boolean) | undefined;
  runtimes: Pick<Offering, "seats">;
  ssh: {
    requireRuntimes(machineId: string): {
      get(runtimeId: string): Runtime | undefined;
    };
  };
  tasks: Pick<Tasks, "workspaceLocation">;
  swarmLocation?:
    | ((conversationId: string) => Pick<SwarmTurnLocation, "cwd"> | undefined)
    | undefined;
}): {
  workspaceRuntime: (
    agentId: string,
    projectId: string,
  ) => ResolvedConversationRuntime;
  conversationRuntime: (
    agentId: string,
    conversation: ConversationRecord,
  ) => Promise<ResolvedConversationRuntime>;
} {
  function at(
    agent: AgentSnapshot,
    machineId: string,
    cwd: string,
  ): ResolvedConversationRuntime {
    const runtime =
      machineId === primaryId
        ? runtimes.seats.get(agent.runtime)?.runtime
        : ssh.requireRuntimes(machineId).get(agent.runtime);
    if (!runtime) {
      if (
        machineId === primaryId &&
        supportsBloodRuntime?.(agent.runtime) === true
      ) {
        return {
          runtime: { id: agent.runtime, bloodOnly: true },
          cwd,
          machineId,
        };
      }
      throw new Refusal("unknown_runtime", "Unknown runtime");
    }
    return { runtime, cwd, machineId };
  }

  function workspaceRuntime(
    agentId: string,
    projectId: string,
  ): ResolvedConversationRuntime {
    const agent = agents.get(agentId);
    if (!agent) {
      throw new Refusal("unknown_agent", "Unknown agent");
    }
    const project = projects.require(projectId);
    const machineId = agent.machineId ?? primaryId;
    let cwd = "";
    if (project.mode === "git") {
      const firstDir = projects.directoriesOnMachine(project.id, machineId)[0];
      if (firstDir === undefined) {
        throw machineCheckoutMissing(
          project,
          machineId,
          project.repos.map((one) => one.id),
        );
      }
      cwd = firstDir.path;
    } else {
      if (project.machineId !== machineId) {
        throw agentOtherMachine(agent, project.machineId);
      }
      cwd = projects.requirePrimary(project).path;
    }
    return at(agent, machineId, cwd);
  }

  async function conversationRuntime(
    agentId: string,
    conversation: ConversationRecord,
  ): Promise<ResolvedConversationRuntime> {
    const custom = swarmLocation?.(conversation.id);
    if (conversation.swarmId !== undefined && custom === undefined) {
      throw new Refusal(
        "swarm_inactive",
        "This worker no longer has an active workspace.",
      );
    }
    if (custom !== undefined) {
      const agent = agents.get(agentId);
      if (agent === undefined) {
        throw new Refusal("unknown_agent", "Unknown agent");
      }
      return at(agent, agent.machineId ?? primaryId, custom.cwd);
    }
    const policy = describeConversation(
      conversation,
      projects.get(conversation.projectId),
    );
    if (policy.workspace.kind !== "task_workspace") {
      return workspaceRuntime(agentId, conversation.projectId);
    }
    const agent = agents.get(agentId);
    if (!agent) {
      throw new Refusal("unknown_agent", "Unknown agent");
    }
    const resolved = await tasks.workspaceLocation(
      policy.workspace.taskId,
      policy.workspace.directoryId,
      agent,
    );
    return at(agent, resolved.machineId, resolved.cwd);
  }

  return { workspaceRuntime, conversationRuntime };
}
