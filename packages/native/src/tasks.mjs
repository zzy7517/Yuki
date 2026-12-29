// Wasm adapter for native/core/tasks.blood.
// Scalar lifecycle/cleanup decisions use zero heap allocations; task-graph batch
// decisions pass flat integer arrays via withBuffer and validate every input and
// return code fail-closed with RangeError.

const MAX_U32 = 4_294_967_295;
const INVALID_U32 = MAX_U32;
const NO_PARENT = MAX_U32;

const TASK_STATUS = {
  backlog: 0,
  todo: 1,
  in_progress: 2,
  in_review: 3,
  later: 4,
  done: 5,
  blocked: 6,
  cancelled: 7,
};

const TASK_STATUS_NAMES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "later",
  "done",
  "blocked",
  "cancelled",
];

const RUN_STATUS = {
  queued: 0,
  starting: 1,
  running: 2,
  completed: 3,
  failed: 4,
  interrupted: 5,
};

const RUN_ENDED_STATUS = {
  completed: 3,
  failed: 4,
  interrupted: 5,
};

const RUN_ENDED_NAMES = {
  3: "completed",
  4: "failed",
  5: "interrupted",
};

const RUN_ROLE = {
  executor: 0,
  reviewer: 1,
  bug_review: 2,
};

const DEP_GATE = {
  resolved: 0,
  waiting: 1,
  broken: 2,
};

const DEP_GATE_NAMES = ["resolved", "waiting", "broken"];
const EDGE_STATE_NAMES = ["resolved", "waiting", "cancelled"];

const STANDING = {
  online: 0,
  trying: 1,
  down: 2,
};

const FACTS_STATE = {
  present: 1,
  missing: 2,
  unreadable: 3,
};

const STOP_REASON = {
  closing: 1,
  failed: 2,
  interrupt: 3,
};

const ERROR_SOURCE_NAMES = [
  "none",
  "ended",
  "review_verify",
  "host_restart",
  "stop_failed",
  "stop_interrupt",
  "stopped_outside",
];

const QUEUED_DECISIONS = [
  { kind: "start" },
  { kind: "wait", reason: "task_busy" },
  { kind: "wait", reason: "waiting_deps" },
  { kind: "wait", reason: "machine_offline" },
  { kind: "block_cancelled_dep" },
  { kind: "withdraw_plan" },
];

const PENDING_DECISIONS = [
  { action: "start", waitsForDeps: false },
  { action: "start", waitsForDeps: true },
  { action: "hold", reason: "lane_open" },
  { action: "hold", reason: "task_later" },
  { action: "hold", reason: "waiting_question" },
  { action: "hold", reason: "blocked_by_dep" },
  { action: "hold", reason: "broken_dep_without_session" },
  { action: "discard", reason: "task_missing" },
  { action: "discard", reason: "task_archived" },
  { action: "discard", reason: "task_is_plan" },
  { action: "discard", reason: "task_not_workable" },
];

const RECOVERY_DECISIONS = [
  { action: "ignore" },
  { action: "track_away" },
  { action: "fail_restart", checkContinuation: false },
  { action: "fail_restart", checkContinuation: true },
];

const AWAY_DECISIONS = [
  { action: "drop" },
  { action: "wait" },
  { action: "resume" },
  { action: "interrupt_away", checkContinuation: false },
  { action: "interrupt_away", checkContinuation: true },
];

const VERDICT_SIMPLE = [
  { action: "remove", rule: "finished" },
  { action: "remove", rule: "merged" },
  { action: "remove", rule: "idle" },
  { action: "keep", cause: "machine-offline" },
  { action: "keep", cause: "missing" },
  { action: "keep", cause: "run-going" },
  { action: "keep", cause: "unreadable" },
  { action: "keep", cause: "leftover" },
  { action: "keep", cause: "rules-off" },
  { action: "keep", cause: "no-rule-matched" },
  { action: "keep", cause: "uncommitted", rule: "finished" },
  { action: "keep", cause: "uncommitted", rule: "merged" },
  { action: "keep", cause: "uncommitted", rule: "idle" },
  { action: "keep", cause: "ignored-files", rule: "finished" },
  { action: "keep", cause: "ignored-files", rule: "merged" },
  { action: "keep", cause: "ignored-files", rule: "idle" },
];

