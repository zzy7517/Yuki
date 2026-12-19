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
  /** Runtime keys and legacy agent ids that requested this folder. Empty for a project. */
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
  /** Machine-local runtime:<id> assignments and legacy agent ids. */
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

/**
 * Where skills were looked for: a folder of the computer the library is on, or a repository at
 * its ref. Passed back to `install` as it came.
 */
export type SkillFrom =
  | { kind: "folder"; path: string }
  | { kind: "git"; url: string; ref: string | null };

/** A skill found inside what was pointed at. */
export interface SkillCandidateView {
  /** Passed back to `install` as it came: the skill's folder from what was pointed at (an empty string for the top of it). */
  key: string;
  name: string;
  description: string;
  /** A skill of the library already goes by this name. */
  inLibrary: boolean;
}

/** What a look for skills found (`probe`). */
export interface SkillProbeView {
  from: SkillFrom;
  candidates: SkillCandidateView[];
}

/** One folder a found skill is in: a runtime's own, by its name, or `agents` for `~/.agents/skills`. */
export interface SkillFoundPlace {
  where: string;
  /** The path, as it stands in that folder: the skill's own, or a link to it. */
  path: string;
}

/**
 * A skill the agents already have in a skills folder of their own, which the library does not:
 * not this host's own placement, and no skill of the library goes by its name.
 */
export interface SkillFoundView {
  /** The skill's own folder, absolute; passed back to `importSkill` as it came. */
  key: string;
  name: string;
  description: string;
  in: SkillFoundPlace[];
  /**
   * The agents that already read it where it is: each of a runtime one of those folders belongs
   * to, on the computer the library is on. They are always ticked when it is brought in.
   */
  has: string[];
}

/** A file of a skill's folder. */
export interface SkillFileView {
  /** From the skill's folder, with `/` between names. */
  path: string;
  size: number;
}

/** A skill skills.sh lists, as Discover shows it. */
export interface SkillMarketView {
  /** `owner/repo/skill`. */
  id: string;
  /** The skill's folder in its repository. */
  name: string;
  /** The repository it is in, as `owner/repo`. */
  by: string | null;
  installs: number | null;
  /** The name of the one in the library that is this same skill; null when there is none. */
  have: string | null;
  /** One of the most installed, which the host names before anything is searched. */
  featured: boolean;
}

export interface SkillLibraryResults {
  add: { skill: SkillView };
  probe: SkillProbeView;
  /** Those brought in, and those not, each with why. */
  install: {
    skills: SkillView[];
    failed: { key: string; why: string }[];
  };
  found: { skills: SkillFoundView[] };
  importSkill: { skill: SkillView };
  create: { skill: SkillView };
  files: { files: SkillFileView[] };
  readFile: { path: string; text: string };
  checkUpdates: { skills: SkillView[] };
  updateAll: {
    skills: SkillView[];
    failed: { id: string; why: string }[];
  };
  /** `error` says why skills.sh's part of the answer is missing. */
  market: { skills: SkillMarketView[]; error: string | null };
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
  /** `where`: a folder on this computer (with `~` as the home), `owner/repo`, or any address a
   * repository is fetched from. */
  probe: { where: string };
  /** Those of a probe's candidates to bring in, by their `key`; a key already in the library is
   * skipped. */
  install: { from: SkillFrom; keys: string[] };
  found: Record<string, never>;
  /**
   * The skill is copied into the library; what stood in the agents' folders goes to the
   * originals (`<data dir>/skill-origins`), and a link to the library's copy stands where it was.
   * The agents that already read it (`has`) are ticked, and so is each of `agents`.
   */
  importSkill: { key: string; agents?: string[] };
  /** A skill's folder is made in the library, with a `SKILL.md` that says its name and what it
   * is for. */
  create: { name: string; description?: string };
  files: { id: string };
  /** A text file of the skill's folder, by its path from it. */
  readFile: { id: string; path: string };
  checkUpdates: Record<string, never>;
  /** Every skill with an update waiting is updated; those changed in the library are refused
   * unless `replaceEdited`. */
  updateAll: { replaceEdited?: boolean };
  /** `query` left out or blank: the most installed. */
  market: { query?: string };
}
