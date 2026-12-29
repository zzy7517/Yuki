import { readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type {
  SkillCandidateView,
  SkillFileView,
  SkillFrom,
  SkillLibraryResults,
  SkillView,
} from "@yuki/client-contracts";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { skillPreviewEntryCheck, skillPreviewPathCheck } from "@yuki/native";
import type { NewSkill, SkillRow } from "./catalog";
import { identityOf } from "./frontmatter";
import { probeFolders, skillFile, withHome } from "./files";
import type { Library } from "./library";

type RepositoryAccess = Pick<Library, "address" | "fetched">;
type ProbeLibrary = RepositoryAccess & Pick<Library, "taken">;
type InstallLibrary = RepositoryAccess &
  Pick<Library, "takeIn" | "one" | "changed">;
type UpdateRow = Pick<SkillRow, "id" | "name" | "update">;
interface UpdateLibrary extends Pick<Library, "look" | "changed" | "views"> {
  gitRows(): readonly UpdateRow[];
}

const MAX_LISTED_FILES = 500;
const MAX_TEXT_BYTES = 256 * 1024;
const UPDATE_CONCURRENCY = 3;

const NO_SKILL =
  "has no SKILL.md, and no folder in it, to a depth of three, has one";

function candidates(
  library: Pick<Library, "taken">,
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

export async function probe(
  library: ProbeLibrary,
  home: string,
  where: string,
): Promise<SkillLibraryResults["probe"]> {
  const shown = where.trim();
  if (shown === "") {
    throw new Refusal("noSkill", "write where to look for skills", {
      detail: "a folder on this computer, or a repository's address",
    });
  }
  const path = resolve(withHome(shown, home));
  const isFolder = (): boolean => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  if (isFolder()) {
    const folders = skillFile(path) === undefined ? probeFolders(path) : [""];
    if (folders.length === 0) {
      throw new Refusal("noSkill", `${shown} ${NO_SKILL}`, { path: shown });
    }
    return {
      from: { kind: "folder", path },
      candidates: candidates(library, path, folders),
    };
  }
  if (
    shown.startsWith("/") ||
    shown.startsWith("~") ||
    /^[A-Za-z]:[\\/]/u.test(shown)
  ) {
    throw new Refusal("notAFolder", `${shown} is not a folder`, {
      path: shown,
    });
  }
  const address = library.address(shown);
  const result = await library.fetched(
    address,
    (got): SkillLibraryResults["probe"] => {
      const folders: string[] = [];
      if (address.subPath === null) {
        folders.push(...probeFolders(got.dir));
      } else if (skillFile(got.dir) !== undefined) {
        folders.push(address.subPath);
      }
      if (folders.length === 0) {
        throw new Refusal("noSkill", `${shown} ${NO_SKILL}`, { path: shown });
      }
      return {
        from: { kind: "git", url: address.url, ref: address.ref },
        candidates: candidates(library, got.root, folders),
      };
    },
  );
  return result;
}

function safeKey(key: string): void {
  if (skillPreviewPathCheck(key, true) !== "ok") {
    throw new Refusal("badPath", `${key} does not name a folder inside it`, {
      key,
    });
  }
}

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

export async function install(
  library: InstallLibrary,
  home: string,
  rawFrom: unknown,
  keys: readonly string[],
): Promise<SkillLibraryResults["install"]> {
  const from = fromOf(rawFrom, home);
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
      failed.push({ key, why: messageOf(error) });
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
      for (const key of asked) {
        const dir = key === "" ? got.root : join(got.root, ...key.split("/"));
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

/** List ordinary files, including generated files, without following symlinks. */
export async function files(folder: string): Promise<SkillFileView[]> {
  const out: SkillFileView[] = [];
  const walk = async (dir: string, under: string): Promise<void> => {
    if (out.length >= MAX_LISTED_FILES) {
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort(
      (a, b) =>
        Number(a.isDirectory()) - Number(b.isDirectory()) ||
        a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (out.length >= MAX_LISTED_FILES) {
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
  folder: string,
  path: string,
): Promise<SkillLibraryResults["readFile"]> {
  const relative = path.replaceAll("\\", "/");
  const pathStatus = skillPreviewPathCheck(relative, false);
  if (pathStatus === "empty") {
    throw new Refusal("badPath", "write which file of the skill", { path });
  }
  if (pathStatus !== "ok") {
    throw new Refusal(
      "badPath",
      `${relative} does not name a folder inside it`,
      {
        key: relative,
      },
    );
  }
  const parts = relative.split("/");
  const file = resolve(folder, ...parts);
  if (!file.startsWith(`${folder}${sep}`)) {
    throw new Refusal("badPath", `${path} is not inside the skill's folder`, {
      path,
    });
  }
  // lstat(file) alone follows directory links (postmortem 086). Check every component
  // below the chosen root via Blood (`yuki_skill_preview_entry_check`).
  let directory = folder;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    const parent = await lstat(directory).catch(() => {});
    const dirCheck = skillPreviewEntryCheck({
      isLeaf: false,
      exists: parent !== undefined,
      isSymlink: parent?.isSymbolicLink() === true,
      isDirectory: parent?.isDirectory() === true,
      isFile: false,
    });
    if (dirCheck !== "ok") {
      throw new Refusal("notAFile", `${path} is not a file of the skill`, {
        path,
      });
    }
  }
  const entry = await lstat(file).catch(() => undefined);
  const preReadCheck = skillPreviewEntryCheck({
    isLeaf: true,
    exists: entry !== undefined,
    isSymlink: entry?.isSymbolicLink() === true,
    isDirectory: entry?.isDirectory() === true,
    isFile: entry?.isFile() === true,
    sizeBytes: entry?.size ?? 0,
    maxBytes: MAX_TEXT_BYTES,
    hasNul: false,
  });
  if (preReadCheck === "not_a_file") {
    throw new Refusal("notAFile", `${path} is not a file of the skill`, {
      path,
    });
  }
  if (preReadCheck === "too_large") {
    throw new Refusal("tooLarge", `${path} is larger than a page shows`, {
      path,
    });
  }
  const text = await readFile(file, "utf8");
  const textCheck = skillPreviewEntryCheck({
    isLeaf: true,
    exists: true,
    isSymlink: false,
    isDirectory: false,
    isFile: true,
    sizeBytes: entry?.size ?? 0,
    maxBytes: MAX_TEXT_BYTES,
    hasNul: text.includes("\0"),
  });
  if (textCheck === "not_text") {
    throw new Refusal("notText", `${path} is not a text file`, { path });
  }
  return { path: relative, text };
}

/** Workers share an iterator so each skill is processed once. */
async function forGitSkills(
  rows: readonly UpdateRow[],
  work: (row: UpdateRow) => Promise<void>,
): Promise<void> {
  const pending = rows.values();
  const worker = async (): Promise<void> => {
    for (const row of pending) {
      await work(row);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(UPDATE_CONCURRENCY, rows.length) }, worker),
  );
}

export async function checkUpdates(
  library: UpdateLibrary,
  warn: (message: string) => void,
): Promise<SkillView[]> {
  await forGitSkills(library.gitRows(), async (row) => {
    try {
      await library.look(row.id);
    } catch (error) {
      warn(`[skills] could not look at ${row.name}: ${messageOf(error)}`);
    }
  });
  library.changed();
  return library.views();
}

export async function updateAll(
  library: UpdateLibrary & Pick<Library, "git" | "bring">,
  replaceEdited: boolean,
): Promise<SkillLibraryResults["updateAll"]> {
  const failed: { id: string; why: string }[] = [];
  await forGitSkills(library.gitRows(), async (row) => {
    try {
      let waiting = row.update;
      if (waiting === null) {
        await library.look(row.id);
        waiting = library.git(row.id).update;
      }
      if (waiting?.state === "available") {
        await library.bring(row.id, replaceEdited);
      }
    } catch (error) {
      failed.push({ id: row.id, why: messageOf(error) });
    }
  });
  library.changed();
  return { skills: library.views(), failed };
}
