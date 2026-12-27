import { IN_FLIGHT_SQL } from "./conversations/message-queries";
import type { Store } from "./store";
import { ACTIVE_RUN_SQL } from "./tasks/runs";

export interface ScheduleWork {
  readonly projectId: string;
  readonly agentId: string | null;
  readonly profileId: string | null;
}

// The scheduler owns the identity used at launch, even if the agent is
// reconfigured later. SSH observations live only as long as their connection.
type ReadScheduleWork = () => readonly ScheduleWork[];
const readers = new WeakMap<Store, ReadScheduleWork>();

export function watchScheduleWork(
  store: Store,
  read: ReadScheduleWork,
): () => void {
  readers.set(store, read);
  return () => {
    if (readers.get(store) === read) {
      readers.delete(store);
    }
  };
}

function scheduleWork(store: Store): readonly ScheduleWork[] {
  return readers.get(store)?.() ?? [];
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
  const busy = store.value<number>(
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
