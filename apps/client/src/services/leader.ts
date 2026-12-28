import { uiText } from "../i18n";
import type { useHost } from "./host";
import type { AgentView, LeaderProfile } from "@yuki/client-contracts";
import { agentsForMachine } from "./agent-machine";

/**
 * Whether an agent may be chosen as the global Leader, as the host says of it (`canLead`): a
 * Leader session opens with every restriction the host requires, and a runtime it cannot so
 * confine (Mistral Vibe) is no Leader, as a Worker as any other. A host that says nothing of it
 * is not read as a refusal: it refuses the session when it opens, as it always did.
 */
export function canLead(
  agent: Pick<AgentView, "canLead"> | undefined,
): boolean {
  return agent?.canLead !== false;
}

/**
 * The agent named, when it is one the host says cannot be a Leader: a Leader so chosen is
 * saved, and nothing is switched for the person; where it is chosen, and in the chats it would
 * answer, that is said with the way to choose another.
 */
export function unsupportedLeader(
  agent: AgentView | undefined,
): AgentView | undefined {
  return agent !== undefined && !canLead(agent) ? agent : undefined;
}

/**
 * Who can be a Leader in a chat's project on `machineId`: the agents that run there (this
 * computer, `primaryId`, for a project that names no machine). Nobody else: the host refuses
 * another. One that cannot be a Leader is among them still, for a picker to show it and say
 * why not.
 */
export function leaderCandidates(
  agents: readonly AgentView[],
  machineId: string | undefined,
  primaryId: string | undefined,
): AgentView[] {
  return agentsForMachine(
    agents.filter((agent) => !agent.systemRole),
    machineId,
    primaryId,
  );
}

/** Empty fields preserve the existing label and face for each surface. */
export function leaderDisplay(
  host: ReturnType<typeof useHost>,
  fallbackName = uiText("globalLeader"),
): LeaderProfile {
  const profile = host.section("conversations", "leaderProfile");
  const name = profile?.name ?? "";
  return {
    name: name === "" ? fallbackName : name,
    avatarSeed: profile?.avatarSeed ?? "",
  };
}

export function leaderName(host: ReturnType<typeof useHost>): string {
  return leaderDisplay(host).name;
}
