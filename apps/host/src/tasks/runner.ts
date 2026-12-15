/*
 * Ported from eta (`apps/eta/src/tasks/runner.ts`), 0xfe-project/eta at the commit in VENDORED.md,
 * under the MIT license.
 *
 * Changed from eta:
 * - A run's session is this host's (`sessions/index.ts`): a row owned by the execution chat,
 *   opened on the agent's runtime through oar, its transcript the run's log. It is told the agent's
 *   standing instructions as a conversation's session is. The host's tools come to it over MCP
 *   (`tools.ts`), and a runtime that refuses them (`mcpServers`) is not started at all: the run
 *   fails at once, saying why in a sentence.
 * - A run works where its project is: on this machine, or on an SSH host's (`ssh/hosts.ts`),
 *   where the remote program makes the worktree and the session is a thin client's of the one
 *   there (`ssh/runtimes.ts`). A queued run waits for its machine (`machine_offline`); a run on
 *   an SSH machine goes on there while the host is down (nothing is asked of the machine as the
 *   host stops), and the host that starts after takes it up again (`#execute`) or, where the
 *   machine cannot be reached, ends it as interrupted.
 * - Left out, with what they belong to: the hooks of the features around a run (`beforeRun`,
 *   `afterRun`), usage by run, the
 *   multi-machine kinds of failure (`LinkError`), and the watching of a session's activity
 *   (`#watchActivity`), which eta's Captain reads to catch a hung run and nothing here reads. A
 *   run's `lastEventAt` moves when the run itself moves, not with every entry of its transcript.
 * - TaskBriefing prepares the project and worktree instructions and files.
 *   TaskConversation handles one scheduled run, including its follow-up turns.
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
import { commentEntry } from "@eta/client-contracts";
import type {
  BoardTaskDetail,
  CommentDelivery,
  TaskActor,
  MessageView,
  TaskQueueReason,
} from "@eta/client-contracts";
import { TaskConversation, type Ended, THE_RUN_FAILED } from "./conversation";
import { TaskBriefing, type Said, type Where } from "./briefing";
import type { RefusedSessionOptions } from "@botiverse/oar";
import { basename } from "node:path";
import type { AgentSnapshot } from "../agents";
import type { Attachments } from "../attachments";
import type { MachineRecord } from "../machines";
import { settlesWithin, type Engine } from "../conversations/engine";
import type { Sessions } from "../sessions";
import { messageOf } from "../store";
import { Refusal } from "../wire";
import { onThisHost } from "../agent-files";
import type { MachineOf } from "../machine-work";
import { workable } from "./status";
import { executorOf, type TaskRecord, type TaskStore } from "./store";
import type { TaskBoard, TaskRuns } from "./board";
import type { RunRecord, TaskRunStore } from "./runs";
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
const STOPPED_OUTSIDE =
  "The run was stopped before it finished. Why is in the host's log.";

/** What a run's tools say once the run was stopped and is only ending: nothing more is written. `undone` says what was not. */
const stopped = (undone: string): string =>
  `this run was stopped, so ${undone}`;

/** What `finish_task` is told. */
interface Submission {
  summary: string;
  /** Where the task goes: to review (the work is done) or `blocked` (the user must act). */
  status: Extract<TaskRecord["status"], "in_review" | "blocked">;
}

/** What a run that asked the user a question says of its end, next to the task's `blocked`. */
const ASKED_ENDED_TEXT = "The run asked the user a question and ended.";

/**
 * How many comments wait for a run that has not started. A comment is a turn of the task, not a
 * queue with no end: what a run that finally starts is told is what people said lately.
 */
const PARK_LIMIT = 20;

/**
 * One line of work on a task: its executor's runs (`agentId` null) or a reviewer's. A run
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

/** Who a run's events are by: a reviewer's are its own; the executor's are the system's. */
const actorOf = (run: RunRecord): TaskActor | undefined =>
  run.agentId === null ? undefined : { kind: "agent", agentId: run.agentId };

const SYSTEM: TaskActor = { kind: "system", agentId: null };

