import { IN_FLIGHT_SQL } from "./conversations/message-queries";
import type { Store } from "./store";
import { ACTIVE_RUN_SQL } from "./tasks/runs";

export interface RemoteWork {
  readonly projectId: string;
  readonly agentId: string | null;
}

// SSH runs belong to the live connection. Writing them to schedule_run would
// make local restart recovery fail them before the daemon can send its result.
type ReadRemoteWork = () => readonly RemoteWork[];
const readers = new WeakMap<Store, ReadRemoteWork>();

export function watchRemoteWork(
  store: Store,
  read: ReadRemoteWork,
): () => void {
  readers.set(store, read);
  return () => {
    if (readers.get(store) === read) {
      readers.delete(store);
    }
  };
}

function remoteWork(store: Store): readonly RemoteWork[] {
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
  )
  OR EXISTS (
    SELECT 1 FROM schedule_run WHERE agent_id = a.id AND status = 'running'
  )`;

export function profileHasWork(store: Store, profileId: string): boolean {
  const agents = remoteWork(store).flatMap((run) =>
    run.agentId === null ? [] : [run.agentId],
  );
  if (
    agents.length > 0 &&
    store.value(
      "SELECT 1 FROM agent WHERE profile_id = ? AND id IN (SELECT value FROM json_each(?)) LIMIT 1",
      profileId,
      JSON.stringify(agents),
    ) !== undefined
  ) {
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
  if (remoteWork(store).some((run) => run.agentId === agentId)) {
    return true;
  }
  return (
    store.value(
      `SELECT 1 FROM (SELECT ? AS id) a WHERE
       ${AGENT_EXECUTING}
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
  if (remoteWork(store).some((run) => run.projectId === projectId)) {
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
