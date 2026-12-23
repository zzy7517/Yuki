/*
 * The executor's tools, served to its runtime over MCP (`serveMcpTools`, oar): how an agent that
 * works on a task says how it is going and that it is done.
 *
 * The words a model reads carry the discipline, and the rules are the board's (`board.ts`), not
 * these's.
 *
 * - A tool is an oar host tool (a name, a description, a JSON schema and what a call does); the
 *   model sees each under the server's name (`mcp__yuki__finish_task`).
 * - A server of its own for each task session, since a call says neither which session nor which
 *   run made it: the tools made for a session speak for that session's agent on that session's
 *   task, and which tools those are is by who the agent is to the task (`taskTools`): the
 *   executor's (`runTools`) or a reviewer's (`reviewTools`). Which run of the task the session is
 *   working on is asked at each call: a session outlives its runs, since a comment that arrives
 *   later wakes another one in the same session.
 * - The branch is `yuki/task-<N>`.
 * - The tools that write do so only for a run that is going of its own will. One that was stopped
 *   (its task made done, cancelled or archived; its agent deleted) is in its last turn for a
 *   moment yet, and what the model says in it is not written.
 * - `draft_task` and `create_subtask` are here: an executor proposes work that leaves the task,
 *   and the user confirms it (`drafts.ts`, `tasks.confirmDraft`). The user's
 *   `tasks.createTasksDirectly` setting is the one exception, and it is the user's: what they would
 *   confirm, the board makes at once (`proposals.ts`). The tools of a session that is an agent in a
 *   conversation are `conversation-tools.ts`, which reads a task with this file's `readingTool`.
 * - `ask_user` ends the run and stores a durable question. An executor can also ask
 *   through a supported runtime and continue the same turn. Reviewers cannot ask.
 * - Nothing is said of published artifacts, in a description or on a timeline: this host has none.
 */
import { YUKI_MCP_BRIDGE_NAME } from "@yuki/runtimes";
import {
  workerProperties,
  withSkills,
  type WorkerRuntime,
} from "./worker-runtime";
import type {
  BoardTaskView,
  TaskActivityView,
  TaskActor,
  TaskDependencyView,
  TaskDraftData,
  TaskRefView,
} from "@yuki/client-contracts";
import {
  archivedEntry,
  dependencyEntry,
  executorProgressData,
  workerMessageData,
  parentEntry,
  statusEntry,
  subtaskEntry,
  titleEntry,
  unarchivedEntry,
} from "@yuki/client-contracts";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import { branchOf } from "@yuki/reposcan";
import type { Agents } from "../agents";
import type { Artifacts } from "../artifacts";
import { artifactTools } from "../artifacts/tools";
import type { Conversations, Timeline } from "../conversations/store";
import type { MachineOf } from "../machine-work";
import { resolveAssignee } from "./assignee";
import type { TaskBoard } from "./board";
import { ARCHIVED_RULE, archivedNote, archivedSaid } from "./archived";
import {
  collectKnownHosts,
  effectiveTaskMachineId,
  formatAgentsList,
  formatProjectMachineWhere,
  formatProjectsList,
  listHostRuntimesTool,
  resolveCodeProject,
  whyAgentIneligibleForProject,
  type DiscoveryProjects,
  type HostInfo,
  type HostRuntimesReader,
} from "./discovery";
import {
  ASK_CONTEXT_MAX,
  ASK_OPTION_MAX,
  ASK_OPTIONS_MAX,
  ASK_QUESTION_MAX,
  refuseOversizedAsk,
  type TaskQuestions,
} from "./questions";
import {
  proposalSaid,
  proposedDescription,
  rejectWorkspaceArg,
  requireNoDuplicate,
  type TaskProposals,
} from "./proposals";
import type { TaskRunner } from "./runner";
import { workable } from "./status";
import { executorOf, type TaskRecord } from "./store";
import {
  WORKER_MESSAGE_MAX_BODY_BYTES,
  type WorkerMessageGuard,
} from "./worker-messages";

/** Maximum ancestor depth allowed when delegating a subtask across projects. */
export const MAX_CROSS_PROJECT_DELEGATION_DEPTH = 4;

/** The MCP server the task tools are served under: what a runtime builds its spellings from. */
export const TOOLS_SERVER = YUKI_MCP_BRIDGE_NAME;

/**
 * What the tools that read the board need: the board's rules, and a name for an agent. Kept apart
 * from the rest so a session that only reads (a chat's, `conversation-tools.ts`) reads a task the
 * same way an executor does.
 */
interface TaskReadingDeps {
  board: Pick<TaskBoard, "find" | "detail" | "activity" | "list">;
  agentOf: (agentId: string) => { name: string } | undefined;
  machineName?: ((machineId: string | null | undefined) => string) | undefined;
  machineOnline?: ((machineId: string) => boolean) | undefined;
  projects?: Pick<DiscoveryProjects, "get"> | undefined;
}

/** What the tools need: the board's rules, the runner's, and a name for an agent. */
interface TaskToolDeps extends TaskReadingDeps {
  workerRuntime?: WorkerRuntime;
  artifacts?: Artifacts | undefined;
  machineOf?: MachineOf | undefined;
  timeline?: Pick<Timeline, "get" | "setData" | "after"> | undefined;
  pushArtifactToRemote?:
    | ((
        machineId: string,
        cacheFilename: string,
        bytes: Buffer,
      ) => Promise<string | undefined>)
    | undefined;
  conversationChanged?: ((conversationId: string) => void) | undefined;
  replyMessageOf?:
    | ((agentId: string, conversationId: string) => string | undefined)
    | undefined;
  projects?: DiscoveryProjects | undefined;
  agents?: Pick<Agents, "get" | "list" | "statuses"> | undefined;
  conversations?:
    | (Pick<Conversations, "get"> & {
        taskChatId?: Conversations["taskChatId"] | undefined;
      })
    | undefined;
  primary?: { id: string; name: string } | undefined;
  machineName?: ((machineId: string | null | undefined) => string) | undefined;
  machineOnline?: ((machineId: string) => boolean) | undefined;
  runtimeOnly?: ((id: string) => boolean) | undefined;
  hosts?: (() => readonly HostInfo[]) | undefined;
  hostRuntimes?: HostRuntimesReader | undefined;
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  occupied?:
    | (() => readonly {
        projectId: string;
        agentId: string;
        conversationId: string;
      }[])
    | undefined;
  messageGuard?: WorkerMessageGuard | undefined;
  /** Deliver a Worker report or question to the global Leader's door chat and wake it. */
  deliverToLeader?:
    | ((input: { text: string; data: Record<string, unknown> }) => void)
    | undefined;
  /** Authorized L2 memory-log session id (`conv:<id>`) for a task's execution transcript, when `memory_read` is mounted. */
  memoryLogSession?:
    | ((detail: {
        projectId?: string | null | undefined;
        archivedAt?: number | null | undefined;
        executionConversationId?: string | undefined;
      }) => string | undefined)
    | undefined;
  board: Pick<
    TaskBoard,
    | "find"
    | "detail"
    | "activity"
    | "list"
    | "update"
    | "postMessage"
    | "whereTheyWork"
    | "isPlan"
  > & { recordArtifact?: TaskBoard["recordArtifact"] | undefined };
  runner: Pick<
    TaskRunner,
    "workingRunOf" | "requireGoing" | "submit" | "answer"
  >;
  agentOf: (agentId: string) => { name: string } | undefined;
  /**
   * Where a proposal goes: the conversation's timeline, as a draft the user confirms or, when the
   * settings say so, the task itself (`proposals.ts`).
   */
  proposals: Pick<TaskProposals, "write" | "direct">;
  /** The questions an executor asks the user, and the rules of who is waiting (`questions.ts`). */
  questions: Pick<TaskQuestions, "ask" | "cancelPendingOf" | "waiting">;
  /** The proposal's timeline, once its assignee is checked against the target project. */
  proposalConversation: (
    taskId: string,
    agentId: string,
    subtask: boolean,
    projectId?: string,
  ) => string;
}

