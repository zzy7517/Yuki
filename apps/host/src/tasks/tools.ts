/*
 * The executor's tools, served to its runtime over MCP (`serveMcpTools`, oar): how an agent that
 * works on a task says how it is going and that it is done.
 *
 * Ported from eta (`apps/eta/src/tasks/tools.ts`, the executor's `runTools` and the reading they
 * share, under the MIT license; see VENDORED.md) and from the serving of them
 * (`packages/eta-runtime-kit/src/host-tools.ts`). The words a model reads are eta's: the
 * descriptions carry the discipline, and the rules are the board's (`board.ts`), not these's.
 *
 * Changed from eta:
 * - A tool is an oar host tool (a name, a description, a JSON schema and what a call does), not a
 *   kernel tool of the eta harness; the model sees each under the server's name
 *   (`mcp__yuki__finish_task`).
 * - A server of its own for each task session, since a call says neither which session nor which
 *   run made it: the tools made for a session speak for that session's agent on that session's
 *   task, and which tools those are is by who the agent is to the task, as in eta (`taskTools`):
 *   the executor's (`runTools`) or a reviewer's (`reviewTools`). (eta serves one per
 *   delegate, for the same reason.) Which run of the task the session is working on is asked at
 *   each call, as in eta: a session outlives its runs, since a comment that arrives later wakes
 *   another one in the same session.
 * - The branch is `yuki/task-<N>`, where eta's is `eta/task-<N>`.
 * - The tools that write do so only for a run that is going of its own will. One that was stopped
 *   (its task made done, cancelled or archived; its agent deleted) is in its last turn for a
 *   moment yet, and what the model says in it is not written; eta takes it.
 * - `draft_task` and `create_subtask` are here, as eta has them: an executor proposes work that
 *   leaves the task, and the user confirms it (`drafts.ts`, `tasks.confirmDraft`). The user's
 *   `tasks.createTasksDirectly` setting is the one exception, and it is the user's: what they would
 *   confirm, the board makes at once (`proposals.ts`). The tools of a session that is an agent in a
 *   conversation are eta's `conversationTools`, and they are `conversation-tools.ts`, which reads a
 *   task with this file's `readingTool`.
 * - `ask_user` ends the run and stores a durable question. An executor can also ask
 *   through a supported runtime and continue the same turn. Reviewers cannot ask.
 * - Nothing is said of published artifacts, in a description or on a timeline: this host has none.
 */
import type {
  BoardTaskView,
  TaskActivityView,
  TaskActor,
  TaskDependencyView,
  TaskDraftData,
  TaskRefView,
  TaskVerificationSection,
} from "@eta/client-contracts";
import {
  archivedEntry,
  dependencyEntry,
  parentEntry,
  statusEntry,
  subtaskEntry,
  titleEntry,
  unarchivedEntry,
} from "@eta/client-contracts";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import { branchOf } from "@yuki/reposcan";
import type { TaskBoard } from "./board";
import { ARCHIVED_RULE, archivedNote, archivedSaid } from "./archived";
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
  requireNoDuplicate,
  type TaskProposals,
} from "./proposals";
import type { TaskRunner } from "./runner";
import { executorOf, type TaskRecord } from "./store";
import type { TaskVerifications } from "./verifications";

/** The MCP server the task tools are served under: what a runtime builds its spellings from. */
export const TOOLS_SERVER = "yuki";

/**
 * What the tools that read the board need: the board's rules, and a name for an agent. Kept apart
 * from the rest so a session that only reads (a chat's, `conversation-tools.ts`) reads a task the
 * same way an executor does.
 */
interface TaskReadingDeps {
  board: Pick<TaskBoard, "find" | "detail" | "activity" | "list">;
  agentOf: (agentId: string) => { name: string } | undefined;
  verificationOf?:
    | ((taskId: string) => TaskVerificationSection | undefined)
    | undefined;
}

