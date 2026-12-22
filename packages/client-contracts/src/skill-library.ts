/**
 * The `skills` target: unified cross-runtime skills list and symlink sharing view.
 *
 * One unified list merges skills managed by Yuki (added from a folder/Git or created here) with
 * skills discovered in runtimes' own skills folders and `~/.agents/skills`. Toggling a runtime
 * directly symlinks (or marked-copies where symlinks are unsupported) the skill into that
 * runtime's skills directory while honoring `~/.agents/skills` deduplication rules. Unchecking
 * removes only links/copies that Yuki created and never deletes originals.
 *
 * The target is `skills`. The client's `plugins` flag follows only a `plugins` target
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
 * How a placement stands. `linked` and `copied`: Yuki's link/copy is there. `conflict`:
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

/** One native folder where an existing skill already lives (`where` is runtime id or `"agents"`). */
export interface SkillNativePlace {
  where: string;
  path: string;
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
  /**
   * `native`: original lives in a runtime's skills directory or `~/.agents/skills`; Yuki shares it
   * by symlinking from that original without moving or deleting it.
   * `catalog`: managed inside Yuki's `<dataDir>/skills/<id>` folder.
   */
  origin?: "catalog" | "native";
  /** Native places where the skill's original already stands (never deleted by Yuki). */
  nativePlaces?: SkillNativePlace[];
  /** Runtimes that originally own this skill in their own skills directory (never unlinked by Yuki). */
  nativeRuntimes?: string[];
  /** Runtimes that already read this skill via `~/.agents/skills` (no duplicate link created). */
  sharedRuntimes?: string[];
  /** Runtimes where Yuki currently synced a link or marked copy (safe to unlink on toggle off). */
  syncedRuntimes?: string[];
}

/** A runtime that can be given a skill, and the folder it reads skills from. */
export interface SkillRuntimeRoot {
  runtime: string;
  /** The folder, absolute. */
  directory: string;
  /** Whether this runtime also reads `~/.agents/skills` natively. */
  readsShared?: boolean;
}

/** Who can be given a skill: an agent on this machine, whose runtime is among these. */
export interface SkillRootsView {
  /** The machine the library is on. */
  machineId: string;
  runtimes: SkillRuntimeRoot[];
  /** Absolute path to `~/.agents/skills`. */
  sharedDirectory?: string;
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
  /** A skill already goes by this name. */
  inLibrary: boolean;
}

/** What a look for skills found (`probe`). */
export interface SkillProbeView {
  from: SkillFrom;
  candidates: SkillCandidateView[];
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
  /** The name of the one already listed that is this same skill; null when there is none. */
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
  /** `SKILL.md` as it is on disk. */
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
  /** The whole list of agents / runtime:<id> targets shared with this skill (catalog or native). */
  setAgents: { id: string; agents: string[] };
  /** `library`: what stands there goes to the backups, and the skill takes its place.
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
  /** Those of a probe's candidates to install, by their `key`; a key already listed is skipped. */
  install: { from: SkillFrom; keys: string[] };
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
