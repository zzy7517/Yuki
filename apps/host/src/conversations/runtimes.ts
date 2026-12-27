import type { Offering } from "@yuki/runtimes";
import type { Agents, AgentSnapshot } from "../agents";
import {
  agentOtherMachine,
  machineCheckoutMissing,
  type Projects,
} from "../projects";
import type { SshHosts } from "../ssh/hosts";
import type { Tasks } from "../tasks";
import { Refusal } from "@yuki/host-core/wire";
import { describeConversation } from "./scope";
import type { ConversationRecord } from "./store";

/** Resolve runtime commands on the machine and in the checkout used by the chat. */
export function conversationRuntimes({
  agents,
  projects,
  primaryId,
  runtimes,
  ssh,
  tasks,
}: {
  agents: Pick<Agents, "get">;
  projects: Pick<
    Projects,
    "require" | "get" | "directoriesOnMachine" | "requirePrimary"
  >;
  primaryId: string;
  runtimes: Pick<Offering, "seats">;
  ssh: Pick<SshHosts, "requireRuntimes">;
  tasks: Pick<Tasks, "workspaceLocation">;
}) {
  function at(agent: AgentSnapshot, machineId: string, cwd: string) {
    const runtime =
      machineId === primaryId
        ? runtimes.seats.get(agent.runtime)?.runtime
        : ssh.requireRuntimes(machineId).get(agent.runtime);
    if (!runtime) {
      throw new Refusal("unknown_runtime", "Unknown runtime");
    }
    return { runtime, cwd, machineId };
  }

  function workspaceRuntime(agentId: string, projectId: string) {
    const agent = agents.get(agentId);
    if (!agent) {
      throw new Refusal("unknown_agent", "Unknown agent");
    }
    const project = projects.require(projectId);
    const machineId = agent.machineId ?? primaryId;
    let cwd: string;
    if (project.mode === "git") {
      const dirs = projects.directoriesOnMachine(project.id, machineId);
      if (dirs.length === 0) {
        throw machineCheckoutMissing(
          project,
          machineId,
          project.repos.map((one) => one.id),
        );
      }
      cwd = dirs[0]!.path;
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
  ) {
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
