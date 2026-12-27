import { sqlNumber, rowOf, sqlText } from "@yuki/host-core/store";
import { jsonObject } from "@yuki/host-core/json-columns";
import type { TasksDeps } from "./dependencies";
import type { TaskBoard } from "./board";
import type { TaskRunStore } from "./runs";
import { TaskInbox } from "./inbox";
import {
  DEFAULT_LEADER_REPORT_RATE_LIMIT_WINDOW_MS,
  LeaderReportBatcher,
  type LeaderReportInput,
  type LeaderDeliveryResult,
  type LeaderDeliveryTarget,
} from "./leader-report-batcher";

type DeliveryDeps = Pick<
  TasksDeps,
  | "store"
  | "engine"
  | "leaderReportBatch"
  | "now"
  | "globalLeader"
  | "warn"
  | "factsDelta"
>;

function isReport(
  item: Record<string, unknown> | null,
): item is Record<string, unknown> & LeaderReportInput {
  return (
    item !== null &&
    typeof item.taskId === "string" &&
    typeof item.taskNumber === "number" &&
    typeof item.agentId === "string" &&
    typeof item.text === "string" &&
    typeof item.runId === "string" &&
    typeof item.data === "object" &&
    item.data !== null &&
    !Array.isArray(item.data) &&
    (item.event === "worker_report" || item.event === "worker_question") &&
    (item.report === undefined || typeof item.report === "string") &&
    (item.chainDepth === undefined || typeof item.chainDepth === "number")
  );
}

/** Timers only decide when to try. The database decides whether an event is still owed. */
export class LeaderDelivery {
  readonly #batcher: LeaderReportBatcher;
  readonly #offSettled: () => void;
  readonly #inbox: TaskInbox;
  #closed = false;

