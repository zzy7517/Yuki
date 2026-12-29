/**
 * Setsuna runtime adapter bridging `SwarmService` to Setsuna's conversations,
 * `Engine`, `Agents`, `RuntimeBindings`, `Sessions`, `Projects`, and working copies.
 */
import {
  isAgentRuntime,
  type AgentFields,
  type BoardTaskStatus,
  type MachinePlaceOp,
  type TaskExecutionMode,
} from "@yuki/client-contracts";
import { scopedModel, type AgentSnapshot, type Agents } from "../agents";
import type {
  ConversationRecord,
  Conversations,
  MessageRecord,
  Timeline,
} from "../conversations/store";
import {
  effectiveDirectoriesOf,
  type DirectoryRecord,
  type ProjectRecord,
  type Projects,
} from "../projects";
import { resolveAssignee } from "../tasks/assignee";
import { stripRuntimeModelPrefix } from "./core";
import {
  resolvePathAgainst,
  validateContainedCwd,
  validateLocalCwd,
} from "./store";
import { isActiveSwarmTask, resolveTaskExecutionCwd } from "./task-policy";
import {
  SwarmError,
  type SwarmBlockedKind,
  type SwarmConversationInspection,
  type SwarmDeliveryPayload,
  type SwarmMemberProbe,
  type SwarmRuntimeAdapter,
  type SwarmStartChatInput,
  type SwarmStartChatResult,
  type SwarmWorkingCopyInput,
  type SwarmWorkingCopyResult,
} from "./types";
import {
  prepareSwarmWorkingCopy,
  type PrepareSwarmWorkingCopyDeps,
  type SwarmBranchPrefixHook,
  type SwarmWorkingCopyMachine,
} from "./working-copy";

const ACTIVITY_MAX_UNITS = 200;
const WS_RUN_RE = /\s+/gu;
const ABORT_FAILURE_CODES = new Set([
  "aborted",
  "stopped",
  "cancelled",
  "canceled",
  "user_stopped",
  "user_aborted",
]);
const QUOTA_FAILURE_RE =
  /quota|rate[_\s-]?limit|usage[_\s-]?limit|billing|insufficient[_\s-]?credit/iu;
const DISCONNECTED_FAILURE_RE =
  /runtime[_\s-]?exited|disconnected|unavailable|machine[_\s-]?offline|not[_\s-]?logged[_\s-]?in|auth/iu;

export type SwarmAdapterPlaceOp = Extract<
  MachinePlaceOp,
  { op: "mkdir" | "resolve" }
>;

export interface SwarmAdapterMachine extends SwarmWorkingCopyMachine {
  readonly realpath: (raw: string) => Promise<string | null>;
}

export type SwarmAdapterMachineOf = (machineId: string) => SwarmAdapterMachine;

export interface SwarmResolveCwdInput {
  readonly rawCwd: string;
  readonly machineId: string;
  readonly conversationId: string;
  readonly taskId?: string | null | undefined;
  readonly projectId: string | null;
  readonly swarmCwd: string | null;
  readonly anchorCwd: string | null;
}

export interface SwarmAdapterTaskRecord {
  readonly id: string;
  readonly status: BoardTaskStatus;
  readonly executionMode: TaskExecutionMode;
  readonly archivedAt: number | null;
  readonly assigneeAgent: string | null;
  readonly modelOverride?: string | null | undefined;
  readonly createdBy: { readonly agentId: string | null };
  readonly projectId: string | null;
  readonly layerMachineId?: string | undefined;
  readonly workspaces: readonly {
    readonly directoryId: string;
    readonly path: string | null;
  }[];
}

export interface SwarmAdapterTasksBridge {
  readonly get: (taskId: string) => SwarmAdapterTaskRecord | undefined;
  readonly waitingForQuestion: (taskId: string) => boolean;
  readonly hasOpenExecutorRun: (taskId: string) => boolean;
  readonly deliverCoordinator: (
    taskId: string,
    conversationId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ) => boolean;
  readonly setModelOverride?:
    | ((taskId: string, model: string | null) => void)
    | undefined;
  readonly onSwarmReopened?: ((taskId: string) => void) | undefined;
  readonly isPlan?: ((taskId: string) => boolean) | undefined;
  readonly isBugReviewTask?: ((taskId: string) => boolean) | undefined;
}

