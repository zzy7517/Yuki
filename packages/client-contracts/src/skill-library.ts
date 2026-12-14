/**
 * The `skills` target: the host's own list of skills, as the settings page sees it.
 *
 * A skill is a folder with a `SKILL.md`, kept once on the host (the library). It is ticked for
 * agents, and placed for each runtime those agents run on, in the skills folder that runtime
 * already reads: a link to the library's folder, so a change made once is what every one of
 * them reads next; a copy where a link cannot be made. A project can be given skills too, in
 * its own folder. Something of the same name that the host did not put there is never touched:
 * the placement says so, and the user chooses.
 *
 * The target is `skills`. The client's `plugins` flag used to turn on for any `skills.*` op, and
 * eta's plugin pages with their market came with it; it now follows only a `plugins` target
 * (`services/features.ts`), so this library brings neither with it.
 */

/** Where a skill came from. A folder is copied into the library; a git address is fetched. */
export type SkillSource =
  | { kind: "folder"; path: string }
  | {
      kind: "git";
      /** The address as it is fetched: what the user typed as a user name is left out of it. */
      url: string;
      /** The ref it is read at. Null: the repository's own head. */
      ref: string | null;
      /** The skill's folder inside the repository. Null: the repository's top. */
      subPath: string | null;
    };

/** What a look at the repository found. */
export interface SkillUpdate {
  /** `available`: another commit has the skill changed. `gone`: it is no longer there. */
  state: "current" | "available" | "gone" | "failed";
  /** The commit that waits, or why the look failed. */
  note: string | null;
}

/**
 * How a placement stands. `linked` and `copied`: the library's skill is there. `conflict`:
 * something of that name is, which the host did not put. `kept`: the user chose to leave that
 * something where it is. `error`: the host could not look or could not write there.
 */
export type SkillPlacementState =
  | "linked"
  | "copied"
  | "conflict"
  | "kept"
  | "error";

/** What stands in the way of a placement. */
export type SkillConflict = "folder" | "file" | "link";

/** One folder a skill is placed in. */
export interface SkillPlacementView {
  /** Passed back to `resolve` as it came. */
  where: string;
  /** `user`: the skills folder of a runtime. `project`: a folder inside a project. */
  scope: "user" | "project";
  /** `user`: the runtime. `project`: the runtime the folder is named for, or null when more
   * than one reads it. */
  runtime: string | null;
  /** The folder, absolute. */
  directory: string;
  /** The ticked agents whose runtime reads this folder. Empty for a project. */
  agents: string[];
  state: SkillPlacementState;
  /** What stands there, when `state` is `conflict`. */
  conflict: SkillConflict | null;
  /** Why the host could not, when `state` is `error`: the system's words. */
  detail: string | null;
}

export interface SkillView {
  id: string;
  /** What the skill is called, and so the name of its folder in an agent's skills folder. */
  name: string;
  description: string;
  source: SkillSource;
  /** The agents it is ticked for, by id. */
  agents: string[];
  /** Changed in the library since it was added or last updated. */
  edited: boolean;
  /** The library's folder of it is gone. */
  missing: boolean;
  /** `unreadable`: the front matter of `SKILL.md` is not YAML that could be read, so it goes by
   * its folder's name and says nothing of itself. */
  frontmatter: "ok" | "unreadable";
  /** Null: not from git, or the repository has not been asked. */
  update: SkillUpdate | null;
  placements: SkillPlacementView[];
  /** The projects it is given to, by id. */
  projects: string[];
}

/** A runtime that can be given a skill, and the folder it reads skills from. */
export interface SkillRuntimeRoot {
  runtime: string;
  /** The folder, absolute. */
  directory: string;
}

/** Who can be given a skill: an agent on this machine, whose runtime is among these. */
export interface SkillRootsView {
  /** The machine the library is on. */
  machineId: string;
  runtimes: SkillRuntimeRoot[];
}

/** A skill a project is given. Its name and description are in the library's list. */
export interface ProjectSkillView {
  skillId: string;
  placements: SkillPlacementView[];
}

export interface SkillLibraryResults {
  add: { skill: SkillView };
  remove: { id: string };
  /** `SKILL.md` as it is in the library. */
  read: { text: string };
  save: { skill: SkillView };
  setAgents: { skill: SkillView };
  resolve: { skill: SkillView };
  checkUpdate: { skill: SkillView };
  applyUpdate: { skill: SkillView };
  addToProject: { skill: SkillView };
  removeFromProject: { skill: SkillView };
}

export interface SkillLibraryArgs {
  /** `source` is `folder` with `path`, or `git` with `url`. A page of a repository (`…/tree/…`)
   * is taken as its address, its ref and `subPath`. */
  add: {
    source: "folder" | "git";
    path?: string;
    url?: string;
    ref?: string;
    subPath?: string;
  };
  remove: { id: string };
  read: { id: string };
  /** Writes `SKILL.md`. What the skill is called is read again from it. */
  save: { id: string; text: string };
  /** The whole list, as it stands after the call. */
  setAgents: { id: string; agents: string[] };
  /** `library`: what stands there goes to the backups, and the library's skill takes its place.
   * `keep`: it is left where it is. */
  resolve: { id: string; where: string; choice: "library" | "keep" };
  checkUpdate: { id: string };
  /** Refused with `edited` while the skill was changed in the library, unless
   * `replaceEdited`: what was changed goes to the backups first. */
  applyUpdate: { id: string; replaceEdited?: boolean };
  addToProject: { projectId: string; id: string };
  removeFromProject: { projectId: string; id: string };
}
