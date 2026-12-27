import { IN_FLIGHT_SQL } from "./conversations/message-queries";
import { type Store, sqlText, rowOf, sqlNumber } from "@yuki/host-core/store";
import { ACTIVE_RUN_SQL } from "./tasks/runs";
import { Refusal } from "@yuki/host-core/wire";

export interface ScheduleWork {
  readonly projectId: string;
  readonly agentId: string | null;
  readonly profileId: string | null;
}

export interface ScheduleAccount {
  readonly id: string;
  readonly machineId: string;
  readonly runtime: string;
}

interface ScheduleWorkReader {
  read(): readonly ScheduleWork[];
  protectProfile<T>(profile: ScheduleAccount, commit: () => T): Promise<T>;
  covers: (planId: string, action: "archive" | "delete") => boolean;
}

// Current execution evidence is distinct from permission to remove an account.
// Offline is not a running claim and it is not proof of idleness either.
const readers = new WeakMap<Store, ScheduleWorkReader>();

export function watchScheduleWork(
  store: Store,
  read: ScheduleWorkReader,
): () => void {
  readers.set(store, read);
  return () => {
    if (readers.get(store) === read) {
      readers.delete(store);
    }
  };
}

function scheduleWork(store: Store): readonly ScheduleWork[] {
  return readers.get(store)?.read() ?? [];
}

export async function protectProfileRemoval<T>(
  store: Store,
  profile: ScheduleAccount,
  commit: () => T,
): Promise<T> {
  const reader = readers.get(store);
  if (!reader) {
    if (
      store.value(
        "SELECT 1 FROM schedule WHERE machine_id = ? AND (agent_id IS NOT NULL OR runtime_id = ? OR runtime_id IS NULL) LIMIT 1",
        profile.machineId,
        profile.runtime,
      ) !== undefined
    ) {
      throw new Refusal(
        "machine_offline",
        "Reconnect the SSH machine to verify its scheduled work.",
      );
    }
    return commit();
  }
  const result = await reader.protectProfile(profile, commit);
  return result;
}

/** Enforce the same proof at the final synchronous write. Internal callers
 * cannot silently skip an SSH check by bypassing a wire or MCP handler. */
export function requireScheduleGuard(
  store: Store,
  subject: "agent" | "project",
  id: string,
  action: "archive" | "delete",
): void {
  const related = store.readAll(
    rowOf({ id: sqlText }),
    `SELECT s.id FROM schedule s JOIN machine m ON m.id = s.machine_id
     WHERE m.kind = 'ssh' AND ${subject === "project" ? "s.project_id" : "s.agent_id"} = ?`,
    id,
  );
  const guard = readers.get(store);
  if (related.some((plan) => guard?.covers(plan.id, action) !== true)) {
    throw new Refusal(
      "machine_offline",
      "Verify the associated SSH schedules before changing this record.",
    );
  }
}

// Both an agent and its account must stay available to running work. Legacy
// task runs have no explicit agent and follow the task's executor instead.
const AGENT_EXECUTING = `
  EXISTS (
    SELECT 1 FROM message m
     WHERE m.agent_id = a.id AND m.status IN ${IN_FLIGHT_SQL}
  )
  OR EXISTS (
    SELECT 1 FROM task_run r JOIN task t ON t.id = r.task_id
     WHERE r.status IN (${ACTIVE_RUN_SQL})
       AND (r.agent_id = a.id
            OR (r.agent_id IS NULL AND COALESCE(t.assignee_agent, t.created_by_agent) = a.id))
  )`;

export function profileHasWork(store: Store, profileId: string): boolean {
  if (scheduleWork(store).some((run) => run.profileId === profileId)) {
    return true;
  }
  return (
    store.value(
      `SELECT 1 FROM agent a WHERE a.profile_id = ? AND (${AGENT_EXECUTING}) LIMIT 1`,
      profileId,
    ) !== undefined
  );
}

// Pending questions and collaboration requests also depend on the agent's
// identity, but do not by themselves need a live runtime account.
export function agentHasWork(store: Store, agentId: string): boolean {
  if (scheduleWork(store).some((run) => run.agentId === agentId)) {
    return true;
  }
  return (
    store.value(
      `SELECT 1 FROM (SELECT ? AS id) a WHERE
       ${AGENT_EXECUTING}
       OR EXISTS (
         SELECT 1 FROM schedule_run WHERE agent_id = a.id AND status = 'running'
       )
       OR EXISTS (
         SELECT 1 FROM agent_request
          WHERE status IN ('queued', 'working')
            AND (from_agent_id = a.id OR to_agent_id = a.id)
       )
       OR EXISTS (
         SELECT 1 FROM task_question WHERE agent_id = a.id AND status = 'pending'
       )`,
      agentId,
    ) !== undefined
  );
}

export function projectHasWork(store: Store, projectId: string): boolean {
  if (scheduleWork(store).some((run) => run.projectId === projectId)) {
    return true;
  }
  const busy = store.readValue(
    sqlNumber,
    `SELECT 1 FROM (SELECT ? AS target_id) WHERE
        EXISTS (
          SELECT 1 FROM message m
            JOIN conversation c ON c.id = m.conversation_id
           WHERE c.project_id = target_id
             AND m.status IN ${IN_FLIGHT_SQL}
        )
        OR EXISTS (
          SELECT 1 FROM task_run r
            JOIN task t ON t.id = r.task_id
           WHERE t.project_id = target_id
             AND r.status IN (${ACTIVE_RUN_SQL})
        )
        OR EXISTS (
          SELECT 1 FROM agent_request
           WHERE status IN ('queued', 'working')
             AND (from_project_id = target_id OR to_project_id = target_id)
        )
        OR EXISTS (
          SELECT 1 FROM task_question q
            JOIN task t ON t.id = q.task_id
           WHERE t.project_id = target_id
             AND q.status = 'pending'
        )
        OR EXISTS (
          SELECT 1 FROM schedule_run r
            JOIN schedule s ON s.id = r.schedule_id
           WHERE s.project_id = target_id
             AND r.status = 'running'
        )`,
    projectId,
  );
  return busy !== undefined;
}
