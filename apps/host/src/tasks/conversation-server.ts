import type { TaskRuntime } from "./task-runtime";
import { resolveAssignee } from "./assignee";
import type { TaskToolServer } from "../sessions";
import { serveReview, leaderBudget } from "./tool-roles";
import { describeConversation } from "../conversations/scope";
import { sessionArtifactTools } from "../artifacts/tools";
import type { HostInfo } from "./discovery";
import { taskTools } from "./tools";
import { executorOf } from "./store";
import {
  resolveTaskTurnOrchestration,
  resolveConversationTurnChainDepth,
} from "./worker-messages";
import { conversationTools } from "./conversation-tools";
import { swarmTools } from "../swarms";
import { isActiveSwarmTask } from "../swarms/task-policy";
import { sqlNullableText } from "@yuki/host-core/store";

export class ConversationTools {
  readonly #runtime: TaskRuntime;
  constructor(runtime: TaskRuntime) {
    this.#runtime = runtime;
  }

  /** Validate a Worker proposal on its target project's machine and return the timeline for its draft. */
  #proposalConversation(
    taskId: string,
    agentId: string,
    targetProjectId?: string,
  ): string {
    const task = this.#runtime.records.board.find(taskId);
    if (task === undefined) {
      throw new Error(`no such task: ${taskId}`);
    }
    // A project-page task has no source chat. A task dispatched from the home
    // Leader or another project must not delegate into its source's workspace.
    const source =
      task.conversationId !== null && task.conversationId !== ""
        ? this.#runtime.deps.conversations.get(task.conversationId)
        : undefined;
    const conversationId =
      source && !source.archived && source.projectId === task.projectId
        ? source.id
        : this.#runtime.deps.engine.conversations.taskChatId(taskId);
    if (conversationId === undefined || conversationId === "") {
      throw new Error("This task has no conversation to hold a proposal.");
    }
    resolveAssignee(agentId, this.#runtime.deps.agents);
    const agent = this.#runtime.deps.agents.get(agentId);
    if (!agent || agent.systemRole !== null) {
      throw new Error("Choose an ordinary agent.");
    }
    const { projectId, machineId } = this.#runtime.records.board.whereTheyWork({
      parent: taskId,
      machineId: agent.machineId ?? this.#runtime.deps.primary.id,
      conversationId,
      ...(targetProjectId === undefined ? {} : { projectId: targetProjectId }),
    });
    this.#runtime.placement.executorOn(agentId, projectId, machineId);
    return conversationId;
  }

  /** What a machine is called in a sentence: this one, or the SSH host's own name. */
  #machineName(machineId: string | null | undefined): string {
    if (machineId === null || machineId === undefined) {
      return "another machine";
    }
    if (this.#runtime.placement.onThisHost(machineId)) {
      return this.#runtime.deps.primary.name;
    }
    const record = this.#runtime.deps.ssh?.byMachine(machineId);
    if (record === undefined) {
      return machineId;
    }
    return (
      record.label.trim() ||
      (this.#runtime.deps.ssh?.machineView(record).name ?? "") ||
      record.host ||
      machineId
    );
  }

  /**
   * Whether an agent a chat hands its work to can do it where the work would be: on the machine of
   * every project the parent (for a subtask) or the conversation works in, which is what the board
   * asks when it makes the task. Any agent will do, not only the ones in the chat; what the board
   * would refuse, this throws now, in its words, before a card or a draft is written.
   */
  #conversationAssigneeFits(
    conversationId: string,
    agentId: string,
    parentId?: string,
    projectId?: string,
  ): void {
    const conversation = this.#runtime.deps.conversations.get(conversationId);
    if (conversation === undefined) {
      throw new Error(`no such conversation: ${conversationId}`);
    }
    const place = this.#runtime.records.board.whereTheyWork({
      conversationId,
      machineId:
        this.#runtime.deps.agents.get(agentId)?.machineId ??
        this.#runtime.deps.primary.id,
      ...(parentId === undefined ? {} : { parent: parentId }),
      ...(projectId === undefined ? {} : { projectId }),
    });
    this.#runtime.placement.executorOn(agentId, place.projectId);
  }

  /** One OAR server per session. The conversation determines tool scope
   * on both open and reattachment, including private reviewer sessions. */
  async serveConversationTools(
    agentId: string,
    conversationId: string | null,
    scope?: {
      projectId?: string;
      chat: () => string | null;
      request: () => string | null;
    },
  ): Promise<TaskToolServer | undefined> {
    // An instance of an agent's context in a project is served once and reads the chat of the
    // turn under way each time it is asked; a chat's own session is that chat's always.
    const conversationIdOf = (): string | null =>
      scope === undefined ? conversationId : scope.chat();
    const review = serveReview(this.#runtime, agentId, conversationId);
    if (review !== undefined) {
      return review;
    }
    const conversation = this.#runtime.deps.conversations.get(
      conversationIdOf() ?? "",
    );
    const policy =
      conversation === undefined
        ? undefined
        : describeConversation(
            conversation,
            this.#runtime.deps.projects.get(conversation.projectId),
            {
              globalLeaderId:
                this.#runtime.deps.globalLeader?.()?.conversationId ?? null,
            },
          );
    // Task-workspace free chats are isolated from task/coordination MCP tools: they must never
    // steer the running task, create new tasks, or change task status.
    if (policy?.mcpTools === "none") {
      return undefined;
    }
    // A turn of a project's context that speaks as no chat (`Engine.speakFor`, a project that has
    // none) is served for the project; a session of no chat and no project has nothing to act for.
    if (
      !conversation &&
      (scope?.projectId === undefined || conversationIdOf() !== null)
    ) {
      throw new Error("The conversation is gone.");
    }
    const taskId = conversation?.taskId;
    const toolContext = {
      agentId,
      conversationId:
        scope === undefined
          ? conversationId
          : (): string | null => scope.chat(),
      ...(scope?.projectId === undefined ? {} : { projectId: scope.projectId }),
      ...(taskId === undefined ? {} : { taskId }),
    };
    const extra = this.#runtime.deps.sessionTools?.(toolContext);
    const hasMemoryReadNow = (): boolean =>
      this.#runtime.deps
        .sessionTools?.(toolContext)
        .tools.some((tool) => tool.name === "memory_read") === true;
    const memoryLogSession = (detail: {
      projectId?: string | null | undefined;
      archivedAt?: number | null | undefined;
      executionConversationId?: string | undefined;
    }): string | undefined => {
      if (!hasMemoryReadNow()) {
        return undefined;
      }
      return this.#runtime.deps.executionMemorySession?.(toolContext, detail);
    };
    const shared = {
      workerRuntime: this.#runtime.dispatch.workerRuntime(),
      board: this.#runtime.records.board,
      agents: this.#runtime.deps.agents,
      projects: this.#runtime.deps.projects,
      conversations: this.#runtime.deps.conversations,
      timeline: this.#runtime.deps.engine.timeline,
      artifacts: this.#runtime.deps.artifacts,
      machineOf: this.#runtime.deps.machineOf,
      pushArtifactToRemote: this.#runtime.deps.pushArtifactToRemote,
      conversationChanged: this.#runtime.deps.conversationChanged,
      primary: this.#runtime.deps.primary,
      machineName: (machineId: string | null | undefined): string =>
        this.#machineName(machineId),
      machineOnline: (machineId: string): boolean =>
        this.#runtime.placement.onThisHost(machineId) ||
        this.#runtime.deps.ssh?.standing(machineId) === "online",
      runtimeOnly: (id: string): boolean => this.#runtime.deps.bindings.has(id),
      hosts: (): HostInfo[] => [
        {
          id: this.#runtime.deps.primary.id,
          name: this.#runtime.deps.primary.name,
          online: true,
        },
        ...(this.#runtime.deps.ssh?.list() ?? []).map((record) => ({
          id: record.machineId,
          name: this.#machineName(record.machineId),
          online:
            this.#runtime.deps.ssh?.standing(record.machineId) === "online",
        })),
      ],
      hostRuntimes: this.#runtime.deps.hostRuntimes,
      agentOf: this.#runtime.deps.agents.get.bind(this.#runtime.deps.agents),
      proposals: this.#runtime.proposals,
      memoryLogSession,
      ...(this.#runtime.deps.globalLeader === undefined
        ? {}
        : { globalLeader: this.#runtime.deps.globalLeader }),
    };
    const swarms = this.#runtime.deps.swarms;
    const isTaskSession = taskId !== undefined && taskId !== "";
    const taskRecord = isTaskSession
      ? this.#runtime.records.board.find(taskId)
      : undefined;
    const taskProject =
      taskRecord?.projectId !== null && taskRecord?.projectId !== undefined
        ? this.#runtime.deps.projects.get(taskRecord.projectId)
        : undefined;
    const isSwarmCoordinator =
      isTaskSession &&
      swarms !== undefined &&
      conversation !== undefined &&
      taskRecord !== undefined &&
      isActiveSwarmTask(taskRecord) &&
      !this.#runtime.records.board.isPlan(taskRecord.id) &&
      !this.#runtime.records.board.isBugReviewTask(taskRecord.id) &&
      taskProject !== undefined &&
      !taskProject.archived &&
      executorOf(taskRecord) === agentId;
    const isSwarmWorker =
      !isTaskSession &&
      conversation !== undefined &&
      conversation.swarmId !== undefined &&
      conversation.swarmId !== "";
    const isActiveSwarmWorker =
      isSwarmWorker &&
      swarms !== undefined &&
      swarms.isSwarmWorkerConversation(conversation.id);

    let baseTools: ReturnType<typeof taskTools> = [];
    if (isTaskSession) {
      const rawTaskTools = taskTools(
        {
          ...shared,
          runner: this.#runtime.execution.runner,
          questions: this.#runtime.execution.questions,
          messageGuard: this.#runtime.dispatch.messageGuard,
          turnOrchestration: (id, runId) =>
            resolveTaskTurnOrchestration(
              {
                store: this.#runtime.deps.store,
                timeline: this.#runtime.deps.engine.timeline,
                runs: this.#runtime.records.runs,
                taskChatId: (tid) =>
                  this.#runtime.deps.conversations.taskChatId(tid),
              },
              id,
              runId,
            ),
          replyMessageOf: (a, c) => this.#runtime.deps.engine.writingIn(c, a),
          deliverToLeader: (input) => {
            this.#runtime.execution.leaderReports.enqueue({
              ...input,
              agentId,
            });
          },
          proposalConversation: (id, agent, projectId) =>
            this.#proposalConversation(id, agent, projectId),
        },
        { agentId, taskId },
      );
      baseTools =
        taskRecord?.executionMode === "swarm"
          ? rawTaskTools.filter((tool) => tool.name !== "draft_task")
          : rawTaskTools;
    } else if (isSwarmWorker) {
      // Swarm workers coordinate exclusively via `swarm_*` (and artifacts while active),
      // never falling through to `conversationTools` even after being killed or retired.
      baseTools = isActiveSwarmWorker
        ? sessionArtifactTools(
            {
              ...shared,
              runner: this.#runtime.execution.runner,
            },
            {
              role: "chat",
              agentId,
              conversation: () => conversation,
              project: () =>
                this.#runtime.deps.projects.get(conversation.projectId),
              replyMessageOf: this.#runtime.deps.turnOf,
            },
          )
        : [];
    } else {
      baseTools = conversationTools(
        {
          ...shared,
          schedules: this.#runtime.requireServices().schedules,
          now: this.#runtime.deps.now,
          runner: this.#runtime.execution.runner,
          sessionLocator: {
            machineHome: (machineId) =>
              this.#runtime.deps.store.readValue(
                sqlNullableText,
                "SELECT home FROM machine WHERE id = ?",
                machineId,
              ) ?? null,
            sessionOf: (sessionId) =>
              this.#runtime.deps.sessions.get(sessionId),
            probeNativeFile: this.#runtime.deps.sessions.probeNativeFile.bind(
              this.#runtime.deps.sessions,
            ),
            tempSessionCount: (id) =>
              Number(
                this.#runtime.deps.store.value(
                  "SELECT COUNT(*) FROM conversation WHERE workspace_task_id = ?",
                  id,
                ) ?? 0,
              ),
          },
          assigneeFits: this.#conversationAssigneeFits.bind(this),
          inbox: this.#runtime.execution.inbox,
          waitingOnUser: (taskIds) =>
            this.#runtime.execution.inbox.waitingOnUser(taskIds),
          ...(this.#runtime.deps.turnOf === undefined
            ? {}
            : { turnOf: this.#runtime.deps.turnOf }),
          turnChainDepth: (a, c) =>
            resolveConversationTurnChainDepth(
              {
                store: this.#runtime.deps.store,
                timeline: this.#runtime.deps.engine.timeline,
                turnOf: this.#runtime.deps.turnOf,
              },
              a,
              c,
            ),
          onLeaderReadFullTask: (detail) =>
            this.#runtime.execution.leaderReports.onRead(detail),
          collab: this.#runtime.requireServices().collaboration,
          enableSwarm: this.#runtime.enableTaskSwarm.bind(this.#runtime),
        },
        {
          agentId,
          conversationId:
            scope === undefined
              ? (conversationId ?? "")
              : (): string | null => scope.chat(),
          ...(scope?.projectId === undefined
            ? {}
            : { projectId: scope.projectId }),
          request: () => scope?.request() ?? null,
        },
      );
    }
    const tools =
      swarms !== undefined && (isSwarmCoordinator || isActiveSwarmWorker)
        ? [
            ...baseTools,
            ...swarmTools(swarms, {
              conversationId: conversationIdOf,
              agentId,
            }),
          ]
        : baseTools;
    if (
      isSwarmWorker &&
      !isActiveSwarmWorker &&
      tools.length === 0 &&
      (extra?.tools.length ?? 0) === 0
    ) {
      return undefined;
    }
    const roundBudget = leaderBudget(
      this.#runtime,
      agentId,
      taskId,
      conversationIdOf,
    );
    const server = await this.#runtime.dispatch.sessionTools.serve({
      tools,
      extra,
      roundBudget,
      worker: isTaskSession,
      swarmWorker: isSwarmWorker,
      artifacts: this.#runtime.deps.artifacts !== undefined,
    });
    return server;
  }
}