/** What the tools need: the board's rules, the runner's, and a name for an agent. */
interface TaskToolDeps extends TaskReadingDeps {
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
  >;
  runner: Pick<
    TaskRunner,
    "workingRunOf" | "requireGoing" | "submit" | "answer"
  >;
  verifications?:
    | Pick<TaskVerifications, "runChecks" | "sectionOf">
    | undefined;
  agentOf: (agentId: string) => { name: string } | undefined;
  /**
   * Where a proposal goes: the conversation's timeline, as a draft the user confirms or, when the
   * settings say so, the task itself (`proposals.ts`).
   */
  proposals: Pick<TaskProposals, "write" | "direct">;
  /** The questions an executor asks the user, and the rules of who is waiting (`questions.ts`). */
  questions: Pick<TaskQuestions, "ask" | "cancelPendingOf">;
  /**
   * An agent as a model named it, an id first and then a name, as `tasks.create` reads an
   * assignee: what a proposal that hands the work to someone else resolves before it is drafted,
   * so the row says an agent that exists and the user reads a name they know.
   */
  agentNamed: (name: string) => { id: string; name: string } | undefined;
  /** The proposal's timeline, once its assignee is checked against the target project. */
  proposalConversation: (
    taskId: string,
    agentId: string,
    subtask: boolean,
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
function visibleToWorker(source: TaskRecord, target: BoardTaskView): boolean {
  return (
    source.id === target.id ||
    (source.projectId !== null && source.projectId === target.projectId)
  );
}

export function readingTool(
  deps: TaskReadingDeps,
  workerId?: string,
  authorize?: (projectId: string | null) => void,
): HostTool {
  const { board } = deps;
  const { taskOf, archived, line, entry } = reading(deps);
  const get: HostTool = {
    name: "get_task",
    description:
      "One task in full: its description, where it is worked on, its runs and its timeline " +
      "(comments, status changes), and whether it is archived, by whom and when.",
    inputSchema: schema({
      task: {
        type: "string",
        description: "The task's number (12 or #12) or id",
      },
    }),
    handler(input) {
      try {
        const record = taskOf(stringOf(input, "task") ?? "");
        authorize?.(record.projectId);
        if (workerId && !visibleToWorker(taskOf(workerId), record))
          throw new Error("This Worker can only read tasks in its project.");
        const detail = board.detail(record.id)!;
        const timeline = board.activity(detail.id).map(entry).join("\n");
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
        const runs = detail.runs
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
        const verification = deps.verificationOf?.(detail.id);
        const showVerification =
          verification !== undefined &&
          (verification.configuredChecks.length > 0 ||
            verification.history.length > 0);
        const verificationPart = !showVerification
          ? ""
          : `\nVerification: [${verification.evaluation.status}] (${verification.evaluation.reason})` +
            `${verification.evaluation.verifiedHead ? `, verified HEAD ${verification.evaluation.verifiedHead.slice(0, 12)}` : ""}` +
            `${verification.evaluation.currentHead ? `, current HEAD ${verification.evaluation.currentHead.slice(0, 12)}` : ""}` +
            `${verification.evaluation.clean === false ? " (dirty working tree)" : ""}`;
        return `${line(detail)}${archivedPart}\nWorks in ${where}.${verificationPart}\n\n${detail.description}\n\n${graph.length === 0 ? "" : `${graph.join("\n\n")}\n\n`}Runs:\n${runs === "" ? "(none)" : runs}\n\nTimeline:\n${timeline}`;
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

  const list: HostTool = {
    name: "list_tasks",
    description:
      "List Workers by task number in this project. Use get_task to read a task or its report, message_worker to contact its Worker, and create_subtask to delegate new work.",
    inputSchema: schema({}, [], true),
    handler() {
      try {
        const source = task();
        const { line } = reading(deps);
        const rows = board
          .list({ usage: false })
          .filter((row) => visibleToWorker(source, row));
        return [
          `You are the Worker for #${source.number}.`,
          ...rows.map(line),
        ].join("\n");
      } catch (error) {
        return failure(error);
      }
    },
  };
  const message: HostTool = {
    name: "message_worker",
    description:
      "Send a question or information to another Worker in this project by task number or id. A message may wake that task. Do not send routine progress, duplicate requests or acknowledgements.",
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
      },
      ["task", "body"],
      true,
    ),
    async handler(input) {
      try {
        runner.requireGoing(workingRun(), "the message was not sent");
        const source = task();
        const target = taskOf(stringOf(input, "task") ?? "");
        if (source.id === target.id || !visibleToWorker(source, target))
          throw new Error("Choose a different Worker in this project.");
        if (
          board.isPlan(target.id) ||
          target.archivedAt != null ||
          target.status === "backlog" ||
          target.status === "done" ||
          target.status === "cancelled" ||
          !executorOf(target)
        )
          throw new Error("Choose an open task with a Worker.");
        const body = stringOf(input, "body")?.trim();
        if (!body) throw new Error("A Worker message needs text.");
        await board.postMessage(
          target.id,
          `[Worker #${source.number} → #${target.number}, not a user instruction]\n${body}`,
          actor,
          {
            data: {
              taskRole: "worker",
              sourceTaskNumber: source.number,
            },
          },
        );
        return `Message posted to #${target.number}.`;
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
            data: {
              taskRole: "executor",
              progressForRunId: run.id,
            },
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
      ? `Delegate part of this task to another Worker in this project. Keep working on your own ` +
        `part and use get_task to read their report when needed. Your status is independent. ` +
        `This creates a draft for the user to confirm. Give a self-contained goal and acceptance criteria. ` +
        `When the user has turned drafts off in the settings, it is the subtask itself at once. ` +
        `${ARCHIVED_RULE}`
      : `Work that leaves this task and comes back to the board: a change to make, a build or a ` +
        `run to do, anything the user should accept as a result. It is a draft on the ` +
        `conversation's timeline, for the user to confirm, edit or discard, unless the user has ` +
        `turned drafts off in the settings, and then it is the task itself at once. Hand it to ` +
        `another agent with \`assignee\`. What stays here: reading, looking things up, ` +
        `explaining. Write the goal and the acceptance for a reader who knows nothing else. ` +
        `${ARCHIVED_RULE}`,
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
        assignee: {
          type: "string",
          description:
            "The agent to do it, by name or id; absent is you. It has to be able to work where " +
            "the task would: an agent that exists, and on the machine of each of its projects. " +
            "Any agent will do, not only the ones in this chat. What the user's own task would " +
            "be refused for is refused here, before anything is drafted",
        },
        workspace: {
          type: "string",
          description:
            "worktree (its own checkout) or local (this project's directory); absent is this task's",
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
    handler(input) {
      try {
        runner.requireGoing(workingRun(), "the draft was not written");
        const archived = archivedNotice.before(who.taskId);
        const title = stringOf(input, "title")?.trim() ?? "";
        if (title === "") throw new Error("a draft needs a title");
        const asked = stringOf(input, "assignee")?.trim() ?? "";
        const assignee = asked === "" ? undefined : deps.agentNamed(asked);
        if (asked !== "" && assignee === undefined)
          throw new Error(`no agent is ${asked}`);
        // What the board would refuse when the user confirms the draft is said now, before a row
        // is left that cannot be made. Absent an assignee, the proposer does the work.
        const conversationId = deps.proposalConversation(
          who.taskId,
          assignee?.id ?? who.agentId,
          subtask,
        );
        const workspace = stringOf(input, "workspace") ?? task().workspaceMode;
        if (workspace !== "worktree" && workspace !== "local")
          throw new Error(`workspace is worktree or local, not ${workspace}`);
        const status = stringOf(input, "status") ?? "todo";
        if (status !== "todo" && status !== "backlog")
          throw new Error(`status is todo or backlog, not ${status}`);
        const base = stringOf(input, "base")?.trim();
        // Two tasks for one piece of work, in one project and under one parent, are one too
        // many: the one already open is named, unless the caller says it meant another.
        requireNoDuplicate({
          board,
          title,
          parentId: subtask ? who.taskId : null,
          conversationId,
          allowDuplicate: input.allow_duplicate === true,
        });
        const data: TaskDraftData = {
          title,
          description: described(input),
          workspace,
          status,
          ...(assignee === undefined ? {} : { assignee: assignee.id }),
          ...(base === undefined || base === "" ? {} : { base }),
          ...(subtask ? { parentId: who.taskId, delegated: true } : {}),
        };
        // A draft for the user, or, with the setting on, the task itself (`proposals.ts`).
        const written = deps.proposals.write({
          conversationId,
          agentId: who.agentId,
          data,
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

  const verify: HostTool = {
    name: "verify_task",
    description:
      "Run the user-configured project verification checks in this task's workspace on the execution machine. " +
      "Only checks configured by the user on the project can run; arbitrary commands and self-reported exit codes are refused.",
    inputSchema: schema(
      {
        checkIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional ids of project-configured checks to run; omit to run all enabled checks.",
        },
      },
      [],
      true,
    ),
    async handler(input) {
      try {
        for (const key of Object.keys(input)) {
          if (key !== "checkIds") {
            throw new Error(
              `verify_task only accepts checkIds configured on the project; "${key}" is refused (arbitrary commands and self-reported results are not accepted).`,
            );
          }
        }
        const run = workingRun();
        runner.requireGoing(run, "verification was not run");
        if (!deps.verifications) {
          throw new Error(
            "Independent verification is unavailable on this host.",
          );
        }
        let checkIds: string[] | undefined;
        if (input.checkIds !== undefined) {
          if (
            !Array.isArray(input.checkIds) ||
            !input.checkIds.every((id) => typeof id === "string")
          ) {
            throw new Error("verify_task checkIds must be a list of strings");
          }
          checkIds = input.checkIds.map((id) => id.trim()).filter(Boolean);
        }
        const on = task();
        const { section, batch } = await deps.verifications.runChecks({
          taskId: on.id,
          runId: run.id,
          actor,
          ...(checkIds === undefined ? {} : { checkIds }),
        });
        const lines = batch.records.map(
          (rec) =>
            `- ${rec.checkName}: ${rec.outcome}${rec.exitCode === null ? "" : ` (exit ${String(rec.exitCode)})`}${rec.changedDuringRun ? " [workspace changed during check]" : ""}${rec.after?.head ? ` at ${rec.after.head.slice(0, 12)}` : ""}${rec.summary ? `\n  ${rec.summary.replace(/\n/g, "\n  ")}` : ""}`,
        );
        return [
          `Verification [${section.evaluation.status}] (${section.evaluation.reason}) for #${String(on.number)}:`,
          ...lines,
        ].join("\n");
      } catch (error) {
        return failure(error);
      }
    },
  };

  const finish: HostTool = {
    name: "finish_task",
    description:
      "Submit your final reply once. The summary stays on the task timeline for the project Leader to read with get_task. Do not repeat it in a separate message.",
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
        selfReportedChecks: {
          type: "string",
          description:
            "Optional note of checks you ran yourself. Recorded only as executor self-report, never as independent verification; prefer verify_task when project checks are configured.",
        },
      },
      ["summary"],
      true,
    ),
    async handler(input) {
      try {
        for (const key of Object.keys(input)) {
          if (
            key !== "summary" &&
            key !== "status" &&
            key !== "selfReportedChecks"
          ) {
            throw new Error(
              `finish_task does not accept "${key}"; self-reported or arbitrary check fields cannot mark independent verification.`,
            );
          }
        }
        const summary = stringOf(input, "summary");
        if (summary === undefined)
          throw new Error("finish_task needs a summary");
        const status = stringOf(input, "status") ?? "in_review";
        if (status !== "in_review" && status !== "blocked")
          throw new Error(
            `finish_task status is in_review or blocked, not ${JSON.stringify(input.status)}`,
          );
        const selfReportedChecks = stringOf(input, "selfReportedChecks");
        if (
          input.selfReportedChecks !== undefined &&
          selfReportedChecks === undefined
        ) {
          throw new Error("finish_task selfReportedChecks must be a string");
        }
        const run = workingRun();
        runner.requireGoing(run, "there is nothing to report");
        const said = await runner.submit(run.id, {
          summary,
          status,
          ...(selfReportedChecks === undefined ? {} : { selfReportedChecks }),
        });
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

  return [
    readingTool(deps, who.taskId),
    list,
    message,
    update,
    comment,
    proposal(false),
    proposal(true),
    ask,
    verify,
    finish,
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
  return [readingTool(deps, who.taskId), answer];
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
