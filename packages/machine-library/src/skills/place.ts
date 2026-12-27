/*
 * Where a skill is placed, and what stands there.
 *
 * Runtime skill directories and `~/.agents/skills` sharing rules come from `@yuki/runtimes`
 * (`NATIVE_SKILL_SPECS`, `nativeSkillRoots`, `sharedSkillsDirectory`) as the single source of truth.
 *
 * Nothing of the user's is touched. A folder, a file or a link of the same name that this host
 * did not put there is a conflict, which the page shows and the user settles. Only what is this
 * host's own (a symlink pointing at the skill's folder, or a copy bearing `.yuki-skill.json`
 * with matching id) is ever taken away; a copy goes to the backups rather than being deleted.
 */
import type { SkillConflict, SkillPlacementView } from "@yuki/client-contracts";
import {
  envVar,
  NATIVE_SKILL_SPECS,
  nativeSkillRoots,
  sharedSkillsDirectory,
  type NativeSkillSpec,
  type ResolvedSkillRoot,
  type RuntimeEnv,
} from "@yuki/runtimes";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { messageOf } from "@yuki/host-core/store";
import { copyFolder } from "./files";

export type Env = RuntimeEnv;
export type SkillRoot = NativeSkillSpec;
export type { ResolvedSkillRoot };

export const read = envVar;
export const SKILL_ROOTS: readonly NativeSkillSpec[] = NATIVE_SKILL_SPECS;
export const sharedSkillsDir = sharedSkillsDirectory;

/** The folders the runtimes read skills from, absolute, with `~/.agents/skills` sharing metadata. */
export function skillRoots(home: string, env: Env): ResolvedSkillRoot[] {
  return nativeSkillRoots(home, env);
}

/**
 * The folders inside a project that skills given to it are placed in. The first is Claude
 * Code's own; more than one runtime reads `.agents/skills` (Codex, OpenCode, Cursor, Vibe, ...),
 * so it is not named for one.
 */
export const PROJECT_DIRS: readonly { dir: string; runtime: string | null }[] =
  [
    { dir: ".claude/skills", runtime: "claude" },
    { dir: ".agents/skills", runtime: null },
  ];

/** One folder a skill goes in. */
export interface Placement {
  /** Passed back to `resolve` as it came. */
  where: string;
  scope: "user" | "project";
  runtime: string | null;
  /** The skill's folder there, absolute. */
  directory: string;
  /** The ticked agents/runtimes whose runtime reads this folder. Empty for a project. */
  agents: string[];
}

/** The key a user-scope placement is known by. */
export const userWhere = (runtime: string): string => `user:${runtime}`;

/** The key a project-scope placement is known by. */
export const projectWhere = (projectId: string, dir: string): string =>
  `project:${projectId}:${dir}`;

/** The file that says a copied folder is this host's, and of which skill. */
export const MARKER = ".yuki-skill.json";

/** What stands where a skill is placed. */
export type Standing =
  | { state: "absent" }
  | { state: "linked" }
  | { state: "copied" }
  | { state: "conflict"; conflict: SkillConflict }
  | { state: "error"; detail: string };

/** The system's words for a failure, as the view shows them. */
export const said = messageOf;

const isErrno = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === code;

/**
 * A link may only be removed if it points to our folder. Keep Unicode spelling
 * intact here, since distinct names can share a repository display key.
 */
export function sameFolder(left: string, right: string): boolean {
  const fold = (path: string): string => {
    const plain = resolve(path).replace(/^\\\\\?\\/u, "");
    return process.platform === "win32" ? plain.toLowerCase() : plain;
  };
  return fold(left) === fold(right);
}

/** What the view says of a wanted placement when nothing is there. */
export const NOTHING_THERE = "nothing is placed there";

/**
 * Inspect what stands at `target`: Yuki's own link to `library`, Yuki's own marked copy for `id`,
 * absent, a user-owned conflict, or an IO error.
 */
export function standingAt(
  id: string,
  library: string,
  target: string,
): Standing {
  let entry;
  try {
    entry = lstatSync(target);
  } catch (error) {
    return isErrno(error, "ENOENT")
      ? { state: "absent" }
      : { state: "error", detail: said(error) };
  }
  if (entry.isSymbolicLink()) {
    let text;
    try {
      text = readlinkSync(target);
    } catch (error) {
      return { state: "error", detail: said(error) };
    }
    return sameFolder(resolve(dirname(target), text), library)
      ? { state: "linked" }
      : { state: "conflict", conflict: "link" };
  }
  if (!entry.isDirectory()) {
    return { state: "conflict", conflict: "file" };
  }
  let marker;
  try {
    marker = readFileSync(join(target, MARKER), "utf8");
  } catch (error) {
    return isErrno(error, "ENOENT")
      ? { state: "conflict", conflict: "folder" }
      : { state: "error", detail: said(error) };
  }
  try {
    const holder = JSON.parse(marker) as { id?: unknown };
    return holder.id === id
      ? { state: "copied" }
      : { state: "conflict", conflict: "folder" };
  } catch {
    return { state: "conflict", conflict: "folder" };
  }
}

