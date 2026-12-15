/*
 * Ported from eta (`apps/eta/src/tasks/runner.ts`), 0xfe-project/eta at the commit in VENDORED.md,
 * under the MIT license.
 *
 * Changed from eta:
 * - A run's session is this host's (`sessions/index.ts`): a row owned by the task (`session.task_id`),
 *   opened on the agent's runtime through oar, its transcript the run's log. It is told the agent's
 *   standing instructions as a conversation's session is. The host's tools come to it over MCP
 *   (`tools.ts`), and a runtime that refuses them (`mcpServers`) is not started at all: the run
 *   fails at once, saying why in a sentence.
 * - A run works where its project is: on this machine, or on an SSH host's (`ssh/hosts.ts`),
 *   where the remote program makes the worktree and the session is a thin client's of the one
 *   there (`ssh/runtimes.ts`). A queued run waits for its machine (`machine_offline`); a run on
 *   an SSH machine goes on there while the host is down (nothing is asked of the machine as the
 *   host stops), and the host that starts after takes it up again (`#takeUp`) or, where the
 *   machine cannot be reached, ends it as interrupted.
 * - Left out, with what they belong to: the hooks of the features around a run (`beforeRun`,
 *   `afterRun`), usage by run, files with a comment (`#told` has no files to hand), the
 *   multi-machine kinds of failure (`LinkError`), and the watching of a session's activity
 *   (`#watchActivity`), which eta's Captain reads to catch a hung run and nothing here reads. A
 *   run's `lastEventAt` moves when the run itself moves, not with every entry of its transcript.
 * - The one sentence added to the prompt is under "Where you work" (`workingIn`): a worktree is a
 *   new checkout, without the files the project ignores. Yuki's own is "The project", a
 *   section of the first brief alone (`aboutProject`): what the user wrote about the project, for
 *   the agents that take its tasks. And what wakes a task's maker
 *   (`#wakeMaker`) says nothing of drafting tasks, which no tool here does.
 * - A failure that says "the server" in eta says "the host" here (`RUN_RESTART_TEXT`), as every
 *   sentence of this host's does.
 * - Every sentence a run ends with is one a page shows (the client's `services/problem-text.ts`):
 *   what git or the runtime said is in the host's log, never on a timeline, and on an SSH machine
 *   in that host's Details too, where the user looks. eta's sentences are kept where they pass,
 *   and the one that names the project's path is without the path.
 * - A run that is going when its task is made done, cancelled or archived is stopped with the
 *   reason on its timeline ("The task is cancelled."); eta writes "Stopped by the user." of each.
 * - What a run's tools say once the run was stopped is not written, though the run's last turn is
 *   still going for a moment (eta takes a late `finish_task`). And an agent is not changed under a
 *   run: the edit is refused while the agent works (`agents.update`), and the sessions leave a
 *   run's session to the run (`sessions/index.ts`).
 * - `detach` waits no longer than a grace, as the engine's shutdown does.
 * - A finished task's worktree, whose removal was asked while its machine was away, is asked for
 *   again as the machine is linked (`#lookAtWorktrees`): eta's one machine is never away.
 */
import type {
  BoardTaskDetail,
  CommentDelivery,
  TaskActor,
  TaskActivityView,
  TaskQueueReason,
} from "@eta/client-contracts";
import { commentEntry, commentNames } from "@eta/client-contracts";
import type {
  InputImage,
  RefusedSessionOptions,
  Runtime,
} from "@botiverse/oar";
import { basename } from "node:path";
import type { AgentSnapshot } from "../agents";
import { MAX_IMAGES, type Attachments } from "../attachments";
import type { MachineRecord } from "../machines";
import type { AgentMessage } from "@eta/client-contracts";
import type { TaskChats } from "./chats";
import { settlesWithin } from "../conversations/engine";
import {
  type Live as OpenSession,
  type RunOutcome,
  type SessionRecord,
  type Sessions,
  type TaskToolServer,
  Unavailable,
} from "../sessions";
import { explain } from "../sessions/failure";
import { messageOf } from "../store";
import { Refusal } from "../wire";
import { AgentFiles, onThisHost } from "../agent-files";
import type { MachineOf } from "../machine-work";
import { workable } from "./status";
import { executorOf, type TaskRecord, type TaskStore } from "./store";
import type { TaskBoard, TaskRuns } from "./board";
import { type RunFailure, type RunRecord, type TaskRunStore } from "./runs";
import { type Worktree, WorktreeFailure } from "./workspace";
import type { WorkspaceCleanup } from "./cleanup";

/** What a run says when the agent that is to execute the task is not in the registry. */
function executorGoneText(task: {
  assigneeAgentId: string | null;
  createdBy: { agentId: string | null };
}): string {
  const assignee = task.assigneeAgentId;
  const maker = task.createdBy.agentId;
  if (assignee !== null && assignee !== maker)
    return `the agent assigned to execute this task (${assignee}) is not registered (this is the assignee, not the agent that made the task)`;
  return `the agent that made this task and was to execute it (${maker ?? assignee}) is not registered`;
}

const capitalized = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** What a run says when the process died under it. */
const RUN_RESTART_TEXT = "The host restarted before this run finished.";

/** What a run on an SSH machine says when the host that started again cannot reach the machine. */
const MACHINE_AWAY_TEXT =
  "The host was restarted, and the SSH host this run works on could not be reached, so the run is interrupted and cannot be read on.";

/** How long `detach` waits for the runs under way, as the engine's shutdown waits for replies. */
const DETACH_GRACE_MS = 15_000;

/**
 * What goes on a timeline when only the host's log says why: a run the host itself could not
 * carry out (not a sentence anyone wrote), and a turn that was stopped by nothing that stops a
 * run (neither the user nor the host), which says so there.
 */
const THE_RUN_FAILED =
  "The run could not be carried out. Its own words are in the host's log.";
const STOPPED_OUTSIDE =
  "The run was stopped before it finished. Why is in the host's log.";

/** What a run's tools say once the run was stopped and is only ending: nothing more is written. `undone` says what was not. */
const stopped = (undone: string): string =>
  `this run was stopped, so ${undone}`;

/** What a turn that was not under way says when a run is taken up again: nothing. The run goes on from where the turn before it ended. */
const NOTHING_ENDED: RunOutcome = { end: { status: "completed" }, rows: [] };

/** What `finish_task` is told. */
interface Submission {
  summary: string;
  /** Where the task goes: to review (the work is done) or `blocked` (the user must act). */
  status: Extract<TaskRecord["status"], "in_review" | "blocked">;
}

/** Something said to a run: a comment's words. `activityId` is the comment's. */
interface Said {
  text: string;
  activityId?: string | undefined;
  /**
   * Images for the turn's first prompt. A steer is text alone (`#hand`): they wait with the
   * words for the next prompt, when the steer could not join the one under way.
   */
  images?: readonly InputImage[] | undefined;
}

/** A run that is going, as far as this process knows. */
interface Live {
  /** The session it works in, once it has one. */
  sessionId?: string | undefined;
  /** Whether a turn of the session is in flight, which a comment can join. */
  inFlight: boolean;
  /** Comments that arrived when no turn was in flight; they go in with the next. */
  pending: Said[];
  /** The steers handed to the turn in flight, one after another, so they arrive in order. */
  steering: Promise<void>;
  /** The run has been told what was said on the task; anything said later waits for it or for the next. */
  read: boolean;
  /** The executor called `finish_task`; a mentioned agent answered in the thread. */
  reported: boolean;
  /** The executor asked the user a question: this turn ends the run, and the task waits. */
  asked: boolean;
  /** The session is an SSH machine's: as the host stops, the run is left going there, not ended. */
  remote: boolean;
  /** Why the session was stopped from outside, if it was. */
  stopped: "interrupt" | "closing" | "failed" | undefined;
  /** The reason given when `stopped` is `"failed"` or `"interrupt"`. */
  stopError?: string | undefined;
  /** What the session last said, for a mentioned agent that never called `comment_task`. */
  said: string;
}

interface Ended {
  status: "completed" | "failed" | "interrupted";
  error?: string | undefined;
  failure?: RunFailure | undefined;
}

const NUDGE =
  "You stopped without calling finish_task. If the task is done, call finish_task now with a " +
  "summary of where it stands. If you need the user to decide something, call ask_user: it ends " +
  "this run and the task waits for their answer. Otherwise carry on.";

/** What a run that asked the user a question says of its end, next to the task's `blocked`. */
const ASKED_ENDED_TEXT = "The run asked the user a question and ended.";

/**
 * How an executor reports, told in its first brief: three tools, and which is for what. `ask_user`
 * is the one that ends the run without the work being done, so it is the one a model reaches for
 * last, and only when the answer changes the work.
 */
const REPORTING =
  "- comment_task posts a progress note on the task.\n" +
  "- To have the user decide something, call ask_user with the question: this run ends, the task " +
  "waits blocked until they answer, and their answer starts your next run in this session. Ask " +
  "only when the answer changes the work, and you cannot pick a reasonable default yourself.\n" +
  "- When the work is done, or you cannot go on for a reason other than a question, call " +
  "finish_task with a summary: what you did, the result, and what the user should check. It moves " +
  "the task to review and posts the summary in the conversation. A run that stops without calling " +
  "it is reminded once, then fails.";

/** The same, for a run that carries the task on: this round, in the session it already has. */
const ROUND_REPORTING =
  "- comment_task posts a progress note on the task.\n" +
  "- To have the user decide something, call ask_user with the question: this run ends, the task " +
  "waits blocked until they answer, and their answer starts your next run in this session.\n" +
  "- When this round is done, or you cannot go on for a reason other than a question, call " +
  "finish_task with a summary: what you did, the result, and what the user should check. It moves " +
  "the task to review and posts the summary in the conversation. A run that stops without calling " +
  "it is reminded once, then fails.";

/**
 * How many comments wait for a run that has not started. A comment is a turn of the task, not a
 * queue with no end: what a run that finally starts is told is what people said lately.
 */
const PARK_LIMIT = 20;

/**
 * One line of work on a task: its executor's runs (`agentId` null) or a mentioned agent's. A run
 * waits for the previous run of its own lane, and what was said waits for the next one of it.
 */
interface Lane {
  taskId: string;
  agentId: string | null;
}

const laneKey = (lane: Lane): string =>
  lane.agentId === null ? lane.taskId : `${lane.taskId}:${lane.agentId}`;

