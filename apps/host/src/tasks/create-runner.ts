import type { TasksDeps } from "./dependencies";
import type { TaskRecords } from "./task-records";
import type { TaskWorkspaces } from "./task-workspaces";
import { TaskRunner } from "./runner";
import { branchPrefix } from "./branch-name";
import { TASK_RESULT_SQL } from "../conversations/message-queries";
import { boardSettings } from "./archiver";

export function createRunner(
  deps: TasksDeps,
  records: TaskRecords,
  workspaces: TaskWorkspaces,
  waitingForQuestion: (taskId: string) => boolean,
): TaskRunner {
  const { tasks, runs } = records;
  const { ssh } = deps;
  return new TaskRunner({
    bloodTasks: deps.bloodTasks,
    delivery: workspaces.delivery,
    branchPrefix: (): string => branchPrefix(deps.settings),
    reviews: records.reviews,
    store: deps.store,
    dataDir: deps.dataDir,
    chats: records.chats,
    engine: deps.engine,
    board: records.board,
    tasks,
    // Handed the worktrees' cleanup as it is built: a finished task's worktree is the rules'
    // to take away, not this file's (`runner.ts`).
    cleanup: workspaces.cleanup,
    runs,
    agents: deps.agents,
    attachments: deps.attachments,
    machine: () => deps.primary,
    machineOf: deps.machineOf,
    projects: deps.projects,
    conversations: deps.conversations,
    sessions: deps.sessions,
    runtimeLabel: deps.runtimeLabel.bind(deps),
    waitingForQuestion,
    isFreeChat: (id) => {
      const source = deps.conversations.get(id);
      if (
        !source ||
        deps.projects.get(source.projectId)?.kind !== "agent_home"
      ) {
        return false;
      }
      // Global Leader chats receive one completion notice when a task is marked `done`,
      // not a copy on every Worker `finish_task` / follow-up reply.
      return deps.globalLeader?.()?.conversationId !== id;
    },
    alreadyDelivered: (conversationId, taskId) =>
      deps.store.value(
        `SELECT 1 FROM message WHERE conversation_id = ? AND ${TASK_RESULT_SQL} LIMIT 1`,
        conversationId,
        taskId,
      ) !== undefined,
    post: deps.post,
    warn: deps.warn,
    reactToResults: () => boardSettings(deps.settings).reactToResults,
    ...(ssh === undefined
      ? {}
      : {
          ssh: {
            machineOf: (machineId) => {
              const record = ssh.byMachine(machineId);
              return record === undefined ? undefined : ssh.machineView(record);
            },
            standing: (machineId) => ssh.standing(machineId),
            onChange: (handler) => ssh.onChange(handler),
            note: (machineId, line): void => {
              ssh.noteMachine(machineId, line);
            },
          },
        }),
    ...(deps.localDaemon === undefined
      ? {}
      : (() => {
          const daemon = deps.localDaemon;
          return {
            localDaemon: {
              standing: () => daemon.standing(),
              onChange: (handler: () => void) => daemon.onChange(handler),
            },
          };
        })()),
  });
}