/** A placement as the page sees it, from what stands there and whether the user chose to leave it. */
export function placementView(
  placement: Placement,
  standing: Standing,
  kept: boolean,
): SkillPlacementView {
  return {
    where: placement.where,
    scope: placement.scope,
    runtime: placement.runtime,
    directory: placement.directory,
    agents: [...placement.agents],
    state:
      standing.state === "absent"
        ? "error"
        : standing.state === "conflict" && kept
          ? "kept"
          : standing.state,
    conflict: standing.state === "conflict" && !kept ? standing.conflict : null,
    detail:
      standing.state === "error"
        ? standing.detail
        : standing.state === "absent"
          ? NOTHING_THERE
          : null,
  };
}

/** Whether what stands at a placement is this host's own. */
export const isOurs = (standing: Standing): boolean =>
  standing.state === "linked" || standing.state === "copied";

/** Whether a link can be made: `fs.symlink`'s shape, for a test to refuse one. */
export type Symlink = (
  target: string,
  path: string,
  type: string,
) => Promise<void>;

/** Write the marker that says a folder is this host's copy of a skill. */
async function mark(target: string, id: string): Promise<void> {
  await writeFile(join(target, MARKER), `${JSON.stringify({ id }, null, 2)}\n`);
}

async function link(
  library: string,
  target: string,
  symlink: Symlink,
  windows: boolean,
): Promise<void> {
  try {
    await symlink(library, target, "dir");
  } catch (error) {
    if (!windows || !isErrno(error, "EPERM")) {
      throw error;
    }
    await symlink(library, target, "junction");
  }
}

const isFolder = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true;

export interface Placing {
  id: string;
  /** The skill's source folder (library folder or native original folder). */
  library: string;
  /** The folder to place it at. */
  target: string;
  symlink: Symlink;
  /** The source files changed since a copy was written: write the copy again. */
  rewrite?: boolean;
  /** A previous copy must have a backup before it can be replaced. */
  aside?: ((target: string) => Promise<void>) | undefined;
  /** A folder that has to be there for anything to be made under it: a project's. */
  within?: string | undefined;
  /** Whether this is Windows; the platform's own answer unless a test gives one. */
  windows?: boolean | undefined;
}

/**
 * Make sure the skill is at a placement, whatever was there. Never overwrites a user-owned
 * entry; never throws.
 */
export async function ensurePlaced(input: Placing): Promise<Standing> {
  try {
    return await place(input);
  } catch (error) {
    return { state: "error", detail: said(error) };
  }
}

async function place(input: Placing): Promise<Standing> {
  const { id, library, target } = input;
  let standing = standingAt(id, library, target);
  const replacing = standing.state === "copied" && input.rewrite === true;
  if (!replacing && standing.state !== "absent") {
    return standing;
  }
  if (!(await isFolder(library))) {
    return {
      state: "error",
      detail: "the library's folder of the skill is gone",
    };
  }
  if (input.within !== undefined && !(await isFolder(input.within))) {
    return {
      state: "error",
      detail: `${input.within} is not a folder: the project's folder is gone`,
    };
  }
  if (replacing) {
    if (input.aside === undefined) {
      return {
        state: "error",
        detail: "a skill backup is required before replacing a copy",
      };
    }
    await input.aside(target);
    standing = standingAt(id, library, target);
    if (standing.state !== "absent") {
      return standing;
    }
  }
  await mkdir(dirname(target), { recursive: true });
  try {
    await link(
      library,
      target,
      input.symlink,
      input.windows ?? process.platform === "win32",
    );
    return { state: "linked" };
  } catch (error) {
    if (isErrno(error, "EEXIST")) {
      return standingAt(id, library, target);
    }
  }
  // Copy only into a private sibling. An unsuccessful link can race a user
  // creating their own entry. Neither failure cleanup nor marker writes may
  // target that entry, even if it appears in the middle of a long copy.
  const staging = await mkdtemp(join(dirname(target), ".yuki-skill-copy-"));
  let published = false;
  try {
    await copyFolder(library, staging);
    await mark(staging, id);
    const current = standingAt(id, library, target);
    if (current.state !== "absent") {
      return current;
    }
    try {
      await rename(staging, target);
      published = true;
    } catch (error) {
      const conflict = standingAt(id, library, target);
      if (conflict.state !== "absent") {
        return conflict;
      }
      throw error;
    }
    return { state: "copied" };
  } finally {
    if (!published) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

/**
 * Take away what this host's own is at a placement: its link is unlinked, its copy goes to
 * `aside`. User-owned originals are never touched.
 */
export async function takeAway(
  id: string,
  library: string,
  target: string,
  aside: (target: string) => Promise<void>,
): Promise<boolean> {
  const standing = standingAt(id, library, target);
  if (standing.state === "linked") {
    await unlink(target);
  } else if (standing.state === "copied") {
    await aside(target);
  } else {
    return false;
  }
  return true;
}
