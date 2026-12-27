import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRecord, ProjectRecord } from "../targets";
import { runGit } from "@yuki/host-core/git";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { messageOf, type Store } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { Backups } from "./backups";
import { Catalog, type SkillRow } from "./catalog";
import { copyFolder, FolderHashes } from "./files";
import { type RunGit } from "./git-source";
import { type Env, type Symlink } from "./place";

/** A name no skill has, for what is written beside the skills before it is one. */
export const salt = (): string => randomBytes(8).toString("hex");

/** What is written beside the skills while a folder is taken in or moved out. */
const STAGING = /^\.(incoming|outgoing)-([0-9a-f]+(-[0-9a-f]+)*)$/u;

export interface SkillsDeps {
  store: Store;
  wire: Wire;
  /** The host's data directory: the library in `skills/`, the backups in `skill-backups/`, fetches in `skills-tmp/`. */
  dataDir: string;
  warn: (message: string) => void;
  /** The agents, as the library asks of them: which there are, and of what runtime, on which machine. */
  agents?: {
    list(): readonly AgentRecord[];
    get(id: string): AgentRecord | undefined;
  };
  projects?: {
    list(): readonly ProjectRecord[];
    get(id: string): ProjectRecord | undefined;
  };
  /** The primary machine's id. The library is on it, and nothing is placed anywhere else. */
  primary: string;
  /** The user's home, as the runtimes' skills folders are under it. */
  home: string;
  /** The environment the runtimes read their folders from, read each time one is asked for. */
  env: Env;
  now?: (() => number) | undefined;
  /** The git program; the machine's unless a test brings its own. */
  git?: string | undefined;
  /** How git is asked; the host's own way (`git.ts`) unless a test scripts it. */
  runGit?: RunGit | undefined;
  /** Whether a link can be made; `fs.symlink`'s shape, for a test to refuse one. */
  symlink?: Symlink | undefined;
  /** The GitHub base that `owner/repo` is an address of. */
  githubBase?: string | undefined;
  /** How skills.sh is asked; the machine's way unless a test brings its own. */
  fetch?: typeof fetch | undefined;
  /** Where skills.sh is; the real one unless a test says. */
  marketBase?: string | undefined;
  /** How long git has; less in a test. */
  timeouts?:
    | { fetchMs?: number; remoteMs?: number; askMs?: number }
    | undefined;
}

/** Persistent catalog and on-disk skill folders share a queue for every mutation. */
export class SkillStorage {
  readonly catalog: Catalog;
  readonly backups: Backups;
  readonly hashes = new FolderHashes();
  /** `<data dir>/skills`: a skill's own folder is its id in it. */
  readonly dir: string;
  readonly run: RunGit;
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
    const git = deps.git ?? "git";
    this.run =
      deps.runGit ??
      ((args, cwd, env, limitMs): Promise<string> =>
        runGit(git, [...args], cwd, limitMs, env));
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
  serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.#tails.get(key) ?? Promise.resolve();
    const next = prior.then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) {
        this.#tails.delete(key);
      }
    });
    return next;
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
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /** The folder written beside the skills becomes the skill's; a row that cannot get its folder is taken back. */
  async landed(staging: string, id: string): Promise<void> {
    this.hashes.forget(staging);
    try {
      await rename(staging, this.folderOf(id));
    } catch (error) {
      this.catalog.remove(id);
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /**
   * Take away what a call that did not finish left beside the skills, and put back what it
   * moved out. Runs before anything can be called, so nothing else is writing there.
   */
  async sweep(): Promise<void> {
    let names: string[];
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
