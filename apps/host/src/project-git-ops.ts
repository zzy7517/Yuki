import type { ProjectGitOpsDeps } from "./project-git-context";
import type { ProjectView } from "@yuki/client-contracts";
import { inspectCheckout, matchRemote } from "./git-remotes";
import { Refusal, op } from "@yuki/host-core/wire";
import { isRecord } from "@yuki/json";
import { registerProjectBranches } from "./project-branches";
import { registerCheckoutDiscovery } from "./project-checkout-discovery";
import { agentOtherMachine } from "./projects";

/**
 * Add or reuse a cross-machine Git project (`projects.add` with `asGit: true`).
 * If an existing non-deleted Git project already binds the resolved checkout path on `machineId`,
 * returns that project (unarchiving it if archived) instead of creating a duplicate Git project.
 */
export async function addGitProject(
  deps: Pick<
    ProjectGitOpsDeps,
    "projects" | "ssh" | "primary" | "machineOf" | "projectMoved"
  >,
  input: {
    machineId: string;
    path: string;
    name?: string | undefined;
  },
): Promise<{ project: ProjectView; existed: boolean }> {
  const { projects, ssh, primary, machineOf, projectMoved } = deps;
  const { machineId, path, name } = input;
  if (machineId !== primary.id) {
    ssh.requireProgram(machineId);
  }
  const inspected = await inspectCheckout(machineOf(machineId), path);
  if (!inspected.repository) {
    throw new Refusal(
      "not_git_repository",
      "This directory is not a Git repository.",
    );
  }
  const existing = projects
    .list()
    .find(
      (project) =>
        project.mode === "git" &&
        project.checkouts.some(
          (checkout) =>
            checkout.machineId === machineId &&
            checkout.directory.path === inspected.path,
        ),
    );
  if (existing !== undefined) {
    const record = existing.archived
      ? projects.update(existing.id, { archived: false })
      : existing;
    projectMoved(record.id);
    return { project: projects.view(record), existed: true };
  }
  const remote = inspected.remotes.find((one) => one.sanitized !== null);
  if (remote === undefined || remote.sanitized === null) {
    const problem = inspected.remotes.find(
      (one) => one.problem === "remote_has_credentials",
    );
    if (problem !== undefined) {
      throw new Refusal(
        "remote_has_credentials",
        "Remove tokens or passwords from the Git remote URL before creating a Git project.",
      );
    }
    throw new Refusal(
      "no_git_remote",
      "This Git repository has no valid remote URL configured.",
    );
  }
  const created = projects.createGit({
    name: (name?.trim() ?? "") || remote.sanitized.repoName,
    repos: [
      {
        remoteUrl: remote.sanitized.remoteUrl,
        name: remote.sanitized.repoName,
      },
    ],
  });
  const initialRepo = created.repos[0];
  if (initialRepo === undefined) {
    throw new Error("Missing initial Git repository");
  }
  const bound = await projects.bindCheckout({
    projectId: created.id,
    repoId: initialRepo.id,
    machineId,
    path: inspected.path,
    remoteName: remote.name,
    remoteUrl: remote.sanitized.remoteUrl,
    canonicalKey: remote.sanitized.canonicalKey,
    defaultBranch: inspected.defaultBranch,
    isRemote: machineId !== primary.id,
  });
  projectMoved(bound.record.id);
  return { project: projects.view(bound.record), existed: false };
}

