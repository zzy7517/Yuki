/*
 * The library's rows: a skill, what the user chose to leave where it is placed, and the skills
 * a project is given. Where a skill is placed is not here (see `place.ts`).
 */
import type { SkillUpdate } from "@eta/client-contracts";
import type { Row, Store } from "../store";
import { newId } from "../store";
import { Refusal } from "../wire";
import type { Address } from "./git-source";

/** How a skill's update stands: null until the repository is asked. */
export type Update = SkillUpdate | null;

/** One skill of the library, as its row says it. */
export interface SkillRow {
  id: string;
  /** What the skill is called, and so the name of its folder wherever it is placed. */
  name: string;
  description: string;
  sourceKind: "folder" | "git";
  /** A folder's path as it was added; a git address as it is fetched. */
  source: string;
  ref: string | null;
  subPath: string | null;
  commit: string | null;
  /** Its files as they were added or last updated. */
  hash: string;
  frontmatter: "ok" | "unreadable";
  /** The agents it is ticked for. */
  agents: string[];
  update: Update;
  createdAt: number;
  updatedAt: number;
}

/** What a skill's files say of it, read when it is added, saved or updated. */
export interface About {
  name: string;
  description: string;
  frontmatter: "ok" | "unreadable";
}

/** What is written when a skill is added. */
export interface NewSkill {
  about: About;
  hash: string;
  /** A folder's path as it was added; a git address as it is fetched. */
  source: { kind: "folder"; path: string } | ({ kind: "git" } & Address);
  /** The commit a git skill was fetched at. */
  commit?: string | undefined;
}

interface SqlRow extends Row {
  id: string;
  name: string;
  description: string;
  source_kind: string;
  source: string;
  ref: string | null;
  sub_path: string | null;
  /** The head it was fetched at. The column is not `commit`: that is SQL's own word. */
  commit_id: string | null;
  hash: string;
  frontmatter: string;
  agents: string;
  update_state: string | null;
  update_note: string | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS =
  "id, name, description, source_kind, source, ref, sub_path, commit_id, hash, frontmatter, agents, update_state, update_note, created_at, updated_at";

/** A JSON array of strings, or none when the column holds anything else. */
function stringsOf(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
}

function read(row: Row): SkillRow {
  const sql = row as SqlRow;
  const state = sql.update_state;
  return {
    id: sql.id,
    name: sql.name,
    description: sql.description,
    sourceKind: sql.source_kind === "git" ? "git" : "folder",
    source: sql.source,
    ref: sql.ref ?? null,
    subPath: sql.sub_path ?? null,
    commit: sql.commit_id ?? null,
    hash: sql.hash,
    frontmatter: sql.frontmatter === "unreadable" ? "unreadable" : "ok",
    agents: stringsOf(sql.agents),
    update:
      state === "current" ||
      state === "available" ||
      state === "gone" ||
      state === "failed"
        ? { state, note: sql.update_note ?? null }
        : null,
    createdAt: Number(sql.created_at),
    updatedAt: Number(sql.updated_at),
  };
}

/** One project a skill is given to. */
export interface Given {
  projectId: string;
  skillId: string;
  createdAt: number;
}

export class Catalog {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
  ) {}

  /** Every skill, by name. */
  list(): SkillRow[] {
    return this.store
      .all<Row>(`SELECT ${COLUMNS} FROM skill ORDER BY name`)
      .map(read);
  }