  constructor(
    private readonly deps: DeliveryDeps,
    private readonly board: Pick<TaskBoard, "find">,
    private readonly runs: Pick<TaskRunStore, "ofTask" | "get">,
    publishInbox: () => void,
  ) {
    // Stage report rows inside the delivery transaction, publish only after commit.
    this.#inbox = new TaskInbox(deps.store, deps.now);
    const windowMs =
      deps.leaderReportBatch?.rateLimitWindowMs ??
      DEFAULT_LEADER_REPORT_RATE_LIMIT_WINDOW_MS;
    const now = deps.now ?? Date.now;
    this.#batcher = new LeaderReportBatcher({
      ...deps.leaderReportBatch,
      now,
      resolveTarget: (): LeaderDeliveryTarget | null =>
        deps.globalLeader?.() ?? null,
      isBusy: (target): boolean =>
        deps.engine.isLaneBusy(target.conversationId, target.agentId),
      isStale: (item): boolean => this.#isStale(item),
      discard: (items): void => {
        deps.store.transaction(() => this.#consume(items));
      },
      recent: (target): number[] =>
        deps.store
          .readAll(
            rowOf({ at: sqlNumber }),
            "SELECT at FROM leader_delivery WHERE conversation_id=? AND at>? ORDER BY at",
            target.conversationId,
            now() - windowMs,
          )
          .map((row) => row.at),
      deliver: (target, payload, items): LeaderDeliveryResult | undefined => {
        const result = deps.engine.deliver(
          target.conversationId,
          target.agentId,
          payload,
          (row) => {
            if (this.#consume(items) !== items.length) {
              throw new Error(
                "One or more Leader events were already consumed",
              );
            }
            const at = now();
            deps.store.run(
              "DELETE FROM leader_delivery WHERE at<=?",
              at - windowMs,
            );
            deps.store.run(
              "INSERT INTO leader_delivery(message_id,conversation_id,at) VALUES(?,?,?)",
              row.id,
              target.conversationId,
              at,
            );
            this.#noteReports(row, target, items);
          },
        );
        return result?.row;
      },
      onDelivered: (_row, _target, items): void => {
        if (items.some((item) => item.report !== undefined)) {
          publishInbox();
        }
      },
      warn: deps.warn,
    });
    this.#restore();
    this.#offSettled = deps.engine.onLaneSettled((id) => {
      this.#batcher.notifySettled(id);
    });
  }

  enqueue(item: LeaderReportInput): void {
    const door = this.deps.globalLeader?.();
    if (!door) {
      throw new Error(
        "No global Leader is configured; use ask_user or finish_task instead.",
      );
    }
    if (
      this.#closed ||
      !this.deps.engine.canDeliver(door.conversationId, door.agentId)
    ) {
      throw new Error(
        "The global Leader chat is unavailable; use ask_user or finish_task instead.",
      );
    }
    const eventId = this.deps.store.readValue(
      sqlNumber,
      "INSERT INTO leader_outbox(conversation_id,leader_id,task_id,payload) VALUES(?,?,?,?) RETURNING seq",
      door.conversationId,
      door.agentId,
      item.taskId,
      JSON.stringify(item),
    );
    if (eventId === undefined) {
      throw new Error("Could not queue Leader update.");
    }
    this.#batcher.enqueue(door, { ...item, eventId });
  }

  #restore(): void {
    const events = this.deps.store.readAll(
      rowOf({
        seq: sqlNumber,
        conversation_id: sqlText,
        leader_id: sqlText,
        payload: sqlText,
        task_id: sqlText,
      }),
      "SELECT * FROM leader_outbox ORDER BY seq",
    );
    for (const row of events) {
      let item: Record<string, unknown> | null = null;
      try {
        item = jsonObject(row.payload);
      } catch {
        // Keep unreadable events for diagnosis or a future compatible reader.
      }
      if (!isReport(item) || item.taskId !== row.task_id) {
        this.deps.warn(`[tasks] unreadable queued Leader update #${row.seq}`);
        continue;
      }
      this.#batcher.enqueue(
        { conversationId: row.conversation_id, agentId: row.leader_id },
        { ...item, eventId: row.seq },
      );
    }
  }

  #consume(items: readonly LeaderReportInput[]): number {
    let count = 0;
    for (const item of items) {
      if (item.eventId !== undefined) {
        count += this.deps.store.run(
          "DELETE FROM leader_outbox WHERE seq=?",
          item.eventId,
        ).changes;
      }
    }
    return count;
  }

  #isStale(item: LeaderReportInput): boolean {
    if (
      item.eventId === undefined ||
      this.deps.store.readValue(
        sqlNumber,
        "SELECT 1 FROM leader_outbox WHERE seq=?",
        item.eventId,
      ) === undefined
    ) {
      return true;
    }
    const source = this.board.find(item.taskId);
    if (
      source === undefined ||
      source.archivedAt !== null ||
      source.status === "cancelled"
    ) {
      return true;
    }
    const executorRuns = this.runs
      .ofTask(item.taskId)
      .filter((run) => run.role === "executor");
    const index = executorRuns.findIndex((run) => run.id === item.runId);
    if (index === -1) {
      return true;
    }
    return executorRuns.slice(index + 1).some((run) => run.startedAt !== null);
  }

  #noteReports(
    delivered: LeaderDeliveryResult,
    target: LeaderDeliveryTarget,
    items: readonly LeaderReportInput[],
  ): void {
    const seenTaskReports = new Map<string, number>();
    for (const item of items) {
      if (item.report === undefined) {
        continue;
      }
      const source = this.board.find(item.taskId);
      if (!source) {
        continue;
      }
      const count = seenTaskReports.get(item.taskId) ?? 0;
      seenTaskReports.set(item.taskId, count + 1);
      const id =
        count === 0
          ? `report:${item.taskId}:${delivered.id}`
          : `report:${item.taskId}:${delivered.id}:${count}`;
      this.#inbox.note({
        id,
        sourceId: id,
        kind: "comment",
        taskId: item.taskId,
        title: source.title,
        number: source.number,
        detail: item.report,
        status: source.status,
        actorAgentId: item.agentId,
        conversationId: target.conversationId,
        messageId: delivered.id,
        at: delivered.createdAt,
      });
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#offSettled();
    this.#batcher.close();
  }

  onRead(detail: { id: string }): readonly string[] | undefined {
    const door = this.deps.globalLeader?.();
    if (door === null || door === undefined) {
      return undefined;
    }
    const consumed = this.#batcher.consumeReports(
      door.conversationId,
      detail.id,
      (item) => {
        const run = this.runs.get(item.runId);
        return run === undefined || run.reported || run.status === "completed";
      },
    );
    this.deps.factsDelta?.markTaskRead(door.conversationId, detail.id);
    if (consumed.length === 0) {
      return undefined;
    }
    return consumed.flatMap((item) => {
      const text = item.report?.trim();
      return text !== undefined && text !== "" ? [text] : [];
    });
  }
}