/** Give the product each release immediately so a later conflict can unwind earlier operations. */
export function registerProjectGitOps(
  deps: ProjectGitOpsDeps,
  onDispose: (release: () => void) => void,
): void {
  const { wire, projects, agents, ssh, primary, machineOf, projectMoved } =
    deps;
  onDispose(
    op(wire, "projects", "createGit", (args) => {
      const raw = args.raw("repos");
      if (!Array.isArray(raw)) {
        throw new Refusal(
          "repo_required",
          "A Git project needs at least one repository.",
        );
      }
      const repos = raw.map((item: unknown) => {
        if (!isRecord(item)) {
          throw new Refusal(
            "invalid_repo",
            "Each repository must be an object.",
          );
        }
        const obj = item;
        const remoteUrl =
          typeof obj.remoteUrl === "string" ? obj.remoteUrl : "";
        const defaultBranch =
          typeof obj.defaultBranch === "string" || obj.defaultBranch === null
            ? obj.defaultBranch
            : undefined;
        const name = typeof obj.name === "string" ? obj.name : undefined;
        return { remoteUrl, defaultBranch, name };
      });
      const project = projects.createGit({
        name: args.optionalString("name"),
        repos,
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  onDispose(
    op(wire, "projects", "addRepo", (args) => {
      const addedRepo = projects.addRepo({
        projectId: args.string("projectId"),
        remoteUrl: args.string("remoteUrl"),
        defaultBranch: args.nullableString("defaultBranch"),
        name: args.optionalString("name"),
      });
      projectMoved(addedRepo.record.id);
      return {
        project: projects.view(addedRepo.record),
        repo: addedRepo.repo,
      };
    }),
  );
  onDispose(
    op(wire, "projects", "setDirectoryDefaultBranch", (args) => {
      const branch = args.nullableString("defaultBranch");
      if (branch === undefined) {
        throw new Refusal("bad_args", "Pass a branch name or null.");
      }
      const project = projects.setDirectoryDefaultBranch(
        args.string("projectId"),
        args.string("directoryId"),
        branch,
      );
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  onDispose(
    op(wire, "projects", "updateRepo", (args) => {
      const updatedRepo = projects.updateRepo({
        projectId: args.string("projectId"),
        repoId: args.string("repoId"),
        name: args.optionalString("name"),
        remoteUrl: args.optionalString("remoteUrl"),
        defaultBranch: args.nullableString("defaultBranch"),
      });
      projectMoved(updatedRepo.record.id);
      return {
        project: projects.view(updatedRepo.record),
        repo: updatedRepo.repo,
      };
    }),
  );
  onDispose(
    op(wire, "projects", "removeRepo", (args) => {
      const project = projects.removeRepo({
        projectId: args.string("projectId"),
        repoId: args.string("repoId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  onDispose(registerProjectBranches(deps));
  onDispose(registerCheckoutDiscovery(deps));
  onDispose(
    op(
      wire,
      "projects",
      "bindCheckout",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode !== "git") {
          throw new Refusal(
            "not_git_project",
            `${project.name} is not a Git project.`,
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
        const machineId = args.nullableString("machineId") ?? primary.id;
        if (machineId !== primary.id) {
          ssh.requireProgram(machineId);
        }
        const machine = machineOf(machineId);
        const inspected = await inspectCheckout(machine, args.string("path"));
        if (!inspected.repository) {
          throw new Refusal(
            "not_git_repository",
            "This folder is not a Git repository.",
          );
        }
        const matched = matchRemote(inspected.remotes, repo.canonicalKey);
        if (matched === undefined || matched.sanitized === null) {
          const actual = inspected.remotes.find((one) => one.sanitized !== null)
            ?.sanitized?.canonicalKey;
          if (actual !== undefined) {
            throw new Refusal(
              "remote_mismatch",
              `This directory's remote is ${actual}, which does not match ${repo.canonicalKey}.`,
              { expected: repo.canonicalKey, actual },
            );
          }
          throw new Refusal(
            "no_git_remote",
            `This directory has no remote matching ${repo.canonicalKey}.`,
            { expected: repo.canonicalKey },
          );
        }
        const bound = await projects.bindCheckout({
          projectId: project.id,
          repoId: repo.id,
          machineId,
          path: inspected.path,
          remoteName: matched.name,
          remoteUrl: matched.sanitized.remoteUrl,
          canonicalKey: matched.sanitized.canonicalKey,
          defaultBranch: inspected.defaultBranch,
          preferredRemoteUrl: args.nullableString("preferredRemoteUrl"),
          isRemote: machineId !== primary.id,
        });
        projectMoved(bound.record.id);
        return {
          project: projects.view(bound.record),
          checkout: {
            repoId: bound.checkout.repoId,
            machineId: bound.checkout.machineId,
            directory: projects.directoryView(bound.checkout.directory),
            remoteName: bound.checkout.remoteName,
            preferredRemoteUrl: bound.checkout.preferredRemoteUrl,
            createdAt: bound.checkout.createdAt,
            updatedAt: bound.checkout.updatedAt,
          },
        };
      },
      { unordered: true },
    ),
  );
  onDispose(
    op(wire, "projects", "unbindCheckout", (args) => {
      const machineId = args.nullableString("machineId") ?? primary.id;
      const project = projects.unbindCheckout({
        projectId: args.string("projectId"),
        repoId: args.string("repoId"),
        machineId,
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  onDispose(
    op(wire, "projects", "setMachineConfig", (args) => {
      const projectId = args.string("projectId");
      const machineId = args.nullableString("machineId") ?? primary.id;
      machineOf(machineId);
      const defaultAgentId = args.nullableString("defaultAgentId");
      if (defaultAgentId !== undefined && defaultAgentId !== null) {
        const agent = agents.require(defaultAgentId);
        if (agent.systemRole) {
          throw new Refusal("unknown_agent", "Choose a project agent.");
        }
        if ((agent.machineId ?? primary.id) !== machineId) {
          throw agentOtherMachine(agent, machineId);
        }
      }
      const rustAcceleration = args.optionalString("rustAcceleration");
      const project = projects.setMachineConfig({
        projectId,
        machineId,
        ...(defaultAgentId === undefined ? {} : { defaultAgentId }),
        ...(rustAcceleration === undefined ? {} : { rustAcceleration }),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  onDispose(
    op(
      wire,
      "projects",
      "convertToGit",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode === "git") {
          return { project: projects.view(project) };
        }
        if (project.machineId === null || project.directories.length === 0) {
          throw new Refusal(
            "project_has_no_directory",
            `${project.name} has no directory to convert.`,
            { projectId: project.id },
          );
        }
        if (project.machineId !== primary.id) {
          ssh.requireProgram(project.machineId);
        }
        const machine = machineOf(project.machineId);
        const repos: {
          directoryId: string;
          name: string;
          remoteName: string;
          remoteUrl: string;
          canonicalKey: string;
          defaultBranch: string | null;
        }[] = [];
        for (const dir of project.directories) {
          const inspected = await inspectCheckout(machine, dir.path);
          if (!inspected.repository) {
            throw new Refusal(
              "not_git_repository",
              `${dir.path} is not a Git repository, so this project cannot be converted to a Git project.`,
              { directoryId: dir.id },
            );
          }
          const remote = inspected.remotes.find(
            (one) => one.sanitized !== null,
          );
          if (remote === undefined || remote.sanitized === null) {
            const cred = inspected.remotes.find(
              (one) => one.problem === "remote_has_credentials",
            );
            if (cred !== undefined) {
              throw new Refusal(
                "remote_has_credentials",
                "Remove tokens or passwords from the Git remote URL before converting to a Git project.",
                { directoryId: dir.id },
              );
            }
            throw new Refusal(
              "no_git_remote",
              `${dir.path} has no valid Git remote URL configured.`,
              { directoryId: dir.id },
            );
          }
          repos.push({
            directoryId: dir.id,
            name: remote.sanitized.repoName,
            remoteName: remote.name,
            remoteUrl: remote.sanitized.remoteUrl,
            canonicalKey: remote.sanitized.canonicalKey,
            defaultBranch: inspected.defaultBranch,
          });
        }
        const converted = projects.convertToGit({
          projectId: project.id,
          repos,
        });
        projectMoved(converted.id);
        return { project: projects.view(converted) };
      },
      { unordered: true },
    ),
  );
}
