/*
 * The library's auxiliary calls:
 * - Finding skills in a local folder or repository (`probe`) and installing chosen ones (`install`).
 * - Reading the files of a skill's folder (`files`, `readFileOf`) for both catalog and native skills.
 * - Checking and applying git updates across all git-sourced skills (`checkUpdates`, `updateAll`).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type {
  SkillCandidateView,
  SkillFileView,
  SkillFrom,
  SkillLibraryResults,
  SkillView,
} from "@yuki/client-contracts";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import type { NewSkill, SkillRow } from "./catalog";
import { identityOf } from "./frontmatter";
import { skillFile, withHome } from "./files";
import { said } from "./place";
import type { Library } from "./index";

/** How deep inside what was pointed at skills are looked for. */
const DEPTH = 3;

/** How many skills one look names. */
const SHOWN = 200;

/** How many files of a skill's folder are listed. */
const FILES_SHOWN = 500;

/** The largest file of a skill's folder that is read as text. */
const FILE_MAX = 256 * 1024;

/** How many repositories are asked at once when every one is looked at. */
const AT_ONCE = 3;

const NO_SKILL =
  "has no SKILL.md, and no folder in it, to a depth of three, has one";

/* ---------------------------------------------------------------- looking for skills */

function skillsAll(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, under: string, depth: number): void => {
    if (depth > DEPTH || found.length >= SHOWN) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      const relative = under === "" ? entry.name : `${under}/${entry.name}`;
      if (skillFile(path) !== undefined) found.push(relative);
      else walk(path, relative, depth + 1);
    }
  };
  walk(folder, "", 1);
  return found.sort();
}

function candidates(
  library: Library,
  root: string,
  folders: readonly string[],
): SkillCandidateView[] {
  return folders.map((key) => {
    const dir = key === "" ? root : join(root, ...key.split("/"));
    const file = skillFile(dir);
    let about;
    try {
      about =
        file === undefined
          ? undefined
          : identityOf(readFileSync(file, "utf8"), basename(dir));
    } catch {
      about = undefined;
    }
    const name = about?.name ?? basename(dir);
    return {
      key,
      name,
      description: about?.description ?? "",
      inLibrary: library.taken(name),
    };
  });
}

function rootOf(dir: string, subPath: string | null): string {
  let root = dir;
  for (const part of (subPath ?? "").split("/"))
    if (part !== "") root = dirname(root);
  return root;
}

export async function probe(
  library: Library,
  where: string,
): Promise<SkillLibraryResults["probe"]> {
  const shown = where.trim();
  if (shown === "")
    throw new Refusal("noSkill", "write where to look for skills", {
      detail: "a folder on this computer, or a repository's address",
    });
  const path = resolve(withHome(shown, library.home()));
  const isFolder = (): boolean => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  if (isFolder()) {
    const folders = skillFile(path) === undefined ? skillsAll(path) : [""];
    if (folders.length === 0)
      throw new Refusal("noSkill", `${shown} ${NO_SKILL}`, { path: shown });
    return {
      from: { kind: "folder", path },
      candidates: candidates(library, path, folders),
    };
  }
  if (
    shown.startsWith("/") ||
    shown.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(shown)
  )
    throw new Refusal("notAFolder", `${shown} is not a folder`, {
      path: shown,
    });
  const address = library.address(shown);
  return await library.fetched(address, async (got) => {
    const folders =
      address.subPath === null
        ? skillsAll(got.dir)
        : skillFile(got.dir) === undefined
          ? []
          : [address.subPath];
    if (folders.length === 0)
      throw new Refusal("noSkill", `${shown} ${NO_SKILL}`, { path: shown });
    return {
      from: { kind: "git", url: address.url, ref: address.ref },
      candidates: candidates(
        library,
        rootOf(got.dir, address.subPath),
        folders,
      ),
    };
  });
}

function safeKey(key: string): void {
  const parts = key.split("/");
  const bad =
    key.includes("\\") ||
    key.includes("\0") ||
    (key !== "" &&
      (key.startsWith("/") ||
        parts.some((part) => part === "" || part === "." || part === "..")));
  if (bad)
    throw new Refusal("badPath", `${key} does not name a folder inside it`, {
      key,
    });
}

function fromOf(value: unknown, home: string): SkillFrom {
  if (typeof value !== "object" || value === null)
    throw new TypeError("skills.install: from is a folder or a repository");
  const one = value as Record<string, unknown>;
  if (one.kind === "folder" && typeof one.path === "string")
    return { kind: "folder", path: resolve(withHome(one.path, home)) };
  if (one.kind === "git" && typeof one.url === "string")
    return {
      kind: "git",
      url: one.url,
      ref: typeof one.ref === "string" ? one.ref : null,
    };
  throw new TypeError("skills.install: from is a folder or a repository");
}

/* ---------------------------------------------------------------- installing skills */

