/*
 * The host's library of skills.
 *
 * One list, kept in `<data dir>/skills/<id>/`: each a folder with a `SKILL.md`, ticked for
 * agents and given to projects. A ticked agent's runtime gets the skill placed, under its name,
 * in the skills folder that runtime already reads; a project gets it in the two folders inside
 * it that runtimes read. What is placed is a link to the library's folder wherever one can be
 * made, so that a change made once is what every one of them reads next (`place.ts`).
 *
 * What is where is not kept. Each view of the library looks at the disk, and after every write
 * the disk is brought to agree with the library (the reconcile, below): every placement that is
 * wanted is made, and every one of this host's own that is no longer wanted is taken away, a
 * copy to the backups. The two can disagree for a moment, when the user deleted a link or
 * swapped a folder of their own in. A view that finds nothing where something is wanted asks for
 * the skill to be reconciled again, in the background, and the page is told when it is. So
 * `error` on a placement means the host tried and could not, and what it says is the system's.
 *
 * Nothing here can keep the host from coming up: what cannot be placed is said on the view, and
 * never thrown at startup. Git, which takes as long as a network does, is asked only inside a
 * call, with a time on each question; a repository is fetched under the data directory, where
 * there is room and where the swap of a skill's folder is a rename.
 *
 * The calls on one skill are kept in line with each other (a queue by id), as each reads the
 * disk, writes it and writes the row: two interleaved would take away what the other just
 * placed. A read of the library is never held up by them: a view reads the disk as it is.
 */
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
  ProjectSkillView,
  SkillLibraryArgs,
  SkillLibraryResults,
  SkillPlacementView,
  SkillRootsView,
  SkillUpdate,
  SkillView,
} from "@yuki/client-contracts";
import { gitEnv } from "@yuki/reposcan";
import type { AgentRecord } from "../targets";
import { runGit } from "@yuki/host-core/git";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { effectiveDirectoriesOf } from "@yuki/host-core/directories";
import { type DirectoryRecord, type ProjectRecord } from "../targets";
import { messageOf, type Store } from "@yuki/host-core/store";
import { type Args, op, publish, Refusal } from "@yuki/host-core/wire";
import { Backups } from "./backups";
import { Catalog, type NewSkill, type SkillRow } from "./catalog";
import {
  copyFolder,
  FolderHashes,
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
  type RunGit,
  saidByGit,
} from "./git-source";
import {
  type Env,
  ensurePlaced,
  isOurs,
  type Placement,
  placementView,
  PROJECT_DIRS,
  projectWhere,
  said,
  sharedSkillsDir,
  skillRoots,
  standingAt,
  type Standing,
  type Symlink,
  takeAway,
  userWhere,
} from "./place";
import {
  discoverNativeSkills,
  isPresentInSharedDir,
  NATIVE_SKILL_PREFIX,
  SkillAppliedStore,
  syncNativeSkill,
  type NativeSkill,
} from "./native-sync";
import {
  checkUpdates,
  files,
  install,
  probe,
  readFileOf,
  updateAll,
} from "./more";
import { ASK_MS } from "@yuki/host-core/git";
import { SkillMarket } from "./market";
import { excludeFileOf, writeBlock } from "./project";

/** How long git has to fetch a repository, unless the host says otherwise. */
const FETCH_MS = 120_000;

/** How long git has to look at what a repository's ref is at. */
const REMOTE_MS = 30_000;

/** Where `owner/repo` is a repository of, unless the host says otherwise. */
const GITHUB = "https://github.com";

/** What a view says of every placement wanted of a skill whose folder is gone from the library. */
const GONE = "the library's folder of the skill is gone";

/** How long a commit is named by in the note of an update that waits. */
const SHORT = 7;

/** A name no skill has, for what is written beside the skills before it is one. */
const salt = (): string => randomBytes(8).toString("hex");

/** What is written beside the skills while a folder is taken in or moved out. */
const STAGING = /^\.(incoming|outgoing)-([0-9a-f]+(-[0-9a-f]+)*)$/;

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

export interface SkillsService {
  /** Bring the disk to agree with the library, for every skill: once the port is up. Never throws. */
  reconcileAll(): Promise<void>;
  /**
   * An agent's runtime or machine changed, or it was deleted: what is placed for the skills it
   * is ticked for is looked at again, in the background.
   */
  agentChanged(agentId: string): void;
  /** Clean up placed skill links and git excludes for a soft-deleted project. */
  projectDeleted(project: ProjectRecord): Promise<void>;
  /** Take the target and its calls off the wire. */
  stop(): void;
}

/** A placement the library wants, and what it needs to be made. */
interface Wanted extends Placement {
  /** The project a project-scope placement is in. */
  project?: ProjectRecord | undefined;
}

/** What one reconciling of a skill left. */
interface Reconciled {
  /** The projects whose skill folders may have changed, so their git is told again. */
  projects: Set<string>;
  /** A placement is wanted and nothing is there after the try. */
  absent: boolean;
}

/** A repository fetched, before its skill is taken in or looked at. */
interface Fetched {
  /** The skill's folder in it: the repository's top, or the folder asked for. */
  dir: string;
  /** The commit it was fetched at. */
  commit: string;
}

/** What the label of a backup is: where the thing came from. */
const labelOf = (one: Placement, name: string): string =>
  one.scope === "user" ? `${one.runtime}-${name}` : `project-${name}`;

export class Library {
  readonly #catalog: Catalog;
  readonly #applied: SkillAppliedStore;
  readonly #backups: Backups;
  readonly #hashes = new FolderHashes();
  /** `<data dir>/skills`: a skill's own folder is its id in it. */
  readonly #dir: string;
  /** `<data dir>/skills-tmp`: where a repository is fetched to, until its skill is taken in. */
  readonly #fetches: string;
  readonly #run: RunGit;
  readonly #symlink: Symlink;
  readonly #fetchMs: number;
  readonly #remoteMs: number;
  readonly #askMs: number;
  /** The end of what is queued, by key: a skill's id, or a project's exclude file. */
  readonly #tails = new Map<string, Promise<void>>();
  /** The skills being reconciled in the background, because a view found a placement gone. */
  readonly #healing = new Set<string>();
  /** Those that were left with a placement still gone after that: not asked for again until something is written. */
  readonly #worn = new Set<string>();
  /** Why the last try could not place a skill at a placement, by skill and placement: what a view says where nothing stands. */
  readonly #lastWhy = new Map<string, string>();
  /** Last native sync errors by native skill id and runtime. */
  readonly #nativeErrors = new Map<string, Record<string, string>>();

