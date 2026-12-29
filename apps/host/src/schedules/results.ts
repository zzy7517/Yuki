import {
  computeNextCronRunAt,
  type RemoteScheduleRun,
  type ScheduleRunView,
} from "@yuki/client-contracts";
import { scheduleAfterRun } from "@yuki/runtimes";
import { effectiveDirectoriesOf } from "../projects";
import { scheduleDirectory } from "./definition";
import { titleFor, type ScheduleContext } from "./context";
import type { ScheduleRecord, ScheduleRunRecord } from "./store";

type ResultDeps = Pick<
  ScheduleContext,
  | "store"
  | "primaryMachineId"
  | "inbox"
  | "engine"
  | "agents"
  | "projects"
  | "now"
  | "push"
> & {
  readonly wire: Pick<ScheduleContext["wire"], "pushNow">;
};

export type FinishedRun = ScheduleRunView & {
  status: "succeeded" | "failed";
  finishedAt: number;
};

const MAX_DETAIL_CHARS = 240;
function summarize(text: string | null, fallback: string): string {
  const cleaned = (text ?? "").replaceAll(/\s+/gu, " ").trim();
  if (cleaned === "") {
    return fallback;
  }
  return cleaned.length > MAX_DETAIL_CHARS
    ? `${cleaned.slice(0, MAX_DETAIL_CHARS - 1)}…`
    : cleaned;
}

/** Local completions and SSH receipts share the same history and inbox. */
export class ScheduleResults {
  readonly #deps: ResultDeps;

  constructor(deps: ResultDeps) {
    this.#deps = deps;
  }

