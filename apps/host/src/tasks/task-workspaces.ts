import { TaskDelivery } from "./delivery";
import { inspect } from "./delivery-observation";
import type { ProjectRecord, DirectoryRecord } from "../projects";
import { WorkspaceCleanup, type WorkspaceMachine } from "./cleanup";
import { type TaskWorkspaceDeps, TaskWorkspace } from "./task-workspace";
import { TaskTerminals } from "./terminal";
import { TaskBrowsers } from "./browser";
import type { TasksDeps } from "./dependencies";
import type { TaskRecords } from "./task-records";
import type { TaskRunner } from "./runner";
import { workspaceMachines } from "./workspace-machines";
import { attachSshBrowserNodes } from "../ssh/browsers";

export class TaskWorkspaces {
  readonly cleanup: WorkspaceCleanup;

  readonly workspacePanel: TaskWorkspace;
  readonly delivery: TaskDelivery;

  /** The interactive terminals of the workspaces, when this machine can open a PTY. */
  readonly terminals: TaskTerminals;

  /** Embedded browser orchestration & multi-node routing (`browser.ts`). */
  readonly browsers: TaskBrowsers;

  readonly offSshBrowsers: (() => void) | undefined;

  constructor(deps: TasksDeps, records: TaskRecords, runner: () => TaskRunner) {
    const { tasks } = records;
    // The worktrees of every machine, and the rules that take them away (`cleanup.ts`): what was
    // the runner's own cleanup, now on the wire, with the rules the user switches on.
    this.cleanup = new WorkspaceCleanup({
      bloodTasks: deps.bloodTasks,
      bloodWorkspace: deps.bloodWorkspace,
      machines: (): WorkspaceMachine[] => workspaceMachines(deps),
      tasks: tasks.list.bind(tasks),
      projects: (): ProjectRecord[] => deps.projects.list(),
      directory: (id): DirectoryRecord | undefined =>
        deps.projects.directory(id),
      running: (taskId): boolean => runner().active(taskId),
      // The runner is made below, and asked when a worktree is done being taken: a run it kept
      // waiting for that starts then.
      settled: (): void => {
        runner().pump();
      },
      hasChildren: (taskId): boolean => tasks.hasChildren(taskId),
      letGo: (taskId): void => {
        deps.sessions.letGoTask(taskId);
        const reviewTaskId = records.reviews.reviewTaskOf(taskId);
        if (reviewTaskId !== undefined) {
          deps.sessions.letGoTask(reviewTaskId);
        }
      },
      clearWorktree: (...args): boolean => tasks.clearWorktree(...args),
      settings: deps.settings,
      store: deps.store,
      localRoot: deps.worktreesDir,
      warn: deps.warn,
      onChange: (): void => {
        deps.wire.pushNow("workspaces");
      },
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    // A task's workspace as its chat's panel reads it (`task-workspace.ts`): what git says of
    // the directory its runs work in, asked of the machine that directory is on. Only the
    // comparison choice persists across requests.
    this.workspacePanel = new TaskWorkspace({
      dataDir: deps.dataDir,
      settings: deps.settings,
      chat: (id): ReturnType<NonNullable<TaskWorkspaceDeps["chat"]>> => {
        const chat = deps.conversations.get(id);
        return (
          chat && {
            ...chat,
            members: deps.conversations
              .participants(id)
              .map((one) => one.agentId),
          }
        );
      },
      machineForAgent: (id): string | undefined => {
        const agent = deps.agents.get(id);
        return agent ? (agent.machineId ?? deps.primary.id) : undefined;
      },
      task: tasks.get.bind(tasks),
      projects: (): ProjectRecord[] => deps.projects.list(),
      resolveWorkspaceTaskId: (
        taskId,
      ): { taskId: string; readOnly: boolean } => {
        const parentId = records.reviews.parentOf(taskId);
        return parentId === undefined
          ? { taskId, readOnly: false }
          : { taskId: parentId, readOnly: true };
      },
      machineOf: deps.machineOf,
      primaryId: deps.primary.id,
      warn: deps.warn,
      ...(deps.swarms === undefined
        ? {}
        : {
            swarmLocation: (
              conversationId: string,
            ):
              | { readonly cwd: string; readonly taskId?: string | undefined }
              | undefined => {
              const loc = deps.swarms?.locationOfConversation(conversationId);
              if (loc === undefined) {
                return undefined;
              }
              const taskId = deps.swarms?.taskIdOfConversation(conversationId);
              return taskId === undefined
                ? { cwd: loc.cwd }
                : { cwd: loc.cwd, taskId };
            },
          }),
    });
    // The workspaces' interactive terminals (`terminal.ts`): a person's shell in the bound
    // directory, on the machine the binding resolves to. Held whether or not a PTY can be
    // opened; the ops are declared only when one can (`register`).
    this.delivery = new TaskDelivery({
      store: deps.store,
      tasks,
      runs: records.runs,
      runner,
      warn: deps.warn,
      inspect: inspect.bind(undefined, this.workspacePanel),
    });
    this.terminals = new TaskTerminals({
      wire: deps.wire,
      workspace: this.workspacePanel,
      ...(deps.ssh === undefined ? {} : { ssh: deps.ssh }),
      primaryId: deps.primary.id,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    this.browsers = new TaskBrowsers({
      wire: deps.wire,
      workspace: this.workspacePanel,
      attachments: deps.attachments,
      primary: { id: deps.primary.id, name: deps.primary.name },
      dataDir: deps.dataDir,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.timer === undefined ? {} : { timer: deps.timer }),
      ...(deps.browsers?.limits === undefined
        ? {}
        : { limits: deps.browsers.limits }),
      ...(deps.browsers?.managedLaunch === undefined
        ? {}
        : { managedLaunch: deps.browsers.managedLaunch }),
      ...(deps.browsers?.platform === undefined
        ? {}
        : { platform: deps.browsers.platform }),
      ...(deps.browsers?.arch === undefined
        ? {}
        : { arch: deps.browsers.arch }),
      ...(deps.browsers?.createLocalEngine === undefined
        ? {}
        : { createLocalEngine: deps.browsers.createLocalEngine }),
    });
    this.offSshBrowsers =
      deps.ssh === undefined
        ? undefined
        : attachSshBrowserNodes(deps.ssh, this.browsers);
  }
}