/** A failure the model can act on, from anything the board refused. */
const failure = (error: unknown): HostToolResult => ({
  content: [
    {
      type: "text",
      text: error instanceof Error ? error.message : String(error),
    },
  ],
  isError: true,
});

/** One of the fields a model sends, as a string when it sent one. */
function stringOf(
  input: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

/** One edge in words: `#12 [in_review] Title (resolved, done required)`. */
const edgeLine = (edge: TaskDependencyView): string =>
  `#${edge.number} [${edge.status}] ${edge.title} (${edge.state}${edge.requireDone ? ", done required" : ""})`;

const refLine = (task: TaskRefView): string =>
  `#${task.number} [${task.status}] ${task.title}`;

/** The tools that read the board, and the words they share. */
function reading(deps: TaskReadingDeps) {
  const { board } = deps;
  /** Who, in words: an agent by its name, the user and the system as themselves. */
  const whoIs = (by: TaskActor): string =>
    by.kind === "agent"
      ? (deps.agentOf(by.agentId ?? "")?.name ?? "a deleted agent")
      : by.kind === "user"
        ? "the user"
        : "the system";

  const taskOf = (idOrNumber: string): TaskRecord => {
    const task = board.find(idOrNumber.trim());
    if (task === undefined) throw new Error(`no such task: ${idOrNumber}`);
    return task;
  };

  const nameOf = (agentId: string): string =>
    deps.agentOf(agentId)?.name ?? "a deleted agent";

  /** Who archived the task and when, in words; undefined when it is not archived. */
  const archived = (task: BoardTaskView): string | undefined =>
    archivedSaid(task, board.activity(task.id), nameOf);

  /** One line: what a model can read without asking for the task. */
  const line = (task: BoardTaskView): string => {
    const waits = task.waitingOn ?? [];
    const parent =
      task.parentId == null ? undefined : board.find(task.parentId);
    const away = archived(task);
    return (
      `#${task.number} [${task.status}]${away === undefined ? "" : " [archived]"} ${task.title} — ` +
      `${task.runStatus === null ? "never run" : `run ${task.runStatus}`}, ` +
      `created by ${whoIs(task.createdBy)}${
        task.assigneeAgentId === null
          ? ""
          : `, assigned to ${nameOf(task.assigneeAgentId)}`
      }${parent === undefined ? "" : `; subtask of #${parent.number}`}${
        task.subtasks == null
          ? ""
          : `; subtasks ${task.subtasks.done}/${task.subtasks.total} done`
      }${
        waits.length === 0
          ? ""
          : `; waits for ${waits.map((edge) => `#${edge.number}${edge.state === "cancelled" ? " (cancelled)" : ""}${edge.via === null ? "" : ` (via #${edge.via})`}`).join(", ")}`
      }${away === undefined ? "" : `; archived: ${away}`}`
    );
  };

  /** A `dependency` entry in words: the host writes only its data, and a model reads English. */
  const dependencySaid = (data: TaskActivityView["data"]): string | null => {
    const read = dependencyEntry(data);
    if (read === undefined) return null;
    const other = `#${read.number} "${read.title}"`;
    switch (read.action) {
      case "added":
        return `Waits for ${other}${read.requireDone ? " (only done resolves it)" : ""}.`;
      case "required":
        return read.requireDone
          ? `Waits for ${other} to be done, not only in review.`
          : `Waits for ${other} to be in review or done.`;
      case "removed":
        return `No longer waits for ${other}.`;
      case "deleted":
        return `${other} was deleted, so this task no longer waits for it.`;
      case "blocked":
        return `${other} was cancelled, and this task waits for it, so it will not start on its own. Remove the dependency to let it start, or cancel this task.`;
      case "unblocked":
        return "No dependency of this task is cancelled any more, so it goes back to todo and its work starts once what it waits for is resolved.";
    }
  };

  /** A `parent` or `subtask` entry in words, from its data, like `dependencySaid`. */
  const treeSaid = (activity: TaskActivityView): string | null => {
    const named = (ref: { number: number; title: string }) =>
      `#${ref.number} "${ref.title}"`;
    if (activity.kind === "parent") {
      const read = parentEntry(activity.data);
      if (read === undefined) return null;
      if (read.to !== null) return `A subtask of ${named(read.to)}.`;
      return read.deleted
        ? `${named(read.from!)} was deleted, so this task is no longer a subtask of it.`
        : `No longer a subtask of ${named(read.from!)}.`;
    }
    if (activity.kind !== "subtask") return null;
    const read = subtaskEntry(activity.data);
    if (read === undefined) return null;
    switch (read.action) {
      case "added":
        return `${named(read.task)} is a subtask of this task.`;
      case "removed":
        return `${named(read.task)} is no longer a subtask of this task.`;
      case "deleted":
        return `Subtask ${named(read.task)} was deleted.`;
      case "all_cancelled":
        return "Every subtask of this task is cancelled, so there is nothing left to work on. Add a subtask, or decide what becomes of this task.";
    }
  };

  /** An `archived` or `unarchived` entry in words, from its data, like `dependencySaid`. */
  const archiveSaid = (activity: TaskActivityView): string | null => {
    if (activity.kind === "archived") {
      const read = archivedEntry(activity.data);
      const why =
        read.reason === "stale"
          ? `done or cancelled and quiet for ${read.days ?? "?"} days`
          : "put away by hand";
      return `Archived (${why})${read.with === null ? "" : ` with #${read.with.number}`}: off the board's lists until something new happens on it.`;
    }
    if (activity.kind !== "unarchived") return null;
    const read = unarchivedEntry(activity.data);
    return read.cause === "manual"
      ? `Back on the board${read.with === null ? "" : ` with #${read.with.number}`}.`
      : `Back on the board: something new happened on it (${read.cause}).`;
  };

  /** A move kept as a value, in words: the status or the title it went from and to. */
  const moveSaid = (activity: TaskActivityView): string | null => {
    const moved = (from: string | null, to: string) =>
      `${from ?? "nothing"} -> ${to}`;
    if (activity.kind === "status") {
      const move = statusEntry(activity.data);
      return move === undefined ? null : moved(move.from ?? null, move.to);
    }
    if (activity.kind === "title") {
      const retitled = titleEntry(activity.data);
      return retitled === undefined ? null : moved(retitled.from, retitled.to);
    }
    return null;
  };

  const entry = (activity: TaskActivityView): string => {
    const { data } = activity;
    const said =
      (activity.kind === "dependency"
        ? dependencySaid(data)
        : (treeSaid(activity) ??
          archiveSaid(activity) ??
          moveSaid(activity))) ??
      activity.body ??
      "";
    return (
      `${new Date(activity.createdAt).toISOString()} [${activity.kind}] ` +
      `${whoIs(activity.actor)}${said === "" ? "" : `: ${said}`}`
    );
  };

  return { whoIs, taskOf, nameOf, archived, line, entry };
}

/** A tool's input: an object of the given properties, the required ones required, and closed to other keys when `closed`. */
const schema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
  closed = false,
) => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
  ...(closed ? { additionalProperties: false } : {}),
});

