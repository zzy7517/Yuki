/*
 * The library's other calls.
 *
 * Finding skills: in a folder of this computer's or in a repository (`probe`), and installing
 * those of them that are chosen (`install`); in the skills folders the runtimes read of their
 * own (`found`). Reading the other files of a skill's folder (`files`, `readFile`), and looking
 * at every repository at once (`checkUpdates`, `updateAll`).
 *
 * What they build on is the library's own (`index.ts`): its staging and landing, its rows, its
 * reconcile, and its way of taking over a skill the agents already have (`adopt`).
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type {
  SkillCandidateView,
  SkillFileView,
  SkillFoundView,
  SkillFrom,
  SkillLibraryResults,
  SkillView,
} from "@eta/client-contracts";
import { messageOf } from "../store";
import { Refusal } from "../wire";
import type { NewSkill, SkillRow } from "./catalog";
import { identityOf } from "./frontmatter";
import { skillFile, withHome } from "./files";
import { MARKER } from "./place";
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

/** The system's words for a failure. */
const said = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const NO_SKILL =
  "has no SKILL.md, and no folder in it, to a depth of three, has one";

/* ---------------------------------------------------------------- looking for skills */

/** The folders inside one, to a depth, that are skills: their paths from it. */
function skillsAll(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, under: string, depth: number): void => {
    if (depth > DEPTH || found.length >= SHOWN) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      // Not anybody's to read as a skill: what is hidden, and what a package manager keeps.
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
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
  return found.sort();
}

/** What each folder says of itself. `folders` are paths from `root`. */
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

/** The repository's top, from the folder a fetch gives (the top itself, or the folder asked for in it). */
function rootOf(dir: string, subPath: string | null): string {
  let root = dir;
  for (const part of (subPath ?? "").split("/")) {
    if (part !== "") root = dirname(root);
  }
  return root;
}

/**
 * The skills in what was pointed at: a folder of this computer's, or a repository. Where the
 * thing itself is a skill there is one; otherwise every folder inside it, to a depth, that has
 * a `SKILL.md`. A repository is fetched for the look, and fetched again when one is installed.
 */
