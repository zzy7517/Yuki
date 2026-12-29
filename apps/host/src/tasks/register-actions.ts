import type { TaskRuntime } from "./task-runtime";
import type { WorkspaceChats } from "./workspace-chats";
import { registerTaskOps } from "./task-wire";
import { registerWorkspaceOps } from "./workspace-wire";
import { registerInboxOps } from "./inbox-wire";

export function registerTaskActions(
  runtime: TaskRuntime,
  chats: WorkspaceChats,
): void {
  const { offs } = runtime;
  const { board } = runtime.records;
  registerTaskOps(offs, runtime.deps, {
    board,
    runner: runtime.execution.runner,
    runs: runtime.records.runs,
    questions: runtime.execution.questions,
    attachments: runtime.deps.attachments,
    dedup: runtime.dedup,
    archiver: runtime.execution.archiver,
    enableTaskSwarm: runtime.enableTaskSwarm.bind(runtime),
    stopTaskAndSwarm: runtime.stopTaskAndSwarm.bind(runtime),
    workspaceFor: runtime.workspaceFor,
    resolveReview: runtime.dispatch.resolveReview,
    machineForAgent: runtime.placement.machineForAgent.bind(runtime.placement),
    executorOn: runtime.placement.executorOn.bind(runtime.placement),
    executorsOn: runtime.placement.executorsOn.bind(runtime.placement),
    onThisMachine: runtime.placement.onThisMachine.bind(runtime.placement),
    updateDispatch: runtime.dispatch.updateDispatch.bind(runtime.dispatch),
  });
  registerWorkspaceOps(offs, runtime.deps, {
    board,
    cleanup: runtime.workspaces.cleanup,
    workspacePanel: runtime.workspaces.workspacePanel,
    delivery: runtime.workspaces.delivery,
    browsers: runtime.workspaces.browsers,
    terminals: runtime.workspaces.terminals,
    workspaceFor: runtime.workspaceFor,
    createWorkspaceSession: chats.createWorkspaceSession.bind(chats),
    listWorkspaceSessions: chats.listWorkspaceSessions.bind(chats),
  });
  registerInboxOps(
    offs,
    runtime.deps,
    board,
    runtime.execution.inbox,
    runtime.execution.questions,
  );
}
