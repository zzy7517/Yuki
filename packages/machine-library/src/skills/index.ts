/*
 * The host's library of skills.
 *
 * One list, kept in `<data dir>/skills/<id>/`: each a folder with a `SKILL.md`, ticked for
 * agents and given to projects. A ticked agent's runtime gets the skill placed, under its name,
 * in the skills folder that runtime already reads; a project gets it in the two folders inside
 * it that runtimes read. What is placed is a link to the library's folder wherever one can be
 * made, so that a change made once is what every one of them reads next (`place.ts`).
 *
 * What is where is not kept. Each view of the library looks at the disk, and after every write
 * the disk is brought to agree with the library (`placements.ts`): every placement that is
 * wanted is made, and every one of this host's own that is no longer wanted is taken away, a
 * copy to the backups. The two can disagree for a moment, when the user deleted a link or
 * swapped a folder of their own in. A view that finds nothing where something is wanted asks for
 * the skill to be reconciled again, in the background, and the page is told when it is. So
 * `error` on a placement means the host tried and could not, and what it says is the system's.
 *
 * Nothing here can keep the host from coming up: what cannot be placed is said on the view, and
 * never thrown at startup. Git, which takes as long as a network does, is asked only inside a
 * call, with a time on each question; a repository is fetched under the data directory, where
 * there is room and where the swap of a skill's folder is a rename.
 *
 * The calls on one skill are kept in line with each other (a queue by id), as each reads the
 * disk, writes it and writes the row: two interleaved would take away what the other just
 * placed. A read of the library is never held up by them: a view reads the disk as it is.
 */
import { type ProjectRecord } from "../targets";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import {
  checkUpdates,
  files,
  install,
  probe,
  readFileOf,
  updateAll,
} from "./more";
import { SkillMarket } from "./market";

import { Library } from "./library";
import type { SkillsDeps } from "./storage";

export { Library } from "./library";
export type { SkillsDeps } from "./storage";

export interface SkillsService {
  /** Bring the disk to agree with the library, for every skill: once the port is up. Never throws. */
  reconcileAll(): Promise<void>;
  /**
   * An agent's runtime or machine changed, or it was deleted: what is placed for the skills it
   * is ticked for is looked at again, in the background.
   */
  agentChanged(agentId: string): void;
  /** Clean up placed skill links and git excludes for a soft-deleted project. */
  projectDeleted(project: ProjectRecord): Promise<void>;
  /** Take the target and its calls off the wire. */
  stop(): void;
}

/**
 * Publish the library and answer its calls. Nothing is placed here: the disk is left to
 * `reconcileAll`, which the host runs once its port is up, so that nothing of this can keep the
 * host from coming up.
 */
export async function startSkills(deps: SkillsDeps): Promise<SkillsService> {
  const library = new Library(deps);
  await library.storage.sweep();
  const market = new SkillMarket({
    fetch: deps.fetch ?? fetch,
    now: deps.now ?? Date.now,
    warn: deps.warn,
    ...(deps.marketBase === undefined ? {} : { base: deps.marketBase }),
  });
  const offs = [
    publish(
      deps.wire,
      "skills",
      {
        list: () => library.views(),
        roots: () => library.placements.rootsView(),
        projects: () => library.placements.projectViews(),
      },
      { eager: true },
    ),
    op(deps.wire, "skills", "add", (args) => library.add(args)),
    op(deps.wire, "skills", "remove", (args) => library.remove(args)),
    // May read a file that is not small, and is only a read.
    op(deps.wire, "skills", "read", (args) => library.read(args), {
      unordered: true,
    }),
    op(deps.wire, "skills", "save", (args) => library.save(args)),
    op(deps.wire, "skills", "setAgents", async (args) => {
      const resolved = await library.placements.setAgents(args);
      return resolved;
    }),
    op(deps.wire, "skills", "resolve", async (args) => {
      const resolved = await library.placements.resolve(args);
      return resolved;
    }),
    // Ask a repository, which takes as long as a network does.
    op(
      deps.wire,
      "skills",
      "checkUpdate",
      (args) => library.checkUpdate(args),
      {
        unordered: true,
      },
    ),
    op(
      deps.wire,
      "skills",
      "applyUpdate",
      (args) => library.applyUpdate(args),
      {
        unordered: true,
      },
    ),
    op(deps.wire, "skills", "addToProject", (args) =>
      library.addToProject(args),
    ),
    op(deps.wire, "skills", "removeFromProject", (args) =>
      library.removeFromProject(args),
    ),
    // Finding skills, and bringing them in (`more.ts`). A repository takes as long as a network.
    op(
      deps.wire,
      "skills",
      "probe",
      (args) => probe(library, deps.home, args.optionalString("where") ?? ""),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "install",
      (args) =>
        install(library, deps.home, args.raw("from"), args.strings("keys")),
      { unordered: true },
    ),
    op(deps.wire, "skills", "create", async (args) => ({
      skill: library.one(
        (
          await library.create(
            args.string("name"),
            args.optionalString("description") ?? "",
          )
        ).id,
      ),
    })),
    op(
      deps.wire,
      "skills",
      "files",
      async (args) => ({
        files: await files(
          library.placements.readableFolderOf(args.string("id")),
        ),
      }),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "readFile",
      (args) => {
        const path = args.optionalString("path") ?? "";
        if (path === "") {
          throw new Refusal("badPath", "write which file of the skill", {
            path,
          });
        }
        return readFileOf(
          library.placements.readableFolderOf(args.string("id")),
          path,
        );
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "checkUpdates",
      async () => ({ skills: await checkUpdates(library, deps.warn) }),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "updateAll",
      (args) =>
        updateAll(library, args.optionalBoolean("replaceEdited") === true),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "market",
      async (args) =>
        market.search(
          args.optionalString("query") ?? "",
          library.placements.allKnownSkills(),
        ),
      { unordered: true },
    ),
  ];
  return {
    reconcileAll: async () => {
      await library.placements.reconcileAll();
    },
    agentChanged: (agentId) => {
      library.placements.agentChanged(agentId);
    },
    projectDeleted: async (project: ProjectRecord) => {
      await library.placements.projectDeleted(project);
    },
    stop(): void {
      for (const off of offs.toReversed()) {
        off();
      }
    },
  };
}