export interface SetsunaSwarmAdapterDeps {
  readonly bloodTasks?: PrepareSwarmWorkingCopyDeps["bloodTasks"];
  readonly dataDir: string;
  readonly primary: { readonly id: string };
  readonly store: {
    run(sql: string, ...params: unknown[]): unknown;
  };
  readonly tasks?: SwarmAdapterTasksBridge | undefined;
  readonly engine: {
    isLaneBusy(conversationId: string, agentId: string): boolean;
    deliver(
      conversationId: string,
      agentId: string,
      row: { text: string; data: Record<string, unknown> },
      commitDelivery?: (system: MessageRecord) => void,
    ): { row: MessageRecord; reply: MessageRecord } | undefined;
    stop(conversationId: string): Promise<unknown>;
    readonly questions: {
      pending(): readonly {
        readonly conversationId?: string | null | undefined;
      }[];
    };
  };
  readonly conversations: Pick<
    Conversations,
    "get" | "create" | "update" | "participant"
  >;
  readonly timeline: Pick<Timeline, "active" | "window">;
  readonly agents: Pick<Agents, "get" | "list" | "ensureHome">;
  readonly projects: Pick<
    Projects,
    "get" | "requirePrimary" | "directoriesOnMachine"
  >;
  readonly sessions: {
    releaseIdleConversation(conversationId: string): Promise<void>;
  };
  readonly bindings: {
    resolve(input: Partial<AgentFields>): Promise<{ readonly id: string }>;
  };
  readonly machineOf: SwarmAdapterMachineOf;
  readonly sshOnline?: ((machineId: string) => boolean) | undefined;
  readonly branchPrefix?: SwarmBranchPrefixHook | undefined;
  /** Publishes newly created worker conversations so clients see them immediately. */
  readonly onConversationCreated?:
    | ((conversationId: string) => void)
    | undefined;
  /** Notifies clients when a worker conversation's metadata/archive state changes. */
  readonly onConversationChanged?:
    | ((conversationIds: readonly string[]) => void)
    | undefined;
}

function clipActivity(raw: string): string {
  const collapsed = raw.replaceAll(WS_RUN_RE, " ").trim();
  if (collapsed.length <= ACTIVITY_MAX_UNITS) {
    return collapsed;
  }
  const budget = ACTIVITY_MAX_UNITS - 1;
  let end = 0;
  while (end < collapsed.length) {
    const cp = collapsed.codePointAt(end);
    if (cp === undefined) {
      break;
    }
    const width = cp >= 0x1_00_00 ? 2 : 1;
    if (end + width > budget) {
      break;
    }
    end += width;
  }
  return `${collapsed.slice(0, end)}…`;
}

function requireScopedModel(agent: AgentSnapshot, rawModel: string): string {
  const scoped = normalizeScopedModel(agent.runtime, rawModel);
  let validated: string | undefined = undefined;
  try {
    validated = scopedModel(agent, scoped);
  } catch (error: unknown) {
    if (error instanceof SwarmError) {
      throw error;
    }
    throw new SwarmError(
      400,
      "bad_model",
      error instanceof Error ? error.message : "invalid model name",
    );
  }
  if (validated === undefined) {
    throw new SwarmError(400, "bad_model", "invalid model name");
  }
  return validated;
}

function tryScopedModel(
  agent: AgentSnapshot,
  rawModel: string,
): string | undefined {
  try {
    return scopedModel(agent, normalizeScopedModel(agent.runtime, rawModel));
  } catch {
    return undefined;
  }
}

function normalizeScopedModel(runtime: string, rawModel: string): string {
  const trimmed = rawModel.trim();
  const prefix = `${runtime}:`;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

function extractActivityFromEntry(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return null;
  }
  const fields = new Map<string, unknown>(Object.entries(entry));
  for (const key of ["title", "label", "tool", "name", "summary"]) {
    const value = fields.get(key);
    if (typeof value === "string" && value.trim() !== "") {
      return clipActivity(value);
    }
  }
  return null;
}

function extractRowActivity(row: MessageRecord): string | null {
  const activity = row.data.activity;
  if (Array.isArray(activity) && activity.length > 0) {
    for (let i = activity.length - 1; i >= 0; i -= 1) {
      const label = extractActivityFromEntry(activity[i]);
      if (label !== null) {
        return label;
      }
    }
  }
  const process = row.data.process;
  if (Array.isArray(process) && process.length > 0) {
    for (let i = process.length - 1; i >= 0; i -= 1) {
      const label = extractActivityFromEntry(process[i]);
      if (label !== null) {
        return label;
      }
    }
  }
  if (row.text.trim() !== "") {
    const lines = row.text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const tail = lines.at(-1);
    if (tail !== undefined && tail !== "") {
      return clipActivity(tail);
    }
  }
  return null;
}

