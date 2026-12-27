import {
  LAYERFS_MAX_WORKSPACES,
  LAYERFS_MIN_WORKSPACES,
  type LayerUpdateLimitResult,
  type OperationArgs,
} from "@yuki/client-contracts";
import { setLayerMaxWorkspaces } from "@yuki/reposcan";
import { join } from "node:path";
import type { SshHosts } from "../ssh/hosts";
import { type Args, Refusal } from "@yuki/host-core/wire";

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
  if (!local && !deps.ssh.byMachine(machineId)) {
    throw new Refusal("unknown_machine", "Unknown machine");
  }
  if (!local && !deps.ssh.online(machineId)) {
    return { machineId, result: { ok: false, reason: "offline" } };
  }
  if (local) {
    return {
      machineId,
      result: await setLayerMaxWorkspaces(deps.worktreesDir, maxWorkspaces),
    };
  }
  const program = deps.ssh.requireProgram(machineId);
  if (!program.hello.capabilities.includes("worktree.layerLimit")) {
    return { machineId, result: { ok: false, reason: "upgrade" } };
  }
  try {
    const result = await program.request(
      "worktree.layerLimit",
      { maxWorkspaces },
      15_000,
    );
    return { machineId, result };
  } catch (error) {
    if (!deps.ssh.online(machineId)) {
      return { machineId, result: { ok: false, reason: "offline" } };
    }
    throw error;
  }
}

/** Existing installation tasks retain their isolated directory when resumed. */
export function layerTaskDirectory(dataDir: string, taskId: string): string {
  return join(dataDir, "layerfs-tasks", taskId);
}
