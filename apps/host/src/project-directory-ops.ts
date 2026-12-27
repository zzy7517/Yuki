import type { ProjectOpsDeps } from "./project-operations";
import type { ProjectGitOpsDeps } from "./project-git-context";

import { Refusal, op } from "@yuki/host-core/wire";
import { directoryOtherMachine } from "./projects";

export function registerDirectoryOps(
  { primary, projects, wire, offs, machineOf }: ProjectOpsDeps,
  projectMoved: ProjectGitOpsDeps["projectMoved"],
): void {
  /**
   * A directory the project works in: found as `projects.add` finds one (a work tree's root
   * standing in for a subdirectory, a directory another project works in being shared), on the
   * project's own machine, and listed last. The primary directory does not move.
   */
  const offAddDirectory = op(
    wire,
    "projects",
    "addDirectory",
    async (args) => {
      const project = projects.require(args.string("projectId"));
      if (project.mode === "git" || project.machineId === null) {
        throw new Refusal(
          "not_local_project",
          "Use checkout binding for Git projects.",
          { projectId: project.id },
        );
      }
      const machineId = args.nullableString("machineId") ?? project.machineId;
      if (machineId !== project.machineId) {
        throw directoryOtherMachine(
          { id: "", path: args.string("path") },
          project.machineId,
        );
      }
      const found = await machineOf(machineId).directoryAt(args.string("path"));
      const added = await projects.addDirectory({
        projectId: project.id,
        machineId,
        path: found.path,
        ...(machineId === primary.id
          ? {}
          : { found: { path: found.path, repository: found.repository } }),
      });
      projectMoved(added.record.id);
      return {
        project: projects.view(added.record),
        directory: projects.directoryView(
          added.record.directories.find(
            (one) => one.id === added.directory.id,
          ) ?? added.directory,
        ),
        existed: added.existed,
      };
    },
    { unordered: true },
  );
  offs.push(offAddDirectory);
  /**
   * Take a directory out of the project. Nothing on the disk goes; a conversation or a task of
   * this project that works in it is refused with what uses it.
   */
  const offRemoveDirectory = op(wire, "projects", "removeDirectory", (args) => {
    const project = projects.removeDirectory({
      projectId: args.string("projectId"),
      directoryId: args.string("directoryId"),
    });
    projectMoved(project.id);
    return { project: projects.view(project) };
  });
  offs.push(offRemoveDirectory);
  const offReorderDirectories = op(
    wire,
    "projects",
    "reorderDirectories",
    (args) => {
      const project = projects.reorderDirectories({
        projectId: args.string("projectId"),
        directoryIds: args.strings("directoryIds"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    },
  );
  offs.push(offReorderDirectories);
  const offSetPrimaryDirectory = op(
    wire,
    "projects",
    "setPrimaryDirectory",
    (args) => {
      const project = projects.setPrimaryDirectory({
        projectId: args.string("projectId"),
        directoryId: args.string("directoryId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    },
  );
  offs.push(offSetPrimaryDirectory);
  // A walk of the project's directory: on this machine, here; on an SSH host, there, by the
  // remote program (`ssh/hosts.ts`, `files`), which asks nothing of ssh when none is joined.
  // The same path on this machine would answer of another computer, or of nothing, so it is
  // never read for a host's project. Found by id, a project of a host that was forgotten is one
  // still.
  const offFiles = op(
    wire,
    "projects",
    "files",
    async (args) => {
      const record = projects.require(args.string("projectId"));
      const named = args.optionalString("directoryId");
      if (record.mode === "git") {
        const checkout =
          named !== undefined
            ? record.checkouts.find((one) => one.directoryId === named)
            : record.checkouts[0];
        if (checkout === undefined) {
          throw new Refusal(
            named !== undefined
              ? "directory_not_in_project"
              : "project_has_no_directory",
            named !== undefined
              ? `${named} is not one of ${record.name}'s bound directories`
              : `${record.name} has no bound checkout yet.`,
            { projectId: record.id },
          );
        }
        const listing = await machineOf(checkout.machineId).files(
          checkout.directory.path,
          args.optionalInteger("limit"),
        );
        return listing;
      }
      const directory =
        named === undefined
          ? projects.requirePrimary(record)
          : projects.directory(named);
      if (directory === undefined || directory.machineId !== record.machineId) {
        throw new Refusal(
          "directory_not_in_project",
          `${named ?? ""} is not one of ${record.name}'s directories`,
          { projectId: record.id, directoryId: named ?? "" },
        );
      }
      if (!record.directories.some((one) => one.id === directory.id)) {
        throw new Refusal(
          "directory_not_in_project",
          `${directory.path} is not one of ${record.name}'s directories`,
          { projectId: record.id, directoryId: directory.id },
        );
      }
      return machineOf(record.machineId).files(
        directory.path,
        args.optionalInteger("limit"),
      );
    },
    { unordered: true },
  );
  offs.push(offFiles);
  // The repositories inside a directory, for adding several projects at once
  // (`@yuki/reposcan`, after orca's scan before an import). On this machine, read of its own
  // filesystem. On an SSH host, found there by the same scan over the kept connection
  // (`ssh/hosts.ts`): the host has to be connected, as the contracts say.
  const offScanNested = op(
    wire,
    "projects",
    "scanNested",
    async (args) => {
      const machineId = args.nullableString("machineId") ?? primary.id;
      const found = await machineOf(machineId).scanNested(args.string("path"));
      return found;
    },
    { unordered: true },
  );
  offs.push(offScanNested);
}
