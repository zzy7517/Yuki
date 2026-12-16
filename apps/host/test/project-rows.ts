/*
 * The rows of a project, for a test that writes them itself: the project, the directory it works
 * in, and the link that makes that directory its primary one. A project that works in several
 * directories has one `directory` row and one `project_directory` row for each, in its order.
 *
 * A directory's id is its own. This helper gives the project's first directory the project's id,
 * which is what a database the migration of `0036-project-directories` ran on holds, and what a
 * test that names a directory by a project's id means.
 */
import type { DB } from "../src/db";

export interface ProjectRowsInput {
  id: string;
  machineId: string;
  /** The primary directory's path. */
  path: string;
  name?: string;
  kind?: "project" | "agent_home";
  ownerAgentId?: string | null;
  archived?: boolean;
  description?: string;
  /** What git said of the directory; null until it is asked. */
  git?: number | null;
  /** How the project and its rows are dated; 0 unless a test says. */
  at?: number;
  /**
   * More directories, after the primary one, by path: each gets an id of its own
   * (`<project id>-<position>`), so a test can name them and only them.
   */
  more?: readonly string[];
}

/** The id the helper gives the directory at `position` of a project. */
export const directoryIdIn = (projectId: string, position: number): string =>
  position === 0 ? projectId : `${projectId}-${position}`;

export function projectRows(db: DB, input: ProjectRowsInput): void {
  const at = input.at ?? 0;
  db.prepare(
    "INSERT OR IGNORE INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    input.id,
    input.machineId,
    input.name ?? input.id,
    input.kind ?? "project",
    input.ownerAgentId ?? null,
    input.archived === true ? 1 : 0,
    input.description ?? "",
    at,
    at,
  );
  const paths = [input.path, ...(input.more ?? [])];
  paths.forEach((path, position) => {
    const directoryId = directoryIdIn(input.id, position);
    db.prepare(
      "INSERT OR IGNORE INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(directoryId, input.machineId, path, input.git ?? null, at, at);
    db.prepare(
      "INSERT OR IGNORE INTO project_directory (project_id, directory_id, position) VALUES (?, ?, ?)",
    ).run(input.id, directoryId, position);
  });
}
