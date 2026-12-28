import {
  deliveryActions,
  deliverySteps,
  deliveryMergeMethods,
  deliveryReasons,
  isActiveRunStatus,
  type WorkspacePullRequestView,
  type WorkspaceDeliveryRequest as Request,
  type WorkspaceDeliveryTarget,
  type WorkspaceDeliveryView as View,
} from "@yuki/client-contracts";
import { isRecord, parseJson, isOneOf } from "@yuki/json";
import {
  newId,
  rowOf,
  sqlLiteral,
  sqlText,
  sqlNullableNumber,
  sqlNullableText,
  type Row,
  type Store,
} from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { executorOf, type TaskRecord } from "./store";
import type { RunRecord } from "./runs";
import type { TaskRunner } from "./runner";
import {
  advance,
  available,
  deliveryNotice,
  deliveryPrompt,
  deliveryRunPrefix,
  runningPhase,
  permitted,
  type Decision,
  type Observation,
  type Target,
} from "./delivery-policy";
import {
  badge,
  binding,
  snapshot,
  type Inspection,
  type InspectionError,
} from "./delivery-observation";

// Read only the saved authorization. The enclosing workspace owns its identity.
const grant = rowOf({
  taskId: sqlText,
  directoryId: sqlText,
  branch: sqlText,
  id: sqlText,
  binding: sqlText,
  base: sqlText,
  head: sqlText,
  pr: (value): value is WorkspacePullRequestView | null =>
    value === null ||
    (isRecord(value) &&
      typeof value.url === "string" &&
      typeof value.number === "number" &&
      isOneOf(value.state, ["open", "draft", "merged", "closed"])),
  action: sqlLiteral(...deliveryActions),
  mergeMethod: sqlLiteral(...deliveryMergeMethods, null),
  // null means this repair was never authorized.
  fixes: sqlNullableNumber,
  conflicts: sqlNullableNumber,
  notifiedHead: sqlNullableText,
  phase: sqlLiteral("checking", "paused", "ready", "closed", "merged"),
  reason: sqlLiteral(...deliveryReasons, null),
  runId: sqlText,
  step: sqlLiteral(...deliverySteps, null),
  snapshot: sqlNullableText,
});

export type Grant = ReturnType<typeof grant>;
const select =
  "SELECT task_id, directory_id, delivery FROM task_workspace WHERE delivery IS NOT NULL";
const active = `${select} AND delivery->>'phase' = 'checking'`;

function readGrant(row: Row): Grant {
  const state = sqlText(row.delivery) && parseJson(row.delivery);
  if (!isRecord(state)) {
    throw new TypeError("Invalid delivery state");
  }
  return grant({
    ...state,
    taskId: row.task_id,
    directoryId: row.directory_id,
  });
}

type Review = Observation & { runId: string };
type DeliveryTask = Pick<
  TaskRecord,
  | "assigneeAgentId"
  | "createdBy"
  | "archivedAt"
  | "workspaceMode"
  | "status"
  | "workspaces"
>;
interface Deps {
  store: Store;
  tasks: { get(id: string): DeliveryTask | undefined };
  runner(): Pick<TaskRunner, "queueDelivery" | "interrupt"> & {
    deliverySession(
      taskId: string,
    ): Pick<RunRecord, "id" | "machineId"> | undefined;
  };
  runs: {
    get(id: string): Pick<RunRecord, "status"> | undefined;
  };
  inspect: (
    target: Target,
    executor: string,
    previousHead?: string,
  ) => Promise<Inspection>;
  warn(message: string): void;
}

const stale = (): Refusal =>
  new Refusal(
    "stale_delivery",
    "PR or workspace changed. Refresh before continuing.",
  );

function progress(job: Grant): View {
  const { step, pr, reason } = job;
  return {
    phase: step ? runningPhase[step] : "checking",
    actions: ["pause"],
    token: job.id,
    base: job.base,
    ...(pr ? { pr } : {}),
    ...(step === "fix" && job.fixes !== null ? { attempt: job.fixes } : {}),
    ...(step === "resolve" && job.conflicts !== null
      ? { attempt: job.conflicts }
      : {}),
    ...(reason ? { reason } : {}),
  };
}

