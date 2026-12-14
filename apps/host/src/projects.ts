/*
 * Projects: a directory on the machine, known by name. A conversation lives in one, and an agent's
 * sessions run in it (their working directory is the project's path). A task works in one, and
 * what the user wrote about it (`description`) is told to the agents that work there.
 *
 * Every agent also gets a directory of its own, which is a project too (`agent_home`): a chat with
 * it alone lives there.
 *
 * Adding a directory as a project follows orca (stablyai/orca, MIT; see VENDORED.md), its
 * `addLocalRepoFromPath`: the directory is asked of git, a work tree's root stands in for a
 * directory inside it, and four passes find the project that is there already (`add`).
 *
 * A project is a directory on a machine, and a machine may be an SSH host (`ssh/hosts.ts`):
 * such a directory is asked of the host itself, by the caller (`addRemote`), and its path is
 * shown by that host's home. A host that was forgotten leaves its projects recorded and out of
 * the lists (`list`), so they come back when the host is added again.
 */
import {
  MAX_PROJECT_DESCRIPTION,
  type ProjectView,
} from "@eta/client-contracts";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import {
  compareKey,
  inspect,
  pathKeys,
  type Probe,
  realKey,
  type Repository,
} from "./git";
import type { Row, Store } from "./store";
import { newId } from "./store";
import { Refusal } from "./wire";

export interface ProjectRecord {
  id: string;
  machineId: string;
  path: string;
  name: string;
  kind: "project" | "agent_home";
  ownerAgentId: string | null;
  archived: boolean;
  /** In a git work tree; null until git has been asked (a machine with no git never hears). */
  git: boolean | null;
  /** What the user wrote about the project, for the agents that work in it; "" is nothing. */
  description: string;
  createdAt: number;
  updatedAt: number;
}

const COLUMNS =
  "id, machine_id, path, name, kind, owner_agent_id, archived, git, description, created_at, updated_at";

/** A project is listed unless its machine is an SSH host that was forgotten (`ssh_host.removed_at`). */
const LISTED = `NOT EXISTS (
  SELECT 1 FROM machine m LEFT JOIN ssh_host s ON s.machine_id = m.id
  WHERE m.id = project.machine_id AND m.kind = 'ssh' AND (s.id IS NULL OR s.removed_at IS NOT NULL)
)`;

/** The most a description may hold: it is told to an agent with every task of the project. */
const MAX_DESCRIPTION = MAX_PROJECT_DESCRIPTION;

