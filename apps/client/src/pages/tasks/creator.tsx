import type { TaskActor } from "@eta/client-contracts";
import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";

type AgentLookup = (
  id: string | null | undefined,
) => { name: string } | undefined;

/**
 * Who an actor is: me, an agent by name (or as deleted once the host no longer knows it), or the
 * app, for what the host wrote itself. (eta says its own name there; this client says its.)
 */
export function actorLabel(actor: TaskActor, agent: AgentLookup): string {
  if (actor.kind === "user") {
    return uiText("taskMe");
  }
  if (actor.kind === "system") {
    return PRODUCT;
  }
  return agent(actor.agentId)?.name ?? uiText("taskDeletedAgent");
}

/** A row's secondary line: who it is for and who made it, the maker labelled; one mention when they are the same. */
export function ownerLine(
  task: { createdBy: TaskActor; assigneeAgentId: string | null },
  agent: AgentLookup,
): string {
  const creator = uiText("taskCreatorValue", {
    name: actorLabel(task.createdBy, agent),
  });
  const assignee = task.assigneeAgentId;
  if (!assignee || assignee === task.createdBy.agentId) {
    return creator;
  }
  return `${actorLabel({ kind: "agent", agentId: assignee }, agent)} · ${creator}`;
}
