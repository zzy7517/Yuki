/*
 * Where the work of a task that is not finished stands, read off what the host knows
 * (`ADR-0004`, `docs/project-leader.md`): what a Leader is asked for when the person asks what is
 * going on in the project, and what the one line every turn of a Leader is told counts.
 *
 * A task's status, its run, what it waits for and whether the person is waited on are different
 * things, and each is said apart: a task `in_progress` whose run ended is not running, a task
 * queued behind another is not failed, and an open count is not a count of what needs the person
 * (that is the inbox's). Nothing here writes, wakes anybody or moves a mark.
 */
import { isExecutingRunStatus } from "@eta/client-contracts";
import type { BoardTaskStatus, TaskRunStatus } from "@eta/client-contracts";
import type { ProjectRecord } from "../projects";

/** The standings, in the order a list shows them: the work moving first, the pile last. */
export const STANDINGS = [
  "running",
  "queued",
  "waiting",
  "failed",
  "review",
  "idle",
  "todo",
  "backlog",
] as const;
export type Standing = (typeof STANDINGS)[number];

/** A list's heading for a standing. */
export const STANDING_SAID: Record<Standing, string> = {
  running: "Running",
  queued: "Queued to run",
  waiting: "Waiting: blocked, or for another task or a machine",
  failed: "Whose last run failed or was interrupted",
  review: "Waiting for acceptance",
  idle: "In progress with no run under way: a parent of subtasks, or a run that ended short",
  todo: "To do, not started",
  backlog: "Backlog",
};

/** A standing as a count's line says it. */
export const STANDING_SHORT: Record<Standing, string> = {
  running: "running",
  queued: "queued to run",
  waiting: "waiting",
  failed: "last run failed",
  review: "awaiting acceptance",
  idle: "in progress with no run under way",
  todo: "to do",
  backlog: "backlog",
};

/** What `standingOf` reads of a task. */
export interface StandingOf {
  status: BoardTaskStatus;
  runStatus: TaskRunStatus | null;
  /** What its work still waits for, its parents' dependencies included. */
  waitingOn?: readonly unknown[] | undefined;
}

/**
 * Where a task's work stands. Undefined for what is finished (done, cancelled): that is not work
 * under way, whatever its last run did.
 */
export function standingOf(task: StandingOf): Standing | undefined {
  if (task.status === "done" || task.status === "cancelled") {
    return undefined;
  }
  if (isExecutingRunStatus(task.runStatus)) {
    return "running";
  }
  if (task.runStatus === "queued") {
    return "queued";
  }
  if (task.status === "blocked" || (task.waitingOn?.length ?? 0) > 0) {
    return "waiting";
  }
  if (task.status === "in_review") {
    return "review";
  }
  if (task.runStatus === "failed" || task.runStatus === "interrupted") {
    return "failed";
  }
  if (task.status === "in_progress") {
    return "idle";
  }
  return task.status === "backlog" ? "backlog" : "todo";
}

/** How long ago, as a model reads it at a glance. */
export function ago(at: number | null | undefined, now: number): string {
  if (at === null || at === undefined) {
    return "never";
  }
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return `${hours}h ago`;
  }
  return `${Math.round(hours / 24)}d ago`;
}

interface Speaker {
  agentId: string;
  project: ProjectRecord | undefined;
  conversationId: string | null;
}
type Door = { conversationId: string; agentId: string } | null;

// Only for non-execution turns. A project can have a shared context with
// no chat at all. Global authority always requires the exact door.
export function leaderRole(
  who: Speaker,
  door: Door,
): "project" | "global" | undefined {
  if (who.project?.kind === "project") {
    return who.project.leaderAgentId === who.agentId ? "project" : undefined;
  }
  if (
    door &&
    door.agentId === who.agentId &&
    door.conversationId === who.conversationId
  ) {
    return "global";
  }
  return undefined;
}

/**
 * The projects a turn's agent is the Leader for, by the role it has in that turn and no other:
 * the project of the chat it speaks in, or of a turn that speaks as none; or every active code
 * project for the global Leader in the chat that is its door. Undefined where it is nobody's
 * Leader there: an agent that leads another project, or leads this one in another chat, leads
 * none in this turn.
 */
export function projectsLedBy(
  who: Speaker,
  door: Door,
  projects: readonly ProjectRecord[],
): ProjectRecord[] | undefined {
  const role = leaderRole(who, door);
  if (role === "project" && who.project && !who.project.archived) {
    return [who.project];
  }
  if (role === "global") {
    return projects.filter((one) => one.kind === "project" && !one.archived);
  }
  return undefined;
}