/**
 * The tool that reads one task in full: the executor's, a reviewer's and a chat's alike
 * (`conversation-tools.ts` reads the same, so a model reads a task the same way wherever it asks).
 */
// A Worker belongs to a task, never to the runtime profile that happens to run it.
// Across projects, Workers can inspect and coordinate with non-archived tasks in active code projects.
function visibleToWorker(
  source: TaskRecord,
  target: {
    id: string;
    projectId?: string | null | undefined;
    archivedAt?: number | null | undefined;
  },
  projects?: Pick<DiscoveryProjects, "get">,
): boolean {
  if (source.id === target.id) return true;
  if (source.projectId !== null && source.projectId === target.projectId) {
    if (projects === undefined) return true;
    const project = projects.get(source.projectId);
    return project === undefined || !project.archived;
  }
  if (target.projectId == null || target.archivedAt != null) return false;
  if (projects === undefined) return false;
  const project = projects.get(target.projectId);
  return (
    project !== undefined && project.kind === "project" && !project.archived
  );
}

export function readingTool(
  deps: TaskReadingDeps,
  workerId?: string,
  authorize?: (projectId: string | null) => void,
  options?: {
    canLocateSession?: boolean | undefined;
    memoryLogSession?:
      | ((detail: {
          projectId?: string | null | undefined;
          archivedAt?: number | null | undefined;
          executionConversationId?: string | undefined;
        }) => string | undefined)
      | undefined;
  },
): HostTool {
  const { board } = deps;
  const { taskOf, nameOf, archived, line, entry } = reading(deps);
  const canLocate = options?.canLocateSession === true;
  const get: HostTool = {
    name: "get_task",
    description:
      "Read one task: its description, workspace, runs, and timeline (comments, status changes), " +
      'and archive status. Pass detail "summary" to omit the full description and timeline and ' +
      "read only compact metadata plus the indexed run list." +
      (canLocate
        ? " Native agent session storage locations are not loaded here; call locate_task_session when needed."
        : ""),
    inputSchema: schema({
      task: {
        type: "string",
        description: "The task's number (12 or #12) or id",
      },
      detail: {
        type: "string",
        enum: ["full", "summary"],
        description:
          "full (default): complete description, runs, and timeline. summary: compact metadata and indexed runs without full description or timeline.",
      },
    }),
    handler(input) {
      try {
        const record = taskOf(stringOf(input, "task") ?? "");
        authorize?.(record.projectId);
        if (
          workerId &&
          !visibleToWorker(taskOf(workerId), record, deps.projects)
        )
          throw new Error(
            "This Worker can only read tasks in active projects.",
          );
        const mode = stringOf(input, "detail") ?? "full";
        if (mode !== "full" && mode !== "summary")
          throw new Error(
            `detail is "full" or "summary", not ${JSON.stringify(mode)}`,
          );
        const detail = board.detail(record.id)!;
        const activities = board.activity(detail.id);
        // Where it works, a project at a time: a task that works in several has a line each.
        const isAt = (one: typeof detail.workspace): string =>
          one.mode === "worktree"
            ? `a git worktree${one.path === null ? "" : ` at ${one.path}`} on branch ${one.branch ?? branchOf(detail.number)}`
            : "the project directory";
        const places = detail.workspaces ?? [detail.workspace];
        const where =
          places.length <= 1
            ? isAt(places[0] ?? detail.workspace)
            : `a worktree or a directory of its own in each of ${places.length} projects:\n${places.map((one) => `- ${isAt(one)}`).join("\n")}`;
        const indexedRun = (
          run: (typeof detail.runs)[number],
          index: number,
        ): string => {
          const lane =
            run.agentId === null
              ? "executor"
              : `reviewer:${nameOf(run.agentId)}`;
          const machine =
            run.machineId === null
              ? ""
              : deps.machineName === undefined
                ? ` | machine:${run.machineId}`
                : ` | ${deps.machineName(run.machineId)}${deps.machineOnline === undefined ? "" : deps.machineOnline(run.machineId) ? " (online)" : " (offline)"}`;
          const cont =
            run.continuesRunId === null
              ? ""
              : ` | continues:${run.continuesRunId}`;
          const session =
            run.sessionId === null ? "session:none" : "session:yes";
          return `#${index + 1} ${run.id} [${lane}${machine}] ${new Date(run.createdAt).toISOString()} ${run.status} (${session}${cont})${run.error === null ? "" : ` (${run.error})`}`;
        };
        const runs =
          mode === "summary" || canLocate
            ? detail.runs.map(indexedRun).join("\n")
            : detail.runs
                .map(
                  (run) =>
                    `${new Date(run.createdAt).toISOString()} ${run.status}${run.error === null ? "" : ` (${run.error})`}`,
                )
                .join("\n");
        const graph = [
          (detail.ancestors ?? []).length === 0
            ? undefined
            : `Part of: ${detail.ancestors!.map(refLine).join(" › ")}`,
          (detail.children ?? []).length === 0
            ? undefined
            : `Subtasks${detail.runsWithChildren ? " (independent Workers)" : " (its status comes from them)"}:\n${detail.children!.map(refLine).join("\n")}`,
          (detail.dependsOn ?? []).length === 0
            ? undefined
            : `Waits for:\n${detail.dependsOn!.map(edgeLine).join("\n")}`,
          (detail.dependents ?? []).length === 0
            ? undefined
            : `Waited for by:\n${detail.dependents!.map(edgeLine).join("\n")}`,
        ].filter((part) => part !== undefined);
        const away = archived(detail);
        const archivedPart =
          away === undefined
            ? ""
            : `\nArchived: ${away}. Changing or commenting on it brings it back onto the board.`;
        const memorySessionId = options?.memoryLogSession?.(detail);
        if (mode === "summary") {
          const unloaded = [
            detail.description.trim() === ""
              ? null
              : `description (${detail.description.length} chars)`,
            `timeline (${activities.length} entries)`,
            ...(memorySessionId ? ["execution transcript replies"] : []),
            ...(canLocate ? ["native session storage locations"] : []),
          ].filter((item): item is string => item !== null);
          const next = [
            ...(canLocate
              ? [
                  `locate_task_session(task="#${detail.number}", run="<run_id>") for native session location metadata`,
                ]
              : []),
            ...(memorySessionId
              ? [
                  `memory_read(session_id=${JSON.stringify(memorySessionId)}) for verbatim executor replies and tool logs`,
                ]
              : []),
            `get_task(task="#${detail.number}", detail="full") for full description and timeline`,
          ];
          return (
            `${line(detail)}${archivedPart}\nWorks in ${where}.\n\n` +
            `${graph.length === 0 ? "" : `${graph.join("\n\n")}\n\n`}` +
            `Runs (${detail.runs.length} total, oldest first):\n${runs === "" ? "(none)" : runs}\n\n` +
            `[layer: task_summary | unloaded: ${unloaded.join(", ")}. Next: ${next.join("; ")}.]`
          );
        }
        const timeline = activities.map(entry).join("\n");
        const fullUnloaded = [
          ...(memorySessionId
            ? ["ordinary executor replies and tool logs"]
            : []),
          ...(canLocate ? ["native session storage locations"] : []),
        ];
        const fullNext = [
          ...(memorySessionId
            ? [
                `memory_read(session_id=${JSON.stringify(memorySessionId)}) for verbatim execution transcript`,
              ]
            : []),
          ...(canLocate
            ? [
                `locate_task_session(task="#${detail.number}", run="<run_id>") when you need where a run's native session is stored`,
              ]
            : []),
        ];
        const locateFooter =
          canLocate && !memorySessionId
            ? `\n\n[layer: task_full | unloaded: native session storage locations. Next: call locate_task_session(task="#${detail.number}", run="<run_id>") when you need where a run's native session is stored.]`
            : fullUnloaded.length > 0
              ? `\n\n[layer: task_full | unloaded: ${fullUnloaded.join(", ")}. Next: ${fullNext.join("; ")}.]`
              : "";
        return `${line(detail)}${archivedPart}\nWorks in ${where}.\n\n${detail.description}\n\n${graph.length === 0 ? "" : `${graph.join("\n\n")}\n\n`}Runs:\n${runs === "" ? "(none)" : runs}\n\nTimeline:\n${timeline}${locateFooter}`;
      } catch (error) {
        return failure(error);
      }
    },
  };
  return get;
}