  constructor(private readonly deps: SkillsDeps) {
    const now = deps.now ?? Date.now;
    this.#catalog = new Catalog(deps.store, now);
    this.#applied = new SkillAppliedStore(deps.store, now);
    this.#backups = new Backups(
      join(deps.dataDir, "skill-backups"),
      now,
      deps.warn,
    );
    this.#dir = join(deps.dataDir, "skills");
    this.#fetches = join(deps.dataDir, "skills-tmp");
    const git = deps.git ?? "git";
    this.#run =
      deps.runGit ??
      ((args, cwd, env, limitMs) => runGit(git, [...args], cwd, limitMs, env));
    this.#symlink = deps.symlink ?? symlink;
    const timeouts = deps.timeouts ?? {};
    this.#fetchMs = timeouts.fetchMs ?? FETCH_MS;
    this.#remoteMs = timeouts.remoteMs ?? REMOTE_MS;
    this.#askMs = timeouts.askMs ?? ASK_MS;
  }

  /* ---------------------------------------------------------------- where things are */

  /** The library's folder of a skill. */
  folderOf(id: string): string {
    return join(this.#dir, id);
  }

  /** Whether a folder is there, as the library's folder of a skill has to be. */
  here(folder: string): boolean {
    try {
      return statSync(folder).isDirectory();
    } catch {
      return false;
    }
  }

  /** The skills folders of the runtimes, as this host's home and environment give them now. */
  roots() {
    return skillRoots(this.deps.home, this.deps.env);
  }

  /** Local directories on this host machine for a local or Git project. */
  #localDirectoriesOf(project: ProjectRecord): DirectoryRecord[] {
    return effectiveDirectoriesOf(project, this.deps.primary);
  }

  /** The projects with local working directories on this machine: the only ones a skill is placed in. */
  projectsHere(): ProjectRecord[] {
    return (this.deps.projects?.list() ?? []).filter(
      (project) => this.#localDirectoriesOf(project).length > 0,
    );
  }

  agentsById(): Map<string, AgentRecord> {
    return new Map(
      (this.deps.agents?.list() ?? []).map(
        (agent) => [agent.id, agent] as const,
      ),
    );
  }

  /** The projects each skill is given to. */
  givenBySkill(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const { skillId, projectId } of this.#catalog.given()) {
      const projects = out.get(skillId) ?? [];
      projects.push(projectId);
      out.set(skillId, projects);
    }
    return out;
  }

  /** Say the library moved, because someone just did something. */
  changed(): void {
    this.deps.wire.pushNow("skills");
  }

  /** Where a copy goes when it is taken away, or written again: the backups, named for where it was. */
  toBackups(label: string): (copy: string) => Promise<void> {
    return async (copy) => {
      await this.#backups.move(copy, label);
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
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return next;
  }

  /* ---------------------------------------------------------------- what is wanted, and how it stands */

  /**
   * The skills folders of the runtimes that the ticked agents of a skill run on: one a runtime,
   * with those agents. An agent on another machine is placed there, not here, and this host
   * places on its own; a runtime with no skills folder is never placed.
   */
  userWanted(
    row: SkillRow,
    agents: ReadonlyMap<string, AgentRecord>,
  ): Wanted[] {
    const ticked = new Map<string, string[]>();
    for (const agentId of row.agents) {
      if (agentId.startsWith("runtime:")) {
        const runtime = agentId.slice(8);
        ticked.set(runtime, [...(ticked.get(runtime) ?? []), agentId]);
        continue;
      }
      const agent = agents.get(agentId);
      if (agent === undefined) continue;
      if ((agent.machineId ?? this.deps.primary) !== this.deps.primary)
        continue;
      const ids = ticked.get(agent.runtime) ?? [];
      ids.push(agentId);
      ticked.set(agent.runtime, ids);
    }
    const inShared = isPresentInSharedDir(this.deps.home, row.name);
    const out: Wanted[] = [];
    for (const root of this.roots()) {
      const ids = ticked.get(root.runtime);
      if (ids === undefined) continue;
      // Avoid creating duplicate symlinks for runtimes that already read `~/.agents/skills`
      // when this skill is already present there.
      if (inShared && root.readsShared) continue;
      out.push({
        where: userWhere(root.runtime),
        scope: "user",
        runtime: root.runtime,
        directory: join(root.directory, row.name),
        agents: ids,
      });
    }
    return out;
  }

  /**
   * The two folders inside each project a skill is given to. A project that is gone, or on
   * another machine, has no folder here to place in.
   */
  projectWanted(row: SkillRow, projects: readonly string[]): Wanted[] {
    const out: Wanted[] = [];
    for (const projectId of projects) {
      const project = this.deps.projects?.get(projectId);
      if (project === undefined) continue;
      const localDirs = this.#localDirectoriesOf(project);
      if (localDirs.length === 0) continue;
      // Every local directory the project works in: a skill is placed where the work is done.
      for (const directory of localDirs)
        for (const { dir, runtime } of PROJECT_DIRS)
          out.push({
            where: projectWhere(projectId, dir),
            scope: "project",
            runtime,
            directory: join(directory.path, dir, row.name),
            agents: [],
            project,
          });
    }
    return out;
  }

  /** A placement as the page sees it. */
  shown(
    one: Wanted,
    standing: Standing,
    kept: ReadonlySet<string>,
  ): SkillPlacementView {
    return placementView(one, standing, kept.has(one.where));
  }

  /**
   * How a wanted placement stands, as a view tells of it. Nothing at it is usually the user's
   * doing (a link deleted, a folder swapped for one of their own and that taken away again): the
   * skill is reconciled in the background, and the page is told when it is. Unless the last try
   * said why it could not be placed there (the project's folder is gone, a file stands where the
   * runtime's would be made): then that is what the view says, as `error`, and nothing is tried
   * again until something is written.
   */
  standingOf(id: string, folder: string, one: Wanted): Standing {
    const standing = standingAt(id, folder, one.directory);
    if (standing.state !== "absent") return standing;
    const why = this.#lastWhy.get(`${id}\u0000${one.where}`);
    if (why !== undefined) return { state: "error", detail: why };
    this.heal(id);
    return standing;
  }

  /** Forget what the last tries said of a skill's placements. */
  forgetWhy(id: string): void {
    for (const key of this.#lastWhy.keys())
      if (key.startsWith(`${id}\u0000`)) this.#lastWhy.delete(key);
  }

  /** A catalog skill as the page sees it. */
  view(
    row: SkillRow,
    agents: ReadonlyMap<string, AgentRecord>,
    projects: readonly string[],
  ): SkillView {
    const folder = this.folderOf(row.id);
    const missing = !this.here(folder);
    const kept = this.#catalog.keptOf(row.id);
    const wanted = [
      ...this.userWanted(row, agents),
      ...this.projectWanted(row, projects),
    ];
    const placements = missing
      ? wanted.map((one) =>
          this.shown(one, { state: "error", detail: GONE }, kept),
        )
      : wanted.map((one) =>
          this.shown(one, this.standingOf(row.id, folder, one), kept),
        );
    const inShared = isPresentInSharedDir(this.deps.home, row.name);
    const sharedRuntimes = inShared
      ? this.roots()
          .filter((root) => root.readsShared)
          .map((root) => root.runtime)
      : [];
    const syncedRuntimes = placements
      .filter(
        (one) =>
          one.scope === "user" &&
          one.runtime !== null &&
          (one.state === "linked" || one.state === "copied"),
      )
      .map((one) => one.runtime as string);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      source:
        row.sourceKind === "git"
          ? { kind: "git", url: row.source, ref: row.ref, subPath: row.subPath }
          : { kind: "folder", path: row.source },
      agents: [...row.agents],
      edited: !missing && this.#hashes.of(folder) !== row.hash,
      missing,
      frontmatter: row.frontmatter,
      update: row.update,
      placements,
      projects: [...projects],
      origin: "catalog",
      nativePlaces: [],
      nativeRuntimes: [],
      sharedRuntimes,
      syncedRuntimes,
    };
  }

  /** Native skills discovered in runtime folders and `~/.agents/skills`. */
  discoverNative(): NativeSkill[] {
    return discoverNativeSkills({
      home: this.deps.home,
      roots: this.roots(),
      libraryDir: this.#dir,
      catalogTaken: (name) => this.taken(name),
      applied: this.#applied.list(),
    });
  }

  /** Agent / runtime keys corresponding to a set of runtimes on the primary machine. */
  #targetKeysForRuntimes(
    runtimes: Iterable<string>,
    agents: ReadonlyMap<string, AgentRecord>,
  ): string[] {
    const rtSet = new Set(runtimes);
    const out = new Set<string>();
    for (const rt of rtSet) out.add(`runtime:${rt}`);
    for (const agent of agents.values()) {
      if (
        (agent.machineId ?? this.deps.primary) === this.deps.primary &&
        rtSet.has(agent.runtime)
      ) {
        out.add(agent.id);
      }
    }
    return [...out];
  }

  /** One native skill as the unified list sees it. */
  nativeView(
    one: NativeSkill,
    agents: ReadonlyMap<string, AgentRecord>,
  ): SkillView {
    const appliedRecs = this.#applied.forSource(one.realPath);
    const syncedRuntimes: string[] = [];
    const placements: SkillPlacementView[] = [];
    const errors = this.#nativeErrors.get(one.id) ?? {};

    for (const rec of appliedRecs) {
      const standing = standingAt(one.id, one.realPath, rec.targetPath);
      if (standing.state === "linked" || standing.state === "copied") {
        if (!syncedRuntimes.includes(rec.runtime)) {
          syncedRuntimes.push(rec.runtime);
        }
      }
      placements.push(
        placementView(
          {
            where: userWhere(rec.runtime),
            scope: "user",
            runtime: rec.runtime,
            directory: rec.targetPath,
            agents: [`runtime:${rec.runtime}`],
          },
          standing,
          false,
        ),
      );
    }
    for (const [runtime, detail] of Object.entries(errors)) {
      if (placements.some((p) => p.runtime === runtime)) continue;
      const root = this.roots().find((r) => r.runtime === runtime);
      if (root === undefined) continue;
      placements.push({
        where: userWhere(runtime),
        scope: "user",
        runtime,
        directory: join(root.directory, one.name),
        agents: [`runtime:${runtime}`],
        state: "error",
        conflict: null,
        detail,
      });
    }

    const activeRuntimes = new Set<string>([
      ...one.nativeRuntimes,
      ...one.sharedRuntimes,
      ...syncedRuntimes,
    ]);
    return {
      id: one.id,
      name: one.name,
      description: one.description,
      source: { kind: "folder", path: one.realPath },
      agents: this.#targetKeysForRuntimes(activeRuntimes, agents),
      edited: false,
      missing: !this.here(one.realPath),
      frontmatter: one.frontmatter,
      update: null,
      placements,
      projects: [],
      origin: "native",
      nativePlaces: one.places,
      nativeRuntimes: one.nativeRuntimes,
      sharedRuntimes: one.sharedRuntimes,
      syncedRuntimes,
    };
  }

  /** Every skill (catalog + native), merged into one unified list sorted by name. */
  views(): SkillView[] {
    const agents = this.agentsById();
    const given = this.givenBySkill();
    const catalogViews = this.#catalog
      .list()
      .map((row) => this.view(row, agents, given.get(row.id) ?? []));
    const nativeViews = this.discoverNative().map((one) =>
      this.nativeView(one, agents),
    );
    return [...catalogViews, ...nativeViews].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  /** One skill, by id (catalog UUID or `native:<hash>`). */
  one(id: string): SkillView {
    if (id.startsWith(NATIVE_SKILL_PREFIX)) {
      const found = this.discoverNative().find((item) => item.id === id);
      if (found === undefined) {
        throw new Refusal("notFound", `no skill is ${id}`, { id });
      }
      return this.nativeView(found, this.agentsById());
    }
    return this.view(
      this.#catalog.require(id),
      this.agentsById(),
      this.#catalog.givenTo(id),
    );
  }

  /** Resolve a readable on-disk folder for either a catalog skill or a native skill. */
  readableFolderOf(id: string): string {
    if (id.startsWith(NATIVE_SKILL_PREFIX)) {
      const found = this.discoverNative().find((item) => item.id === id);
      if (found === undefined) {
        throw new Refusal("notFound", `no skill is ${id}`, { id });
      }
      if (!this.here(found.realPath)) {
        throw new Refusal(
          "missing",
          `the folder of ${found.name} is gone from disk`,
          { id },
        );
      }
      return found.realPath;
    }
    const row = this.#catalog.require(id);
    const folder = this.folderOf(row.id);
    if (!this.here(folder)) throw this.missing(row);
    return folder;
  }

  rootsView(): SkillRootsView {
    return {
      machineId: this.deps.primary,
      runtimes: this.roots().map((root) => ({
        runtime: root.runtime,
        directory: root.directory,
        readsShared: root.readsShared,
      })),
      sharedDirectory: sharedSkillsDir(this.deps.home),
    };
  }

  /** All known skills (catalog + native) for market deduplication. */
  allKnownSkills(): {
    name: string;
    sourceKind: "folder" | "git";
    source: string;
    subPath: string | null;
  }[] {
    return [
      ...this.#catalog.list().map((row) => ({
        name: row.name,
        sourceKind: row.sourceKind,
        source: row.source,
        subPath: row.subPath,
      })),
      ...this.discoverNative().map((one) => ({
        name: one.name,
        sourceKind: "folder" as const,
        source: one.realPath,
        subPath: null,
      })),
    ];
  }

  /** The skills each project is given, and how each stands in it; only projects that have skills. */
  projectViews(): Record<string, ProjectSkillView[]> {
    const out: Record<string, ProjectSkillView[]> = {};
    const given = this.givenBySkill();
    for (const row of this.#catalog.list()) {
      const folder = this.folderOf(row.id);
      const missing = !this.here(folder);
      const kept = this.#catalog.keptOf(row.id);
      // One view of the skill for each project it is given to, holding both of its placements.
      const views = new Map<string, ProjectSkillView>();
      for (const one of this.projectWanted(row, given.get(row.id) ?? [])) {
        const projectId = one.project?.id;
        if (projectId === undefined) continue;
        const view = views.get(projectId) ?? {
          skillId: row.id,
          placements: [],
        };
        views.set(projectId, view);
        const standing = missing
          ? ({ state: "error", detail: GONE } as const)
          : this.standingOf(row.id, folder, one);
        view.placements.push(this.shown(one, standing, kept));
      }
      for (const [projectId, view] of views) (out[projectId] ??= []).push(view);
    }
    return out;
  }

  /** Ask for a skill to be reconciled in the background: once, while one is asked for or under way. */
  heal(id: string): void {
    if (this.#healing.has(id) || this.#worn.has(id)) return;
    void this.settle(id);
  }

  /* ---------------------------------------------------------------- the reconcile */

  /**
   * Bring the disk to agree with what the library wants of a skill. Every placement that is
   * wanted is made; in every runtime's folder and every project's two, this host's own folder of
   * the skill's name that is no longer wanted is taken away (which is also what drops the agents
   * that are no more and notices a link the user took away). A choice the user made for a
   * placement that is no longer wanted, or that is no longer in the way of anything, is
   * forgotten. Never throws: what could not be is said in the log, and stands on the view.
   */
  async reconcile(row: SkillRow, rewrite: boolean): Promise<Reconciled> {
    const id = row.id;
    // An agent that is no more is ticked for nothing.
    const live = row.agents.filter(
      (agentId) =>
        agentId.startsWith("runtime:") ||
        this.deps.agents?.get(agentId) !== undefined,
    );
    const current =
      live.length === row.agents.length
        ? row
        : this.#catalog.setAgents(id, live);
    const folder = this.folderOf(id);
    const wanted = [
      ...this.userWanted(current, this.agentsById()),
      ...this.projectWanted(current, this.#catalog.givenTo(id)),
    ];
    const wheres = new Set(wanted.map((one) => one.where));
    // Every project the skill is given to has its block in the exclude file written again, not
    // only where this write changed something: whether what stands in a folder is this host's
    // own can have changed without a write seeing it (a folder the user swapped in).
    const projects = new Set(
      wanted.flatMap((one) =>
        one.project === undefined ? [] : [one.project.id],
      ),
    );
    // What the last tries said is said again by the views until this try has had its own word.
    this.forgetWhy(id);
    let absent = false;
    if (this.here(folder)) {
      for (const one of wanted) {
        const after = await ensurePlaced({
          id,
          library: folder,
          target: one.directory,
          symlink: this.#symlink,
          // A copy does not follow the library: it is written again when the library's files changed.
          rewrite,
          aside: this.toBackups(labelOf(one, current.name)),
          within: one.project?.primary?.path,
        });
        if (after.state === "error") {
          this.deps.warn(
            `[skills] could not place ${current.name} at ${one.directory}: ${after.detail}`,
          );
          // Kept, for a view to say where nothing stands.
          this.#lastWhy.set(`${id}\u0000${one.where}`, after.detail);
        } else if (after.state === "absent") absent = true;
      }
    }
    await this.takeAwayEverywhere(id, folder, current.name, (where) =>
      wheres.has(where),
    );
    // A choice to leave what stands is about something in the way of a placement, or one that
    // could not be looked into. It is kept only where that is still so.
    const inTheWay = (one: Wanted): string | undefined => {
      if (!this.here(folder)) return one.where;
      const standing = standingAt(id, folder, one.directory);
      return standing.state === "conflict" || standing.state === "error"
        ? one.where
        : undefined;
    };
    this.#catalog.unkeepExcept(
      id,
      wanted
        .map(inTheWay)
        .filter((where): where is string => where !== undefined),
    );
    return { projects, absent };
  }

  /**
   * Take away this host's own folder of a skill's name wherever one could be: in every
   * runtime's skills folder, and in both folders of every project on this machine. The skill was
   * removed, renamed, unticked for the last agent of a runtime or taken from a project. What is
   * somebody else's is not touched, and what is not there is not said. Says what could not be
   * taken away, and why.
   */
  async takeAwayEverywhere(
    id: string,
    library: string,
    name: string,
    /** Whether to leave a placement alone: it is wanted. */
    skip: (where: string) => boolean = () => false,
  ): Promise<string[]> {
    const failures: string[] = [];
    const take = async (target: string, label: string): Promise<void> => {
      try {
        await takeAway(id, library, target, this.toBackups(label));
      } catch (error) {
        failures.push(`${target}: ${messageOf(error)}`);
      }
    };
    for (const root of this.roots()) {
      if (skip(userWhere(root.runtime))) continue;
      await take(join(root.directory, name), `${root.runtime}-${name}`);
    }
    for (const project of this.projectsHere())
      for (const directory of this.#localDirectoriesOf(project))
        for (const { dir } of PROJECT_DIRS) {
          if (skip(projectWhere(project.id, dir))) continue;
          await take(join(directory.path, dir, name), `project-${name}`);
        }
    return failures;
  }

  /**
   * Reconcile one skill on its own queue and tell the page: for what is not a client's write
   * (the start, an agent that changed, a view that found a placement gone). Never throws.
   */
  settle(id: string): Promise<void> {
    this.#healing.add(id);
    return this.serial(id, async () => {
      const row = this.#catalog.get(id);
      if (row === undefined) return;
      const outcome = await this.reconcile(row, false);
      if (outcome.absent) this.#worn.add(id);
      else this.#worn.delete(id);
      await this.excludes(outcome.projects);
    })
      .then(
        () => this.changed(),
        (error: unknown) =>
          this.deps.warn(
            `[skills] could not place the skill ${id}: ${messageOf(error)}`,
          ),
      )
      .finally(() => this.#healing.delete(id));
  }

  async reconcileAll(): Promise<void> {
    await Promise.all(this.#catalog.list().map((row) => this.settle(row.id)));
  }

  /** Reconcile every skill ticked for an agent whose runtime, machine, or existence changed. */
  agentChanged(agentId: string): void {
    for (const row of this.#catalog.list())
      if (row.agents.includes(agentId)) void this.settle(row.id);
  }

  /** Clean up placed skill links and git excludes for a project being soft-deleted. */
  async projectDeleted(project: ProjectRecord): Promise<void> {
    const localDirs = this.#localDirectoriesOf(project);
    const skillIds = this.#catalog.givenIn(project.id);
    if (skillIds.length === 0) return;
    for (const skillId of skillIds) {
      await this.serial(skillId, async () => {
        const row = this.#catalog.get(skillId);
        if (row !== undefined && localDirs.length > 0) {
          const folder = this.folderOf(skillId);
          for (const directory of localDirs) {
            for (const { dir } of PROJECT_DIRS) {
              await takeAway(
                skillId,
                folder,
                join(directory.path, dir, row.name),
                this.toBackups(`project-${row.name}`),
              ).catch(() => undefined);
            }
          }
        }
        this.#catalog.unkeep(
          skillId,
          PROJECT_DIRS.map(({ dir }) => projectWhere(project.id, dir)),
        );
        this.#catalog.takeBack(project.id, skillId);
      });
    }
    if (localDirs.length > 0) {
      for (const directory of localDirs) {
        try {
          const file = await excludeFileOf(
            this.#run,
            gitEnv(this.deps.env),
            directory.path,
            this.#askMs,
          );
          if (file !== undefined) await writeBlock(file, []);
        } catch {
          // Best-effort cleanup on soft-delete.
        }
      }
    }
    this.changed();
  }

  /* ---------------------------------------------------------------- the project's git */

  /** Write the block in each project's `info/exclude` again. A failure here is a warning. */
  async excludes(projectIds: Iterable<string>): Promise<void> {
    for (const projectId of projectIds)
      await this.serial(`exclude:${projectId}`, () =>
        this.excludeOf(projectId),
      );
  }

  async excludeOf(projectId: string): Promise<void> {
    const project = this.deps.projects?.get(projectId);
    if (project === undefined) return;
    const localDirs = this.#localDirectoriesOf(project);
    if (localDirs.length === 0) return;
    for (const directory of localDirs) {
      const entries: string[] = [];
      for (const skillId of this.#catalog.givenIn(projectId)) {
        const row = this.#catalog.get(skillId);
        if (row === undefined) continue;
        for (const { dir } of PROJECT_DIRS) {
          const target = join(directory.path, dir, row.name);
          // Only what this host placed there: what is somebody else's is the project's own to ignore or keep.
          if (isOurs(standingAt(skillId, this.folderOf(skillId), target)))
            entries.push(`${dir}/${row.name}`);
        }
      }
      try {
        const file = await excludeFileOf(
          this.#run,
          gitEnv(this.deps.env),
          directory.path,
          this.#askMs,
        );
        if (file !== undefined) await writeBlock(file, entries);
      } catch (error) {
        this.deps.warn(
          `[skills] could not keep the skills of ${directory.path} out of its git: ${messageOf(error)}`,
        );
      }
    }
  }

  /* ---------------------------------------------------------------- refusals, said once */

  missing(row: SkillRow): Refusal {
    return new Refusal(
      "missing",
      `the folder of ${row.name} is gone from the library`,
      { id: row.id },
    );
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
    const row = this.#catalog.require(id);
    if (row.sourceKind !== "git")
      throw new Refusal("notGit", `${row.name} did not come from git`, { id });
    return row;
  }

  addressOf(row: SkillRow): Address {
    return { url: row.source, ref: row.ref, subPath: row.subPath };
  }

  /* ---------------------------------------------------------------- taking a folder in */

  /**
   * Copy a folder's files in beside the skills, under a name no skill has, and hash them. What
   * is copied is the skill's own files (`files.ts`): `.git` is left out and a link is read as
   * what it points to, so the library never holds a link it did not make. The folder becomes the
   * skill's when its row is written (`landed`).
   */
  async staged(from: string): Promise<{ staging: string; hash: string }> {
    await mkdir(this.#dir, { recursive: true });
    const staging = join(this.#dir, `.incoming-${salt()}`);
    try {
      await copyFolder(from, staging);
      const hash = this.#hashes.of(staging);
      if (hash === undefined) throw new Error(`${from} could not be read`);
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
    this.#hashes.forget(staging);
    try {
      await rename(staging, this.folderOf(id));
    } catch (error) {
      this.#catalog.remove(id);
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /**
   * Fetch a repository at its ref, under the data directory, and give what was asked for in it
   * to `use`. The folder always goes. What git says of a failure is a refusal with its words.
   */
  async fetched<T>(
    address: Address,
    use: (got: Fetched) => Promise<T>,
  ): Promise<T> {
    await mkdir(this.#fetches, { recursive: true });
    const root = join(this.#fetches, salt());
    await mkdir(root);
    try {
      let commit: string;
      try {
        commit = await checkout(
          this.#run,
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
      return await use({ dir, commit });
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * The head a repository's ref is at; undefined when the repository has no such ref any more.
   * A refusal with git's words when it could not be looked at.
   */
  async headOf(address: Address): Promise<string | undefined> {
    try {
      return await remoteHead(
        this.#run,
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

  /**
   * Take away what a call that did not finish left beside the skills, and put back what it
   * moved out. Runs before anything can be called, so nothing else is writing there.
   */
  async sweep(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.#dir);
    } catch {
      // There is no library yet.
      return;
    }
    for (const name of names) {
      const match = STAGING.exec(name);
      if (match === null) continue;
      const path = join(this.#dir, name);
      try {
        if (match[1] === "incoming") {
          await rm(path, { recursive: true, force: true });
          continue;
        }
        // The folder as it was, moved out for an update: the skill's again, unless the update's
        // did land in its place, and then it is kept as an update keeps what was there.
        const id = match[2]!;
        const folder = this.folderOf(id);
        if (this.here(folder)) {
          const row = this.#catalog.get(id);
          await this.#backups.move(path, `library-${row?.name ?? id}`);
        } else await rename(path, folder);
      } catch (error) {
        this.deps.warn(`[skills] could not tidy ${path}: ${messageOf(error)}`);
      }
    }
  }

  /* ---------------------------------------------------------------- what the other calls build on (`more.ts`) */

  /** The library's folder: every skill's own is its id in it. */
  skillsDir(): string {
    return this.#dir;
  }

  /** Every skill's row. */
  rows(): SkillRow[] {
    return this.#catalog.list();
  }

  /** A row: a refusal names what was asked for. */
  require(id: string): SkillRow {
    return this.#catalog.require(id);
  }

  /** Whether a skill already goes by this name. */
  taken(name: string): boolean {
    try {
      this.#catalog.refuseTaken(name);
      return false;
    } catch {
      return true;
    }
  }

  /** The user's home. */
  home(): string {
    return this.deps.home;
  }

  /** Say something in the log. */
  warn(message: string): void {
    this.deps.warn(message);
  }

  /** The refusal for a skill whose folder is gone from the library. */
  missingOf(row: SkillRow): Refusal {
    return this.missing(row);
  }

  /** Where a repository is fetched from, as what was typed says it. */
  address(
    raw: string,
    given: { ref?: string; subPath?: string } = {},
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
    if (about === undefined)
      throw this.nameUnusable(`the folder ${input.called}`);
    this.#catalog.refuseTaken(about.name);
    const { staging, hash } = await this.staged(input.dir);
    try {
      this.#catalog.refuseTaken(about.name);
      const row = this.#catalog.insert({
        about,
        hash,
        source: input.source,
        ...(input.commit === undefined ? {} : { commit: input.commit }),
      });
      await this.landed(staging, row.id);
      return row;
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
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
    commit?: string | undefined,
  ): Promise<SkillRow> {
    const file = skillFile(dir);
    if (file === undefined)
      throw this.noSkillAt(dir, "its folder has no SKILL.md");
    return await this.#importStaged({ dir, file, called, source, commit });
  }

  /**
   * Make a new skill of the library's own: a folder with a `SKILL.md` that says its name and
   * what it is for, and nothing else yet. Its name is a folder's name, and one no skill has.
   */
  async create(called: string, description: string): Promise<SkillRow> {
    const asked = called.trim();
    const name = asFolderName(asked);
    if (asked === "" || name !== asked || name === "." || name === "..")
      throw this.nameUnusable(JSON.stringify(asked));
    this.#catalog.refuseTaken(name);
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
    if (about === undefined) throw this.nameUnusable(`the name ${asked}`);
    await mkdir(this.#dir, { recursive: true });
    const staging = join(this.#dir, `.incoming-${salt()}`);
    try {
      await mkdir(staging);
      await writeFile(join(staging, "SKILL.md"), text);
      const hash = this.#hashes.of(staging);
      if (hash === undefined)
        throw new Error("the new skill's folder could not be read");
      // Re-check after async disk staging so concurrent `create` calls cannot slip past the first check.
      this.#catalog.refuseTaken(about.name);
      const row = this.#catalog.insert({
        about,
        hash,
        // Made here: there is no folder it came from.
        source: { kind: "folder", path: "" },
      });
      await this.landed(staging, row.id);
      return row;
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /* ---------------------------------------------------------------- the calls */

  async add(
    args: Args<SkillLibraryArgs["add"]>,
  ): Promise<SkillLibraryResults["add"]> {
    const source = args.string("source");
    if (source !== "folder" && source !== "git")
      throw new TypeError("skills.add: source is folder or git");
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
    let isFolder: boolean;
    try {
      isFolder = (await stat(path)).isDirectory();
    } catch (error) {
      throw new Refusal("notAFolder", `${shown} is not a folder`, {
        path: shown,
        detail: said(error),
      });
    }
    if (!isFolder)
      throw new Refusal("notAFolder", `${shown} is not a folder`, {
        path: shown,
        detail: "it is a file",
      });
    const file = skillFile(path);
    if (file === undefined) throw this.noSkill(shown, skillsInside(path));
    return await this.#importStaged({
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
    const address = parseAddress(raw, this.deps.githubBase ?? GITHUB, {
      ref,
      subPath,
    });
    // What a refusal names: the address as it was typed, with the folder when it was given apart
    // from it (a page of the repository already has it).
    const given = subPath?.trim() ?? "";
    const asked =
      given === "" || address.subPath === null
        ? raw.trim()
        : `${raw.trim()}/${address.subPath}`;
    return await this.fetched(address, async (got) => {
      const file = skillFile(got.dir);
      if (file === undefined) throw this.noSkill(asked, skillsInside(got.dir));
      return await this.#importStaged({
        dir: got.dir,
        file,
        called: nameOf(address),
        source: { kind: "git", ...address },
        commit: got.commit,
      });
    });
  }

  async remove(
    args: Args<SkillLibraryArgs["remove"]>,
  ): Promise<SkillLibraryResults["remove"]> {
    const id = args.string("id");
    if (id.startsWith(NATIVE_SKILL_PREFIX)) {
      throw new Refusal(
        "nativeOwned",
        "this skill lives in a runtime's own skills folder; Yuki does not delete original files",
        { id },
      );
    }
    const row = this.#catalog.require(id);
    const projects = new Set<string>();
    await this.serial(id, async () => {
      const folder = this.folderOf(id);
      const failures = await this.takeAwayEverywhere(id, folder, row.name);
      for (const projectId of this.#catalog.givenTo(id))
        projects.add(projectId);
      if (failures.length > 0)
        throw new Error(
          `the skill could not be taken away from everywhere: ${failures.join("; ")}`,
        );
      this.#catalog.remove(id);
      await rm(folder, { recursive: true, force: true });
      this.#hashes.forget(folder);
      this.#healing.delete(id);
      this.#worn.delete(id);
      this.forgetWhy(id);
    });
    await this.excludes(projects);
    this.changed();
    return { id };
  }

  async read(
    args: Args<SkillLibraryArgs["read"]>,
  ): Promise<SkillLibraryResults["read"]> {
    const id = args.string("id");
    const folder = this.readableFolderOf(id);
    const file = skillFile(folder) ?? join(folder, "SKILL.md");
    const text = await textAt(file);
    if (text === undefined) {
      if (id.startsWith(NATIVE_SKILL_PREFIX)) {
        throw new Refusal("missing", "SKILL.md is gone from this folder", {
          id,
        });
      }
      throw this.missing(this.#catalog.require(id));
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
    if (typeof text !== "string")
      throw new TypeError("skills.save: text must be a string");
    const skill = await this.serial(id, async () => {
      const row = this.#catalog.require(id);
      const folder = this.folderOf(id);
      if (!this.here(folder)) throw this.missing(row);
      // The skill goes by its folder's name when the file gives none it can use: which, in the
      // library, is the name it has.
      const about = identityOf(text, row.name);
      if (about === undefined)
        throw this.nameUnusable("what the file names the skill");
      if (about.name !== row.name) this.#catalog.refuseTaken(about.name, id);
      const file = join(folder, "SKILL.md");
      // A link there is not written through: what it points to is not the library's.
      if ((await lstat(file).catch(() => undefined))?.isSymbolicLink() === true)
        await unlink(file);
      await writeFile(file, text);
      const after = this.#catalog.about(id, about);
      if (about.name !== row.name) {
        await this.takeAwayEverywhere(id, folder, row.name);
        // The choices made were about folders of the old name.
        this.#catalog.unkeepAll(id);
      }
      this.#worn.delete(id);
      const outcome = await this.reconcile(after, true);
      await this.excludes(outcome.projects);
      return this.one(id);
    });
    this.changed();
    return { skill };
  }

  async setAgents(
    args: Args<SkillLibraryArgs["setAgents"]>,
  ): Promise<SkillLibraryResults["setAgents"]> {
    const id = args.string("id");
    if (id.startsWith(NATIVE_SKILL_PREFIX)) {
      const skill = await this.serial(id, async () => {
        const native = this.discoverNative().find((item) => item.id === id);
        if (native === undefined) {
          throw new Refusal("notFound", `no skill is ${id}`, { id });
        }
        const asked = [...new Set(args.strings("agents"))];
        const wantedRuntimes = new Set<string>();
        for (const target of asked) {
          if (target.startsWith("runtime:")) {
            const rt = target.slice(8);
            if (rt !== "") wantedRuntimes.add(rt);
            continue;
          }
          const agent = this.deps.agents?.get(target);
          if (
            agent !== undefined &&
            (agent.machineId ?? this.deps.primary) === this.deps.primary
          ) {
            wantedRuntimes.add(agent.runtime);
          }
        }
        const { errors } = await syncNativeSkill({
          skill: native,
          wantedRuntimes,
          roots: this.roots(),
          applied: this.#applied,
          symlink: this.#symlink,
          toBackups: (label) => this.toBackups(label),
          warn: (msg) => this.deps.warn(msg),
        });
        if (Object.keys(errors).length > 0) {
          this.#nativeErrors.set(id, errors);
        } else {
          this.#nativeErrors.delete(id);
        }
        return this.one(id);
      });
      this.changed();
      return { skill };
    }
    const skill = await this.serial(id, async () => {
      this.#catalog.require(id);
      // Ids of agents that are not are dropped, and one named twice is ticked once.
      const agents = [...new Set(args.strings("agents"))].filter(
        (agentId) =>
          agentId.startsWith("runtime:") ||
          this.deps.agents?.get(agentId) !== undefined,
      );
      const after = this.#catalog.setAgents(id, agents);
      this.#worn.delete(id);
      const outcome = await this.reconcile(after, false);
      await this.excludes(outcome.projects);
      return this.one(id);
    });
    this.changed();
    return { skill };
  }

  /**
   * Settle what stands in the way of a placement. `keep`: it stays, and the placement reads
   * `kept` from now on. `library`: it goes to the backups with a note of where it came from, and
   * the library's skill is placed in its place.
   */
  async resolve(
    args: Args<SkillLibraryArgs["resolve"]>,
  ): Promise<SkillLibraryResults["resolve"]> {
    const id = args.string("id");
    const where = args.string("where");
    const choice = args.string("choice");
    if (choice !== "library" && choice !== "keep")
      throw new TypeError("skills.resolve: choice is library or keep");
    const skill = await this.serial(id, async () => {
      const row = this.#catalog.require(id);
      const folder = this.folderOf(id);
      const one = [
        ...this.userWanted(row, this.agentsById()),
        ...this.projectWanted(row, this.#catalog.givenTo(id)),
      ].find((placement) => placement.where === where);
      if (one === undefined)
        throw new Refusal("notFound", `${row.name} is not placed at ${where}`, {
          where,
        });
      this.#worn.delete(id);
      const projects = new Set<string>();
      if (choice === "keep") this.#catalog.keep(id, where);
      else {
        const standing = standingAt(id, folder, one.directory);
        if (standing.state === "conflict") {
          const when = this.#backups.when();
          const kept = await this.#backups.setAside(
            one.directory,
            labelOf(one, row.name),
            `${basename(one.directory)} was at ${one.directory}.\nIt was moved here on ${when} to make way for the skill "${row.name}" of Yuki's library.\nIt is yours: copy it back, or keep it, or let it be.\n`,
          );
          this.deps.warn(
            `[skills] moved what stood at ${one.directory} to ${kept}`,
          );
        }
        this.#catalog.unkeep(id, [where]);
      }
      const outcome = await this.reconcile(row, false);
      if (one.project !== undefined) projects.add(one.project.id);
      await this.excludes([...outcome.projects, ...projects]);
      return this.one(id);
    });
    this.changed();
    return { skill };
  }

  /**
   * Look at the repository: whether the skill's folder is at another commit than the one it was
   * fetched at, and whether its files are another there. Only a look: nothing of the library's
   * changes, and what was found stands on the row.
   */
  /**
   * Look at the repository of one skill: whether the skill's folder is at another commit than
   * the one it was fetched at, and whether its files are another there. Only a look: nothing of
   * the library's changes, and what was found stands on the row. Git's own failure is the row's
   * `failed`, not a refusal.
   */
  look(id: string): Promise<void> {
    return this.serial(id, async () => {
      const row = this.git(id);
      const address = this.addressOf(row);
      let update: SkillUpdate;
      try {
        const head = await this.headOf(address);
        if (head === undefined)
          update = { state: "gone", note: this.noRef(address).message };
        else if (head === row.commit) update = { state: "current", note: null };
        else
          update = await this.fetched(address, async (got) => {
            if (skillFile(got.dir) === undefined)
              return { state: "gone" as const, note: null };
            const hash = this.#hashes.of(got.dir);
            this.#hashes.forget(got.dir);
            // The head moved and the skill's files with it, or not. When they did not, the skill
            // is where the head is now, and said to be.
            if (hash === row.hash) {
              this.#catalog.atCommit(id, got.commit);
              return { state: "current" as const, note: null };
            }
            return {
              state: "available" as const,
              note: got.commit.slice(0, SHORT),
            };
          });
      } catch (error) {
        if (!(error instanceof Refusal) || error.problem.code !== "gitFailed")
          throw error;
        update = {
          state: "failed",
          note: `${error.problem.params?.detail ?? error.message}`,
        };
      }
      this.#catalog.setUpdate(id, update);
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
  bring(id: string, replaceEdited: boolean): Promise<SkillView> {
    return this.serial(id, async () => {
      const row = this.git(id);
      const folder = this.folderOf(id);
      const missing = !this.here(folder);
      const edited = !missing && this.#hashes.of(folder) !== row.hash;
      if (edited && !replaceEdited)
        throw new Refusal(
          "edited",
          `${row.name} was changed in the library since it was fetched; ask again with replaceEdited to keep what was changed in the backups and update`,
          { id },
        );
      const address = this.addressOf(row);
      const head = await this.headOf(address);
      if (head === undefined) throw this.noRef(address);
      this.#worn.delete(id);
      // Whether the library's folder was replaced: a copy is written again only then.
      let replaced = false;
      let after: SkillRow;
      if (head === row.commit) {
        // The repository is where the skill is: nothing to bring in.
        this.#catalog.setUpdate(id, { state: "current", note: null });
        after = this.#catalog.require(id);
      } else
        after = await this.fetched(address, async (got) => {
          replaced = true;
          const file = skillFile(got.dir);
          if (file === undefined)
            throw this.noSkillAt(
              `${address.url}${address.subPath === null ? "" : `/${address.subPath}`}`,
              `the repository has no folder with a SKILL.md there, at ${address.ref ?? "its head"}`,
            );
          const name = nameOf(address);
          const about = identityOf(await readFile(file, "utf8"), name);
          if (about === undefined)
            throw this.nameUnusable(`the folder ${name}`);
          // Checked as a save checks it, and before anything moves.
          if (about.name !== row.name)
            this.#catalog.refuseTaken(about.name, id);
          await mkdir(this.#dir, { recursive: true });
          const incoming = join(this.#dir, `.incoming-${salt()}`);
          const outgoing = join(this.#dir, `.outgoing-${id}`);
          try {
            await copyFolder(got.dir, incoming);
            const hash = this.#hashes.of(incoming);
            this.#hashes.forget(incoming);
            if (hash === undefined)
              throw new Error("the fetched files could not be read");
            if (!missing) await rename(folder, outgoing);
            try {
              await rename(incoming, folder);
            } catch (error) {
              if (!missing)
                await rename(outgoing, folder).catch(() => undefined);
              throw error;
            }
            if (!missing) {
              if (edited)
                await this.#backups.move(outgoing, `library-${row.name}`);
              else await rm(outgoing, { recursive: true, force: true });
            }
            const updated = this.#catalog.updated(id, about, hash, got.commit);
            if (about.name !== row.name) {
              await this.takeAwayEverywhere(id, folder, row.name);
              this.#catalog.unkeepAll(id);
            }
            return updated;
          } finally {
            await rm(incoming, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
        });
      const outcome = await this.reconcile(after, replaced);
      await this.excludes(outcome.projects);
      return this.one(id);
    });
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
    const skill = await this.serial(id, async () => {
      const row = this.#catalog.require(id);
      const project = this.deps.projects?.get(projectId);
      if (project === undefined)
        throw new Refusal("unknown_project", `no project is ${projectId}`, {
          projectId,
        });
      const onThisMachine =
        project.mode === "git"
          ? this.#localDirectoriesOf(project).length > 0
          : project.machineId === this.deps.primary;
      if (!onThisMachine)
        throw new Refusal(
          "remoteProject",
          `${project.primary?.path ?? project.name} is on another machine, where its skills are given`,
          { projectId },
        );
      this.#catalog.give(projectId, id);
      this.#worn.delete(id);
      const outcome = await this.reconcile(row, false);
      await this.excludes([...outcome.projects, projectId]);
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
    const skill = await this.serial(id, async () => {
      const row = this.#catalog.require(id);
      const folder = this.folderOf(id);
      const project = this.deps.projects?.get(projectId);
      // Both folders, this host's own only. A project that is gone has none here to look in.
      const failures: string[] = [];
      if (project !== undefined)
        for (const directory of this.#localDirectoriesOf(project))
          for (const { dir } of PROJECT_DIRS) {
            const target = join(directory.path, dir, row.name);
            try {
              await takeAway(
                id,
                folder,
                target,
                this.toBackups(`project-${row.name}`),
              );
            } catch (error) {
              failures.push(`${target}: ${messageOf(error)}`);
            }
          }
      this.#catalog.unkeep(
        id,
        PROJECT_DIRS.map(({ dir }) => projectWhere(projectId, dir)),
      );
      this.#catalog.takeBack(projectId, id);
      this.#worn.delete(id);
      await this.excludes([projectId]);
      if (failures.length > 0)
        throw new Error(
          `the skill could not be taken away from the project: ${failures.join("; ")}`,
        );
      return this.one(id);
    });
    this.changed();
    return { skill };
  }
}

/** The folder a skill is in a repository: the one asked for, or the repository's own name. */
function nameOf(address: Address): string {
  if (address.subPath === null) return repositoryName(address.url);
  return address.subPath.split("/").pop() ?? repositoryName(address.url);
}

/**
 * Publish the library and answer its calls. Nothing is placed here: the disk is left to
 * `reconcileAll`, which the host runs once its port is up, so that nothing of this can keep the
 * host from coming up.
 */
export async function startSkills(deps: SkillsDeps): Promise<SkillsService> {
  const library = new Library(deps);
  await library.sweep();
  const market = new SkillMarket({
    fetch: deps.fetch ?? fetch,
    now: deps.now ?? Date.now,
    warn: deps.warn,
    ...(deps.marketBase === undefined ? {} : { base: deps.marketBase }),
  });
  const offs = [
    publish(
      deps.wire,
      "skills",
      {
        list: () => library.views(),
        roots: () => library.rootsView(),
        projects: () => library.projectViews(),
      },
      { eager: true },
    ),
    op(deps.wire, "skills", "add", (args) => library.add(args)),
    op(deps.wire, "skills", "remove", (args) => library.remove(args)),
    // May read a file that is not small, and is only a read.
    op(deps.wire, "skills", "read", (args) => library.read(args), {
      unordered: true,
    }),
    op(deps.wire, "skills", "save", (args) => library.save(args)),
    op(deps.wire, "skills", "setAgents", (args) => library.setAgents(args)),
    op(deps.wire, "skills", "resolve", (args) => library.resolve(args)),
    // Ask a repository, which takes as long as a network does.
    op(
      deps.wire,
      "skills",
      "checkUpdate",
      (args) => library.checkUpdate(args),
      {
        unordered: true,
      },
    ),
    op(
      deps.wire,
      "skills",
      "applyUpdate",
      (args) => library.applyUpdate(args),
      {
        unordered: true,
      },
    ),
    op(deps.wire, "skills", "addToProject", (args) =>
      library.addToProject(args),
    ),
    op(deps.wire, "skills", "removeFromProject", (args) =>
      library.removeFromProject(args),
    ),
    // Finding skills, and bringing them in (`more.ts`). A repository takes as long as a network.
    op(
      deps.wire,
      "skills",
      "probe",
      (args) => probe(library, args.optionalString("where") ?? ""),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "install",
      (args) => install(library, args.raw("from"), args.strings("keys")),
      { unordered: true },
    ),
    op(deps.wire, "skills", "create", async (args) => ({
      skill: library.one(
        (
          await library.create(
            args.string("name"),
            args.optionalString("description") ?? "",
          )
        ).id,
      ),
    })),
    op(
      deps.wire,
      "skills",
      "files",
      async (args) => ({ files: await files(library, args.string("id")) }),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "readFile",
      (args) => {
        const path = args.optionalString("path") ?? "";
        if (path === "")
          throw new Refusal("badPath", "write which file of the skill", {
            path,
          });
        return readFileOf(library, args.string("id"), path);
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "checkUpdates",
      async () => ({ skills: await checkUpdates(library) }),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "updateAll",
      (args) =>
        updateAll(library, args.optionalBoolean("replaceEdited") === true),
      { unordered: true },
    ),
    op(
      deps.wire,
      "skills",
      "market",
      async (args) =>
        market.search(
          args.optionalString("query") ?? "",
          library.allKnownSkills(),
        ),
      { unordered: true },
    ),
  ];
  return {
    reconcileAll: () => library.reconcileAll(),
    agentChanged: (agentId) => library.agentChanged(agentId),
    projectDeleted: (project: ProjectRecord) => library.projectDeleted(project),
    stop(): void {
      for (const off of offs.reverse()) off();
    },
  };
}
