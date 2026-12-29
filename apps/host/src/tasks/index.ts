/*
 * `tasks` is eager, the whole board as one list; every task is a target of its own (`tasks.<id>`)
 * with its detail and its activity, made when the task is and taken away when it is deleted. What
 * the actions do is the board's (`board.ts`), what runs a task is the runner's (`runner.ts`), and
 * the wire modules own client actions. This module connects them and manages their lifetime.
 *
 * The board registers with this host's wire. Task descriptions use the task attachment
 * methods. Follow-ups use the execution conversation, with the same task as file owner.
 * The host checks repositories with git in a child process and decides each task's workspace mode
 * (`worktree` for Git repositories, `local` for non-Git directories); callers cannot override it.
 * The executor's tools are served over MCP (`tools.ts`) when a task's session is opened.
 * And a host may keep runs off (`runs: false`), for a test of the board alone. Yuki's own is
 * `projectId` on `create`: a task made from a project's page works in that project with no
 * conversation above it, and `create` says where it works as it does for a conversation's.
 */
import { TaskRuntime } from "./task-runtime";
import { WorkspaceChats } from "./workspace-chats";
import type { TasksDeps, TaskServices } from "./dependencies";
import { ConversationTools } from "./conversation-server";
import { serveBrowserTools } from "./browser-tools";
import { taskOverview } from "./board-reports";
import type { TaskWorkspaceMode } from "@yuki/client-contracts";
import { taskAncestorIds } from "./usage";
import { messageOf } from "@yuki/host-core/store";
import { registerTasks } from "./register-targets";

export class Tasks {
  readonly #runtime: TaskRuntime;
  readonly #workspaceChats: WorkspaceChats;

  #disposed = false;

  #detaching?: Promise<void>;

  readonly board;
  readonly inbox;
  readonly browsers;
  readonly overview;
  readonly serveBrowserTools;

  readonly workspaceWhere;
  readonly readOnlyWorkspace;
  readonly workspacesSnapshot;
  readonly updateLayerSlots;
  readonly workspaceLocation;
  readonly createWorkspaceChatDraft;
  readonly serveConversationTools;
  readonly workspaceIn;
  readonly pendingMemberStatus;
  readonly scheduleFor;
  readonly waitingOnUser;
  readonly enableTaskSwarm;
  readonly handleSwarmDone;
  readonly handleSwarmReopened;
  readonly deliverSwarmCoordinatorMessage;
  readonly hasOpenExecutorRun;
  readonly waitingForQuestion;
  readonly reconcileSwarms;

  constructor(deps: TasksDeps) {
    const runtime = new TaskRuntime(deps, this.workspaceFor.bind(this));
    this.#runtime = runtime;
    this.board = runtime.records.board;
    this.inbox = runtime.execution.inbox;
    this.browsers = runtime.workspaces.browsers;
    const chats = new WorkspaceChats(runtime);
    this.#workspaceChats = chats;
    const tools = new ConversationTools(runtime);
    this.serveBrowserTools = serveBrowserTools.bind(undefined, runtime);
    this.overview = taskOverview.bind(undefined, deps);
    this.workspaceWhere = chats.workspaceWhere.bind(chats);
    this.readOnlyWorkspace = chats.readOnlyWorkspace.bind(chats);
    this.workspacesSnapshot = chats.workspacesSnapshot.bind(chats);
    this.updateLayerSlots = chats.updateLayerSlots.bind(chats);
    this.workspaceLocation = chats.workspaceLocation.bind(chats);
    this.createWorkspaceChatDraft = chats.createWorkspaceChatDraft.bind(chats);
    this.serveConversationTools = tools.serveConversationTools.bind(tools);
    this.workspaceIn = runtime.placement.workspaceIn.bind(runtime.placement);
    this.pendingMemberStatus =
      runtime.execution.schedule.pendingMemberStatus.bind(
        runtime.execution.schedule,
      );
    this.scheduleFor = runtime.execution.schedule.scheduleFor.bind(
      runtime.execution.schedule,
    );
    this.waitingOnUser = runtime.execution.inbox.waitingOnUser.bind(
      runtime.execution.inbox,
    );
    this.enableTaskSwarm = runtime.enableTaskSwarm.bind(runtime);
    this.handleSwarmDone = runtime.handleSwarmDone.bind(runtime);
    this.handleSwarmReopened = runtime.handleSwarmReopened.bind(runtime);
    this.deliverSwarmCoordinatorMessage =
      runtime.deliverSwarmCoordinatorMessage.bind(runtime);
    this.hasOpenExecutorRun = runtime.hasOpenExecutorRun.bind(runtime);
    this.waitingForQuestion = runtime.waitingForQuestion.bind(runtime);
    this.reconcileSwarms = runtime.reconcileSwarms.bind(runtime);
  }