export async function probe(
  library: Library,
  where: string,
): Promise<SkillLibraryResults["probe"]> {
  const shown = where.trim();
  if (shown === "") {
    throw new Refusal("noSkill", "write where to look for skills", {
      detail: "a folder on this computer, or a repository's address",
    });
  }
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
    if (folders.length === 0) {
      throw new Refusal("noSkill", `${shown} ${NO_SKILL}`, { path: shown });
    }
    return {
      from: { kind: "folder", path },
      candidates: candidates(library, path, folders),
    };
  }
  // What looks like a place on this computer and is not one is said so, before git is asked.
  if (
    shown.startsWith("/") ||
    shown.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(shown)
  ) {
    throw new Refusal("notAFolder", `${shown} is not a folder`, {
      path: shown,
    });
  }
  const address = library.address(shown);
  return await library.fetched(address, async (got) => {
    // The repository's own skills, or only the folder a page of it named.
    const folders =
      address.subPath === null
        ? skillsAll(got.dir)
        : skillFile(got.dir) === undefined
          ? []
          : [address.subPath];
    if (folders.length === 0) {
      throw new Refusal("noSkill", `${shown} ${NO_SKILL}`, { path: shown });
    }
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

/** Whether a key names the top of what was pointed at or a folder inside it, and nothing else. */
function safeKey(key: string): void {
  const parts = key.split("/");
  const bad =
    key.includes("\\") ||
    key.includes("\0") ||
    (key !== "" &&
      (key.startsWith("/") ||
        parts.some((part) => part === "" || part === "." || part === "..")));
  if (bad) {
    throw new Refusal("badPath", `${key} does not name a folder inside it`, {
      key,
    });
  }
}

/** Where skills were looked for, as the call sent it back. */
function fromOf(value: unknown, home: string): SkillFrom {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("skills.install: from is a folder or a repository");
  }
  const one = value as Record<string, unknown>;
  if (one.kind === "folder" && typeof one.path === "string") {
    return { kind: "folder", path: resolve(withHome(one.path, home)) };
  }
  if (one.kind === "git" && typeof one.url === "string") {
    return {
      kind: "git",
      url: one.url,
      ref: typeof one.ref === "string" ? one.ref : null,
    };
  }
  throw new TypeError("skills.install: from is a folder or a repository");
}

/* ---------------------------------------------------------------- bringing skills in */

/**
 * Bring in skills a probe found: each is copied into the library from where it was found. One
 * whose name is taken, by the library or by another of them, is said among the failures, and
 * the others are brought in still.
 */
export async function install(
  library: Library,
  rawFrom: unknown,
  keys: readonly string[],
): Promise<SkillLibraryResults["install"]> {
  const from = fromOf(rawFrom, library.home());
  const asked = [...new Set(keys)];
  for (const key of asked) {
    safeKey(key);
  }
  if (asked.length === 0) {
    throw new Refusal("noSkill", "choose at least one skill to add", {});
  }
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
  if (from.kind === "folder") {
    for (const key of asked) {
      const dir = key === "" ? from.path : join(from.path, ...key.split("/"));
      await take(key, dir, { kind: "folder", path: dir });
    }
  } else {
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
  if (skills.length > 0) {
    library.changed();
  }
  return { skills, failed };
}

/**
 * The skills the agents already have in the skills folders they read of their own, which the
 * library does not: not this host's own placement, and no skill of the library goes by their
 * name. One that is in more than one folder (a link from one to another) is one, said to be in
 * each. `~/.agents/skills` is looked at too, as more than one runtime reads it. Each says which
 * agents already read it (`Library.readersOf`).
 */
export function found(library: Library): SkillLibraryResults["found"] {
  const places = [
    ...library.roots().map((root) => ({
      where: root.runtime,
      directory: root.directory,
    })),
    { where: "agents", directory: join(library.home(), ".agents", "skills") },
  ];
  const own = `${library.skillsDir()}${sep}`;
  const skills = new Map<string, Omit<SkillFoundView, "has">>();
  for (const place of places) {
    let entries;
    try {
      entries = readdirSync(place.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(place.directory, entry.name);
      // One that goes by a library skill's name stands in the way of it: that skill says so.
      if (library.taken(entry.name) || skillFile(path) === undefined) {
        continue;
      }
      let real: string;
      try {
        real = realpathSync(path);
      } catch {
        continue;
      }
      // This host's own: a link into the library, or a copy it made and marked.
      if (real.startsWith(own)) {
        continue;
      }
      try {
        if (statSync(join(real, MARKER)).isFile()) {
          continue;
        }
      } catch {
        // No marker: somebody's own.
      }
      const known = skills.get(real);
      if (known !== undefined) {
        known.in.push({ where: place.where, path });
        continue;
      }
      let about;
      try {
        about = identityOf(
          readFileSync(skillFile(real) ?? "", "utf8"),
          entry.name,
        );
      } catch {
        about = undefined;
      }
      skills.set(real, {
        key: real,
        name: about?.name ?? entry.name,
        description: about?.description ?? "",
        in: [{ where: place.where, path }],
      });
    }
  }
  // Said once every folder is looked at: who reads it depends on all the places it is in.
  return {
    skills: [...skills.values()].map((one) => ({
      ...one,
      has: library.readersOf(one),
    })),
  };
}

/**
 * Take a found skill into the library (`Library.adopt`), on a queue of its own. The agents that
 * already read it are ticked; `agents` names others to tick as well.
 */
export function importSkill(
  library: Library,
  key: string,
  agents?: string[],
): Promise<SkillView> {
  const real = resolve(key);
  return library.serial(`import:${real}`, async () => {
    const one = found(library).skills.find((skill) => skill.key === real);
    if (one === undefined) {
      throw new Refusal(
        "notFound",
        `${key} is not in any of the agents' skills folders now`,
        { key },
      );
    }
    return await library.adopt(one, agents);
  });
}

/* ---------------------------------------------------------------- a skill's other files */

/** The skill's folder is there to be read: a refusal says so when it is not. */
function there(
  library: Library,
  id: string,
): { row: SkillRow; folder: string } {
  const row = library.require(id);
  if (!library.here(library.folderOf(row.id))) {
    throw library.missingOf(row);
  }
  return { row, folder: library.folderOf(row.id) };
}

/** The files of a skill's folder, by their paths from it. A link is not listed: it is not the skill's own. */
export async function files(
  library: Library,
  id: string,
): Promise<SkillFileView[]> {
  const { folder } = there(library, id);
  const out: SkillFileView[] = [];
  const walk = async (dir: string, under: string): Promise<void> => {
    if (out.length >= FILES_SHOWN) {
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true });
    // A folder's own files first, then what is in its folders; each by name.
    entries.sort(
      (a, b) =>
        Number(a.isDirectory()) - Number(b.isDirectory()) ||
        a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (out.length >= FILES_SHOWN) {
        return;
      }
      const path = join(dir, entry.name);
      const relative = under === "" ? entry.name : `${under}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(path, relative);
      } else if (entry.isFile()) {
        out.push({ path: relative, size: (await stat(path)).size });
      }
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
  const { folder } = there(library, id);
  const relative = path.replace(/\\/g, "/");
  safeKey(relative);
  if (relative === "") {
    throw new Refusal("badPath", "write which file of the skill", { path });
  }
  const file = resolve(folder, ...relative.split("/"));
  if (!file.startsWith(`${folder}${sep}`)) {
    throw new Refusal("badPath", `${path} is not inside the skill's folder`, {
      path,
    });
  }
  const entry = await lstat(file).catch(() => undefined);
  if (entry === undefined || entry.isSymbolicLink() || !entry.isFile()) {
    throw new Refusal("notAFile", `${path} is not a file of the skill`, {
      path,
    });
  }
  if (entry.size > FILE_MAX) {
    throw new Refusal("tooLarge", `${path} is larger than a page shows`, {
      path,
    });
  }
  const text = await readFile(file, "utf8");
  if (text.includes("\0")) {
    throw new Refusal("notText", `${path} is not a text file`, { path });
  }
  return { path: relative, text };
}

/* ---------------------------------------------------------------- every repository at once */

/** Run `work` over a few at a time; what one throws is said and gone on with. */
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

/** Look at the repository of every skill that came from one, as `checkUpdate` looks at one. */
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

/**
 * Bring in what the repositories have now, for every skill that has an update waiting (and
 * for one that was never looked at, after looking at it). One changed in the library is refused
 * unless `replaceEdited`, and said among the failures; the others are updated still.
 */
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
      if (waiting?.state === "available") {
        await library.bring(row.id, replaceEdited);
      }
    } catch (error) {
      failed.push({ id: row.id, why: said(error) });
    }
  });
  library.changed();
  return { skills: library.views(), failed };
}
