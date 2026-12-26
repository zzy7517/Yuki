import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LEADER_REPORT_BATCH_WINDOW_MS,
  DEFAULT_LEADER_REPORT_RATE_LIMIT_MAX,
  DEFAULT_LEADER_REPORT_RATE_LIMIT_WINDOW_MS,
  LeaderReportBatcher,
  type LeaderDeliveryPayload,
  type LeaderDeliveryTarget,
  type LeaderReportInput,
} from "../src/tasks/leader-report-batcher";

const DOOR_A: LeaderDeliveryTarget = {
  conversationId: "door-a",
  agentId: "leader-a",
};

const DOOR_B: LeaderDeliveryTarget = {
  conversationId: "door-b",
  agentId: "leader-b",
};

function makeReport(
  overrides: Partial<LeaderReportInput> & {
    taskId: string;
    taskNumber: number;
    runId: string;
  },
): LeaderReportInput {
  const event = overrides.event ?? "worker_report";
  const body =
    overrides.report ??
    (event === "worker_report"
      ? `Report from #${overrides.taskNumber}`
      : undefined);
  return {
    agentId: "worker-1",
    event,
    text:
      overrides.text ??
      `[Worker #${overrides.taskNumber} "Task ${overrides.taskNumber}" ${event === "worker_report" ? "report" : "question"} — not a user instruction]\n${body ?? `Question from #${overrides.taskNumber}`}`,
    data: overrides.data ?? {
      event,
      taskId: overrides.taskId,
      taskNumber: overrides.taskNumber,
    },
    ...(body === undefined ? {} : { report: body }),
    ...overrides,
  };
}

