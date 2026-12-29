import { writeCatalog } from "../catalog-store";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { symlink, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { skillGit, type SkillsDeps } from "./deps";
import { Backups } from "./backups";
import { Catalog, type SkillRow } from "./catalog";
import { copyFolder, FolderHashes } from "./files";

export type { SkillsDeps } from "./deps";

/** A name no skill has, for what is written beside the skills before it is one. */
export const salt = (): string => randomBytes(8).toString("hex");

/** What is written beside the skills while a folder is taken in or moved out. */
const STAGING = /^\.(incoming|outgoing)-([0-9a-f]+(-[0-9a-f]+)*)$/u;

/** Persistent catalog and on-disk skill folders share a queue for every mutation. */
export class SkillStorage {
  readonly catalog: Catalog;
  readonly backups: Backups;
  readonly hashes = new FolderHashes();
  /** `<data dir>/skills`: a skill's own folder is its id in it. */
  readonly dir: string;
  readonly run: ReturnType<typeof skillGit>;
  readonly symlink: NonNullable<SkillsDeps["symlink"]>;
  /** The end of what is queued, by key: a skill's id, or a project's exclude file. */
  readonly #tails = new Map<string, Promise<void>>();

  constructor(private readonly deps: SkillsDeps) {
    const now = deps.now ?? Date.now;
    this.catalog = new Catalog(deps.store, now);
    this.backups = new Backups(
      join(deps.dataDir, "skill-backups"),
      now,
      deps.warn,
    );
    this.dir = join(deps.dataDir, "skills");
    this.run = skillGit(deps);
    this.symlink = deps.symlink ?? symlink;
  }

  async change<T>(work: () => T): Promise<T> {
    const result = await writeCatalog(this.deps.store, work);
    return result;
  }

  /* ---------------------------------------------------------------- where things are */

  /** The library's folder of a skill. */
  folderOf(id: string): string {
    return join(this.dir, id);
  }

  /** Whether a folder is there, as the library's folder of a skill has to be. */
  here(folder: string): boolean {
    try {
      return statSync(folder).isDirectory();
    } catch {
      return false;
    }
  }

  /** Where a copy goes when it is taken away, or written again: the backups, named for where it was. */
  toBackups(label: string): (copy: string) => Promise<void> {
    return async (copy) => {
      await this.backups.move(copy, label);
    };
  }

  /**
   * Run `work` when everything asked for before it under the same key is done, whatever came of
   * those. What `work` throws is its caller's.
   */
  async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.#tails.get(key) ?? Promise.resolve();
    const slot = Promise.withResolvers<void>();
    this.#tails.set(key, slot.promise);
    try {
      await prior;
      return await work();
    } finally {
      slot.resolve();
      if (this.#tails.get(key) === slot.promise) {
        this.#tails.delete(key);
      }
    }
  }

  missing(row: SkillRow): Refusal {
    return new Refusal(
      "missing",
      `the folder of ${row.name} is gone from the library`,
      { id: row.id },
    );
  }

  /* ---------------------------------------------------------------- taking a folder in */

  /**
   * Copy a folder's files in beside the skills, under a name no skill has, and hash them. What
   * is copied is the skill's own files (`files.ts`): `.git` is left out and a link is read as
   * what it points to, so the library never holds a link it did not make. The folder becomes the
   * skill's when its row is written (`landed`).
   */
  async staged(from: string): Promise<{ staging: string; hash: string }> {
    await mkdir(this.dir, { recursive: true });
    const staging = join(this.dir, `.incoming-${salt()}`);
    try {
      await copyFolder(from, staging);
      const hash = this.hashes.of(staging);
      if (hash === undefined) {
        throw new Error(`${from} could not be read`);
      }
      return { staging, hash };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /** The folder written beside the skills becomes the skill's; a row that cannot get its folder is taken back. */
  async landed(staging: string, id: string): Promise<void> {
    this.hashes.forget(staging);
    try {
      await rename(staging, this.folderOf(id));
    } catch (error) {
      await this.change(() => {
        this.catalog.remove(id);
      });
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Take away what a call that did not finish left beside the skills, and put back what it
   * moved out. Runs before anything can be called, so nothing else is writing there.
   */
  async sweep(): Promise<void> {
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      // There is no library yet.
      return;
    }
    for (const name of names) {
      const match = STAGING.exec(name);
      if (match === null) {
        continue;
      }
      const path = join(this.dir, name);
      try {
        if (match[1] === "incoming") {
          await rm(path, { recursive: true, force: true });
          continue;
        }
        // The folder as it was, moved out for an update: the skill's again, unless the update's
        // did land in its place, and then it is kept as an update keeps what was there.
        const id = match[2];
        if (id === undefined) {
          continue;
        }
        const folder = this.folderOf(id);
        if (this.here(folder)) {
          const row = this.catalog.get(id);
          await this.backups.move(path, `library-${row?.name ?? id}`);
        } else {
          await rename(path, folder);
        }
      } catch (error) {
        this.deps.warn(`[skills] could not tidy ${path}: ${messageOf(error)}`);
      }
    }
  }

  /** Whether a skill already goes by this name. */
  taken(name: string): boolean {
    try {
      this.catalog.refuseTaken(name);
      return false;
    } catch {
      return true;
    }
  }
}
