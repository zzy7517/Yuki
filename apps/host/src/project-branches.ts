import type { ProjectGitOpsDeps } from "./project-git-context";
import { op, Refusal } from "@yuki/host-core/wire";
import type { ProjectCheckoutRecord } from "./projects";
import {
  type ClassifiedRemoteBranchFailure,
  REMOTE_BRANCHES_TIMEOUT_MS,
  listMachineRemoteBranches,
  pickPrimaryRemoteBranchFailure,
} from "./git-remotes";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

export function registerProjectBranches({
  wire,
  projects,
  ssh,
  primary,
  machineOf,
}: ProjectGitOpsDeps): () => void {
  return op(
    wire,
    "projects",
    "listRemoteBranches",
    async (args) => {
      const project = projects.require(args.string("projectId"));
      if (project.mode !== "git") {
        throw new Refusal(
          "not_git_project",
          `${project.name} is not a Git project.`,
          { projectId: project.id },
        );
      }
      const repoId = args.string("repoId");
      const repo = project.repos.find((one) => one.id === repoId);
      if (repo === undefined) {
        throw new Refusal(
          "unknown_repo",
          `Repository ${repoId} does not belong to ${project.name}.`,
          { projectId: project.id, repoId },
        );
      }
      const machineNameOf = (machineId: string): string => {
        if (machineId === primary.id) {
          return primary.name;
        }
        const record = ssh.byMachine(machineId);
        return record === undefined
          ? machineId
          : record.label.trim() || record.host;
      };

      const requestedMachineId = args.nullableString("machineId");
      const candidates: string[] = [];
      const addCandidate = (machineId: string): void => {
        if (!candidates.includes(machineId)) {
          candidates.push(machineId);
        }
      };
      const offlineBoundNames: string[] = [];
      const addOfflineBound = (machineId: string): void => {
        const name = machineNameOf(machineId);
        if (!offlineBoundNames.includes(name)) {
          offlineBoundNames.push(name);
        }
      };

      if (requestedMachineId !== undefined && requestedMachineId !== null) {
        machineOf(requestedMachineId);
        if (
          requestedMachineId !== primary.id &&
          !ssh.online(requestedMachineId)
        ) {
          throw new Refusal(
            "machine_offline",
            `Machine ${machineNameOf(requestedMachineId)} is offline.`,
            {
              machineId: requestedMachineId,
              name: machineNameOf(requestedMachineId),
            },
          );
        }
        addCandidate(requestedMachineId);
      } else {
        const repoCheckouts = project.checkouts.filter(
          (one) => one.repoId === repo.id,
        );
        const lastUsed = new Map(
          project.machineConfigs.map((one) => [
            one.machineId,
            one.lastUsedAt ?? 0,
          ]),
        );
        const onlineBound = repoCheckouts
          .filter((one) => {
            if (one.machineId === primary.id || ssh.online(one.machineId)) {
              return true;
            }
            addOfflineBound(one.machineId);
            return false;
          })
          .toSorted((a, b) => {
            const usedDiff =
              (lastUsed.get(b.machineId) ?? 0) -
              (lastUsed.get(a.machineId) ?? 0);
            if (usedDiff !== 0) {
              return usedDiff;
            }
            const updatedDiff = b.updatedAt - a.updatedAt;
            if (updatedDiff !== 0) {
              return updatedDiff;
            }
            if (a.machineId === primary.id && b.machineId !== primary.id) {
              return -1;
            }
            if (b.machineId === primary.id && a.machineId !== primary.id) {
              return 1;
            }
            return a.machineId.localeCompare(b.machineId);
          });
        for (const one of onlineBound) {
          addCandidate(one.machineId);
        }

        for (const one of project.checkouts) {
          if (one.machineId === primary.id || ssh.online(one.machineId)) {
            addCandidate(one.machineId);
          }
        }
        for (const one of project.machineConfigs) {
          if (one.machineId === primary.id || ssh.online(one.machineId)) {
            addCandidate(one.machineId);
          }
        }
        // Only probe machines explicitly associated with this Git project plus the local primary
        // host; never execute `git ls-remote` on unrelated SSH hosts that have no checkout/config
        // for this project.
        addCandidate(primary.id);
      }

      const boundFor = (machineId: string): ProjectCheckoutRecord | undefined =>
        project.checkouts.find(
          (one) => one.repoId === repo.id && one.machineId === machineId,
        );

      const deadline = Date.now() + 25_000;
      let bestFailure: ClassifiedRemoteBranchFailure | null = null;

      for (const [index, machineId] of candidates.entries()) {
        const bound = boundFor(machineId);
        const remaining = deadline - Date.now();
        if (index > 0 && remaining <= 0) {
          break;
        }
        if (machineId !== primary.id && !ssh.online(machineId)) {
          if (bound !== undefined) {
            addOfflineBound(machineId);
          }
          continue;
        }
        const limitMs = Math.min(
          REMOTE_BRANCHES_TIMEOUT_MS,
          Math.max(1000, remaining),
        );
        let scratchDir: string | null = null;
        try {
          const machine = machineOf(machineId);
          let fallbackCwd = "/";
          if (machineId === primary.id) {
            scratchDir = await mkdtemp(join(tmpdir(), "yuki-branches-"));
            fallbackCwd = scratchDir;
          } else {
            const rules = await machine.rules();
            fallbackCwd = rules.home || "/";
          }
          const result = await listMachineRemoteBranches(machine.git, {
            fallbackCwd,
            repoRemoteUrl: repo.remoteUrl,
            ...(bound === undefined
              ? {}
              : {
                  checkout: {
                    path: bound.directory.path,
                    remoteName: bound.remoteName,
                    preferredRemoteUrl: bound.preferredRemoteUrl,
                  },
                }),
            limitMs,
          });
          if (result.ok) {
            return {
              repoId: repo.id,
              branches: result.branches,
              defaultBranch: result.defaultBranch,
              machineId,
            };
          }
          bestFailure = pickPrimaryRemoteBranchFailure(
            bestFailure ?? undefined,
            result.failure,
          );
        } catch (error) {
          if (bound !== undefined && machineId !== primary.id) {
            addOfflineBound(machineId);
          }
          const detail = error instanceof Error ? error.message : String(error);
          bestFailure = pickPrimaryRemoteBranchFailure(
            bestFailure ?? undefined,
            {
              code: "remote_branch_failed",
              message: "Could not fetch remote branches.",
              detail: detail.slice(0, 400),
            },
          );
        } finally {
          if (scratchDir !== null) {
            await rm(scratchDir, { recursive: true, force: true }).catch(
              () => {},
            );
          }
        }
      }

      if (offlineBoundNames.length > 0) {
        throw new Refusal(
          "remote_branch_bound_offline",
          `Bound machine (${offlineBoundNames.join(", ")}) is offline and remote branches could not be fetched from available machines.`,
          {
            machines: offlineBoundNames.join(", "),
            ...(bestFailure?.detail !== undefined && bestFailure.detail !== ""
              ? { detail: bestFailure.detail }
              : {}),
          },
        );
      }
      const finalFailure = bestFailure ?? {
        code: "remote_branch_failed",
        message: "Could not fetch remote branches.",
        detail: "",
      };
      throw new Refusal(
        finalFailure.code,
        finalFailure.message,
        finalFailure.detail === ""
          ? undefined
          : { detail: finalFailure.detail },
      );
    },
    { unordered: true },
  );
}
