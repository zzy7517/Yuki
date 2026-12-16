import type {
  AgentView,
  MachineView,
  ProjectView,
} from "@eta/client-contracts";
import { effect, signal, Storage } from "nsh";
import { agentsForMachine, pickAgentForMachine } from "./agent-machine";
import { useHost } from "./host";

/*
 * The Leader a new project opens with. It is chosen for the project's machine: an agent and the
 * project have to share one. The last choice made on this device is kept, so the next project
 * on the same machine opens on the same agent until another is chosen.
 */

const key = "yuki.last-leader.v1";

const remembered = signal<string | undefined>(undefined);
let loaded = false;
let chosen = false;

function load() {
  if (loaded) return;
  loaded = true;
  void Storage.getItem(key)
    .then((raw) => {
      // A choice made before storage answered is newer than what it held.
      if (chosen || !raw) return;
      remembered.set(raw);
    })
    .catch(() => {});
}

// Read as the app starts, so a form opened later has it by then.
try {
  load();
} catch {
  // No storage in this environment (a unit test): a form opens on the first agent there.
}

/** The agent last chosen as a Leader on this device, once the device has said, or nothing yet. */
export function lastLeader(): string | undefined {
  load();
  return remembered();
}

/** Remember who was just made a Leader, or chosen to change one. */
export function rememberLeader(id: string | undefined): void {
  load();
  if (!id) return;
  chosen = true;
  remembered.set(id);
  void Storage.setItem(key, id).catch(() => {});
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
  const primaryId = () =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  const candidates = () =>
    leaderCandidates(host.people(), machineId(), primaryId()).filter(
      (agent) => agent.id !== options.exclude?.(),
    );
  /** What the device remembered when this last ran: an automatic pick gives way when it arrives. */
  let lastRemembered: string | undefined;
  effect(() => {
    const list = candidates();
    const current = chosen();
    const rememberedNow = lastLeader();
    const arrived =
      rememberedNow !== undefined && rememberedNow !== lastRemembered;
    lastRemembered = rememberedNow;
    if (!repickLeader(current, picked(), list, arrived)) return;
    chosen.set(
      pickAgentForMachine(list, rememberedNow, machineId(), primaryId())?.id,
    );
  });
  return {
    chosen,
    candidates,
    pick: (id: string) => {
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