const MANUAL_VERDICT_DECISIONS = [
  { action: "remove" },
  { action: "remove_dead" },
  { action: "keep", cause: "machine-offline" },
  { action: "keep", cause: "run-going" },
  { action: "keep", cause: "missing" },
  { action: "keep", cause: "unreadable" },
  { action: "keep", cause: "uncommitted" },
  { action: "keep", cause: "ignored-files" },
  { action: "forget_and_remove" },
  { action: "forget_reclaimed" },
];

function codeOf(table, value, label) {
  const code = Object.hasOwn(table, value) ? table[value] : undefined;
  if (code === undefined) {
    throw new RangeError(`Unknown ${label}: ${String(value)}`);
  }
  return code;
}

function decode(table, code, label) {
  const value = table[code];
  if (value === undefined) {
    throw new RangeError(`Unknown ${label} code: ${String(code)}`);
  }
  return { ...value };
}

function assertIndex(value, limit, label) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value >= limit
  ) {
    throw new RangeError(
      `Invalid ${label}: expected integer in [0, ${limit}), got ${String(value)}`,
    );
  }
  return value;
}

function assertU32(value, label) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_U32
  ) {
    throw new RangeError(
      `Invalid ${label}: expected u32 integer, got ${String(value)}`,
    );
  }
  return value;
}

function extractPackedGate(
  uniqueCount,
  n,
  needEdges,
  outView,
  metaView,
  outOffset,
  metaOffset,
) {
  if (uniqueCount === INVALID_U32 || uniqueCount > n) {
    throw new RangeError(
      `Unexpected taskGraphGatePacked count: ${String(uniqueCount)}`,
    );
  }
  const gateState = DEP_GATE_NAMES[metaView[metaOffset + 1]];
  if (gateState === undefined || metaView[metaOffset] !== uniqueCount) {
    throw new RangeError(
      `Unexpected taskGraphGatePacked meta: count=${String(metaView[metaOffset])}, state=${String(metaView[metaOffset + 1])}`,
    );
  }
  if (!needEdges && gateState === "resolved") {
    return { state: "resolved", count: uniqueCount, out: null };
  }
  const copied = outView.slice(outOffset, outOffset + uniqueCount * 3);
  return { state: gateState, count: uniqueCount, out: copied };
}