const laneOf = (run: Pick<RunRecord, "taskId" | "agentId">): Lane => ({
  taskId: run.taskId,
  agentId: run.agentId,
});

/** Who a run's events are by: a mentioned agent's are its own; the executor's are the system's. */
const actorOf = (run: RunRecord): TaskActor | undefined =>
  run.agentId === null ? undefined : { kind: "agent", agentId: run.agentId };

const SYSTEM: TaskActor = { kind: "system", agentId: null };

function failureFromThrown(error: unknown): RunFailure | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  const code = error.code;
  if (typeof code !== "string") return undefined;
  if (code === "ENOENT")
    return { code: "configuration_missing", retryable: false };
  if (code === "EACCES" || code === "EPERM")
    return { code: "permission", retryable: false };
  return undefined;
}

/** What the session said last, for a run that did not say it on the task: the words of its last message. */
function lastSaid(rows: readonly AgentMessage[]): string {
  for (let at = rows.length - 1; at >= 0; at--) {
    const row = rows[at];
    if (row === undefined || row.role !== "assistant") continue;
    return row.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
  }
  return "";
}

/** One of the projects a task works in, as a run is told of it. */
interface Where {
  projectId: string;
  /** The project's name, or the last of its path when it has none. */
  name: string;
  /** What the user wrote about the project for the agents that work there. */
  description?: string | undefined;
  /** The directory the work is in: the project's, or its worktree's once a run has made one. */
  cwd: string;
  /** The worktree's branch; null in `local`. */
  branch: string | null;
}

/** The name a project goes by in a sentence: its own, or the last of its path. */
const nameOfProject = (project: { name: string; path: string }): string =>
  project.name === "" ? basename(project.path) : project.name;

/**
 * Where a run works, in the words it is told.
 */
const workingIn = (cwd: string, branch: string | null): string =>
  branch === null
    ? `You work in the project's directory, ${cwd}, itself: your changes are made in place.`
    : `You work in ${cwd}, a git worktree of the project on the branch ${branch}. Commit your work there; the worktree stays after you finish, for the user to review. The worktree is a new checkout: files the project ignores (node_modules, .env) are not in it, so install whatever the task needs.`;

/**
 * Where a run works when its task works in several projects: a sentence, and then what
 * `workingIn` says of each, a line each. One project keeps the sentence it has always had.
 */
const workingInAll = (where: readonly Where[]): string => {
  const first = where[0];
  if (first === undefined) return "";
  if (where.length === 1) return workingIn(first.cwd, first.branch);
  const each =
    first.branch === null
      ? "each in a directory of its own"
      : "each in a git worktree of its own";
  const lines = where.map(
    (one) => `- ${one.name} — ${workingIn(one.cwd, one.branch)}`,
  );
  return `This task works in ${where.length} projects, ${each}. Your session starts in the first; go into the others by these paths.\n\n${lines.join("\n")}`;
};

/**
 * Where the work is, as a mentioned agent is told: the one directory and its branch, or the
 * projects a line each when the task works in several.
 */
const workIsAt = (where: readonly Where[]): string => {
  const first = where[0];
  if (first === undefined) return "";
  const line = (one: Where) =>
    `${one.cwd}${one.branch === null ? "" : ` (the branch ${one.branch})`}`;
  if (where.length === 1) return line(first);
  const paths = where.map((one) => `- ${one.name} — ${line(one)}`).join("\n");
  return `This task works in ${where.length} projects. Your session starts in the first; the others are reached by their paths.\n\n${paths}`;
};

/**
 * What the user wrote about the projects, as the executor's first brief carries it: a section of
 * its own, and only when there is something to carry. A continuation and a mentioned agent read
 * the projects in the brief above them, or are not there to work on them.
 */
const aboutProject = (where: readonly Where[]): string | undefined => {
  const told = where.filter(
    (one) => one.description !== undefined && one.description.trim() !== "",
  );
  if (told.length === 0) return undefined;
  const one = told[0]!;
  if (told.length === 1 && where.length === 1)
    return `## The project\n\nThe user's own description of the project you are working in, written for the agents that take its tasks:\n\n${one.description!.trim()}`;
  const each = told.map(
    (project) => `### ${project.name}\n\n${project.description!.trim()}`,
  );
  return `## The project\n\nThe user's own description of each project this task works in, written for the agents that take their tasks:\n\n${each.join("\n\n")}`;
};

/** What a task is, to the runner: every field it reads. */
type Task = TaskRecord;

interface TaskRunnerDeps {
  chats: TaskChats;
  board: TaskBoard;
  tasks: Pick<TaskStore, "find" | "get">;
  /**
   * The worktrees of every machine, and the rules that take them away (`cleanup.ts`); `taking`
   * says whether a worktree of a task is being taken away now, which a run of it waits for, and
   * `schedule` asks for a look as a machine is linked.
   */
  cleanup: Pick<
    WorkspaceCleanup,
    "releaseTask" | "run" | "taking" | "schedule"
  >;
  runs: TaskRunStore;
  agents: { get(agentId: string): AgentSnapshot | undefined };
  /** The files a comment carries, as its readers are told of them (`Attachments.tell`). */
  attachments: Attachments;
  /** This machine, the primary: where a run of a project on it works. */
  machine: () => MachineRecord;
  /**
   * The machine a run works on, whoever it is: this one, or an SSH host (`machine-work.ts`). What
   * a worktree needs is asked of that machine alone, so nothing here decides which kind it is.
   */
  machineOf: MachineOf;
  /** The projects tasks work in: their paths, and what the user wrote about them for the agents. */
  projects: {
    get(id: string):
      | {
          id: string;
          name: string;
          path: string;
          machineId: string;
          description?: string | undefined;
        }
      | undefined;
  };
  conversations: { get(id: string): { id: string; name: string } | undefined };
  /** The sessions a run works in: the host's, owned by the task. */
  sessions: Pick<
    Sessions,
    | "forTask"
    | "get"
    | "open"
    | "run"
    | "steer"
    | "stop"
    | "refusedOf"
    | "runOver"
    | "rejoin"
    | "detachRemote"
    | "takesImages"
  > &
    Partial<Pick<Sessions, "recoverUsage">>;
  /**
   * The SSH machines tasks work on too (`ssh/hosts.ts`): how each stands, and when one moves. Left
   * out, tasks work on this machine alone.
   */
  ssh?:
    | {
        /** A machine as the queue reads it; undefined for one that is not this host's. */
        machineOf(machineId: string): { id: string } | undefined;
        /** Linked now (the remote program running on it), being made, or down. */
        standing(machineId: string): "online" | "trying" | "down";
        /** Told whenever how a host stands moved; what it returns stops that. */
        onChange(handler: () => void): () => void;
        /** A line for the Details of the SSH host a machine is: what a page shows a sentence of, in full (what git said of a worktree). */
        note?(machineId: string, line: string): void;
      }
    | undefined;
  /** The host's tools for a session taken up again (`tasks/tools.ts`), as a session is opened with. */
  tools?:
    | ((agentId: string, taskId: string) => Promise<TaskToolServer | undefined>)
    | undefined;
  runtimes: {
    get(id: string): Runtime | undefined;
    /** What a runtime is called in a sentence ("Claude Code", "Codex"), as the machine it runs on says of it. */
    label(id: string, machineId?: string | null): string;
    /** The machine an agent runs on, as a failed run's sentence names it when it is not this one (`sessions/failure.ts`). */
    elsewhere?(machineId?: string | null): string | null;
  };
  /** The result goes where the task came from, in the executor's name. */
  post: (input: {
    conversationId: string;
    agentId: string;
    taskId: string;
    text: string;
  }) => void;
  warn: (message: string) => void;
  /** Whether a finished task wakes its maker (`tasks.reactToResults`); asked at each `finish_task`. */
  reactToResults: () => boolean;
}

/**
 * Running tasks: the executor's runs, from the queue to the end. The rules are eta's; what the
 * file's head lists is what is not.
 *
 * - **A run is a row, and the table is the queue.** A run starts when the task's previous run of
 *   its lane has ended; until then it says which it waits for. `pump` looks at the queue and is
 *   called by everything that can change the answer.
 * - **A run that starts the work waits for the task's dependencies** (its first run, a rerun:
 *   `waitsForDeps`). A comment's wake and a mentioned agent's answer do not.
 * - **A run ends with `finish_task`.** The executor calls it to say what it did: the task moves to
 *   review (or `blocked`), its summary is a comment, and the same words are posted in the
 *   conversation the task came from, as the agent. A run that goes quiet without it is reminded
 *   once, then fails. A failure and an interruption move the task's status not at all.
 * - **A run can ask the user** (`tasks/questions.ts`). `ask_user` puts the task in `blocked` and
 *   ends the run as a completed one, with no reminder; the answer comes back as a comment of the
 *   user's, into that run if it is still going, else into a run of the same session. The run's
 *   row says it asked (`asked`), and the words for an answer nobody gave (`tell`) go to the agent
 *   alone, on no timeline.
 * - **A comment is always read.** A run that is going gets it as a user message and carries on;
 *   between two turns it waits in the run and goes in with the next. With no run going the comment
 *   is a prompt: it wakes the executor with another run, in the session the task already has, so it
 *   carries on from what it did rather than learning the project again. A task that is not worked
 *   on any more (`backlog`, `done`, `cancelled`) only records the comment.
 * - **Mentions.** A user's comment can mention other agents. Each is woken in a run of its own on
 *   the task (its lane: `agentId` on the run), in a session of its own; it reads the task and the
 *   work, answers in the thread and is done — it does not take the task over or move it.
 * - **Stopping.** Interrupting a run stops its session; so does moving the task to done or
 *   cancelled. A restart ends the runs it interrupted as failures that say so; queued runs wait.
 * - **The worktree stays.** What a run left in its worktree is the work under review, and the next
 *   run of the task finds it again.
 */
