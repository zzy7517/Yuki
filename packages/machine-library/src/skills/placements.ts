import { basename, join } from "node:path";
import type {
  ProjectSkillView,
  SkillLibraryArgs,
  SkillLibraryResults,
  SkillPlacementView,
  SkillRootsView,
  SkillView,
} from "@yuki/client-contracts";
import { effectiveDirectoriesOf } from "@yuki/host-core/directories";
import { skillKeptSurvivors, skillPlanPlacements } from "@yuki/native";
import type { AgentRecord, DirectoryRecord, ProjectRecord } from "../targets";
import { type Args, Refusal } from "@yuki/host-core/wire";
import { type SkillRow } from "./catalog";
import {
  ensurePlaced,
  isOurs,
  type Placement,
  placementView,
  PROJECT_DIRS,
  projectWhere,
  sharedSkillsDir,
  skillRoots,
  standingAt,
  type Standing,
  said,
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
import { updateProjectExclude } from "./project";

import type { SkillStorage, SkillsDeps } from "./storage";
/** What a view says of every placement wanted of a skill whose folder is gone from the library. */
const GONE = "the library's folder of the skill is gone";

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

/** What the label of a backup is: where the thing came from. */
const labelOf = (one: Placement, name: string): string =>
  one.scope === "user" ? `${one.runtime}-${name}` : `project-${name}`;

export function isNativeSkill(id: string): boolean {
  return id.startsWith(NATIVE_SKILL_PREFIX);
}

/** Reconcile wanted placements against disk and report what each runtime can currently see. */
export class SkillPlacements {
  readonly #applied: SkillAppliedStore;
  /** The skills being reconciled in the background, because a view found a placement gone. */
  readonly #healing = new Set<string>();
  /** Those that were left with a placement still gone after that: not asked for again until something is written. */
  readonly #worn = new Set<string>();
  /** Why the last try could not place a skill at a placement, by skill and placement: what a view says where nothing stands. */
  readonly #lastWhy = new Map<string, string>();
  /** Last native sync errors by native skill id and runtime. */
  readonly #nativeErrors = new Map<string, Record<string, string>>();

  constructor(
    private readonly deps: SkillsDeps,
    private readonly storage: SkillStorage,
  ) {
    const now = deps.now ?? Date.now;
    this.#applied = new SkillAppliedStore(deps.store, now);
  }

  allowRetry(id: string): void {
    this.#worn.delete(id);
  }

  forget(id: string): void {
    this.#healing.delete(id);
    this.#worn.delete(id);
    this.forgetWhy(id);
  }

  /** The skills folders of the runtimes, as this host's home and environment give them now. */
  roots(): ReturnType<typeof skillRoots> {
    return skillRoots(this.deps.home, this.deps.env);
  }

  /** Local directories on this host machine for a local or Git project. */
  localDirectoriesOf(project: ProjectRecord): DirectoryRecord[] {
    return effectiveDirectoriesOf(project, this.deps.primary);
  }

  /** The projects with local working directories on this machine: the only ones a skill is placed in. */
  projectsHere(): ProjectRecord[] {
    return (this.deps.projects?.list() ?? []).filter(
      (project) => this.localDirectoriesOf(project).length > 0,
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
    for (const { skillId, projectId } of this.storage.catalog.given()) {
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

  /* ---------------------------------------------------------------- what is wanted, and how it stands */

  /** Plan live agents, user placements, and project placements in one batched Blood call. */
  #planFor(
    row: SkillRow,
    agents: ReadonlyMap<string, AgentRecord>,
    projects: readonly string[],
  ): {
    liveAgents: string[];
    user: Wanted[];
    project: Wanted[];
  } {
    const roots = this.roots();
    const inShared = isPresentInSharedDir(this.deps.home, row.name);
    const resolvedProjects = projects.map((projectId) => {
      const project = this.deps.projects?.get(projectId);
      const localDirs =
        project === undefined ? [] : this.localDirectoriesOf(project);
      return { projectId, project, localDirs };
    });
    const plan = skillPlanPlacements({
      agents: row.agents.map((agentId) => {
        if (agentId.startsWith("runtime:")) {
          return {
            isRuntimePrefix: true,
            exists: true,
            onPrimaryMachine: true,
            runtime: agentId.slice(8),
          };
        }
        const agent = agents.get(agentId);
        return {
          isRuntimePrefix: false,
          exists: agent !== undefined,
          onPrimaryMachine:
            agent !== undefined &&
            (agent.machineId ?? this.deps.primary) === this.deps.primary,
          runtime: agent?.runtime,
        };
      }),
      roots,
      inShared,
      projects: resolvedProjects.map((item) => ({
        exists: item.project !== undefined,
        localDirCount: item.localDirs.length,
      })),
    });

    const liveAgents = row.agents.filter(
      (_, idx) => plan.liveAgentMask[idx] === true,
    );
    const user: Wanted[] = [];
    for (const placed of plan.userPlacements) {
      const root = roots[placed.rootIndex];
      if (root === undefined) {
        continue;
      }
      const groupedAgents: string[] = [];
      for (const idx of placed.agentIndices) {
        const agentId = row.agents[idx];
        if (agentId !== undefined) {
          groupedAgents.push(agentId);
        }
      }
      user.push({
        where: userWhere(root.runtime),
        scope: "user",
        runtime: root.runtime,
        directory: join(root.directory, row.name),
        agents: groupedAgents,
      });
    }
    const project: Wanted[] = [];
    for (let p = 0; p < resolvedProjects.length; p += 1) {
      const item = resolvedProjects[p];
      if (plan.projectMask[p] !== true || item === undefined) {
        continue;
      }
      for (const directory of item.localDirs) {
        for (const { dir, runtime } of PROJECT_DIRS) {
          project.push({
            where: projectWhere(item.projectId, dir),
            scope: "project",
            runtime,
            directory: join(directory.path, dir, row.name),
            agents: [],
            project: item.project,
          });
        }
      }
    }
    return { liveAgents, user, project };
  }

  userWanted(
    row: SkillRow,
    agents: ReadonlyMap<string, AgentRecord>,
  ): Wanted[] {
    return this.#planFor(row, agents, []).user;
  }

  projectWanted(row: SkillRow, projects: readonly string[]): Wanted[] {
    return this.#planFor(row, new Map(), projects).project;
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
    if (standing.state !== "absent") {
      return standing;
    }
    const why = this.#lastWhy.get(`${id}\u0000${one.where}`);
    if (why !== undefined) {
      return { state: "error", detail: why };
    }
    this.heal(id);
    return standing;
  }

  /** Forget what the last tries said of a skill's placements. */
  forgetWhy(id: string): void {
    for (const key of this.#lastWhy.keys()) {
      if (key.startsWith(`${id}\u0000`)) {
        this.#lastWhy.delete(key);
      }
    }
  }

  /** A catalog skill as the page sees it. */
  view(
    row: SkillRow,
    agents: ReadonlyMap<string, AgentRecord>,
    projects: readonly string[],
  ): SkillView {
    const folder = this.storage.folderOf(row.id);
    const missing = !this.storage.here(folder);
    const kept = this.storage.catalog.keptOf(row.id);
    const planned = this.#planFor(row, agents, projects);
    const wanted = [...planned.user, ...planned.project];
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
    const syncedRuntimes = placements.flatMap((one) =>
      one.scope === "user" &&
      one.runtime !== null &&
      (one.state === "linked" || one.state === "copied")
        ? [one.runtime]
        : [],
    );
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      source:
        row.sourceKind === "git"
          ? { kind: "git", url: row.source, ref: row.ref, subPath: row.subPath }
          : { kind: "folder", path: row.source },
      agents: [...row.agents],
      edited: !missing && this.storage.hashes.of(folder) !== row.hash,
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
      libraryDir: this.storage.dir,
      catalogTaken: (name) => this.storage.taken(name),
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
    for (const rt of rtSet) {
      out.add(`runtime:${rt}`);
    }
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
      if (
        (standing.state === "linked" || standing.state === "copied") &&
        !syncedRuntimes.includes(rec.runtime)
      ) {
        syncedRuntimes.push(rec.runtime);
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
      if (placements.some((p) => p.runtime === runtime)) {
        continue;
      }
      const root = this.roots().find((r) => r.runtime === runtime);
      if (root === undefined) {
        continue;
      }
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
      missing: !this.storage.here(one.realPath),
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
    const catalogViews = this.storage.catalog
      .list()
      .map((row) => this.view(row, agents, given.get(row.id) ?? []));
    const nativeViews = this.discoverNative().map((one) =>
      this.nativeView(one, agents),
    );
    return [...catalogViews, ...nativeViews].toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  /** One skill, by id (catalog UUID or `native:<hash>`). */
  one(id: string): SkillView {
    if (isNativeSkill(id)) {
      const found = this.discoverNative().find((item) => item.id === id);
      if (found === undefined) {
        throw new Refusal("notFound", `no skill is ${id}`, { id });
      }
      return this.nativeView(found, this.agentsById());
    }
    return this.view(
      this.storage.catalog.require(id),
      this.agentsById(),
      this.storage.catalog.givenTo(id),
    );
  }

  /** Resolve a readable on-disk folder for either a catalog skill or a native skill. */
  readableFolderOf(id: string): string {
    if (isNativeSkill(id)) {
      const found = this.discoverNative().find((item) => item.id === id);
      if (found === undefined) {
        throw new Refusal("notFound", `no skill is ${id}`, { id });
      }
      if (!this.storage.here(found.realPath)) {
        throw new Refusal(
          "missing",
          `the folder of ${found.name} is gone from disk`,
          { id },
        );
      }
      return found.realPath;
    }
    const row = this.storage.catalog.require(id);
    const folder = this.storage.folderOf(row.id);
    if (!this.storage.here(folder)) {
      throw this.storage.missing(row);
    }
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
      ...this.storage.catalog.list().map((row) => ({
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
    for (const row of this.storage.catalog.list()) {
      const folder = this.storage.folderOf(row.id);
      const missing = !this.storage.here(folder);
      const kept = this.storage.catalog.keptOf(row.id);
      // One view of the skill for each project it is given to, holding both of its placements.
      const views = new Map<string, ProjectSkillView>();
      for (const one of this.projectWanted(row, given.get(row.id) ?? [])) {
        const projectId = one.project?.id;
        if (projectId === undefined) {
          continue;
        }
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
      for (const [projectId, view] of views) {
        (out[projectId] ??= []).push(view);
      }
    }
    return out;
  }

  /** Ask for a skill to be reconciled in the background: once, while one is asked for or under way. */
  heal(id: string): void {
    if (this.#healing.has(id) || this.#worn.has(id)) {
      return;
    }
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
    const agents = this.agentsById();
    const projectIds = this.storage.catalog.givenTo(id);
    const planned = this.#planFor(row, agents, projectIds);
    const current =
      planned.liveAgents.length === row.agents.length
        ? row
        : await this.storage.change(() =>
            this.storage.catalog.setAgents(id, planned.liveAgents),
          );
    const folder = this.storage.folderOf(id);
    const wanted = [...planned.user, ...planned.project];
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
    const libPresent = this.storage.here(folder);
    if (libPresent) {
      for (const one of wanted) {
        const after = await ensurePlaced({
          id,
          library: folder,
          target: one.directory,
          symlink: this.storage.symlink,
          // A copy does not follow the library: it is written again when the library's files changed.
          rewrite,
          aside: this.storage.toBackups(labelOf(one, current.name)),
          within: one.project?.primary?.path,
        });
        if (after.state === "error") {
          this.deps.warn(
            `[skills] could not place ${current.name} at ${one.directory}: ${after.detail}`,
          );
          // Kept, for a view to say where nothing stands.
          this.#lastWhy.set(`${id}\u0000${one.where}`, after.detail);
        } else if (after.state === "absent") {
          absent = true;
        }
      }
    }
    await this.takeAwayEverywhere(id, folder, current.name, (where) =>
      wheres.has(where),
    );
    // A choice to leave what stands is kept only where a conflict/error remains (Blood `yuki_skill_kept_survivors`).
    const standings = libPresent
      ? wanted.map((one) => standingAt(id, folder, one.directory))
      : wanted.map(() => ({ state: "absent" as const }));
    const keepMask = skillKeptSurvivors(libPresent, standings);
    await this.storage.change(() => {
      this.storage.catalog.unkeepExcept(
        id,
        wanted
          .filter((_, idx) => keepMask[idx] === true)
          .map((one) => one.where),
      );
    });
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
        await takeAway(id, library, target, this.storage.toBackups(label));
      } catch (error) {
        failures.push(`${target}: ${said(error)}`);
      }
    };
    for (const root of this.roots()) {
      if (skip(userWhere(root.runtime))) {
        continue;
      }
      await take(join(root.directory, name), `${root.runtime}-${name}`);
    }
    for (const project of this.projectsHere()) {
      for (const directory of this.localDirectoriesOf(project)) {
        for (const { dir } of PROJECT_DIRS) {
          if (skip(projectWhere(project.id, dir))) {
            continue;
          }
          await take(join(directory.path, dir, name), `project-${name}`);
        }
      }
    }
    return failures;
  }

  /**
   * Reconcile one skill on its own queue and tell the page: for what is not a client's write
   * (the start, an agent that changed, a view that found a placement gone). Never throws.
   */
  async settle(id: string): Promise<void> {
    this.#healing.add(id);
    try {
      await this.storage.serial(id, async () => {
        const row = this.storage.catalog.get(id);
        if (row === undefined) {
          return;
        }
        const outcome = await this.reconcile(row, false);
        if (outcome.absent) {
          this.#worn.add(id);
        } else {
          this.#worn.delete(id);
        }
        await this.excludes(outcome.projects);
      });
      this.changed();
    } catch (error) {
      this.deps.warn(
        `[skills] could not place the skill ${id}: ${said(error)}`,
      );
    } finally {
      this.#healing.delete(id);
    }
  }

  async reconcileAll(): Promise<void> {
    await Promise.all(
      this.storage.catalog.list().map(async (row) => {
        await this.settle(row.id);
      }),
    );
  }

  /** Reconcile every skill ticked for an agent whose runtime, machine, or existence changed. */
  agentChanged(agentId: string): void {
    for (const row of this.storage.catalog.list()) {
      if (row.agents.includes(agentId)) {
        void this.settle(row.id);
      }
    }
  }

  /** Remove one project assignment and report each unsuccessful placement cleanup. */
  async withdrawProjectSkill(
    projectId: string,
    id: string,
    name: string,
  ): Promise<string[]> {
    const folder = this.storage.folderOf(id);
    const project = this.deps.projects?.get(projectId);
    // Both folders, this host's own only. A project that is gone has none here to look in.
    const failures: string[] = [];
    if (project !== undefined) {
      for (const directory of this.localDirectoriesOf(project)) {
        for (const { dir } of PROJECT_DIRS) {
          const target = join(directory.path, dir, name);
          try {
            await takeAway(
              id,
              folder,
              target,
              this.storage.toBackups(`project-${name}`),
            );
          } catch (error) {
            failures.push(`${target}: ${said(error)}`);
          }
        }
      }
    }
    await this.storage.change(() => {
      this.storage.catalog.unkeep(
        id,
        PROJECT_DIRS.map(({ dir }) => projectWhere(projectId, dir)),
      );
    });
    await this.storage.change(() => {
      this.storage.catalog.takeBack(projectId, id);
    });
    return failures;
  }

  /** Clean up placed skill links and git excludes for a project being soft-deleted. */
  async projectDeleted(project: ProjectRecord): Promise<void> {
    const localDirs = this.localDirectoriesOf(project);
    const skillIds = this.storage.catalog.givenIn(project.id);
    if (skillIds.length === 0) {
      return;
    }
    for (const skillId of skillIds) {
      await this.storage.serial(skillId, async () => {
        const row = this.storage.catalog.get(skillId);
        if (row !== undefined && localDirs.length > 0) {
          const folder = this.storage.folderOf(skillId);
          for (const directory of localDirs) {
            for (const { dir } of PROJECT_DIRS) {
              await takeAway(
                skillId,
                folder,
                join(directory.path, dir, row.name),
                this.storage.toBackups(`project-${row.name}`),
              ).catch(() => {});
            }
          }
        }
        await this.storage.change(() => {
          this.storage.catalog.unkeep(
            skillId,
            PROJECT_DIRS.map(({ dir }) => projectWhere(project.id, dir)),
          );
        });
        await this.storage.change(() => {
          this.storage.catalog.takeBack(project.id, skillId);
        });
      });
    }
    if (localDirs.length > 0) {
      for (const directory of localDirs) {
        try {
          await updateProjectExclude(
            this.storage.run,
            this.deps.env,
            directory.path,
            [],
            this.deps.timeouts?.askMs,
          );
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
    for (const projectId of projectIds) {
      await this.storage.serial(`exclude:${projectId}`, async () => {
        await this.excludeOf(projectId);
      });
    }
  }

  async excludeOf(projectId: string): Promise<void> {
    const project = this.deps.projects?.get(projectId);
    if (project === undefined) {
      return;
    }
    const localDirs = this.localDirectoriesOf(project);
    if (localDirs.length === 0) {
      return;
    }
    for (const directory of localDirs) {
      const entries: string[] = [];
      for (const skillId of this.storage.catalog.givenIn(projectId)) {
        const row = this.storage.catalog.get(skillId);
        if (row === undefined) {
          continue;
        }
        for (const { dir } of PROJECT_DIRS) {
          const target = join(directory.path, dir, row.name);
          // Only what this host placed there: what is somebody else's is the project's own to ignore or keep.
          if (
            isOurs(standingAt(skillId, this.storage.folderOf(skillId), target))
          ) {
            entries.push(`${dir}/${row.name}`);
          }
        }
      }
      try {
        await updateProjectExclude(
          this.storage.run,
          this.deps.env,
          directory.path,
          entries,
          this.deps.timeouts?.askMs,
        );
      } catch (error) {
        this.deps.warn(
          `[skills] could not keep the skills of ${directory.path} out of its git: ${said(error)}`,
        );
      }
    }
  }

  async setAgents(
    args: Args<SkillLibraryArgs["setAgents"]>,
  ): Promise<SkillLibraryResults["setAgents"]> {
    const id = args.string("id");
    if (isNativeSkill(id)) {
      const skill = await this.storage.serial(id, async () => {
        const native = this.discoverNative().find((item) => item.id === id);
        if (native === undefined) {
          throw new Refusal("notFound", `no skill is ${id}`, { id });
        }
        const asked = [...new Set(args.strings("agents"))];
        const roots = this.roots();
        const planned = skillPlanPlacements({
          agents: asked.map((target) => {
            if (target.startsWith("runtime:")) {
              return {
                isRuntimePrefix: true,
                exists: true,
                onPrimaryMachine: true,
                runtime: target.slice(8),
              };
            }
            const agent = this.deps.agents?.get(target);
            return {
              isRuntimePrefix: false,
              exists: agent !== undefined,
              onPrimaryMachine:
                agent !== undefined &&
                (agent.machineId ?? this.deps.primary) === this.deps.primary,
              runtime: agent?.runtime,
            };
          }),
          roots,
          inShared: false,
          projects: [],
        });
        const wantedRuntimes = new Set<string>();
        for (const placed of planned.userPlacements) {
          const root = roots[placed.rootIndex];
          if (root !== undefined) {
            wantedRuntimes.add(root.runtime);
          }
        }
        const { errors } = await syncNativeSkill({
          skill: native,
          wantedRuntimes,
          roots: this.roots(),
          applied: this.#applied,
          symlink: this.storage.symlink,
          toBackups: (label) => this.storage.toBackups(label),
          warn: (msg) => {
            this.deps.warn(msg);
          },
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
    const skill = await this.storage.serial(id, async () => {
      this.storage.catalog.require(id);
      // Ids of agents that are not are dropped, and one named twice is ticked once.
      const agents = [...new Set(args.strings("agents"))].filter(
        (agentId) =>
          agentId.startsWith("runtime:") ||
          this.deps.agents?.get(agentId) !== undefined,
      );
      const after = await this.storage.change(() =>
        this.storage.catalog.setAgents(id, agents),
      );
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
    if (choice !== "library" && choice !== "keep") {
      throw new TypeError("skills.resolve: choice is library or keep");
    }
    const skill = await this.storage.serial(id, async () => {
      const row = this.storage.catalog.require(id);
      const folder = this.storage.folderOf(id);
      const one = [
        ...this.userWanted(row, this.agentsById()),
        ...this.projectWanted(row, this.storage.catalog.givenTo(id)),
      ].find((placement) => placement.where === where);
      if (one === undefined) {
        throw new Refusal("notFound", `${row.name} is not placed at ${where}`, {
          where,
        });
      }
      this.#worn.delete(id);
      const projects = new Set<string>();
      if (choice === "keep") {
        await this.storage.change(() => {
          this.storage.catalog.keep(id, where);
        });
      } else {
        const standing = standingAt(id, folder, one.directory);
        if (standing.state === "conflict") {
          const when = this.storage.backups.when();
          const kept = await this.storage.backups.setAside(
            one.directory,
            labelOf(one, row.name),
            `${basename(one.directory)} was at ${one.directory}.\nIt was moved here on ${when} to make way for the skill "${row.name}" of Yuki's library.\nIt is yours: copy it back, or keep it, or let it be.\n`,
          );
          this.deps.warn(
            `[skills] moved what stood at ${one.directory} to ${kept}`,
          );
        }
        await this.storage.change(() => {
          this.storage.catalog.unkeep(id, [where]);
        });
      }
      const outcome = await this.reconcile(row, false);
      if (one.project !== undefined) {
        projects.add(one.project.id);
      }
      await this.excludes([...outcome.projects, ...projects]);
      return this.one(id);
    });
    this.changed();
    return { skill };
  }
}