export function createTaskRules({ shared: api, withBuffer, scratch }) {
  const settlementOut = scratch(Uint32Array, 6);
  const SMALL_DERIVE_CAP = 64;
  const deriveScratch = scratch(Uint32Array, SMALL_DERIVE_CAP);
  const SMALL_GATE_CAP = 64;
  // Layout for small gate calls: [in (64*4), out (64*3), meta (2)] = 450 u32s.
  const gateScratch = scratch(Uint32Array, SMALL_GATE_CAP * 7 + 2);

  return {
    taskQueuedDecision(input) {
      const code = api.yuki_task_queued(
        Number(input.isExecutorLane),
        Number(input.derivesStatus),
        Number(input.waitsForDeps),
        codeOf(DEP_GATE, input.depGate, "depGate"),
        Number(input.laneBusy),
        Number(input.reviewGuarded),
        Number(input.cleanupTaking),
        Number(input.machineKnown),
        Number(input.isRemoteMachine),
        codeOf(STANDING, input.machineStanding, "machineStanding"),
      );
      return decode(QUEUED_DECISIONS, code, "taskQueuedDecision");
    },

    taskPendingDecision(input) {
      const code = api.yuki_task_pending(
        Number(input.hasOpenRunInLane),
        Number(input.taskExists),
        Number(input.taskArchived),
        Number(input.isReviewerLane),
        Number(input.derivesStatus),
        codeOf(TASK_STATUS, input.taskStatus, "taskStatus"),
        Number(input.waitingForQuestion),
        Number(input.blockedByDependency),
        codeOf(DEP_GATE, input.depGate, "depGate"),
        Number(input.hasContinuationSession),
      );
      return decode(PENDING_DECISIONS, code, "taskPendingDecision");
    },

    taskRecoveryDecision(input) {
      const code = api.yuki_task_recovery(
        codeOf(RUN_STATUS, input.runStatus, "runStatus"),
        codeOf(RUN_ROLE, input.role, "role"),
        Number(input.isExecutorLane),
        Number(input.survivesRestart),
        Number(input.isRemoteMachine),
        Number(input.localDaemonOnline),
        codeOf(STANDING, input.localDaemonStanding, "localDaemonStanding"),
        Number(input.hasSessionId),
        Number(input.hasNativeSession),
        Number(input.reported),
        Number(input.asked),
      );
      return decode(RECOVERY_DECISIONS, code, "taskRecoveryDecision");
    },

    taskAwayDecision(input) {
      const code = api.yuki_task_away(
        codeOf(RUN_STATUS, input.runStatus, "runStatus"),
        Number(input.survivesRestart),
        Number(input.isRemoteMachine),
        codeOf(STANDING, input.standing, "standing"),
        codeOf(RUN_ROLE, input.role, "role"),
        Number(input.isExecutorLane),
        Number(input.hasSessionId),
        Number(input.reported),
        Number(input.asked),
      );
      return decode(AWAY_DECISIONS, code, "taskAwayDecision");
    },

    taskSettlementDecision(input) {
      const stoppedCode =
        input.stopped === undefined
          ? 0
          : codeOf(STOP_REASON, input.stopped, "stopped");
      const out = settlementOut();
      const code =
        api.yuki_task_settlement(
          Number(input.remote),
          Number(input.opened),
          Number(input.closing),
          stoppedCode,
          codeOf(RUN_ENDED_STATUS, input.endedStatus, "endedStatus"),
          Number(input.hasEndedError),
          Number(input.hasReviewVerifyError),
          Number(input.reported),
          Number(input.asked),
          Number(input.inputStarted),
          Number(input.resumedGone),
          codeOf(RUN_ROLE, input.role, "role"),
          Number(input.isExecutorLane),
          codeOf(RUN_STATUS, input.runStatus, "runStatus"),
          out.byteOffset,
          6,
        ) >>> 0;
      if (code === 0) {
        return { action: "detach_leave_running" };
      }
      if (code !== 1) {
        throw new RangeError(
          `Unknown taskSettlementDecision code: ${String(code)}`,
        );
      }
      const view = settlementOut();
      const status = RUN_ENDED_NAMES[view[0]];
      const errorSource = ERROR_SOURCE_NAMES[view[1]];
      if (status === undefined || errorSource === undefined) {
        throw new RangeError(
          `Unknown taskSettlementDecision output: status=${String(view[0])}, errorSource=${String(view[1])}`,
        );
      }
      return {
        action: "finish",
        status,
        errorSource,
        warnStoppedOutside: view[2] === 1,
        clearInputs: view[3] === 1,
        clearInputsAsInterrupt: view[4] === 1,
        checkResumedContinuation: view[5] === 1,
      };
    },

    workspaceCleanupVerdict(input) {
      const factsState =
        input.factsState === null
          ? 0
          : codeOf(FACTS_STATE, input.factsState, "factsState");
      const taskStatus =
        input.taskStatus === null
          ? 0
          : codeOf(TASK_STATUS, input.taskStatus, "taskStatus");
      const hasMerged = input.mergedDays !== null;
      const hasIdle = input.idleDays !== null;
      const mergedDays = hasMerged ? input.mergedDays : 0;
      const idleDays = hasIdle ? input.idleDays : 0;
      const code = api.yuki_workspace_verdict(
        Number(input.isLeftover),
        Number(input.machineOnline),
        factsState,
        Number(input.hasTask),
        taskStatus,
        Number(input.archived),
        Number(input.hasChildren),
        Number(input.running),
        Number(input.finishedOn),
        Number(hasMerged),
        mergedDays,
        Number(hasIdle),
        idleDays,
        Number(input.keepIgnoredFiles),
        Number(input.aheadZero),
        Number(input.clean),
        Number(input.ignoredAtRisk),
        input.quietDays,
      );
      if (code === 16) {
        return {
          action: "keep",
          cause: "waiting",
          rule: "merged",
          waiting: { elapsedDays: input.quietDays, afterDays: mergedDays },
        };
      }
      if (code === 17) {
        return {
          action: "keep",
          cause: "waiting",
          rule: "idle",
          waiting: { elapsedDays: input.quietDays, afterDays: idleDays },
        };
      }
      return decode(VERDICT_SIMPLE, code, "workspaceCleanupVerdict");
    },

    workspaceManualVerdict(input) {
      const factsState =
        input.factsState === null
          ? 0
          : codeOf(FACTS_STATE, input.factsState, "factsState");
      const code = api.yuki_workspace_manual_verdict(
        Number(input.isLeftover),
        Number(input.claimedNow),
        Number(input.machineOnline),
        Number(input.identityKnown),
        Number(input.running),
        factsState,
        Number(input.clean),
        Number(input.keepIgnoredFiles),
        Number(input.ignoredAtRisk),
        Number(input.discardChanges),
        Number(input.discardIgnoredFiles),
      );
      return decode(MANUAL_VERDICT_DECISIONS, code, "workspaceManualVerdict");
    },

    taskGraphEdgeState(targetStatus, requireDone) {
      const code =
        api.yuki_task_graph_edge_state(
          codeOf(TASK_STATUS, targetStatus, "targetStatus"),
          Number(requireDone),
        ) >>> 0;
      const state = EDGE_STATE_NAMES[code];
      if (state === undefined) {
        throw new RangeError(
          `Unknown taskGraphEdgeState code: ${String(code)}`,
        );
      }
      return state;
    },

    taskGraphDerive(childStatuses) {
      const n = childStatuses.length;
      if (n === 0) {
        return;
      }
      const decodeDerive = (code) => {
        if (code === 9) {
          return;
        }
        if (code === 8) {
          return { status: "blocked", reason: "all_cancelled" };
        }
        const status = TASK_STATUS_NAMES[code];
        if (status === undefined) {
          throw new RangeError(`Unknown taskGraphDerive code: ${String(code)}`);
        }
        return { status, reason: "subtasks" };
      };
      if (n <= SMALL_DERIVE_CAP) {
        const view = deriveScratch();
        for (let i = 0; i < n; i += 1) {
          view[i] = codeOf(TASK_STATUS, childStatuses[i], "childStatus");
        }
        return decodeDerive(
          api.yuki_task_graph_derive(view.byteOffset, n) >>> 0,
        );
      }
      return withBuffer(n * 4, (wasm, ptr) => {
        const view = new Uint32Array(wasm.memory.buffer, ptr, n);
        for (let i = 0; i < n; i += 1) {
          view[i] = codeOf(TASK_STATUS, childStatuses[i], "childStatus");
        }
        return decodeDerive(wasm.yuki_task_graph_derive(ptr, n) >>> 0);
      });
    },

    taskGraphGate(edges) {
      const n = edges.length;
      if (n === 0) {
        return { state: "resolved", edges: [] };
      }
      const inWords = n * 4;
      const outWords = n * 3;
      const metaWords = 2;
      const fillInput = (inView) => {
        for (let i = 0; i < n; i += 1) {
          const edge = edges[i];
          const base = i * 4;
          inView[base] = assertU32(edge.targetIndex, "edge.targetIndex");
          inView[base + 1] = codeOf(
            TASK_STATUS,
            edge.targetStatus,
            "edge.targetStatus",
          );
          inView[base + 2] = edge.requireDone ? 1 : 0;
          inView[base + 3] = edge.inherited ? 1 : 0;
        }
      };
      const decodeGate = (count, outView, metaView, outOffset, metaOffset) => {
        if (count === INVALID_U32 || count > n) {
          throw new RangeError(
            `Unexpected taskGraphGate count: ${String(count)}`,
          );
        }
        const gateState = DEP_GATE_NAMES[metaView[metaOffset + 1]];
        if (gateState === undefined || metaView[metaOffset] !== count) {
          throw new RangeError(
            `Unexpected taskGraphGate meta: count=${String(metaView[metaOffset])}, state=${String(metaView[metaOffset + 1])}`,
          );
        }
        const resolvedEdges = [];
        for (let i = 0; i < count; i += 1) {
          const ob = outOffset + i * 3;
          const origIndex = outView[ob];
          const edgeState = EDGE_STATE_NAMES[outView[ob + 2]];
          if (origIndex >= n || edgeState === undefined) {
            throw new RangeError(
              `Unexpected taskGraphGate edge output at ${i}: orig=${String(origIndex)}, state=${String(outView[ob + 2])}`,
            );
          }
          resolvedEdges.push({
            index: origIndex,
            requireDone: outView[ob + 1] === 1,
            state: edgeState,
          });
        }
        return { state: gateState, edges: resolvedEdges };
      };
      if (n <= SMALL_GATE_CAP) {
        const buf = gateScratch();
        fillInput(buf);
        const inPtr = buf.byteOffset;
        const outPtr = inPtr + inWords * 4;
        const metaPtr = outPtr + outWords * 4;
        const count =
          api.yuki_task_graph_gate(
            inPtr,
            inWords,
            outPtr,
            outWords,
            metaPtr,
            metaWords,
          ) >>> 0;
        const after = gateScratch();
        return decodeGate(count, after, after, inWords, inWords + outWords);
      }
      return withBuffer((inWords + outWords + metaWords) * 4, (wasm, ptr) => {
        const inPtr = ptr;
        const outPtr = inPtr + inWords * 4;
        const metaPtr = outPtr + outWords * 4;
        fillInput(new Uint32Array(wasm.memory.buffer, inPtr, inWords));
        const count =
          wasm.yuki_task_graph_gate(
            inPtr,
            inWords,
            outPtr,
            outWords,
            metaPtr,
            metaWords,
          ) >>> 0;
        const meta = new Uint32Array(wasm.memory.buffer, metaPtr, metaWords);
        const outView = new Uint32Array(wasm.memory.buffer, outPtr, count * 3);
        return decodeGate(count, outView, meta, 0, 0);
      });
    },

    // Zero-object-allocation packed gate evaluator for TaskGraph:
    // `edges` holds `count * 4` u32s: [targetIndex, statusCode(0..7), requireDone(0|1), inherited(0|1)].
    // When `needEdges === false` and gate is resolved, returns `{ state: "resolved", count, out: null }`
    // without allocating or copying any JS edge arrays.
    taskGraphGatePacked(edges, count, needEdges = true) {
      const n = assertU32(count, "count");
      if (!(edges instanceof Uint32Array) || edges.length < n * 4) {
        throw new RangeError(
          `Invalid packed edges buffer: expected Uint32Array of length >= ${n * 4}`,
        );
      }
      if (n === 0) {
        return { state: "resolved", count: 0, out: null };
      }
      const inWords = n * 4;
      const outWords = n * 3;
      const metaWords = 2;
      if (n <= SMALL_GATE_CAP) {
        const buf = gateScratch();
        for (let i = 0; i < inWords; i += 1) {
          buf[i] = edges[i];
        }
        const inPtr = buf.byteOffset;
        const outPtr = inPtr + inWords * 4;
        const metaPtr = outPtr + outWords * 4;
        const uniqueCount =
          api.yuki_task_graph_gate(
            inPtr,
            inWords,
            outPtr,
            outWords,
            metaPtr,
            metaWords,
          ) >>> 0;
        const after = gateScratch();
        return extractPackedGate(
          uniqueCount,
          n,
          needEdges,
          after,
          after,
          inWords,
          inWords + outWords,
        );
      }
      return withBuffer((inWords + outWords + metaWords) * 4, (wasm, ptr) => {
        const inPtr = ptr;
        const outPtr = inPtr + inWords * 4;
        const metaPtr = outPtr + outWords * 4;
        new Uint32Array(wasm.memory.buffer, inPtr, inWords).set(
          edges.subarray(0, inWords),
        );
        const uniqueCount =
          wasm.yuki_task_graph_gate(
            inPtr,
            inWords,
            outPtr,
            outWords,
            metaPtr,
            metaWords,
          ) >>> 0;
        const meta = new Uint32Array(wasm.memory.buffer, metaPtr, metaWords);
        const outView = new Uint32Array(
          wasm.memory.buffer,
          outPtr,
          uniqueCount === INVALID_U32 ? 0 : Math.min(uniqueCount, n) * 3,
        );
        return extractPackedGate(
          uniqueCount,
          n,
          needEdges,
          outView,
          meta,
          0,
          0,
        );
      });
    },

    taskGraphPropagate(nodes) {
      const n = nodes.length;
      if (n === 0) {
        return [];
      }
      const parentsBytes = n * 4;
      const statusesBytes = n * 4;
      const rwcBytes = n * 4;
      const outBytes = n * 12;
      return withBuffer(
        parentsBytes + statusesBytes + rwcBytes + outBytes,
        (wasm, ptr) => {
          const parentsPtr = ptr;
          const statusesPtr = parentsPtr + parentsBytes;
          const rwcPtr = statusesPtr + statusesBytes;
          const outPtr = rwcPtr + rwcBytes;
          const parentsView = new Uint32Array(
            wasm.memory.buffer,
            parentsPtr,
            n,
          );
          const statusesView = new Uint32Array(
            wasm.memory.buffer,
            statusesPtr,
            n,
          );
          const rwcView = new Uint32Array(wasm.memory.buffer, rwcPtr, n);
          for (let i = 0; i < n; i += 1) {
            const node = nodes[i];
            parentsView[i] =
              node.parentIndex === null
                ? NO_PARENT
                : assertIndex(node.parentIndex, n, "node.parentIndex");
            statusesView[i] = codeOf(TASK_STATUS, node.status, "node.status");
            rwcView[i] = node.runsWithChildren ? 1 : 0;
          }
          const moves =
            wasm.yuki_task_graph_propagate(
              parentsPtr,
              n,
              statusesPtr,
              n,
              rwcPtr,
              n,
              outPtr,
              n * 3,
            ) >>> 0;
          if (moves === INVALID_U32 || moves > n) {
            throw new RangeError(
              `Unexpected taskGraphPropagate count: ${String(moves)}`,
            );
          }
          if (moves === 0) {
            return [];
          }
          const outView = new Uint32Array(
            wasm.memory.buffer,
            outPtr,
            moves * 3,
          );
          const result = [];
          for (let i = 0; i < moves; i += 1) {
            const ob = i * 3;
            const index = outView[ob];
            const status = TASK_STATUS_NAMES[outView[ob + 1]];
            const reasonCode = outView[ob + 2];
            if (index >= n || status === undefined || reasonCode > 1) {
              throw new RangeError(
                `Unexpected taskGraphPropagate output at ${i}: index=${String(index)}, status=${String(outView[ob + 1])}, reason=${String(reasonCode)}`,
              );
            }
            result.push({
              index,
              status,
              reason: reasonCode === 1 ? "all_cancelled" : "subtasks",
            });
          }
          return result;
        },
      );
    },

    taskGraphCheckMutation(input) {
      const { nodes, edges, mode, subjectIndex, targetIndex } = input;
      const n = nodes.length;
      const e = edges.length;
      if (mode !== "edge" && mode !== "parent") {
        throw new RangeError(
          `Unknown taskGraphCheckMutation mode: ${String(mode)}`,
        );
      }
      const subject = assertIndex(subjectIndex, n, "subjectIndex");
      const target = assertIndex(targetIndex, n, "targetIndex");
      const parentsBytes = n * 4;
      const rwcBytes = n * 4;
      const edgesBytes = e * 8;
      const outCycleWords = n + 1;
      const outCycleBytes = outCycleWords * 4;
      const outLenBytes = 4;
      const totalBytes = Math.max(
        16,
        parentsBytes + rwcBytes + edgesBytes + outCycleBytes + outLenBytes,
      );
      return withBuffer(totalBytes, (wasm, ptr) => {
        const parentsPtr = ptr;
        const rwcPtr = parentsPtr + parentsBytes;
        const edgesPtr = rwcPtr + rwcBytes;
        const outCyclePtr = edgesPtr + edgesBytes;
        const outLenPtr = outCyclePtr + outCycleBytes;
        const parentsView = new Uint32Array(wasm.memory.buffer, parentsPtr, n);
        const rwcView = new Uint32Array(wasm.memory.buffer, rwcPtr, n);
        for (let i = 0; i < n; i += 1) {
          const node = nodes[i];
          parentsView[i] =
            node.parentIndex === null
              ? NO_PARENT
              : assertIndex(node.parentIndex, n, "node.parentIndex");
          rwcView[i] = node.runsWithChildren ? 1 : 0;
        }
        if (e > 0) {
          const edgesView = new Uint32Array(
            wasm.memory.buffer,
            edgesPtr,
            e * 2,
          );
          for (let i = 0; i < e; i += 1) {
            const edge = edges[i];
            edgesView[i * 2] = assertIndex(edge.fromIndex, n, "edge.fromIndex");
            edgesView[i * 2 + 1] = assertIndex(edge.toIndex, n, "edge.toIndex");
          }
        }
        const code =
          wasm.yuki_task_graph_check_mutation(
            parentsPtr,
            n,
            rwcPtr,
            n,
            edgesPtr,
            e * 2,
            mode === "edge" ? 0 : 1,
            subject,
            target,
            outCyclePtr,
            outCycleWords,
            outLenPtr,
            1,
          ) >>> 0;
        if (code === 0) {
          return { kind: "ok" };
        }
        if (code === 1) {
          return { kind: "self" };
        }
        if (code === 2) {
          return { kind: "already_present" };
        }
        if (code === 3) {
          return { kind: "ancestor" };
        }
        if (code === 4) {
          return { kind: "descendant" };
        }
        if (code === 5) {
          const len = new Uint32Array(wasm.memory.buffer, outLenPtr, 1)[0];
          if (len === 0 || len > outCycleWords) {
            throw new RangeError(
              `Unexpected taskGraphCheckMutation cycle length: ${String(len)}`,
            );
          }
          const raw = new Uint32Array(wasm.memory.buffer, outCyclePtr, len);
          const cycle = [];
          for (let i = 0; i < len; i += 1) {
            const idx = raw[i];
            if (idx >= n) {
              throw new RangeError(
                `Unexpected taskGraphCheckMutation cycle node: ${String(idx)}`,
              );
            }
            cycle.push(idx);
          }
          return { kind: "cycle", cycle };
        }
        throw new RangeError(
          `Unknown taskGraphCheckMutation code: ${String(code)}`,
        );
      });
    },
  };
}
