import {
  type PlaceListing,
  type PlaceRef,
  type PlaceResolved,
  type ProjectView,
} from "@yuki/client-contracts";
import { addGitProject, registerProjectGitOps } from "./project-git-ops";
import { type HostSchedules } from "./schedules";
import { PlaceError } from "@yuki/places";
import { basename } from "node:path";
import { type Agents } from "./agents";
import { type Args, op, Refusal } from "@yuki/host-core/wire";
import { createRepository } from "./git";
import { type Machine, type MachineOf } from "./machine-work";
import { type MachineRecord } from "./machines";
import { type Places, folderNameOk } from "./places";
import {
  directoryOtherMachine,
  keptOf,
  type ProjectRecord,
  type Projects,
} from "./projects";
import { type Sessions } from "./sessions";
import { type Settings } from "./settings";
import { type LeaderMemory } from "./memory";
import { registerProjectUpdate } from "./project-update";
import { type SshHosts } from "./ssh/hosts";
import { messageOf, type Store, sqlText, rowOf } from "@yuki/host-core/store";
import { type Wire } from "@yuki/host-core/pipe/wire-service";
import type { AgentPlacementsHook } from "./agent-ops";

interface ProjectOpsDeps {
  primary: MachineRecord;
  listsMoved: () => void;
  store: Store;
  wire: Wire;
  projects: Projects;
  offs: (() => void)[];
  places: Places;
  ssh: SshHosts;
  machineOf: MachineOf;
  settings: Settings;
  memory: LeaderMemory;
  schedules: HostSchedules;
  deps: { now?: (() => number) | undefined; placements: AgentPlacementsHook };
  sessions: Sessions;
  agents: Agents;
}

/** What a new project's name may not be, as "Add project" says it (`folderNameOk`). */
const NAME_INVALID =
  'a project\'s name is one folder\'s name: no separator or control character, not "." or ".." or ".git", and nothing a folder cannot be called';

/**
 * The refusals that are about a machine and not about a place of it: nothing could be asked of it
 * (not connected, no program to ask there, ssh itself refused), or the asking went. A step that
 * fails with one of these never reached the directory, and what it says is the machine's.
 */
const UNASKED = new Set([
  "not_connected",
  "unsupported",
  "offline",
  "unknown_machine",
  "ssh_failed",
]);

/** What a failed step said of itself, for the detail a page shows underneath its own sentence. */
function detailOf(error: unknown): string {
  if (error instanceof PlaceError) {
    return error.failure.detail ?? error.failure.code;
  }
  return messageOf(error);
}

/**
 * A step of a rule that failed, said as the rule's own refusal (`code`) — unless what failed was
 * the machine itself, which is the machine's to say (`UNASKED`), and no directory's.
 */
function stepFailed(
  code: string,
  text: string,
  error: unknown,
  params: Record<string, string>,
): Refusal {
  if (error instanceof Refusal && UNASKED.has(error.problem.code)) {
    return error;
  }
  return new Refusal(code, text, { ...params, detail: detailOf(error) });
}

/**
 * A new project: a directory of `name` under `parent`, made a repository with one empty commit on
 * it (orca's `repos:create`), then added. The rule is written once, of the machine it is on: what
 * the machine does of each step — the folder made, the repository initialised, the project added,
 * and what a failure leaves behind — is the machine's (`machine-work.ts`). The name is one
 * folder's name by the machine's own rules (`folderNameOk`), never git's own `.git`. A target that
 * is there already is refused unless it is an empty directory, which is taken as it is; a target
 * that is a project already, however its parent is spelled (a link), is that project. Only what
 * this call made is taken away on a failure.
 */
