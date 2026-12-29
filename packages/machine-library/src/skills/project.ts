/*
 * Keeping a project's skills out of its git.
 *
 * A skill a project is given is placed inside the project's own folder (`.claude/skills/<name>`,
 * `.agents/skills/<name>`), where git would see it as an untracked file: a link to the library,
 * which is different on every machine, or a copy of a skill that has nothing to do with the
 * project. So the repository's `info/exclude` is given one block, between two lines of this
 * host's, naming the folders this host placed there. What is outside the block is the user's.
 *
 * `.gitignore` is never touched: it is the project's own, and it is shared. `info/exclude` is
 * the repository's on this machine, which is what a host on this machine may write.
 *
 * The file is the common directory's, as git names it from the project's path, so a project
 * that is one of several work trees writes where all of them are told; and the folders are named
 * from the work tree's root, so a project that is a folder inside a repository is prefixed by
 * where it is. When the project is not in a work tree, or git cannot be asked, nothing is
 * written; and nothing here can refuse a call: the skills are placed whether or not git was
 * told to look away.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gitEnv } from "@yuki/reposcan";
import { ASK_MS } from "@yuki/host-core/git";
import { skillExcludeBlock, skillExcludePattern } from "@yuki/native";
import type { RunGit } from "./git-source";

/** Where a project's exclude file is. */
export interface ExcludeFile {
  /** `<common dir>/info/exclude`, absolute. */
  path: string;
  /** The project's folder from the work tree's root, `/` at its end; empty when it is the root. */
  prefix: string;
}

/**
 * The exclude file of the repository a project is in, as git names it; undefined when the
 * project is not in a work tree, or git could not be asked.
 */
export async function excludeFileOf(
  run: RunGit,
  env: NodeJS.ProcessEnv,
  project: string,
  limitMs: number,
): Promise<ExcludeFile | undefined> {
  let said: string;
  try {
    said = await run(
      ["rev-parse", "--git-common-dir", "--show-toplevel", "--show-prefix"],
      project,
      env,
      limitMs,
    );
  } catch {
    return undefined;
  }
  // Three lines, one each. Anything else is not an answer to stand on.
  const [common, top, prefix] = said.replace(/\n$/u, "").split("\n");
  if (common === undefined || top === undefined || prefix === undefined) {
    return undefined;
  }
  if (common === "" || top === "") {
    return undefined;
  }
  return {
    // The common directory is written as git found it, which may be relative to where it was asked.
    path: join(resolve(project, common), "info", "exclude"),
    prefix,
  };
}

/** A path as an exclude pattern names that path and no other (Blood `yuki_skill_exclude_pattern`). */
export function patternOf(path: string): string {
  return skillExcludePattern(path);
}

/**
 * Write the block, naming the skill folders this host placed in the project. An empty list
 * takes the block away, and a file that has none and needs none is not made.
 */
export async function writeBlock(
  file: ExcludeFile,
  entries: readonly string[],
): Promise<void> {
  let text: string | undefined;
  try {
    text = await readFile(file.path, "utf8");
  } catch {
    // There is no exclude file yet.
  }
  const next = skillExcludeBlock(text ?? "", file.prefix, entries);
  if (next === text || (text === undefined && next === "")) {
    return;
  }
  await mkdir(dirname(file.path), { recursive: true });
  await writeFile(file.path, next);
}

/** A deleted project writes an empty block through the same Git lookup. */
export async function updateProjectExclude(
  run: RunGit,
  env: NodeJS.ProcessEnv,
  path: string,
  entries: readonly string[],
  limitMs = ASK_MS,
): Promise<void> {
  const file = await excludeFileOf(run, gitEnv(env), path, limitMs);
  if (file !== undefined) {
    await writeBlock(file, entries);
  }
}
