import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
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

// Imported skills keep their dependencies. Installing or rebuilding them must not mark a skill edited.
const GIT_METADATA = ".git";
const NODE_MODULES = "node_modules";
const NOT_HASHED = new Set([
  GIT_METADATA,
  NODE_MODULES,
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

// An explicit probe also searches visible directories such as venv.
const probeDirectory = (name: string): boolean =>
  !name.startsWith(".") && name !== NODE_MODULES;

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
    if (entry.name === GIT_METADATA) {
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
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "EXDEV"
    ) {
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

const SEARCH_DEPTH = 3;
const SUGGESTION_LIMIT = 20;
const PROBE_DESCENT_LIMIT = 200;

/** The folders inside one that are skills, to say where they are. */
export interface SkillsInside {
  folders: string[];
  /** There are more than are named. */
  more: boolean;
}

/** Finish the current directory even after reaching the threshold. The probe has no paging,
 * so a hard result cap would hide selectable siblings in large skill packs. */
function nestedSkills(
  folder: string,
  include: (name: string) => boolean,
  stopDescendingAt: number,
): string[] {
  const found: string[] = [];
  const walk = (dir: string, under: string, depth: number): void => {
    if (depth > SEARCH_DEPTH || found.length >= stopDescendingAt) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !include(entry.name)) {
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
  return found;
}

export function probeFolders(folder: string): string[] {
  return nestedSkills(folder, probeDirectory, PROBE_DESCENT_LIMIT).sort();
}

/** When add fails, suggest folders covered by the content hash, including hidden ones. */
export function skillsInside(folder: string): SkillsInside {
  const found = nestedSkills(folder, hashed, SUGGESTION_LIMIT + 1);
  return {
    folders: found.slice(0, SUGGESTION_LIMIT).sort(),
    more: found.length > SUGGESTION_LIMIT,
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
  return /^~[\\/]/u.test(path) ? join(home, path.slice(2)) : path;
};

/**
 * The whole of a file as text; undefined when it is not there, is not a file or cannot be read.
 * A link is what it points to, as a runtime reads it.
 */
export async function textAt(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      return undefined;
    }
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Check the resolved path while keeping the original spelling in a refusal. */
export async function requireFolder(
  path: string,
  shown: string,
): Promise<void> {
  let isFolder = false;
  try {
    const info = await stat(path);
    isFolder = info.isDirectory();
  } catch (error) {
    throw new Refusal("notAFolder", `${shown} is not a folder`, {
      path: shown,
      detail: messageOf(error),
    });
  }
  if (!isFolder) {
    throw new Refusal("notAFolder", `${shown} is not a folder`, {
      path: shown,
      detail: "it is a file",
    });
  }
}
