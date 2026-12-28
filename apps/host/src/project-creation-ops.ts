import type { ProjectOpsDeps } from "./project-operations";
import type { ProjectGitOpsDeps } from "./project-git-context";
import { type Args, Refusal, op } from "@yuki/host-core/wire";
import { type ProjectRecord, keptOf } from "./projects";
import type { ProjectView } from "@yuki/client-contracts";

import { basename } from "node:path";
import { addGitProject } from "./project-git-ops";
import { freshProject } from "./project-bootstrap";

export function registerProjectCreation(
  { primary, places, projects, wire, offs, ssh, machineOf }: ProjectOpsDeps,
  projectMoved: ProjectGitOpsDeps["projectMoved"],
): void {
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

  const offCreate = op(wire, "projects", "create", async (args) => {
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
  });
  offs.push(offCreate);
  // A directory that is there, as "Add project" gives one: the root of its work tree stands in
  // for a subdirectory, and the project there already is returned (`projects.add`). On an SSH
  // host the directory is the host's to ask of (`ssh/hosts.ts`): the same rule, by its word.
  const offAdd = op(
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
  );
  offs.push(offAdd);
  /**
   * A new project: a directory of `name` under `parent`, made a repository with one empty
   * commit on it (orca's `repos:create`), then added. The rule is the same on every machine
   * (`freshProject`); the machine it names is what makes the directory, initialises the
   * repository and adds the project (`machine-work.ts`).
   */
  const offCreateFresh = op(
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
  );
  offs.push(offCreateFresh);
  const offCreateEmpty = op(wire, "projects", "createEmpty", (args) => {
    const machineId = args.nullableString("machineId") ?? primary.id;
    machineOf(machineId);
    const project = projects.createEmpty(machineId, args.string("name"));
    projectMoved();
    return { project: projects.view(project) };
  });
  offs.push(offCreateEmpty);
}