export async function install(
  library: Library,
  rawFrom: unknown,
  keys: readonly string[],
): Promise<SkillLibraryResults["install"]> {
  const from = fromOf(rawFrom, library.home());
  const asked = [...new Set(keys)];
  for (const key of asked) safeKey(key);
  if (asked.length === 0)
    throw new Refusal("noSkill", "choose at least one skill to add", {});
  const skills: SkillView[] = [];
  const failed: { key: string; why: string }[] = [];
  const take = async (
    key: string,
    dir: string,
    source: NewSkill["source"],
    commit?: string | undefined,
  ): Promise<void> => {
    try {
      const row = await library.takeIn(
        dir,
        key === "" ? basename(dir) : basename(key),
        source,
        commit,
      );
      skills.push(library.one(row.id));
    } catch (error) {
      failed.push({ key, why: said(error) });
    }
  };
  if (from.kind === "folder")
    for (const key of asked) {
      const dir = key === "" ? from.path : join(from.path, ...key.split("/"));
      await take(key, dir, { kind: "folder", path: dir });
    }
  else {
    const address = library.address(
      from.url,
      from.ref === null ? {} : { ref: from.ref },
    );
    await library.fetched(address, async (got) => {
      const root = rootOf(got.dir, address.subPath);
      for (const key of asked) {
        const dir = key === "" ? root : join(root, ...key.split("/"));
        await take(
          key,
          dir,
          {
            kind: "git",
            url: address.url,
            ref: address.ref,
            subPath: key === "" ? null : key,
          },
          got.commit,
        );
      }
    });
  }
  if (skills.length > 0) library.changed();
  return { skills, failed };
}

/* ---------------------------------------------------------------- a skill's other files */

function folderForRead(library: Library, id: string): string {
  return library.readableFolderOf(id);
}

/** The files of a skill's folder, by their paths from it. A link is not listed: it is not the skill's own. */
export async function files(
  library: Library,
  id: string,
): Promise<SkillFileView[]> {
  const folder = folderForRead(library, id);
  const out: SkillFileView[] = [];
  const walk = async (dir: string, under: string): Promise<void> => {
    if (out.length >= FILES_SHOWN) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort(
      (a, b) =>
        Number(a.isDirectory()) - Number(b.isDirectory()) ||
        a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (out.length >= FILES_SHOWN) return;
      const path = join(dir, entry.name);
      const relative = under === "" ? entry.name : `${under}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(path, relative);
      else if (entry.isFile())
        out.push({ path: relative, size: (await stat(path)).size });
    }
  };
  await walk(folder, "");
  return out;
}

/** A text file of a skill's folder, by its path from it: never through a link, never out of it. */
export async function readFileOf(
  library: Library,
  id: string,
  path: string,
): Promise<SkillLibraryResults["readFile"]> {
  const folder = folderForRead(library, id);
  const relative = path.replace(/\\/g, "/");
  safeKey(relative);
  if (relative === "")
    throw new Refusal("badPath", "write which file of the skill", { path });
  const file = resolve(folder, ...relative.split("/"));
  if (!file.startsWith(`${folder}${sep}`))
    throw new Refusal("badPath", `${path} is not inside the skill's folder`, {
      path,
    });
  const entry = await lstat(file).catch(() => undefined);
  if (entry === undefined || entry.isSymbolicLink() || !entry.isFile())
    throw new Refusal("notAFile", `${path} is not a file of the skill`, {
      path,
    });
  if (entry.size > FILE_MAX)
    throw new Refusal("tooLarge", `${path} is larger than a page shows`, {
      path,
    });
  const text = await readFile(file, "utf8");
  if (text.includes("\0"))
    throw new Refusal("notText", `${path} is not a text file`, { path });
  return { path: relative, text };
}

/* ---------------------------------------------------------------- every repository at once */

async function aFew<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  let at = 0;
  const lane = async (): Promise<void> => {
    while (at < items.length) {
      const item = items[at];
      at += 1;
      await work(item as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, lane),
  );
}

export async function checkUpdates(library: Library): Promise<SkillView[]> {
  const rows: SkillRow[] = library
    .rows()
    .filter((row) => row.sourceKind === "git");
  await aFew(rows, async (row) => {
    try {
      await library.look(row.id);
    } catch (error) {
      library.warn(
        `[skills] could not look at ${row.name}: ${messageOf(error)}`,
      );
    }
  });
  library.changed();
  return library.views();
}

export async function updateAll(
  library: Library,
  replaceEdited: boolean,
): Promise<SkillLibraryResults["updateAll"]> {
  const failed: { id: string; why: string }[] = [];
  const rows = library.rows().filter((row) => row.sourceKind === "git");
  await aFew(rows, async (row) => {
    try {
      let waiting = row.update;
      if (waiting === null) {
        await library.look(row.id);
        waiting = library.require(row.id).update;
      }
      if (waiting?.state === "available")
        await library.bring(row.id, replaceEdited);
    } catch (error) {
      failed.push({ id: row.id, why: said(error) });
    }
  });
  library.changed();
  return { skills: library.views(), failed };
}
