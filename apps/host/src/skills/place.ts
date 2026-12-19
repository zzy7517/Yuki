/*
 * Where a skill is placed, and what stands there.
 *
 * A ticked agent's runtime reads skills from a folder of its own (the user scope), and a project
 * a skill is given to has two folders inside it that runtimes read (the project scope). In each
 * of those the skill is one folder, named for the skill. The library's folder is linked there, so
 * that a change made once in the library is what every runtime reads next; where no link can be
 * made (Windows without the right to make one) a copy is placed instead, with a marker file
 * saying it is this host's.
 *
 * Nothing of the user's is touched. A folder, a file or a link of the same name that this host
 * did not put there is a conflict, which the page shows and the user settles. So what stands at
 * a placement is told apart before anything is written, and only what is this host's own is ever
 * taken away; a copy goes to the backups rather than being deleted, since an agent may have
 * written in it.
 *
 * What stands is not kept in the database: it is looked at on the disk each time a view is made,
 * one `lstat` a placement, so a link the user deleted or swapped for a folder of their own is
 * seen as it is. The looking is synchronous, as the views are; the writing is not, and it is
 * this host's rule that the writing never throws: what could not be done is a state (`error`)
 * with the system's words, for the page to show.
 */
import type {
  SkillConflict,
  SkillPlacementView,
  SkillRuntimeRoot,
} from "@eta/client-contracts";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { copyFolder } from "./files";
import { dirname, join, resolve } from "node:path";

/** The environment as the runtimes read it. */
export type Env = Record<string, string | undefined>;

/** A variable of the environment, as the runtimes read it: one that is empty is not set. */
const valueOf = (env: Env, name: string): string | undefined => {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
};

/**
 * A variable of the environment by the name a runtime reads it. On Windows a name has no case,
 * and a process may be given it in any: `claude_config_dir` is `CLAUDE_CONFIG_DIR` there.
 */
export const read = (env: Env, name: string): string | undefined => {
  const direct = valueOf(env, name);
  if (direct !== undefined || process.platform !== "win32") {
    return direct;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined && value !== "")
      return value;
  }
  return undefined;
};

/** A runtime that reads skills from a folder of its own, and where that folder is. */
export interface SkillRoot {
  runtime: string;
  folder: (home: string, env: Env) => string;
}

/**
 * The runtimes that can be given a skill, and the folder each reads skills from. Checked against
 * oar's own readers of the same folders (`oar/packages/oar/src/runtimes/`), named beside each.
 * A runtime not here (an ACP one) has no folder to place in: an agent on it is never placed, and
 * the client says so where it is ticked.
 */
export const SKILL_ROOTS: readonly SkillRoot[] = [
  {
    runtime: "claude",
    // Claude Code's own: `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills` (the CLI is asked
    // for its skills; oar `claude/credentials.ts` reads the same directory).
    folder: (home, env) =>
      join(read(env, "CLAUDE_CONFIG_DIR") ?? join(home, ".claude"), "skills"),
  },
  {
    runtime: "codex",
    // Codex's own (`skills/list`; oar `codex/inventory.ts`): `$CODEX_HOME/skills`, else
    // `~/.codex/skills`.
    folder: (home, env) =>
      join(read(env, "CODEX_HOME") ?? join(home, ".codex"), "skills"),
  },
  {
    runtime: "pi",
    // pi SDK `resource-loader.js:774`; oar `pi/resolve.ts:35`: `OAR_PI_AGENT_DIR`, else
    // `PI_CODING_AGENT_DIR`, else `~/.pi/agent`.
    folder: (home, env) =>
      join(
        read(env, "OAR_PI_AGENT_DIR") ??
          read(env, "PI_CODING_AGENT_DIR") ??
          join(home, ".pi", "agent"),
        "skills",
      ),
  },
  {
    runtime: "opencode",
    // oar `opencode/skill-scope.ts:28-35`: `OPENCODE_CONFIG_DIR`, else
    // `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`.
    folder: (home, env) =>
      join(
        read(env, "OPENCODE_CONFIG_DIR") ??
          join(
            read(env, "XDG_CONFIG_HOME") ?? join(home, ".config"),
            "opencode",
          ),
        "skills",
      ),
  },
  {
    runtime: "antigravity",
    // oar `antigravity/skill-files.ts` (`globalRoots`, `globalBase`): `~/.gemini/config/skills`.
    folder: (home) => join(home, ".gemini", "config", "skills"),
  },
  {
    runtime: "grok",
    // grok 2.0.21 names `~/.grok/skills/`; oar `grok/index.ts:21`: `$GROK_HOME`, else `~/.grok`.
    folder: (home, env) =>
      join(read(env, "GROK_HOME") ?? join(home, ".grok"), "skills"),
  },
  {
    runtime: "qwen",
    // Magpie's documentation table; oar `qwen/credentials.ts:42`: `$QWEN_HOME`, else `~/.qwen`.
    folder: (home, env) =>
      join(read(env, "QWEN_HOME") ?? join(home, ".qwen"), "skills"),
  },
  {
    runtime: "cursor",
    // Yuki's cursor session links the real `~/.cursor` into its temporary HOME
    // (`packages/runtimes/src/cursor-cli.ts:997`), which oar's own cursor reader scans.
    folder: (home) => join(home, ".cursor", "skills"),
  },
  {
    runtime: "vibe",
    // Vibe 3.2.3 `vibe/core/config/harness_files/_paths.py` (`GLOBAL_SKILLS_DIR`), its home from
    // `VIBE_HOME`, else `~/.vibe` (`vibe/utils/vibe_home.py`).
    folder: (home, env) =>
      join(read(env, "VIBE_HOME") ?? join(home, ".vibe"), "skills"),
  },
];

