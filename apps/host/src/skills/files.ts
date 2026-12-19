/*
 * A folder read as a skill's files: hashed, copied and moved.
 *
 * The library keeps one copy of a skill and every placement is a link to it, so a folder is
 * copied in twice only: when it is added (from the user's folder, or from a fetch of git), and
 * where a link cannot be made and a copy is placed instead. What a copy keeps is the skill's own
 * files: `.git` is left out, a link is read as what it points to (a file by its content, a
 * folder walked), and one that points at nothing is left out.
 *
 * A skill's `hash` is what says whether it was changed since it was added or last updated: a
 * sha256 over every file's path and content. Around a skill's own files a folder may hold what
 * no skill is (a `node_modules` someone installed inside it, Python's caches, a lock file), and
 * that is left out, so installing there is not an edit. The content is not read again for every
 * view of the library: a view asks each file's size and time first, and reads the files only
 * when one of those moved (`FolderHashes`).
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  stat,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";

/** What a skill's hash leaves out: what is around a skill's files, not in them. */
const NOT_HASHED = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  ".DS_Store",
]);

const hashed = (name: string): boolean =>
  !NOT_HASHED.has(name) && !name.endsWith(".pyc") && !name.endsWith(".pyo");

/** A file that counts, as its stat tells it. */
interface Kept {
  path: string;
  /** From the folder that is hashed, `/` between the names. */
  relative: string;
  size: number;
  mtimeMs: number;
}

/** A folder's real path, or as it is written when it has none (it is not there). */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The files of a folder that count, by relative path. Undefined when the folder itself cannot be
 * read: it is gone, or it is not this host's to look into. A link is what it points to; a folder
 * that is reached a second time through a link is not walked again.
 */
function filesOf(
  folder: string,
  under: string,
  seen: Set<string>,
): Kept[] | undefined {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const out: Kept[] = [];
  for (const entry of entries) {
    if (!hashed(entry.name)) {
      continue;
    }
    const path = join(folder, entry.name);
    const relative = under === "" ? entry.name : `${under}/${entry.name}`;
    try {
      const followed = entry.isSymbolicLink() ? statSync(path) : undefined;
      const directory = followed?.isDirectory() ?? entry.isDirectory();
      if (directory) {
        const realPath = real(path);
        if (seen.has(realPath)) {
          continue;
        }
        seen.add(realPath);
        const inside = filesOf(path, relative, seen);
        if (inside !== undefined) {
          out.push(...inside);
        }
        continue;
      }
      const info = followed ?? statSync(path);
      if (info.isFile()) {
        out.push({ path, relative, size: info.size, mtimeMs: info.mtimeMs });
      }
    } catch {
      // A broken link points at nothing.
    }
  }
  out.sort((left, right) =>
    left.relative === right.relative
      ? 0
      : left.relative < right.relative
        ? -1
        : 1,
  );
  return out;
}

/** How the files stand without one being read: what says whether a hash could have moved. */
const signatureOf = (files: readonly Kept[]): string =>
  files
    .map((file) => `${file.relative}\u0000${file.size}\u0000${file.mtimeMs}`)
    .join("\n");

/**
 * The files read, and hashed: each one's path and its content. A file that cannot be read now
 * counts as changed, since the hash cannot say "as it was": its place in the hash is a mark
 * instead of its content.
 */
function hashedNow(files: readonly Kept[]): string {
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(file.relative);
    digest.update("\u0000");
    try {
      digest.update(readFileSync(file.path));
    } catch {
      digest.update("\u0000could not be read\u0000");
    }
    digest.update("\u0000");
  }
  return digest.digest("hex");
}

/** A skill's hash, not read again while no file's path, size or time has moved. */
export class FolderHashes {
  readonly #known = new Map<string, { signature: string; hash: string }>();

  /** The hash of `folder`'s files; undefined when the folder cannot be read. */
  of(folder: string): string | undefined {
    const files = filesOf(folder, "", new Set([real(folder)]));
    if (files === undefined) {
      return undefined;
    }
    const signature = signatureOf(files);
    const known = this.#known.get(folder);
    if (known !== undefined && known.signature === signature) {
      return known.hash;
    }
    const hash = hashedNow(files);
    this.#known.set(folder, { signature, hash });
    return hash;
  }