function classifyFailureBlockedKind(
  row: MessageRecord,
  hasActiveSession: boolean,
): SwarmBlockedKind | undefined {
  const rawCode = typeof row.data.code === "string" ? row.data.code.trim() : "";
  const normalizedCode = rawCode.toLowerCase();
  if (normalizedCode !== "" && ABORT_FAILURE_CODES.has(normalizedCode)) {
    return undefined;
  }
  const rawError =
    typeof row.data.error === "string" ? row.data.error.trim() : "";
  const structured = `${rawCode} ${rawError}`.trim();
  if (structured === "") {
    return undefined;
  }

  if (normalizedCode === "quota" || QUOTA_FAILURE_RE.test(structured)) {
    return "usage_limit";
  }
  if (
    normalizedCode === "unavailable" ||
    normalizedCode === "machine_offline" ||
    (!hasActiveSession && DISCONNECTED_FAILURE_RE.test(structured))
  ) {
    return "disconnected";
  }
  return undefined;
}

function resolveConversationDirectories(
  conv: ConversationRecord,
  project: ProjectRecord,
  machineId: string,
  projects: Pick<Projects, "directoriesOnMachine">,
): DirectoryRecord[] {
  if (project.mode === "git") {
    const bound = projects.directoriesOnMachine(project.id, machineId);
    if (bound.length > 0) {
      return bound;
    }
  }
  const all = effectiveDirectoriesOf(project);
  if (conv.directoryIds.length === 0) {
    return all;
  }
  const byId = new Map(all.map((dir) => [dir.id, dir]));
  const matched: DirectoryRecord[] = [];
  for (const dirId of conv.directoryIds) {
    const found = byId.get(dirId);
    if (found !== undefined) {
      matched.push(found);
    }
  }
  return matched.length > 0 ? matched : all;
}

function taskExecutorOf(
  task: SwarmAdapterTaskRecord | undefined,
): string | null {
  if (task === undefined) {
    return null;
  }
  if (task.assigneeAgent !== null && task.assigneeAgent !== "") {
    return task.assigneeAgent;
  }
  return task.createdBy.agentId;
}

function effectiveModelOverrideOf(
  conv: ConversationRecord | undefined,
  task: SwarmAdapterTaskRecord | undefined,
): string | undefined {
  if (task !== undefined) {
    return task.modelOverride !== undefined &&
      task.modelOverride !== null &&
      task.modelOverride !== ""
      ? task.modelOverride
      : undefined;
  }
  return conv?.modelOverride !== undefined && conv.modelOverride !== ""
    ? conv.modelOverride
    : undefined;
}

/** Setsuna host adapter implementing `SwarmRuntimeAdapter`. */
export class SetsunaSwarmAdapter implements SwarmRuntimeAdapter {
  readonly #deps: SetsunaSwarmAdapterDeps;

  constructor(deps: SetsunaSwarmAdapterDeps) {
    this.#deps = deps;
  }

  taskStatus(taskId: string): BoardTaskStatus | undefined {
    return this.#deps.tasks?.get(taskId)?.status;
  }

  onSwarmReopened(taskId: string): void {
    this.#deps.tasks?.onSwarmReopened?.(taskId);
  }

  canSwarm(
    conversationId: string,
    owner?: { taskId: string } | { swarmId: string },
  ): boolean {
    const conv = this.#deps.conversations.get(conversationId);
    if (
      conv === undefined ||
      conv.archived ||
      (owner !== undefined &&
        ("taskId" in owner
          ? conv.taskId !== owner.taskId
          : conv.swarmId !== owner.swarmId))
    ) {
      return false;
    }
    const project = this.#deps.projects.get(conv.projectId);

    // 1. Task Swarm Coordinator (`scope === "task"` on an active Swarm leaf task).
    if (conv.taskId !== undefined && conv.taskId !== "") {
      const task = this.#deps.tasks?.get(conv.taskId);
      if (
        task === undefined ||
        !isActiveSwarmTask(task) ||
        this.#deps.tasks?.isPlan?.(task.id) === true ||
        this.#deps.tasks?.isBugReviewTask?.(task.id) === true
      ) {
        return false;
      }
      if (project === undefined || project.archived) {
        return false;
      }
      const executorId = taskExecutorOf(task);
      if (executorId === null || executorId === "") {
        return false;
      }
      const agent = this.#deps.agents.get(executorId);
      return agent !== undefined && agent.systemRole === null;
    }

    // 2. Active Swarm worker conversation (`conversation.swarmId` stamped at spawn).
    if (conv.swarmId !== undefined && conv.swarmId !== "") {
      if (project?.archived === true) {
        return false;
      }
      const agentId = conv.stewardId;
      if (agentId === null || agentId === "") {
        return false;
      }
      const agent = this.#deps.agents.get(agentId);
      return agent !== undefined && agent.systemRole === null;
    }

    // 3. Ordinary chats cannot start or participate in Swarm mode (ADR-0014).
    return false;
  }

