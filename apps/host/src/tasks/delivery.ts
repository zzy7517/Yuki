import { select, active, readGrant, type Grant } from "./delivery-state";
import {
  isActiveRunStatus,
  type WorkspaceDeliveryRequest as Request,
  type WorkspaceDeliveryTarget,
  type WorkspaceDeliveryView as View,
} from "@yuki/client-contracts";
import { newId, type Store } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { executorOf, type TaskRecord } from "./store";
import type { RunRecord } from "./runs";
import type { TaskRunner } from "./runner";
import {
  advance,
  available,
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
} from "./delivery-observation";

type Session = Pick<RunRecord, "id" | "machineId">;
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
    deliverySession(taskId: string): Session | undefined;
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

/** A single owner for user commands and the background loop. Reads never enqueue work. */
export class TaskDelivery {
  #closed = false;
  #polling = false;
  constructor(private readonly deps: Deps) {}

  close(): void {
    this.#closed = true;
  }

  #target({
    taskId,
    directoryId,
    branch,
  }: WorkspaceDeliveryTarget): Target | undefined {
    if (directoryId !== undefined) {
      return { taskId, directoryId, branch };
    }
    const dirs = this.deps.tasks.get(taskId)?.workspaces;
    const only = dirs?.length === 1 ? dirs[0] : undefined;
    return only && { taskId, directoryId: only.directoryId, branch };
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
    if (this.#closed) {
      return false;
    }
    const current = this.#read(job);
    return (
      current?.phase === "checking" &&
      current.id === job.id &&
      current.runId === job.runId
    );
  }

  /** Do not contact GitHub when the executor cannot accept a turn. */
  async #review(
    target: Target,
    previousHead?: string,
  ): Promise<Inspection | undefined> {
    const executor = this.#executor(target);
    if (executor === undefined) {
      return { error: "changed" };
    }
    if (!this.deps.runner().deliverySession(target.taskId)) {
      return undefined;
    }
    const obs = await this.deps.inspect(target, executor, previousHead);
    return obs;
  }

  // After every machine read, bind the result to the current live executor.
  #session(obs: Observation): Session | undefined {
    const session = this.deps.runner().deliverySession(obs.taskId);
    if (!session) {
      return undefined;
    }
    if (
      this.#closed ||
      session.machineId !== obs.machineId ||
      this.#executor(obs) !== obs.executor
    ) {
      return undefined;
    }
    return session;
  }

  /** The read RPC never passes a command, even if a client supplied extra fields. */
  async check(
    input: WorkspaceDeliveryTarget,
    command?: Omit<Request, keyof WorkspaceDeliveryTarget>,
  ): Promise<View> {
    const unavailable = (): View => {
      if (command) {
        throw stale();
      }
      return { actions: [] };
    };
    const target = this.#target(input);
    if (!target) {
      return unavailable();
    }
    const job = this.#read(target);
    if (job?.phase === "checking") {
      if (job.branch !== target.branch) {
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
        this.deps.runner().interrupt(job.taskId, job.runId);
      }
      return { actions: [], phase: "paused" };
    }
    if (command?.action === "pause") {
      throw stale();
    }
    const obs = await this.#review(target);
    if (!obs || "error" in obs) {
      return obs?.pr ? { ...unavailable(), pr: obs.pr } : unavailable();
    }
    const session = this.#session(obs);
    if (!session || job?.id !== this.#read(target)?.id) {
      return unavailable();
    }
    if (command) {
      if (
        command.token !== snapshot(obs, job?.id, session.id) ||
        !available(obs).includes(command.action)
      ) {
        throw stale();
      }
      const { action } = command;
      const auto = action === "start";
      const next: Grant = {
        ...target,
        id: newId(),
        binding: binding(obs),
        action,
        head: obs.headSha,
        base: obs.base,
        pr: obs.pr ? badge(obs.pr) : null,
        fixes: auto && command.fixCi === true ? 0 : null,
        conflicts: auto && command.resolveConflicts === true ? 0 : null,
        mergeMethod:
          auto && command.merge === true
            ? (command.mergeMethod ?? "squash")
            : null,
        phase: "checking",
        reason: null,
        step: null,
        snapshot: null,
        notifiedHead: null,
        runId: session.id,
      };
      const plan: Decision =
        auto && obs.pr
          ? advance(next, obs)
          : { step: auto ? "create" : action };
      const started = this.#apply(next, obs, plan);
      return started.phase === "checking"
        ? progress(started)
        : this.#offer(obs, session, started);
    }
    return this.#offer(obs, session, job);
  }

  #offer(obs: Observation, session: Session, previous?: Grant): View {
    const view: View = {
      actions: available(obs),
      token: snapshot(obs, previous?.id, session.id),
      base: obs.base,
      repo: obs.repo,
      dirty: obs.worktree !== "clean",
      ...(obs.pr ? { pr: badge(obs.pr) } : {}),
    };
    if (
      previous?.binding !== binding(obs) ||
      previous.pr?.url !== obs.pr?.url
    ) {
      return view;
    }
    if (previous.phase === "paused") {
      view.phase = "paused";
      if (previous.reason) {
        view.reason = previous.reason;
      }
    } else if (previous.phase === "ready" && previous.action === "start") {
      const decision = advance(previous, obs);
      if ("phase" in decision && decision.phase === "ready") {
        view.phase = "ready";
      }
    }
    return view;
  }

  /** Save the decision and its agent turn together. No separate delivery queue. */
  #apply(job: Grant, obs: Observation, plan: Decision): Grant {
    const next: Grant = {
      ...job,
      pr: obs.pr ? badge(obs.pr) : null,
      head: obs.headSha,
      reason: null,
      step: null,
      snapshot: null,
    };
    if ("phase" in plan) {
      const result = { ...next, ...plan };
      this.#write(result);
      return result;
    }
    const { step } = plan;
    next.step = step;
    next.runId = deliveryRunPrefix + newId();
    next.snapshot = snapshot(obs);
    if (step === "fix") {
      next.fixes = (job.fixes ?? 0) + 1;
    }
    if (step === "resolve") {
      next.conflicts = (job.conflicts ?? 0) + 1;
    }
    if (step === "notify") {
      next.notifiedHead = obs.headSha;
    }
    this.deps
      .runner()
      .queueDelivery(job.taskId, obs.machineId, next.runId, () => {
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
    if (
      job === undefined ||
      job.step === null ||
      this.#executor(job) !== agent
    ) {
      return undefined;
    }
    const obs = await this.deps.inspect(job, agent);
    if ("error" in obs) {
      return undefined;
    }
    const { step } = job;
    const current = (): boolean =>
      this.#current(job) && this.#executor(job) === agent;
    if (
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
      const run = this.deps.runs.get(job.runId);
      if (run !== undefined && isActiveRunStatus(run.status)) {
        return;
      }
      if (run?.status !== "completed") {
        pause("failed");
        return;
      }
    }
    const obs = await this.#review(job, job.head);
    if (!obs || !this.#current(job)) {
      return;
    }
    if ("error" in obs) {
      if (obs.error === "changed") {
        pause("changed");
        return;
      }
      if (job.reason !== "unavailable") {
        this.#write({ ...job, reason: "unavailable" });
      }
      return;
    }
    const session = this.#session(obs);
    if (job.binding !== binding(obs) || (session && session.id !== job.runId)) {
      pause("changed");
      return;
    }
    if (!session) {
      return;
    }
    const plan = advance(job, obs);
    if (
      "phase" in plan &&
      job.step === null &&
      job.phase === plan.phase &&
      job.reason === (plan.reason ?? null)
    ) {
      return;
    }
    this.#apply(job, obs, plan);
  }
}