function offer(obs: Review, job?: Grant): View {
  const view: View = {
    actions: available(obs),
    token: snapshot(obs, job?.id, obs.runId),
    base: obs.base,
    repo: obs.repo,
    dirty: obs.worktree !== "clean",
    ...(obs.pr ? { pr: badge(obs.pr) } : {}),
  };
  if (!job || job.binding !== binding(obs) || job.pr?.url !== obs.pr?.url) {
    return view;
  }
  if (job.phase === "paused") {
    return {
      ...view,
      phase: "paused",
      ...(job.reason ? { reason: job.reason } : {}),
    };
  }
  if (job.phase === "ready" && job.action === "start") {
    const status = advance(job, obs);
    if (typeof status !== "string" && status.phase === "ready") {
      view.phase = "ready";
    }
  }
  return view;
}

/** A single owner for user commands and the background loop. Reads never enqueue work. */
export class TaskDelivery {
  #closed = false;
  #polling = false;
  constructor(private readonly deps: Deps) {}

  close(): void {
    this.#closed = true;
  }

  #read({ taskId, directoryId }: Target): Grant | undefined {
    return this.deps.store.readOne(
      readGrant,
      `${select} AND task_id=? AND directory_id=?`,
      taskId,
      directoryId,
    );
  }

  #write({ taskId, directoryId, ...state }: Grant): void {
    const row = this.deps.store.run(
      "UPDATE task_workspace SET delivery=? WHERE task_id=? AND directory_id=?",
      JSON.stringify(state),
      taskId,
      directoryId,
    );
    if (row.changes !== 1) {
      throw stale();
    }
  }

  #executor(target: Target): string | undefined {
    const task = this.deps.tasks.get(target.taskId);
    if (
      task === undefined ||
      task.archivedAt !== null ||
      task.workspaceMode !== "worktree" ||
      (task.status !== "in_review" && task.status !== "in_progress") ||
      !task.workspaces.some(
        (w) => w.directoryId === target.directoryId && w.path !== null,
      )
    ) {
      return undefined;
    }
    return executorOf(task) ?? undefined;
  }

  #current(job: Grant): boolean {
    const current = this.#closed ? undefined : this.#read(job);
    return (
      current?.phase === "checking" &&
      current.id === job.id &&
      current.runId === job.runId
    );
  }

  /** Avoid GitHub reads while the queue is busy. Bind the result to the live executor. */
  async #review(
    target: Target,
    previousHead?: string,
  ): Promise<Review | InspectionError | undefined> {
    const executor = this.#executor(target);
    if (executor === undefined) {
      return { error: "changed" };
    }
    const runner = this.deps.runner();
    if (this.#closed || !runner.deliverySession(target.taskId)) {
      return undefined;
    }
    const obs = await this.deps.inspect(target, executor, previousHead);
    if ("error" in obs) {
      return obs;
    }
    const session = runner.deliverySession(target.taskId);
    if (!session) {
      return undefined;
    }
    if (
      session.machineId !== obs.machineId ||
      this.#executor(target) !== obs.executor
    ) {
      return { error: "changed" };
    }
    return { ...obs, runId: session.id };
  }

  /** The read RPC never passes a command, even if a client supplied extra fields. */
  async check(
    input: WorkspaceDeliveryTarget,
    command?: Omit<Request, keyof WorkspaceDeliveryTarget>,
  ): Promise<View> {
    const unavailable = (pr?: WorkspacePullRequestView): View => {
      if (command) {
        throw stale();
      }
      return pr ? { actions: [], pr } : { actions: [] };
    };
    const { taskId, branch } = input;
    let { directoryId } = input;
    if (directoryId === undefined) {
      const dirs = this.deps.tasks.get(taskId)?.workspaces;
      if (dirs?.length !== 1 || !dirs[0]) {
        return unavailable();
      }
      directoryId = dirs[0].directoryId;
    }
    const target = { taskId, directoryId, branch };
    const job = this.#read(target);
    if (job?.phase === "checking") {
      if (job.branch !== branch) {
        return unavailable();
      }
      if (!command) {
        return progress(job);
      }
      if (command.action !== "pause" || command.token !== job.id) {
        throw stale();
      }
      this.#write({ ...job, phase: "paused", reason: null });
      if (job.step && this.deps.runs.get(job.runId)?.status === "queued") {
        this.deps.runner().interrupt(taskId, job.runId);
      }
      return { actions: [], phase: "paused" };
    }
    if (command?.action === "pause") {
      throw stale();
    }
    const obs = await this.#review(target);
    if (!obs || "error" in obs) {
      return unavailable(obs?.pr);
    }
    if (this.#closed || job?.id !== this.#read(target)?.id) {
      return unavailable();
    }
    const view = offer(obs, job);
    if (!command) {
      return view;
    }
    const { action, token, fixCi, resolveConflicts, merge, mergeMethod } =
      command;
    if (token !== view.token || !view.actions.includes(action)) {
      throw stale();
    }
    const auto = action === "start";
    const next: Grant = {
      ...target,
      id: newId(),
      binding: binding(obs),
      action,
      head: obs.headSha,
      base: obs.base,
      pr: view.pr ?? null,
      fixes: auto && fixCi === true ? 0 : null,
      conflicts: auto && resolveConflicts === true ? 0 : null,
      mergeMethod: auto && merge === true ? (mergeMethod ?? "squash") : null,
      phase: "checking",
      reason: null,
      step: null,
      snapshot: null,
      notifiedHead: null,
      runId: obs.runId,
    };
    const first = auto ? "create" : action;
    const plan = auto && obs.pr ? advance(next, obs) : first;
    const result = this.#apply(next, obs, plan);
    return result.phase === "checking" ? progress(result) : offer(obs, result);
  }

  /** Commit a new step and its turn atomically. Only the task queue runs work. */
  #apply(job: Grant, obs: Review, plan: Decision): Grant {
    const next: Grant = {
      ...job,
      head: obs.headSha,
      pr: obs.pr ? badge(obs.pr) : null,
      reason: null,
      step: null,
      snapshot: null,
    };
    if (typeof plan !== "string") {
      const status = { ...next, ...plan };
      this.#write(status);
      return status;
    }
    next.step = plan;
    next.snapshot = snapshot(obs);
    next.runId = deliveryRunPrefix + newId();
    if (plan === "fix") {
      next.fixes = (job.fixes ?? 0) + 1;
    } else if (plan === "resolve") {
      next.conflicts = (job.conflicts ?? 0) + 1;
    } else if (plan === "notify") {
      next.notifiedHead = obs.headSha;
    }
    this.deps
      .runner()
      .queueDelivery(obs, next.runId, deliveryNotice(job, obs, plan), () => {
        this.#write(next);
      });
    return next;
  }

  /** Check again after opening the actual session. A pause invalidates even a queued turn. */
  async prepare(
    run: Pick<RunRecord, "taskId" | "id" | "machineId">,
    agent: string,
  ): Promise<{ prompt: string; current(): boolean } | undefined> {
    const job = this.deps.store.readOne(
      readGrant,
      `${active} AND task_id=? AND delivery->>'runId'=?`,
      run.taskId,
      run.id,
    );
    if (!job?.step || this.#executor(job) !== agent) {
      return undefined;
    }
    const obs = await this.deps.inspect(job, agent);
    const { step } = job;
    const current = (): boolean =>
      this.#current(job) && this.#executor(job) === agent;
    if (
      "error" in obs ||
      !current() ||
      obs.machineId !== run.machineId ||
      job.snapshot !== snapshot(obs) ||
      !permitted(step, job, obs)
    ) {
      return undefined;
    }
    return { prompt: deliveryPrompt(job, obs, step), current };
  }

  async poll(): Promise<void> {
    if (this.#closed || this.#polling) {
      return;
    }
    this.#polling = true;
    try {
      for (const row of this.deps.store.all(active)) {
        let job: Grant | undefined = undefined;
        try {
          job = readGrant(row);
          await this.#tick(job);
        } catch {
          if (job && this.#current(job)) {
            this.#write({ ...job, reason: "unavailable" });
          }
          this.deps.warn("[delivery] Could not refresh PR status.");
        }
      }
    } finally {
      this.#polling = false;
    }
  }

  async #tick(job: Grant): Promise<void> {
    if (!this.#current(job)) {
      return;
    }
    const pause = (reason: NonNullable<View["reason"]>): void => {
      this.#write({ ...job, phase: "paused", reason });
    };
    if (job.step !== null) {
      const status = this.deps.runs.get(job.runId)?.status;
      if (isActiveRunStatus(status)) {
        return;
      }
      if (status !== "completed") {
        pause("failed");
        return;
      }
    }
    const obs = await this.#review(job, job.head);
    if (!obs || !this.#current(job)) {
      return;
    }
    if ("error" in obs && obs.error === "unavailable") {
      if (job.reason !== "unavailable") {
        this.#write({ ...job, reason: "unavailable" });
      }
      return;
    }
    if (
      "error" in obs ||
      job.binding !== binding(obs) ||
      obs.runId !== job.runId
    ) {
      pause("changed");
      return;
    }
    const plan = advance(job, obs);
    if (
      job.step === null &&
      typeof plan !== "string" &&
      job.phase === plan.phase &&
      job.reason === (plan.reason ?? null)
    ) {
      return;
    }
    this.#apply(job, obs, plan);
  }
}