  inspectConversation(
    conversationId: string,
  ): SwarmConversationInspection | undefined {
    const conv = this.#deps.conversations.get(conversationId);
    if (conv === undefined) {
      return undefined;
    }
    const taskId =
      conv.taskId !== undefined && conv.taskId !== "" ? conv.taskId : undefined;
    const task =
      taskId !== undefined ? this.#deps.tasks?.get(taskId) : undefined;
    const fallbackRecipient = conv.ownContext
      ? conv.stewardId
      : (conv.directAgentId ?? conv.stewardId);
    const agentId = taskExecutorOf(task) ?? fallbackRecipient;
    if (agentId === null || agentId === "") {
      return undefined;
    }
    const agent = this.#deps.agents.get(agentId);
    if (agent === undefined) {
      return undefined;
    }
    const machineId = agent.machineId ?? this.#deps.primary.id;
    const project = this.#deps.projects.get(conv.projectId);
    let cwd: string | null =
      task !== undefined
        ? resolveTaskExecutionCwd(
            task,
            this.#deps.primary.id,
            this.#deps.dataDir,
          )
        : null;
    if (cwd === null && project !== undefined) {
      const dirs = resolveConversationDirectories(
        conv,
        project,
        machineId,
        this.#deps.projects,
      );
      cwd = dirs[0]?.path ?? null;
    }
    const effectiveModel = stripRuntimeModelPrefix(
      agent.runtime,
      effectiveModelOverrideOf(conv, task) ?? agent.model,
    );
    return {
      agentId: agent.id,
      runtime: agent.runtime,
      model: effectiveModel,
      machineId,
      cwd,
      projectId: project?.kind === "project" ? project.id : null,
      ...(taskId !== undefined ? { taskId } : {}),
    };
  }