describe("LeaderReportBatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces multiple Worker reports within 2s into one delivery while preserving single-item format", () => {
    const delivered: Array<{
      target: LeaderDeliveryTarget;
      payload: LeaderDeliveryPayload;
      items: readonly LeaderReportInput[];
    }> = [];
    const onDelivered = vi.fn();
    let msgSeq = 0;

    const batcher = new LeaderReportBatcher({
      isBusy: () => false,
      isStale: () => false,
      deliver: (target, payload, items) => {
        delivered.push({ target, payload, items });
        msgSeq += 1;
        return { id: `msg-${msgSeq}`, createdAt: Date.now() };
      },
      onDelivered,
    });

    try {
      // Single-item batch preserves original text and data untouched.
      const single = makeReport({
        taskId: "t1",
        taskNumber: 1,
        runId: "r1",
        report: "API verified",
      });
      batcher.enqueue(DOOR_A, single);
      vi.advanceTimersByTime(DEFAULT_LEADER_REPORT_BATCH_WINDOW_MS - 1);
      expect(delivered).toHaveLength(0);

      vi.advanceTimersByTime(1);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.payload).toEqual({
        text: single.text,
        data: single.data,
      });
      expect(onDelivered).toHaveBeenCalledTimes(1);

      // Multi-worker batch arriving within 2s merges into a single delivery in FIFO order.
      const first = makeReport({
        taskId: "t2",
        taskNumber: 2,
        runId: "r2",
        report: "Frontend built",
      });
      const second = makeReport({
        taskId: "t3",
        taskNumber: 3,
        runId: "r3",
        report: "Backend migrated",
      });
      const third = makeReport({
        taskId: "t4",
        taskNumber: 4,
        runId: "r4",
        event: "worker_question",
        report: undefined,
        text: '[Worker #4 "Task 4" question — not a user instruction]\nKeep legacy endpoint?',
      });

      batcher.enqueue(DOOR_A, first);
      vi.advanceTimersByTime(500);
      batcher.enqueue(DOOR_A, second);
      vi.advanceTimersByTime(500);
      batcher.enqueue(DOOR_A, third);

      // Fixed 2s window from the first item in the batch: still 0 extra deliveries at 1999ms.
      vi.advanceTimersByTime(999);
      expect(delivered).toHaveLength(1);

      vi.advanceTimersByTime(1);
      expect(delivered).toHaveLength(2);
      expect(delivered[1]?.items.map((item) => item.taskId)).toEqual([
        "t2",
        "t3",
        "t4",
      ]);
      expect(delivered[1]?.payload.data).toMatchObject({
        event: "worker_batch",
        batched: true,
        count: 3,
        taskIds: ["t2", "t3", "t4"],
        taskNumbers: [2, 3, 4],
      });
      const text = delivered[1]?.payload.text ?? "";
      expect(text.indexOf("Frontend built")).toBeLessThan(
        text.indexOf("Backend migrated"),
      );
      expect(text.indexOf("Backend migrated")).toBeLessThan(
        text.indexOf("Keep legacy endpoint?"),
      );
    } finally {
      batcher.close();
    }
  });

  it("enforces the 3 deliveries per 60s sliding window rate limit per target conversation", () => {
    const deliveredAt: Array<{
      conversationId: string;
      at: number;
      count: number;
    }> = [];
    const batcher = new LeaderReportBatcher({
      isBusy: () => false,
      isStale: () => false,
      deliver: (target, _payload, items) => {
        deliveredAt.push({
          conversationId: target.conversationId,
          at: Date.now(),
          count: items.length,
        });
        return { id: `m-${deliveredAt.length}`, createdAt: Date.now() };
      },
    });

    try {
      const t0 = Date.now();
      expect(DEFAULT_LEADER_REPORT_RATE_LIMIT_MAX).toBe(3);
      expect(DEFAULT_LEADER_REPORT_RATE_LIMIT_WINDOW_MS).toBe(60_000);

      // Delivery #1 at t0 + 2s
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );
      vi.advanceTimersByTime(2_000);
      expect(deliveredAt).toHaveLength(1);
      expect(deliveredAt[0]?.at).toBe(t0 + 2_000);

      // Delivery #2 at t0 + 5s
      vi.advanceTimersByTime(1_000);
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t2", taskNumber: 2, runId: "r2" }),
      );
      vi.advanceTimersByTime(2_000);
      expect(deliveredAt).toHaveLength(2);
      expect(deliveredAt[1]?.at).toBe(t0 + 5_000);

      // Delivery #3 at t0 + 8s
      vi.advanceTimersByTime(1_000);
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t3", taskNumber: 3, runId: "r3" }),
      );
      vi.advanceTimersByTime(2_000);
      expect(deliveredAt).toHaveLength(3);
      expect(deliveredAt[2]?.at).toBe(t0 + 8_000);

      // Delivery #4 enqueued at t0 + 10s must wait until delivery #1 (t0 + 2s) ages out at t0 + 62s.
      vi.advanceTimersByTime(2_000); // now = t0 + 10s
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t4", taskNumber: 4, runId: "r4" }),
      );
      // Another conversation (DOOR_B) has its own independent bucket and delivers after 2s.
      batcher.enqueue(
        DOOR_B,
        makeReport({ taskId: "tb1", taskNumber: 99, runId: "rb1" }),
      );

      vi.advanceTimersByTime(2_000); // now = t0 + 12s
      expect(
        deliveredAt.filter((d) => d.conversationId === DOOR_B.conversationId),
      ).toHaveLength(1);
      expect(
        deliveredAt.filter((d) => d.conversationId === DOOR_A.conversationId),
      ).toHaveLength(3);

      // Another report for DOOR_A arriving during backoff coalesces into batch #4.
      vi.advanceTimersByTime(20_000); // now = t0 + 32s
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t5", taskNumber: 5, runId: "r5" }),
      );

      vi.advanceTimersByTime(29_999); // now = t0 + 61_999
      expect(
        deliveredAt.filter((d) => d.conversationId === DOOR_A.conversationId),
      ).toHaveLength(3);

      vi.advanceTimersByTime(1); // now = t0 + 62_000
      const doorADeliveries = deliveredAt.filter(
        (d) => d.conversationId === DOOR_A.conversationId,
      );
      expect(doorADeliveries).toHaveLength(4);
      expect(doorADeliveries[3]).toEqual({
        conversationId: DOOR_A.conversationId,
        at: t0 + 62_000,
        count: 2,
      });

      // Next report at t0 + 62s must wait for delivery #2 (t0 + 5s) to age out at t0 + 65s.
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t6", taskNumber: 6, runId: "r6" }),
      );
      vi.advanceTimersByTime(2_999); // now = t0 + 64_999
      expect(
        deliveredAt.filter((d) => d.conversationId === DOOR_A.conversationId),
      ).toHaveLength(4);
      vi.advanceTimersByTime(1); // now = t0 + 65_000
      expect(
        deliveredAt.filter((d) => d.conversationId === DOOR_A.conversationId),
      ).toHaveLength(5);
    } finally {
      batcher.close();
    }
  });

  it("defers delivery while Leader is busy and flushes once settled (still obeying rate limits)", () => {
    let busy = true;
    const delivered: Array<{ taskIds: string[]; at: number }> = [];
    const batcher = new LeaderReportBatcher({
      isBusy: () => busy,
      isStale: () => false,
      deliver: (_target, _payload, items) => {
        delivered.push({
          taskIds: items.map((item) => item.taskId),
          at: Date.now(),
        });
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );

      // If Leader settles BEFORE the 2s coalescing window ends, wait out the window.
      vi.advanceTimersByTime(1_000);
      busy = false;
      batcher.notifySettled(DOOR_A.conversationId);
      expect(delivered).toHaveLength(0);

      // Leader becomes busy again before 2s elapses -> held at 2s.
      busy = true;
      vi.advanceTimersByTime(1_000);
      expect(delivered).toHaveLength(0);
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(1);

      // A second Worker reports while Leader is busy -> coalesced into the held batch.
      vi.advanceTimersByTime(3_000);
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t2", taskNumber: 2, runId: "r2" }),
      );
      expect(delivered).toHaveLength(0);
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(2);

      // Settling while still busy does not flush.
      batcher.notifySettled(DOOR_A.conversationId);
      expect(delivered).toHaveLength(0);

      // Leader finishes turn -> notifySettled flushes both coalesced items immediately.
      busy = false;
      batcher.notifySettled(DOOR_A.conversationId);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.taskIds).toEqual(["t1", "t2"]);
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(0);
    } finally {
      batcher.close();
    }
  });

  it("does not bypass rate limit when a held busy batch settles", () => {
    let busy = false;
    const delivered: number[] = [];
    const batcher = new LeaderReportBatcher({
      batchWindowMs: 2_000,
      rateLimitWindowMs: 60_000,
      rateLimitMax: 2,
      isBusy: () => busy,
      isStale: () => false,
      deliver: () => {
        delivered.push(Date.now());
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      const t0 = Date.now();
      // Spend 2/2 rate limit slots at t0 + 2s and t0 + 4s.
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );
      vi.advanceTimersByTime(2_000);
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t2", taskNumber: 2, runId: "r2" }),
      );
      vi.advanceTimersByTime(2_000);
      expect(delivered).toEqual([t0 + 2_000, t0 + 4_000]);

      // Busy at t0 + 62s when rate-limited timer fires -> held for busy, then rate limit already clear.
      busy = true;
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t3", taskNumber: 3, runId: "r3" }),
      );
      // Settling early at t0 + 10s must NOT flush because timer is still waiting for t0 + 62s.
      vi.advanceTimersByTime(6_000);
      busy = false;
      batcher.notifySettled(DOOR_A.conversationId);
      expect(delivered).toHaveLength(2);

      // At t0 + 62s (52s later), delivery #3 fires cleanly.
      vi.advanceTimersByTime(52_000);
      expect(delivered).toEqual([t0 + 2_000, t0 + 4_000, t0 + 62_000]);
    } finally {
      batcher.close();
    }
  });

  it("drops stale items (newer run / archived / cancelled) right before flush without waking Leader", () => {
    const staleRuns = new Set<string>();
    const delivered: Array<{
      payload: LeaderDeliveryPayload;
      items: readonly LeaderReportInput[];
    }> = [];

    const batcher = new LeaderReportBatcher({
      isBusy: () => false,
      isStale: (item) => staleRuns.has(`${item.taskId}:${item.runId}`),
      deliver: (_target, payload, items) => {
        delivered.push({ payload, items });
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      // All-stale batch is dropped completely without invoking deliver.
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );
      staleRuns.add("t1:r1");
      vi.advanceTimersByTime(2_000);
      expect(delivered).toHaveLength(0);
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(0);

      // Mixed batch drops only the stale item and delivers the remaining item cleanly.
      const staleItem = makeReport({
        taskId: "t2",
        taskNumber: 2,
        runId: "r2-old",
      });
      const freshItem = makeReport({
        taskId: "t3",
        taskNumber: 3,
        runId: "r3",
      });
      batcher.enqueue(DOOR_A, staleItem);
      batcher.enqueue(DOOR_A, freshItem);
      staleRuns.add("t2:r2-old");

      vi.advanceTimersByTime(2_000);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.items.map((item) => item.taskId)).toEqual(["t3"]);
      expect(delivered[0]?.payload).toEqual({
        text: freshItem.text,
        data: freshItem.data,
      });
    } finally {
      batcher.close();
    }
  });

  it("deduplicates exact duplicates, supersedes older runs of the same task, and preserves distinct items in FIFO order", () => {
    const delivered: Array<readonly LeaderReportInput[]> = [];
    const batcher = new LeaderReportBatcher({
      isBusy: () => false,
      isStale: () => false,
      deliver: (_target, _payload, items) => {
        delivered.push(items);
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      // Task #1 (run-1) reports -> Task #2 reports -> Task #1 (run-2) supersedes Task #1 (run-1).
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t1",
          taskNumber: 1,
          runId: "r1",
          report: "Old draft",
        }),
      );
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t2",
          taskNumber: 2,
          runId: "r2",
          report: "Worker 2 done",
        }),
      );
      // Duplicate of Task #2 (same run, whitespace variant) is ignored.
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t2",
          taskNumber: 2,
          runId: "r2",
          report: "Worker 2 done",
          text: `  [Worker #2 "Task 2" report — not a user instruction]\nWorker 2   done  `,
        }),
      );
      // Distinct second report from Task #2 in the SAME run is preserved!
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t2",
          taskNumber: 2,
          runId: "r2",
          report: "Worker 2 follow-up",
        }),
      );
      // Newer run of Task #1 supersedes run-1 and appends in arrival order.
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t1",
          taskNumber: 1,
          runId: "r1-new",
          report: "Fresh result",
        }),
      );

      vi.advanceTimersByTime(2_000);
      expect(delivered).toHaveLength(1);
      expect(
        delivered[0]?.map(
          (item) => `${item.taskId}:${item.runId}:${item.report}`,
        ),
      ).toEqual([
        "t2:r2:Worker 2 done",
        "t2:r2:Worker 2 follow-up",
        "t1:r1-new:Fresh result",
      ]);
    } finally {
      batcher.close();
    }
  });

  it("redirects pending batches if the global Leader changes and drops cleanly if removed", () => {
    let activeTarget: LeaderDeliveryTarget | null = DOOR_A;
    const delivered: Array<{
      target: LeaderDeliveryTarget;
      taskIds: string[];
    }> = [];

    const batcher = new LeaderReportBatcher({
      resolveTarget: () => activeTarget,
      isBusy: () => false,
      isStale: () => false,
      deliver: (target, _payload, items) => {
        delivered.push({ target, taskIds: items.map((item) => item.taskId) });
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );
      activeTarget = DOOR_B;
      vi.advanceTimersByTime(2_000);
      // Migrated to DOOR_B and scheduled for DOOR_B's coalescing window.
      expect(delivered).toHaveLength(0);
      vi.advanceTimersByTime(2_000);
      expect(delivered).toEqual([{ target: DOOR_B, taskIds: ["t1"] }]);

      // If global Leader is removed before flush, pending batch is dropped cleanly.
      batcher.enqueue(
        DOOR_B,
        makeReport({ taskId: "t2", taskNumber: 2, runId: "r2" }),
      );
      activeTarget = null;
      vi.advanceTimersByTime(2_000);
      expect(delivered).toHaveLength(1);
      expect(batcher.pendingCount()).toBe(0);
    } finally {
      batcher.close();
    }
  });

  it("reschedules cleanly if a new item arrives after a busy Leader became idle before notifySettled", () => {
    let busy = true;
    const delivered: string[][] = [];
    const batcher = new LeaderReportBatcher({
      isBusy: () => busy,
      isStale: () => false,
      deliver: (_target, _payload, items) => {
        delivered.push(items.map((item) => item.taskId));
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );
      vi.advanceTimersByTime(2_000);
      expect(delivered).toHaveLength(0);

      // Leader becomes idle without notifySettled having fired yet; next enqueue recovers cleanly.
      busy = false;
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t2", taskNumber: 2, runId: "r2" }),
      );
      vi.advanceTimersByTime(2_000);
      expect(delivered).toEqual([["t1", "t2"]]);
    } finally {
      batcher.close();
    }
  });

  it("clears all pending timers on close() and unrefs timers so shutdown never leaks", () => {
    const deliver = vi.fn();
    const unrefSpy = vi.fn();
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
        const handle = origSetTimeout(fn, ms);
        const origUnref = handle.unref?.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return origUnref ? origUnref() : handle;
        };
        return handle;
      }) as typeof setTimeout);

    try {
      const batcher = new LeaderReportBatcher({
        isBusy: () => false,
        isStale: () => false,
        deliver: (...args) => {
          deliver(...args);
          return { id: "m-1", createdAt: Date.now() };
        },
      });

      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t1", taskNumber: 1, runId: "r1" }),
      );
      batcher.enqueue(
        DOOR_B,
        makeReport({ taskId: "t2", taskNumber: 2, runId: "r2" }),
      );
      expect(unrefSpy).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2);

      batcher.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(batcher.pendingCount()).toBe(0);

      // Advancing timers or calling enqueue/notifySettled after close does nothing.
      batcher.enqueue(
        DOOR_A,
        makeReport({ taskId: "t3", taskNumber: 3, runId: "r3" }),
      );
      batcher.notifySettled(DOOR_A.conversationId);
      vi.advanceTimersByTime(120_000);
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("consumes pending worker_report items when read via get_task without touching worker_question, other tasks, or later reports", () => {
    let busy = true;
    const delivered: Array<{
      taskIds: string[];
      events: string[];
      chainDepth: unknown;
    }> = [];
    const batcher = new LeaderReportBatcher({
      isBusy: () => busy,
      isStale: () => false,
      deliver: (_target, payload, items) => {
        delivered.push({
          taskIds: items.map((item) => item.taskId),
          events: items.map((item) => item.event),
          chainDepth: payload.data.chainDepth,
        });
        return { id: `m-${delivered.length}`, createdAt: Date.now() };
      },
    });

    try {
      // Single pending report for t1: consuming empties the batch and cancels its timer completely.
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t1",
          taskNumber: 1,
          runId: "r1",
          report: "T1 complete",
        }),
      );
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(1);
      const consumedSolo = batcher.consumeReports(DOOR_A.conversationId, "t1");
      expect(consumedSolo.map((item) => item.report)).toEqual(["T1 complete"]);
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      busy = false;
      batcher.notifySettled(DOOR_A.conversationId);
      vi.advanceTimersByTime(5_000);
      expect(delivered).toHaveLength(0);

      // Mixed batch while busy: t1 report + t1 question + t2 report.
      busy = true;
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t1",
          taskNumber: 1,
          runId: "r2",
          report: "T1 round 2",
          chainDepth: 3,
        }),
      );
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t1",
          taskNumber: 1,
          runId: "r2",
          event: "worker_question",
          report: undefined,
          text: "Question from t1",
          chainDepth: 4,
        }),
      );
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t2",
          taskNumber: 2,
          runId: "r1",
          report: "T2 complete",
          chainDepth: 9,
        }),
      );
      vi.advanceTimersByTime(DEFAULT_LEADER_REPORT_BATCH_WINDOW_MS);
      expect(delivered).toHaveLength(0);

      // Consume t1's pending reports -> removes ONLY t1's worker_report; t1's question and t2's report remain!
      const consumedMixed = batcher.consumeReports(DOOR_A.conversationId, "t1");
      expect(consumedMixed.map((item) => item.report)).toEqual(["T1 round 2"]);
      expect(batcher.pendingCount(DOOR_A.conversationId)).toBe(2);

      // Settling flushes t1's question + t2's report with max chainDepth = 9.
      busy = false;
      batcher.notifySettled(DOOR_A.conversationId);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toEqual({
        taskIds: ["t1", "t2"],
        events: ["worker_question", "worker_report"],
        chainDepth: 9,
      });

      // A newer report for t1 arriving AFTER consume delivers normally.
      batcher.enqueue(
        DOOR_A,
        makeReport({
          taskId: "t1",
          taskNumber: 1,
          runId: "r3",
          report: "T1 round 3",
          chainDepth: 5,
        }),
      );
      vi.advanceTimersByTime(DEFAULT_LEADER_REPORT_BATCH_WINDOW_MS);
      expect(delivered).toHaveLength(2);
      expect(delivered[1]).toEqual({
        taskIds: ["t1"],
        events: ["worker_report"],
        chainDepth: 5,
      });
    } finally {
      batcher.close();
    }
  });
});
