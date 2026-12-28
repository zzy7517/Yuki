import type { TaskRuntime } from "./task-runtime";
import type { Owner, BoundCheckout, TaskWorkspace } from "./task-workspace";
import type { WorkspaceCleanup } from "./cleanup";
import type {
  LayerMountSlots,
  WorkspaceSessionInfo,
} from "@yuki/client-contracts";
import type { AgentSnapshot } from "../agents";
import { agentOtherMachine } from "../projects";
import { Refusal } from "@yuki/host-core/wire";
import type { ConversationRecord } from "../conversations/store";
import { executorOf } from "./store";
import { describeConversation } from "../conversations/scope";

export class WorkspaceChats {
  readonly #runtime: TaskRuntime;
  constructor(runtime: TaskRuntime) {
    this.#runtime = runtime;
  }

  /** Resolve a task or conversation workspace binding for artifact export or inspection. */
  async workspaceWhere(
    owner: Owner,
    directoryId?: string,
  ): Promise<BoundCheckout> {
    const where = await this.#runtime.workspaces.workspacePanel.where(
      owner,
      directoryId,
    );
    return where;
  }

  /** Read-only facade of workspace status/diff/file for host plugins (local and SSH). */
  readOnlyWorkspace(): {
    status: (
      taskId: string,
      directoryId?: string,
    ) => ReturnType<TaskWorkspace["status"]>;
    diff: (
      taskId: string,
      path: string,
      directoryId?: string,
      committed?: string,
      from?: string,
    ) => ReturnType<TaskWorkspace["diff"]>;
    diffBatch: TaskWorkspace["diffBatch"];
    pullRequestDiff: TaskWorkspace["pullRequestDiff"];
    file: (
      taskId: string,
      path: string,
      directoryId?: string,
    ) => ReturnType<TaskWorkspace["file"]>;
  } {
    return {
      status: async (taskId, directoryId) => {
        const view = await this.#runtime.workspaces.workspacePanel.status(
          taskId,
          directoryId,
          false,
        );
        return view;
      },
      diff: async (taskId, path, directoryId, committed, from) => {
        const view = await this.#runtime.workspaces.workspacePanel.diff(
          taskId,
          path,
          directoryId,
          committed,
          from,
        );
        return view;
      },
      diffBatch: this.#runtime.workspaces.workspacePanel.diffBatch.bind(
        this.#runtime.workspaces.workspacePanel,
      ),
      pullRequestDiff: async (taskId, url, directoryId) => {
        const linked = (): boolean =>
          this.#runtime.records.tasks.hasPullRequestLink(taskId, url);
        if (!linked()) {
          return { error: "unlinked" };
        }
        const diff =
          await this.#runtime.workspaces.workspacePanel.pullRequestDiff(
            taskId,
            url,
            directoryId,
          );
        return linked() ? diff : { error: "unlinked" };
      },
      file: async (taskId, path, directoryId) => {
        const view = await this.#runtime.workspaces.workspacePanel.file(
          taskId,
          path,
          directoryId,
        );
        return view;
      },
    };
  }

  /** Read-only snapshot of workspace cleanup facts for host plugins. */
  workspacesSnapshot(): ReturnType<WorkspaceCleanup["list"]> {
    return this.#runtime.workspaces.cleanup.list();
  }

  /** Push fresh LayerFS slot usage into the `workspaces` target (e.g. after `layerfs.setLimit`). */
  updateLayerSlots(
    machineId: string,
    slots: LayerMountSlots | undefined,
  ): void {
    this.#runtime.workspaces.cleanup.updateLayerSlots(machineId, slots);
  }

  /** Resolve and validate the real working directory and machine for a task temporary session. */
  async workspaceLocation(
    taskId: string,
    directoryId: string | undefined,
    agent: AgentSnapshot,
  ): Promise<{ cwd: string; machineId: string; directoryId: string }> {
    const where = await this.#runtime.workspaces.workspacePanel.where(
      taskId,
      directoryId,
    );
    const agentMachineId = agent.machineId ?? this.#runtime.deps.primary.id;
    if (agentMachineId !== where.machineId) {
      throw agentOtherMachine(agent, where.machineId);
    }
    if (
      !where.local &&
      this.#runtime.deps.ssh?.standing(where.machineId) !== "online"
    ) {
      throw new Refusal(
        "machine_offline",
        "The machine for this workspace is offline.",
        { machineId: where.machineId },
      );
    }
    return {
      cwd: where.path,
      machineId: where.machineId,
      directoryId: where.directoryId,
    };
  }

  #workspaceSessionView(
    chat: ConversationRecord,
    taskId: string,
  ): WorkspaceSessionInfo {
    const directoryId = chat.directoryIds[0] ?? "";
    const directory = directoryId
      ? this.#runtime.deps.projects.directory(directoryId)
      : undefined;
    const project = this.#runtime.deps.projects.get(chat.projectId);
    return {
      conversationId: chat.id,
      taskId,
      directoryId,
      machineId:
        directory?.machineId ??
        project?.machineId ??
        this.#runtime.deps.primary.id,
      agentId: chat.stewardId,
      name: chat.name,
      nameSource: chat.nameSource,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    };
  }

  /**
   * Create or resume an in-memory free-chat draft bound to a task's host-validated working directory.
   * Used by both `conversations.create({ workspaceTask })` and the `taskWorkspace.sessionCreate` shim.
   */
  async createWorkspaceChatDraft(input: {
    taskId: string;
    directoryId?: string | undefined;
    agentId?: string | undefined;
    name?: string | undefined;
    resumeId?: string | undefined;
  }): Promise<{ chat: ConversationRecord; draft: boolean }> {
    const {
      taskId,
      directoryId,
      agentId: requestedAgentId,
      name: requestedName,
      resumeId,
    } = input;
    const where = await this.#runtime.workspaces.workspacePanel.where(
      taskId,
      directoryId,
    );
    const task = this.#runtime.records.board.find(taskId);
    const project =
      task?.projectId !== undefined &&
      task.projectId !== null &&
      task.projectId !== ""
        ? this.#runtime.deps.projects.get(task.projectId)
        : undefined;
    const directory = this.#runtime.deps.projects.directory(where.directoryId);
    if (!task || !project || !directory) {
      throw new Refusal("no_workspace", "This workspace is unavailable");
    }
    if (
      !where.local &&
      this.#runtime.deps.ssh?.standing(where.machineId) !== "online"
    ) {
      throw new Refusal(
        "machine_offline",
        "The machine for this workspace is offline.",
        { machineId: where.machineId },
      );
    }
    const fits = (agent: AgentSnapshot | undefined): agent is AgentSnapshot => {
      if (!agent || agent.systemRole !== null) {
        return false;
      }
      if (
        (agent.machineId ?? this.#runtime.deps.primary.id) !== where.machineId
      ) {
        return false;
      }
      if (project.kind === "agent_home" && agent.id !== project.ownerAgentId) {
        return false;
      }
      return true;
    };
    let agent: AgentSnapshot | undefined = undefined;
    if (requestedAgentId !== undefined) {
      const explicit = this.#runtime.deps.agents.require(requestedAgentId);
      if (explicit.systemRole !== null) {
        throw new Refusal("unknown_agent", "Choose a regular agent.", {
          id: explicit.id,
        });
      }
      if (
        (explicit.machineId ?? this.#runtime.deps.primary.id) !==
        where.machineId
      ) {
        throw agentOtherMachine(explicit, where.machineId);
      }
      if (
        project.kind === "agent_home" &&
        explicit.id !== project.ownerAgentId
      ) {
        throw new Refusal(
          "not_your_home",
          "only the agent whose directory this is can be in a conversation here",
        );
      }
      agent = explicit;
    } else {
      const preferredIds = [
        executorOf(task),
        ...this.#runtime.deps.agents.list().map((one) => one.id),
      ].filter((id): id is string => typeof id === "string" && id.length > 0);
      for (const id of preferredIds) {
        const candidate = this.#runtime.deps.agents.get(id);
        if (fits(candidate)) {
          agent = candidate;
          break;
        }
      }
      if (!agent) {
        throw new Refusal(
          "no_agent",
          "No available agent on this workspace's machine.",
          { machineId: where.machineId },
        );
      }
    }
    const cleanName = requestedName?.trim();
    if (
      cleanName !== undefined &&
      (cleanName.length > 160 || cleanName.includes("\0"))
    ) {
      throw new Refusal("invalid_name", "Use a name of up to 160 characters");
    }
    const conversations = this.#runtime.deps.engine.conversations;
    const drafts = this.#runtime.deps.conversationDrafts;
    if (resumeId !== undefined) {
      if (
        !/^workspace-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(
          resumeId,
        )
      ) {
        throw new Refusal("bad_args", "Invalid workspace draft id");
      }
      const pending = drafts.get(resumeId);
      const existing = pending?.chat ?? conversations.get(resumeId);
      if (existing) {
        const policy = describeConversation(existing, project);
        if (
          policy.workspace.kind !== "task_workspace" ||
          policy.workspace.taskId !== task.id ||
          policy.workspace.directoryId !== directory.id
        ) {
          throw new Refusal("no_workspace", "This workspace is unavailable");
        }
        return { chat: existing, draft: pending !== undefined };
      }
    }
    const chat = conversations.workspaceDraft({
      taskId: task.id,
      project,
      directory,
      agent,
      ...(cleanName !== undefined && cleanName !== ""
        ? { name: cleanName }
        : {}),
    });
    chat.id = resumeId ?? `workspace-${chat.id}`;
    drafts.register({
      chat,
      close: this.#runtime.requireServices().showChat(chat.id),
    });
    return { chat, draft: true };
  }

  async createWorkspaceSession(
    taskId: string,
    directoryId: string | undefined,
    requestedAgentId: string | undefined,
    requestedName: string | undefined,
    resumeId: string | undefined,
  ): Promise<WorkspaceSessionInfo> {
    const { chat, draft } = await this.createWorkspaceChatDraft({
      taskId,
      directoryId,
      agentId: requestedAgentId,
      name: requestedName,
      resumeId,
    });
    return {
      ...this.#workspaceSessionView(chat, taskId),
      ...(draft ? { draft: true } : {}),
    };
  }

  listWorkspaceSessions(
    taskId: string,
    directoryId: string | undefined,
  ): WorkspaceSessionInfo[] {
    if (this.#runtime.records.board.detail(taskId) === undefined) {
      throw new Refusal("no_task", "No such task");
    }
    return this.#runtime.deps.engine.conversations
      .workspaceSessions(taskId, directoryId)
      .map((chat) => this.#workspaceSessionView(chat, taskId));
  }
}