  probeMember(conversationId: string, agentId: string): SwarmMemberProbe {
    const conv = this.#deps.conversations.get(conversationId);
    const agent = this.#deps.agents.get(agentId);
    const machineId = agent?.machineId ?? this.#deps.primary.id;
    const machineOnline =
      machineId === this.#deps.primary.id ||
      (this.#deps.sshOnline?.(machineId) ?? true);

    if (conv === undefined || conv.archived || agent === undefined) {
      return {
        exists: conv !== undefined && !conv.archived,
        archived: conv?.archived === true,
        machineOnline,
        agentExists: agent !== undefined,
        laneBusy: false,
        hasActiveSession: false,
        hasCompletedTurn: false,
        status: "missing",
      };
    }

    const isTaskCoord = conv.taskId !== undefined && conv.taskId !== "";
    const task = isTaskCoord
      ? this.#deps.tasks?.get(conv.taskId ?? "")
      : undefined;
    if (isTaskCoord && (task === undefined || task.archivedAt !== null)) {
      return {
        exists: false,
        archived: task?.archivedAt !== null,
        machineOnline,
        agentExists: true,
        laneBusy: false,
        hasActiveSession: false,
        hasCompletedTurn: false,
        status: "missing",
      };
    }

    if (!machineOnline) {
      return {
        exists: true,
        archived: false,
        machineOnline: false,
        agentExists: true,
        laneBusy: false,
        hasActiveSession: false,
        hasCompletedTurn: false,
        status: "blocked",
        blockedKind: "disconnected",
      };
    }

    const activeRows = this.#deps.timeline
      .active(conversationId)
      .filter((row) => row.agentId === agentId);
    const laneBusy = this.#deps.engine.isLaneBusy(conversationId, agentId);

    const waitingRow = activeRows.find(
      (row) => row.status === "waiting_for_input",
    );
    if (
      waitingRow !== undefined ||
      (task !== undefined &&
        this.#deps.tasks?.waitingForQuestion(task.id) === true)
    ) {
      const hasAsk =
        (task !== undefined &&
          this.#deps.tasks?.waitingForQuestion(task.id) === true) ||
        this.#deps.engine.questions
          .pending()
          .some((question) => question.conversationId === conversationId);
      return {
        exists: true,
        archived: false,
        machineOnline: true,
        agentExists: true,
        laneBusy: true,
        hasActiveSession: true,
        hasCompletedTurn: false,
        status: "blocked",
        blockedKind: hasAsk ? "ask" : "approve",
        activity:
          waitingRow !== undefined ? extractRowActivity(waitingRow) : null,
      };
    }

    const openTaskExec =
      task !== undefined &&
      this.#deps.tasks?.hasOpenExecutorRun(task.id) === true;
    if (openTaskExec || laneBusy || activeRows.length > 0) {
      const latestActive = activeRows.at(-1);
      return {
        exists: true,
        archived: false,
        machineOnline: true,
        agentExists: true,
        laneBusy: true,
        hasActiveSession: true,
        hasCompletedTurn: false,
        status: "working",
        activity:
          latestActive !== undefined ? extractRowActivity(latestActive) : null,
      };
    }

    const participant = this.#deps.conversations.participant(
      conversationId,
      agentId,
    );
    const hasActiveSession =
      participant?.sessionId !== null &&
      participant?.sessionId !== undefined &&
      participant.sessionId !== "";

    const recent = this.#deps.timeline.window(conversationId, 10).messages;
    let latestReply: MessageRecord | undefined = undefined;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const candidate = recent[i];
      if (
        candidate !== undefined &&
        candidate.author === "agent" &&
        candidate.agentId === agentId
      ) {
        latestReply = candidate;
        break;
      }
    }

    const hasCompletedTurn = latestReply !== undefined;
    if (latestReply !== undefined && latestReply.status === "failed") {
      const blockedKind = classifyFailureBlockedKind(
        latestReply,
        hasActiveSession,
      );
      if (blockedKind !== undefined) {
        return {
          exists: true,
          archived: false,
          machineOnline: true,
          agentExists: true,
          laneBusy: false,
          hasActiveSession,
          hasCompletedTurn: true,
          status: "blocked",
          blockedKind,
        };
      }
    }

    // An eager or `backlog` Task Swarm Coordinator has not run its first turn yet,
    // but its execution chat already exists and is ready to wake — report `"idle"`
    // (`"waiting"`), never `"missing"` (`"starting"` / `"stopped"`).
    if (!isTaskCoord && !hasActiveSession && !hasCompletedTurn) {
      return {
        exists: true,
        archived: false,
        machineOnline: true,
        agentExists: true,
        laneBusy: false,
        hasActiveSession: false,
        hasCompletedTurn: false,
        status: "missing",
      };
    }

    // Idle-reaped Setsuna sessions resume transparently via nativeId -> stay `"waiting"`.
    return {
      exists: true,
      archived: false,
      machineOnline: true,
      agentExists: true,
      laneBusy: false,
      hasActiveSession,
      hasCompletedTurn,
      status: "idle",
    };
  }

  async createMemberChat(
    input: SwarmStartChatInput,
  ): Promise<SwarmStartChatResult> {
    const parentConv = this.#deps.conversations.get(input.parentConversationId);
    const parentAgent = this.#deps.agents.get(input.parentAgentId);
    if (parentAgent === undefined) {
      throw new SwarmError(
        404,
        "no_member",
        `parent agent "${input.parentAgentId}" not found`,
      );
    }
    const parentMachineId = parentAgent.machineId ?? this.#deps.primary.id;

    let targetAgent: AgentSnapshot = parentAgent;
    let applyModelOverride: string | undefined = undefined;
    const explicitRequestedModel =
      input.requestedModel !== undefined && input.requestedModel.trim() !== ""
        ? input.requestedModel.trim()
        : undefined;
    const parentTask =
      parentConv?.taskId !== undefined && parentConv.taskId !== ""
        ? this.#deps.tasks?.get(parentConv.taskId)
        : undefined;
    const parentModelOverride = effectiveModelOverrideOf(
      parentConv,
      parentTask,
    );

    if (
      input.requestedAssignee !== undefined &&
      input.requestedAssignee.trim() !== ""
    ) {
      const resolvedId = resolveAssignee(
        input.requestedAssignee,
        this.#deps.agents,
      );
      const found =
        resolvedId === undefined
          ? undefined
          : this.#deps.agents.get(resolvedId);
      if (found === undefined || found.systemRole !== null) {
        throw new SwarmError(
          404,
          "no_member",
          `assignee "${input.requestedAssignee}" is not an available agent`,
        );
      }
      const foundMachine = found.machineId ?? this.#deps.primary.id;
      if (foundMachine !== parentMachineId) {
        throw new SwarmError(
          400,
          "machine_mismatch",
          `assignee "${found.name}" runs on a different machine than this swarm`,
        );
      }
      targetAgent = found;
      if (explicitRequestedModel !== undefined) {
        const validated = requireScopedModel(
          targetAgent,
          explicitRequestedModel,
        );
        if (targetAgent.model !== validated) {
          applyModelOverride = validated;
        }
      }
    } else if (
      input.requestedRuntime !== undefined &&
      input.requestedRuntime.trim() !== ""
    ) {
      const runtime = input.requestedRuntime.trim();
      if (!isAgentRuntime(runtime)) {
        throw new SwarmError(
          400,
          "unknown_runtime",
          `unsupported runtime "${runtime}"`,
        );
      }
      let scoped: string | null = null;
      if (explicitRequestedModel !== undefined) {
        const candidate = normalizeScopedModel(runtime, explicitRequestedModel);
        const cut = candidate.indexOf(":");
        if (
          cut <= 0 ||
          candidate.slice(0, cut) !== runtime ||
          candidate.slice(cut + 1).trim() === ""
        ) {
          throw new SwarmError(400, "bad_model", "invalid model name");
        }
        scoped = candidate;
      }
      const bound = await this.#deps.bindings.resolve({
        runtime,
        machineId: parentMachineId,
        model: scoped,
      });
      const resolved = this.#deps.agents.get(bound.id);
      if (resolved === undefined) {
        throw new SwarmError(
          500,
          "binding_missing",
          `resolved runtime binding "${bound.id}" could not be loaded`,
        );
      }
      targetAgent = resolved;
      if (explicitRequestedModel !== undefined) {
        const validated = requireScopedModel(
          targetAgent,
          explicitRequestedModel,
        );
        if (targetAgent.model !== validated) {
          applyModelOverride = validated;
        }
      } else if (
        runtime === parentAgent.runtime &&
        parentModelOverride !== undefined
      ) {
        const inherited = tryScopedModel(targetAgent, parentModelOverride);
        if (inherited !== undefined && targetAgent.model !== inherited) {
          applyModelOverride = inherited;
        }
      }
    } else if (explicitRequestedModel !== undefined) {
      const validated = requireScopedModel(targetAgent, explicitRequestedModel);
      if (
        targetAgent.model !== validated ||
        parentModelOverride === validated
      ) {
        applyModelOverride = validated;
      }
    } else if (parentModelOverride !== undefined) {
      const inherited = tryScopedModel(targetAgent, parentModelOverride);
      if (inherited !== undefined && targetAgent.model !== inherited) {
        applyModelOverride = inherited;
      }
    }

