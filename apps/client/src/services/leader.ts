import type {
  AgentView,
  MachineView,
  ProjectView,
} from "@eta/client-contracts";
import { effect, signal, Storage } from "nsh";
import { agentsForMachine, pickAgentForMachine } from "./agent-machine";
import { useHost } from "./host";

// Agents and machine IDs belong to a host. Only the old, unscoped preference
// is shared as a fallback, and the picker still validates it against candidates.
const preferences = new Map<string, ReturnType<typeof createPreference>>();
function createPreference(key: string) {
  const read = signal<string | undefined>(undefined);
  let chosen = false;
  void Storage.getItem(key)
    .then((value) => value ?? Storage.getItem("yuki.last-leader.v1"))
    .then((id) => {
      if (!chosen && id) {
        read.set(id);
      }
    })
    .catch(() => {});
  return {
    read,
    choose(id: string): void {
      chosen = true;
      read.set(id);
      void Storage.setItem(key, id).catch(() => {});
    },
  };
}

export function leaderPreference(
  origin: string | undefined,
  machineId: string | undefined,
) {
  const key = "yuki.last-leader.v2." + JSON.stringify([origin, machineId]);
  let preference = preferences.get(key);
  if (!preference) {
    preference = createPreference(key);
    preferences.set(key, preference);
  }
  return preference;
}

type Host = ReturnType<typeof useHost>;
function primaryMachine(host: Host): string | undefined {
  return host
    .list<MachineView>("machines")
    .find((one) => one.kind === "primary")?.id;
}

export function rememberLeader(
  host: Host,
  choice: AgentView | string | undefined,
): void {
  if (!choice) {
    return;
  }
  const agent = typeof choice === "string" ? host.agent(choice) : choice;
  if (!agent) {
    return;
  }
  leaderPreference(
    host.address()?.origin,
    agent.machineId ?? primaryMachine(host),
  ).choose(agent.id);
}

/**
 * Who can be a Leader in a project on `machineId`: the agents that run there (this computer,
 * `primaryId`, for a project that names no machine). Nobody else: the host refuses another.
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

/**
 * The Leader a form opens with, for a project on `machineId`: whatever was chosen for it, else
 * the last Leader on this device when it can run there, else the first agent there by name.
 * Nothing while there is no agent on that machine: the form then offers the agent creator.
 */
export function useProjectLeader(
  machineId: () => string | undefined,
  options: { exclude?: () => string | undefined } = {},
) {
  const host = useHost();
  const chosen = signal<string | undefined>(undefined);
  /** Whether the person picked the one chosen (it stands), or it was picked for them. */
  const picked = signal(false);
  const primaryId = (): string | undefined => primaryMachine(host);
  const candidates = (): AgentView[] =>
    leaderCandidates(host.people(), machineId(), primaryId()).filter(
      (agent) => agent.id !== options.exclude?.(),
    );
  /** What the device remembered when this last ran: an automatic pick gives way when it arrives. */
  let lastRemembered: string | undefined;
  effect(() => {
    const list = candidates();
    const current = chosen();
    const rememberedNow = leaderPreference(
      host.address()?.origin,
      machineId() ?? primaryId(),
    ).read();
    const arrived =
      rememberedNow !== undefined && rememberedNow !== lastRemembered;
    lastRemembered = rememberedNow;
    if (!repickLeader(current, picked(), list, arrived)) {
      return;
    }
    chosen.set(
      pickAgentForMachine(list, rememberedNow, machineId(), primaryId())?.id,
    );
  });
  return {
    chosen,
    candidates,
    pick: (id: string): void => {
      picked.set(true);
      chosen.set(id);
    },
  };
}

/**
 * Whether a form picks its Leader again. A choice the person made stands while it can run on
 * the machine; one made for them stands too, except when what the device remembered arrives
 * after it (the storage answers after the form opened): that is the Leader to open with, and
 * an automatic pick made first would otherwise stand over it for good.
 */
export function repickLeader(
  current: string | undefined,
  byUser: boolean,
  candidates: readonly { id: string }[],
  rememberedArrived: boolean,
): boolean {
  const stillThere = candidates.some((agent) => agent.id === current);
  return !current || !stillThere || (!byUser && rememberedArrived);
}

/** The Leader of a project as its row says; nothing for one that has none, or an older host. */
export function projectLeader(
  project: ProjectView,
  agents: readonly AgentView[],
): AgentView | undefined {
  return project.leaderAgentId
    ? agents.find((agent) => agent.id === project.leaderAgentId)
    : undefined;
}