  get(id: string): SkillRow | undefined {
    const row = this.store.get<Row>(
      `SELECT ${COLUMNS} FROM skill WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : read(row);
  }

  /** A skill: a refusal names what was asked for. */
  require(id: string): SkillRow {
    const row = this.get(id);
    if (row === undefined) {
      throw new Refusal("notFound", `no skill of the library is ${id}`, { id });
    }
    return row;
  }

  /**
   * Refuse a name another skill goes by: two skills may not share a folder's name. Names that
   * differ only in case want the same folder on macOS and on Windows, where names fold, so they
   * are taken too (`Docx` and `docx`).
   */
  refuseTaken(name: string, exceptId?: string): void {
    const taken = this.store.get<Row>(
      "SELECT id FROM skill WHERE name = ? COLLATE NOCASE",
      name,
    );
    if (taken === undefined || taken.id === exceptId) {
      return;
    }
    throw new Refusal(
      "nameTaken",
      `a skill named ${name} is already in the library`,
      {
        name,
      },
    );
  }

  insert(skill: NewSkill): SkillRow {
    const id = newId();
    const now = this.now();
    this.store.run(
      `INSERT INTO skill (
         id, name, description, source_kind, source, ref, sub_path, commit_id, hash, frontmatter,
         agents, update_state, update_note, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      skill.about.name,
      skill.about.description,
      skill.source.kind,
      skill.source.kind === "folder" ? skill.source.path : skill.source.url,
      skill.source.kind === "git" ? skill.source.ref : null,
      skill.source.kind === "git" ? skill.source.subPath : null,
      skill.commit ?? null,
      skill.hash,
      skill.about.frontmatter,
      "[]",
      null,
      null,
      now,
      now,
    );
    return this.require(id);
  }

  /** Change what a skill is called and says of itself (its `SKILL.md` was read again). */
  about(id: string, about: About): SkillRow {
    this.store.run(
      "UPDATE skill SET name = ?, description = ?, frontmatter = ?, updated_at = ? WHERE id = ?",
      about.name,
      about.description,
      about.frontmatter,
      this.now(),
      id,
    );
    return this.require(id);
  }

  /** What a git update left the skill as: its files, the commit they are at, and that it is current. */
  updated(id: string, about: About, hash: string, commit: string): SkillRow {
    this.store.run(
      `UPDATE skill SET name = ?, description = ?, frontmatter = ?, hash = ?, commit_id = ?,
         update_state = 'current', update_note = NULL, updated_at = ? WHERE id = ?`,
      about.name,
      about.description,
      about.frontmatter,
      hash,
      commit,
      this.now(),
      id,
    );
    return this.require(id);
  }

  /** The whole list of agents a skill is ticked for. */
  setAgents(id: string, agents: readonly string[]): SkillRow {
    this.store.run(
      "UPDATE skill SET agents = ?, updated_at = ? WHERE id = ?",
      JSON.stringify(agents),
      this.now(),
      id,
    );
    return this.require(id);
  }

  /** What a look at the repository found. */
  setUpdate(id: string, update: Update): SkillRow {
    this.store.run(
      "UPDATE skill SET update_state = ?, update_note = ?, updated_at = ? WHERE id = ?",
      update?.state ?? null,
      update?.note ?? null,
      this.now(),
      id,
    );
    return this.require(id);
  }

  /** A commit the skill is at after a look found its files unchanged there. */
  atCommit(id: string, commit: string): void {
    this.store.run("UPDATE skill SET commit_id = ? WHERE id = ?", commit, id);
  }

  /** The skill's row, and every row that hung on it. The library's folder is the caller's. */
  remove(id: string): void {
    this.store.transaction(() => {
      this.store.run("DELETE FROM skill_kept WHERE skill_id = ?", id);
      this.store.run("DELETE FROM project_skill WHERE skill_id = ?", id);
      this.store.run("DELETE FROM skill WHERE id = ?", id);
    });
  }

  /* ---------------------------------------------------------------- what the user chose to leave */

  /** Every `where` the user chose to leave what stands there, by skill. */
  kept(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const row of this.store.all<Row>(
      "SELECT skill_id, place FROM skill_kept",
    )) {
      const places = out.get(row.skill_id as string) ?? new Set<string>();
      places.add(row.place as string);
      out.set(row.skill_id as string, places);
    }
    return out;
  }

  keep(id: string, where: string): void {
    this.store.run(
      "INSERT OR IGNORE INTO skill_kept (skill_id, place) VALUES (?, ?)",
      id,
      where,
    );
  }

  /** Forget the choices made for placements that are no longer wanted. */
  unkeepExcept(id: string, wanted: readonly string[]): void {
    const rows = this.store.all<{ place: string }>(
      "SELECT place FROM skill_kept WHERE skill_id = ?",
      id,
    );
    for (const { place } of rows) {
      if (!wanted.includes(place))
        this.store.run(
          "DELETE FROM skill_kept WHERE skill_id = ? AND place = ?",
          id,
          place,
        );
    }
  }

  unkeep(id: string, wheres: readonly string[]): void {
    for (const where of wheres) {
      this.store.run(
        "DELETE FROM skill_kept WHERE skill_id = ? AND place = ?",
        id,
        where,
      );
    }
  }

  /** Forget every choice made for a skill: its name changed, and the choices were about folders of the old name. */
  unkeepAll(id: string): void {
    this.store.run("DELETE FROM skill_kept WHERE skill_id = ?", id);
  }

  /** The `where`s the user chose to leave what stands there, for one skill. */
  keptOf(id: string): Set<string> {
    return new Set(
      this.store
        .all<{ place: string }>(
          "SELECT place FROM skill_kept WHERE skill_id = ?",
          id,
        )
        .map((row) => row.place),
    );
  }

  /* ---------------------------------------------------------------- projects */

  /** Every (project, skill) the library knows. */
  given(): Given[] {
    return this.store
      .all<Row>(
        "SELECT project_id, skill_id, created_at FROM project_skill ORDER BY created_at, project_id, skill_id",
      )
      .map((row) => ({
        projectId: row.project_id as string,
        skillId: row.skill_id as string,
        createdAt: Number(row.created_at),
      }));
  }

  /** The projects a skill is given to, oldest first. */
  givenTo(id: string): string[] {
    return this.store
      .all<{ project_id: string }>(
        "SELECT project_id FROM project_skill WHERE skill_id = ? ORDER BY created_at, project_id",
        id,
      )
      .map((row) => row.project_id);
  }

  /** The skills a project is given, oldest first. */
  givenIn(projectId: string): string[] {
    return this.store
      .all<{ skill_id: string }>(
        "SELECT skill_id FROM project_skill WHERE project_id = ? ORDER BY created_at, skill_id",
        projectId,
      )
      .map((row) => row.skill_id);
  }

  /** Every project a skill is given to, once each. */
  projects(): string[] {
    return this.store
      .all<{ project_id: string }>(
        "SELECT DISTINCT project_id FROM project_skill ORDER BY project_id",
      )
      .map((row) => row.project_id);
  }

  give(projectId: string, skillId: string): void {
    this.store.run(
      "INSERT OR IGNORE INTO project_skill (project_id, skill_id, created_at) VALUES (?, ?, ?)",
      projectId,
      skillId,
      this.now(),
    );
  }

  takeBack(projectId: string, skillId: string): void {
    this.store.run(
      "DELETE FROM project_skill WHERE project_id = ? AND skill_id = ?",
      projectId,
      skillId,
    );
  }
}