    const targetMachineId = targetAgent.machineId ?? this.#deps.primary.id;
    const parentProject =
      parentConv === undefined
        ? undefined
        : this.#deps.projects.get(parentConv.projectId);

    const agentOf = (id: string): AgentSnapshot | undefined =>
      this.#deps.agents.get(id);

    let created: ConversationRecord | undefined = undefined;
    if (
      parentConv !== undefined &&
      parentProject !== undefined &&
      parentProject.kind === "project"
    ) {
      const dirs = resolveConversationDirectories(
        parentConv,
        parentProject,
        targetMachineId,
        this.#deps.projects,
      );
      if (dirs.length === 0) {
        throw new SwarmError(
          400,
          "no_cwd",
          `project "${parentProject.name}" has no directory bound on machine "${targetMachineId}"`,
        );
      }
      created = this.#deps.conversations.create(
        {
          name: input.memberName,
          agentIds: [targetAgent.id],
          stewardId: targetAgent.id,
          ownContext: true,
          swarmId: input.swarmId,
          directoryIds: dirs.map((dir) => dir.id),
        },
        {
          project: parentProject,
          directories: dirs,
          agentOf,
        },
      );
    } else {
      const homeProject = this.#deps.agents.ensureHome(targetAgent.id);
      const primaryDir = this.#deps.projects.requirePrimary(homeProject);
      created = this.#deps.conversations.create(
        {
          name: input.memberName,
          agentIds: [targetAgent.id],
          stewardId: targetAgent.id,
          ownContext: true,
          swarmId: input.swarmId,
          directoryIds: [primaryDir.id],
        },
        {
          project: homeProject,
          directories: [primaryDir],
          agentOf,
        },
      );
    }

    if (applyModelOverride !== undefined) {
      this.#deps.store.run(
        "UPDATE conversation SET model_override = ? WHERE id = ?",
        applyModelOverride,
        created.id,
      );
    }

    this.#deps.onConversationCreated?.(created.id);

    const effectiveModel = stripRuntimeModelPrefix(
      targetAgent.runtime,
      applyModelOverride ?? targetAgent.model,
    );
    return {
      conversationId: created.id,
      agentId: targetAgent.id,
      runtime: targetAgent.runtime,
      model: effectiveModel,
      machineId: targetMachineId,
    };
  }

  deliverMessage(
    conversationId: string,
    agentId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ): boolean {
    const conv = this.#deps.conversations.get(conversationId);
    if (conv?.taskId !== undefined && conv.taskId !== "") {
      if (this.#deps.tasks === undefined) {
        return false;
      }
      return this.#deps.tasks.deliverCoordinator(
        conv.taskId,
        conversationId,
        payload,
        commitDelivery,
      );
    }
    const placed = this.#deps.engine.deliver(
      conversationId,
      agentId,
      payload,
      commitDelivery === undefined
        ? undefined
        : (): void => {
            commitDelivery();
          },
    );
    return placed !== undefined;
  }

  async stopMemberChat(conversationId: string): Promise<void> {
    try {
      await this.#deps.engine.stop(conversationId);
    } catch {
      // Conversation may already be archived or deleted.
    }
    await this.#deps.sessions.releaseIdleConversation(conversationId);
  }

  archiveMemberChat(conversationId: string): boolean {
    const conv = this.#deps.conversations.get(conversationId);
    if (conv === undefined || conv.archived) {
      return false;
    }
    this.#deps.conversations.update(conversationId, { archived: true });
    this.#deps.onConversationChanged?.([conversationId]);
    return true;
  }

  async switchMemberModel(
    conversationId: string,
    agentId: string,
    model: string,
  ): Promise<{ readonly model: string }> {
    const conv = this.#deps.conversations.get(conversationId);
    if (conv === undefined || conv.archived) {
      throw new SwarmError(
        404,
        "no_chat",
        `conversation "${conversationId}" not found`,
      );
    }
    const agent = this.#deps.agents.get(agentId);
    if (agent === undefined) {
      throw new SwarmError(404, "no_member", `agent "${agentId}" not found`);
    }
    const validated = requireScopedModel(agent, model);
    const taskId =
      conv.taskId !== undefined && conv.taskId !== "" ? conv.taskId : undefined;
    if (taskId !== undefined && this.#deps.tasks?.get(taskId) !== undefined) {
      if (this.#deps.tasks.setModelOverride !== undefined) {
        this.#deps.tasks.setModelOverride(taskId, validated);
      } else {
        this.#deps.store.run(
          "UPDATE task SET model_override = ? WHERE id = ?",
          validated,
          taskId,
        );
      }
    } else {
      this.#deps.store.run(
        "UPDATE conversation SET model_override = ? WHERE id = ?",
        validated,
        conversationId,
      );
    }
    await this.#deps.sessions.releaseIdleConversation(conversationId);
    this.#deps.onConversationChanged?.([conversationId]);

    return {
      model: stripRuntimeModelPrefix(agent.runtime, validated) ?? model,
    };
  }

  /** Validate and canonicalize an explicit `cwd` against the swarm's allowed project roots. */
  async resolveAllowedCwd(input: SwarmResolveCwdInput): Promise<string> {
    if (input.rawCwd.includes("\0")) {
      throw new SwarmError(
        403,
        "bad_cwd",
        "working directory contains invalid characters",
      );
    }
    const allowedRoots = this.#allowedCwdRoots(input);
    const trustedTaskWorkspaceRoots = this.#trustedTaskWorkspaceRoots(input);
    const isPrimary =
      input.machineId === "" || input.machineId === this.#deps.primary.id;
    if (isPrimary) {
      return validateLocalCwd({
        rawCwd: input.rawCwd,
        dataDir: this.#deps.dataDir,
        allowedRoots,
        trustedTaskWorkspaceRoots,
        anchorCwd: input.anchorCwd,
      });
    }

    const machine = this.#deps.machineOf(input.machineId);
    const rules = await machine.rules();
    const flavor = rules.flavor;
    const trimmed = input.rawCwd.trim();
    if (trimmed === "") {
      throw new SwarmError(403, "bad_cwd", "working directory cannot be empty");
    }

    let resolved = rules.resolve(trimmed);
    if (
      !resolved.ok &&
      resolved.failure.code === "not_absolute" &&
      input.anchorCwd !== null &&
      input.anchorCwd !== ""
    ) {
      const resolvedAnchor = rules.resolve(input.anchorCwd);
      if (resolvedAnchor.ok) {
        resolved = rules.resolve(
          resolvePathAgainst(resolvedAnchor.path, trimmed, flavor),
        );
      }
    }
    if (!resolved.ok) {
      throw new SwarmError(
        403,
        "bad_cwd",
        "working directory is not a valid path on this machine",
      );
    }

    const resolveRoots = (rawRoots: readonly string[]): string[] => {
      const out: string[] = [];
      for (const rawRoot of rawRoots) {
        if (rawRoot.includes("\0")) {
          continue;
        }
        const cleanRoot = rawRoot.trim();
        if (cleanRoot === "") {
          continue;
        }
        const normalizedRoot = rules.resolve(cleanRoot);
        if (normalizedRoot.ok) {
          out.push(normalizedRoot.path);
        }
      }
      return out;
    };

    const remoteDataDir = rules.join(rules.home, ".yuki-remote");
    return validateContainedCwd({
      candidate: resolved.path,
      flavor,
      dataDir: remoteDataDir,
      allowedRoots: resolveRoots(allowedRoots),
      trustedRoots: resolveRoots(trustedTaskWorkspaceRoots),
      resolveRealDirectory: async (target) => {
        const real = await machine.realpath(target);
        return real;
      },
    });
  }

  #trustedTaskWorkspaceRoots(input: SwarmResolveCwdInput): string[] {
    const conv = this.#deps.conversations.get(input.conversationId);
    const resolvedTaskId =
      input.taskId !== undefined && input.taskId !== null && input.taskId !== ""
        ? input.taskId
        : conv?.taskId;
    if (resolvedTaskId === undefined || resolvedTaskId === "") {
      return [];
    }
    const task = this.#deps.tasks?.get(resolvedTaskId);
    if (task === undefined) {
      return [];
    }
    const roots: string[] = [];
    const seen = new Set<string>();
    const addRoot = (dirPath: string | null | undefined): void => {
      if (dirPath !== null && dirPath !== undefined && dirPath.trim() !== "") {
        const clean = dirPath.trim();
        if (!seen.has(clean)) {
          seen.add(clean);
          roots.push(clean);
        }
      }
    };
    addRoot(
      resolveTaskExecutionCwd(task, this.#deps.primary.id, this.#deps.dataDir),
    );
    for (const workspace of task.workspaces) {
      addRoot(workspace.path);
    }
    return roots;
  }

  #allowedCwdRoots(input: SwarmResolveCwdInput): string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    const addRoot = (dirPath: string | null | undefined): void => {
      if (dirPath !== null && dirPath !== undefined && dirPath.trim() !== "") {
        const clean = dirPath.trim();
        if (!seen.has(clean)) {
          seen.add(clean);
          roots.push(clean);
        }
      }
    };

    const conv = this.#deps.conversations.get(input.conversationId);
    const project =
      (input.projectId !== null
        ? this.#deps.projects.get(input.projectId)
        : undefined) ??
      (conv !== undefined
        ? this.#deps.projects.get(conv.projectId)
        : undefined);
    const targetMachineId =
      input.machineId !== "" ? input.machineId : this.#deps.primary.id;

    if (project !== undefined) {
      for (const dir of this.#deps.projects.directoriesOnMachine(
        project.id,
        targetMachineId,
      )) {
        addRoot(dir.path);
      }
      for (const dir of effectiveDirectoriesOf(project)) {
        if (dir.machineId === targetMachineId) {
          addRoot(dir.path);
        }
      }
    }
    addRoot(input.swarmCwd);
    return roots;
  }

  async prepareWorkingCopy(
    input: SwarmWorkingCopyInput,
  ): Promise<SwarmWorkingCopyResult> {
    const result = await prepareSwarmWorkingCopy(input, {
      bloodTasks: this.#deps.bloodTasks,
      dataDir: this.#deps.dataDir,
      primaryMachineId: this.#deps.primary.id,
      machineOf: this.#deps.machineOf,
      ...(this.#deps.branchPrefix !== undefined
        ? { branchPrefix: this.#deps.branchPrefix }
        : {}),
    });
    return result;
  }
}