function recordOf(row: Row): ProjectRecord {
  return {
    id: row.id as string,
    machineId: row.machine_id as string,
    path: row.path as string,
    name: row.name as string,
    kind: row.kind as ProjectRecord["kind"],
    ownerAgentId: (row.owner_agent_id as string | null) ?? null,
    archived: Number(row.archived) === 1,
    git:
      row.git === null || row.git === undefined ? null : Number(row.git) === 1,
    description: (row.description as string | null) ?? "",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** The path as a person reads it: short under the home, itself elsewhere. */
function displayPath(path: string, home: string): string {
  const under = relative(home, path);
  if (under === "") return "~";
  // Outside the home (or on another drive) there is nothing to shorten.
  const outside =
    under === ".." || under.startsWith(`..${sep}`) || isAbsolute(under);
  return outside ? path : `~/${under}`;
}

/**
 * A key to compare a path on an SSH host by, by the host's own rules and not this machine's
 * (`compareKey`, orca's for this machine, goes by the shape of a path and knows nothing of the
 * host it is on): a POSIX path, without a trailing slash but a root's, its case folded only
 * when the host's system is macOS's, where a file system usually folds it. A host that has not
 * said what it is, or said something else, is read as case-sensitive.
 */
export function remoteKey(raw: string, os: string | null | undefined): string {
  const value = raw.normalize("NFC");
  const path = value === "/" ? value : value.replace(/\/+$/, "");
  return os === "darwin" ? path.toLowerCase() : path;
}

/** What a project's tasks say of it: how many are on the board, how many of those are done, and when one last moved. */
interface TaskFacts {
  total: number;
  done: number;
  /** When a task of the project last changed; null when it has none. */
  last: number | null;
}

const NO_TASKS: TaskFacts = { total: 0, done: 0, last: null };

/**
 * An agent that runs on another machine than the project does: refused, in a sentence a page
 * shows (`agent_other_machine`, the third phase). Whoever is to work in a project is to run on
 * the machine it is on, as the worktree of its tasks and the sessions of its conversations are there.
 */
export const agentOtherMachine = (
  agent: { id: string; name: string },
  machineId: string,
): Refusal =>
  new Refusal(
    "agent_other_machine",
    `${agent.name} runs on another machine than this project does: whoever is to work in a project is to run on the machine it is on.`,
    { agentId: agent.id, machineId },
  );

/**
 * A project of a group that is on another machine than the group's first project: refused, in a
 * sentence a page shows (`project_other_machine`). A bot's projects are all on one machine,
 * since its agent's session has one directory to start in and a task of the bot makes its
 * worktrees there.
 */
export const projectOtherMachine = (
  project: { id: string; name: string },
  machineId: string,
): Refusal =>
  new Refusal(
    "project_other_machine",
    `${project.name} is on another machine than the bot's first project: a bot's projects are all to be on one machine.`,
    { projectId: project.id, machineId },
  );

/**
 * What is kept of what git said. Asked, its word is kept. Not asked (there is no git to run),
 * a repository its markers vouch for is kept as one; nothing is kept of the rest, and it is
 * asked again when the host starts.
 */
export const keptOf = (found: Repository): boolean | null =>
  found.asked || found.repository ? found.repository : null;

/** One read of every project's tasks: those on the board (not archived, not cancelled) counted, the rest only dated. */
const FACTS = `
  SELECT project_id AS id,
         COUNT(*) FILTER (WHERE archived_at IS NULL AND status <> 'cancelled') AS total,
         COUNT(*) FILTER (
           WHERE archived_at IS NULL AND status <> 'cancelled' AND status = 'done'
         ) AS done,
         MAX(updated_at) AS last
  FROM task`;
const FACTS_ALL = `${FACTS} GROUP BY project_id`;
const FACTS_ONE = `${FACTS} WHERE project_id = ? GROUP BY project_id`;

const factsOf = (row: Row | undefined): TaskFacts =>
  row === undefined
    ? NO_TASKS
    : {
        total: Number(row.total),
        done: Number(row.done),
        last:
          row.last === null || row.last === undefined ? null : Number(row.last),
      };

interface ProjectsOptions {
  home?: string;
  now?: () => number;
  /** The git program directories are asked of; a test hands in a scripted one. */
  git?: string;
  /** What a directory is to git; the machine's git is asked unless a test answers. */
  probe?: Probe;
}

export class Projects {
  readonly #store: Store;
  readonly #home: string;
  readonly #now: () => number;
  readonly #probe: Probe;

  constructor(store: Store, options: ProjectsOptions = {}) {
    this.#store = store;
    this.#home = options.home ?? homedir();
    this.#now = options.now ?? Date.now;
    const git = options.git ?? "git";
    this.#probe = options.probe ?? ((path) => inspect(path, git));
  }

  get(id: string): ProjectRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM project WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** A project's directory: a refusal names what was asked for. */
  require(id: string): ProjectRecord {
    const record = this.get(id);
    if (record === undefined)
      throw new Refusal("unknown_project", `no project is ${id}`, { id });
    return record;
  }

  /**
   * Every project, the oldest first, but those of an SSH host that was forgotten: they stay
   * recorded (a task or a conversation of theirs is theirs still) and are not listed, so they
   * leave every page with the host and come back when it is added again. Found by id or by
   * its machine and path, one is there as it was.
   */
  list(): ProjectRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM project WHERE ${LISTED} ORDER BY created_at`,
      )
      .map(recordOf);
  }

  /** Whether the machine a project is on is an SSH host's (`ssh/hosts.ts`), not this one. */
  #remote(machineId: string): boolean {
    return (
      this.#store.get<Row>(
        "SELECT 1 FROM machine WHERE id = ? AND kind = 'ssh'",
        machineId,
      ) !== undefined
    );
  }

  /** The home a path is shown by: the machine's, which an SSH host says of itself when it is reached. */
  #homeOf(record: ProjectRecord): string | null {
    if (!this.#remote(record.machineId)) return this.#home;
    const machine = this.#store.get<Row>(
      "SELECT home FROM machine WHERE id = ?",
      record.machineId,
    );
    return (machine?.home as string | null | undefined) ?? null;
  }

  /** The system an SSH host said it has (`uname -s`, lower-cased); null until it is reached, and for this machine. */
  #systemOf(machineId: string): string | null {
    if (!this.#remote(machineId)) return null;
    const machine = this.#store.get<Row>(
      "SELECT os FROM machine WHERE id = ?",
      machineId,
    );
    return (machine?.os as string | null | undefined) ?? null;
  }

  /** The project at a path on a machine, when there is one. */
  at(machineId: string, path: string): ProjectRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM project WHERE machine_id = ? AND path = ?`,
      machineId,
      path,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /**
   * The project at a path on a machine, compared as paths are compared (`compareKey`: one
   * spelling of the same characters), not as the row happens to spell it. This machine's paths;
   * a project on an SSH host is found by the host's own rules (`addRemote`).
   */
  byKey(machineId: string, path: string): ProjectRecord | undefined {
    const exact = this.at(machineId, path);
    if (exact !== undefined) return exact;
    const key = compareKey(path);
    return this.list().find(
      (one) => one.machineId === machineId && compareKey(one.path) === key,
    );
  }

  /**
   * The project at a path however it is written: as given, or as its links resolve (a parent
   * that is a link). For a directory a call is about to make, as orca's `repos:create` finds the
   * project there already.
   */
  async atSpellings(
    machineId: string,
    path: string,
  ): Promise<ProjectRecord | undefined> {
    const typed = this.at(machineId, path);
    if (typed !== undefined) return typed;
    const keys = new Set(await pathKeys(path));
    return this.list().find(
      (one) => one.machineId === machineId && keys.has(compareKey(one.path)),
    );
  }

  /** The directory that is an agent's own. */
  homeOf(agentId: string): ProjectRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM project WHERE owner_agent_id = ? AND kind = 'agent_home'`,
      agentId,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** What a directory is to git, as this host asks it. */
  probe(path: string): Promise<Repository> {
    return this.#probe(path);
  }

  /**
   * The project at a path, made if the machine has none there, as a new conversation needs one.
   * `existed` says which: the one that was there is returned, with the name it already had. The
   * path is kept as it was given: where a conversation runs is the directory it was given, not
   * the root of the work tree above it (`add` is what stands a root in for a subdirectory). `git`
   * is what the caller heard of the directory (`probe`, and `keptOf` for what to keep); left
   * out, nothing was heard, and it is asked of when the host starts next.
   */
  ensure(input: {
    machineId: string;
    path: string;
    name: string;
    git?: boolean | null;
  }): { record: ProjectRecord; existed: boolean } {
    const existing = this.at(input.machineId, input.path);
    if (existing !== undefined) return { record: existing, existed: true };
    const record: ProjectRecord = {
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      name: input.name,
      kind: "project",
      ownerAgentId: null,
      archived: false,
      git: input.git ?? null,
      description: "",
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#insert(record);
    return { record, existed: false };
  }

  /**
   * A directory as a project, as "Add project" gives one: orca's `addLocalRepoFromPath`. In a git
   * work tree the root stands in for the directory chosen, so a subdirectory and its root are one
   * project. Then four passes find the project that is there already, and the first to find one
   * ends it (`existed`):
   *
   * 1. the path as it was given, compared as paths are (`compareKey`);
   * 2. the root it resolved to, when that is another path, the same way;
   * 3. the same entry under another name (a link, another case): both sides' real paths;
   * 4. a linked worktree whose main checkout is a project: that one is the project, as a
   *    checkout's worktrees are the same repository. Only a project that is a git checkout can
   *    be matched this way; one whose git was never asked is asked now.
   *
   * A directory in no work tree is a project too, in the directory itself.
   */
  async add(input: {
    machineId: string;
    path: string;
    name?: string | undefined;
  }): Promise<{ record: ProjectRecord; existed: boolean }> {
    const { machineId, path } = input;
    const found = await this.#probe(path);
    const root = found.root ?? path;
    const typed = this.byKey(machineId, path);
    if (typed !== undefined) return { record: typed, existed: true };
    if (compareKey(root) !== compareKey(path)) {
      const atRoot = this.byKey(machineId, root);
      if (atRoot !== undefined) return { record: atRoot, existed: true };
    }
    const real = await realKey(root);
    if (real !== null) {
      for (const one of this.list()) {
        if (one.machineId !== machineId) continue;
        if ((await realKey(one.path)) === real)
          return { record: one, existed: true };
      }
    }
    if (found.mainCheckout !== null) {
      const checkout = await this.#checkoutOf(machineId, found.mainCheckout);
      if (checkout !== undefined) return { record: checkout, existed: true };
    }
    // Another add may have finished while the links above were followed.
    const raced = this.byKey(machineId, root);
    if (raced !== undefined) return { record: raced, existed: true };
    const record: ProjectRecord = {
      id: newId(),
      machineId,
      path: root,
      name: input.name?.trim() || basename(root),
      kind: "project",
      ownerAgentId: null,
      archived: false,
      git: keptOf(found),
      description: "",
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#insert(record);
    return { record, existed: false };
  }

  /**
   * A directory on an SSH host as a project, as "Add project" gives one there: the caller
   * asked the host whether the directory is in a work tree, and `path` is the root of it when
   * it is (`ssh/hosts.ts`, `probe`). The links of this machine are no help on another one, so
   * the project is found again by its path as given, compared by the host's own rules
   * (`remoteKey`: its paths are POSIX, and their case matters only where the host's system
   * folds it), and a directory in no work tree is a project too, as it is here.
   */
  addRemote(input: {
    machineId: string;
    path: string;
    repository: boolean;
    name?: string | undefined;
  }): { record: ProjectRecord; existed: boolean } {
    const typed = this.at(input.machineId, input.path);
    if (typed !== undefined) return { record: typed, existed: true };
    const os = this.#systemOf(input.machineId);
    const key = remoteKey(input.path, os);
    const same = this.list().find(
      (one) =>
        one.machineId === input.machineId && remoteKey(one.path, os) === key,
    );
    if (same !== undefined) return { record: same, existed: true };
    const record: ProjectRecord = {
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      name: input.name?.trim() || basename(input.path),
      kind: "project",
      ownerAgentId: null,
      archived: false,
      git: input.repository,
      description: "",
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#insert(record);
    return { record, existed: false };
  }

  /**
   * The project at a main checkout's root, when it is a git checkout: a linked worktree of it
   * is that project. A project there that was never asked whether it is one (`git` null: the
   * host's own asking has not reached it yet) is asked now, and keeps the answer.
   */
  async #checkoutOf(
    machineId: string,
    mainCheckout: string,
  ): Promise<ProjectRecord | undefined> {
    const main = compareKey(mainCheckout);
    for (const one of this.list()) {
      if (one.machineId !== machineId || compareKey(one.path) !== main)
        continue;
      if (one.git === null) {
        const found = await this.#probe(one.path).catch(() => undefined);
        const kept = found === undefined ? null : keptOf(found);
        if (kept === null) continue;
        this.#store.run(
          "UPDATE project SET git = ? WHERE id = ? AND git IS NULL",
          kept ? 1 : 0,
          one.id,
        );
        if (!kept) continue;
      } else if (one.git !== true) continue;
      return this.get(one.id) ?? one;
    }
    return undefined;
  }

  /**
   * Whether the projects there already are sit in git work trees: asked of git once, for the rows
   * that never heard (`git` null), and kept (`keptOf`). A machine that cannot be asked, of a
   * directory its markers do not vouch for either, is asked again next time. Returns how many
   * rows were written.
   */
  async probeExisting(): Promise<number> {
    // An SSH host's project was said of by the host when it was added (`addRemote`), and is
    // never asked of this machine's git.
    const unasked = this.list().filter(
      (one) => one.git === null && !this.#remote(one.machineId),
    );
    const answers = await Promise.all(
      unasked.map(async (one) => ({
        id: one.id,
        found: await this.#probe(one.path).catch(() => undefined),
      })),
    );
    let written = 0;
    for (const { id, found } of answers) {
      const kept = found === undefined ? null : keptOf(found);
      if (kept === null) continue;
      written += this.#store.run(
        "UPDATE project SET git = ? WHERE id = ? AND git IS NULL",
        kept ? 1 : 0,
        id,
      ).changes;
    }
    return written;
  }

  /** An agent's own directory as a project; the agent is its owner. */
  home(input: {
    agentId: string;
    path: string;
    name: string;
    machineId: string;
  }): ProjectRecord {
    const record: ProjectRecord = {
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      name: input.name,
      kind: "agent_home",
      ownerAgentId: input.agentId,
      archived: false,
      git: null,
      description: "",
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#insert(record);
    return record;
  }

  /**
   * Give a project a name or a description, or put it away (bring it back). Putting one away
   * takes it out of the list and nothing else: its files, tasks and conversations stay. Only a
   * change writes: a field sent as it already was moves nothing, not the time it last changed.
   */
  update(
    id: string,
    change: {
      name?: string;
      description?: string;
      archived?: boolean;
    },
  ): ProjectRecord {
    const current = this.require(id);
    const name = change.name?.trim();
    if (change.name !== undefined && name === "")
      throw new Refusal("name_required", "a project needs a name");
    if (
      change.description !== undefined &&
      change.description.length > MAX_DESCRIPTION
    )
      throw new Refusal(
        "description_too_long",
        `a project's description is at most ${MAX_DESCRIPTION} characters`,
        { max: MAX_DESCRIPTION },
      );
    const next = {
      name: name ?? current.name,
      description: change.description ?? current.description,
      archived: change.archived ?? current.archived,
    };
    if (
      next.name === current.name &&
      next.description === current.description &&
      next.archived === current.archived
    )
      return current;
    this.#store.run(
      "UPDATE project SET name = ?, description = ?, archived = ?, updated_at = ? WHERE id = ?",
      next.name,
      next.description,
      next.archived ? 1 : 0,
      this.#now(),
      id,
    );
    return this.require(id);
  }

  #insert(record: ProjectRecord): void {
    this.#store.run(
      "INSERT INTO project (id, machine_id, path, name, kind, owner_agent_id, archived, git, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      record.id,
      record.machineId,
      record.path,
      record.name,
      record.kind,
      record.ownerAgentId,
      record.archived ? 1 : 0,
      record.git === null ? null : record.git ? 1 : 0,
      record.description,
      record.createdAt,
      record.updatedAt,
    );
  }

  #viewOf(record: ProjectRecord, facts: TaskFacts): ProjectView {
    return {
      id: record.id,
      machineId: record.machineId,
      path: record.path,
      display: this.#displayOf(record),
      name: record.name,
      kind: record.kind,
      ownerAgentId: record.ownerAgentId,
      archived: record.archived,
      // Not yet asked reads as no: the answer comes with the next list.
      git: record.git === true,
      description: record.description,
      tasks: { total: facts.total, done: facts.done },
      lastActivityAt: Math.max(record.updatedAt, facts.last ?? 0),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /** The path as a person reads it: short under the home, itself elsewhere. A host that has not said where its home is shows the path itself. */
  #displayOf(record: ProjectRecord): string {
    const home = this.#homeOf(record);
    return home === null || home === ""
      ? record.path
      : displayPath(record.path, home);
  }

  /** A project as a client reads it, with what its tasks say of it. */
  view(record: ProjectRecord): ProjectView {
    return this.#viewOf(record, this.#factsOf(record.id));
  }

  /** Every project as a client reads it: its tasks read once for all of them. */
  views(): ProjectView[] {
    const facts = new Map<string, TaskFacts>();
    for (const row of this.#store.all<Row>(FACTS_ALL))
      facts.set(row.id as string, factsOf(row));
    return this.list().map((one) =>
      this.#viewOf(one, facts.get(one.id) ?? NO_TASKS),
    );
  }

  #factsOf(id: string): TaskFacts {
    return factsOf(this.#store.get<Row>(FACTS_ONE, id));
  }
}
