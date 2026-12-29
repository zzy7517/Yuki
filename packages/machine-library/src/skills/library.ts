import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
  SkillLibraryArgs,
  SkillLibraryResults,
  SkillUpdate,
  SkillView,
} from "@yuki/client-contracts";
import { type Args, Refusal } from "@yuki/host-core/wire";
import { skillUpdateDecision } from "@yuki/native";
import { type NewSkill, type SkillRow } from "./catalog";
import {
  requireFolder,
  copyFolder,
  type SkillsInside,
  skillsInside,
  skillFile,
  textAt,
  withHome,
} from "./files";
import { asFolderName, identityOf } from "./frontmatter";
import {
  type Address,
  checkout,
  fetchEnv,
  parseAddress,
  remoteHead,
  repositoryName,
  saidByGit,
} from "./git-source";

import { SkillStorage, type SkillsDeps, salt } from "./storage";
import { SkillPlacements, isNativeSkill } from "./placements";
/** How long git has to fetch a repository, unless the host says otherwise. */
const FETCH_MS = 120_000;

/** How long git has to look at what a repository's ref is at. */
const REMOTE_MS = 30_000;

/** Where `owner/repo` is a repository of, unless the host says otherwise. */
const GITHUB = "https://github.com";

/** How long a commit is named by in the note of an update that waits. */
const SHORT = 7;

/** A repository fetched, before its skill is taken in or looked at. */
interface Fetched {
  /** Candidate keys are relative to the checkout, including when a URL names a subfolder. */
  root: string;
  /** The skill's folder in it: the repository's top, or the folder asked for. */
  dir: string;
  /** The commit it was fetched at. */
  commit: string;
}

/** Install, edit and update library originals, synchronizing their placements after each write. */
export class Library {
  readonly storage: SkillStorage;
  readonly placements: SkillPlacements;
  /** `<data dir>/skills-tmp`: where a repository is fetched to, until its skill is taken in. */
  readonly #fetches: string;
  readonly #fetchMs: number;
  readonly #remoteMs: number;
  constructor(private readonly deps: SkillsDeps) {
    this.storage = new SkillStorage(deps);
    this.placements = new SkillPlacements(deps, this.storage);
    this.#fetches = join(deps.dataDir, "skills-tmp");
    const timeouts = deps.timeouts ?? {};
    this.#fetchMs = timeouts.fetchMs ?? FETCH_MS;
    this.#remoteMs = timeouts.remoteMs ?? REMOTE_MS;
  }

  changed(): void {
    this.placements.changed();
  }

  views(): SkillView[] {
    return this.placements.views();
  }

  one(id: string): SkillView {
    return this.placements.one(id);
  }

  taken(name: string): boolean {
    return this.storage.taken(name);
  }
  nameUnusable(called: string): Refusal {
    const detail = "nothing is left of that name that a folder can be called";
    return new Refusal(
      "nameUnusable",
      `${called} cannot be the name of a skill's folder: ${detail}`,
      { detail },
    );
  }

  /** A folder that is not a skill; `detail` says where the skills inside it are. */
  noSkill(path: string, inside: SkillsInside): Refusal {
    const detail =
      inside.folders.length === 0
        ? "no folder in it, to a depth of three, has a SKILL.md"
        : `the folders in it that have a SKILL.md are ${inside.folders.join(", ")}${
            inside.more ? ", and more" : ""
          }`;
    return this.noSkillAt(path, detail);
  }

  noSkillAt(path: string, detail: string): Refusal {
    return new Refusal("noSkill", `${path} has no SKILL.md: ${detail}`, {
      path,
      detail,
    });
  }

  /** Git did not answer as asked. Its own words are the message, and the detail the page shows under its sentence. */
  gitFailed(error: unknown): Refusal {
    const detail = saidByGit(error);
    return new Refusal("gitFailed", `git did not fetch it: ${detail}`, {
      detail,
    });
  }