/** The executor's tools: read the board, say how it is going, and finish. */
function runTools(
  deps: TaskToolDeps,
  who: { agentId: string; taskId: string },
): HostTool[] {
  const { board, runner } = deps;
  const actor: TaskActor = { kind: "agent", agentId: who.agentId };
  const { taskOf, nameOf } = reading(deps);
  const archivedNotice = archivedNote(board, nameOf);

  const task = () => taskOf(who.taskId);

  /**
   * The run this session is working on, asked each time: the session is the task's and outlives a
   * run, so the tools made when it was opened are still there when a later run of the same task is
   * called upon them.
   */
  const workingRun = () => {
    const run = runner.workingRunOf(who.taskId);
    if (run === undefined)
      throw new Error(
        "no run of this task is going, so there is nothing to report to",
      );
    return run;
  };

  const machineName = (machineId: string | null | undefined): string =>
    deps.machineName?.(machineId) ?? machineId ?? "this machine";
  const isMachineOnline = (machineId: string): boolean =>
    deps.machineOnline === undefined || deps.machineOnline(machineId);

  const listProjects: HostTool = {
    name: "list_projects",
    description:
      "List active (unarchived) code projects on this host and connected SSH hosts: each " +
      "project's name, path, host, and online status. Read this before passing `project` to " +
      "create_subtask, draft_task, list_agents, or list_tasks. Use list_host_runtimes to check " +
      "installed runtimes on a host.",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        if (deps.projects === undefined) return "This host has no projects.";
        return formatProjectsList({
          projects: deps.projects,
          machineName,
          isMachineOnline,
        });
      } catch (error) {
        return failure(error);
      }
    },
  };

  const listHostRuntimes = listHostRuntimesTool({
    hosts: () =>
      deps.hosts?.() ??
      collectKnownHosts({
        primary: deps.primary,
        projects: deps.projects,
        agents: deps.agents,
        machineName,
        isMachineOnline,
      }),
    hostRuntimes: deps.hostRuntimes,
  });

  const listAgents: HostTool = {
    name: "list_agents",
    description:
      "List named agents on this host and connected SSH hosts with their id, name, runtime, " +
      "machine, and availability. Optionally pass `project` (by name, name@host, path, or id) " +
      "to check which named agents can run on that project's machine. Call list_host_runtimes " +
      "to check available Worker runtimes on a host.",
    inputSchema: schema(
      {
        project: {
          type: "string",
          description:
            "Optional active project by name, name@host, path, or id, as list_projects names them, to check compatibility with its machine.",
        },
      },
      [],
      true,
    ),
    handler(input) {
      try {
        if (deps.agents === undefined || deps.projects === undefined)
          return "This host has no agents.";
        const askedProject = stringOf(input, "project")?.trim() ?? "";
        const target =
          askedProject === ""
            ? undefined
            : resolveCodeProject(deps.projects, askedProject, machineName);
        return formatAgentsList({
          agents: deps.agents,
          projects: deps.projects,
          conversations: deps.conversations,
          primaryId: deps.primary?.id ?? "",
          machineName,
          runtimeOnly: deps.runtimeOnly,
          globalLeader: deps.globalLeader,
          occupied: deps.occupied,
          availabilityOf: (_agent, machine) => {
            const why = whyAgentIneligibleForProject({
              project: target,
              agentMachineId: machine,
              machineName,
              isMachineOnline,
            });
            if (why !== undefined) {
              return target !== undefined &&
                why !== `${machineName(machine)} is offline`
                ? `cannot work in "${target.name}", ${why}`
                : why;
            }
            return target !== undefined
              ? `can work in "${target.name}" on ${machineName(machine)}`
              : `online, can work in projects on ${machineName(machine)}`;
          },
        });
      } catch (error) {
        return failure(error);
      }
    },
  };

  const isOpenWorker = (
    row: Pick<
      TaskRecord,
      "id" | "status" | "archivedAt" | "assigneeAgentId" | "createdBy"
    >,
  ): boolean => {
    const execId = executorOf(row);
    if (
      row.archivedAt != null ||
      !workable(row.status) ||
      board.isPlan(row.id) ||
      execId === null
    )
      return false;
    if (deps.agents !== undefined) {
      const exec = deps.agents.get(execId);
      if (exec === undefined || exec.systemRole !== null) return false;
    }
    return true;
  };

  /** Resolve the active parent Worker when this task is a subtask of an open Worker. */
  const openParentWorker = (source: TaskRecord): TaskRecord | undefined => {
    if (source.parentId === null) return undefined;
    const parent = board.find(source.parentId);
    if (
      parent === undefined ||
      parent.id === source.id ||
      !visibleToWorker(source, parent, deps.projects) ||
      !isOpenWorker(parent)
    )
      return undefined;
    return parent;
  };

  const sourceMetadataOf = (source: TaskRecord) => {
    const sourceProject =
      source.projectId === null
        ? undefined
        : deps.projects?.get(source.projectId);
    const effectiveMachine = effectiveTaskMachineId(
      source.machineId,
      sourceProject,
    );
    const sourceWhere =
      sourceProject === undefined
        ? ""
        : ` (${sourceProject.name} ${formatProjectMachineWhere(sourceProject, source.machineId, machineName)})`;
    return {
      sourceWhere,
      data: workerMessageData({
        sourceTaskId: source.id,
        sourceTaskNumber: source.number,
        ...(sourceProject === undefined
          ? {}
          : {
              sourceProjectId: sourceProject.id,
              sourceProjectName: sourceProject.name,
              ...(effectiveMachine === null
                ? {}
                : { sourceMachineId: effectiveMachine }),
            }),
      }),
    };
  };

  const list: HostTool = {
    name: "list_tasks",
    description:
      "List open Workers across active (unarchived) projects by task number, including each " +
      "task's project and machine. Optionally filter by `project`. Use get_task to read a task " +
      "or its report, message_worker to contact another Worker, and create_subtask to delegate " +
      "new work.",
    inputSchema: schema(
      {
        project: {
          type: "string",
          description:
            "Optional active project by id or name, as list_projects names them, to filter open Workers to that project.",
        },
      },
      [],
      true,
    ),
    handler(input) {
      try {
        const source = task();
        const askedProject = stringOf(input, "project")?.trim() ?? "";
        const filterProject =
          askedProject === ""
            ? undefined
            : deps.projects !== undefined
              ? resolveCodeProject(deps.projects, askedProject, machineName)
              : undefined;
        if (askedProject !== "" && filterProject === undefined)
          throw new Error(`no project is ${askedProject}`);
        const { line } = reading(deps);
        const projectSuffix = (
          taskId: string,
          projectId: string | null | undefined,
        ): string => {
          if (projectId == null || deps.projects === undefined) return "";
          const project = deps.projects.get(projectId);
          if (project === undefined) return "";
          const rowMachineId = board.find(taskId)?.machineId;
          return `; project "${project.name}" ${formatProjectMachineWhere(project, rowMachineId, machineName)}`;
        };
        const rows = board.list({ usage: false }).filter((row) => {
          if (filterProject !== undefined && row.projectId !== filterProject.id)
            return false;
          if (row.id === source.id) return true;
          return (
            visibleToWorker(source, row, deps.projects) && isOpenWorker(row)
          );
        });
        const sourceProject =
          source.projectId === null
            ? undefined
            : deps.projects?.get(source.projectId);
        const header = `You are the Worker for #${source.number}${
          sourceProject === undefined
            ? ""
            : ` in "${sourceProject.name}" ${formatProjectMachineWhere(sourceProject, source.machineId, machineName)}`
        }.`;
        return [
          header,
          ...rows.map(
            (row) => `${line(row)}${projectSuffix(row.id, row.projectId)}`,
          ),
        ].join("\n");
      } catch (error) {
        return failure(error);
      }
    },
  };
  const message: HostTool = {
    name: "message_worker",
    description:
      "Send a question or information to another open Worker across active projects (including " +
      "on another host) by task number or id. Defaults to non-interrupting `queue` delivery so " +
      "it waits for the other Worker's current turn to finish. A message may wake an idle task. " +
      "Do not send routine progress, duplicate requests, acknowledgements, or ping-pong loops.",
    inputSchema: schema(
      {
        task: {
          type: "string",
          description: "The receiving task number, e.g. #12, or id.",
        },
        body: {
          type: "string",
          description: "The question or information for the other Worker.",
        },
        delivery: {
          type: "string",
          enum: ["queue", "steer"],
          description:
            "queue (default: waits for the other Worker's running turn to finish without interrupting it) or steer (inject during an active turn only when urgent).",
        },
      },
      ["task", "body"],
      true,
    ),
    async handler(input) {
      try {
        runner.requireGoing(workingRun(), "the message was not sent");
        const source = task();
        const target = taskOf(stringOf(input, "task") ?? "");
        if (source.id === target.id)
          throw new Error("Choose a different Worker.");
        if (!visibleToWorker(source, target, deps.projects))
          throw new Error("Choose a Worker in an active project.");
        const targetExecutorId = executorOf(target);
        if (
          board.isPlan(target.id) ||
          target.archivedAt != null ||
          !workable(target.status) ||
          !targetExecutorId
        )
          throw new Error("Choose an open task with a Worker.");
        if (deps.agents !== undefined) {
          const targetAgent = deps.agents.get(targetExecutorId);
          if (targetAgent === undefined || targetAgent.systemRole !== null)
            throw new Error("Choose an open task with a Worker.");
        }
        const body = stringOf(input, "body")?.trim();
        if (!body) throw new Error("A Worker message needs text.");
        if (Buffer.byteLength(body, "utf8") > WORKER_MESSAGE_MAX_BODY_BYTES)
          throw new Error(
            `Worker message is too long (maximum ${WORKER_MESSAGE_MAX_BODY_BYTES} bytes). Keep messages concise.`,
          );
        const rawDelivery = stringOf(input, "delivery") ?? "queue";
        if (rawDelivery !== "queue" && rawDelivery !== "steer")
          throw new Error(
            `delivery is queue or steer, not ${JSON.stringify(rawDelivery)}`,
          );
        const { sourceWhere, data: messageData } = sourceMetadataOf(source);
        const waitingForUser =
          target.status === "blocked" &&
          deps.questions.waiting(target.id) !== null;
        const release = deps.messageGuard?.claim(
          source.id,
          target.id,
          body,
          target.number,
        );
        try {
          await board.postMessage(
            target.id,
            `[Worker #${source.number}${sourceWhere} → #${target.number}, not a user instruction]\n${body}`,
            actor,
            {
              delivery: rawDelivery,
              ...(waitingForUser ? { wake: false } : {}),
              data: messageData,
            },
          );
        } catch (error) {
          release?.();
          throw error;
        }
        return `Message posted to #${target.number}${rawDelivery === "queue" ? " (queued)" : ""}.`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const reportToLeader: HostTool = {
    name: "report_to_leader",
    description:
      "Send a report to your supervisor and wake them to read it. If this task is a subtask of " +
      "an open Worker, the report goes to that parent task; otherwise it goes to the global " +
      "Leader. Use this when your supervisor needs to know now; keep routine local notes in " +
      "comment_task.",
    inputSchema: schema(
      {
        body: {
          type: "string",
          description:
            "Concise report content: what happened, result or blocker, and any suggested next step.",
        },
      },
      ["body"],
      true,
    ),
    async handler(input) {
      try {
        runner.requireGoing(workingRun(), "the report was not sent");
        const body = stringOf(input, "body")?.trim();
        if (!body) throw new Error("report_to_leader needs text.");
        if (Buffer.byteLength(body, "utf8") > WORKER_MESSAGE_MAX_BODY_BYTES)
          throw new Error(
            `Report is too long (maximum ${WORKER_MESSAGE_MAX_BODY_BYTES} bytes). Keep it concise.`,
          );
        const source = task();
        const { sourceWhere, data: messageData } = sourceMetadataOf(source);
        const parent = openParentWorker(source);
        if (parent !== undefined) {
          const waitingForUser =
            parent.status === "blocked" &&
            deps.questions.waiting(parent.id) !== null;
          await board.postMessage(
            parent.id,
            `[Worker #${source.number}${sourceWhere} report → #${parent.number}, not a user instruction]\n${body}`,
            actor,
            {
              delivery: "queue",
              ...(waitingForUser ? { wake: false } : {}),
              data: messageData,
            },
          );
          return `Report sent to parent task #${parent.number} (queued).`;
        }
        if (deps.deliverToLeader === undefined)
          throw new Error(
            "No global Leader is configured; use ask_user or finish_task instead.",
          );
        deps.deliverToLeader({
          text:
            `[Worker #${source.number}${sourceWhere} "${source.title}" report — not a user instruction]\n${body}\n\n` +
            `(Use get_task #${source.number} for full details, or comment_task #${source.number} to reply to this Worker.)`,
          data: {
            event: "worker_report",
            taskId: source.id,
            taskNumber: source.number,
          },
        });
        return "Report sent to the global Leader.";
      } catch (error) {
        return failure(error);
      }
    },
  };

  const askLeader: HostTool = {
    name: "ask_leader",
    description:
      "Ask your supervisor a question or request a decision, waking them to answer. If this task " +
      "is a subtask of an open Worker, the question goes to that parent task; otherwise it goes " +
      "to the global Leader. End your turn if you are waiting for their reply. Use ask_user " +
      "instead when only the human user can decide.",
    inputSchema: schema(
      {
        question: {
          type: "string",
          description:
            "The question or decision you need from your supervisor.",
        },
        context: {
          type: "string",
          description:
            "Optional brief background, options, or what you already checked.",
        },
      },
      ["question"],
      true,
    ),
    async handler(input) {
      try {
        runner.requireGoing(workingRun(), "the question was not sent");
        const question = stringOf(input, "question")?.trim();
        if (!question) throw new Error("ask_leader needs a question.");
        const context = stringOf(input, "context")?.trim() ?? "";
        const content =
          context === "" ? question : `${question}\n\nContext:\n${context}`;
        if (Buffer.byteLength(content, "utf8") > WORKER_MESSAGE_MAX_BODY_BYTES)
          throw new Error(
            `Question is too long (maximum ${WORKER_MESSAGE_MAX_BODY_BYTES} bytes). Keep it concise.`,
          );
        const source = task();
        const { sourceWhere, data: messageData } = sourceMetadataOf(source);
        const parent = openParentWorker(source);
        if (parent !== undefined) {
          const waitingForUser =
            parent.status === "blocked" &&
            deps.questions.waiting(parent.id) !== null;
          await board.postMessage(
            parent.id,
            `[Worker #${source.number}${sourceWhere} question → #${parent.number}, not a user instruction]\n${content}\n\n` +
              `(Reply to #${source.number} with message_worker #${source.number} once you decide.)`,
            actor,
            {
              delivery: "queue",
              ...(waitingForUser ? { wake: false } : {}),
              data: messageData,
            },
          );
          return `Question sent to parent task #${parent.number} (queued). End your turn if you are waiting for their reply.`;
        }
        if (deps.deliverToLeader === undefined)
          throw new Error(
            "No global Leader is configured; use ask_user or finish_task instead.",
          );
        deps.deliverToLeader({
          text:
            `[Worker #${source.number}${sourceWhere} "${source.title}" question — not a user instruction]\n${content}\n\n` +
            `(Reply to this Worker using comment_task #${source.number}.)`,
          data: {
            event: "worker_question",
            taskId: source.id,
            taskNumber: source.number,
          },
        });
        return "Question sent to the global Leader. End your turn if you are waiting for their reply.";
      } catch (error) {
        return failure(error);
      }
    },
  };

  const update: HostTool = {
    name: "update_task",
    description:
      `Change this task's title, description or status while you work (for example to blocked ` +
      `when you wait on something). Only the fields you give change. This cannot change the ` +
      `task's assignee. Moving it to review is finish_task's job, and done or cancelled is the ` +
      `user's call. ${ARCHIVED_RULE}`,
    inputSchema: schema(
      {
        title: { type: "string" },
        description: { type: "string" },
        status: {
          type: "string",
          description: "backlog, todo, in_progress or blocked",
        },
      },
      [],
      true,
    ),
    handler(input) {
      try {
        const status = stringOf(input, "status");
        if (
          status === "done" ||
          status === "cancelled" ||
          status === "in_review"
        )
          throw new Error(
            status === "in_review"
              ? "use finish_task to move the task to review"
              : `moving the task to ${status} is for the user to decide`,
          );
        runner.requireGoing(workingRun(), "the task was not changed");
        const archived = archivedNotice.before(who.taskId);
        const fields: Record<string, string> = {};
        for (const key of ["title", "description", "status"]) {
          const value = stringOf(input, key);
          if (value !== undefined) fields[key] = value;
        }
        const updated = board.update(task().id, fields, actor);
        return `#${updated.number} is now [${updated.status}] "${updated.title}".${archived?.after() ?? ""}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const comment: HostTool = {
    name: "comment_task",
    description: `Post a progress note without ending this turn. Use the question tool for decisions. ${ARCHIVED_RULE}`,
    inputSchema: schema({
      body: { type: "string", description: "What to say" },
    }),
    async handler(input) {
      try {
        const run = workingRun();
        runner.requireGoing(run, "the comment was not posted");
        const archived = archivedNotice.before(who.taskId);
        // Your own comment is not sent back to you, and does not wake the task either.
        await board.postMessage(
          task().id,
          stringOf(input, "body") ?? "",
          actor,
          {
            deliver: false,
            data: executorProgressData(run.id),
          },
        );
        return `Commented on #${taskOf(who.taskId).number}.${archived?.after() ?? ""}`;
      } catch (error) {
        return failure(error);
      }
    },
  };

  /** The body a draft shows, as both proposers write it (`proposals.ts`). */
  const described = (input: Readonly<Record<string, unknown>>): string =>
    proposedDescription({
      goal: stringOf(input, "goal"),
      decided: stringOf(input, "decided"),
      acceptance: stringOf(input, "acceptance"),
    });

  /**
   * A tool that proposes work: `draft_task` for work that leaves this task, `create_subtask` for
   * work delegated while this task continues. What it leaves is a draft the user confirms, and the board
   * then makes the task as theirs in the proposer's name (`tasks/index.ts`, `drafts.ts`); with
   * `tasks.createTasksDirectly` on, the user has said to skip that step, and the task is made at
   * once (`proposals.ts`). The row it writes is a write like the others': only a run that is
   * going leaves one (`requireGoing`).
   */
  const proposal = (subtask: boolean): HostTool => ({
    name: subtask ? "create_subtask" : "draft_task",
    description: subtask
      ? `Delegate part of this task to another Worker in this project or another active project ` +
        `(pass \`project\` from list_projects, including projects on another SSH host). Keep ` +
        `working on your own part and use get_task to read their report when needed. Your status ` +
        `is independent. This creates a draft for the user to confirm. Give a self-contained ` +
        `goal and acceptance criteria. When the user has turned drafts off in the settings, it ` +
        `is the subtask itself at once. ${ARCHIVED_RULE}`
      : `Work that leaves this task and comes back to the board: a change to make, a build or a ` +
        `run to do, anything the user should accept as a result. Pass \`project\` from ` +
        `list_projects to target another active project (including on another SSH host). It is a ` +
        `draft on the conversation's timeline, for the user to confirm, edit or discard, unless ` +
        `the user has turned drafts off in the settings, and then it is the task itself at once. ` +
        `Hand it to another agent with \`assignee\` or choose a \`runtime\` on the target ` +
        `project's machine (see list_host_runtimes / list_agents). What stays here: reading, looking ` +
        `things up, explaining. Write the goal and the acceptance for a reader who knows nothing ` +
        `else. ${ARCHIVED_RULE}`,
    inputSchema: schema(
      {
        title: {
          type: "string",
          description: "A short title for this piece of work",
        },
        goal: { type: "string", description: "What it should achieve" },
        decided: {
          type: "string",
          description:
            "What you have already established, so the executor need not rediscover it",
        },
        acceptance: {
          type: "string",
          description: "How it will be judged done",
        },
        project: {
          type: "string",
          description:
            "Optional target active project by name, name@host, path, or id, as list_projects names them, to run in another project (including on another host). Omit to stay in this task's project.",
        },
        ...workerProperties,
        assignee: {
          type: "string",
          description:
            "The agent to do it, by name or id; absent defaults to you on the same machine, or pass `runtime` (from list_host_runtimes) across hosts. It has to run on the target project's machine (see list_agents). What the user's own task would be refused for is refused here, before anything is drafted",
        },
        status: {
          type: "string",
          description:
            "todo (the user confirms it and it starts at once, the default) or backlog (it is only put on the board)",
        },
        base: {
          type: "string",
          description:
            "The branch, commit or `#N` of another task the worktree starts at; absent is the project checkout's HEAD",
        },
        allow_duplicate: {
          type: "boolean",
          description:
            "Only when this really is another task of the same name: without it a task already open with this title, in this project and under this parent, is refused and named",
        },
      },
      ["title", "goal", "acceptance"],
      true,
    ),
    async handler(input) {
      try {
        runner.requireGoing(workingRun(), "the draft was not written");
        const archived = archivedNotice.before(who.taskId);
        const title = stringOf(input, "title")?.trim() ?? "";
        if (title === "") throw new Error("a draft needs a title");
        const asked = stringOf(input, "assignee")?.trim() ?? "";
        const description = withSkills(described(input), input);
        const run = workingRun();
        const source = task();
        const askedProject = stringOf(input, "project")?.trim() ?? "";
        const targetProject =
          askedProject === ""
            ? undefined
            : deps.projects !== undefined
              ? resolveCodeProject(deps.projects, askedProject, machineName)
              : undefined;
        if (askedProject !== "" && targetProject === undefined)
          throw new Error(`no project is ${askedProject}`);
        const crossProject =
          targetProject !== undefined && targetProject.id !== source.projectId;
        if (subtask && crossProject) {
          let depth = 0;
          let current: TaskRecord | undefined = source;
          const seen = new Set<string>([source.id]);
          while (current?.parentId != null) {
            if (seen.has(current.parentId)) break;
            seen.add(current.parentId);
            depth += 1;
            current = board.find(current.parentId);
          }
          if (depth >= MAX_CROSS_PROJECT_DELEGATION_DEPTH)
            throw new Error(
              `Cross-project delegation depth limit (${MAX_CROSS_PROJECT_DELEGATION_DEPTH}) reached; finish this task or coordinate with an existing Worker instead.`,
            );
        }
        const explicitProjectId = crossProject ? targetProject.id : undefined;
        const effectiveProjectId = targetProject?.id ?? source.projectId;
        const selected = await deps.workerRuntime?.(
          input,
          effectiveProjectId,
          who.agentId,
          crossProject ? "cross_project" : undefined,
        );
        runner.requireGoing(run, "the draft was not written");
        if (targetProject !== undefined) {
          const latest = deps.projects?.get(targetProject.id);
          if (!latest || latest.kind !== "project" || latest.archived)
            throw new Error("Project changed. Retry the task.");
        }
        let assignee: { id: string; name: string } | undefined;
        if (selected) {
          const selectedAgent = deps.agents?.get(selected.id);
          if (selectedAgent !== undefined && selectedAgent.systemRole !== null)
            throw new Error("Choose an ordinary agent.");
          assignee = { id: selected.id, name: nameOf(selected.id) };
        } else if (asked !== "") {
          if (deps.agents === undefined)
            throw new Error(`no agent is "${asked}"`);
          const resolvedId = resolveAssignee(asked, deps.agents);
          if (resolvedId === undefined)
            throw new Error(`no agent is "${asked}"`);
          const agent = deps.agents.get(resolvedId);
          if (agent === undefined || agent.systemRole !== null)
            throw new Error("Choose an ordinary agent.");
          assignee = { id: agent.id, name: agent.name };
        }
        // What the board would refuse when the user confirms the draft is said now, before a row
        // is left that cannot be made. Absent an assignee, the proposer does the work.
        const conversationId = deps.proposalConversation(
          who.taskId,
          assignee?.id ?? who.agentId,
          subtask,
          explicitProjectId,
        );
        rejectWorkspaceArg(input);
        const status = stringOf(input, "status") ?? "todo";
        if (status !== "todo" && status !== "backlog")
          throw new Error(`status is todo or backlog, not ${status}`);
        const base = stringOf(input, "base")?.trim();
        if (base !== undefined && base !== "") {
          const mentioned = /^#?(\d+)$/.exec(base);
          if (mentioned !== null) {
            const baseTask = board.find(mentioned[1]!);
            if (
              baseTask !== undefined &&
              baseTask.projectId !== effectiveProjectId
            )
              throw new Error(
                `base #${baseTask.number} belongs to a different project; choose a branch or task in the target project`,
              );
          }
        }
        // Two tasks for one piece of work, in one project and under one parent, are one too
        // many: the one already open is named, unless the caller says it meant another.
        requireNoDuplicate({
          board,
          title,
          parentId: subtask ? who.taskId : null,
          conversationId,
          ...(explicitProjectId === undefined
            ? {}
            : { projectId: explicitProjectId }),
          allowDuplicate: input.allow_duplicate === true,
        });
        const data: TaskDraftData = {
          title,
          description,
          status,
          ...(assignee === undefined ? {} : { assignee: assignee.id }),
          ...(selected?.modelOverride
            ? { modelOverride: selected.modelOverride }
            : {}),
          ...(explicitProjectId === undefined
            ? {}
            : { projectId: explicitProjectId }),
          ...(base === undefined || base === "" ? {} : { base }),
          ...(subtask ? { parentId: who.taskId, delegated: true } : {}),
        };
        // A draft for the user, or, with the setting on, the task itself (`proposals.ts`).
        const written = await deps.proposals.write({
          conversationId,
          agentId: who.agentId,
          data,
          allowDuplicate: input.allow_duplicate === true,
          beforeCreate: () => {
            runner.requireGoing(run, "the draft was not written");
            if (targetProject !== undefined) {
              const latest = deps.projects?.get(targetProject.id);
              if (!latest || latest.kind !== "project" || latest.archived)
                throw new Error("Project changed. Retry the task.");
            }
          },
        });
        return (
          proposalSaid({
            written,
            title,
            executor: assignee?.name ?? nameOf(who.agentId),
            ...(subtask ? { subtaskOf: taskOf(who.taskId) } : {}),
          }) + (archived?.after() ?? "")
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  /**
   * The question the user answers, and the run that waits: the whole of the turn's work stops
   * here (`questions.ts`). A turn asks once: a second question while the first waits is refused,
   * and the run is told to end instead.
   */
  const ask: HostTool = {
    name: "ask_user",
    description:
      "Pause this task and end the run. The question stays in the inbox until answered. Prefer the built-in question tool when you can wait in this turn.",
    inputSchema: schema(
      {
        question: {
          type: "string",
          description: `What you need to know, asked in one sentence, at most ${ASK_QUESTION_MAX} characters`,
        },
        context: {
          type: "string",
          description: `Why it matters, and what you already decided, so the user can answer without reading everything, at most ${ASK_CONTEXT_MAX} characters`,
        },
        options: {
          type: "array",
          items: { type: "string" },
          description: `The answers to pick from, at most ${ASK_OPTIONS_MAX}, each at most ${ASK_OPTION_MAX} characters; the user may also write their own`,
        },
        allowMultiple: {
          type: "boolean",
          description: "Whether the user may pick more than one of the options",
        },
      },
      ["question"],
      true,
    ),
    async handler(input) {
      try {
        const question = stringOf(input, "question")?.trim() ?? "";
        if (question === "") throw new Error("ask_user needs a question");
        const run = workingRun();
        runner.requireGoing(run, "the question was not asked");
        const options = [] as string[];
        const raw = input.options;
        if (raw !== undefined) {
          if (
            !Array.isArray(raw) ||
            !raw.every((one) => typeof one === "string")
          )
            throw new Error("ask_user options are a list of strings");
          for (const one of raw as string[]) {
            const option = one.trim();
            if (option === "")
              throw new Error("ask_user options cannot be empty");
            options.push(option);
          }
        }
        const context = stringOf(input, "context")?.trim() ?? "";
        refuseOversizedAsk({ prompt: question, context, options });
        const multi = input.allowMultiple;
        if (multi !== undefined && typeof multi !== "boolean")
          throw new Error("ask_user allowMultiple is true or false");
        const archived = archivedNotice.before(who.taskId);
        const on = task();
        await deps.questions.ask({
          taskId: on.id,
          runId: run.id,
          agentId: who.agentId,
          sessionId: run.sessionId,
          conversationId: on.originConversationId,
          prompt: question,
          context,
          options,
          multi: multi === true,
        });
        return (
          `Your question is waiting for the user. Task #${on.number} is [blocked]. End your ` +
          `turn now: do no more work until their answer starts your next run.` +
          (archived?.after() ?? "")
        );
      } catch (error) {
        return failure(error);
      }
    },
  };

  const finish: HostTool = {
    name: "finish_task",
    description:
      "Submit your final reply once. The summary stays on the task timeline for whoever reads the task with get_task. Do not repeat it in a separate message.",
    inputSchema: schema(
      {
        summary: {
          type: "string",
          description: "What you did, the result, and what to check",
        },
        status: {
          type: "string",
          enum: ["in_review", "blocked"],
          description:
            "Use in_review for completed work (default) or blocked for an external obstacle.",
        },
      },
      ["summary"],
    ),
    async handler(input) {
      try {
        const summary = stringOf(input, "summary");
        if (summary === undefined)
          throw new Error("finish_task needs a summary");
        const status = stringOf(input, "status") ?? "in_review";
        if (status !== "in_review" && status !== "blocked")
          throw new Error(
            `finish_task status is in_review or blocked, not ${JSON.stringify(input.status)}`,
          );
        const run = workingRun();
        runner.requireGoing(run, "there is nothing to report");
        const said = await runner.submit(run.id, { summary, status });
        // The report is in, so a question the run asked before it went on to finish the task is
        // over: the task is not waiting for the user any more (`R2` in `questions.ts`). Only
        // once the report is in: one that is refused leaves the question standing, since the task
        // is not finished.
        deps.questions.cancelPendingOf(run.taskId, "the run finished the task");
        return said;
      } catch (error) {
        return failure(error);
      }
    },
  };

  const taskArtifactTools = (): HostTool[] => {
    if (
      deps.artifacts === undefined ||
      deps.machineOf === undefined ||
      deps.projects === undefined ||
      deps.conversations === undefined ||
      deps.timeline === undefined ||
      deps.primary === undefined
    ) {
      return [];
    }
    return artifactTools(
      {
        artifacts: deps.artifacts,
        primaryId: deps.primary.id,
        machineOf: deps.machineOf,
        board: deps.board,
        runner: deps.runner,
        projects: deps.projects,
        conversations: deps.conversations,
        timeline: deps.timeline,
        agentOf: deps.agentOf,
        machineName: deps.machineName,
        pushToRemoteCache: deps.pushArtifactToRemote,
        conversationChanged: deps.conversationChanged,
      },
      {
        role: "worker",
        agentId: who.agentId,
        taskId: who.taskId,
        conversationId: () =>
          deps.conversations?.taskChatId?.(who.taskId) ?? null,
        project: () => {
          const t = deps.board.find(who.taskId);
          return t?.projectId ? deps.projects?.get(t.projectId) : undefined;
        },
        replyMessageId: () => {
          const chatId = deps.conversations?.taskChatId?.(who.taskId);
          return chatId
            ? deps.replyMessageOf?.(who.agentId, chatId)
            : undefined;
        },
        runId: () => runner.workingRunOf(who.taskId)?.id,
        requireGoing: () => {
          const run = workingRun();
          runner.requireGoing(run, "the artifact was not written");
        },
        workspace: async () => {
          const t = deps.board.find(who.taskId);
          if (t === undefined) return undefined;
          const first = t.workspaces[0];
          const root = first?.path ?? t.worktreePath;
          const machineId =
            t.machineId ??
            deps.agents?.get(who.agentId)?.machineId ??
            deps.primary!.id;
          if (root === null || root === undefined || root === "") {
            const p = t.projectId ? deps.projects?.get(t.projectId) : undefined;
            const fallbackDir = p?.directories[0];
            if (fallbackDir !== undefined) {
              return {
                root: fallbackDir.path,
                machineId: fallbackDir.machineId,
              };
            }
            return undefined;
          }
          return { root, machineId };
        },
        agentMachineId: () =>
          deps.agents?.get(who.agentId)?.machineId ?? deps.primary!.id,
      },
    );
  };

  return [
    readingTool(deps, who.taskId, undefined, {
      memoryLogSession: deps.memoryLogSession,
    }),
    listProjects,
    listHostRuntimes,
    listAgents,
    list,
    message,
    reportToLeader,
    askLeader,
    update,
    comment,
    proposal(false),
    proposal(true),
    ask,
    finish,
    ...taskArtifactTools(),
  ];
}

/** A reviewer's tools: read the board, and answer in the task's thread. */
function reviewTools(
  deps: TaskToolDeps,
  who: { agentId: string; taskId: string },
): HostTool[] {
  const { runner } = deps;
  const { nameOf } = reading(deps);
  const archivedNotice = archivedNote(deps.board, nameOf);
  const answer: HostTool = {
    name: "comment_task",
    description: `Post your review in this task's chat for the user and the executor, then stop. ${ARCHIVED_RULE}`,
    inputSchema: schema({
      body: { type: "string", description: "Your answer" },
    }),
    async handler(input) {
      try {
        const archived = archivedNotice.before(who.taskId);
        return (
          (await runner.answer(
            who.taskId,
            who.agentId,
            stringOf(input, "body") ?? "",
          )) + (archived?.after() ?? "")
        );
      } catch (error) {
        return failure(error);
      }
    },
  };
  const reviewerArtifactTools = (): HostTool[] => {
    if (
      deps.artifacts === undefined ||
      deps.machineOf === undefined ||
      deps.projects === undefined ||
      deps.conversations === undefined ||
      deps.timeline === undefined ||
      deps.primary === undefined
    ) {
      return [];
    }
    return artifactTools(
      {
        artifacts: deps.artifacts,
        primaryId: deps.primary.id,
        machineOf: deps.machineOf,
        board: deps.board,
        runner: deps.runner,
        projects: deps.projects,
        conversations: deps.conversations,
        timeline: deps.timeline,
        agentOf: deps.agentOf,
        machineName: deps.machineName,
        pushToRemoteCache: deps.pushArtifactToRemote,
        conversationChanged: deps.conversationChanged,
      },
      {
        role: "reviewer",
        agentId: who.agentId,
        taskId: who.taskId,
        conversationId: () =>
          deps.conversations?.taskChatId?.(who.taskId) ?? null,
        project: () => {
          const t = deps.board.find(who.taskId);
          return t?.projectId ? deps.projects?.get(t.projectId) : undefined;
        },
        replyMessageId: () => {
          const chatId = deps.conversations?.taskChatId?.(who.taskId);
          return chatId
            ? deps.replyMessageOf?.(who.agentId, chatId)
            : undefined;
        },
        workspace: async () => {
          const t = deps.board.find(who.taskId);
          if (t === undefined) return undefined;
          const first = t.workspaces[0];
          const root = first?.path ?? t.worktreePath;
          const machineId =
            t.machineId ??
            deps.agents?.get(who.agentId)?.machineId ??
            deps.primary!.id;
          if (!root) return undefined;
          return { root, machineId };
        },
        agentMachineId: () =>
          deps.agents?.get(who.agentId)?.machineId ?? deps.primary!.id,
      },
    );
  };
  return [
    readingTool(deps, who.taskId, undefined, {
      memoryLogSession: deps.memoryLogSession,
    }),
    answer,
    ...reviewerArtifactTools(),
  ];
}

/**
 * The host tools of one task session: `agentId` is the agent the session is, `taskId` the task it
 * works on.
 */
export function taskTools(
  deps: TaskToolDeps,
  who: { agentId: string; taskId: string },
): HostTool[] {
  // Only finish_task can start a separate review by the task's creator.
  const task = deps.board.find(who.taskId);
  return task !== undefined && executorOf(task) !== who.agentId
    ? reviewTools(deps, who)
    : runTools(deps, who);
}
