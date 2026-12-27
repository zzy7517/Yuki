import type { TasksDeps } from "./dependencies";
import type { TaskRecords } from "./task-records";
import type { TaskWorkspaces } from "./task-workspaces";
import { createRunner } from "./create-runner";
import { TaskSchedule } from "./schedule";
import { TaskInbox } from "./inbox";
import { LeaderDelivery } from "./leader-delivery";
import { TaskQuestions } from "./questions";
import { TaskArchiver } from "./archiver";
import { DepsTidy, depsRoot } from "@yuki/reposcan";

export class TaskExecution {
  readonly runner;
  readonly schedule;
  readonly inbox;
  readonly leaderReports;
  readonly questions;
  readonly archiver;

  constructor(
    deps: TasksDeps,
    records: TaskRecords,
    workspaces: TaskWorkspaces,
    offs: (() => void)[],
  ) {
    this.runner = createRunner(
      deps,
      records,
      workspaces,
      (taskId) => this.questions.waiting(taskId) !== null,
    );
    const ssh = deps.ssh;
    // A session ended from the SSH host's page stops the run that works in it, as the user stopped it.
    ssh?.onStopSession((sessionId) => {
      this.runner.sessionEnded(sessionId);
    });

    this.schedule = new TaskSchedule(
      deps.engine,
      records.board,
      records.reviews,
      records.runs,
      this.runner,
    );
    this.inbox = new TaskInbox(deps.store, deps.now, () => {
      deps.wire.pushNow("inbox");
    });
    this.leaderReports = new LeaderDelivery(
      deps,
      records.board,
      records.runs,
      () => {
        deps.wire.pushNow("inbox");
      },
    );
    // The questions tasks ask their user (`questions.ts`): the table, the rules that keep one
    // waiting, and what a page reads.
    this.questions = new TaskQuestions({
      store: deps.store,
      board: records.board,
      runner: this.runner,
      warn: deps.warn,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      onChange: (taskId): void => {
        if (taskId !== undefined) {
          this.inbox.syncTask(taskId, records.board, this.questions);
        }
        deps.wire.pushNow("inbox");
      },
    });
    // A computer use approval in a task's session is one of these questions: the board is what
    // carries its answer, and what says when the run that asked was stopped.
    deps.computerUse?.approvals.attachTasks({
      questions: this.questions,
      workingRun: (taskId) => this.runner.workingRunOf(taskId)?.id,
      runStatus: (runId) => records.runs.get(runId)?.status,
    });
    offs.push(
      deps.drafts.listen((event) => {
        this.inbox.draft(event);
      }),
    );
    this.archiver = new TaskArchiver({
      board: records.board,
      questions: this.questions,
      // The dependencies kept for the tasks after this one, taken away by the same hourly look.
      keptDeps: new DepsTidy({
        root: depsRoot(deps.worktreesDir),
        warn: deps.warn,
      }),
      settings: deps.settings,
      ...(deps.timer === undefined ? {} : { timer: deps.timer }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      warn: deps.warn,
    });
  }
}