export class TaskRunner implements TaskRuns {
  readonly #deps: TaskRunnerDeps;
  readonly #live = new Map<string, Live>();
  /**
   * The runs that went on on SSH machines while no host read them (the host started again), by
   * id: each is taken up as its machine is linked, or ended where the machine is down.
   */
  readonly #away = new Set<string>();
  #offSsh: (() => void) | undefined;
  /** Comments waiting for the next run of a lane to read, oldest first, by `laneKey`. */
  readonly #waiting = new Map<
    string,
    { lane: Lane; texts: Said[]; fresh?: boolean }
  >();
  readonly #work = new Set<Promise<void>>();
  /** Whether a run's files are on this host, and what its runtime makes of them (`agent-files.ts`). */
  readonly #files: AgentFiles;
  #attached = false;
  #closing = false;
  /** `pump` is going; a call from inside it (a run ended, a task was blocked) asks for one more pass. */
  #pumping = false;
  #again = false;

  constructor(deps: TaskRunnerDeps) {
    this.#deps = deps;
    this.#files = new AgentFiles({
      primary: () => deps.machine().id,
      takesImages: (runtimeId, machineId) =>
        deps.sessions.takesImages(runtimeId, machineId),
    });
    deps.board.attach(this);
  }

  /** Begin taking runs: the queue is looked at now, and every time something changes. The runs that went on on SSH machines are looked for. */
  attach(): void {
    this.#attached = true;
    this.#closing = false;
    this.#offSsh?.();
    this.#offSsh = this.#deps.ssh?.onChange(() => {
      this.#lookAgain();
      // A machine linked now can be asked for the worktrees kept while it was away.
      this.#lookAtWorktrees();
    });
    this.#lookAgain();
    this.pump();
  }

  /**
   * The runs waiting for their machine: one whose SSH host is linked now is taken up again; one
   * whose host is down (taken down, refused, or failed) cannot be read on, and is interrupted.
   */
  #lookAgain(): void {
    for (const runId of [...this.#away]) {
      const run = this.#deps.runs.get(runId);
      if (run === undefined || run.status !== "running") {
        this.#away.delete(runId);
        continue;
      }
      const machineId = run.machineId;
      if (!this.#elsewhere(machineId)) {
        this.#away.delete(runId);
        continue;
      }
      const standing = this.#deps.ssh?.standing(machineId) ?? "down";
      if (standing === "trying") continue;
      this.#away.delete(runId);
      if (standing === "down") {
        if (
          this.#deps.runs.finish(run.id, "interrupted", MACHINE_AWAY_TEXT) !==
          undefined
        ) {
          this.#deps.board.runEvent(run.taskId, {
            kind: "run_interrupted",
            runId: run.id,
            body: MACHINE_AWAY_TEXT,
          });
        }
        continue;
      }
      const work = this.#takeUp(run)
        .catch((error: unknown) =>
          this.#deps.warn(
            `[tasks] run ${run.id} of task ${run.taskId} could not be taken up again: ${messageOf(error)}`,
          ),
        )
        .finally(() => this.#work.delete(work));
      this.#work.add(work);
    }
    this.pump();
  }

  /**
   * Stop starting runs and let the ones under way go: their sessions are told to stop, and they
   * end as failures that say the host restarted. A run on an SSH machine is left going there
   * (`#execute`): its session is let go of, nothing is asked of the machine, and the host that
   * starts after takes it up again. Resolves when nothing of this runner is going, or when the
   * grace is over: what is still going then (a git or a runtime that has not answered) is left to
   * the next start, which ends its run as the restart's (`recover`), as the engine's shutdown
   * leaves a reply.
   */
  async detach(): Promise<void> {
    this.#closing = true;
    this.#attached = false;
    this.#offSsh?.();
    this.#offSsh = undefined;
    for (const live of this.#live.values()) {
      if (live.remote) continue;
      live.stopped = "closing";
      if (live.sessionId !== undefined && live.inFlight)
        void this.#deps.sessions.stop(live.sessionId);
    }
    // The sessions on SSH machines are let go of first: their turns settle here as let go, and
    // the runs that worked in them are left going, for the host that starts after.
    this.#deps.sessions.detachRemote();
    await settlesWithin(Promise.allSettled([...this.#work]), DETACH_GRACE_MS);
  }

  /**
   * Runs the last process left going cannot be going: they end, failed. Before anything starts.
   * Save those that went on on SSH machines: they are still going there, and are taken up as
   * their machines are linked (`#lookAgain`).
   */
  recover(): void {
    const goesOn = (run: RunRecord): boolean => this.#elsewhere(run.machineId);
    for (const run of this.#deps.runs.recover(RUN_RESTART_TEXT, goesOn)) {
      if (run.sessionId)
        void this.#deps.sessions.recoverUsage?.(
          run.sessionId,
          run.id,
          run.machineId,
        );
      this.#deps.board.runEvent(run.taskId, {
        kind: "run_failed",
        runId: run.id,
        body: RUN_RESTART_TEXT,
      });
    }
    for (const run of this.#deps.runs.open())
      if (goesOn(run) && run.status === "running") this.#away.add(run.id);
  }

  /* ---------------------------------------------------------------- asking for runs */

  /** The task's first run (it was made workable, or taken out of the backlog). */
  start(taskId: string): void {
    if (!this.#attached) return;
    // A task with subtasks does not run itself: that is the design, not something to warn about.
    if (this.#deps.board.isParent(taskId)) return;
    try {
      this.#queue(taskId);
    } catch (error) {
      // A task that cannot run (no executor, no project) stays a note on the board.
      this.#deps.warn(
        `[tasks] task ${taskId} was not queued: ${messageOf(error)}`,
      );
    }
  }

  /**
   * A new run of a task, in a session of its own that remembers nothing. Refused while the task has
   * a run that has not ended. What was said on the task and never got read still goes: a rerun
   * forgets what the executor did, not what was asked of it.
   */
  rerun(taskId: string): { task: BoardTaskDetail; run: RunRecord } {
    const task = this.#task(taskId);
    if (this.#openIn({ taskId: task.id, agentId: null }).length > 0)
      throw new Error("this task already has a run that has not ended");
    const run = this.#queue(task.id);
    return { task: this.#deps.board.detail(task.id)!, run };
  }

  /** Stop a run: one that waits never starts, one that works is told to stop and ends `interrupted`. */
  interrupt(taskId: string, runId: string): BoardTaskDetail {
    const task = this.#task(taskId);
    const run = this.#deps.runs.get(runId);
    if (run === undefined || run.taskId !== task.id)
      throw new Error(`no such run: ${runId}`);
    if (
      run.status !== "queued" &&
      run.status !== "starting" &&
      run.status !== "running"
    )
      throw new Error("this run has already ended");
    this.#stop(run, "Stopped by the user.");
    return this.#deps.board.detail(task.id)!;
  }

  /** The task is done or cancelled: its runs stop, and so does anything waiting to wake one. */
  stop(taskId: string, why: string): void {
    this.#forget(taskId);
    for (const run of this.#deps.runs.openOf(taskId)) this.#stop(run, why);
  }

  /**
   * An agent is being deleted: fail all open runs belonging to it (either as a mentioned lane or as
   * the task executor) and clear any parked comments waiting to wake it.
   */
  stopAgent(agentId: string, reason: string): void {
    for (const [key, { lane }] of this.#waiting) {
      if (lane.agentId === agentId) {
        this.#waiting.delete(key);
        continue;
      }
      if (lane.agentId === null) {
        const task = this.#deps.tasks.get(lane.taskId);
        if (task !== undefined && this.#executorOf(task) === agentId)
          this.#waiting.delete(key);
      }
    }
    const open = this.#deps.runs.openOfAgent(agentId);
    for (const run of open) this.#failOpen(run, reason);
    if (open.length > 0) this.pump();
  }

  /**
   * The worktree was made from the project's checkout though the task named a base: the base was
   * a task's branch that is gone (`@yuki/reposcan`, `Worktree.baseGone`), whose work is where
   * the checkout is if it landed. Said on the task's timeline, as a line of the host's own that
   * no run reads and no run is woken by: the task was to start from something else, and a run
   * that quietly starts elsewhere is a thing a person should be told.
   */
  async #noteBaseGone(
    task: Task,
    base: string,
    project?: string,
  ): Promise<void> {
    const inProject = project === undefined ? "" : `${project}: `;
    await this.#deps.board.comment(
      task.id,
      `${inProject}This run starts from the project's checkout: the base it was to start from, ${base}, is no longer in the repository.`,
      SYSTEM,
      { deliver: false },
    );
  }

  /**
   * The task is finished, archived or deleted: the worktrees it has, in any of its projects, are
   * for the cleanup to judge and take away (`cleanup.ts`), by the user's rules rather than by this
   * file's "a finished task's clean worktree goes". A run still winding down in it is waited for
   * (a minute at most): the directory must not be taken away while something is working in it, and
   * the rules would keep it anyway. The host going away gives up on the wait: nothing is asked of
   * the board after it.
   *
   * Every worktree the task still has is handed over, a kept one too: a task finished anew,
   * archived or deleted asks here, and what was kept for work in it may be committed by then.
   */
  release(
    task: {
      id: string;
      workspaces: readonly { projectId: string; path: string | null }[];
    },
    attempt = 0,
  ): void {
    if (this.#closing) return;
    // Which worktrees there are still to take away: one taken away has no path any more.
    if (!task.workspaces.some((one) => one.path !== null)) return;
    if (this.active(task.id) && attempt < 12) {
      // Asked again in a moment, unless the host went away in it.
      setTimeout(() => this.release(task, attempt + 1), 5000).unref();
      return;
    }
    void this.#deps.cleanup.releaseTask(task.id).catch((error: unknown) => {
      this.#deps.warn(
        `[tasks] could not tidy the worktrees of task ${task.id}: ${messageOf(error)}`,
      );
    });
  }

  /**
   * The worktrees of every task, looked at in a moment: as a machine is linked — a removal asked
   * while the machine was away did not happen, and a left-alone directory of a machine that is back
   * is listed again (`cleanup.ts`). Which of them goes is the rules' to say, so an unfinished
   * task's worktree is never taken here. The look at the host's start is the cleanup's own
   * (`Tasks.register`, `run("startup")`); a link's moves come several and close together, and
   * the cleanup asks for one look after the last of them (`schedule`).
   */
  #lookAtWorktrees(): void {
    if (this.#closing) return;
    this.#deps.cleanup.schedule("linked");
  }

  withdraw(taskId: string, which: "start" | "executor" = "start"): void {
    for (const run of this.#deps.runs.openOf(taskId))
      if (
        run.status === "queued" &&
        run.agentId === null &&
        (which === "executor" || run.waitsForDeps)
      )
        this.#stop(run);
  }

  active(taskId: string): boolean {
    return this.#deps.runs
      .openOf(taskId)
      .some((run) => run.status === "starting" || run.status === "running");
  }

  /**
   * A comment arrived on the task, and it is read: a run that is going gets it as a user message
   * and carries on; a task with no run going is woken by it, and the comment is what the run that
   * wakes it is asked to work on. Nothing is running that could read it and the task is not worked
   * on any more (`backlog`, `done`, `cancelled`) — then it is a line on the timeline and nothing
   * more.
   *
   * The agents a user's comment mentions are each woken in their own lane to answer it. The
   * executor is woken only by a comment meant for it: one that mentions it, or nobody; one that
   * mentions only others it reads if it is working. `wake: false` (a mentioned agent's answer)
   * wakes nobody at all.
   */
  async deliver(
    taskId: string,
    activity: TaskActivityView,
    options: { wake?: boolean } = {},
  ): Promise<void> {
    if (activity.body === null || activity.actor.kind === "system") return;
    const task = this.#deps.tasks.get(taskId);
    if (task === undefined) return;
    // A note is kept on the timeline and handed to nobody.
    const comment = commentEntry(activity.data);
    if (comment.delivery === "record") return;
    const who =
      activity.actor.kind === "user"
        ? "the user"
        : (this.#deps.agents.get(activity.actor.agentId ?? "")?.name ??
          "another agent");
    const executor = this.#executorOf(task);
    /**
     * What one lane is told of it: the comment, and the files that came with it — a path it can
     * open, or that the file stays on this host (`Attachments.tell`). Told per lane, because two
     * agents of one comment can work on two machines.
     */
    const saidFor = async (agentId: string | null): Promise<Said> => {
      const files = comment.files;
      const id = agentId ?? executor;
      const agent = id === null ? undefined : this.#deps.agents.get(id);
      let lines: string[] = [];
      let images: readonly InputImage[] = [];
      if (files.length > 0) {
        // Unknown, it takes none: a prompt carrying an image the runtime refuses fails the turn.
        const handed = await this.#files.handedTo(agent);
        const told = await this.#deps.attachments.tell(
          { kind: "task", id: task.id },
          files,
          handed.onThisMachine,
          { machineId: agent?.machineId ?? null, images: handed.images },
        );
        lines = [
          "",
          files.length === 1
            ? "It carries this file:"
            : "It carries these files:",
          ...told.lines,
        ];
        images = told.images;
      }
      return {
        text: `A comment from ${who} on task #${task.number}:\n\n${activity.body}${
          lines.length === 0 ? "" : `\n${lines.join("\n")}`
        }`,
        activityId: activity.id,
        ...(images.length === 0 ? {} : { images }),
      };
    };
    const delivery = comment.delivery;
    // Only the user calls agents in: agents mentioning each other could wake one another forever.
    const mentions = activity.actor.kind === "user" ? comment.mentions : [];
    for (const agentId of mentions) {
      if (agentId === executor) continue;
      if (this.#deps.agents.get(agentId) === undefined) {
        this.#deps.warn(
          `[tasks] task ${taskId} mentions agent ${agentId}, which is gone`,
        );
        continue;
      }
      this.#hand({ taskId, agentId }, await saidFor(agentId), true, delivery);
    }
    const forExecutor =
      options.wake !== false && commentNames(mentions, executor);
    // Words left with a task that will not be worked on again are none of the runner's business,
    // and a task with subtasks is not worked on itself: a run of it that is going (an executor
    // above work someone put under it) still reads them, but nothing wakes one.
    this.#hand(
      { taskId, agentId: null },
      await saidFor(null),
      forExecutor &&
        workable(task.status) &&
        !this.#deps.board.isParent(task.id),
      delivery,
    );
  }

  /**
   * Hand words to a lane: into its run that is going (steering the turn in flight, or with the
   * next), or — when `wake` — left for its next run, which this asks for if none is waiting.
   */
  #hand(
    lane: Lane,
    said: Said,
    wake: boolean,
    delivery: CommentDelivery = "steer",
  ): void {
    if (delivery === "restart") {
      // Stop first: a run that never started clears whatever was parked for it, and this comment
      // is parked after that, so the next run is the one that reads it.
      for (const run of this.#openIn(lane))
        if (
          run.status === "queued" ||
          run.status === "starting" ||
          run.status === "running"
        )
          this.#stop(run, "Stopped so a comment can start this work again.");
      if (!wake) return;
      this.#park(lane, said, true);
      this.pump();
      return;
    }
    if (delivery === "queue") {
      // Never join the turn in flight. A run that is open reads this when it ends; none does, and
      // the comment may wake one, so it asks for the next run now.
      if (this.#openIn(lane).length === 0) {
        if (!wake) return;
        this.#park(lane, said);
        this.pump();
      } else {
        this.#park(lane, said);
      }
      return;
    }
    const going = this.#openIn(lane).find(
      (run) => run.status === "starting" || run.status === "running",
    );
    const live = going === undefined ? undefined : this.#live.get(going.id);
    if (going !== undefined && live !== undefined) {
      if (live.inFlight && live.sessionId !== undefined) {
        const sessionId = live.sessionId;
        // In order: a comment with files is ready a moment later than one without.
        live.steering = live.steering.then(async () => {
          try {
            // The turn ended while an earlier one was put in: this one goes in with the next.
            if (!live.inFlight) throw new Error("the turn ended");
            if (!(await this.#deps.sessions.steer(sessionId, said.text)))
              throw new Error("the runtime took no steer");
          } catch (error) {
            // It could not join the turn (the turn ended under it): it goes in with the next.
            this.#deps.warn(
              `[tasks] could not steer run ${going.id}: ${messageOf(error)}`,
            );
            live.pending.push(said);
          }
        });
      } else {
        live.pending.push(said);
      }
      return;
    }
    if (!wake) return;
    // Nobody is reading it now. Leave it with the lane and let the queue decide who reads it: the
    // run already waiting there, or one this comment has to ask for. For the executor that is a
    // continuation, not a restart: the task's session holds what it did, and the comment usually
    // reads as an answer to it. It waits its turn like any run and the comment waits with it.
    // `pump` is where a parked comment turns into a run.
    this.#park(lane, said);
    this.pump();
  }

  /** The lane's runs that have not ended. */
  #openIn(lane: Lane): RunRecord[] {
    return this.#deps.runs
      .openOf(lane.taskId)
      .filter((run) => run.agentId === lane.agentId);
  }

  /** Everything left to read on a task, in every lane of it, goes. */
  #forget(taskId: string): void {
    for (const [key, { lane }] of this.#waiting)
      if (lane.taskId === taskId) this.#waiting.delete(key);
  }

  /**
   * Ask for a run of each task whose comments found nobody to read them. Part of `pump` because
   * that is where the answer to "should something run?" is worked out, and because there are
   * moments other than a comment that change it: a run ending.
   */
  #wakeWaiting(): void {
    for (const [key, { lane, texts, fresh }] of [...this.#waiting]) {
      if (texts.length === 0) {
        this.#waiting.delete(key);
        continue;
      }
      // A run of the lane is in the queue or going: it will read what is waiting.
      if (this.#openIn(lane).length > 0) continue;
      const task = this.#deps.tasks.get(lane.taskId);
      // A mentioned agent answers whatever the task's status; the executor works only a workable one.
      if (
        task === undefined ||
        (lane.agentId === null && !workable(task.status))
      ) {
        this.#waiting.delete(key);
        continue;
      }
      try {
        // The words stay parked for that run to be told, so a wake that got as far as queueing has
        // its answer in the table and survives a restart; only a refusal empties the park.
        this.#queue(lane.taskId, {
          continues: fresh !== true,
          agentId: lane.agentId,
        });
      } catch (error) {
        this.#waiting.delete(key);
        this.#deps.warn(
          `[tasks] task ${lane.taskId} was not woken by a comment: ${messageOf(error)}`,
        );
      }
    }
  }

  /** Leave a comment for the next run of the lane to be told. */
  #park(lane: Lane, said: Said, fresh = false): void {
    const key = laneKey(lane);
    const earlier = this.#waiting.get(key);
    const waiting = [...(earlier?.texts ?? []), said];
    this.#waiting.set(key, {
      lane,
      texts: waiting.slice(-PARK_LIMIT),
      fresh: earlier?.fresh === true || fresh,
    });
  }

  /** Leave several, in order, for the next run of the lane to be told. Nothing to tell is nothing to leave. */
  #parkAll(lane: Lane, texts: Said[]): void {
    if (texts.length === 0) return;
    for (const said of texts) this.#park(lane, said);
  }

  /** The comments a run takes over as it starts. */
  #unpark(lane: Lane): Said[] {
    const key = laneKey(lane);
    const waiting = this.#waiting.get(key);
    this.#waiting.delete(key);
    return waiting?.texts ?? [];
  }

  /* ---------------------------------------------------------------- the executor's tools */

  /** The run of this task that is going now, which is what a session's tools speak for. A session is
   * the task's and outlives a run, so the tools of a session that was opened by an earlier run are
   * asked again each time, and answer with the run that is reading them. */
  workingRunOf(
    taskId: string,
    agentId: string | null = null,
  ): RunRecord | undefined {
    return this.#openIn({ taskId, agentId }).find(
      (run) => run.status === "starting" || run.status === "running",
    );
  }

  /**
   * The run asked the user a question (`tasks/questions.ts`): marked on the row, since a run on an
   * SSH machine outlives the host that read it, so that the host that starts after ends it as a
   * run that asked rather than as one that went quiet.
   */
  asked(runId: string): void {
    this.#deps.runs.setAsked(runId, true);
    const live = this.#live.get(runId);
    if (live !== undefined) live.asked = true;
  }

  /**
   * The user answered (or said they would not): the run that asked is a run like any other again,
   * and what it does next is its own — `finish_task`, another question, or more work.
   */
  answered(runId: string): void {
    this.#deps.runs.setAsked(runId, false);
    const live = this.#live.get(runId);
    if (live !== undefined) live.asked = false;
  }

  /**
   * Words for the executor's next run, on no timeline: what the user said when they did not answer
   * a question goes to the agent alone, since the task's timeline has nothing new to show for it.
   */
  tell(taskId: string, text: string): void {
    this.#hand({ taskId, agentId: null }, { text }, true);
  }

  /**
   * A mentioned agent answers in the thread. The answer is a comment in its name that the
   * executor reads if it is working, and that wakes nobody. Returns what to tell the model.
   */
  async answer(taskId: string, agentId: string, body: string): Promise<string> {
    const run = this.workingRunOf(taskId, agentId);
    const live = run === undefined ? undefined : this.#live.get(run.id);
    if (run === undefined || live === undefined)
      throw new Error(
        "you are not answering on this task now, so there is nothing to answer",
      );
    this.requireGoing(run, "there is nothing to answer");
    const task = this.#task(taskId);
    await this.#deps.board.comment(
      task.id,
      body,
      { kind: "agent", agentId },
      { wake: false },
    );
    live.reported = true;
    this.#deps.runs.reported(run.id);
    return `Your answer is in the thread of #${task.number}.`;
  }

  /**
   * A run's tools write only for a run that is going of its own will. One that was stopped (its
   * task made done, cancelled or archived; its agent deleted) is in its last turn for a moment
   * yet, since a runtime takes a stop, and what the model says in it is not written: not a task
   * moved back to review or onto the board, not a summary posted for an agent that is gone.
   * Throws what the model is told; `undone` completes the sentence.
   */
  requireGoing(run: RunRecord, undone: string): void {
    const going = run.status === "starting" || run.status === "running";
    if (going && this.#live.get(run.id)?.stopped === undefined) return;
    throw new Error(stopped(undone));
  }

  /**
   * The executor says it is done (or stuck). The summary becomes a comment, the task moves to
   * review, and the same words are posted in the conversation the task came from, as the agent.
   * Returns what to tell the model, or throws what it should hear as an error.
   */
  async submit(runId: string, submission: Submission): Promise<string> {
    const run = this.#deps.runs.get(runId);
    const live = this.#live.get(runId);
    if (run === undefined || live === undefined || run.status === "queued")
      throw new Error("this run is not going, so there is nothing to finish");
    if (live.reported)
      throw new Error("this run has already finished the task");
    this.requireGoing(run, "there is nothing to report");
    const task = this.#task(run.taskId);
    const executorId = this.#executorOf(task);
    if (executorId === null)
      throw new Error("this task has no executor to finish it");
    const executor: TaskActor = { kind: "agent", agentId: executorId };
    const summary = submission.summary.trim();
    if (summary === "") throw new Error("finish_task needs a summary");
    // The comment is the executor's own words: the run that wrote it does not read it back.
    await this.#deps.board.comment(task.id, summary, executor, {
      deliver: false,
    });
    // A task the executor found subtasks under takes its status from them, not from this run.
    const split = this.#deps.board.isParent(task.id);
    if (!split)
      this.#deps.board.update(task.id, { status: submission.status }, executor);
    live.reported = true;
    this.#deps.runs.reported(run.id);
    this.#post(task, executorId, summary);
    // A mentioned agent's run answers in the thread; only the executor's run reports a result.
    if (run.agentId === null && !split)
      this.#wakeMaker(task, submission.status, summary);
    return split
      ? `Your summary is posted. Task #${task.number} has subtasks, so its status comes from them: it is [${this.#task(task.id).status}].`
      : `Task #${task.number} is now [${submission.status}] and your summary is posted.`;
  }

  /** The result goes where the task came from, in the executor's name. */
  #post(task: Task, executorId: string, summary: string): void {
    const conversationId = task.originConversationId;
    if (conversationId === null) return;
    try {
      this.#deps.post({
        conversationId,
        agentId: executorId,
        taskId: task.id,
        text: `#${task.number} ${task.title}\n\n${summary}`,
      });
    } catch (error) {
      // A conversation that is gone is not the run's to mourn; the summary is on the task.
      this.#deps.warn(
        `[tasks] task ${task.id} could not post its result: ${messageOf(error)}`,
      );
    }
  }

  /**
   * With `tasks.reactToResults` on, the agent that made the task is woken once, in its lane, to
   * review the result. Nothing it says wakes anyone: its lane's answers are comments that wake nobody,
   * and only an executor's run reaches here. The user's tasks, the executor's own and tasks with no
   * conversation to come back to are left as they are.
   */
  #wakeMaker(task: Task, status: Submission["status"], summary: string): void {
    const makerId = task.createdBy.agentId;
    if (
      this.#deps.reactToResults() !== true ||
      task.originConversationId === null ||
      makerId === null ||
      makerId === this.#executorOf(task)
    )
      return;
    if (this.#deps.agents.get(makerId) === undefined) return;
    const executor = this.#deps.agents.get(this.#executorOf(task) ?? "")?.name;
    this.#hand(
      { taskId: task.id, agentId: makerId },
      {
        text: [
          `This is not a comment from the user. ${executor ?? "The executor"} finished its work on task #${task.number}, "${task.title}", and you made the task, so the result comes to you first. The user is often away: follow it up yourself.`,
          `## Result (status: ${status === "blocked" ? "blocked: the user must act" : "in review"})\n\n${summary}`,
          `## What to do\n\n- Read the work (get_task shows the task and its timeline) and check it against what the task asked.\n- If it is good, say so in the thread; mark the task done if you may.\n- If it is not, comment on the task what is missing: that carries the executor on.\n- Tell the user only what needs their decision.`,
        ].join("\n\n"),
      },
      true,
    );
  }

  /* ---------------------------------------------------------------- the queue */

  #task(taskId: string): Task {
    const task = this.#deps.tasks.find(taskId);
    if (task === undefined) throw new Error(`no such task: ${taskId}`);
    return task;
  }

  /** The agent that executes a task: the assignee when one was named, else the maker. */
  #executorOf(task: Task): string | null {
    return executorOf(task);
  }

  /**
   * Queue a run of a task, or say why it cannot have one. A run that continues the task carries on
   * in the session of the newest run that made one; a rerun and a task's first run open their own.
   */
  #queue(
    taskId: string,
    options: { continues?: boolean; agentId?: string | null } = {},
  ): RunRecord {
    const { runs, board, projects, agents } = this.#deps;
    const task = this.#task(taskId);
    const agentId = options.agentId ?? null;
    if (agentId !== null) {
      if (agents.get(agentId) === undefined)
        throw new Error(
          `the agent mentioned on this task (${agentId}) is not registered`,
        );
    } else {
      const executor = this.#executorOf(task);
      // A task the user made runs too, once it names its executor (`TaskBoard.make`).
      if (executor === null)
        throw new Error("this task has no executor: only an agent's task runs");
      if (board.isParent(task.id))
        throw new Error(
          `#${task.number} has subtasks: it does not run itself, and its status comes from them. Run or comment on a subtask instead`,
        );
      if (agents.get(executor) === undefined)
        throw new Error(executorGoneText(task));
    }
    const project =
      task.projectId === null ? undefined : projects.get(task.projectId);
    if (project === undefined)
      throw new Error("this task's project is gone, so it has nowhere to run");
    const continued =
      options.continues === true
        ? runs.lastSessionOf(task.id, agentId)
        : undefined;
    // Where it works: its agent's machine (every agent of this host's is on one), else the
    // project's.
    const laneAgentId = agentId ?? this.#executorOf(task);
    const machineId =
      (laneAgentId === null
        ? undefined
        : this.#deps.agents.get(laneAgentId)?.machineId) ?? project.machineId;
    // The executor's run that starts the work (a first run, a rerun) waits for the task's
    // dependencies; one woken by a comment carries on work that started, and a mentioned agent
    // only answers.
    const run = runs.create(
      task.id,
      machineId,
      continued?.id ?? null,
      agentId,
      agentId === null && options.continues !== true,
    );
    board.runEvent(task.id, {
      kind: "run_queued",
      runId: run.id,
      ...(actorOf(run) === undefined ? {} : { actor: actorOf(run) }),
    });
    this.pump();
    return runs.get(run.id)!;
  }

  /**
   * Start the runs that can start. Cheap, and safe to call whenever anything may have changed,
   * from inside a pass too: such a call (a run withdrawn, a task blocked) asks for one more pass
   * after this one rather than a pass inside it.
   */
  pump(): void {
    if (!this.#attached || this.#closing) return;
    if (this.#pumping) {
      this.#again = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#again = false;
        this.#pass();
      } while (this.#again && this.#attached && !this.#closing);
    } finally {
      this.#pumping = false;
    }
  }

  /**
   * One look at the queue, oldest first. The order of the reasons is the order of the questions:
   * is the task's lane free, is what the task waits for resolved, is its machine linked. This
   * machine is there, and online, for as long as the host is; an SSH machine is there while its
   * host is linked (`machine_offline`).
   */
  #pass(): void {
    // A comment is such a moment: it is a request for the executor to look at the task again.
    this.#wakeWaiting();
    const { runs, board } = this.#deps;
    const graph = board.graph();
    for (const run of runs.queued()) {
      if (run.agentId === null && graph.hasChildren(run.taskId)) {
        // A task with subtasks does not run itself; this run should have been withdrawn with it
        // (its `subtask` entries say why).
        this.withdraw(run.taskId, "executor");
        continue;
      }
      const gate = run.waitsForDeps ? graph.gate(run.taskId) : undefined;
      if (gate?.state === "broken") {
        // It will never start on its own: the board blocks the task and withdraws this run.
        board.blockOnCancelled(run.taskId);
        continue;
      }
      const machine = this.#machineOf(run.machineId);
      let reason: TaskQueueReason | null = null;
      // Busy is a run of the lane going, and a worktree of the task being taken away under it:
      // `runs.start` is what the rules' own question (`running`) reads, and this question and
      // that one are each asked and answered in one breath (`cleanup.ts`, `#takeOne`), so a run
      // and a removal never find the worktree free at the same time.
      if (runs.busy(run) || this.#deps.cleanup.taking(run.taskId))
        reason = "task_busy";
      else if (gate?.state === "waiting") reason = "waiting_deps";
      else if (
        machine === undefined ||
        (this.#elsewhere(machine.id) &&
          this.#deps.ssh?.standing(machine.id) !== "online")
      )
        reason = "machine_offline";
      if (reason !== null) {
        if (runs.setQueueReason(run.id, reason)) board.runEvent(run.taskId);
        continue;
      }
      if (!runs.start(run.id)) continue;
      board.runEvent(run.taskId);
      const work = this.#execute(runs.get(run.id)!)
        .catch((error: unknown) =>
          this.#deps.warn(
            `[tasks] run ${run.id} could not be settled: ${messageOf(error)}`,
          ),
        )
        .finally(() => this.#work.delete(work));
      this.#work.add(work);
    }
  }

  /**
   * Whether a run works on another machine than this host's own: the one `#away` holds its runs
   * for, whose queue waits for its host to be linked, and whose session the host is a thin client
   * of (`agent-files.ts` says which machine is this one's).
   */
  #elsewhere(machineId: string | null): machineId is string {
    return (
      machineId !== null && !onThisHost(this.#deps.machine().id, machineId)
    );
  }

  /**
   * The machine a run works on, as the queue reads it: this one as it is, an SSH one as its host
   * says; undefined for one that is not this host's any more.
   */
  #machineOf(machineId: string | null): { id: string } | undefined {
    if (!this.#elsewhere(machineId)) return this.#deps.machine();
    return this.#deps.ssh?.machineOf(machineId);
  }

  /**
   * Stop a run, saying why. A run withdrawn by the board has no words of its own (`why` absent):
   * the board's entry next to it says why, in the reader's language.
   */
  #stop(run: RunRecord, why?: string): void {
    const live = this.#live.get(run.id);
    if (live === undefined) {
      // It never started: it never will. Nothing is going to read what was left for it, and the
      // user asked for the task to stop, so the words stay on the timeline and the queue is clear.
      this.#waiting.delete(laneKey(laneOf(run)));
      if (
        this.#deps.runs.finish(run.id, "interrupted", why ?? null) !== undefined
      ) {
        this.#deps.board.runEvent(run.taskId, {
          kind: "run_interrupted",
          runId: run.id,
          body: why,
          ...(actorOf(run) === undefined ? {} : { actor: actorOf(run) }),
        });
        this.pump();
      }
      return;
    }
    live.stopped ??= "interrupt";
    live.stopError ??= why;
    if (live.inFlight && live.sessionId !== undefined)
      void this.#deps.sessions.stop(live.sessionId);
  }

  /**
   * A session on an SSH machine is ended from the host's page (`sshHosts.stopSession`): the run
   * that works in it is stopped, as the user stopped it, before the machine ends the session.
   */
  sessionEnded(nativeId: string): void {
    for (const [runId, live] of this.#live) {
      const record =
        live.sessionId === undefined
          ? undefined
          : this.#deps.sessions.get(live.sessionId);
      if (record?.nativeId !== nativeId) continue;
      const run = this.#deps.runs.get(runId);
      if (run !== undefined)
        this.#stop(run, "The session was ended from the SSH host's page.");
    }
  }

  /**
   * Fail an open run immediately because its agent is gone, aborting any live session and
   * recording the failure synchronously so nothing remains queued/starting/running.
   */
  #failOpen(run: RunRecord, reason: string): void {
    this.#waiting.delete(laneKey(laneOf(run)));
    const live = this.#live.get(run.id);
    if (live !== undefined) {
      live.stopped ??= "failed";
      live.stopError ??= reason;
      if (live.inFlight && live.sessionId !== undefined)
        void this.#deps.sessions.stop(live.sessionId);
    }
    if (this.#deps.runs.finish(run.id, "failed", reason) !== undefined) {
      this.#deps.board.runEvent(run.taskId, {
        kind: "run_failed",
        runId: run.id,
        body: reason,
        ...(actorOf(run) === undefined ? {} : { actor: actorOf(run) }),
      });
    }
  }

  /* ---------------------------------------------------------------- a run */

  async #execute(run: RunRecord): Promise<void> {
    const live: Live = {
      inFlight: false,
      pending: [],
      steering: Promise.resolve(),
      read: false,
      reported: false,
      asked: false,
      stopped: undefined,
      said: "",
      remote: false,
    };
    this.#live.set(run.id, live);
    let ended: Ended;
    try {
      ended = (await this.#drive(run, live)).ended;
    } catch (error) {
      // Nothing here should throw: a run is not left going because something did. What it said
      // is in the host's log, since it is no sentence of this host's.
      this.#deps.warn(
        `[tasks] run ${run.id} of task ${run.taskId} could not be carried out: ${messageOf(error)}`,
      );
      ended = { status: "failed", error: THE_RUN_FAILED };
    } finally {
      // The run works in its session no more: what its agent's change while it did left for the
      // session is done now (`Sessions.remodel`, `retireAgent`).
      if (live.sessionId !== undefined)
        this.#deps.sessions.runOver(live.sessionId);
    }
    await this.#end(run, live, ended);
  }

  /**
   * Take up a run that went on on an SSH machine while no host read it (the host started again):
   * its session there is attached from what the transcript stood at, the turn under way (if any)
   * is read to its end, and the run carries on as any. A session the machine no longer has ends
   * the run as interrupted, saying so.
   */
  async #takeUp(run: RunRecord): Promise<void> {
    const live: Live = {
      inFlight: false,
      pending: [],
      steering: Promise.resolve(),
      read: true,
      reported: run.reported,
      asked: run.asked,
      stopped: undefined,
      said: "",
      remote: true,
    };
    this.#live.set(run.id, live);
    let ended: Ended;
    try {
      ended = (await this.#takenUp(run, live)).ended;
    } catch (error) {
      this.#deps.warn(
        `[tasks] run ${run.id} of task ${run.taskId} could not be taken up again: ${messageOf(error)}`,
      );
      ended = { status: "failed", error: THE_RUN_FAILED };
    } finally {
      if (live.sessionId !== undefined)
        this.#deps.sessions.runOver(live.sessionId);
    }
    await this.#end(run, live, ended);
  }

  async #takenUp(run: RunRecord, live: Live): Promise<{ ended: Ended }> {
    const { tasks, agents, projects } = this.#deps;
    const task = tasks.get(run.taskId);
    if (task === undefined)
      return { ended: { status: "failed", error: "The task is gone." } };
    const mentioned = run.agentId !== null;
    const agentId = run.agentId ?? this.#executorOf(task);
    const agent = agentId === null ? undefined : agents.get(agentId);
    if (agent === undefined)
      return {
        ended: {
          status: "failed",
          error: mentioned
            ? `The agent mentioned on this task (${agentId}) is not registered.`
            : `${capitalized(executorGoneText(task))}.`,
        },
      };
    const project =
      task.projectId === null ? undefined : projects.get(task.projectId);
    if (project === undefined)
      return {
        ended: { status: "failed", error: "The task's project is gone." },
      };
    const record =
      run.sessionId === null
        ? undefined
        : this.#deps.sessions.get(run.sessionId);
    // A session the machine no longer has (or one the run never opened): the run cannot be read
    // on. The machine's own words may carry what a page does not show: kept to a line's worth.
    const gone = (why: string): { ended: Ended } => ({
      ended: {
        status: "interrupted",
        error: `The host was restarted, and the run could not be read on from its machine (${why.replace(/[{}[\]<>]/g, "").slice(0, 120)}), so it is interrupted.`,
      },
    });
    if (record === undefined) return gone("its session was never opened");
    // The host's tools are served to the session again from here: the ones it was opened with
    // went with the host that stopped.
    const tools =
      record.taskId === null
        ? undefined
        : await this.#deps.tools?.(agent.id, record.taskId);
    const taken = await this.#deps.sessions.rejoin(
      record,
      agent,
      tools,
      run.id,
    );
    if ("gone" in taken) {
      await this.#deps.sessions.recoverUsage?.(
        record.id,
        run.id,
        run.machineId,
      );
      await tools?.close().catch(() => undefined);
      return gone(taken.why);
    }
    live.sessionId = record.id;
    return await this.#turns(run, live, {
      task,
      agent,
      mentioned,
      session: record,
      name: `#${task.number} ${task.title}`,
      prompt: "",
      images: [],
      first: taken.outcome,
    });
  }

  /** A run's end, as both a run that started here and one taken up again come to it. */
  async #end(run: RunRecord, live: Live, ended: Ended): Promise<void> {
    if (
      live.remote &&
      live.sessionId !== undefined &&
      ended.status === "interrupted" &&
      live.stopped === undefined &&
      this.#closing
    ) {
      // The host stopped under a run that goes on on its machine: the run is left as it stands,
      // going there, for the host that starts after to take up (`detach`, `recover`).
      this.#live.delete(run.id);
      return;
    }
    if (live.stopped === "closing")
      ended = { status: "failed", error: RUN_RESTART_TEXT };
    else if (live.stopped === "failed" && ended.status !== "completed")
      ended = { status: "failed", error: live.stopError ?? "The run failed." };
    else if (live.stopped === "interrupt" && ended.status !== "completed")
      ended = {
        status: "interrupted",
        error: live.stopError ?? "Stopped by the user.",
      };
    // A run's end says why, always. A turn that ended as stopped while nothing here stopped the
    // run (the user and the host each say so above) is said to be what it is.
    if (ended.status === "interrupted" && ended.error === undefined) {
      this.#deps.warn(
        `[tasks] run ${run.id} of task ${run.taskId} was interrupted: its session's turn was stopped, and nothing here stopped the run`,
      );
      ended = { status: "interrupted", error: STOPPED_OUTSIDE };
    }
    this.#live.delete(run.id);
    const done = this.#deps.runs.finish(
      run.id,
      ended.status,
      ended.error ?? null,
      ended.failure,
    );
    if (done !== undefined) {
      this.#deps.board.runEvent(run.taskId, {
        kind: `run_${ended.status}` as
          | "run_completed"
          | "run_failed"
          | "run_interrupted",
        runId: run.id,
        ...(actorOf(run) === undefined ? {} : { actor: actorOf(run) }),
        ...(ended.status === "completed"
          ? live.asked && !live.reported
            ? { body: ASKED_ENDED_TEXT }
            : {}
          : ended.error === undefined
            ? {}
            : { body: ended.error }),
      });
    }
    // What was said on the task and this run never told to anyone. A stop is a full stop, and a run
    // that died before it was briefed is not asked again by the same comment — a task that cannot
    // start would else wake itself forever. The words are on the task's timeline either way, and a
    // comment that arrives later asks again.
    const lane = laneOf(run);
    // A comment that stopped this run to start again is parked as fresh, and stays: the run that
    // ends here is the one it stopped, and the next one is what reads it. Anything else a stop
    // left parked goes with the run.
    const fresh = this.#waiting.get(laneKey(lane))?.fresh === true;
    if (live.stopped === undefined && live.read)
      this.#parkAll(lane, live.pending.splice(0));
    else if (!fresh) this.#waiting.delete(laneKey(lane));
    // A comment left unread, a run that has now ended, a task still being worked on: that is a run.
    this.pump();
  }

  /** Everything between "the run may start" and "the first words are given". */
  async #drive(run: RunRecord, live: Live): Promise<{ ended: Ended }> {
    const { board, runs, tasks, agents, projects } = this.#deps;
    const task = tasks.get(run.taskId);
    if (task === undefined)
      return { ended: { status: "failed", error: "The task is gone." } };
    // The executor, or the agent this lane is: a mentioned agent answers, it does not execute.
    const mentioned = run.agentId !== null;
    const agentId = run.agentId ?? this.#executorOf(task);
    const agent = agentId === null ? undefined : agents.get(agentId);
    if (agent === undefined)
      return {
        ended: {
          status: "failed",
          error: mentioned
            ? `The agent mentioned on this task (${agentId}) is not registered.`
            : `${capitalized(executorGoneText(task))}.`,
        },
      };
    const project =
      task.projectId === null ? undefined : projects.get(task.projectId);
    if (project === undefined)
      return {
        ended: { status: "failed", error: "The task's project is gone." },
      };
    // Every project it works in, the first first: each has to be there, and on the machine this
    // run works on, since one session has one machine under it. Built here, and filled with the
    // worktrees below.
    const where: Where[] = [];
    for (const one of task.workspaces) {
      const there =
        one.projectId === project.id ? project : projects.get(one.projectId);
      if (there === undefined)
        return {
          ended: {
            status: "failed",
            error: "A project this task works in is gone.",
          },
        };
      if (there.machineId !== project.machineId)
        return {
          ended: {
            status: "failed",
            error: `${nameOfProject(there)} is on another machine than this task's first project: a task's worktrees are all on one machine.`,
          },
        };
      where.push({
        projectId: there.id,
        name: nameOfProject(there),
        ...(there.description === undefined
          ? {}
          : { description: there.description }),
        cwd: there.path,
        branch: null,
      });
    }
    // Whoever is to work in a project is to run on the machine it is on (the page is told so as
    // the task is made): stood by here, where the run starts.
    const machineId = agent.machineId ?? this.#deps.machine().id;
    if (machineId !== project.machineId)
      return {
        ended: {
          status: "failed",
          error: `${agent.name} runs on another machine than this task's project: whoever is to work in a project is to run on the machine it is on.`,
        },
      };
    // On an SSH machine the session is the machine's, and the host's a thin client of it
    // (`ssh/runtimes.ts`): as the host stops, the run goes on there.
    const remote = this.#elsewhere(machineId);
    live.remote = remote;

    // A runtime that takes no tools from the host cannot be told to report on the task, and a run
    // that cannot report is a run that fails at its end: it is not started. Asked of its machine.
    const refused = await this.#deps.sessions
      .refusedOf(agent.runtime, machineId)
      .catch(() => ({}) as RefusedSessionOptions);
    if (
      refused.mcpServers !== undefined ||
      refused.mcpServerCredentials !== undefined
    )
      return {
        ended: {
          status: "failed",
          error: `${this.#deps.runtimes.label(agent.runtime, agent.machineId)} takes no tools from the host, so an agent on it cannot report on a task. Give the task to an agent on another runtime.`,
        },
      };

    // Where it works: a worktree a project in `worktree`, the project's own directory in `local`.
    // They are made one after another, the first first, and every one is made before the session
    // opens: a task that works in two projects works in both or in neither.
    if (task.workspaceMode === "worktree") {
      // The machine the work is on: this one, or an SSH host, which makes the worktree and fills
      // it by the same rules (`machine-work.ts`). Nothing here asks which kind it is.
      const machine = this.#deps.machineOf(machineId);
      for (const [at, one] of where.entries()) {
        const there =
          one.projectId === project.id ? project : projects.get(one.projectId)!;
        const before = task.workspaces.find(
          (row) => row.projectId === one.projectId,
        );
        // The base is worked out now: one the task depends on may be done, and its branch gone.
        // The one the task named is the first project's alone. A base that names a task's branch
        // that is gone is no base, by the rule of the machine's own git (`@yuki/reposcan`,
        // `prepareWorktree`), the same here and over ssh; the worktree says when it was so.
        const asked = board.baseFor(task, one.projectId);
        const why = asked.why;
        const base = asked.base;
        let made: Worktree;
        try {
          made = await machine.worktree({
            projectPath: there.path,
            projectId: there.id,
            number: task.number,
            base,
            known: before?.branch ?? null,
            primary: at === 0,
            place: before?.path ?? null,
          });
        } catch (error) {
          return {
            ended: {
              status: "failed",
              error: this.#noWorktree(
                error,
                why,
                run,
                remote ? machineId : null,
                at === 0 ? undefined : one.name,
              ),
            },
          };
        }
        if (made.baseGone === true && base !== null)
          await this.#noteBaseGone(task, base, at === 0 ? undefined : one.name);
        one.cwd = made.cwd;
        one.branch = made.branch;
        if (before?.path !== made.path)
          board.setWorktree(task.id, one.projectId, made.path, made.branch);
      }
      if (live.stopped !== undefined)
        return { ended: { status: "interrupted" } };
      // The dependencies the project installs, cloned from what an earlier task of the same
      // lockfile left rather than installed over again (`deps.ts`), where the machine does not
      // fill a worktree as it makes it. Nothing of it fails the run — an install that could not be
      // made is a line in the log, and the executor installs what it needs as it always did.
      for (const one of where) {
        if (live.stopped !== undefined)
          return { ended: { status: "interrupted" } };
        const inProject =
          one.projectId === project.id ? project : projects.get(one.projectId);
        if (inProject === undefined) continue;
        await machine.deps({
          projectPath: inProject.path,
          worktreePath: one.cwd,
          projectId: one.projectId,
        });
      }
    }
    // What the session is opened on: the first project's, where its own directory is.
    const place = where[0]!;
    const cwd = place.cwd;

    // The session: the one this run continues, or a new one of the agent — none of what it said in
    // the conversation. A continuation is the session of the run before; a session whose
    // runtime side is gone comes back as a new one, and the run is told the whole brief again.
    const continued =
      run.continuesRunId === null ? undefined : runs.get(run.continuesRunId);
    const reused = continued?.sessionId == null ? undefined : continued;
    const record = this.#deps.sessions.forTask({
      agent,
      taskId: task.id,
      cwd,
      existing: reused?.sessionId ?? null,
    });
    const name = `#${task.number} ${task.title}`;
    let opened: OpenSession;
    try {
      opened = await this.#deps.sessions.open(record, agent, name);
    } catch (error) {
      return {
        ended: this.#couldNotRun(
          error,
          run,
          this.#deps.runtimes.label(agent.runtime, agent.machineId),
        ),
      };
    }
    // The record the runtime session is on: the one asked for, or a new one if the runtime's own
    // was gone.
    const session = opened.record;
    runs.setSession(run.id, session.id, cwd);
    live.sessionId = session.id;
    // Whether there is something to carry on from: a session whose runtime side was lost comes
    // back as a new one, and a run with nothing above it is told the whole brief again.
    const carriesOn =
      reused !== undefined && opened.record.id === reused.sessionId;
    if (live.stopped !== undefined) return { ended: { status: "interrupted" } };

    runs.running(run.id);
    if (!mentioned && task.status !== "in_progress" && !board.isParent(task.id))
      board.update(task.id, { status: "in_progress" }, SYSTEM);
    board.runEvent(task.id, {
      kind: "run_started",
      runId: run.id,
      data: { workspace: cwd },
      ...(actorOf(run) === undefined ? {} : { actor: actorOf(run) }),
    });

    // What was said on the task: while the session was being made, and (for a run woken by a
    // comment, or queued while comments arrived) whatever waited for this run to start. From here
    // on, anything said is this run's to read or the next one's.
    const words = [...this.#unpark(laneOf(run)), ...live.pending.splice(0)];
    live.read = true;
    const told = mentioned
      ? // The work is in the projects, whichever directory this agent answers from.
        this.#mentionedOf(task, agent.name, where, carriesOn)
      : carriesOn
        ? this.#carryOnOf(task, where, words.length > 0)
        : this.#promptOf(task, where);
    let prompt = told;
    // The description's files go with the first brief (and a first mention), as a comment's do
    // with the comment: a path to open, and pictures as images when the runtime takes them.
    let images: InputImage[] = [];
    if (!carriesOn && task.descriptionAttachments.length > 0) {
      const files = await this.#descriptionFiles(task, agent);
      if (files.lines.length > 0)
        prompt = `${prompt}\n\n${files.lines.join("\n")}`;
      images = [...files.images];
    }
    if (words.length > 0)
      prompt = `${prompt}\n\n${words.map((item) => item.text).join("\n\n")}`;
    // The first prompt of the turn. A comment that joins a turn already going is text (`#hand`).
    images = [...images, ...words.flatMap((item) => item.images ?? [])].slice(
      0,
      MAX_IMAGES,
    );

    return await this.#turns(run, live, {
      task,
      agent,
      mentioned,
      session,
      name,
      prompt,
      images,
      first: undefined,
    });
  }

  /** What the description's files say to one agent: paths it can open, and images for the model. */
  async #descriptionFiles(
    task: Task,
    agent: AgentSnapshot,
  ): Promise<{ lines: string[]; images: readonly InputImage[] }> {
    const files = task.descriptionAttachments;
    if (files.length === 0) return { lines: [], images: [] };
    const handed = await this.#files.handedTo(agent);
    const told = await this.#deps.attachments.tell(
      { kind: "task", id: task.id },
      files,
      handed.onThisMachine,
      { machineId: agent.machineId, images: handed.images },
    );
    return {
      lines: [
        files.length === 1
          ? "The description carries this file:"
          : "The description carries these files:",
        ...told.lines,
      ],
      images: told.images,
    };
  }

  /**
   * The turns of a run, from its first words to the session's quiet for good: a comment read,
   * a reminder, a report. `first` stands in for the first words where the run takes up a turn
   * that is under way already, on a session found again on its machine (null: none was).
   */
  async #turns(
    run: RunRecord,
    live: Live,
    work: {
      task: Task;
      agent: AgentSnapshot;
      mentioned: boolean;
      session: SessionRecord;
      name: string;
      prompt: string;
      images: readonly InputImage[];
      first: Promise<RunOutcome> | null | undefined;
    },
  ): Promise<{ ended: Ended }> {
    const { board, runs } = this.#deps;
    const { task, agent, mentioned, session, name } = work;
    let prompt = work.prompt;
    let images = work.images;
    let first = work.first;
    for (;;) {
      if (live.stopped !== undefined)
        return { ended: { status: "interrupted" } };
      live.inFlight = true;
      let outcome!: RunOutcome & { record: SessionRecord };
      let notRun: unknown;
      const turn = async (
        onStart?: (start: { sessionId: string; runFrom: number }) => void,
      ) => {
        if (first !== undefined) {
          const underWay = first;
          first = undefined;
          return { ...(await (underWay ?? NOTHING_ENDED)), record: session };
        }
        return this.#deps.sessions.run(session, agent, prompt, name, {
          go: () => !this.#closing && live.stopped === undefined,
          images,
          taskRunId: run.id,
          ...(onStart ? { onStart } : {}),
        });
      };
      try {
        outcome = mentioned
          ? await turn()
          : await this.#deps.chats.turn(
              task.id,
              run.id,
              agent,
              session.id,
              turn,
            );
      } catch (error) {
        notRun = error;
      }
      // No turn is under way now, whether it ended or could not run: a steer still being put
      // together lands in `pending`, for the next turn, or, when there is none, for the next run.
      live.inFlight = false;
      await live.steering;
      if (notRun !== undefined)
        return {
          ended: this.#couldNotRun(
            notRun,
            run,
            this.#deps.runtimes.label(agent.runtime, agent.machineId),
          ),
        };
      const said = lastSaid(outcome.rows);
      if (said.trim() !== "") live.said = said;
      if (live.stopped !== undefined || outcome.end.status === "aborted")
        return { ended: { status: "interrupted" } };
      if (outcome.end.status === "failed") {
        // The run says why in a sentence a person reads; the runtime's own words go to the log.
        const runtime = this.#deps.runtimes.label(
          agent.runtime,
          agent.machineId,
        );
        const explained = explain(
          outcome.end,
          runtime,
          this.#deps.runtimes.elsewhere?.(agent.machineId) ?? null,
        );
        this.#deps.warn(
          `[tasks] run ${run.id} of task ${task.id} failed: ${explained.detail}`,
        );
        return {
          ended: {
            status: "failed",
            error: explained.text,
            failure: {
              code: outcome.end.failure ?? "unknown",
              retryable: false,
            },
          },
        };
      }
      // Comments that came while the turn was ending go in with the next.
      if (live.pending.length > 0) {
        const next = live.pending.splice(0);
        prompt = next.map((item) => item.text).join("\n\n");
        images = next.flatMap((item) => item.images ?? []).slice(0, MAX_IMAGES);
        continue;
      }
      if (mentioned) {
        // An answer that never went to the thread goes there now: what it said last is it.
        if (!live.reported && live.said.trim() !== "")
          await board.comment(
            task.id,
            live.said,
            { kind: "agent", agentId: agent.id },
            {
              wake: false,
            },
          );
        return { ended: { status: "completed" } };
      }
      if (live.reported) return { ended: { status: "completed" } };
      // It asked the user and the turn ended: the run is done, and the task waits for them
      // (`questions.ts` put it in `blocked`). Nothing is reminded, and nothing failed.
      if (live.asked) return { ended: { status: "completed" } };
      const current = runs.get(run.id);
      if (current?.nudged !== true) {
        runs.nudged(run.id);
        board.runEvent(task.id, { kind: "run_nudged", runId: run.id });
        prompt = NUDGE;
        continue;
      }
      return {
        ended: {
          status: "failed",
          error: "The run ended without calling finish_task.",
        },
      };
    }
  }

  /**
   * A run whose session could not be opened, or whose turn could not be given, as the timeline
   * reads it. What the sessions say of a runtime that is not there is a sentence of the host's
   * own already; what they say of one that would not open a session carries the runtime's words,
   * which are for the host's log (`Unavailable`).
   */
  #couldNotRun(error: unknown, run: RunRecord, label: string): Ended {
    // A refusal of the host's own (`machine_offline`) is a sentence already.
    const said =
      (error instanceof Unavailable && error.cause === undefined) ||
      error instanceof Refusal;
    if (!said)
      this.#deps.warn(
        `[tasks] run ${run.id} of task ${run.taskId} could not run: ${error instanceof Error ? error.message : messageOf(error)}`,
      );
    return {
      status: "failed",
      error: said
        ? messageOf(error)
        : `${label} could not open the session this run works in. Its own words are in the host's log.`,
      // Sorted as the runtime's failure is (not installed, not allowed), where it can be.
      failure: failureFromThrown(
        error instanceof Unavailable ? (error.cause ?? error) : error,
      ),
    };
  }

  /**
   * Why the worktree could not be made, as the timeline reads it: what git said is for the
   * host's log. `why` says where a derived base came from, when the task has one.
   */
  #noWorktree(
    error: unknown,
    why: string | undefined,
    run: RunRecord,
    machineId: string | null,
    project?: string,
  ): string {
    const inProject = project === undefined ? "" : `${project}: `;
    // On an SSH machine the remote program's words come back in a refusal: the same two, kept apart.
    const failure =
      error instanceof WorktreeFailure
        ? error
        : error instanceof Refusal
          ? new WorktreeFailure(
              error.message,
              String(error.problem.params?.detail ?? ""),
            )
          : undefined;
    const said = `[tasks] run ${run.id} of task ${run.taskId}: the worktree${project === undefined ? "" : ` of ${project}`} could not be made${why === undefined ? "" : ` (${why})`}: ${failure?.said ?? messageOf(error)}`;
    this.#deps.warn(said);
    // A page shows a sentence only; what git said is in the host's log, and on an SSH machine in
    // that host's Details too, where the user looks.
    if (failure !== undefined && machineId !== null)
      this.#deps.ssh?.note?.(machineId, said);
    if (failure === undefined) return `${inProject}${THE_RUN_FAILED}`;
    const words =
      why === undefined
        ? failure.message
        : `The worktree could not be made: ${why}. Git's own words are in the ${machineId === null ? "host's log" : "SSH host's Details"}.`;
    return `${inProject}${words}`;
  }

  /** What the executor is told first: the task, its projects, where it works, and how it reports. */
  #promptOf(task: Task, where: readonly Where[]): string {
    const conversation =
      task.originConversationId === null
        ? undefined
        : this.#deps.conversations.get(task.originConversationId);
    return [
      `You are the executor of task #${task.number}, "${task.title}". This is a session of its own: you have no memory of the conversation the task came from, and everything you need is here.`,
      `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      conversation === undefined
        ? undefined
        : `It came from the conversation "${conversation.name}" (id ${conversation.id}); your result is posted there.`,
      aboutProject(where),
      `## Where you work\n\n${workingInAll(where)}`,
      `## Reporting\n\n${REPORTING}\n- The user may comment on the task while you work; their comments reach you as messages, and a comment left once this run has ended wakes another one, in this session. Other agents the user mentions on the task answer in its thread; their answers reach you while you work.\n- Merging (opening a pull request) is decided after review: do not merge into the main branch unless the task says to.\n- get_task shows the whole task with its timeline.`,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
  }

  /**
   * What a run that continues the task's session is told instead of the brief: the task and the
   * project are already above it, so it is told where the task stands now, that what was said on it
   * follows below, and how to report again. Repeating the brief would only bury the comment it is
   * here for. Nothing below it happens when the host was restarted between the comment and this
   * run — what is left to read is on the task, and it is told to look.
   */
  #carryOnOf(task: Task, where: readonly Where[], hasWords: boolean): string {
    const standing: Record<string, string> = {
      in_review:
        "It is in review: you reported it, and what follows is the user's answer to that — a change " +
        "they want on top of what you did, or the thing you asked them for.",
      blocked:
        "You stopped because you needed the user. What follows is what they said, which may be the " +
        "answer you were waiting for.",
    };
    return [
      `You are the executor of task #${task.number}, "${task.title}", again. This is the session your earlier run worked in: what you read, changed and reported above is your own work, and the task came back to you because something was said on it.`,
      `## Where the task stands\n\n${
        standing[task.status] ??
        `It is [${task.status}] and being worked on: what follows is what people on the task want of it now.`
      }\n\nRead what is above before you read the project again, and do not redo what you already did. get_task shows the whole task with its timeline, including anything changed since you were first briefed.`,
      `## Where you work\n\n${workingInAll(where)}`,
      `## Reporting\n\n${ROUND_REPORTING}\n- Merging (opening a pull request) is decided after review: do not merge into the main branch unless the task says to.`,
      hasWords
        ? "What was said on the task is below."
        : "Nothing was left for you to read below it: open get_task, and answer what its timeline last asked of the task.",
    ].join("\n\n");
  }

  /**
   * What a mentioned agent is told: whose task it is, that it is asked for its view and not to take
   * the work over, where the work is, and how to answer. The comment that called it in follows.
   */
  #mentionedOf(
    task: Task,
    name: string,
    where: readonly Where[],
    carriesOn: boolean,
  ): string {
    const executorId = this.#executorOf(task);
    const executor =
      executorId === null ? undefined : this.#deps.agents.get(executorId)?.name;
    return [
      carriesOn
        ? `You were mentioned on task #${task.number}, "${task.title}", again. This is the session you answered in before: what is above is your own reading and your own answers.`
        : `You are ${name}, and you were mentioned on task #${task.number}, "${task.title}". ${executor === undefined ? "Another agent" : executor} is its executor and does the work; the user asked for you in the task's thread. You are not taking the task over: read it, look at the work if that helps, and answer.`,
      carriesOn
        ? undefined
        : `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      `## Where the work is\n\n${workIsAt(where)}. The executor works there too: change nothing unless the comment asks you to.`,
      `## Answering\n\n- comment_task posts your answer in the task's thread, in your name; the user and the executor read it there. When you have answered, stop: there is nothing to finish, and you are woken again in this session the next time you are mentioned.\n- If you stop without comment_task, what you said last is posted as your answer.\n- get_task shows the whole task with its timeline.`,
      "What you were asked is below.",
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
  }
}