/** The name a project goes by in a sentence: its own, or the last of its path. */
const nameOfProject = (project: { name: string; path: string }): string =>
  project.name === "" ? basename(project.path) : project.name;

/** What a task is, to the runner: every field it reads. */
type Task = TaskRecord;

interface TaskRunnerDeps {
  engine: Engine;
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
  sessions: Pick<Sessions, "refusedOf" | "takesImages" | "recoverUsage">;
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
  runtimeLabel(id: string, machineId?: string | null): string;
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
 *   `waitsForDeps`). A comment's wake and a reviewer's answer do not.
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
 * - **Review.** When reactToResults is on, finish_task can ask the task's creator to
 *   review the result. Chat input only reaches the executor.
 * - **Stopping.** Interrupting a run stops its session; so does moving the task to done or
 *   cancelled. A restart ends the runs it interrupted as failures that say so; queued runs wait.
 * - **The worktree stays.** What a run left in its worktree is the work under review, and the next
 *   run of the task finds it again.
 */
export class TaskRunner implements TaskRuns {
  readonly #deps: TaskRunnerDeps;
  readonly #live = new Map<string, TaskConversation>();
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
  readonly #briefing: TaskBriefing;
  #attached = false;
  #closing = false;
  /** `pump` is going; a call from inside it (a run ended, a task was blocked) asks for one more pass. */
  #pumping = false;
  #again = false;