/** The folders the runtimes read skills from, absolute, as this host's home and environment give them. */
export function skillRoots(home: string, env: Env): SkillRuntimeRoot[] {
  return SKILL_ROOTS.map((root) => ({
    runtime: root.runtime,
    directory: resolve(root.folder(home, env)),
  }));
}

/**
 * The folders inside a project that skills are given to it are placed in. The first is Claude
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
  /** The ticked agents whose runtime reads this folder. Empty for a project. */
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
export const said = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isErrno = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === code;

/** Whether a link's text is this skill's library folder: as it resolves, not as the disk has it. */
function sameFolder(left: string, right: string): boolean {
  const fold = (path: string): string => {
    const plain = resolve(path).replace(/^\\\\\?\\/, "");
    return process.platform === "win32" ? plain.toLowerCase() : plain;
  };
  return fold(left) === fold(right);
}

/** What the view says of a wanted placement when nothing is there. */
export const NOTHING_THERE = "nothing is placed there";

/**
 * What stands at a placement, looked at on the disk. This host's own is a link whose text is the
 * library's folder (read as text, so a library folder that is gone still reads as this host's),
 * or a folder holding the marker with this skill's id. Anything else is someone else's: a
 * folder, a file, or a link that points elsewhere.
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
    // A marker that is not one: the folder is somebody's, not this host's.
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
    // What stands in the way is said only while it is in the way: once the user chose to leave
    // it, it is theirs and not a conflict.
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

/**
 * Make a link to the library's folder. On Windows, where making a link is a right not every
 * account has, one that is refused (`EPERM`) is made again as a junction, which is not.
 */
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

/** Whether a folder is there, a link to one being one. */
const isFolder = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true;

export interface Placing {
  id: string;
  /** The skill's folder in the library. */
  library: string;
  /** The folder to place it at. */
  target: string;
  symlink: Symlink;
  /** The library's files changed since a copy was written: it is written again. */
  rewrite?: boolean;
  /** Where a copy that is written again goes first; without one it is deleted. */
  aside?: ((target: string) => Promise<void>) | undefined;
  /** A folder that has to be there for anything to be made under it: a project's, which is not made for a skill. */
  within?: string | undefined;
  /** Whether this is Windows; the platform's own answer unless a test gives one. */
  windows?: boolean | undefined;
}

/**
 * Make sure the skill is at a placement, whatever was there. What is there already and is this
 * host's own is left (a copy is written again when asked). What is somebody else's is left and
 * said. Nothing is written that is not a link to the library or a marked copy of it.
 *
 * Never throws: what could not be looked at or written is an `error` with the system's words.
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
  if (standing.state === "copied" && input.rewrite === true) {
    // The library's files changed since the copy was written. It goes, to the backups when there
    // is one for it, and is written again below; where it could not be moved, the library's files
    // are written over it where it is.
    if (input.aside === undefined) {
      await rm(target, { recursive: true, force: true });
    } else {
      try {
        await input.aside(target);
      } catch {
        // It stays, and is written over.
      }
    }
    standing = standingAt(id, library, target);
    if (standing.state === "copied") {
      await copyFolder(library, target);
      await mark(target, id);
      return { state: "copied" };
    }
  }
  if (standing.state !== "absent") {
    return standing;
  }
  // Nothing is placed where there is nothing to place from, or in a project whose folder is gone
  // (its parent would be made, and with it a project the user took away).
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
  try {
    await mkdir(dirname(target), { recursive: true });
  } catch (error) {
    // The folder above cannot be made: what is in its way (a file of that name, no right) is
    // the system's to say.
    return { state: "error", detail: said(error) };
  }
  try {
    await link(
      library,
      target,
      input.symlink,
      input.windows ?? process.platform === "win32",
    );
    return { state: "linked" };
  } catch (error) {
    // Made by another hand between the look and the link: what is there now is said.
    if (isErrno(error, "EEXIST")) {
      return standingAt(id, library, target);
    }
    // No link can be made here: a copy is placed, marked as this host's.
  }
  try {
    await copyFolder(library, target);
    await mark(target, id);
    return { state: "copied" };
  } catch (error) {
    // What was written of a copy that did not come whole is taken away: without its marker it
    // would read from then on as somebody's folder, and so never be touched. Only what was
    // written is: nothing stood there when this began.
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    return { state: "error", detail: said(error) };
  }
}

/**
 * Take away what this host's own is at a placement: its link is unlinked, its copy goes where
 * `aside` puts it (the backups). What is somebody else's, and what is not there, is left alone.
 * Says whether anything went. A link is unlinked as the link it is, never as what it points to.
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