  /** A skill that came from git: one that did not is refused as that. */
  git(id: string): SkillRow {
    const row = this.storage.catalog.require(id);
    if (row.sourceKind !== "git") {
      throw new Refusal("notGit", `${row.name} did not come from git`, { id });
    }
    return row;
  }

  addressOf(row: SkillRow): Address {
    return { url: row.source, ref: row.ref, subPath: row.subPath };
  }

  /**
   * Fetch a repository at its ref, under the data directory, and give what was asked for in it
   * to `use`. The folder always goes. What git says of a failure is a refusal with its words.
   */
  async fetched<T>(
    address: Address,
    use: (got: Fetched) => Promise<T> | T,
  ): Promise<T> {
    await mkdir(this.#fetches, { recursive: true });
    const root = join(this.#fetches, salt());
    await mkdir(root);
    try {
      let commit: string | undefined = undefined;
      try {
        commit = await checkout(
          this.storage.run,
          fetchEnv(this.deps.env),
          address,
          root,
          this.#fetchMs,
        );
      } catch (error) {
        throw this.gitFailed(error);
      }
      const dir =
        address.subPath === null
          ? root
          : join(root, ...address.subPath.split("/"));
      return await use({ root, dir, commit });
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * The head a repository's ref is at; undefined when the repository has no such ref any more.
   * A refusal with git's words when it could not be looked at.
   */
  async headOf(address: Address): Promise<string | undefined> {
    try {
      return await remoteHead(
        this.storage.run,
        fetchEnv(this.deps.env),
        address.url,
        address.ref,
        this.#remoteMs,
      );
    } catch (error) {
      throw this.gitFailed(error);
    }
  }

  /** The sentence for a ref the repository no longer has: what a look notes, and what an update is refused with. */
  noRef(address: Address): Refusal {
    const detail = `the repository has no ${address.ref ?? "head"} any more`;
    return new Refusal("gitFailed", detail, { detail });
  }

  gitRows(): SkillRow[] {
    return this.storage.catalog
      .list()
      .filter((row) => row.sourceKind === "git");
  }

  /** Where a repository is fetched from, as what was typed says it. */
  address(
    raw: string,
    given: { ref?: string | undefined; subPath?: string | undefined } = {},
  ): Address {
    return parseAddress(raw, this.deps.githubBase ?? GITHUB, given);
  }

  /**
   * Shared take-in core for every folder/git/adopt import path: parse SKILL.md identity, refuse a
   * taken name before copying, stage the directory, re-check the name before inserting the catalog
   * row (closing the concurrent race window), and land the staged folder.
   */
  async #importStaged(input: {
    dir: string;
    file: string;
    called: string;
    source: NewSkill["source"];
    commit?: string | undefined;
  }): Promise<SkillRow> {
    const about = identityOf(await readFile(input.file, "utf8"), input.called);
    if (about === undefined) {
      throw this.nameUnusable(`the folder ${input.called}`);
    }
    this.storage.catalog.refuseTaken(about.name);
    const { staging, hash } = await this.storage.staged(input.dir);
    try {
      const row = await this.storage.change(() => {
        this.storage.catalog.refuseTaken(about.name);
        return this.storage.catalog.insert({
          about,
          hash,
          source: input.source,
          ...(input.commit === undefined ? {} : { commit: input.commit }),
        });
      });
      await this.storage.landed(staging, row.id);
      return row;
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Take a folder's files in as a new skill: staged beside the skills, a row, and landed. Its
   * name is refused before anything is copied, and once more before the row is written, as
   * another call may have taken it meanwhile.
   */
  async takeIn(
    dir: string,
    called: string,
    source: NewSkill["source"],
    commit?: string,
  ): Promise<SkillRow> {
    const file = skillFile(dir);
    if (file === undefined) {
      throw this.noSkillAt(dir, "its folder has no SKILL.md");
    }
    const row = await this.#importStaged({ dir, file, called, source, commit });
    return row;
  }

  /**
   * Make a new skill of the library's own: a folder with a `SKILL.md` that says its name and
   * what it is for, and nothing else yet. Its name is a folder's name, and one no skill has.
   */
  async create(called: string, description: string): Promise<SkillRow> {
    const asked = called.trim();
    const name = asFolderName(asked);
    if (asked === "" || name !== asked || name === "." || name === "..") {
      throw this.nameUnusable(JSON.stringify(asked));
    }
    this.storage.catalog.refuseTaken(name);
    const text = [
      "---",
      `name: ${name}`,
      `description: ${JSON.stringify(description.trim())}`,
      "---",
      "",
      `# ${name}`,
      "",
      "Write here what the skill does, step by step.",
      "",
    ].join("\n");
    const about = identityOf(text, name);
    if (about === undefined) {
      throw this.nameUnusable(`the name ${asked}`);
    }
    await mkdir(this.storage.dir, { recursive: true });
    const staging = join(this.storage.dir, `.incoming-${salt()}`);
    try {
      await mkdir(staging);
      await writeFile(join(staging, "SKILL.md"), text);
      const hash = this.storage.hashes.of(staging);
      if (hash === undefined) {
        throw new Error("the new skill's folder could not be read");
      }
      // Re-check after async disk staging so concurrent `create` calls cannot slip past the first check.
      const row = await this.storage.change(() => {
        this.storage.catalog.refuseTaken(about.name);
        return this.storage.catalog.insert({
          about,
          hash,
          // Made here: there is no folder it came from.
          source: { kind: "folder", path: "" },
        });
      });
      await this.storage.landed(staging, row.id);
      return row;
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /* ---------------------------------------------------------------- the calls */

  async add(
    args: Args<SkillLibraryArgs["add"]>,
  ): Promise<SkillLibraryResults["add"]> {
    const source = args.string("source");
    if (source !== "folder" && source !== "git") {
      throw new TypeError("skills.add: source is folder or git");
    }
    const row =
      source === "folder"
        ? await this.addFolder(args.string("path"))
        : await this.addGit(
            args.string("url"),
            args.optionalString("ref"),
            args.optionalString("subPath"),
          );
    this.changed();
    return { skill: this.one(row.id) };
  }

  /**
   * A skill from a folder of the user's: copied into the library whole, and the original left
   * alone and never read again. The name is refused before anything is copied, and once more
   * between the copying and the row, as another call may have taken it meanwhile.
   */
  async addFolder(given: string): Promise<SkillRow> {
    const shown = given.trim();
    const path = resolve(withHome(shown, this.deps.home));
    await requireFolder(path, shown);
    const file = skillFile(path);
    if (file === undefined) {
      throw this.noSkill(shown, skillsInside(path));
    }
    return this.#importStaged({
      dir: path,
      file,
      called: basename(path),
      source: { kind: "folder", path },
    });
  }

  /** A skill from a git address: read first (`git-source.ts`), then fetched, then taken in as a folder's is. */
  async addGit(
    raw: string,
    ref: string | undefined,
    subPath: string | undefined,
  ): Promise<SkillRow> {
    const address = this.address(raw, { ref, subPath });
    // What a refusal names: the address as it was typed, with the folder when it was given apart
    // from it (a page of the repository already has it).
    const given = subPath?.trim() ?? "";
    const asked =
      given === "" || address.subPath === null
        ? raw.trim()
        : `${raw.trim()}/${address.subPath}`;
    const imported = await this.fetched(address, async (got) => {
      const file = skillFile(got.dir);
      if (file === undefined) {
        throw this.noSkill(asked, skillsInside(got.dir));
      }
      const row = await this.#importStaged({
        dir: got.dir,
        file,
        called: nameOf(address),
        source: { kind: "git", ...address },
        commit: got.commit,
      });
      return row;
    });
    return imported;
  }

  async remove(
    args: Args<SkillLibraryArgs["remove"]>,
  ): Promise<SkillLibraryResults["remove"]> {
    const id = args.string("id");
    if (isNativeSkill(id)) {
      throw new Refusal(
        "nativeOwned",
        "this skill lives in a runtime's own skills folder; Yuki does not delete original files",
        { id },
      );
    }
    const row = this.storage.catalog.require(id);
    const projects = new Set<string>();
    await this.storage.serial(id, async () => {
      const folder = this.storage.folderOf(id);
      const failures = await this.placements.takeAwayEverywhere(
        id,
        folder,
        row.name,
      );
      for (const projectId of this.storage.catalog.givenTo(id)) {
        projects.add(projectId);
      }
      if (failures.length > 0) {
        throw new Error(
          `the skill could not be taken away from everywhere: ${failures.join("; ")}`,
        );
      }
      await this.storage.change(() => {
        this.storage.catalog.remove(id);
      });
      await rm(folder, { recursive: true, force: true });
      this.storage.hashes.forget(folder);
      this.placements.forget(id);
    });
    await this.placements.excludes(projects);
    this.changed();
    return { id };
  }

  async read(
    args: Args<SkillLibraryArgs["read"]>,
  ): Promise<SkillLibraryResults["read"]> {
    const id = args.string("id");
    const folder = this.placements.readableFolderOf(id);
    const file = skillFile(folder) ?? join(folder, "SKILL.md");
    const text = await textAt(file);
    if (text === undefined) {
      if (isNativeSkill(id)) {
        throw new Refusal("missing", "SKILL.md is gone from this folder", {
          id,
        });
      }
      throw this.storage.missing(this.storage.catalog.require(id));
    }
    return { text };
  }

  /**
   * Write `SKILL.md`, and read again what the skill is called and says of itself. A name that
   * changed is refused if another skill has it, and the file is left as it was: nothing is
   * written before the name is known to be free. Under its old name nothing of the skill is
   * wanted any more, so that is taken away; the skill's `hash` stays, so it reads as edited.
   */
  async save(
    args: Args<SkillLibraryArgs["save"]>,
  ): Promise<SkillLibraryResults["save"]> {
    const id = args.string("id");
    // A file may be emptied, so the text is not asked for as one that is there: it is asked for
    // as a string.
    const text = args.raw("text");
    if (typeof text !== "string") {
      throw new TypeError("skills.save: text must be a string");
    }
    const skill = await this.storage.serial(id, async () => {
      const row = this.storage.catalog.require(id);
      const folder = this.storage.folderOf(id);
      if (!this.storage.here(folder)) {
        throw this.storage.missing(row);
      }
      // The skill goes by its folder's name when the file gives none it can use: which, in the
      // library, is the name it has.
      const about = identityOf(text, row.name);
      if (about === undefined) {
        throw this.nameUnusable("what the file names the skill");
      }
      if (about.name !== row.name) {
        this.storage.catalog.refuseTaken(about.name, id);
      }
      const file = join(folder, "SKILL.md");
      // A link there is not written through: what it points to is not the library's.
      const info = await lstat(file).catch(() => {});
      if (info?.isSymbolicLink() === true) {
        await unlink(file);
      }
      await writeFile(file, text);
      const after = await this.storage.change(() =>
        this.storage.catalog.about(id, about),
      );
      if (about.name !== row.name) {
        await this.placements.takeAwayEverywhere(id, folder, row.name);
        // The choices made were about folders of the old name.
        await this.storage.change(() => {
          this.storage.catalog.unkeepAll(id);
        });
      }
      this.placements.allowRetry(id);
      const outcome = await this.placements.reconcile(after, true);
      await this.placements.excludes(outcome.projects);
      return this.one(id);
    });
    this.changed();
    return { skill };
  }

  /**
   * Look at the repository of one skill: whether the skill's folder is at another commit than
   * the one it was fetched at, and whether its files are another there. Only a look: nothing of
   * the library's changes, and what was found stands on the row. Git's own failure is the row's
   * `failed`, not a refusal.
   */
  async look(id: string): Promise<void> {
    await this.storage.serial(id, async () => {
      const row = this.git(id);
      const address = this.addressOf(row);
      let update: SkillUpdate = { state: "current", note: null };
      try {
        const head = await this.headOf(address);
        if (head === undefined) {
          update = { state: "gone", note: this.noRef(address).message };
        } else if (head !== row.commit) {
          update = await this.fetched(
            address,
            async (got): Promise<SkillUpdate> => {
              const hasSkillFile = skillFile(got.dir) !== undefined;
              const hash = hasSkillFile
                ? this.storage.hashes.of(got.dir)
                : undefined;
              if (hasSkillFile) {
                this.storage.hashes.forget(got.dir);
              }
              const decision = skillUpdateDecision({
                mode: "look",
                hasSkillFile,
                hashMatches: hash === row.hash,
              });
              if (decision === "gone") {
                return { state: "gone" as const, note: null };
              }
              if (decision === "current_advance_commit") {
                await this.storage.change(() => {
                  this.storage.catalog.atCommit(id, got.commit);
                });
                return { state: "current" as const, note: null };
              }
              return {
                state: "available" as const,
                note: got.commit.slice(0, SHORT),
              };
            },
          );
        }
      } catch (error) {
        if (!(error instanceof Refusal) || error.problem.code !== "gitFailed") {
          throw error;
        }
        update = {
          state: "failed",
          note: `${error.problem.params?.detail ?? error.message}`,
        };
      }
      await this.storage.change(() =>
        this.storage.catalog.setUpdate(id, update),
      );
    });
  }

  async checkUpdate(
    args: Args<SkillLibraryArgs["checkUpdate"]>,
  ): Promise<SkillLibraryResults["checkUpdate"]> {
    const id = args.string("id");
    await this.look(id);
    this.changed();
    return { skill: this.one(id) };
  }

  /**
   * Bring in what the repository has now. The library's folder is staged beside the skills from
   * a fresh fetch, the old one is moved out, and the new one renamed into its place; if that
   * last step fails the old one is put back. What was changed in the library goes to the backups
   * before the old folder is let go of; what was as it was fetched is not kept, as git has it.
   */
  async bring(id: string, replaceEdited: boolean): Promise<SkillView> {
    const skill = await this.storage.serial(id, async () => {
      const row = this.git(id);
      const folder = this.storage.folderOf(id);
      const missing = !this.storage.here(folder);
      const edited = !missing && this.storage.hashes.of(folder) !== row.hash;
      const preEditDecision = skillUpdateDecision({
        mode: "bring",
        isGit: row.sourceKind === "git",
        edited,
        replaceEdited,
        hasHead: true,
        headMatchesCommit: false,
      });
      if (preEditDecision === "refuse_edited") {
        throw new Refusal(
          "edited",
          `${row.name} was changed in the library since it was fetched; ask again with replaceEdited to keep what was changed in the backups and update`,
          { id },
        );
      }
      const address = this.addressOf(row);
      const head = await this.headOf(address);
      const bringDecision = skillUpdateDecision({
        mode: "bring",
        isGit: true,
        edited,
        replaceEdited,
        hasHead: head !== undefined,
        headMatchesCommit: head === row.commit,
      });
      if (bringDecision === "refuse_no_ref") {
        throw this.noRef(address);
      }
      this.placements.allowRetry(id);
      // Whether the library's folder was replaced: a copy is written again only then.
      let replaced = false;
      let after = row;
      if (bringDecision === "current_noop") {
        // The repository is where the skill is: nothing to bring in.
        await this.storage.change(() =>
          this.storage.catalog.setUpdate(id, { state: "current", note: null }),
        );
        after = this.storage.catalog.require(id);
      } else {
        after = await this.fetched(address, async (got) => {
          replaced = true;
          const file = skillFile(got.dir);
          if (file === undefined) {
            throw this.noSkillAt(
              `${address.url}${address.subPath === null ? "" : `/${address.subPath}`}`,
              `the repository has no folder with a SKILL.md there, at ${address.ref ?? "its head"}`,
            );
          }
          const name = nameOf(address);
          const about = identityOf(await readFile(file, "utf8"), name);
          if (about === undefined) {
            throw this.nameUnusable(`the folder ${name}`);
          }
          // Checked as a save checks it, and before anything moves.
          if (about.name !== row.name) {
            this.storage.catalog.refuseTaken(about.name, id);
          }
          await mkdir(this.storage.dir, { recursive: true });
          const incoming = join(this.storage.dir, `.incoming-${salt()}`);
          const outgoing = join(this.storage.dir, `.outgoing-${id}`);
          try {
            await copyFolder(got.dir, incoming);
            const hash = this.storage.hashes.of(incoming);
            this.storage.hashes.forget(incoming);
            if (hash === undefined) {
              throw new Error("the fetched files could not be read");
            }
            if (!missing) {
              await rename(folder, outgoing);
            }
            try {
              await rename(incoming, folder);
            } catch (error) {
              if (!missing) {
                await rename(outgoing, folder).catch(() => {});
              }
              throw error;
            }
            if (!missing) {
              await (edited
                ? this.storage.backups.move(outgoing, `library-${row.name}`)
                : rm(outgoing, { recursive: true, force: true }));
            }
            const updated = await this.storage.change(() =>
              this.storage.catalog.updated(id, about, hash, got.commit),
            );
            if (about.name !== row.name) {
              await this.placements.takeAwayEverywhere(id, folder, row.name);
              await this.storage.change(() => {
                this.storage.catalog.unkeepAll(id);
              });
            }
            return updated;
          } finally {
            await rm(incoming, { recursive: true, force: true }).catch(
              () => {},
            );
          }
        });
      }
      const outcome = await this.placements.reconcile(after, replaced);
      await this.placements.excludes(outcome.projects);
      return this.one(id);
    });
    return skill;
  }

  async applyUpdate(
    args: Args<SkillLibraryArgs["applyUpdate"]>,
  ): Promise<SkillLibraryResults["applyUpdate"]> {
    const id = args.string("id");
    const skill = await this.bring(
      id,
      args.optionalBoolean("replaceEdited") === true,
    );
    this.changed();
    return { skill };
  }

  async addToProject(
    args: Args<SkillLibraryArgs["addToProject"]>,
  ): Promise<SkillLibraryResults["addToProject"]> {
    const projectId = args.string("projectId");
    const id = args.string("id");
    const skill = await this.storage.serial(id, async () => {
      const row = this.storage.catalog.require(id);
      const project = this.deps.projects?.get(projectId);
      if (project === undefined) {
        throw new Refusal("unknown_project", `no project is ${projectId}`, {
          projectId,
        });
      }
      const onThisMachine =
        project.mode === "git"
          ? this.placements.localDirectoriesOf(project).length > 0
          : project.machineId === this.deps.primary;
      if (!onThisMachine) {
        throw new Refusal(
          "remoteProject",
          `${project.primary?.path ?? project.name} is on another machine, where its skills are given`,
          { projectId },
        );
      }
      await this.storage.change(() => {
        this.storage.catalog.give(projectId, id);
      });
      this.placements.allowRetry(id);
      const outcome = await this.placements.reconcile(row, false);
      await this.placements.excludes([...outcome.projects, projectId]);
      return this.one(id);
    });
    this.changed();
    return { skill };
  }

  async removeFromProject(
    args: Args<SkillLibraryArgs["removeFromProject"]>,
  ): Promise<SkillLibraryResults["removeFromProject"]> {
    const projectId = args.string("projectId");
    const id = args.string("id");
    const skill = await this.storage.serial(id, async () => {
      const row = this.storage.catalog.require(id);
      const failures = await this.placements.withdrawProjectSkill(
        projectId,
        id,
        row.name,
      );
      this.placements.allowRetry(id);
      await this.placements.excludes([projectId]);
      if (failures.length > 0) {
        throw new Error(
          `the skill could not be taken away from the project: ${failures.join("; ")}`,
        );
      }
      return this.one(id);
    });
    this.changed();
    return { skill };
  }
}

/** The folder a skill is in a repository: the one asked for, or the repository's own name. */
function nameOf(address: Address): string {
  if (address.subPath === null) {
    return repositoryName(address.url);
  }
  return address.subPath.split("/").pop() ?? repositoryName(address.url);
}