  constructor(deps: TaskRunnerDeps) {
    this.#deps = deps;
    this.#briefing = new TaskBriefing(deps);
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
      const work = this.#execute(run, true)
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
      live.stop("closing");
    }
    // The sessions on SSH machines are let go of first: their turns settle here as let go, and
    // the runs that worked in them are left going, for the host that starts after.
    this.#deps.engine.detachRemote();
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
        void this.#deps.sessions.recoverUsage(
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
   * An agent is being deleted: fail all open runs belonging to it (either as a review lane or as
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
        if (task !== undefined && executorOf(task) === agentId)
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
    await this.#deps.board.postMessage(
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

  /** Only work that could not join a live reply needs another scheduled run. */
  enqueueMessage(taskId: string, input: Said): void {
    const task = this.#deps.tasks.get(taskId);
    if (
      !task ||
      task.archivedAt ||
      !workable(task.status) ||
      this.#deps.board.isParent(taskId)
    )
      return;
    this.#hand({ taskId, agentId: null }, input, true, "queue");
  }

  /** Board-originated notes and answers have the same message format as chat input. */
  async receive(
    taskId: string,
    message: MessageView,
    wake: boolean,
  ): Promise<void> {
    if (message.author === "system") return;
    const task = this.#deps.tasks.get(taskId);
    if (!task) return;
    const agentId = executorOf(task);
    const conversation = this.#deps.engine.conversations.get(
      message.conversationId,
    );
    if (!conversation || !agentId || conversation.stewardId !== agentId) return;
    const { delivery } = commentEntry(message.data);
    const said = await this.#deps.engine.messageFor(
      conversation,
      agentId,
      message,
    );
    this.#hand(
      { taskId, agentId: null },
      said,
      wake && workable(task.status) && !this.#deps.board.isParent(task.id),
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
      live.steer(said);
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
      // A reviewer answers whatever the task's status; the executor works only a workable one.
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
   * A reviewer answers in the thread. The answer is a comment in its name that the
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
    await this.#deps.board.postMessage(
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
    const executorId = executorOf(task);
    if (executorId === null)
      throw new Error("this task has no executor to finish it");
    const executor: TaskActor = { kind: "agent", agentId: executorId };
    const summary = submission.summary.trim();
    if (summary === "") throw new Error("finish_task needs a summary");
    this.#deps.board.report(task.id, run.id, summary, executor);
    // A task the executor found subtasks under takes its status from them, not from this run.
    const split = this.#deps.board.isParent(task.id);
    if (!split)
      this.#deps.board.update(task.id, { status: submission.status }, executor);
    live.reported = true;
    this.#deps.runs.reported(run.id);
    this.#post(task, executorId, summary);
    // A reviewer's run answers in the thread; only the executor's run reports a result.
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
      makerId === executorOf(task)
    )
      return;
    if (this.#deps.agents.get(makerId) === undefined) return;
    const executor = this.#deps.agents.get(executorOf(task) ?? "")?.name;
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
          `the reviewer of this task (${agentId}) is not registered`,
        );
    } else {
      const executor = executorOf(task);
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
    const laneAgentId = agentId ?? executorOf(task);
    const machineId =
      (laneAgentId === null
        ? undefined
        : this.#deps.agents.get(laneAgentId)?.machineId) ?? project.machineId;
    // The executor's run that starts the work (a first run, a rerun) waits for the task's
    // dependencies; one woken by a comment carries on work that started, and a reviewer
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
    live.stop("interrupt", why);
  }

  /**
   * A session on an SSH machine is ended from the host's page (`sshHosts.stopSession`): the run
   * that works in it is stopped, as the user stopped it, before the machine ends the session.
   */
  sessionEnded(nativeId: string): void {
    for (const [runId, live] of this.#live) {
      if (live.nativeId !== nativeId) continue;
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
      live.stop("failed", reason);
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

  /** Fresh and resumed work share one lifetime. Only fresh work prepares a checkout. */
  async #execute(run: RunRecord, resume = false): Promise<void> {
    const live = new TaskConversation(
      this.#deps,
      run,
      this.#briefing,
      () => this.#closing,
      resume,
    );
    this.#live.set(run.id, live);
    let ended: Ended;
    try {
      ended = (await this.#drive(run, live, resume)).ended;
    } catch (error) {
      this.#deps.warn(
        `[tasks] run ${run.id} of task ${run.taskId} could not be carried out: ${messageOf(error)}`,
      );
      ended = { status: "failed", error: THE_RUN_FAILED };
    }
    await this.#end(run, live, ended);
  }

  /** A run's end, as both a run that started here and one taken up again come to it. */
  async #end(
    run: RunRecord,
    live: TaskConversation,
    ended: Ended,
  ): Promise<void> {
    if (
      live.remote &&
      live.opened &&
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
    const remaining = live.remaining();
    if (remaining) this.#parkAll(lane, remaining);
    else if (!fresh) this.#waiting.delete(laneKey(lane));
    // A comment left unread, a run that has now ended, a task still being worked on: that is a run.
    this.pump();
  }

  /** Everything between "the run may start" and "the first words are given". */
  async #drive(
    run: RunRecord,
    live: TaskConversation,
    resume: boolean,
  ): Promise<{ ended: Ended }> {
    const { board, runs, tasks, agents, projects } = this.#deps;
    const task = tasks.get(run.taskId);
    if (task === undefined)
      return { ended: { status: "failed", error: "The task is gone." } };
    // The executor, or the agent this lane is: a reviewer answers, it does not execute.
    const reviewing = run.agentId !== null;
    const agentId = run.agentId ?? executorOf(task);
    const agent = agentId === null ? undefined : agents.get(agentId);
    if (agent === undefined)
      return {
        ended: {
          status: "failed",
          error: reviewing
            ? `The reviewer of this task (${agentId}) is not registered.`
            : `${capitalized(executorGoneText(task))}.`,
        },
      };
    const project =
      task.projectId === null ? undefined : projects.get(task.projectId);
    if (project === undefined)
      return {
        ended: { status: "failed", error: "The task's project is gone." },
      };
    if (resume) return live.start(task, agent, { resume: true });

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
          error: `${this.#deps.runtimeLabel(agent.runtime, agent.machineId)} takes no tools from the host, so an agent on it cannot report on a task. Give the task to an agent on another runtime.`,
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
    return live.start(task, agent, {
      where,
      started: () => {
        const cwd = where[0]!.cwd;
        runs.running(run.id);
        if (
          !reviewing &&
          task.status !== "in_progress" &&
          !board.isParent(task.id)
        )
          board.update(task.id, { status: "in_progress" }, SYSTEM);
        board.runEvent(task.id, {
          kind: "run_started",
          runId: run.id,
          data: { workspace: cwd },
          ...(actorOf(run) === undefined ? {} : { actor: actorOf(run) }),
        });

        return this.#unpark(laneOf(run));
      },
    });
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
}