  interruptLocal(nowMs: number): void {
    const interrupted = this.#deps.store.markInterruptedLocalRunsFailed(
      this.#deps.primaryMachineId,
      nowMs,
      "The host restarted before this scheduled run finished.",
    );
    for (const run of interrupted) {
      const schedule = this.#deps.store.get(run.scheduleId);
      if (schedule) {
        this.#deps.inbox.schedule(
          {
            runId: run.id,
            conversationId: run.conversationId,
            title: titleFor(schedule),
            detail: run.error ?? "Scheduled run interrupted by restart",
            status: "failed",
            actorAgentId: run.agentId,
            at: nowMs,
          },
          nowMs,
        );
      }
    }
  }

  targetGone(schedule: ScheduleRecord, run: FinishedRun): ScheduleRunView {
    const { store } = this.#deps;
    const failed = store.insertRun({ ...run, syncedFromRemote: false });
    store.update(schedule.id, {
      status: "completed",
      nextRunAt: null,
      lastRunAt: run.finishedAt,
      lastError: run.error,
      updatedAt: run.finishedAt,
    });
    this.#notify(schedule, run, null);
    return failed;
  }

  finishLocal(
    schedule: ScheduleRecord,
    run: FinishedRun,
    nextAfterClaim?: number | null,
  ): ScheduleRunView {
    const { store } = this.#deps;
    const latest = store.get(schedule.id);
    if (!latest) {
      return run;
    }

    const conversation = this.#materializeConversation(schedule, run);
    const finished = {
      ...run,
      conversationId: conversation?.conversationId ?? null,
    };
    const saved = store.updateRun(run.id, finished) ?? finished;
    const progress = scheduleAfterRun(latest, {
      claimed: schedule,
      trigger: run.trigger,
      completed: store.countCompletedRuns(schedule.id),
      finishedAt: run.finishedAt,
      claimFloor: nextAfterClaim ?? latest.nextRunAt,
    });
    store.update(schedule.id, {
      ...progress,
      lastRunAt: run.finishedAt,
      lastError: run.error,
      updatedAt: run.finishedAt,
    });
    this.#notify(schedule, finished, conversation?.replyMessageId ?? null);
    return saved;
  }

  ingestRemoteRun(
    machineId: string,
    remoteRun: RemoteScheduleRun,
  ): ScheduleRunView | null {
    const { store, projects } = this.#deps;
    const schedule = store.get(remoteRun.scheduleId);
    if (
      !schedule ||
      schedule.machineId !== machineId ||
      remoteRun.status === "running"
    ) {
      return null;
    }
    const existing = store.getRun(remoteRun.id);
    if (existing && existing.status !== "running") {
      return existing;
    }

    const executed = this.#executedPlan(schedule, remoteRun);
    const directory = scheduleDirectory(projects, executed);
    const validTarget =
      directory?.machineId === machineId &&
      (!remoteRun.definition || directory.path === remoteRun.definition.cwd);
    const run: FinishedRun = {
      id: remoteRun.id,
      scheduleId: schedule.id,
      trigger: remoteRun.trigger,
      scheduledFor: remoteRun.scheduledFor,
      startedAt: remoteRun.startedAt,
      finishedAt: remoteRun.finishedAt ?? this.#deps.now(),
      status: remoteRun.status,
      conversationId: null,
      agentId: executed.agentId,
      runtimeId: remoteRun.runtimeId,
      cwd: remoteRun.cwd,
      output: remoteRun.output,
      error: remoteRun.error,
    };
    const conversation = validTarget
      ? this.#materializeConversation(executed, run)
      : null;
    run.conversationId = conversation?.conversationId ?? null;
    const record: ScheduleRunRecord = { ...run, syncedFromRemote: true };
    const saved = existing
      ? store.updateRun(record.id, record)
      : store.insertRun(record);

    const sameTarget =
      validTarget &&
      schedule.projectId === executed.projectId &&
      schedule.directoryId === executed.directoryId;
    this.#applyReceipt(schedule, remoteRun, run.finishedAt, sameTarget);
    this.#notify(executed, run, conversation?.replyMessageId ?? null);
    return saved ?? record;
  }

  #executedPlan(
    schedule: ScheduleRecord,
    remoteRun: RemoteScheduleRun,
  ): ScheduleRecord {
    const { machineId } = schedule;
    const definition = remoteRun.definition;
    const owner = definition?.owner;
    const agentId = owner ? owner.agentId : schedule.agentId;
    const agent = agentId === null ? undefined : this.#deps.agents.get(agentId);
    return {
      ...schedule,
      projectId: owner?.projectId ?? schedule.projectId,
      directoryId: owner?.directoryId ?? schedule.directoryId,
      agentId:
        agent?.machineId === machineId && agent.systemRole === null
          ? agent.id
          : null,
      prompt:
        definition?.prompt ??
        (schedule.updatedAt > remoteRun.startedAt
          ? "Original prompt unavailable from this remote version."
          : schedule.prompt),
      name: definition?.name ?? schedule.name,
      archiveOnFinish: definition?.archiveOnFinish ?? schedule.archiveOnFinish,
    };
  }

  #applyReceipt(
    schedule: ScheduleRecord,
    remoteRun: RemoteScheduleRun,
    finishedAt: number,
    sameTarget: boolean,
  ): void {
    const definition = remoteRun.definition;
    // History belongs to the run. Only a current receipt can advance the live plan.
    const newerRun =
      schedule.lastRunAt !== null && schedule.lastRunAt > finishedAt;
    const samePlan = definition
      ? definition.cron === schedule.cron &&
        definition.timezone === schedule.timezone &&
        definition.maxRuns === schedule.maxRuns
      : schedule.updatedAt <= remoteRun.startedAt;
    let status = schedule.status;
    let nextRunAt = schedule.nextRunAt;
    const currentReceipt = sameTarget && samePlan && !newerRun;
    if (status === "active") {
      const scheduled = remoteRun.trigger === "schedule";
      const reachedLimit =
        scheduled &&
        schedule.maxRuns !== null &&
        this.#deps.store.countCompletedRuns(schedule.id) >= schedule.maxRuns;
      if (reachedLimit || (currentReceipt && remoteRun.targetGone)) {
        status = "completed";
        nextRunAt = null;
      } else if (scheduled && currentReceipt && remoteRun.nextRunAt !== null) {
        nextRunAt = Math.max(nextRunAt ?? 0, remoteRun.nextRunAt);
      } else if (
        scheduled &&
        sameTarget &&
        !newerRun &&
        nextRunAt !== null &&
        nextRunAt <= finishedAt
      ) {
        // A legacy daemon may have stopped at an obsolete limit. Recompute from the
        // host definition, never clearing or moving a newer trigger backwards.
        nextRunAt = computeNextCronRunAt(
          schedule.cron,
          schedule.timezone,
          finishedAt,
        );
        if (nextRunAt === null) {
          status = "completed";
        }
      }
    }
    this.#deps.store.update(schedule.id, {
      status,
      nextRunAt,
      ...(!newerRun
        ? { lastRunAt: finishedAt, lastError: remoteRun.error }
        : {}),
      updatedAt: Math.max(schedule.updatedAt, finishedAt),
    });
  }

  #notify(
    schedule: ScheduleRecord,
    run: FinishedRun,
    messageId: string | null,
  ): void {
    this.#deps.inbox.schedule(
      {
        runId: run.id,
        conversationId: run.conversationId,
        messageId,
        title: titleFor(schedule),
        detail:
          run.status === "succeeded"
            ? summarize(run.output, "Scheduled run finished")
            : summarize(run.error, "Scheduled run failed"),
        status: run.status,
        actorAgentId: schedule.agentId,
        at: run.finishedAt,
      },
      run.finishedAt,
    );
    this.#deps.push();
  }

  #materializeConversation(
    schedule: ScheduleRecord,
    run: FinishedRun,
  ): { conversationId: string; replyMessageId: string } | null {
    const project = this.#deps.projects.get(schedule.projectId);
    if (!project) {
      return null;
    }
    const dirs = effectiveDirectoriesOf(project);
    const directory =
      dirs.find((entry) => entry.id === schedule.directoryId) ?? dirs[0];
    if (!directory) {
      return null;
    }

    const agent =
      schedule.agentId !== null
        ? this.#deps.agents.get(schedule.agentId)
        : undefined;
    const agentIds = agent ? [agent.id] : [];

    const conversation = this.#deps.engine.conversations.create(
      {
        name: titleFor(schedule),
        directoryIds: [directory.id],
        agentIds,
        stewardId: agent?.id ?? null,
        ownContext: true,
      },
      {
        project,
        directories: [directory],
        agentOf: (id: string) => this.#deps.agents.get(id),
      },
    );

    const promptRow = this.#deps.engine.timeline.append({
      conversationId: conversation.id,
      kind: "message",
      author: "user",
      text: schedule.prompt,
      status: "done",
      createdAt: run.startedAt,
      data: { scheduleId: schedule.id },
    });

    const replyRow = this.#deps.engine.timeline.append({
      conversationId: conversation.id,
      kind: "message",
      author: agent ? "agent" : "system",
      agentId: agent?.id ?? null,
      text:
        run.status === "succeeded"
          ? (run.output ?? "")
          : (run.error ?? "Scheduled run failed"),
      status: run.status === "succeeded" ? "done" : "failed",
      rootMessageId: promptRow.id,
      replyToId: promptRow.id,
      createdAt: run.finishedAt,
      data: {
        scheduleId: schedule.id,
        ...(run.error !== null ? { error: run.error } : {}),
      },
    });

    if (schedule.archiveOnFinish) {
      this.#deps.engine.conversations.update(conversation.id, {
        archived: true,
      });
    }

    this.#deps.engine.publishConversation(conversation.id);
    this.#deps.wire.pushNow("conversations");
    this.#deps.wire.pushNow(`conversations.${conversation.id}`);
    if (schedule.archiveOnFinish) {
      this.#deps.wire.pushNow("archivedConversations");
    }
    return {
      conversationId: conversation.id,
      replyMessageId: replyRow.id,
    };
  }
}