  /** Forget what was read of a folder: it is about to be written, moved or gone. */
  forget(...folders: string[]): void {
    for (const folder of folders) {
      this.#known.delete(folder);
    }
  }
}

/** A file's permission bits as another file has them: what makes a script in a skill run. */
const keepingMode = async (
  from: string,
  to: string,
  mode: number,
): Promise<void> => {
  await copyFile(from, to);
  await chmod(to, mode & 0o7777);
};

/**
 * Copy a folder as a skill's files: everything but `.git` directories, a link read as what it
 * points to, a broken link and what is neither a file nor a folder left out.
 */
export async function copyFolder(
  from: string,
  to: string,
  seen: Set<string> = new Set(),
): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === ".git") {
      continue;
    }
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    const followed = await stat(source).catch(() => undefined);
    if (followed === undefined) {
      continue;
    }
    if (followed.isDirectory()) {
      const realPath = await realpath(source);
      if (seen.has(realPath)) {
        continue;
      }
      seen.add(realPath);
      await copyFolder(source, target, seen);
    } else if (followed.isFile()) {
      await keepingMode(source, target, followed.mode);
    }
  }
}

/**
 * Move a file, a folder or a link to another name: a rename when both are on one file system,
 * else a copy and the original taken away. A link is moved as the link it is, never as what it
 * points to, and nothing is deleted until its copy is whole.
 */
export async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }
  }
  const info = await lstat(from);
  if (info.isDirectory()) {
    await copyTree(from, to);
    await rm(from, { recursive: true });
  } else if (info.isSymbolicLink()) {
    await symlink(await readlink(from), to);
    await unlink(from);
  } else {
    await keepingMode(from, to, info.mode);
    await unlink(from);
  }
}

/** Copy a folder without reading a link: each is made again as the link it is. */
async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isSymbolicLink()) {
      await symlink(await readlink(source), target);
    } else if (entry.isDirectory()) {
      await copyTree(source, target);
    } else if (entry.isFile()) {
      await keepingMode(source, target, (await stat(source)).mode);
    }
  }
}

/** The folder's `SKILL.md`, by that name exactly; undefined when it has none or cannot be read. */
export function skillFile(folder: string): string | undefined {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.name !== "SKILL.md") {
      continue;
    }
    const path = join(folder, entry.name);
    try {
      if (statSync(path).isFile()) {
        return path;
      }
    } catch {
      // A link to nothing.
    }
  }
  return undefined;
}

/** How deep inside a folder the skills in it are looked for, to say where they are. */
const SEARCH_DEPTH = 3;

/** How many of those are named; the rest is counted, as a refusal is one sentence. */
const SEARCH_SHOWN = 20;

/** The folders inside one that are skills, to say where they are. */
export interface SkillsInside {
  folders: string[];
  /** There are more than are named. */
  more: boolean;
}

/**
 * The folders inside `folder`, to a depth, that are skills (they hold a `SKILL.md`): their
 * paths from `folder`. For a refusal that says the folder is not a skill: what is pointed at is
 * often a repository of skills, or the folder above one.
 */
export function skillsInside(folder: string): SkillsInside {
  const found: string[] = [];
  const walk = (dir: string, under: string, depth: number): void => {
    if (depth > SEARCH_DEPTH || found.length > SEARCH_SHOWN) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!hashed(entry.name) || !entry.isDirectory()) {
        continue;
      }
      const path = join(dir, entry.name);
      const relative = under === "" ? entry.name : `${under}/${entry.name}`;
      if (skillFile(path) !== undefined) {
        found.push(relative);
      } else {
        walk(path, relative, depth + 1);
      }
    }
  };
  walk(folder, "", 1);
  return {
    folders: found.slice(0, SEARCH_SHOWN).sort(),
    more: found.length > SEARCH_SHOWN,
  };
}

/**
 * A path as the user wrote it, with `~` as their home: alone, or before a separator of either
 * kind (the dialog takes a path typed on any machine).
 */
export const withHome = (path: string, home: string): string => {
  if (path === "~") {
    return home;
  }
  return /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
};

/**
 * The whole of a file as text; undefined when it is not there, is not a file or cannot be read.
 * A link is what it points to, as a runtime reads it.
 */
export async function textAt(path: string): Promise<string | undefined> {
  try {
    if (!(await stat(path)).isFile()) {
      return undefined;
    }
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}