  /**
   * Where a task works when its call did not say: a worktree when every one of its projects is a
   * git repository, the directories themselves as soon as one is not. A machine that cannot be
   * asked does not keep a task from being made: the worktree is chosen, and a run would say what
   * is wrong.
   *
   * The worktrees themselves are made by a run, when one starts, one a project.
   */
  async workspaceFor(
    projectId: string,
    directoryIds: readonly string[],
  ): Promise<TaskWorkspaceMode> {
    const project = this.#runtime.deps.projects.get(projectId);
    if (project === undefined) {
      throw new Error("a project this task works in is gone");
    }
    if (directoryIds.length === 0) {
      throw new Error(
        `${project.name} works in no directory: add one to the project before working in it`,
      );
    }
    for (const id of directoryIds) {
      const directory = this.#runtime.deps.projects.directory(id);
      if (directory === undefined) {
        throw new Error("a directory this task works in is gone");
      }
      if ((await this.workspaceIn(project, directory)) === "local") {
        return "local";
      }
    }
    return "worktree";
  }

  /**
   * Stop starting runs, and let the ones under way end as failures that say the host restarted.
   * Resolves when nothing of the runner is going, or when its grace is over (`TaskRunner.detach`).
   */
  detach(): Promise<void> {
    this.#runtime.execution.leaderReports.close();
    return (this.#detaching ??= this.#runtime.execution.runner.detach());
  }

  /**
   * The runs starting or going on this machine, which a stop of the host ends (`upgrade/`
   * asks). Runs hosted in an out-of-process daemon (SSH host or local SessionBroker) with an
   * opened `nativeId` survive host restart and do not block upgrades.
   */
  localRuns(): { taskId: string; machineId: string | null }[] {
    return this.#runtime.records.runs
      .open()
      .filter((run) => {
        if (!this.#runtime.execution.runner.survivesRestart(run.machineId)) {
          return true;
        }
        // On primary with local SessionBroker, only block during the brief pre-open `starting`
        // window (e.g. worktree creation) before `nativeId` is persisted in the broker.
        const onPrimary =
          run.machineId === null ||
          run.machineId === this.#runtime.deps.primary.id;
        if (onPrimary && run.status === "starting") {
          const session =
            run.sessionId === null
              ? undefined
              : this.#runtime.deps.sessions.get(run.sessionId);
          return session?.nativeId === undefined || session.nativeId === null;
        }
        return false;
      })
      .map((run) => ({ taskId: run.taskId, machineId: run.machineId }));
  }

  /** Push updated usage to a task, all its ancestors, and the board. */
  notifyUsage(taskId: string): void {
    const wire = this.#runtime.deps.wire;
    for (const id of taskAncestorIds(this.#runtime.deps.store, taskId)) {
      wire.push(`tasks.${id}`);
    }
    wire.push("tasks");
  }

  /** Push updated usage to the board and every task target (after catalog refresh or custom price change). */
  notifyAllUsage(): void {
    const wire = this.#runtime.deps.wire;
    for (const task of this.#runtime.records.board.list({
      archived: "include",
    })) {
      wire.push(`tasks.${task.id}`);
    }
    wire.push("tasks");
  }

  /** Safe even if product assembly failed before or halfway through registration. */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#runtime.services = undefined;
    const warn = (error: unknown): void => {
      this.#runtime.deps.warn(
        `[tasks] failed to release resource: ${messageOf(error)}`,
      );
    };
    const release = async (pending: Promise<void>): Promise<void> => {
      try {
        await pending;
      } catch (error) {
        warn(error);
      }
    };
    const close = [
      (): void => {
        this.#runtime.execution.leaderReports.close();
      },
      (): void => {
        this.#runtime.deps.conversationDrafts.dispose();
      },
      (): void => {
        this.#runtime.workspaces.terminals.dispose();
      },
      (): void => this.#runtime.workspaces.offSshBrowsers?.(),
      (): void => {
        void release(this.#runtime.workspaces.browsers.dispose());
      },
      (): void => {
        this.#runtime.workspaces.cleanup.stop();
      },
      (): void => {
        this.#runtime.execution.archiver.stop();
      },
      (): void => {
        void release(this.detach());
      },
      ...this.#runtime.offs.splice(0).toReversed(),
    ];
    for (const off of close) {
      try {
        off();
      } catch (error) {
        warn(error);
      }
    }
  }

  register(services: TaskServices): void {
    if (this.#runtime.services || this.#disposed) {
      throw new Error("Tasks already registered or disposed");
    }
    this.#runtime.services = services;
    try {
      registerTasks(this.#runtime, this.#workspaceChats, services);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
}