async function freshProject(
  machine: Machine,
  input: { parent: string; name: string },
): Promise<{ record: ProjectRecord; existed: boolean }> {
  const name = input.name;
  const rules = await machine.rules();
  if (!folderNameOk(name, rules)) {
    throw new Refusal("name_invalid", NAME_INVALID, { name });
  }
  const parent = await machine.place<PlaceResolved>({
    op: "resolve",
    path: input.parent,
  });
  if (!parent.exists) {
    throw new Refusal("not_found", "there is nothing at that path", {
      path: parent.path,
    });
  }
  if (!parent.directory) {
    throw new Refusal("not_directory", `${parent.path} is not a directory`, {
      path: parent.path,
    });
  }
  const target = rules.join(parent.path, name);
  const known = await machine.projectAt(target);
  if (known !== undefined) {
    return { record: known, existed: true };
  }
  const there = await machine.place<PlaceResolved>({
    op: "resolve",
    path: target,
  });
  let made = false;
  if (there.exists) {
    if (!there.directory) {
      throw new Refusal("not_directory", `${target} is not a directory`, {
        path: target,
      });
    }
    let entries: PlaceListing["entries"];
    try {
      entries = (
        await machine.place<PlaceListing>({
          op: "list",
          path: target,
          files: true,
        })
      ).entries;
    } catch (error) {
      throw stepFailed(
        "target_inaccessible",
        `${target} could not be read: ${detailOf(error)}`,
        error,
        { path: target },
      );
    }
    if (entries.length > 0) {
      throw new Refusal(
        "target_not_empty",
        `${name} already exists at this location and is not empty`,
        { name, path: target },
      );
    }
  } else {
    try {
      await machine.place<PlaceRef>({
        op: "mkdir",
        parent: parent.path,
        name,
      });
    } catch (error) {
      throw stepFailed(
        "create_directory_failed",
        `${target} could not be made: ${detailOf(error)}`,
        error,
        { path: target },
      );
    }
    made = true;
  }
  try {
    await createRepository(target, machine.git);
  } catch (error) {
    // Only what this call made goes: the directory, if it was made here; else the repository it
    // made in the empty directory that was there.
    await machine.discard(made ? target : rules.join(target, ".git"));
    throw error;
  }
  return machine.addProject({ path: target, name });
}
export function registerProjectOps({
  primary,
  listsMoved,
  store,
  wire,
  projects,
  offs,
  places,
  ssh,
  machineOf,
  settings,
  memory,
  schedules,
  deps,
  sessions,
  agents,
}: ProjectOpsDeps): void {
  /** This host has one machine: a call that names another is refused, as for a conversation. */
  const onPrimary = (args: Args): string => {
    const machineId = args.nullableString("machineId") ?? primary.id;
    if (machineId !== primary.id) {
      throw new Refusal("unknown_machine", "this host has one machine", {
        machineId,
      });
    }
    return machineId;
  };
  /** A project that moved the lists: the recent places show it, and so does the page. */
  const projectMoved = (directoryChange?: string): void => {
    listsMoved();
    if (directoryChange !== undefined && directoryChange !== "") {
      for (const row of store.readAll(
        rowOf({ id: sqlText }),
        "SELECT id FROM conversation WHERE project_id = ? AND direct_agent_id IS NOT NULL",
        directoryChange,
      ))
        wire.pushNow(`conversations.${row.id}`);
    }
    wire.pushNow("places");
  };
  /**
   * The project at a path, brought back if it was put away: adding a directory that is a project
   * already is asking for that project, wherever it went.
   */
  const added = (found: {
    record: ProjectRecord;
    existed: boolean;
  }): { project: ProjectView; existed: boolean } => ({
    project: projects.view(
      found.existed && found.record.archived
        ? projects.update(found.record.id, { archived: false })
        : found.record,
    ),
    existed: found.existed,
  });

  offs.push(
    op(wire, "projects", "create", async (args) => {
      onPrimary(args);
      const path = await places.directory(args.string("path"));
      const found = projects.ensure({
        machineId: primary.id,
        path,
        name: (args.optionalString("name")?.trim() ?? "") || basename(path),
        git: keptOf(await projects.probe(path)),
      });
      // A project is a place that was used: the list of recent places shows it.
      projectMoved();
      return { project: projects.view(found.record), existed: found.existed };
    }),
  );
  offs.push(
    // A directory that is there, as "Add project" gives one: the root of its work tree stands in
    // for a subdirectory, and the project there already is returned (`projects.add`). On an SSH
    // host the directory is the host's to ask of (`ssh/hosts.ts`): the same rule, by its word.
    op(
      wire,
      "projects",
      "add",
      async (args) => {
        const machineId = args.nullableString("machineId") ?? primary.id;
        const path = args.string("path");
        const name = args.optionalString("name");
        if (args.optionalBoolean("asGit") === true) {
          return addGitProject(
            { projects, ssh, primary, machineOf, projectMoved },
            { machineId, path, name },
          );
        }
        const found = await machineOf(machineId).addProject({
          path,
          name,
        });
        // Said after the project is as it will be: one put away comes back first.
        const result = added(found);
        projectMoved();
        return result;
      },
      { unordered: true },
    ),
  );
  offs.push(
    /**
     * A new project: a directory of `name` under `parent`, made a repository with one empty
     * commit on it (orca's `repos:create`), then added. The rule is the same on every machine
     * (`freshProject`); the machine it names is what makes the directory, initialises the
     * repository and adds the project (`machine-work.ts`).
     */
    op(
      wire,
      "projects",
      "createFresh",
      async (args) => {
        const machineId = args.nullableString("machineId") ?? primary.id;
        const name = (args.optionalString("name") ?? "").trim();
        if (name === "") {
          throw new Refusal("name_required", "a new project needs a name");
        }
        const found = await freshProject(machineOf(machineId), {
          parent: args.string("parent"),
          name,
        });
        const result = added(found);
        projectMoved();
        return result;
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(wire, "projects", "createEmpty", (args) => {
      const machineId = args.nullableString("machineId") ?? primary.id;
      machineOf(machineId);
      const project = projects.createEmpty(machineId, args.string("name"));
      projectMoved();
      return { project: projects.view(project) };
    }),
  );
  offs.push(
    registerProjectUpdate({
      wire,
      projects,
      settings,
      memory,
      projectMoved,
      schedules,
      now: deps.now ?? Date.now,
    }),
  );
  offs.push(
    op(wire, "projects", "delete", async (args) => {
      const one = args.optionalString("projectId");
      const list = args.strings("projectIds");
      const ids = [...new Set([...(one === undefined ? [] : [one]), ...list])];
      const beforeById = new Map<string, ProjectRecord>();
      for (const id of ids) {
        const record = projects.get(id);
        if (record !== undefined) {
          beforeById.set(id, record);
        }
      }
      const deleted = await schedules.changeProjects(ids, "delete", () => {
        const removed = projects.delete(ids);
        for (const id of removed) {
          memory.discardProject(id);
        }
        return removed;
      });
      await Promise.all(
        deleted.flatMap((id) => {
          const record = beforeById.get(id);
          return [
            sessions.releaseProject(id),
            ...(record === undefined
              ? []
              : [Promise.resolve(deps.placements.projectDeleted?.(record))]),
          ];
        }),
      );
      projectMoved();
      return { deleted };
    }),
  );
  offs.push(
    /**
     * A directory the project works in: found as `projects.add` finds one (a work tree's root
     * standing in for a subdirectory, a directory another project works in being shared), on the
     * project's own machine, and listed last. The primary directory does not move.
     */
    op(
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
        const found = await machineOf(machineId).directoryAt(
          args.string("path"),
        );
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
    ),
  );
  offs.push(
    /**
     * Take a directory out of the project. Nothing on the disk goes; a conversation or a task of
     * this project that works in it is refused with what uses it.
     */
    op(wire, "projects", "removeDirectory", (args) => {
      const project = projects.removeDirectory({
        projectId: args.string("projectId"),
        directoryId: args.string("directoryId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  offs.push(
    op(wire, "projects", "reorderDirectories", (args) => {
      const project = projects.reorderDirectories({
        projectId: args.string("projectId"),
        directoryIds: args.strings("directoryIds"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  offs.push(
    op(wire, "projects", "setPrimaryDirectory", (args) => {
      const project = projects.setPrimaryDirectory({
        projectId: args.string("projectId"),
        directoryId: args.string("directoryId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
  );
  offs.push(
    // A walk of the project's directory: on this machine, here; on an SSH host, there, by the
    // remote program (`ssh/hosts.ts`, `files`), which asks nothing of ssh when none is joined.
    // The same path on this machine would answer of another computer, or of nothing, so it is
    // never read for a host's project. Found by id, a project of a host that was forgotten is one
    // still.
    op(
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
          return machineOf(checkout.machineId).files(
            checkout.directory.path,
            args.optionalInteger("limit"),
          );
        }
        const directory =
          named === undefined
            ? projects.requirePrimary(record)
            : projects.directory(named);
        if (
          directory === undefined ||
          directory.machineId !== record.machineId
        ) {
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
        return machineOf(record.machineId!).files(
          directory.path,
          args.optionalInteger("limit"),
        );
      },
      { unordered: true },
    ),
  );
  offs.push(
    registerProjectGitOps({
      wire,
      projects,
      agents,
      places,
      ssh,
      primary,
      machineOf,
      projectMoved,
    }),
  );
  offs.push(
    // The repositories inside a directory, for adding several projects at once
    // (`@yuki/reposcan`, after orca's scan before an import). On this machine, read of its own
    // filesystem. On an SSH host, found there by the same scan over the kept connection
    // (`ssh/hosts.ts`): the host has to be connected, as the contracts say.
    op(
      wire,
      "projects",
      "scanNested",
      async (args) => {
        const machineId = args.nullableString("machineId") ?? primary.id;
        return machineOf(machineId).scanNested(args.string("path"));
      },
      { unordered: true },
    ),
  );
}
