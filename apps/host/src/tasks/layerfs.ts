import {
  LAYERFS_MAX_WORKSPACES,
  LAYERFS_MIN_WORKSPACES,
  type LayerTaskResult,
  type LayerUpdateLimitResult,
  type OperationArgs,
} from "@yuki/client-contracts";
import { setLayerMaxWorkspaces } from "@yuki/reposcan";
import { access, constants, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Agents } from "../agents";
import type { ProjectRecord, Projects } from "../projects";
import type { Sessions } from "../sessions";
import type { SshHosts } from "../ssh/hosts";
import type { Store } from "../store";
import { type Args, Refusal } from "../wire";
import type { TaskBoard } from "./board";
import { FINISHED_SQL } from "./status";

/** Update the per-daemon LayerFS workspace limit (1–256) on the primary or an online SSH machine. */
export async function setLayerLimit(
  deps: {
    primary: { id: string };
    worktreesDir: string;
    ssh: Pick<SshHosts, "byMachine" | "online" | "requireProgram">;
  },
  args: Args<OperationArgs["layerfs"]["setLimit"]>,
): Promise<{ machineId: string; result: LayerUpdateLimitResult }> {
  const machineId = args.string("machineId");
  const maxWorkspaces = args.integer("maxWorkspaces");
  if (
    !Number.isInteger(maxWorkspaces) ||
    maxWorkspaces < LAYERFS_MIN_WORKSPACES ||
    maxWorkspaces > LAYERFS_MAX_WORKSPACES
  ) {
    return { machineId, result: { ok: false, reason: "invalid" } };
  }
  const local = machineId === deps.primary.id;
  if (!local && !deps.ssh.byMachine(machineId))
    throw new Refusal("unknown_machine", "Unknown machine");
  if (!local && !deps.ssh.online(machineId))
    return { machineId, result: { ok: false, reason: "offline" } };
  if (local) {
    return {
      machineId,
      result: await setLayerMaxWorkspaces(deps.worktreesDir, maxWorkspaces),
    };
  }
  const program = deps.ssh.requireProgram(machineId);
  if (!program.hello.capabilities.includes("worktree.layerLimit"))
    return { machineId, result: { ok: false, reason: "upgrade" } };
  try {
    const result = await program.request(
      "worktree.layerLimit",
      { maxWorkspaces },
      15_000,
    );
    return { machineId, result };
  } catch (error) {
    if (!deps.ssh.online(machineId))
      return { machineId, result: { ok: false, reason: "offline" } };
    throw error;
  }
}

export function layerTaskDirectory(dataDir: string, taskId: string): string {
  return join(dataDir, "layerfs-tasks", taskId);
}

interface Installation {
  primary: { id: string };
  store: Store;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  board: TaskBoard;
  missing: () => Promise<boolean>;
  defaultAgent: () => unknown;
}

async function accessible(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK | constants.X_OK);
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** A machine has one open installation, even when two project panels race. */
export async function installTask(
  {
    primary,
    store,
    agents,
    projects,
    sessions,
    board,
    missing,
    defaultAgent,
  }: Installation,
  args: Args<OperationArgs["layerfs"]["installTask"]>,
): Promise<LayerTaskResult> {
  const machineId = args.string("machineId");
  const named = args.optionalString("projectId");
  const selected = args.optionalString("agentId");
  const checkMachine = () => {
    if (machineId !== primary.id)
      throw new Refusal(
        "unknown_machine",
        "LayerFS installation tasks run on the primary only.",
      );
    if (
      store.value(
        "SELECT status FROM machine WHERE id=? AND kind='primary'",
        machineId,
      ) !== "online"
    )
      throw new Refusal("machine_offline", "The primary is offline.", {
        machineId,
      });
  };
  const local = (p: ProjectRecord) =>
    p.kind === "project" &&
    !p.archived &&
    p.machineId === machineId &&
    p.primary?.machineId === machineId;
  const worker = (id: string) => {
    const agent = agents.get(id);
    return agent &&
      !agent.systemRole &&
      (agent.machineId ?? primary.id) === machineId
      ? agent
      : undefined;
  };
  const existing = (): LayerTaskResult | undefined => {
    const row = store.get<{
      id: string;
      project_id: string;
      assignee_agent: string;
    }>(
      `SELECT id,project_id,assignee_agent FROM task WHERE layerfs_machine_id=? AND archived_at IS NULL AND status NOT IN (${FINISHED_SQL}) ORDER BY number DESC LIMIT 1`,
      machineId,
    );
    if (!row) return;
    const owner = projects.get(row.project_id);
    if (!owner || !local(owner) || !worker(row.assignee_agent))
      throw new Refusal(
        "layer_task_unavailable",
        "Check the project and Worker of the existing installation task.",
      );
    return { kind: "task", taskId: row.id, created: false };
  };
  checkMachine();
  const requested = named === undefined ? undefined : projects.get(named);
  if (named !== undefined && (!requested || !local(requested)))
    throw new Refusal(
      "layer_project",
      "Choose an active project with a local directory.",
    );
  if (selected !== undefined && !worker(selected))
    throw new Refusal(
      "agent_other_machine",
      "Choose a Worker on this machine.",
      { machineId, agentId: selected },
    );
  const prior = existing();
  if (prior) return prior;
  const candidates = requested ? [requested] : projects.list().filter(local);
  const usable = (
    await Promise.all(
      candidates.map(async (p) =>
        p.primary && (await accessible(p.primary.path)) ? p : undefined,
      ),
    )
  ).filter((p) => p !== undefined);
  const project = usable[0];
  if (!project || usable.length !== 1) {
    if (requested)
      throw new Refusal(
        "layer_project",
        "The project directory is inaccessible.",
      );
    return {
      kind: "project",
      choices: usable.map(({ id, name }) => ({ id, name })),
    };
  }
  const preferred = defaultAgent();
  const ids =
    selected === undefined
      ? [typeof preferred === "string" ? preferred : null]
      : [selected];
  let chosen;
  for (const id of new Set(ids)) {
    const candidate = id ? worker(id) : undefined;
    if (candidate && (await sessions.supportsLocalWorker(candidate.runtime))) {
      chosen = candidate;
      break;
    }
  }
  if (!chosen) return { kind: "worker", projectId: project.id };
  const noPackage = await missing();
  // No await between this lookup and board.make, which writes the marker before enqueueing.
  checkMachine();
  const concurrent = existing();
  if (concurrent) return concurrent;
  if (!noPackage) return { kind: "changed" };
  const current = projects.get(project.id);
  if (
    !current ||
    !local(current) ||
    current.primary?.id !== project.primary?.id ||
    current.primary?.path !== project.primary?.path
  )
    throw new Refusal("layer_project", "The installation project changed.");
  if (
    worker(chosen.id)?.runtime !== chosen.runtime ||
    (!selected && preferred !== defaultAgent())
  )
    return { kind: "worker", projectId: project.id };
  const [made] = board.make(
    {
      projectId: project.id,
      layerMachineId: machineId,
      workspace: "local",
      status: "todo",
      tasks: [
        {
          title: args.string("title"),
          description: args.string("description"),
          assignee: chosen.id,
        },
      ],
    },
    { kind: "user", agentId: null },
  );
  if (!made) throw new Error("Missing installation task");
  return { kind: "task", taskId: made.id, created: true };
}
